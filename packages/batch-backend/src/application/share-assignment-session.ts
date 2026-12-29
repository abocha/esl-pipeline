import type {
  ConfirmAssignmentSessionShareRequest,
  ConfirmAssignmentSessionShareResponse,
  JobConfigOverrides,
} from '@esl-pipeline/contracts';

import {
  AssignmentSessionRepositoryError,
  AssignmentSessionShareError,
  completeAssignmentShare,
  getAssignmentSessionByIdForUser,
  getAssignmentShareJob,
  reserveAssignmentShare,
} from '../domain/assignment-session-repository.js';
import { publishJobEvent } from '../domain/job-events.js';
import {
  approveAssignmentShareJob,
  recoverAssignmentShareJob,
  ShareReconciliationRequiredError,
} from '../domain/job-repository.js';
import { recoverAssignmentShareQueue } from '../infrastructure/queue-bullmq.js';
import { toAssignmentSessionDto } from './assignment-sessions.js';
import { resolveApprovalJobConfig } from './create-approval-job.js';
import { requireTypedAssignment } from './historical-assignment.js';
import { jobRecordToDto } from './job-dto.js';
import { materializeDraft } from './materialize-draft.js';
import { reconcileShareAttemptForJob } from './reconcile-share-publication.js';

/** Passes over a job that keeps changing between its manifest check and its retry. */
const MAX_SHARE_RECOVERY_PASSES = 3;

type ShareCheckpoint = 'reservation' | 'materialization' | 'approval' | 'enqueue' | 'confirmation';

export interface ShareAssignmentSessionDependencies {
  sessions: {
    getByIdForUser: typeof getAssignmentSessionByIdForUser;
    getShareJob: typeof getAssignmentShareJob;
    reserveShare: typeof reserveAssignmentShare;
    completeShare: typeof completeAssignmentShare;
  };
  jobs: {
    approve: typeof approveAssignmentShareJob;
    recoverShare: typeof recoverAssignmentShareJob;
    reconcileShare?: typeof reconcileShareAttemptForJob;
  };
  queue: { recoverAssignmentShare: typeof recoverAssignmentShareQueue };
  resolveJobConfig: typeof resolveApprovalJobConfig;
  materialize: typeof materializeDraft;
  publishEvent: typeof publishJobEvent;
  checkpoint: (checkpoint: ShareCheckpoint) => void | Promise<void>;
}

