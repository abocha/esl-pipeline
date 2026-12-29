import { describe, expect, it, vi } from 'vitest';

import { shareAssignmentSession } from '../src/application/share-assignment-session.js';
import type { AssignmentSessionRecord } from '../src/domain/assignment-session-model.js';
import type { JobRecord } from '../src/domain/job-model.js';
import { ShareReconciliationRequiredError } from '../src/domain/job-repository.js';

const request = {
  expectedRevision: 4,
  requestId: '11111111-1111-4111-8111-111111111111',
};

function createSession(): AssignmentSessionRecord {
  return {
    homeworkIntent: 'create',
    transcriptCompletedAt: null,
    transcriptCompletionHistory: [],
    homeworkStartedFromRevision: null,
    id: 'session-1',
    userId: 'user-1',
    studentId: 'student-1',
    lessonId: 'lesson-1',
    recordingId: 'recording-1',
    transcriptId: 'transcript-1',
    promptPackageId: 'prompt-1',
    draftId: 'draft-1',
    revision: 4,
    confirmedStep: 'create',
    confirmed: {
      student: { studentId: 'student-1' },
      source: {
        lessonId: 'lesson-1',
        recordingId: 'recording-1',
        transcriptId: 'transcript-1',
        transcriptWorkingVersion: 1,
        transcriptStorageUri: 'local://confirmed/transcript.txt',
        transcriptHash: 'a'.repeat(64),
      },
      context: {
        teacherNotes: null,
        profileId: null,
        profileRevisionId: null,
        profileRevisionHash: null,
      },
      create: {
        promptPackageId: 'prompt-1',
        draftId: 'draft-1',
        draftWorkingVersion: 1,
        draftStorageUri: 'local://confirmed/draft.md',
        draftHash: 'b'.repeat(64),
        artifact: {
          format: 'assignment_v1',
          schemaVersion: 1,
          serializationVersion: 1,
          workingVersion: 1,
          contentHash: 'b'.repeat(64),
          storageUri: `local://drafts/content/${'b'.repeat(64)}.json`,
        },
      },
    },
    creationRequestId: null,
    publishTarget: 'html' as const,
    selectedTtsProvider: null,
    selectedTtsStrategy: null,
    selectedTtsModel: null,
    selectedPreset: null,
    selectedGenerationProvider: null,
    selectedGenerationModel: null,
    teacherNotes: null,
    selectedProfileId: null,
    selectedProfileRevisionId: null,
    selectedProfileRevisionHash: null,
    shareJobId: null as string | null,
    createdAt: new Date('2026-07-19T00:00:00Z'),
    updatedAt: new Date('2026-07-19T00:01:00Z'),
  };
}

function createJob(): JobRecord {
  return {
    id: request.requestId,
    studentId: 'student-1',
    state: 'awaiting_approval',
    md: null,
    mdStorageUri: 'local://confirmed/draft.md',
    recordingId: 'recording-1',
    transcriptId: 'transcript-1',
    promptPackageId: 'prompt-1',
    draftId: 'draft-1',
    lessonId: 'lesson-1',
    publishTarget: 'html',
    sourceJobId: null,
    userId: 'user-1',
    createdAt: new Date('2026-07-19T00:00:00Z'),
    updatedAt: new Date('2026-07-19T00:00:00Z'),
  };
}

