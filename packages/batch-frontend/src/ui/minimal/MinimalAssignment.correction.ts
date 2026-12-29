import type {
  AssignmentSession,
  DraftResponse,
  JobStatus,
  PublishAssignmentCorrectionRequest,
} from '../../utils/api';

type ConfirmedCreateSnapshot = NonNullable<AssignmentSession['confirmed']['create']>;

export function isCompletedAssignmentSession(
  session: Pick<AssignmentSession, 'confirmedStep' | 'shareJobId'> | null | undefined,
): boolean {
  return session?.confirmedStep === 'share' && Boolean(session.shareJobId);
}

export function isValidAssignmentPublicationParent(
  session: Pick<AssignmentSession, 'id' | 'confirmedStep' | 'shareJobId'> | null | undefined,
  job: JobStatus | null | undefined,
): boolean {
  return Boolean(
    isCompletedAssignmentSession(session) &&
      job &&
      job.assignmentSessionId === session?.id &&
      job.assignmentArtifact &&
      job.state === 'succeeded' &&
      job.publishTarget === 'html' &&
      job.htmlUrl?.trim(),
  );
}

// The Share recovery API deliberately retains these jobs without enqueueing again.
export function isTerminalAssignmentShareFailure(
  job: Pick<JobStatus, 'state' | 'error'> | null | undefined,
): boolean {
  if (job?.state !== 'failed' && job?.state !== 'queued') return false;
  const reason = job.error?.toLowerCase();
  return Boolean(reason?.startsWith('review_required:') || reason?.startsWith('cancelled'));
}

export function canRetryAssignmentPublication(
  session: Pick<AssignmentSession, 'id' | 'confirmedStep' | 'shareJobId'> | null | undefined,
  job: JobStatus | null | undefined,
): boolean {
  return Boolean(
    isCompletedAssignmentSession(session) &&
      job &&
      job.assignmentSessionId === session?.id &&
      job.assignmentArtifact &&
      job.jobId === session?.shareJobId &&
      (job.state === 'failed' || job.state === 'queued') &&
      !isTerminalAssignmentShareFailure(job) &&
      !isValidAssignmentPublicationParent(session, job),
  );
}

export function hasSavedUnpublishedDraft(
  confirmedCreate: ConfirmedCreateSnapshot | null | undefined,
  draft:
    | Pick<DraftResponse, 'id' | 'workingVersion' | 'contentHash' | 'artifact'>
    | null
    | undefined,
  draftDirty: boolean,
  publishedArtifact?: JobStatus['assignmentArtifact'],
): boolean {
  if (!confirmedCreate || !draft || draftDirty) return false;
  // A published correction leaves the confirmed version as it was; its own job names what is live.
  if (
    publishedArtifact?.contentHash === draft.contentHash &&
    publishedArtifact.workingVersion === draft.workingVersion
  )
    return false;
  return (
    confirmedCreate.draftId === draft.id &&
    (confirmedCreate.draftWorkingVersion !== draft.workingVersion ||
      confirmedCreate.draftHash !== draft.contentHash)
  );
}

export function buildAssignmentCorrectionRequest({
  requestId,
  draft,
  confirmedCreate,
}: {
  requestId: string;
  draft:
    | Pick<DraftResponse, 'id' | 'workingVersion' | 'contentHash' | 'artifact'>
    | null
    | undefined;
  confirmedCreate: ConfirmedCreateSnapshot | null | undefined;
}): PublishAssignmentCorrectionRequest | null {
  if (!draft?.artifact || !confirmedCreate?.artifact || draft.id !== confirmedCreate.draftId)
    return null;
  return {
    requestId,
    draftId: draft.id,
    draftWorkingVersion: draft.workingVersion,
    draftHash: draft.contentHash,
    ...(draft.artifact ? { artifact: draft.artifact } : {}),
  };
}