export async function shareAssignmentSession(args: {
  userId: string;
  sessionId: string;
  request: ConfirmAssignmentSessionShareRequest;
  overrides?: Partial<ShareAssignmentSessionDependencies>;
}): Promise<ConfirmAssignmentSessionShareResponse> {
  const sessions = args.overrides?.sessions ?? {
    getByIdForUser: getAssignmentSessionByIdForUser,
    getShareJob: getAssignmentShareJob,
    reserveShare: reserveAssignmentShare,
    completeShare: completeAssignmentShare,
  };
  const jobs = args.overrides?.jobs ?? {
    approve: approveAssignmentShareJob,
    recoverShare: recoverAssignmentShareJob,
    reconcileShare: reconcileShareAttemptForJob,
  };
  const queue = args.overrides?.queue ?? { recoverAssignmentShare: recoverAssignmentShareQueue };
  const resolveJobConfig = args.overrides?.resolveJobConfig ?? resolveApprovalJobConfig;
  const materialize = args.overrides?.materialize ?? materializeDraft;
  const publishEvent = args.overrides?.publishEvent ?? publishJobEvent;
  const checkpoint = args.overrides?.checkpoint ?? (() => undefined);

  const before = await sessions.getByIdForUser(args.sessionId, args.userId);
  if (!before) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
  requireTypedAssignment(before.confirmed.create?.artifact);
  const jobConfig = await resolveJobConfig({
    userId: args.userId,
    jobOverrides: sessionJobOverrides(before),
  });
  const reserved = await sessions.reserveShare({
    sessionId: args.sessionId,
    userId: args.userId,
    expectedRevision: args.request.expectedRevision,
    requestId: args.request.requestId,
    jobConfig,
  });
  if (reserved.created) publishEvent({ type: 'job_created', job: reserved.job });
  await checkpoint('reservation');

  const create = reserved.session.confirmed.create;
  if (!create) throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_PREREQUISITE_MISSING');
  let job = reserved.job;

  if (job.state === 'awaiting_approval') {
    const materialized = await materialize({
      draftId: create.draftId,
      jobId: job.id,
      sourceStorageUri: create.draftStorageUri,
      expectedContentHash: create.draftHash,
      assignmentShare: { sessionId: args.sessionId, userId: args.userId },
    });
    if (!materialized) {
      const current = await sessions.getShareJob({
        sessionId: args.sessionId,
        userId: args.userId,
        jobId: job.id,
      });
      if (!current || current.state === 'awaiting_approval') {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
      }
      job = current;
    } else {
      job = await sessions.getShareJob({
        sessionId: args.sessionId,
        userId: args.userId,
        jobId: job.id,
      });
    }
    await checkpoint('materialization');
  }

  if (job.state === 'awaiting_approval') {
    const approved = await jobs.approve({
      id: job.id,
      sessionId: args.sessionId,
      userId: args.userId,
      expectedState: 'awaiting_approval',
      mdStorageUri: job.mdStorageUri ?? create.draftStorageUri,
    });
    if (approved) {
      job = approved;
      publishEvent({ type: 'job_state_changed', job });
    } else {
      const current = await sessions.getShareJob({
        sessionId: args.sessionId,
        userId: args.userId,
        jobId: job.id,
      });
      if (!current) {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
      }
      job = current;
    }
    await checkpoint('approval');
  }

  job = await sessions.getShareJob({
    sessionId: args.sessionId,
    userId: args.userId,
    jobId: job.id,
  });
  for (let pass = 1; job.state !== 'succeeded'; pass += 1) {
    if (job.state !== 'queued' && job.state !== 'failed' && job.state !== 'running') {
      throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
    }
    let missingManifestAttempt: string | undefined;
    if (job.state !== 'queued' && jobs.reconcileShare) {
      const reconciled = await jobs.reconcileShare(job.id, { allowFailedAuthorized: true });
      if (reconciled.outcome === 'reconciled') {
        job = reconciled.job;
        break;
      }
      if (reconciled.outcome === 'review_required') {
        return {
          session: toAssignmentSessionDto(reserved.session),
          job: jobRecordToDto(reconciled.job),
        };
      }
      if (reconciled.outcome === 'manifest_missing') {
        missingManifestAttempt = reconciled.shareAttemptId;
      }
    }

    let recovered: Awaited<ReturnType<typeof jobs.recoverShare>>;
    try {
      recovered = await jobs.recoverShare(
        {
          sessionId: args.sessionId,
          userId: args.userId,
          jobId: job.id,
          ...(missingManifestAttempt ? { missingManifestAttempt } : {}),
        },
        () => queue.recoverAssignmentShare({ jobId: job.id }),
      );
    } catch (error) {
      if (!(error instanceof ShareReconciliationRequiredError)) throw error;
      job = await sessions.getShareJob({
        sessionId: args.sessionId,
        userId: args.userId,
        jobId: job.id,
      });
      if (job.state === 'succeeded' || pass < MAX_SHARE_RECOVERY_PASSES) continue;
      // Defer: report the job as it stands, without enqueue evidence. The next Share or the
      // worker sweep checks it again.
      return { session: toAssignmentSessionDto(reserved.session), job: jobRecordToDto(job) };
    }
    // A review decision reports the retained job, without supplying fresh
    // enqueue evidence for an as-yet unconfirmed reservation.
    if (recovered?.state === 'failed' && recovered.error?.startsWith('review_required:')) {
      return { session: toAssignmentSessionDto(reserved.session), job: jobRecordToDto(recovered) };
    }
    if (!recovered) {
      job = await sessions.getShareJob({
        sessionId: args.sessionId,
        userId: args.userId,
        jobId: job.id,
      });
      if (job.state !== 'running' && job.state !== 'succeeded') {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
      }
    } else {
      job = recovered;
    }
    await checkpoint('enqueue');
    break;
  }

  const session = await sessions.completeShare({
    sessionId: args.sessionId,
    userId: args.userId,
    jobId: job.id,
    enqueueSatisfied: true,
  });
  job = await sessions.getShareJob({
    sessionId: args.sessionId,
    userId: args.userId,
    jobId: job.id,
  });
  await checkpoint('confirmation');
  return { session: toAssignmentSessionDto(session), job: jobRecordToDto(job) };
}

function sessionJobOverrides(
  session: Awaited<ReturnType<typeof getAssignmentSessionByIdForUser>>,
): JobConfigOverrides {
  if (!session) return {};
  return {
    ...(session.selectedPreset ? { learningPresetId: session.selectedPreset } : {}),
    ...(session.publishTarget ? { publishTarget: session.publishTarget } : {}),
    ...(session.selectedTtsStrategy ? { ttsStrategy: session.selectedTtsStrategy } : {}),
    ...(session.selectedTtsProvider ? { ttsProvider: session.selectedTtsProvider } : {}),
    ...(session.selectedTtsModel ? { ttsModel: session.selectedTtsModel as never } : {}),
  };
}