function createHarness(
  stopAfter?: string,
  options: { corruptOnMaterialize?: boolean; failAfterEnqueue?: boolean } = {},
) {
  const session = createSession();
  let job = createJob();
  let interrupted = false;
  const createdJobIds: string[] = [];
  const enqueuedJobIds = new Set<string>();
  const reserveShare = vi.fn(async () => {
    const created = !session.shareJobId;
    if (created) {
      session.shareJobId = job.id;
      session.revision += 1;
      createdJobIds.push(job.id);
    }
    return { session: { ...session }, job: { ...job }, created } as never;
  });
  const completeShare = vi.fn(async () => {
    if (session.confirmedStep !== 'share') {
      session.confirmedStep = 'share';
      session.revision += 1;
    }
    return { ...session } as never;
  });
  const materialize = vi.fn(async () => {
    if (options.corruptOnMaterialize) {
      job = { ...job, state: 'queued', draftId: 'wrong-draft' };
      return null;
    }
    return {
      draftId: 'draft-1',
      jobId: job.id,
      mdPath: null,
      mdStorageUri: 'local://confirmed/draft.md',
    };
  });
  const approve = vi.fn(async () => {
    if (job.state !== 'awaiting_approval') return null;
    job = { ...job, state: 'queued' };
    return { ...job } as never;
  });
  const recoverAssignmentShare = vi.fn(async ({ jobId }: { jobId: string }) => {
    enqueuedJobIds.add(jobId);
    if (options.failAfterEnqueue) job = { ...job, state: 'failed' };
  });
  const checkpoint = vi.fn(async (point: string) => {
    if (!interrupted && point === stopAfter) {
      interrupted = true;
      throw new Error('simulated interruption');
    }
  });
  const overrides = {
    sessions: {
      getByIdForUser: async () => ({ ...session }) as never,
      getShareJob: async () => {
        if (job.draftId !== 'draft-1') {
          throw Object.assign(new Error('linked Share job integrity invalid'), {
            code: 'ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID',
          });
        }
        return { ...job } as never;
      },
      reserveShare,
      completeShare,
    },
    jobs: {
      approve,
      recoverShare: vi.fn(async (_params, reactivateQueue) => {
        if (job.state === 'failed') job = { ...job, state: 'queued' };
        await reactivateQueue();
        return { ...job } as never;
      }),
    },
    queue: { recoverAssignmentShare },
    resolveJobConfig: vi.fn(async () => ({ publishTarget: 'html' as const })),
    materialize,
    publishEvent: vi.fn(),
    checkpoint,
  };
  return {
    firstAttempt: () =>
      shareAssignmentSession({
        userId: 'user-1',
        sessionId: 'session-1',
        request,
        overrides: overrides as never,
      }),
    retrySameRequest: () =>
      shareAssignmentSession({
        userId: 'user-1',
        sessionId: 'session-1',
        request,
        overrides: overrides as never,
      }),
    createdJobIds,
    enqueuedJobIds,
    materialize,
    completeShare,
    setFailed: () => {
      job = { ...job, state: 'failed' };
      session.shareJobId = job.id;
    },
    holdForReview: () =>
      overrides.jobs.recoverShare.mockResolvedValueOnce({
        ...job,
        error: 'review_required: unknown outcome',
      } as never),
    recoverShare: overrides.jobs.recoverShare,
  };
}

