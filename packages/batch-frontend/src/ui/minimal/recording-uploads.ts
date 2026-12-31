import { DEFAULT_RECORDING_UPLOAD_MAX_BYTES } from '@esl-pipeline/contracts';

import type {
  AudioInputTopology,
  RecordingSourceAcquisitionResult,
  SttProvider,
} from '../../utils/api';
import {
  getRecordingUploadOperation,
  RecordingUploadPreDispatchError,
  RecordingUploadRejectedError,
  reserveRecordingUpload,
  setRecordingUploadSelection,
  uploadRecording,
} from '../../utils/api';

export interface RecordingUploadRequest {
  /** Stable across retries; a new file selection always gets a new one. */
  operationId: string;
  assignmentSessionId: string | null;
  studentId: string;
  sttProvider: SttProvider | null;
  audioTopology: AudioInputTopology;
  file: File;
}

export type RecordingUploadOutcome =
  | { kind: 'received'; source: RecordingSourceAcquisitionResult }
  /** Unlike a rejected file, a failed or canceled upload can be retried as the same operation. */
  | { kind: 'failed' | 'canceled' | 'rejected'; message: string };

export interface RecordingUpload {
  request: RecordingUploadRequest;
  progress: number;
  /** Null while bytes are still being sent. */
  settled: RecordingUploadOutcome | null;
  outcome: Promise<RecordingUploadOutcome>;
  subscribe: (onProgress: (progress: number) => void) => () => void;
  cancel: () => void;
  /** Settles, never rejects, once the server has numbered this choice or refused to. */
  reserved: Promise<void>;
  /** Set by cancel; a retry must select the upload again only after this has landed. */
  withdrawal: Promise<void> | null;
}

const STILL_PROCESSING =
  'The previous upload is still processing. It will resolve before another upload can start.';

/**
 * Uploads belong to the tab, not to the page that started them, so moving around the app neither
 * stops nor orphans one. The server keeps which assignment each upload was selected for.
 */
const uploads = new Map<string, RecordingUpload>();
const assignmentsWithUploads = new Set<string>();

/** The newest upload this tab is sending, or could still retry, for an assignment. */
export function findAssignmentUpload(assignmentSessionId: string): RecordingUpload | null {
  const own = [...uploads.values()].filter(
    (upload) => upload.request.assignmentSessionId === assignmentSessionId,
  );
  return own.at(-1) ?? null;
}

/** Whether a session read before now may already name an older source. */
export function hasUploadedForAssignment(assignmentSessionId: string): boolean {
  return assignmentsWithUploads.has(assignmentSessionId);
}

/** After logout this tab keeps no files of the previous account. A file still being sent arrives. */
export function forgetRecordingUploads(): void {
  uploads.clear();
  assignmentsWithUploads.clear();
  updateUnloadWarning();
}

export function startRecordingUpload(
  request: RecordingUploadRequest,
  previous?: RecordingUpload,
): RecordingUpload {
  const controller = new AbortController();
  // Choices made in this tab are numbered in the order they were made.
  const earlier = request.assignmentSessionId
    ? findAssignmentUpload(request.assignmentSessionId)?.reserved
    : undefined;
  const reservation = Promise.resolve(earlier).then(() => reserve(request));
  const listeners = new Set<(progress: number) => void>();
  const upload: RecordingUpload = {
    request,
    progress: 0,
    settled: null,
    withdrawal: null,
    reserved: reservation.catch(() => undefined),
    outcome: send(request, previous, reservation, controller.signal, (progress) => {
      upload.progress = progress;
      for (const listener of listeners) listener(progress);
    }).then((outcome) => {
      upload.settled = outcome;
      listeners.clear();
      // Only a retryable file is worth keeping for a later visit to the assignment.
      if (outcome.kind !== 'failed' && uploads.get(request.operationId) === upload) {
        uploads.delete(request.operationId);
      }
      updateUnloadWarning();
      return outcome;
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    cancel: () => {
      if (upload.settled) return;
      controller.abort();
      if (request.assignmentSessionId) {
        upload.withdrawal = upload.reserved
          .then(() => setRecordingUploadSelection(request.operationId, false))
          .catch(() => undefined);
      }
    },
  };
  // A new choice replaces whatever this assignment could still have retried.
  for (const [operationId, other] of uploads) {
    if (other.settled && other.request.assignmentSessionId === request.assignmentSessionId) {
      uploads.delete(operationId);
    }
  }
  uploads.set(request.operationId, upload);
  if (request.assignmentSessionId) assignmentsWithUploads.add(request.assignmentSessionId);
  updateUnloadWarning();
  return upload;
}

/** The server may receive a large file after a smaller one that was chosen later. */
async function reserve(request: RecordingUploadRequest): Promise<void> {
  if (!request.assignmentSessionId || request.file.size > DEFAULT_RECORDING_UPLOAD_MAX_BYTES)
    return;
  await reserveRecordingUpload(request.operationId, {
    assignmentSessionId: request.assignmentSessionId,
    ...uploadSettings(request),
  });
}

function uploadSettings(request: RecordingUploadRequest) {
  return {
    studentId: request.studentId,
    sttProvider: request.sttProvider ?? undefined,
    audioTopology:
      request.audioTopology === 'trusted_split_channels' ? request.audioTopology : undefined,
  };
}

async function send(
  request: RecordingUploadRequest,
  previous: RecordingUpload | undefined,
  reservation: Promise<void>,
  signal: AbortSignal,
  onProgress: (progress: number) => void,
): Promise<RecordingUploadOutcome> {
  try {
    await reservation;
    if (previous) {
      if (previous.withdrawal) {
        await previous.withdrawal;
        await setRecordingUploadSelection(request.operationId, true);
      }
      // A lost response may already have committed server-side. Resolve it before sending bytes again.
      const known = await getRecordingUploadOperation(request.operationId);
      if (known && isAcquired(known)) return { kind: 'received', source: known };
      if (known && known.status !== 'reclaimable') {
        return { kind: 'failed', message: STILL_PROCESSING };
      }
    }
    const source = await uploadRecording(request.file, {
      ...uploadSettings(request),
      assignmentSessionId: request.assignmentSessionId ?? undefined,
      uploadOperationId: request.operationId,
      signal,
      onProgress,
    });
    return { kind: 'received', source };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to upload recording.';
    if (
      error instanceof RecordingUploadPreDispatchError ||
      error instanceof RecordingUploadRejectedError
    ) {
      return { kind: 'rejected', message };
    }
    return signal.aborted
      ? { kind: 'canceled', message: 'Upload canceled.' }
      : { kind: 'failed', message };
  }
}

export function isAcquired(
  known: NonNullable<Awaited<ReturnType<typeof getRecordingUploadOperation>>>,
): known is RecordingSourceAcquisitionResult {
  return 'outcome' in known || 'source' in known;
}

/** Closing the tab is the one departure that does lose the bytes not sent yet. */
function warnBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = '';
}

function updateUnloadWarning(): void {
  const sending = [...uploads.values()].some((upload) => !upload.settled);
  if (sending) globalThis.addEventListener('beforeunload', warnBeforeUnload);
  else globalThis.removeEventListener('beforeunload', warnBeforeUnload);
}
