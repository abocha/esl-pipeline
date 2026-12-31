import type {
  AssignmentSessionDto,
  AssignmentSessionListResponse,
  ConfirmStudentAssignmentSessionRequest,
  UpdateAssignmentSessionRecoveryRequest,
} from '@esl-pipeline/contracts';

import type { BatchBackendConfig } from '../config/env.js';
import type { AssignmentSessionRecord } from '../domain/assignment-session-model.js';
import {
  AssignmentSessionRepositoryError,
  attachAssignmentSourceCandidate,
  confirmStudentAssignmentSession,
  countAssignmentSessionsForUser,
  getAssignmentSessionByIdForUser,
  getCanonicalAssignmentSessionBySourceRecording,
  isAssignmentConfirmedSourceCanonical,
  listAssignmentSessionsForUser,
  updateAssignmentSessionRecovery,
} from '../domain/assignment-session-repository.js';
import { getStudentById } from '../domain/student-repository.js';
import { getTranscriptByIdForWorkspace } from '../domain/transcript-repository.js';
import { withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import { isHistoricalAssignmentSession } from './historical-assignment.js';
import { requestLessonMemoryGeneration } from './request-lesson-memory-generation.js';
import {
  completeElapsedScheduledLessonForHomework,
  StudentScheduleBillingError,
} from './student-schedule-billing.js';
import { getTranscriptProcessingStatus } from './transcript-processing-status.js';
import { resolvePrimaryWorkspaceIdForUser } from './workspace-context.js';

export class AssignmentLessonConflictError extends Error {
  readonly code = 'assignment_lesson_changed';
  constructor(readonly session: AssignmentSessionDto) {
    super('Lesson changed. Review its charge before continuing. Your assignment link is saved.');
  }
}

export async function confirmStudentAssignmentSessionForUser(
  userId: string,
  request: ConfirmStudentAssignmentSessionRequest,
): Promise<AssignmentSessionDto> {
  const lessonId = request.lessonId ?? null;
  const workspaceId = await resolvePrimaryWorkspaceIdForUser(userId);
  const student = await getStudentById(request.studentId, { workspaceId });
  if (!student) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
  await validateLessonStudentPair(lessonId, request.studentId, workspaceId);
  const session = await confirmStudentAssignmentSession({
    userId,
    requestId: request.requestId,
    studentId: request.studentId,
    lessonId,
  });
  await completeLinkedElapsedLessonForHomework(userId, workspaceId, session, request);
  return toAssignmentSessionDto(session);
}

export async function updateAssignmentSessionRecoveryForUser(
  userId: string,
  sessionId: string,
  request: UpdateAssignmentSessionRecoveryRequest,
): Promise<AssignmentSessionDto> {
  if (request.patch.lessonId !== undefined) {
    const existing = await getAssignmentSessionByIdForUser(sessionId, userId);
    if (existing) {
      const workspaceId = await resolvePrimaryWorkspaceIdForUser(userId);
      await validateLessonStudentPair(request.patch.lessonId, existing.studentId, workspaceId);
    }
  }
  const session = await updateAssignmentSessionRecovery({
    id: sessionId,
    userId,
    expectedRevision: request.expectedRevision,
    patch: request.patch,
  });
  const workspaceId = await resolvePrimaryWorkspaceIdForUser(userId);
  await completeLinkedElapsedLessonForHomework(userId, workspaceId, session, request);
  return toAssignmentSessionDto(session);
}

export async function attachAssignmentSourceForUser(
  userId: string,
  sessionId: string,
  request: import('@esl-pipeline/contracts').AttachAssignmentSourceRequest,
): Promise<import('@esl-pipeline/contracts').AttachAssignmentSourceResponse> {
  const result = await attachAssignmentSourceCandidate({
    id: sessionId,
    userId,
    expectedRevision: request.expectedRevision,
    recordingId: request.recordingId,
    transcriptId: request.transcriptId,
  });
  return { outcome: result.outcome, session: toAssignmentSessionDto(result.session) };
}

export async function getAssignmentSessionForUser(
  userId: string,
  sessionId: string,
  config?: BatchBackendConfig,
): Promise<AssignmentSessionDto | null> {
  const requested = await getAssignmentSessionByIdForUser(sessionId, userId);
  if (requested && (await isHistoricalAssignmentSession(requested))) {
    return { ...toAssignmentSessionDto(requested), historicalReadOnly: true };
  }
  const session = requested ? await resolveCanonicalSourceSession(userId, requested) : null;
  if (session && (await isHistoricalAssignmentSession(session)))
    return { ...toAssignmentSessionDto(session), historicalReadOnly: true };
  if (session && config) await reconcileConfirmedSourceMemory(session, config);
  return session
    ? {
        ...toAssignmentSessionDto(session),
        ...(session.homeworkIntent === 'none'
          ? { transcriptProcessing: await getTranscriptProcessingStatus(session.id) }
          : {}),
      }
    : null;
}

export async function listAssignmentSessionsForUserDto(
  userId: string,
  limit: number,
  scope: 'active' | 'history' = 'active',
  offset = 0,
): Promise<AssignmentSessionListResponse> {
  const boundedLimit = Math.min(Math.max(limit, 1), 50);
  const [sessions, total] = await Promise.all([
    listAssignmentSessionsForUser(userId, boundedLimit, scope, offset),
    countAssignmentSessionsForUser(userId, scope),
  ]);
  return {
    sessions: await Promise.all(
      sessions.map(async (session) => ({
        ...toAssignmentSessionDto(session),
        historicalReadOnly: await isHistoricalAssignmentSession(session),
      })),
    ),
    total,
    limit: boundedLimit,
  };
}

export function toAssignmentSessionDto(session: AssignmentSessionRecord): AssignmentSessionDto {
  return {
    id: session.id,
    homeworkIntent: session.homeworkIntent,
    transcriptCompletedAt: session.transcriptCompletedAt?.toISOString() ?? null,
    transcriptCompletionHistory: session.transcriptCompletionHistory,
    completionKind:
      session.confirmedStep === 'share'
        ? 'homework'
        : session.homeworkIntent === 'none' && session.transcriptCompletedAt
          ? 'transcript_only'
          : null,
    userId: session.userId,
    studentId: session.studentId,
    lessonId: session.lessonId,
    recordingId: session.recordingId,
    transcriptId: session.transcriptId,
    promptPackageId: session.promptPackageId,
    draftId: session.draftId,
    revision: session.revision,
    confirmedStep: session.confirmedStep,
    confirmed: session.confirmed,
    publishTarget: session.publishTarget,
    selectedTtsProvider: session.selectedTtsProvider,
    selectedTtsStrategy: session.selectedTtsStrategy,
    selectedTtsModel: session.selectedTtsModel,
    selectedPreset: session.selectedPreset,
    selectedGenerationProvider: session.selectedGenerationProvider,
    selectedGenerationModel: session.selectedGenerationModel,
    teacherNotes: session.teacherNotes,
    ...(session.material ? { material: session.material } : {}),
    selectedProfileId: session.selectedProfileId,
    selectedProfileRevisionId: session.selectedProfileRevisionId,
    selectedProfileRevisionHash: session.selectedProfileRevisionHash,
    shareJobId: session.shareJobId,
    pendingSourceUploadId: session.pendingSourceUploadId ?? null,
    generation: session.generation ?? null,
    createdAt: session.createdAt.toISOString(),
    updatedAt: session.updatedAt.toISOString(),
  };
}

async function completeLinkedElapsedLessonForHomework(
  userId: string,
  workspaceId: string,
  session: AssignmentSessionRecord,
  expected: {
    expectedLessonPlannedCharge?: boolean | null;
    expectedLessonStatus?: import('@esl-pipeline/contracts').StudentLessonStatus;
  },
): Promise<void> {
  if (!session.lessonId) return;
  try {
    await completeElapsedScheduledLessonForHomework(
      workspaceId,
      session.studentId,
      session.lessonId,
      userId,
      expected.expectedLessonPlannedCharge !== undefined ||
        expected.expectedLessonStatus !== undefined
        ? {
            plannedCharge: expected.expectedLessonPlannedCharge,
            status: expected.expectedLessonStatus,
          }
        : undefined,
    );
  } catch (error) {
    if (error instanceof StudentScheduleBillingError && error.code === 'lesson_conflict') {
      throw new AssignmentLessonConflictError(toAssignmentSessionDto(session));
    }
    throw error;
  }
}

async function validateLessonStudentPair(
  lessonId: string | null,
  studentId: string,
  workspaceId: string,
): Promise<void> {
  if (!lessonId) return;
  const belongsToStudent = await withPgClient(async (client) => {
    const result = await client.query(
      `SELECT 1 FROM student_lessons sl
       JOIN students s ON s.id = sl.student_id
       WHERE sl.id = $1 AND sl.student_id = $2 AND s.workspace_id = $3`,
      [lessonId, studentId, workspaceId],
    );
    return (result.rowCount ?? 0) > 0;
  });
  if (!belongsToStudent) {
    throw new Error('Assignment session lesson must belong to the selected student');
  }
}

async function resolveCanonicalSourceSession(
  userId: string,
  session: AssignmentSessionRecord,
): Promise<AssignmentSessionRecord> {
  const transcriptId = session.transcriptId;
  const canResolvePartialSource =
    session.confirmedStep === 'student' &&
    session.recordingId === null &&
    transcriptId !== null &&
    session.promptPackageId === null &&
    session.draftId === null &&
    session.shareJobId === null;
  if (!canResolvePartialSource) return session;

  const workspaceId = await resolvePrimaryWorkspaceIdForUser(userId);
  const transcript = await getTranscriptByIdForWorkspace(transcriptId, workspaceId);
  if (!transcript) return session;
  const canonical = await getCanonicalAssignmentSessionBySourceRecording({
    userId,
    studentId: session.studentId,
    recordingId: transcript.recordingId,
  });
  if (!canonical || canonical.id === session.id || canonical.studentId !== session.studentId) {
    return session;
  }
  logger.info('Assignment source alias resolved to canonical session', {
    event: 'assignment_source_alias_resolved',
    requestedAssignmentSessionId: session.id,
    canonicalAssignmentSessionId: canonical.id,
    recordingId: transcript.recordingId,
    userId,
  });
  return canonical;
}

async function reconcileConfirmedSourceMemory(
  session: AssignmentSessionRecord,
  config: BatchBackendConfig,
): Promise<void> {
  const source = session.confirmed.source;
  if (!source) return;
  if (!(await isAssignmentConfirmedSourceCanonical(session.id, session.userId))) return;
  try {
    await requestLessonMemoryGeneration({
      config,
      params: {
        studentId: session.studentId,
        transcriptId: source.transcriptId,
        recordingId: source.recordingId,
        lessonId: source.lessonId,
        sourceStorageUri: source.transcriptStorageUri,
        sourceContentHash: source.transcriptHash,
        trigger: 'replay',
        retryTerminal: false,
        assignmentSessionId: session.id,
      },
    });
  } catch (error) {
    logger.warn('Confirmed lesson-memory intent reconciliation failed during session load', {
      event: 'confirmed_lesson_memory_reconcile_failed',
      assignmentSessionId: session.id,
      transcriptId: source.transcriptId,
      sourceContentHash: source.transcriptHash,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