describe('application/share-assignment-session', () => {
  it.each(['reservation', 'materialization', 'approval', 'enqueue', 'confirmation'])(
    'resumes after interruption at %s with one stable job',
    async (stopAfter) => {
      const harness = createHarness(stopAfter);
      await expect(harness.firstAttempt()).rejects.toThrow('simulated interruption');

      const recovered = await harness.retrySameRequest();

      expect(recovered.session.confirmedStep).toBe('share');
      expect(recovered.session.shareJobId).toBe(request.requestId);
      expect(harness.createdJobIds).toEqual([request.requestId]);
      expect([...harness.enqueuedJobIds]).toEqual([request.requestId]);
      expect(harness.materialize).toHaveBeenCalledWith({
        draftId: 'draft-1',
        jobId: request.requestId,
        sourceStorageUri: 'local://confirmed/draft.md',
        expectedContentHash: 'b'.repeat(64),
        assignmentShare: { sessionId: 'session-1', userId: 'user-1' },
      });
      expect(harness.completeShare).toHaveBeenCalledWith({
        sessionId: 'session-1',
        userId: 'user-1',
        jobId: request.requestId,
        enqueueSatisfied: true,
      });
    },
  );

  it('reports a review without confirming a pending reservation or dispatching again', async () => {
    const harness = createHarness();
    harness.setFailed();
    harness.holdForReview();
    const result = await harness.retrySameRequest();
    expect(result.job.error).toContain('review_required');
    expect(harness.completeShare).not.toHaveBeenCalled();
    expect(harness.enqueuedJobIds.size).toBe(0);
  });

  it('resets and re-enqueues a failed linked job under the same identity', async () => {
    const harness = createHarness();
    harness.setFailed();

    const result = await harness.retrySameRequest();

    expect(harness.recoverShare).toHaveBeenCalledWith(
      {
        sessionId: 'session-1',
        userId: 'user-1',
        jobId: request.requestId,
      },
      expect.any(Function),
    );
    expect([...harness.enqueuedJobIds]).toEqual([request.requestId]);
    expect(result.job.jobId).toBe(request.requestId);
  });

  it('fails closed before enqueue when a reserved job loses confirmed lineage', async () => {
    const harness = createHarness(undefined, { corruptOnMaterialize: true });

    await expect(harness.firstAttempt()).rejects.toMatchObject({
      code: 'ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID',
    });
    expect([...harness.enqueuedJobIds]).toEqual([]);
  });

  it('reconciles a verified post-manifest Share without re-enqueueing or republishing', async () => {
    const harness = createHarness();
    harness.setFailed();
    const reconciledJob: JobRecord = {
      ...createJob(),
      state: 'succeeded',
      htmlUrl: 'https://homework.eslpipeline.com/AAAAAAAAAAAAAAAAAAAAAA',
      manifestPath: '/uploads/assignments/job.attempt.manifest.json',
    };
    let job: JobRecord = { ...createJob(), state: 'failed' };
    const reconcileShare = vi.fn(async () => {
      job = reconciledJob;
      return { outcome: 'reconciled' as const, job };
    });
    const session = createSession();
    session.shareJobId = request.requestId;
    const result = await shareAssignmentSession({
      userId: 'user-1',
      sessionId: 'session-1',
      request,
      overrides: {
        sessions: {
          getByIdForUser: async () => ({ ...session }) as never,
          getShareJob: async () => ({ ...job }) as never,
          reserveShare: async () =>
            ({ session: { ...session }, job: { ...job }, created: false }) as never,
          completeShare: async () => ({ ...session, confirmedStep: 'share' }) as never,
        },
        jobs: {
          approve: vi.fn(),
          recoverShare: harness.recoverShare,
          reconcileShare,
        },
        queue: { recoverAssignmentShare: vi.fn() },
        resolveJobConfig: vi.fn(async () => ({ publishTarget: 'html' as const })),
        materialize: vi.fn(),
        publishEvent: vi.fn(),
        checkpoint: vi.fn(),
      } as never,
    });
    expect(reconcileShare).toHaveBeenCalledWith(request.requestId, { allowFailedAuthorized: true });
    expect(harness.recoverShare).not.toHaveBeenCalled();
    expect(result.session.confirmedStep).toBe('share');
    expect(result.job.state).toBe('succeeded');
  });

  function createRecoveryRace(attempts: string[]) {
    const session = { ...createSession(), shareJobId: request.requestId };
    let job: JobRecord = { ...createJob(), state: 'running' };
    // The attempt that each manifest check sees. Before the first check the lease is live.
    const current = [...attempts];
    let seen: string | undefined;
    const reconcileShare = vi.fn(async () =>
      seen
        ? { outcome: 'manifest_missing' as const, shareAttemptId: seen }
        : { outcome: 'skipped' as const, reason: 'live lease' },
    );
    const enqueue = vi.fn(async () => undefined);
    const recoverShare = vi.fn(
      async (params: { missingManifestAttempt?: string }, reactivate: () => Promise<void>) => {
        const actual = current.shift() ?? attempts.at(-1)!;
        if (params.missingManifestAttempt !== actual) {
          seen = actual;
          throw new ShareReconciliationRequiredError();
        }
        job = { ...job, state: 'queued' };
        await reactivate();
        return job;
      },
    );
    const completeShare = vi.fn(async () => ({ ...session, confirmedStep: 'share' }));
    const share = () =>
      shareAssignmentSession({
        userId: 'user-1',
        sessionId: 'session-1',
        request,
        overrides: {
          sessions: {
            getByIdForUser: async () => session,
            getShareJob: async () => ({ ...job }),
            reserveShare: async () => ({ session, job: { ...job }, created: false }),
            completeShare,
          },
          jobs: { approve: vi.fn(), recoverShare, reconcileShare },
          queue: { recoverAssignmentShare: enqueue },
          resolveJobConfig: async () => ({ publishTarget: 'html' as const }),
          materialize: vi.fn(),
          publishEvent: vi.fn(),
          checkpoint: vi.fn(),
        } as never,
      });
    return { share, reconcileShare, recoverShare, enqueue, completeShare };
  }

  it('checks the manifest again when the lease ends between the check and the retry', async () => {
    const race = createRecoveryRace(['attempt-1']);

    const result = await race.share();

    expect(race.reconcileShare).toHaveBeenCalledTimes(2);
    expect(race.recoverShare.mock.calls.map(([params]) => params.missingManifestAttempt)).toEqual([
      undefined,
      'attempt-1',
    ]);
    expect(race.enqueue).toHaveBeenCalledTimes(1);
    expect(result.session.confirmedStep).toBe('share');
  });

  it('defers without a dispatch or confirmation when every retry finds another attempt', async () => {
    const race = createRecoveryRace(['attempt-1', 'attempt-2', 'attempt-3', 'attempt-4']);

    const result = await race.share();

    expect(race.recoverShare).toHaveBeenCalledTimes(3);
    expect(race.enqueue).not.toHaveBeenCalled();
    expect(race.completeShare).not.toHaveBeenCalled();
    expect(result.job.state).toBe('running');
  });

  it('holds for manual review without dispatching when Share reconciliation finds conflicting evidence', async () => {
    const harness = createHarness();
    const reviewedJob: JobRecord = {
      ...createJob(),
      state: 'failed',
      error: 'review_required: Share publication evidence conflict',
    };
    const reconcileShare = vi.fn(async () => ({
      outcome: 'review_required' as const,
      job: reviewedJob,
      reason: reviewedJob.error!,
    }));
    const completeShare = vi.fn();
    const session = createSession();
    session.shareJobId = request.requestId;
    const result = await shareAssignmentSession({
      userId: 'user-1',
      sessionId: 'session-1',
      request,
      overrides: {
        sessions: {
          getByIdForUser: async () => ({ ...session }) as never,
          getShareJob: async () => ({ ...createJob(), state: 'running' }) as never,
          reserveShare: async () =>
            ({
              session: { ...session },
              job: { ...createJob(), state: 'running' },
              created: false,
            }) as never,
          completeShare,
        },
        jobs: {
          approve: vi.fn(),
          recoverShare: harness.recoverShare,
          reconcileShare,
        },
        queue: { recoverAssignmentShare: vi.fn() },
        resolveJobConfig: vi.fn(async () => ({ publishTarget: 'html' as const })),
        materialize: vi.fn(),
        publishEvent: vi.fn(),
        checkpoint: vi.fn(),
      } as never,
    });
    expect(reconcileShare).toHaveBeenCalledWith(request.requestId, { allowFailedAuthorized: true });
    expect(harness.recoverShare).not.toHaveBeenCalled();
    expect(completeShare).not.toHaveBeenCalled();
    expect(result.job.error).toContain('review_required:');
  });

  it('completes Share from successful enqueue evidence when the worker fails immediately', async () => {
    const harness = createHarness(undefined, { failAfterEnqueue: true });

    const result = await harness.firstAttempt();

    expect(result.session.confirmedStep).toBe('share');
    expect(result.job).toMatchObject({ jobId: request.requestId, state: 'failed' });
    expect(harness.completeShare).toHaveBeenCalledWith(
      expect.objectContaining({ enqueueSatisfied: true }),
    );
  });
});
