import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';

import type {
  AssignmentConfirmedSnapshot,
  AssignmentConfirmedStep,
  AssignmentGenerationRecovery,
  AssignmentGenerationSummary,
  AssignmentInvalidatedArtifact,
  AssignmentMaterial,
  ConfirmAssignmentSessionStepRequest,
  FinishTranscriptAssignmentSessionRequest,
  GenerationProvider,
  PublishAssignmentCorrectionRequest,
  PublishTarget,
  TranscriptCompletionEvent,
  TtsProviderId,
  TtsStrategy,
} from '@esl-pipeline/contracts';
import {
  AssignmentMaterialSchema,
  ConfirmedAssignmentMaterialSchema,
  composeAssignmentMaterialNotes,
  effectiveAssignmentMaterial,
} from '@esl-pipeline/contracts';
import { ASSIGNMENT_HTML_RENDERER_VERSION } from '@esl-pipeline/html-publisher';

import { draftArtifact, readAssignmentArtifact } from '../application/assignment-artifact.js';
import {
  HistoricalAssignmentReadOnlyError,
  isHistoricalAssignmentSession,
  requireTypedAssignment,
} from '../application/historical-assignment.js';
import { withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import { ArtifactWorkingConflictError } from './artifact-working-conflict.js';
import {
  AssignmentConfirmedSnapshotSchema,
  type AssignmentSessionRecord,
} from './assignment-session-model.js';
import type { DraftRecord } from './draft-model.js';
import { getDraftByIdForUpdate, keepWorkingVersion } from './draft-repository.js';
import { assignmentGenerationSql, findUnsettledHomeworkRun } from './homework-generations.js';
import { CORRECTION_RESERVATION_MESSAGE } from './job-action-history-model.js';
import { insertJobActionHistory } from './job-action-history-repository.js';
import { JobActionType } from './job-actions.js';
import type { JobRecord } from './job-model.js';
import {
  getJobById,
  type InsertJobParams,
  insertApprovalJob,
  insertJob,
  resetFailedAssignmentCorrectionJob,
} from './job-repository.js';
import {
  reconcileInitialEnrichmentIntent,
  unansweredEnrichmentSql,
} from './profile-initial-enrichment-repository.js';
import { assignmentPackageSourceSql } from './prompt-package-repository.js';
import { setStudentActivityActor } from './student-activity-recording.js';
import { getTranscriptByIdForUpdateForUser } from './transcript-repository.js';

export const ACTIVE_ASSIGNMENT_SESSION_SQL = `confirmed_step <> 'share' AND transcript_completed_at IS NULL`;

// Uploads name their assignment since migration 0103 (ESL-188). Before this instant, which is
// after that release, an uploaded recording may belong to a session that holds no link to it.
const UNLINKED_UPLOAD_CUTOFF = '2027-01-01T00:00:00Z';

// A session in which only the learner (and perhaps the lesson) was chosen. It stays stored and
// opens by link or from its lesson; only the unfinished list and its total leave it out. Any
// doubt keeps a session listed. The selected profile revision and the default material are
// ignored because the editor saves them by itself. A pasted transcript has no upload record, so
// an unlinked one close to the session keeps it listed regardless of the cutoff.
const EMPTY_ASSIGNMENT_SESSION_SQL = `confirmed_step = 'student'
  AND homework_intent = 'create'
  AND homework_started_from_revision IS NULL
  AND jsonb_array_length(transcript_completion_history) = 0
  AND num_nonnulls(recording_id, transcript_id, prompt_package_id, draft_id, share_job_id,
    publish_target, selected_profile_id, selected_preset, selected_tts_provider,
    selected_tts_strategy, selected_tts_model, selected_generation_provider,
    selected_generation_model) = 0
  AND NULLIF(btrim(teacher_notes), '') IS NULL
  AND (material IS NULL
    OR material = '{"mode":"generated","sourceUrl":"","sourceText":"","sourceTextUrl":""}'::jsonb)
  AND NOT EXISTS (SELECT 1 FROM recording_upload_operations u
    WHERE u.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM recording_upload_operations u
    WHERE u.canonical_assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM prompt_packages p
    WHERE p.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM assignment_draft_versions v
    WHERE v.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM assignment_source_bindings b
    WHERE b.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM lesson_memory_entries m
    WHERE m.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM profile_initial_enrichment_operations e
    WHERE e.student_id = assignment_sessions.student_id
      AND e.assignment_session_id = assignment_sessions.id)
  AND NOT EXISTS (SELECT 1 FROM recordings r
    WHERE r.student_id = assignment_sessions.student_id
      AND r.created_at >= assignment_sessions.created_at
      AND r.created_at < assignment_sessions.created_at + INTERVAL '24 hours'
      AND (r.source = 'manual_transcript' OR r.created_at < '${UNLINKED_UPLOAD_CUTOFF}')
      AND NOT EXISTS (SELECT 1 FROM assignment_source_bindings b WHERE b.recording_id = r.id)
      AND NOT EXISTS (SELECT 1 FROM recording_upload_operations u
        WHERE u.final_recording_id = r.id AND u.assignment_session_id IS NOT NULL))`;

const ASSIGNMENT_SESSION_LIST_SQL = {
  active: `${ACTIVE_ASSIGNMENT_SESSION_SQL} AND NOT (${EMPTY_ASSIGNMENT_SESSION_SQL})`,
  history: `(confirmed_step = 'share' OR jsonb_array_length(transcript_completion_history) > 0)`,
};

// Once publication is authorized, a Share keeps that phase or its URL token through failure,
// cancellation and retry, so a page may exist. Jobs without a typed artifact predate these
// checkpoints and prove nothing.
export const POSSIBLY_PUBLIC_SHARE_SQL = `((j.assignment_artifact IS NULL
  OR j.share_phase IN ('authorized', 'review_required')
  OR j.share_token IS NOT NULL OR j.html_url IS NOT NULL) IS TRUE)`;

// A cancellation frees the lesson only when no page can exist.
export const CLEARLY_CANCELLED_SHARE_SQL = `(j.state = 'failed' AND j.error ILIKE 'cancelled%'
  AND NOT ${POSSIBLY_PUBLIC_SHARE_SQL})`;

// A session cannot replace its Share job, so a clearly-cancelled unconfirmed reservation
// cannot continue and does not occupy the lesson's active unfinished slot.
export const RESUMABLE_LESSON_ASSIGNMENT_SESSION_SQL = `${ACTIVE_ASSIGNMENT_SESSION_SQL}
  AND NOT EXISTS (
    SELECT 1 FROM jobs j
    WHERE j.id = assignment_sessions.share_job_id AND ${CLEARLY_CANCELLED_SHARE_SQL}
  )`;

interface AssignmentSessionRow {
  homework_intent: 'create' | 'none';
  transcript_completed_at: Date | null;
  transcript_completion_history: TranscriptCompletionEvent[];
  homework_started_from_revision: number | null;
  id: string;
  user_id: string;
  student_id: string;
  lesson_id: string | null;
  recording_id: string | null;
  transcript_id: string | null;
  prompt_package_id: string | null;
  draft_id: string | null;
  revision: number;
  confirmed_step: AssignmentConfirmedStep;
  confirmed_snapshot: unknown;
  creation_request_id: string | null;
  publish_target: PublishTarget | null;
  selected_tts_provider: TtsProviderId | null;
  selected_tts_strategy: TtsStrategy | null;
  selected_tts_model: string | null;
  selected_preset: string | null;
  selected_generation_provider: GenerationProvider | null;
  selected_generation_model: string | null;
  teacher_notes: string | null;
  material: AssignmentMaterial | null;
  selected_profile_id: string | null;
  selected_profile_revision_id: string | null;
  selected_profile_revision_hash: string | null;
  share_job_id: string | null;
  pending_source_upload_id: string | null;
  generation: AssignmentGenerationSummary | null;
  created_at: Date;
  updated_at: Date;
}

export interface ConfirmStudentAssignmentSessionParams {
  userId: string;
  requestId: string;
  studentId: string;
  lessonId: string | null;
}

export interface AssignmentSessionRecoveryPatch {
  homeworkIntent?: 'create' | 'none';
  lessonId?: string | null;
  recordingId?: string | null;
  transcriptId?: string | null;
  promptPackageId?: string | null;
  draftId?: string | null;
  publishTarget?: PublishTarget | null;
  selectedTtsProvider?: TtsProviderId | null;
  selectedTtsStrategy?: TtsStrategy | null;
  selectedTtsModel?: string | null;
  selectedPreset?: string | null;
  selectedGenerationProvider?: GenerationProvider | null;
  selectedGenerationModel?: string | null;
  teacherNotes?: string | null;
  material?: AssignmentMaterial;
  selectedProfileRevisionId?: string | null;
  selectedProfileRevisionHash?: string | null;
}

export interface UpdateAssignmentSessionRecoveryParams {
  id: string;
  userId: string;
  expectedRevision: number;
  patch: AssignmentSessionRecoveryPatch;
}

export interface AttachAssignmentSourceParams {
  id: string;
  userId: string;
  expectedRevision: number;
  recordingId: string;
  transcriptId: string;
}

export type AttachAssignmentSourceResult =
  | { outcome: 'source_attached'; session: AssignmentSessionRecord }
  | { outcome: 'existing_assignment_resumed'; session: AssignmentSessionRecord };

export interface ConfirmAssignmentSessionStepPersistenceParams {
  id: string;
  userId: string;
  request: ConfirmAssignmentSessionStepRequest;
  lessonMemory?: { schemaVersion: string; provider: string; model: string; requestedAt: Date };
  /** Finish preserves terminal memory outcomes already attached to the exact source. */
  retryTerminalLessonMemory?: boolean;
}

export interface ConfirmedLessonMemoryIntent {
  outcome: 'created' | 'pending_exists';
  entryId: string;
  studentId: string;
  transcriptId: string;
  recordingId: string;
  lessonId: string | null;
  sourceStorageUri: string;
  sourceContentHash: string;
  provider: string;
  model: string;
}

export interface ConfirmAssignmentSessionStepPersistenceResult {
  session: AssignmentSessionRecord;
  invalidated: AssignmentInvalidatedArtifact[];
  lessonMemoryIntent: ConfirmedLessonMemoryIntent | null;
}

export type AssignmentShareJobConfig = Omit<
  InsertJobParams,
  | 'id'
  | 'recordingId'
  | 'transcriptId'
  | 'promptPackageId'
  | 'draftId'
  | 'studentId'
  | 'lessonId'
  | 'userId'
  | 'md'
  | 'mdStorageUri'
>;

export interface ReserveAssignmentShareParams {
  sessionId: string;
  userId: string;
  expectedRevision: number;
  requestId: string;
  jobConfig: AssignmentShareJobConfig;
}

export interface PublishAssignmentCorrectionJobParams {
  userId: string;
  publishedJobId: string;
  request: PublishAssignmentCorrectionRequest;
}

export interface PublishAssignmentCorrectionJobResult {
  job: JobRecord;
  created: boolean;
}

const RETURNING_COLUMNS = `
  homework_intent, transcript_completed_at, transcript_completion_history, homework_started_from_revision,
  id, user_id, student_id, lesson_id, recording_id, transcript_id,
  prompt_package_id, draft_id, revision, confirmed_step, confirmed_snapshot,
  creation_request_id, publish_target, selected_tts_provider, selected_tts_strategy,
  selected_tts_model, selected_preset, selected_generation_provider,
  selected_generation_model, teacher_notes, material, selected_profile_id,
  selected_profile_revision_id, selected_profile_revision_hash, share_job_id,
  (SELECT upload.operation_uuid FROM recording_upload_operations upload
   WHERE upload.assignment_session_id = assignment_sessions.id
     AND upload.source_selection = 'pending'
   ORDER BY upload.source_selection_order DESC LIMIT 1) AS pending_source_upload_id,
  ${assignmentGenerationSql} AS generation,
  created_at, updated_at
`;

const RECOVERY_COLUMNS = {
  homeworkIntent: 'homework_intent',
  lessonId: 'lesson_id',
  recordingId: 'recording_id',
  transcriptId: 'transcript_id',
  promptPackageId: 'prompt_package_id',
  draftId: 'draft_id',
  publishTarget: 'publish_target',
  selectedTtsProvider: 'selected_tts_provider',
  selectedTtsStrategy: 'selected_tts_strategy',
  selectedTtsModel: 'selected_tts_model',
  selectedPreset: 'selected_preset',
  selectedGenerationProvider: 'selected_generation_provider',
  selectedGenerationModel: 'selected_generation_model',
  teacherNotes: 'teacher_notes',
  material: 'material',
  selectedProfileRevisionId: 'selected_profile_revision_id',
  selectedProfileRevisionHash: 'selected_profile_revision_hash',
} as const satisfies Record<keyof AssignmentSessionRecoveryPatch, string>;

export class AssignmentSessionRepositoryError extends Error {
  constructor(
    readonly code:
      | 'ASSIGNMENT_SESSION_NOT_FOUND'
      | 'ASSIGNMENT_SESSION_COMPLETED'
      | 'ASSIGNMENT_SESSION_SHARE_IN_PROGRESS'
      | 'ASSIGNMENT_HOMEWORK_INTENT_CONFLICT'
      | 'ASSIGNMENT_GENERATION_IN_PROGRESS'
      | 'ASSIGNMENT_GENERATION_RESULT_WAITING',
  ) {
    super(code);
    this.name = 'AssignmentSessionRepositoryError';
  }
}

export class AssignmentSessionRevisionConflictError extends Error {
  readonly code = 'ASSIGNMENT_SESSION_REVISION_CONFLICT';

  constructor(readonly session: AssignmentSessionRecord) {
    super('Assignment session changed before this recovery update.');
    this.name = 'AssignmentSessionRevisionConflictError';
  }
}

export class AssignmentSourceOwnershipConflictError extends Error {
  readonly code = 'ASSIGNMENT_SOURCE_ALREADY_OWNED';

  constructor(readonly session: AssignmentSessionRecord) {
    super('This lesson source already belongs to another assignment.');
    this.name = 'AssignmentSourceOwnershipConflictError';
  }
}

export class AssignmentRecoveryLineageError extends Error {
  readonly code = 'ASSIGNMENT_RECOVERY_LINEAGE_INVALID';

  constructor() {
    super('Assignment recovery cannot combine a prompt with a draft from another prompt.');
    this.name = 'AssignmentRecoveryLineageError';
  }
}

export class AssignmentSourceIdentityRequiredError extends Error {
  readonly code = 'SOURCE_IDENTITY_REQUIRED';

  constructor() {
    super('This historical source must be reacquired before it can become canonical.');
    this.name = 'AssignmentSourceIdentityRequiredError';
  }
}

export class AssignmentSessionRequestConflictError extends Error {
  readonly code = 'ASSIGNMENT_SESSION_REQUEST_CONFLICT';

  constructor(readonly session: AssignmentSessionRecord) {
    super('Student confirmation request ID was already used with different input.');
    this.name = 'AssignmentSessionRequestConflictError';
  }
}

export class AssignmentLessonSessionConflictError extends Error {
  readonly code = 'ASSIGNMENT_LESSON_ALREADY_ACTIVE';

  constructor(readonly session: AssignmentSessionRecord) {
    super('An unfinished assignment session already exists for this lesson.');
    this.name = 'AssignmentLessonSessionConflictError';
  }
}

export class AssignmentCorrectionError extends Error {
  constructor(
    readonly code:
      | 'ASSIGNMENT_CORRECTION_NOT_FOUND'
      | 'ASSIGNMENT_CORRECTION_PARENT_INVALID'
      | 'ASSIGNMENT_CORRECTION_SESSION_LINEAGE_INVALID'
      | 'ASSIGNMENT_CORRECTION_DRAFT_CONFLICT'
      | 'ASSIGNMENT_CORRECTION_REQUEST_CONFLICT',
  ) {
    super(code);
    this.name = 'AssignmentCorrectionError';
  }
}

export class AssignmentSessionConfirmationError extends Error {
  constructor(
    readonly code:
      | 'ASSIGNMENT_STEP_PREREQUISITE_MISSING'
      | 'ASSIGNMENT_STEP_LINEAGE_INVALID'
      | 'ASSIGNMENT_STEP_SPEAKER_ROLE_MAPPING_REQUIRED'
      | 'ASSIGNMENT_STEP_ARTIFACT_NOT_FOUND'
      | 'ASSIGNMENT_STEP_SOURCE_NOT_ATTACHED'
      | 'ASSIGNMENT_STEP_PROFILE_STALE'
      | 'ASSIGNMENT_STEP_PROFILE_PREPARING',
  ) {
    super(code);
    this.name = 'AssignmentSessionConfirmationError';
  }
}

export class AssignmentSessionShareError extends Error {
  constructor(
    readonly code:
      | 'ASSIGNMENT_SHARE_PREREQUISITE_MISSING'
      | 'ASSIGNMENT_SHARE_DIRTY_RECOVERY'
      | 'ASSIGNMENT_SHARE_REQUEST_CONFLICT'
      | 'ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID',
  ) {
    super(code);
    this.name = 'AssignmentSessionShareError';
  }
}

export async function confirmAssignmentSessionStepPersistence(
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      if (params.request.step === 'source' && params.request.lessonId) {
        await lockLessonRow(client, params.request.lessonId);
      }
      const current = await lockOpenHomeworkSession(client, params);
      const result = await confirmLockedStep(client, current, params);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

/** Locks an assignment whose homework can still change, or says why it cannot. */
export async function lockOpenHomeworkSession(
  client: PoolClient,
  params: { id: string; userId: string },
): Promise<AssignmentSessionRecord> {
  const locked = await client.query<AssignmentSessionRow>(
    `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
     WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [params.id, params.userId],
  );
  const row = locked.rows[0];
  if (!row) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
  const current = mapRow(row);
  await requireExecutableSession(client, current);
  if (current.homeworkIntent !== 'create') {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
  }
  if (current.confirmedStep === 'share' || current.transcriptCompletedAt) {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_COMPLETED');
  }
  if (current.shareJobId) {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_SHARE_IN_PROGRESS');
  }
  return current;
}

/** The only command allowed to confirm an unfinished no-homework source. */
export async function finishTranscriptAssignmentSessionPersistence(params: {
  id: string;
  userId: string;
  request: FinishTranscriptAssignmentSessionRequest;
  lessonMemory: NonNullable<ConfirmAssignmentSessionStepPersistenceParams['lessonMemory']>;
}): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const locked = await client.query<AssignmentSessionRow>(
        `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [params.id, params.userId],
      );
      if (!locked.rows[0])
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
      const current = mapRow(locked.rows[0]);
      await requireExecutableSession(client, current);
      if (current.homeworkIntent !== 'none') {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
      }
      const last = current.transcriptCompletionHistory.at(-1);
      if (current.transcriptCompletedAt) {
        if (
          last &&
          last.expectedRevision === params.request.expectedRevision &&
          last.resultingRevision === current.revision &&
          last.completedAt === current.transcriptCompletedAt.toISOString() &&
          isDeepStrictEqual(last.source, current.confirmed.source) &&
          finishSourceMatches(last.source, params.request)
        ) {
          await client.query('COMMIT');
          return { session: current, invalidated: [], lessonMemoryIntent: null };
        }
        throw new AssignmentSessionRevisionConflictError(current);
      }
      await assertNoHomeworkDownstreamState(client, current);
      if (current.lessonId !== params.request.lessonId) {
        throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
      }
      // Lock before checking the reviewed hash; the same locked primitive below
      // validates version, source authority, speaker mapping and nullable lesson.
      await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [current.studentId]);
      const reviewed = await getTranscriptByIdForUpdateForUser(
        client,
        params.request.transcriptId,
        params.userId,
      );
      if (
        !reviewed ||
        reviewed.contentHash !== params.request.transcriptHash ||
        reviewed.workingVersion !== params.request.transcriptWorkingVersion
      ) {
        throw new AssignmentSessionRevisionConflictError(current);
      }
      const confirmation = await confirmLockedSource(client, current, {
        ...params,
        request: { ...params.request, step: 'source' },
        retryTerminalLessonMemory: false,
      });
      const completedAt = new Date().toISOString();
      const event: TranscriptCompletionEvent = {
        completedAt,
        expectedRevision: params.request.expectedRevision,
        resultingRevision: confirmation.session.revision + 1,
        studentId: current.studentId,
        source: confirmation.session.confirmed.source!,
      };
      const updated = await client.query<AssignmentSessionRow>(
        `UPDATE assignment_sessions SET transcript_completed_at = $2,
           transcript_completion_history = transcript_completion_history || $3::jsonb,
           revision = revision + 1, updated_at = NOW()
         WHERE id = $1 RETURNING ${RETURNING_COLUMNS}`,
        [current.id, completedAt, JSON.stringify([event])],
      );
      await client.query('COMMIT');
      return { ...confirmation, session: mapRow(updated.rows[0]!) };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

function finishSourceMatches(
  source: NonNullable<AssignmentConfirmedSnapshot['source']>,
  request: FinishTranscriptAssignmentSessionRequest,
): boolean {
  return (
    source.lessonId === request.lessonId &&
    source.recordingId === request.recordingId &&
    source.transcriptId === request.transcriptId &&
    source.transcriptWorkingVersion === request.transcriptWorkingVersion &&
    source.transcriptHash === request.transcriptHash
  );
}

export async function startHomeworkAssignmentSessionPersistence(params: {
  id: string;
  userId: string;
  expectedRevision: number;
}): Promise<AssignmentSessionRecord> {
  return withPgClient(async (client) => {
    let prelockedLessonId: string | null | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await client.query('BEGIN');
      try {
        await setStudentActivityActor(client, params.userId);
        if (prelockedLessonId === undefined) {
          const peek = await client.query<{ lesson_id: string | null }>(
            `SELECT lesson_id FROM assignment_sessions WHERE id = $1 AND user_id = $2`,
            [params.id, params.userId],
          );
          prelockedLessonId = peek.rows[0]?.lesson_id ?? null;
        }
        if (prelockedLessonId) {
          await lockLessonRow(client, prelockedLessonId);
        }
        const locked = await client.query<AssignmentSessionRow>(
          `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [params.id, params.userId],
        );
        if (!locked.rows[0])
          throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
        const current = mapRow(locked.rows[0]);
        await requireExecutableSession(client, current);
        if (
          current.homeworkIntent === 'create' &&
          current.homeworkStartedFromRevision === params.expectedRevision &&
          current.revision === params.expectedRevision + 1
        ) {
          await client.query('COMMIT');
          return current;
        }
        assertExpectedRevision(current, params.expectedRevision);
        if (current.homeworkIntent !== 'none' || !current.transcriptCompletedAt) {
          throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
        }
        if (current.lessonId && current.lessonId !== prelockedLessonId) {
          await client.query('ROLLBACK');
          prelockedLessonId = current.lessonId;
          continue;
        }
        if (current.lessonId) {
          const active = await findActiveLessonSession(
            client,
            params.userId,
            current.lessonId,
            current.id,
          );
          if (active) {
            throw new AssignmentLessonSessionConflictError(active);
          }
        }
        await assertConfirmedSourceIsCurrent(client, current, params.userId);
        const updated = await client.query<AssignmentSessionRow>(
          `UPDATE assignment_sessions SET homework_intent = 'create', transcript_completed_at = NULL,
             homework_started_from_revision = $2, revision = revision + 1, updated_at = NOW()
           WHERE id = $1 RETURNING ${RETURNING_COLUMNS}`,
          [current.id, params.expectedRevision],
        );
        await client.query('COMMIT');
        return mapRow(updated.rows[0]!);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
  });
}

async function assertNoHomeworkDownstreamState(
  client: PoolClient,
  current: AssignmentSessionRecord,
): Promise<void> {
  const artifacts = await client.query(
    `SELECT 1 FROM prompt_packages WHERE assignment_session_id = $1 LIMIT 1`,
    [current.id],
  );
  if (
    current.confirmed.context ||
    current.confirmed.create ||
    current.promptPackageId ||
    current.draftId ||
    current.shareJobId ||
    current.confirmedStep === 'share' ||
    artifacts.rows[0]
  ) {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
  }
}

async function confirmLockedStep(
  client: PoolClient,
  current: AssignmentSessionRecord,
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  switch (params.request.step) {
    case 'source':
      return confirmLockedSource(client, current, params);
    case 'context':
      return confirmLockedContext(client, current, params);
    case 'create':
      return confirmLockedCreate(client, current, params);
    default:
      return assertNever(params.request);
  }
}

async function confirmLockedSource(
  client: PoolClient,
  current: AssignmentSessionRecord,
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  const request = params.request as Extract<
    ConfirmAssignmentSessionStepRequest,
    { step: 'source' }
  >;
  assertExpectedRevision(current, request.expectedRevision);
  if (
    current.recordingId !== request.recordingId ||
    current.transcriptId !== request.transcriptId
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_SOURCE_NOT_ATTACHED');
  }
  // Homework is now built on this source, so an upload selected before must not replace it.
  await settleSourceUploads(client, current.id);
  // Source authority and lesson publication share this root; take it before
  // transcript, binding, or memory-row locks (including identical reconfirmation).
  await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [current.studentId]);
  const transcript = await getTranscriptByIdForUpdateForUser(
    client,
    request.transcriptId,
    params.userId,
  );
  if (!transcript)
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_ARTIFACT_NOT_FOUND');
  if (
    transcript.recordingId !== request.recordingId ||
    transcript.workingVersion === null ||
    transcript.contentHash === null
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
  }
  if (transcript.workingVersion !== request.transcriptWorkingVersion) {
    throw new ArtifactWorkingConflictError(transcript);
  }
  const recording = await client.query<{
    student_id: string | null;
    audio_topology: string | null;
    source_identity_kind: 'audio' | 'manual_transcript' | null;
    source_fingerprint_scheme: string | null;
    source_fingerprint: string | null;
  }>(
    `SELECT r.student_id, r.audio_topology, r.source_identity_kind,
            r.source_fingerprint_scheme, r.source_fingerprint
     FROM recordings r
     JOIN students s ON s.id = r.student_id AND s.workspace_id = r.workspace_id
     JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id AND wm.user_id = $2
     WHERE r.id = $1`,
    [request.recordingId, params.userId],
  );
  if (!recording.rows[0] || recording.rows[0].student_id !== current.studentId) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
  }
  const sourceIdentity = recording.rows[0];
  if (
    !sourceIdentity.source_identity_kind ||
    !sourceIdentity.source_fingerprint_scheme ||
    !sourceIdentity.source_fingerprint
  ) {
    throw new AssignmentSourceIdentityRequiredError();
  }
  const binding = await client.query<{
    assignment_session_id: string;
    binding_role: 'confirmed' | 'working';
  }>(
    `SELECT assignment_session_id, binding_role
     FROM assignment_source_bindings
     WHERE user_id = $1 AND student_id = $2 AND source_identity_kind = $3
       AND source_fingerprint_scheme = $4 AND source_fingerprint = $5
     FOR UPDATE`,
    [
      params.userId,
      current.studentId,
      sourceIdentity.source_identity_kind,
      sourceIdentity.source_fingerprint_scheme,
      sourceIdentity.source_fingerprint,
    ],
  );
  if (binding.rows[0]?.assignment_session_id !== current.id) {
    if (binding.rows[0]) {
      const owner = await findOwnedById(
        client,
        binding.rows[0].assignment_session_id,
        params.userId,
      );
      if (owner) throw new AssignmentSourceOwnershipConflictError(mapRow(owner));
    }
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_SOURCE_NOT_ATTACHED');
  }
  if (
    recording.rows[0].audio_topology === 'mixed_recording' &&
    !hasTutorConfirmedSpeakerRoleMapping(transcript.summaryJson ?? null, transcript)
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_SPEAKER_ROLE_MAPPING_REQUIRED');
  }
  if (request.lessonId) {
    const lesson = await client.query(
      `SELECT 1 FROM student_lessons sl
       JOIN students s ON s.id = sl.student_id
       JOIN workspace_memberships wm ON wm.workspace_id = s.workspace_id
       WHERE sl.id = $1 AND sl.student_id = $2 AND wm.user_id = $3`,
      [request.lessonId, current.studentId, params.userId],
    );
    if (!lesson.rows[0]) {
      throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
    }
    if (current.lessonId !== request.lessonId) {
      const active = await findActiveLessonSession(
        client,
        params.userId,
        request.lessonId,
        current.id,
      );
      if (active) {
        throw new AssignmentLessonSessionConflictError(active);
      }
    }
  }

  // Source confirmation and the retained-audio deletion request are one
  // authoritative transaction. Replays repair a missing request timestamp but
  // never reset attempts or move an in-progress/final lifecycle backwards.
  await client.query(
    `UPDATE recordings
     SET audio_lifecycle = CASE WHEN audio_lifecycle = 'retained' THEN 'pending' ELSE audio_lifecycle END,
         audio_deletion_requested_at = CASE
           WHEN audio_lifecycle = 'not_retained' THEN audio_deletion_requested_at
           ELSE COALESCE(audio_deletion_requested_at, now())
         END,
         updated_at = CASE WHEN audio_lifecycle = 'retained' THEN now() ELSE updated_at END
     WHERE id = $1`,
    [request.recordingId],
  );

  const source = {
    lessonId: request.lessonId,
    recordingId: request.recordingId,
    transcriptId: transcript.id,
    transcriptWorkingVersion: transcript.workingVersion,
    transcriptStorageUri: transcript.storageUri,
    transcriptHash: transcript.contentHash,
    sourceIdentityKind: sourceIdentity.source_identity_kind,
    sourceFingerprintScheme: sourceIdentity.source_fingerprint_scheme,
    sourceFingerprint: sourceIdentity.source_fingerprint,
  };
  const previousSource = current.confirmed.source;
  const identical = JSON.stringify(current.confirmed.source) === JSON.stringify(source);
  if (identical) {
    const intent = await reconcileConfirmedLessonMemoryIntent(
      client,
      current,
      source,
      source,
      params,
    );
    await reconcileInitialEnrichmentIntent(client, current);
    return { session: current, invalidated: [], lessonMemoryIntent: intent };
  }
  assertExpectedRevision(current, request.expectedRevision);

  const confirmed: AssignmentConfirmedSnapshot = {
    student: current.confirmed.student,
    source,
    context: null,
    create: null,
  };
  if (binding.rows[0].binding_role === 'working') {
    await client.query(
      `DELETE FROM assignment_source_bindings
       WHERE assignment_session_id = $1 AND binding_role = 'confirmed'`,
      [current.id],
    );
    await client.query(
      `UPDATE assignment_source_bindings
       SET binding_role = 'confirmed', recording_id = $2, transcript_id = $3, updated_at = NOW()
       WHERE assignment_session_id = $1 AND binding_role = 'working'`,
      [current.id, request.recordingId, request.transcriptId],
    );
  } else {
    await client.query(
      `UPDATE assignment_source_bindings
       SET recording_id = $2, transcript_id = $3, updated_at = NOW()
       WHERE assignment_session_id = $1 AND binding_role = 'confirmed'`,
      [current.id, request.recordingId, request.transcriptId],
    );
  }
  if (current.draftId && (await getDraftByIdForUpdate(client, current.draftId)))
    await keepWorkingVersion(client, current.id, current.draftId);
  const updated = await updateConfirmedSession(client, current, {
    confirmedStep: 'source',
    confirmed,
    columns: {
      lesson_id: request.lessonId,
      recording_id: request.recordingId,
      transcript_id: request.transcriptId,
      prompt_package_id: null,
      draft_id: null,
    },
  });
  const intent = await reconcileConfirmedLessonMemoryIntent(
    client,
    updated,
    previousSource,
    source,
    params,
  );
  await reconcileInitialEnrichmentIntent(client, updated);
  return {
    session: updated,
    invalidated: ['prompt', 'draft', 'preview'],
    lessonMemoryIntent: intent,
  };
}

async function confirmLockedContext(
  client: PoolClient,
  current: AssignmentSessionRecord,
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  const request = params.request as Extract<
    ConfirmAssignmentSessionStepRequest,
    { step: 'context' }
  >;
  if (!current.confirmed.source) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PREREQUISITE_MISSING');
  }
  await assertConfirmedSourceIsCurrent(client, current, params.userId);
  const profileValues = [request.profileRevisionId, request.profileRevisionHash];
  if (
    profileValues.some((value) => value !== null) &&
    profileValues.some((value) => value === null)
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
  }
  const material = request.material ?? current.material;
  const context = {
    teacherNotes: request.teacherNotes,
    ...(material
      ? { material: effectiveAssignmentMaterial(ConfirmedAssignmentMaterialSchema.parse(material)) }
      : {}),
    profileRevisionId: request.profileRevisionId,
    profileRevisionHash: request.profileRevisionHash,
  };
  const previousContext = current.confirmed.context;
  if (
    previousContext &&
    previousContext.teacherNotes === context.teacherNotes &&
    isDeepStrictEqual(previousContext.material, context.material) &&
    previousContext.profileRevisionId === context.profileRevisionId &&
    previousContext.profileRevisionHash === context.profileRevisionHash
  ) {
    return { session: current, invalidated: [], lessonMemoryIntent: null };
  }
  assertExpectedRevision(current, request.expectedRevision);
  // Acquire the ownership-root lock in a separate statement. A joined read
  // waiting for this lock can retain a pre-wait revision snapshot under READ COMMITTED.
  await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [current.studentId]);
  const pendingOnboarding = await client.query(
    `SELECT 1 FROM profile_initial_enrichment_operations op
     WHERE op.assignment_session_id = $1 AND op.student_id = $2
       AND op.recording_id = $3 AND op.transcript_id = $4 AND op.transcript_hash = $5
       AND op.state IN ('waiting_evidence', 'queued', 'submitting', 'result_ready')
     UNION ALL
     SELECT 1 FROM students p
     WHERE p.id = $2 AND p.profile_provenance = 'tutor_only'
       AND NOT EXISTS (
         SELECT 1 FROM profile_initial_enrichment_operations exact_op
         WHERE exact_op.student_id = p.id AND exact_op.assignment_session_id = $1
           AND exact_op.recording_id = $3 AND exact_op.transcript_id = $4
           AND exact_op.transcript_hash = $5
       )
       AND NOT EXISTS (
         SELECT 1 FROM profile_initial_enrichment_operations old_op
         WHERE old_op.student_id = p.id AND (old_op.state = 'uncertain'
           OR (old_op.assignment_session_id = $1 AND ${unansweredEnrichmentSql('old_op')}))
       )
     LIMIT 1`,
    [
      current.id,
      current.studentId,
      current.confirmed.source.recordingId,
      current.confirmed.source.transcriptId,
      current.confirmed.source.transcriptHash,
    ],
  );
  // Going on without the analysis leaves it running. It is the tutor's choice for this lesson, so
  // a later change to an already confirmed Context does not ask again.
  if (pendingOnboarding.rows[0] && !request.continueWithoutAnalysis && !previousContext) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PROFILE_PREPARING');
  }
  const active = await client.query<{
    active_revision_id: string | null;
    content_hash: string | null;
  }>(
    `SELECT id AS active_revision_id, content_hash
     FROM student_profile_revisions WHERE student_id = $1 AND status = 'active'`,
    [current.studentId],
  );
  const authoritative = active.rows[0];
  if (
    (authoritative?.active_revision_id ?? null) !== request.profileRevisionId ||
    (authoritative?.content_hash ?? null) !== request.profileRevisionHash
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PROFILE_STALE');
  }
  const confirmed = { ...current.confirmed, context, create: null };
  if (current.draftId && (await getDraftByIdForUpdate(client, current.draftId)))
    await keepWorkingVersion(client, current.id, current.draftId);
  const updated = await updateConfirmedSession(client, current, {
    confirmedStep: 'context',
    confirmed,
    columns: {
      teacher_notes: request.teacherNotes,
      ...(material ? { material: JSON.stringify(material) } : {}),
      selected_profile_id: null,
      selected_profile_revision_id: request.profileRevisionId,
      selected_profile_revision_hash: request.profileRevisionHash,
      prompt_package_id: null,
      draft_id: null,
    },
  });
  return {
    session: updated,
    invalidated: ['prompt', 'draft', 'preview'],
    lessonMemoryIntent: null,
  };
}

async function confirmLockedCreate(
  client: PoolClient,
  current: AssignmentSessionRecord,
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmAssignmentSessionStepPersistenceResult> {
  const request = params.request as Extract<
    ConfirmAssignmentSessionStepRequest,
    { step: 'create' }
  >;
  const source = current.confirmed.source;
  if (!source || !current.confirmed.context) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PREREQUISITE_MISSING');
  }
  await assertConfirmedSourceIsCurrent(client, current, params.userId);
  const context = current.confirmed.context;
  if (
    current.teacherNotes !== context.teacherNotes ||
    !isDeepStrictEqual(
      current.material ? effectiveAssignmentMaterial(current.material) : undefined,
      context.material,
    ) ||
    current.selectedProfileId !== (context.profileId ?? null) ||
    current.selectedProfileRevisionId !== context.profileRevisionId ||
    current.selectedProfileRevisionHash !== context.profileRevisionHash
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PREREQUISITE_MISSING');
  }
  const authorized = await getAuthorizedCreateLineageForUpdate(client, {
    draftId: request.draftId,
    promptPackageId: request.promptPackageId,
    userId: params.userId,
    studentId: current.studentId,
    recordingId: source.recordingId,
    transcriptId: source.transcriptId,
    lessonId: source.lessonId,
  });
  if (!authorized) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_ARTIFACT_NOT_FOUND');
  }
  const { draft, packageRow } = authorized;
  requireTypedAssignment(draftArtifact(draft));
  if (draft.workingVersion === null || draft.contentHash === null) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
  }
  if (draft.workingVersion !== request.draftWorkingVersion) {
    throw new ArtifactWorkingConflictError(draft);
  }
  if (!packageMatchesContext(packageRow, context)) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_LINEAGE_INVALID');
  }
  const reference = draftArtifact(draft);
  requireTypedAssignment(reference);
  await readAssignmentArtifact(reference, draft.promptPackageId);
  const create = {
    promptPackageId: request.promptPackageId,
    draftId: request.draftId,
    draftWorkingVersion: draft.workingVersion,
    draftStorageUri: draft.storageUri,
    draftHash: draft.contentHash,
    artifact: reference,
  };
  if (JSON.stringify(current.confirmed.create) === JSON.stringify(create)) {
    return { session: current, invalidated: [], lessonMemoryIntent: null };
  }
  assertExpectedRevision(current, request.expectedRevision);
  const updated = await updateConfirmedSession(client, current, {
    confirmedStep: 'create',
    confirmed: { ...current.confirmed, create },
    columns: { prompt_package_id: request.promptPackageId, draft_id: request.draftId },
  });
  return { session: updated, invalidated: ['preview'], lessonMemoryIntent: null };
}

export type PackageContextRow = Omit<AuthorizedCreatePackageRow, 'id'>;

/** A draft made for another context cannot be confirmed. */
export function packageMatchesContext(
  row: PackageContextRow,
  context: NonNullable<AssignmentConfirmedSnapshot['context']>,
): boolean {
  return (
    row.notes ===
      (context.material
        ? composeAssignmentMaterialNotes(context.material, context.teacherNotes)
        : context.teacherNotes) &&
    row.resolved_profile_id === (context.profileId ?? null) &&
    row.resolved_profile_revision_id === context.profileRevisionId &&
    (context.profileRevisionId === null
      ? row.resolved_profile_hash === null
      : row.resolved_profile_revision_content_hash === context.profileRevisionHash)
  );
}

interface AuthorizedCreatePackageRow {
  id: string;
  notes: string | null;
  resolved_profile_id: string | null;
  resolved_profile_revision_id: string | null;
  resolved_profile_hash: string | null;
  resolved_profile_revision_content_hash: string | null;
}

async function getAuthorizedCreateLineageForUpdate(
  client: PoolClient,
  params: {
    draftId: string;
    promptPackageId: string;
    userId: string;
    studentId: string;
    recordingId: string;
    transcriptId: string;
    lessonId: string | null;
  },
): Promise<{ draft: DraftRecord; packageRow: AuthorizedCreatePackageRow } | null> {
  const result = await client.query<
    AuthorizedCreatePackageRow & {
      draft_id: string;
      draft_prompt_package_id: string;
      draft_student_id: string | null;
      draft_lesson_id: string | null;
      draft_format?: 'markdown' | 'assignment_v1';
      draft_storage_uri: string;
      draft_working_version: number | null;
      draft_content_hash: string | null;
      draft_created_by: string | null;
      draft_created_at: Date;
      draft_updated_at: Date;
    }
  >(
    `SELECT
       pp.id,
       pp.notes,
       pp.resolved_profile_id,
       pp.resolved_profile_revision_id,
       pp.resolved_profile_hash,
       pr.content_hash AS resolved_profile_revision_content_hash,
       d.id AS draft_id,
       d.prompt_package_id AS draft_prompt_package_id,
       d.student_id AS draft_student_id,
       d.lesson_id AS draft_lesson_id,
       d.format AS draft_format,
       d.storage_uri AS draft_storage_uri,
       d.working_version AS draft_working_version,
       d.content_hash AS draft_content_hash,
       d.created_by AS draft_created_by,
       d.created_at AS draft_created_at,
       d.updated_at AS draft_updated_at
     FROM drafts d
     JOIN prompt_packages pp ON pp.id = d.prompt_package_id
     JOIN recordings r ON r.id = pp.recording_id
     JOIN transcripts t ON t.id = pp.transcript_id AND t.recording_id = r.id
     JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id
     LEFT JOIN student_profile_revisions pr
       ON pr.student_id = pp.student_id AND (pr.id = pp.resolved_profile_revision_id OR pr.legacy_revision_id = pp.resolved_profile_revision_id)
     WHERE d.id = $1
       AND pp.id = $2
       AND wm.user_id = $3
       AND r.student_id = $4
       AND pp.student_id = $4
       AND d.student_id = $4
       AND r.id = $5
       AND t.id = $6
       AND pp.lesson_id IS NOT DISTINCT FROM $7::uuid
       AND d.lesson_id IS NOT DISTINCT FROM $7::uuid
     FOR UPDATE OF d`,
    [
      params.draftId,
      params.promptPackageId,
      params.userId,
      params.studentId,
      params.recordingId,
      params.transcriptId,
      params.lessonId,
    ],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    packageRow: row,
    draft: {
      id: row.draft_id,
      promptPackageId: row.draft_prompt_package_id,
      studentId: row.draft_student_id,
      lessonId: row.draft_lesson_id,
      format: row.draft_format ?? 'markdown',
      storageUri: row.draft_storage_uri,
      workingVersion: row.draft_working_version,
      contentHash: row.draft_content_hash,
      createdBy: row.draft_created_by,
      createdAt: row.draft_created_at,
      updatedAt: row.draft_updated_at,
    },
  };
}

/**
 * A running generation returns to the package it started from, and a paid answer waits there until it
 * is attached. Until then only a draft of that package may take the place, and the lesson that the
 * package was built for stays linked.
 */
async function assertGenerationNotReplaced(
  client: PoolClient,
  current: AssignmentSessionRecord,
  next: { promptPackageId?: string | null; draftId?: string | null; lessonId?: string | null },
): Promise<void> {
  const {
    promptPackageId = current.promptPackageId,
    draftId = current.draftId,
    lessonId = current.lessonId,
  } = next;
  const samePackage = promptPackageId === current.promptPackageId && lessonId === current.lessonId;
  if (samePackage && draftId === current.draftId) return;
  const unsettled = await findUnsettledHomeworkRun(client, current.id);
  if (!unsettled || (unsettled.answered && samePackage)) return;
  throw new AssignmentSessionRepositoryError(
    unsettled.answered
      ? 'ASSIGNMENT_GENERATION_RESULT_WAITING'
      : 'ASSIGNMENT_GENERATION_IN_PROGRESS',
  );
}

async function updateConfirmedSession(
  client: PoolClient,
  current: AssignmentSessionRecord,
  values: {
    confirmedStep: AssignmentConfirmedStep;
    confirmed: AssignmentConfirmedSnapshot;
    columns: Record<string, unknown>;
  },
): Promise<AssignmentSessionRecord> {
  await assertGenerationNotReplaced(client, current, {
    promptPackageId: values.columns.prompt_package_id as string | null | undefined,
    draftId: values.columns.draft_id as string | null | undefined,
  });
  const assignments = ['confirmed_step = $3', 'confirmed_snapshot = $4::jsonb'];
  const params: unknown[] = [
    current.id,
    current.revision,
    values.confirmedStep,
    JSON.stringify(values.confirmed),
  ];
  for (const [column, value] of Object.entries(values.columns)) {
    params.push(value);
    assignments.push(`${column} = $${params.length}`);
  }
  const updated = await client.query<AssignmentSessionRow>(
    `UPDATE assignment_sessions SET ${assignments.join(', ')}, revision = revision + 1, updated_at = NOW()
     WHERE id = $1 AND revision = $2 AND ${ACTIVE_ASSIGNMENT_SESSION_SQL}
     RETURNING ${RETURNING_COLUMNS}`,
    params,
  );
  if (!updated.rows[0]) throw new AssignmentSessionRevisionConflictError(current);
  return mapRow(updated.rows[0]);
}

async function reconcileConfirmedLessonMemoryIntent(
  client: PoolClient,
  session: AssignmentSessionRecord,
  previousSource: AssignmentConfirmedSnapshot['source'],
  source: NonNullable<AssignmentConfirmedSnapshot['source']>,
  params: ConfirmAssignmentSessionStepPersistenceParams,
): Promise<ConfirmedLessonMemoryIntent | null> {
  const lessonMemory = params.lessonMemory;
  if (!lessonMemory) {
    throw new Error('Source confirmation requires lesson-memory generation configuration');
  }
  const authorityChanged =
    !previousSource ||
    previousSource.transcriptId !== source.transcriptId ||
    previousSource.transcriptHash !== source.transcriptHash;
  const exact = await client.query<{
    id: string;
    status: string;
    assignment_session_id: string | null;
  }>(
    `SELECT id, status, assignment_session_id FROM lesson_memory_entries
     WHERE transcript_id = $1 AND source_content_hash = $2 FOR UPDATE`,
    [source.transcriptId, source.transcriptHash],
  );
  const entryId = exact.rows[0]?.id ?? randomUUID();
  if (
    params.retryTerminalLessonMemory === false &&
    (exact.rows[0]?.status === 'failed' || exact.rows[0]?.status === 'superseded')
  )
    return null;
  if (exact.rows[0] && exact.rows[0].assignment_session_id !== session.id) {
    await client.query(
      `UPDATE lesson_memory_entries
       SET assignment_session_id = $2, updated_at = NOW()
       WHERE id = $1`,
      [entryId, session.id],
    );
  }
  let outcome: ConfirmedLessonMemoryIntent['outcome'] = 'pending_exists';
  if (!exact.rows[0]) {
    outcome = 'created';
    await client.query(
      `INSERT INTO lesson_memory_entries (
         id, student_id, transcript_id, recording_id, assignment_session_id, schema_version, generated_at,
         provider, model, status, source_kind, source_storage_uri, source_content_hash,
         generation_notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', 'lesson_transcript', $10, $11, $12::jsonb)`,
      [
        entryId,
        session.studentId,
        source.transcriptId,
        source.recordingId,
        session.id,
        lessonMemory.schemaVersion,
        lessonMemory.requestedAt,
        lessonMemory.provider,
        lessonMemory.model,
        source.transcriptStorageUri,
        source.transcriptHash,
        JSON.stringify({ trigger: 'teacher-confirmed-transcript', lessonId: source.lessonId }),
      ],
    );
  } else if (exact.rows[0].status === 'failed') {
    outcome = 'created';
    await client.query(
      `UPDATE lesson_memory_entries SET status = 'pending', assignment_session_id = $3, superseded_by_id = NULL,
       superseded_at = NULL, generated_at = $2, updated_at = NOW() WHERE id = $1`,
      [entryId, lessonMemory.requestedAt, session.id],
    );
  } else if (exact.rows[0].status === 'superseded') {
    outcome = 'created';
    await client.query(
      `UPDATE lesson_memory_entries SET status = 'pending', assignment_session_id = $3, superseded_by_id = NULL,
       superseded_at = NULL, generated_at = $2, updated_at = NOW() WHERE id = $1`,
      [entryId, lessonMemory.requestedAt, session.id],
    );
  }

  if (authorityChanged) {
    const old = await client.query<{ id: string }>(
      `UPDATE lesson_memory_entries SET status = 'superseded', superseded_by_id = $1,
       superseded_at = $2, updated_at = NOW()
       WHERE id <> $1 AND student_id = $3 AND status IN ('pending', 'ready')
         AND (
           ($4::uuid IS NOT NULL AND transcript_id = $4 AND source_content_hash = $5)
           OR ($4::uuid IS NULL AND transcript_id = $6)
         )
       RETURNING id`,
      [
        entryId,
        lessonMemory.requestedAt,
        session.studentId,
        previousSource?.transcriptId ?? null,
        previousSource?.transcriptHash ?? null,
        source.transcriptId,
      ],
    );
    const oldIds = old.rows.map((row) => row.id);
    if (oldIds.length > 0) {
      await client.query(
        `UPDATE student_memory_snapshots SET status = 'superseded', superseded_by_id = NULL,
         generation_notes = COALESCE(generation_notes, '{}'::jsonb) || jsonb_build_object('continuityReason', 'source_invalidated'),
         superseded_at = $2, updated_at = NOW()
         WHERE student_id = $1 AND status = 'ready'
           AND lesson_memory_entry_ids && $3::uuid[]`,
        [session.studentId, lessonMemory.requestedAt, oldIds],
      );
    }
    await client.query(
      `UPDATE student_memory_snapshots SET status = 'superseded', superseded_by_id = NULL,
       generation_notes = COALESCE(generation_notes, '{}'::jsonb) || jsonb_build_object('obsoleteReason', 'source_invalidated'),
       superseded_at = $2, updated_at = NOW()
       WHERE student_id = $1 AND status = 'pending'`,
      [session.studentId, lessonMemory.requestedAt],
    );
  }
  if (exact.rows[0]?.status === 'ready') return null;
  return {
    outcome,
    entryId,
    studentId: session.studentId,
    transcriptId: source.transcriptId,
    recordingId: source.recordingId,
    lessonId: source.lessonId,
    sourceStorageUri: source.transcriptStorageUri,
    sourceContentHash: source.transcriptHash,
    provider: lessonMemory.provider,
    model: lessonMemory.model,
  };
}

async function assertConfirmedSourceIsCurrent(
  client: PoolClient,
  session: AssignmentSessionRecord,
  userId: string,
): Promise<void> {
  const source = session.confirmed.source;
  if (!source) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PREREQUISITE_MISSING');
  }
  if (
    session.lessonId !== source.lessonId ||
    session.recordingId !== source.recordingId ||
    session.transcriptId !== source.transcriptId
  ) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_PREREQUISITE_MISSING');
  }
  const transcript = await getTranscriptByIdForUpdateForUser(client, source.transcriptId, userId);
  if (!transcript) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_ARTIFACT_NOT_FOUND');
  }
  if (
    transcript.workingVersion !== source.transcriptWorkingVersion ||
    transcript.storageUri !== source.transcriptStorageUri ||
    transcript.contentHash !== source.transcriptHash
  ) {
    throw new ArtifactWorkingConflictError(transcript);
  }
  if (!source.sourceIdentityKind || !source.sourceFingerprintScheme || !source.sourceFingerprint) {
    throw new AssignmentSourceIdentityRequiredError();
  }
  const authority = await client.query(
    `SELECT 1 FROM assignment_source_bindings
     WHERE assignment_session_id = $1 AND binding_role = 'confirmed'
       AND user_id = $2 AND student_id = $3
       AND source_identity_kind = $4 AND source_fingerprint_scheme = $5
       AND source_fingerprint = $6 AND recording_id = $7 AND transcript_id = $8`,
    [
      session.id,
      userId,
      session.studentId,
      source.sourceIdentityKind,
      source.sourceFingerprintScheme,
      source.sourceFingerprint,
      source.recordingId,
      source.transcriptId,
    ],
  );
  if (!authority.rows[0]) {
    throw new AssignmentSessionConfirmationError('ASSIGNMENT_STEP_SOURCE_NOT_ATTACHED');
  }
}

export function assertExpectedRevision(
  current: AssignmentSessionRecord,
  expectedRevision: number,
): void {
  if (current.revision !== expectedRevision)
    throw new AssignmentSessionRevisionConflictError(current);
}

function hasTutorConfirmedSpeakerRoleMapping(
  summaryJson: Record<string, unknown> | null,
  transcript: { workingVersion: number | null; contentHash: string | null },
): boolean {
  const mapping = summaryJson?.speakerRoleMapping;
  if (!mapping || typeof mapping !== 'object') return false;
  const typed = mapping as {
    version?: unknown;
    provenance?: unknown;
    roles?: unknown;
    confirmedWorkingVersion?: unknown;
    confirmedContentHash?: unknown;
  };
  return (
    typed.version === 'speaker-role-mapping-v1' &&
    typed.provenance === 'tutor_confirmed' &&
    Array.isArray(typed.roles) &&
    typed.roles.length > 0 &&
    typed.confirmedWorkingVersion === transcript.workingVersion &&
    typed.confirmedContentHash === transcript.contentHash
  );
}

function assertNever(value: never): never {
  throw new Error(`Unsupported assignment confirmation step: ${JSON.stringify(value)}`);
}

export async function confirmStudentAssignmentSession(
  params: ConfirmStudentAssignmentSessionParams,
): Promise<AssignmentSessionRecord> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      if (params.lessonId) {
        await lockLessonRow(client, params.lessonId);
      }
      const existing = await findByCreationRequest(client, params.userId, params.requestId);
      if (existing) {
        const replayed = assertStudentReplay(existing, params);
        await client.query('COMMIT');
        return replayed;
      }
      if (params.lessonId) {
        const active = await findActiveLessonSession(client, params.userId, params.lessonId);
        if (active) {
          throw new AssignmentLessonSessionConflictError(active);
        }
      }

      const id = randomUUID();
      const confirmed: AssignmentConfirmedSnapshot = {
        student: { studentId: params.studentId },
        source: null,
        context: null,
        create: null,
      };

      const result = await client.query(
        `
        INSERT INTO assignment_sessions (
          id, user_id, student_id, lesson_id, revision, confirmed_step,
          confirmed_snapshot, creation_request_id, created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, 1, 'student', $5::jsonb, $6, NOW(), NOW())
        RETURNING ${RETURNING_COLUMNS}
        `,
        [
          id,
          params.userId,
          params.studentId,
          params.lessonId,
          JSON.stringify(confirmed),
          params.requestId,
        ],
      );
      await client.query('COMMIT');
      logger.info('Student assignment session confirmed', { assignmentSessionId: id });
      return mapRow(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      if (isUniqueViolation(error)) {
        const raced = await findByCreationRequest(client, params.userId, params.requestId);
        if (raced) return assertStudentReplay(raced, params);
      }
      throw error;
    }
  });
}

export async function attachAssignmentSourceCandidate(
  params: AttachAssignmentSourceParams,
): Promise<AttachAssignmentSourceResult> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const result = await attachSource(client, params);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (isNamedUniqueViolation(error, 'idx_assignment_source_bindings_scoped_source')) {
        const ownerBinding = await client.query<{ assignment_session_id: string }>(
          `SELECT b.assignment_session_id
           FROM assignment_source_bindings b
           JOIN recordings r ON r.id = $2
           WHERE b.user_id = $1 AND b.student_id = r.student_id
             AND b.source_identity_kind = r.source_identity_kind
             AND b.source_fingerprint_scheme = r.source_fingerprint_scheme
             AND b.source_fingerprint = r.source_fingerprint
           LIMIT 1`,
          [params.userId, params.recordingId],
        );
        const ownerId = ownerBinding.rows[0]?.assignment_session_id;
        const owner = ownerId ? await findOwnedById(client, ownerId, params.userId) : null;
        if (owner) {
          await retireUnownedLosingCandidateAudio(client, params.recordingId);
          return { outcome: 'existing_assignment_resumed', session: mapRow(owner) };
        }
      }
      throw error;
    }
  });
}

/** Runs in the caller's transaction. */
async function attachSource(
  client: PoolClient,
  params: Omit<AttachAssignmentSourceParams, 'expectedRevision'> & {
    /** Null for the server's own attach: it follows the order of source choices, not a page. */
    expectedRevision: number | null;
    /** The upload that chose a source this assignment already owns, so it made no recording. */
    uploadOperationId?: string;
  },
): Promise<AttachAssignmentSourceResult> {
  const locked = await client.query<AssignmentSessionRow>(
    `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
     WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [params.id, params.userId],
  );
  const row = locked.rows[0];
  if (!row) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
  const current = mapRow(row);
  await requireExecutableSession(client, current);
  if (current.confirmedStep === 'share' || current.transcriptCompletedAt) {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_COMPLETED');
  }
  if (current.shareJobId) {
    throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_SHARE_IN_PROGRESS');
  }
  await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [current.studentId]);
  const candidateResult = await client.query<{
    workspace_id: string;
    source_identity_kind: 'audio' | 'manual_transcript' | null;
    source_fingerprint_scheme: string | null;
    source_fingerprint: string | null;
  }>(
    `SELECT r.workspace_id, r.source_identity_kind, r.source_fingerprint_scheme,
            r.source_fingerprint
     FROM recordings r
     JOIN transcripts t ON t.recording_id = r.id
     JOIN students s ON s.id = r.student_id AND s.workspace_id = r.workspace_id
     JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id AND wm.user_id = $3
     WHERE r.id = $1 AND t.id = $2 AND r.student_id = $4
     FOR UPDATE OF r, t`,
    [params.recordingId, params.transcriptId, params.userId, current.studentId],
  );
  const candidate = candidateResult.rows[0];
  if (!candidate) throw new AssignmentRecoveryLineageError();
  if (
    !candidate.source_identity_kind ||
    !candidate.source_fingerprint_scheme ||
    !candidate.source_fingerprint
  ) {
    throw new AssignmentSourceIdentityRequiredError();
  }
  const uploadResult = await client.query<{ id: string; source_selection: string }>(
    `SELECT id, source_selection FROM recording_upload_operations
     WHERE assignment_session_id = $1
       AND CASE WHEN $3::uuid IS NULL THEN final_recording_id = $2 ELSE id = $3::uuid END
     FOR UPDATE`,
    [current.id, params.recordingId, params.uploadOperationId ?? null],
  );
  const upload = uploadResult.rows[0];
  // A page left open on an older upload must not undo the source chosen after it.
  if (
    upload &&
    upload.source_selection !== 'pending' &&
    current.recordingId !== params.recordingId
  ) {
    return { outcome: 'source_attached', session: current };
  }

  const identityValues = [
    params.userId,
    current.studentId,
    candidate.source_identity_kind,
    candidate.source_fingerprint_scheme,
    candidate.source_fingerprint,
  ];
  const historicalLineage = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM assignment_sessions
       WHERE id <> $1
         AND confirmed_snapshot #>> '{source,recordingId}' = $2
         AND confirmed_snapshot #>> '{source,transcriptId}' = $3
       UNION ALL
       SELECT 1
       FROM lesson_memory_entries
       WHERE assignment_session_id IS NOT NULL
         AND assignment_session_id <> $1
         AND recording_id = $2::uuid
         AND transcript_id = $3::uuid
     ) AS exists`,
    [current.id, params.recordingId, params.transcriptId],
  );
  const wasConfirmedByAnotherAssignment = historicalLineage.rows[0]?.exists === true;
  const ownerResult = await client.query<{
    assignment_session_id: string;
    recording_id: string;
    transcript_id: string;
  }>(
    `SELECT assignment_session_id, recording_id, transcript_id
     FROM assignment_source_bindings
     WHERE user_id = $1 AND student_id = $2 AND source_identity_kind = $3
       AND source_fingerprint_scheme = $4 AND source_fingerprint = $5
     FOR UPDATE`,
    identityValues,
  );
  const ownerId = ownerResult.rows[0]?.assignment_session_id;
  if (ownerId && ownerId !== current.id) {
    const ownerRow = await findOwnedById(client, ownerId, params.userId);
    if (!ownerRow) throw new AssignmentRecoveryLineageError();
    await requireExecutableSession(client, mapRow(ownerRow));
    await retireUnownedLosingCandidateAudio(client, params.recordingId);
    // The page asking now is sent to the owner. The server's own attach has nobody to tell, so
    // the upload stays pending until the tutor opens this assignment.
    if (params.expectedRevision !== null) await settleSourceUploads(client, current.id, upload?.id);
    return { outcome: 'existing_assignment_resumed', session: mapRow(ownerRow) };
  }
  if (
    ownerId === current.id &&
    current.recordingId === params.recordingId &&
    current.transcriptId === params.transcriptId
  ) {
    if (upload?.source_selection !== 'pending') {
      return { outcome: 'source_attached', session: current };
    }
    await settleSourceUploads(client, current.id, upload.id);
    const settled = await findOwnedById(client, current.id, params.userId);
    return { outcome: 'source_attached', session: settled ? mapRow(settled) : current };
  }
  if (params.expectedRevision !== null) assertExpectedRevision(current, params.expectedRevision);

  let attachedRecordingId = params.recordingId;
  let attachedTranscriptId = params.transcriptId;
  if (!ownerId && wasConfirmedByAnotherAssignment) {
    attachedRecordingId = randomUUID();
    attachedTranscriptId = randomUUID();
    await client.query(
      `INSERT INTO recordings (
         id, source, student_id, source_path, storage_uri, sha256, bytes,
         duration_sec, channels, status, error, audio_topology, workspace_id,
         audio_lifecycle, media_preparation_version, source_identity_kind,
         source_fingerprint_scheme, source_fingerprint, created_at, updated_at
       )
       SELECT $2, source, student_id, source_path, NULL, sha256, bytes,
              duration_sec, channels, 'transcribed', NULL, audio_topology, workspace_id,
              'not_retained', media_preparation_version, source_identity_kind,
              source_fingerprint_scheme, source_fingerprint, NOW(), NOW()
       FROM recordings WHERE id = $1`,
      [params.recordingId, attachedRecordingId],
    );
    await client.query(
      `INSERT INTO transcripts (
         id, recording_id, storage_uri, raw_response_uri, mode, model, language,
         fallback_used, summary_json, stt_provider, working_version, content_hash,
         created_at, updated_at
       )
       SELECT $4, $3, storage_uri, NULL, mode, model, language,
              fallback_used, summary_json, stt_provider, working_version, content_hash,
              NOW(), NOW()
       FROM transcripts WHERE id = $2 AND recording_id = $1`,
      [params.recordingId, params.transcriptId, attachedRecordingId, attachedTranscriptId],
    );
  }

  const confirmedIdentity = current.confirmed.source
    ? await client.query<{ matches: boolean }>(
        `SELECT EXISTS (
           SELECT 1 FROM assignment_source_bindings
           WHERE assignment_session_id = $1 AND binding_role = 'confirmed'
             AND source_identity_kind = $2 AND source_fingerprint_scheme = $3
             AND source_fingerprint = $4
         ) AS matches`,
        [
          current.id,
          candidate.source_identity_kind,
          candidate.source_fingerprint_scheme,
          candidate.source_fingerprint,
        ],
      )
    : null;
  const sameAsConfirmed = confirmedIdentity?.rows[0]?.matches === true;

  await client.query(
    `DELETE FROM assignment_source_bindings
     WHERE assignment_session_id = $1 AND binding_role = 'working'`,
    [current.id],
  );
  if (!sameAsConfirmed) {
    await client.query(
      `INSERT INTO assignment_source_bindings (
         id, workspace_id, user_id, student_id, assignment_session_id,
         source_identity_kind, source_fingerprint_scheme, source_fingerprint,
         binding_role, recording_id, transcript_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'working', $9, $10)`,
      [
        randomUUID(),
        candidate.workspace_id,
        params.userId,
        current.studentId,
        current.id,
        candidate.source_identity_kind,
        candidate.source_fingerprint_scheme,
        candidate.source_fingerprint,
        attachedRecordingId,
        attachedTranscriptId,
      ],
    );
  }

  await settleSourceUploads(client, current.id, upload?.id);
  const updated = await client.query<AssignmentSessionRow>(
    `UPDATE assignment_sessions
     SET recording_id = $3, transcript_id = $4, revision = revision + 1, updated_at = NOW()
     WHERE id = $1 AND revision = $2
     RETURNING ${RETURNING_COLUMNS}`,
    [current.id, current.revision, attachedRecordingId, attachedTranscriptId],
  );
  if (!updated.rows[0]) throw new AssignmentSessionRevisionConflictError(current);
  return { outcome: 'source_attached', session: mapRow(updated.rows[0]) };
}

/**
 * A source choice settles this assignment's uploads selected before it. A source that was not
 * uploaded for this assignment settles all of them; an upload started later stays pending.
 */
export async function settleSourceUploads(
  client: PoolClient,
  assignmentSessionId: string,
  attachedUploadId?: string,
): Promise<void> {
  await client.query(
    `UPDATE recording_upload_operations upload
     SET source_selection = CASE WHEN upload.id = $2::uuid THEN 'attached' ELSE 'superseded' END,
         updated_at = now()
     WHERE upload.assignment_session_id = $1
       AND upload.source_selection <> 'superseded'
       AND ($2::uuid IS NULL OR upload.source_selection_order <= (
         SELECT chosen.source_selection_order
         FROM recording_upload_operations chosen WHERE chosen.id = $2::uuid
       ))`,
    [assignmentSessionId, attachedUploadId ?? null],
  );
}

/**
 * Lock the assignment an upload was selected for before its transcript or recording rows, the same
 * order as every other source change.
 */
export async function lockUploadAssignment(
  client: PoolClient,
  source: { uploadOperationId: string } | { transcriptionRunId: string },
): Promise<void> {
  const byRun = 'transcriptionRunId' in source;
  await client.query(
    `SELECT session.id FROM assignment_sessions session
     WHERE session.id = (
       SELECT upload.assignment_session_id FROM recording_upload_operations upload
       WHERE upload.source_selection = 'pending' AND ${
         byRun
           ? 'upload.final_recording_id = (SELECT recording_id FROM transcription_runs WHERE id = $1)'
           : 'upload.id = $1'
       })
     FOR UPDATE`,
    [byRun ? source.transcriptionRunId : source.uploadOperationId],
  );
}

/**
 * Attach a finished upload to the assignment it was selected for, in the transaction that saves its
 * transcript, so no open page is needed. A refusal never loses the transcript: the upload stays
 * pending and opening the assignment settles it.
 */
export async function attachPendingSourceUpload(
  client: PoolClient,
  source: { recordingId: string; transcriptId: string; uploadOperationId?: string },
): Promise<void> {
  const pending = await client.query<{ session_id: string; user_id: string }>(
    `SELECT session.id AS session_id, session.user_id
     FROM recording_upload_operations upload
     JOIN assignment_sessions session ON session.id = upload.assignment_session_id
     WHERE CASE WHEN $2::uuid IS NULL THEN upload.final_recording_id = $1 ELSE upload.id = $2::uuid END
       AND upload.source_selection = 'pending'`,
    [source.recordingId, source.uploadOperationId ?? null],
  );
  const target = pending.rows[0];
  if (!target) return;
  await client.query('SAVEPOINT attach_source_upload');
  try {
    await attachSource(client, {
      ...source,
      id: target.session_id,
      userId: target.user_id,
      expectedRevision: null,
    });
    await client.query('RELEASE SAVEPOINT attach_source_upload');
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT attach_source_upload');
    logger.warn('Uploaded source could not be attached to its assignment', {
      event: 'assignment_source_upload_attach_failed',
      assignmentSessionId: target.session_id,
      recordingId: source.recordingId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function retireUnownedLosingCandidateAudio(
  client: PoolClient,
  recordingId: string,
): Promise<void> {
  await client.query(
    `UPDATE recordings r
     SET audio_lifecycle = 'pending',
         audio_deletion_requested_at = COALESCE(audio_deletion_requested_at, now()),
         updated_at = now()
     WHERE r.id = $1
       AND r.audio_lifecycle = 'retained'
       AND NOT EXISTS (
         SELECT 1 FROM assignment_source_bindings b WHERE b.recording_id = r.id
       )
       AND NOT EXISTS (
         SELECT 1 FROM assignment_sessions s
         WHERE s.confirmed_snapshot #>> '{source,recordingId}' = r.id::text
       )`,
    [recordingId],
  );
}

export async function updateAssignmentSessionRecovery(
  params: UpdateAssignmentSessionRecoveryParams,
): Promise<AssignmentSessionRecord> {
  if (params.patch.material) AssignmentMaterialSchema.parse(params.patch.material);
  const entries = Object.entries(params.patch) as [keyof AssignmentSessionRecoveryPatch, unknown][];
  if (entries.length === 0) throw new Error('Assignment recovery patch must not be empty');
  for (const [field] of entries) {
    if (!(field in RECOVERY_COLUMNS)) {
      throw new Error(`Assignment recovery field is not allowed: ${field}`);
    }
  }
  const touchesSource = entries.some(
    ([field]) => field === 'recordingId' || field === 'transcriptId',
  );
  if (touchesSource) {
    if (entries.some(([field]) => field !== 'recordingId' && field !== 'transcriptId')) {
      throw new AssignmentRecoveryLineageError();
    }
    if (
      typeof params.patch.recordingId === 'string' &&
      typeof params.patch.transcriptId === 'string'
    ) {
      const result = await attachAssignmentSourceCandidate({
        id: params.id,
        userId: params.userId,
        expectedRevision: params.expectedRevision,
        recordingId: params.patch.recordingId,
        transcriptId: params.patch.transcriptId,
      });
      if (result.outcome === 'existing_assignment_resumed') {
        throw new AssignmentSourceOwnershipConflictError(result.session);
      }
      return result.session;
    }
    if (params.patch.recordingId !== null || params.patch.transcriptId !== null) {
      throw new AssignmentRecoveryLineageError();
    }
    return cancelWorkingAssignmentSource(params, entries);
  }

  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      if (typeof params.patch.lessonId === 'string') {
        await lockLessonRow(client, params.patch.lessonId);
      }
      const locked = await client.query<AssignmentSessionRow>(
        `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [params.id, params.userId],
      );
      if (!locked.rows[0])
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
      const current = mapRow(locked.rows[0]);
      await requireExecutableSession(client, current);
      if (current.confirmedStep === 'share' || current.transcriptCompletedAt) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_COMPLETED');
      }
      if (current.shareJobId)
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_SHARE_IN_PROGRESS');
      assertExpectedRevision(current, params.expectedRevision);
      if (params.patch.homeworkIntent === 'none')
        await assertNoHomeworkDownstreamState(client, current);
      if (
        current.homeworkIntent === 'none' &&
        (params.patch.promptPackageId || params.patch.draftId)
      ) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
      }
      await assertGenerationNotReplaced(client, current, params.patch);
      await assertRecoverySourceLineage(client, current, params.patch, params.userId);
      await assertRecoveryPromptDraftLineage(client, current, params.patch, params.userId);
      if (
        typeof params.patch.lessonId === 'string' &&
        current.lessonId !== params.patch.lessonId
      ) {
        const active = await findActiveLessonSession(
          client,
          params.userId,
          params.patch.lessonId,
          current.id,
        );
        if (active) {
          throw new AssignmentLessonSessionConflictError(active);
        }
      }
      const assignments: string[] = [];
      const values: unknown[] = [params.id, params.userId, params.expectedRevision];
      for (const [field, value] of entries) {
        values.push(field === 'material' ? JSON.stringify(value) : value);
        assignments.push(`${RECOVERY_COLUMNS[field]} = $${values.length}`);
      }
      assignments.push('revision = revision + 1', 'updated_at = NOW()');
      const result = await client.query<AssignmentSessionRow>(
        `UPDATE assignment_sessions SET ${assignments.join(', ')}
         WHERE id = $1 AND user_id = $2 AND revision = $3 RETURNING ${RETURNING_COLUMNS}`,
        values,
      );
      if (!result.rows[0]) throw new AssignmentSessionRevisionConflictError(current);
      await client.query('COMMIT');
      return mapRow(result.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

async function cancelWorkingAssignmentSource(
  params: UpdateAssignmentSessionRecoveryParams,
  entries: [keyof AssignmentSessionRecoveryPatch, unknown][],
): Promise<AssignmentSessionRecord> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const locked = await client.query<AssignmentSessionRow>(
        `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
         WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [params.id, params.userId],
      );
      const row = locked.rows[0];
      if (!row) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
      const current = mapRow(row);
      await requireExecutableSession(client, current);
      if (current.confirmedStep === 'share' || current.transcriptCompletedAt) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_COMPLETED');
      }
      if (current.shareJobId) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_SHARE_IN_PROGRESS');
      }
      assertExpectedRevision(current, params.expectedRevision);
      await settleSourceUploads(client, current.id);
      await client.query(
        `DELETE FROM assignment_source_bindings
         WHERE assignment_session_id = $1 AND binding_role = 'working'`,
        [current.id],
      );
      const assignments: string[] = [];
      const values: unknown[] = [current.id, current.revision];
      for (const [field, value] of entries) {
        if (field === 'recordingId' || field === 'transcriptId') continue;
        values.push(value);
        assignments.push(`${RECOVERY_COLUMNS[field]} = $${values.length}`);
      }
      values.push(current.confirmed.source?.recordingId ?? null);
      assignments.push(`recording_id = $${values.length}`);
      values.push(current.confirmed.source?.transcriptId ?? null);
      assignments.push(`transcript_id = $${values.length}`);
      assignments.push('revision = revision + 1', 'updated_at = NOW()');
      const updated = await client.query<AssignmentSessionRow>(
        `UPDATE assignment_sessions SET ${assignments.join(', ')}
         WHERE id = $1 AND revision = $2
         RETURNING ${RETURNING_COLUMNS}`,
        values,
      );
      if (!updated.rows[0]) throw new AssignmentSessionRevisionConflictError(current);
      await client.query('COMMIT');
      return mapRow(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

async function assertRecoverySourceLineage(
  client: PoolClient,
  current: AssignmentSessionRecord,
  patch: AssignmentSessionRecoveryPatch,
  userId: string,
): Promise<void> {
  const recordingId = patch.recordingId === undefined ? current.recordingId : patch.recordingId;
  const transcriptId = patch.transcriptId === undefined ? current.transcriptId : patch.transcriptId;
  if (!recordingId && !transcriptId) return;
  if (recordingId && !transcriptId) {
    const recording = await client.query(
      `SELECT 1 FROM recordings r
       JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id
       WHERE r.id = $1 AND r.student_id = $2 AND wm.user_id = $3`,
      [recordingId, current.studentId, userId],
    );
    if (!recording.rows[0]) throw new AssignmentRecoveryLineageError();
    return;
  }
  if (!recordingId && transcriptId) {
    const transcript = await client.query(
      `SELECT 1 FROM transcripts t
       JOIN recordings r ON r.id = t.recording_id
       JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id
       WHERE t.id = $1 AND r.student_id = $2 AND wm.user_id = $3`,
      [transcriptId, current.studentId, userId],
    );
    if (!transcript.rows[0]) throw new AssignmentRecoveryLineageError();
    return;
  }
  const result = await client.query(
    `SELECT 1 FROM recordings r
     JOIN transcripts t ON t.recording_id = r.id
     JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id
     WHERE r.id = $1 AND t.id = $2 AND r.student_id = $3 AND wm.user_id = $4`,
    [recordingId, transcriptId, current.studentId, userId],
  );
  if (!result.rows[0]) throw new AssignmentRecoveryLineageError();
}

async function assertRecoveryPromptDraftLineage(
  client: PoolClient,
  current: AssignmentSessionRecord,
  patch: AssignmentSessionRecoveryPatch,
  userId: string,
): Promise<void> {
  // Another source keeps the old prompt until it is confirmed. That must not block other saves.
  if (patch.promptPackageId === undefined && patch.draftId === undefined) return;
  const promptPackageId =
    patch.promptPackageId === undefined ? current.promptPackageId : patch.promptPackageId;
  const draftId = patch.draftId === undefined ? current.draftId : patch.draftId;
  if (!promptPackageId && !draftId) return;
  if (!promptPackageId) throw new AssignmentRecoveryLineageError();

  const recordingId = patch.recordingId === undefined ? current.recordingId : patch.recordingId;
  const transcriptId = patch.transcriptId === undefined ? current.transcriptId : patch.transcriptId;
  if (!recordingId || !transcriptId) throw new AssignmentRecoveryLineageError();

  const params = [
    promptPackageId,
    userId,
    current.studentId,
    recordingId,
    transcriptId,
    current.lessonId,
  ];
  const commonSql = `
    JOIN recordings r ON r.id = pp.recording_id
    JOIN transcripts t ON t.id = pp.transcript_id AND t.recording_id = r.id
    JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id
    WHERE pp.id = $1
      AND wm.user_id = $2
      AND r.student_id = $3
      AND pp.student_id = $3
      AND r.id = $4
      AND t.id = $5
      AND pp.lesson_id IS NOT DISTINCT FROM $6::uuid`;

  const result = draftId
    ? await client.query(
        `SELECT 1
         FROM drafts d
         JOIN prompt_packages pp ON pp.id = d.prompt_package_id
         ${commonSql}
           AND d.id = $7
           AND d.student_id = $3
           AND d.lesson_id IS NOT DISTINCT FROM $6::uuid
         FOR UPDATE OF d`,
        [...params, draftId],
      )
    : await client.query(`SELECT 1 FROM prompt_packages pp ${commonSql}`, params);

  if (!result.rows[0]) throw new AssignmentRecoveryLineageError();
}

export async function reserveAssignmentShare(
  params: ReserveAssignmentShareParams,
): Promise<{ session: AssignmentSessionRecord; job: JobRecord; created: boolean }> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const locked = await client.query<AssignmentSessionRow>(
        `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
         WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [params.sessionId, params.userId],
      );
      if (!locked.rows[0]) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
      }
      const current = mapRow(locked.rows[0]);
      if (current.homeworkIntent !== 'create')
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_HOMEWORK_INTENT_CONFLICT');
      await requireExecutableSession(client, current);
      if (current.shareJobId) {
        if (current.shareJobId !== params.requestId) {
          throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_REQUEST_CONFLICT');
        }
        const replayJob = await getJobById(current.shareJobId, { client, forUpdate: true });
        if (!replayJob || !shareJobMatchesSession(replayJob, current)) {
          throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
        }
        await client.query('COMMIT');
        return { session: current, job: replayJob, created: false };
      }
      if (current.revision !== params.expectedRevision) {
        throw new AssignmentSessionRevisionConflictError(current);
      }
      const source = current.confirmed.source;
      const context = current.confirmed.context;
      const create = current.confirmed.create;
      if (!source || !context || !create || current.confirmedStep !== 'create') {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_PREREQUISITE_MISSING');
      }
      if (
        current.lessonId !== source.lessonId ||
        current.recordingId !== source.recordingId ||
        current.transcriptId !== source.transcriptId ||
        current.teacherNotes !== context.teacherNotes ||
        !isDeepStrictEqual(
          current.material ? effectiveAssignmentMaterial(current.material) : undefined,
          context.material,
        ) ||
        current.selectedProfileId !== (context.profileId ?? null) ||
        current.selectedProfileRevisionId !== context.profileRevisionId ||
        current.selectedProfileRevisionHash !== context.profileRevisionHash ||
        current.promptPackageId !== create.promptPackageId ||
        current.draftId !== create.draftId
      ) {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_DIRTY_RECOVERY');
      }
      const sourceAuthority = await client.query(
        `SELECT 1
         FROM assignment_source_bindings b
         WHERE b.assignment_session_id = $1 AND b.user_id = $2 AND b.student_id = $3
           AND b.binding_role = 'confirmed'
           AND b.source_identity_kind = $4 AND b.source_fingerprint_scheme = $5
           AND b.source_fingerprint = $6 AND b.recording_id = $7 AND b.transcript_id = $8`,
        [
          current.id,
          params.userId,
          current.studentId,
          source.sourceIdentityKind,
          source.sourceFingerprintScheme,
          source.sourceFingerprint,
          source.recordingId,
          source.transcriptId,
        ],
      );
      if (!sourceAuthority.rows[0]) {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_PREREQUISITE_MISSING');
      }
      const transcript = await getTranscriptByIdForUpdateForUser(
        client,
        source.transcriptId,
        params.userId,
      );
      const draft = await getDraftByIdForUpdate(client, create.draftId);
      if (
        !transcript ||
        transcript.recordingId !== source.recordingId ||
        transcript.workingVersion !== source.transcriptWorkingVersion ||
        transcript.storageUri !== source.transcriptStorageUri ||
        transcript.contentHash !== source.transcriptHash ||
        !draft ||
        draft.promptPackageId !== create.promptPackageId ||
        draft.studentId !== current.studentId ||
        draft.workingVersion !== create.draftWorkingVersion ||
        draft.storageUri !== create.draftStorageUri ||
        draft.contentHash !== create.draftHash ||
        !isDeepStrictEqual(draftArtifact(draft), create.artifact)
      ) {
        throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_DIRTY_RECOVERY');
      }

      const job = await insertApprovalJob(
        {
          ...params.jobConfig,
          id: params.requestId,
          recordingId: source.recordingId,
          transcriptId: source.transcriptId,
          promptPackageId: create.promptPackageId,
          draftId: create.draftId,
          studentId: current.studentId,
          lessonId: source.lessonId,
          userId: current.userId,
          md: null,
          mdStorageUri: null,
          assignmentArtifact: create.artifact,
          assignmentRendererVersion: ASSIGNMENT_HTML_RENDERER_VERSION,
        },
        { client },
      );
      const updated = await client.query<AssignmentSessionRow>(
        `UPDATE assignment_sessions
         SET share_job_id = $3, revision = revision + 1, updated_at = NOW()
         WHERE id = $1 AND revision = $2 AND share_job_id IS NULL
         RETURNING ${RETURNING_COLUMNS}`,
        [current.id, current.revision, job.id],
      );
      if (!updated.rows[0]) throw new AssignmentSessionRevisionConflictError(current);
      await client.query('COMMIT');
      return { session: mapRow(updated.rows[0]), job, created: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

export async function publishAssignmentCorrectionJob(
  params: PublishAssignmentCorrectionJobParams,
): Promise<PublishAssignmentCorrectionJobResult> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        params.request.requestId,
      ]);
      const sessionResult = await client.query<AssignmentSessionRow>(
        `WITH RECURSIVE job_lineage AS (
           SELECT id, source_job_id FROM jobs WHERE id = $1
           UNION
           SELECT parent.id, parent.source_job_id
           FROM jobs parent
           JOIN job_lineage child ON parent.id = child.source_job_id
         )
         SELECT ${RETURNING_COLUMNS}
         FROM assignment_sessions
         WHERE user_id = $2
           AND confirmed_step = 'share'
           AND share_job_id IN (SELECT id FROM job_lineage)
         ORDER BY updated_at DESC, id DESC
         LIMIT 1
         FOR UPDATE`,
        [params.publishedJobId, params.userId],
      );
      const sessionRow = sessionResult.rows[0];
      if (!sessionRow) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_SESSION_LINEAGE_INVALID');
      }
      const session = mapRow(sessionRow);
      await requireExecutableSession(client, session);
      const source = session.confirmed.source;
      const create = session.confirmed.create;
      const parent = await getJobById(params.publishedJobId, { client, forUpdate: true });
      if (!parent || parent.userId !== params.userId) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_NOT_FOUND');
      }
      requireTypedAssignment(parent.assignmentArtifact);
      if (parent.state !== 'succeeded' || parent.publishTarget !== 'html' || !parent.htmlUrl) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_PARENT_INVALID');
      }
      if (
        !source ||
        !create ||
        session.shareJobId === null ||
        parent.studentId !== session.studentId ||
        parent.recordingId !== source.recordingId ||
        parent.transcriptId !== source.transcriptId ||
        parent.promptPackageId !== create.promptPackageId ||
        parent.draftId !== create.draftId ||
        parent.lessonId !== source.lessonId
      ) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_SESSION_LINEAGE_INVALID');
      }

      const existing = await getJobById(params.request.requestId, { client, forUpdate: true });
      if (existing) {
        const replay = await getCorrectionReplayPayload(client, parent.id, existing.id);
        if (
          existing.userId !== params.userId ||
          existing.sourceJobId !== parent.id ||
          existing.draftId !== params.request.draftId ||
          !(
            existing.assignmentArtifact &&
            existing.assignmentArtifact.contentHash === params.request.draftHash &&
            existing.assignmentArtifact.workingVersion === params.request.draftWorkingVersion
          ) ||
          !isDeepStrictEqual(existing.assignmentArtifact ?? undefined, params.request.artifact) ||
          !correctionReplayMatches(replay, params)
        ) {
          throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_REQUEST_CONFLICT');
        }
        const job =
          existing.state === 'failed'
            ? await resetFailedAssignmentCorrectionJob(
                {
                  jobId: existing.id,
                  sourceJobId: parent.id,
                  expectedAssignmentHash: params.request.draftHash,
                },
                { client },
              )
            : existing;
        if (!job) {
          throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_REQUEST_CONFLICT');
        }
        await client.query('COMMIT');
        return { job, created: false };
      }

      if (create.draftId !== params.request.draftId) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_DRAFT_CONFLICT');
      }
      const draft = await getDraftByIdForUpdate(client, params.request.draftId);
      if (
        !draft ||
        draft.promptPackageId !== create.promptPackageId ||
        draft.studentId !== session.studentId ||
        draft.workingVersion !== params.request.draftWorkingVersion ||
        draft.contentHash !== params.request.draftHash ||
        !isDeepStrictEqual(draftArtifact(draft), params.request.artifact)
      ) {
        throw new AssignmentCorrectionError('ASSIGNMENT_CORRECTION_DRAFT_CONFLICT');
      }

      const reference = draftArtifact(draft);
      requireTypedAssignment(reference);
      await readAssignmentArtifact(reference, draft.promptPackageId);
      const job = await insertJob(
        {
          id: params.request.requestId,
          md: null,
          mdStorageUri: null,
          assignmentArtifact: reference,
          assignmentRendererVersion: ASSIGNMENT_HTML_RENDERER_VERSION,
          recordingId: parent.recordingId,
          transcriptId: parent.transcriptId,
          promptPackageId: parent.promptPackageId,
          draftId: draft.id,
          studentId: parent.studentId,
          lessonId: parent.lessonId,
          preset: parent.preset ?? undefined,
          learningPresetId: parent.learningPresetId,
          learningPresetVersion: parent.learningPresetVersion,
          promptSnapshotVersion: parent.promptSnapshotVersion,
          promptAlias: parent.promptAlias,
          withTts: parent.withTts ?? undefined,
          upload: parent.upload,
          voiceId: parent.voiceId ?? undefined,
          voiceAccent: parent.voiceAccent ?? undefined,
          forceTts: parent.forceTts ?? undefined,
          publishTarget: parent.publishTarget ?? undefined,
          ttsStrategy: parent.ttsStrategy ?? undefined,
          ttsProvider: parent.ttsProvider ?? undefined,
          ttsModel: parent.ttsModel ?? undefined,
          userId: parent.userId ?? undefined,
          autoPublish: parent.autoPublish ?? undefined,
          sourceJobId: parent.id,
        },
        { client },
      );
      await insertJobActionHistory(
        {
          jobId: parent.id,
          actionType: JobActionType.RERUN,
          payload: correctionReplayPayload(params),
          requestedAt: new Date(),
          requestedBy: params.userId,
          outcome: 'succeeded',
          message: CORRECTION_RESERVATION_MESSAGE,
          createdJobId: job.id,
        },
        { client },
      );
      await client.query('COMMIT');
      return { job, created: true };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

function correctionReplayPayload(
  params: PublishAssignmentCorrectionJobParams,
): Record<string, string | number> {
  return {
    operation: 'publish_correction',
    publishedJobId: params.publishedJobId,
    draftId: params.request.draftId,
    draftWorkingVersion: params.request.draftWorkingVersion,
    draftHash: params.request.draftHash,
  };
}

async function getCorrectionReplayPayload(
  client: PoolClient,
  parentJobId: string,
  childJobId: string,
): Promise<Record<string, unknown> | null> {
  const result = await client.query<{ payload_json: Record<string, unknown> | null }>(
    `SELECT payload_json
     FROM job_action_history
     WHERE job_id = $1
       AND created_job_id = $2
       AND action_type = $3
       AND payload_json #>> '{operation}' = 'publish_correction'
     ORDER BY created_at DESC, id DESC
     LIMIT 1
     FOR UPDATE`,
    [parentJobId, childJobId, JobActionType.RERUN],
  );
  return result.rows[0]?.payload_json ?? null;
}

function correctionReplayMatches(
  payload: Record<string, unknown> | null,
  params: PublishAssignmentCorrectionJobParams,
): boolean {
  return (
    payload?.operation === 'publish_correction' &&
    payload.publishedJobId === params.publishedJobId &&
    payload.draftId === params.request.draftId &&
    payload.draftWorkingVersion === params.request.draftWorkingVersion &&
    payload.draftHash === params.request.draftHash
  );
}

export async function completeAssignmentShare(params: {
  sessionId: string;
  userId: string;
  jobId: string;
  enqueueSatisfied: boolean;
}): Promise<AssignmentSessionRecord> {
  return withPgClient(async (client) => {
    const updated = await client.query<AssignmentSessionRow>(
      `UPDATE assignment_sessions
       SET confirmed_step = 'share', revision = revision + 1, updated_at = NOW()
       WHERE assignment_sessions.id = $1 AND assignment_sessions.user_id = $2 AND assignment_sessions.share_job_id = $3
         AND assignment_sessions.confirmed_step <> 'share'
         AND EXISTS (
           SELECT 1 FROM jobs j
           WHERE j.id = $3
             AND (j.state IN ('queued', 'running', 'succeeded') OR ($4 AND j.state = 'failed'))
             AND j.user_id = assignment_sessions.user_id
             AND j.student_id = assignment_sessions.student_id
             AND to_jsonb(j.recording_id) = assignment_sessions.confirmed_snapshot #> '{source,recordingId}'
             AND to_jsonb(j.transcript_id) = assignment_sessions.confirmed_snapshot #> '{source,transcriptId}'
             AND to_jsonb(j.prompt_package_id) = assignment_sessions.confirmed_snapshot #> '{create,promptPackageId}'
             AND to_jsonb(j.draft_id) = assignment_sessions.confirmed_snapshot #> '{create,draftId}'
             AND COALESCE(to_jsonb(j.lesson_id), 'null'::jsonb) = assignment_sessions.confirmed_snapshot #> '{source,lessonId}'
             AND ((j.assignment_artifact IS NOT NULL AND j.assignment_artifact = assignment_sessions.confirmed_snapshot #> '{create,artifact}') OR (j.assignment_artifact IS NULL AND NOT (assignment_sessions.confirmed_snapshot #> '{create}') ? 'artifact' AND j.md_storage_uri = assignment_sessions.confirmed_snapshot #>> '{create,draftStorageUri}'))
             AND j.source_job_id IS NULL
         )
       RETURNING ${RETURNING_COLUMNS}`,
      [params.sessionId, params.userId, params.jobId, params.enqueueSatisfied],
    );
    if (updated.rows[0]) return mapRow(updated.rows[0]);
    const currentRow = await findOwnedById(client, params.sessionId, params.userId);
    if (!currentRow) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
    const current = mapRow(currentRow);
    if (current.confirmedStep === 'share' && current.shareJobId === params.jobId) {
      const job = await getJobById(params.jobId, { client });
      if (job && shareJobMatchesSession(job, current)) return current;
    }
    throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
  });
}

export async function getAssignmentShareJob(params: {
  sessionId: string;
  userId: string;
  jobId: string;
}): Promise<JobRecord> {
  return withPgClient(async (client) => {
    const currentRow = await findOwnedById(client, params.sessionId, params.userId);
    if (!currentRow) throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
    const session = mapRow(currentRow);
    if (session.shareJobId !== params.jobId) {
      throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
    }
    const job = await getJobById(params.jobId, { client });
    if (!job || !shareJobMatchesSession(job, session)) {
      throw new AssignmentSessionShareError('ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID');
    }
    return job;
  });
}

function shareJobMatchesSession(job: JobRecord, session: AssignmentSessionRecord): boolean {
  const source = session.confirmed.source;
  const create = session.confirmed.create;
  return Boolean(
    source &&
      create &&
      job.id === session.shareJobId &&
      job.userId === session.userId &&
      job.studentId === session.studentId &&
      job.recordingId === source.recordingId &&
      job.transcriptId === source.transcriptId &&
      job.promptPackageId === create.promptPackageId &&
      job.draftId === create.draftId &&
      job.lessonId === source.lessonId &&
      create.artifact &&
      isDeepStrictEqual(job.assignmentArtifact, create.artifact) &&
      job.sourceJobId === null,
  );
}

export async function getAssignmentSessionByIdForUser(
  id: string,
  userId: string,
): Promise<AssignmentSessionRecord | null> {
  const row = await withPgClient((client) => findOwnedById(client, id, userId));
  return row ? mapRow(row) : null;
}

/**
 * What a tab can safely do: rejoin the generation it may not know about, or offer a draft of the same
 * lesson and context. A run that the server has to settle is named even when the lesson or context has
 * changed since, because it blocks the assignment until then. This reads only; attaching goes through
 * the revision-checked recovery update.
 */
export async function getAssignmentGenerationRecovery(
  id: string,
  userId: string,
): Promise<AssignmentGenerationRecovery | null> {
  return withPgClient(async (client) => {
    const row = await findOwnedById(client, id, userId);
    if (!row) return null;
    const session = mapRow(row);
    const context = session.confirmed.context;
    if (
      session.shareJobId ||
      session.confirmedStep === 'share' ||
      session.homeworkIntent === 'none'
    )
      return { runId: null, draft: null };
    const run = await findUnsettledHomeworkRun(client, id);
    // Only the person who started a run may read it.
    const runId = run?.userId === userId ? run.id : null;
    const runPromptPackageId = runId ? run?.promptPackageId : undefined;
    if (run?.serverOwned) return { runId, runPromptPackageId, draft: null };
    if (!context || !session.promptPackageId) return { runId: null, draft: null };
    if (run && !run.answered) return { runId, runPromptPackageId, draft: null };
    const drafts = await client.query<
      PackageContextRow & { draft_id: string; prompt_package_id: string; updated_at: Date }
    >(
      `SELECT d.id AS draft_id, d.prompt_package_id, d.updated_at, p.notes, p.resolved_profile_id,
         p.resolved_profile_revision_id, p.resolved_profile_hash,
         pr.content_hash AS resolved_profile_revision_content_hash
       FROM drafts d
       JOIN prompt_packages p ON p.id = d.prompt_package_id
       JOIN assignment_sessions a ON a.id = p.assignment_session_id
       JOIN recordings r ON r.id = p.recording_id
       JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id AND wm.user_id = a.user_id
       LEFT JOIN student_profile_revisions pr
         ON pr.student_id = p.student_id AND (pr.id = p.resolved_profile_revision_id OR pr.legacy_revision_id = p.resolved_profile_revision_id)
       WHERE a.id = $1 AND d.format = 'assignment_v1'
         AND r.student_id = a.student_id AND p.student_id = a.student_id AND d.student_id = a.student_id
         AND p.recording_id = a.recording_id AND p.transcript_id = a.transcript_id
         AND p.lesson_id IS NOT DISTINCT FROM a.lesson_id
         AND d.lesson_id IS NOT DISTINCT FROM a.lesson_id
         AND ${assignmentPackageSourceSql}
         -- Also after an edit in place: the confirmed transcript is still the current one.
         AND EXISTS (SELECT 1 FROM transcripts t WHERE t.id = p.transcript_id
           AND t.content_hash IS NOT DISTINCT FROM a.confirmed_snapshot #>> '{source,transcriptHash}'
           AND t.working_version::text
             IS NOT DISTINCT FROM a.confirmed_snapshot #>> '{source,transcriptWorkingVersion}')
         -- With a draft attached, only the version that a generation set aside next to it.
         AND (a.draft_id IS NULL OR d.id = (
           SELECT CASE WHEN g.draft_id = a.draft_id THEN g.base_draft_id ELSE g.draft_id END
           FROM homework_generations g WHERE g.id = $2))
       ORDER BY p.id = a.prompt_package_id DESC,
         -- A tab whose Generate was refused keeps its older text under a package that never ran.
         EXISTS (SELECT 1 FROM homework_generations g WHERE g.prompt_package_id = p.id) DESC,
         d.updated_at DESC`,
      [id, session.generation?.status === 'set_aside' ? session.generation.runId : null],
    );
    const draft = drafts.rows.find((candidate) => packageMatchesContext(candidate, context));
    // A stored answer comes first, unless it already became a draft that may hold later edits.
    if (run && !session.draftId && draft?.prompt_package_id !== session.promptPackageId)
      return { runId, runPromptPackageId, draft: null };
    return {
      runId: null,
      draft: draft ? { id: draft.draft_id, promptPackageId: draft.prompt_package_id } : null,
    };
  });
}

export interface GenerationTarget {
  session: AssignmentSessionRecord;
  draft: DraftRecord | null;
  /** An answer to this package still fits the confirmed lesson, context and choice of homework. */
  current: boolean;
}

/**
 * Locks the assignment that a generation writes to, in the order that confirmation uses. The caller
 * compares the draft with the one that the tutor agreed to replace.
 */
export async function lockGenerationTarget(
  client: PoolClient,
  params: { sessionId: string; userId: string; promptPackageId: string },
): Promise<GenerationTarget | null> {
  const locked = await client.query<AssignmentSessionRow>(
    `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [params.sessionId, params.userId],
  );
  if (!locked.rows[0]) return null;
  const session = mapRow(locked.rows[0]);
  const current = await packageIsCurrent(client, session, params);
  const draft = session.draftId ? await getDraftByIdForUpdate(client, session.draftId) : null;
  return { session, draft, current };
}

async function packageIsCurrent(
  client: PoolClient,
  session: AssignmentSessionRecord,
  params: { userId: string; promptPackageId: string },
): Promise<boolean> {
  const context = session.confirmed.context;
  if (
    !context ||
    session.homeworkIntent !== 'create' ||
    session.confirmedStep === 'share' ||
    session.shareJobId ||
    (await isHistoricalAssignmentSession(session, client))
  )
    return false;
  try {
    await assertConfirmedSourceIsCurrent(client, session, params.userId);
  } catch (error) {
    if (
      error instanceof AssignmentSessionConfirmationError ||
      error instanceof ArtifactWorkingConflictError ||
      error instanceof AssignmentSourceIdentityRequiredError
    )
      return false;
    throw error;
  }
  const found = await client.query<PackageContextRow>(
    `SELECT p.notes, p.resolved_profile_id, p.resolved_profile_revision_id, p.resolved_profile_hash,
       pr.content_hash AS resolved_profile_revision_content_hash
     FROM prompt_packages p
     JOIN assignment_sessions a ON a.id = p.assignment_session_id
     LEFT JOIN student_profile_revisions pr
       ON pr.student_id = p.student_id AND (pr.id = p.resolved_profile_revision_id OR pr.legacy_revision_id = p.resolved_profile_revision_id)
     WHERE p.id = $1 AND a.id = $2 AND p.student_id = a.student_id
       AND p.recording_id = a.recording_id AND p.transcript_id = a.transcript_id
       AND p.lesson_id IS NOT DISTINCT FROM a.lesson_id AND ${assignmentPackageSourceSql}`,
    [params.promptPackageId, session.id],
  );
  return found.rows[0] !== undefined && packageMatchesContext(found.rows[0], context);
}

/** Makes a draft the working draft. The tutor has not confirmed it, so Review waits. */
export async function attachUnconfirmedDraft(
  client: PoolClient,
  sessionId: string,
  draft: DraftRecord,
): Promise<AssignmentSessionRecord> {
  const updated = await client.query<AssignmentSessionRow>(
    `UPDATE assignment_sessions SET draft_id = $2, prompt_package_id = $3, revision = revision + 1, updated_at = NOW(),
       confirmed_step = CASE confirmed_step WHEN 'create' THEN 'context' ELSE confirmed_step END,
       confirmed_snapshot = jsonb_set(confirmed_snapshot, '{create}', 'null')
     WHERE id = $1 RETURNING ${RETURNING_COLUMNS}`,
    [sessionId, draft.id, draft.promptPackageId],
  );
  return mapRow(updated.rows[0]!);
}

/** Recover a Source confirmation that waited for an older provider submission to settle. */
export async function reconcileDeferredInitialEnrichmentIntents(): Promise<void> {
  const candidates = await withPgClient(async (client) => {
    const result = await client.query<AssignmentSessionRow>(
      `SELECT a.*
       FROM assignment_sessions a
       JOIN students s ON s.id = a.student_id
       JOIN assignment_source_bindings b ON b.assignment_session_id = a.id
         AND b.binding_role = 'confirmed'
       WHERE s.profile_provenance = 'tutor_only'
         AND a.confirmed_snapshot->'source' <> 'null'::jsonb
         AND a.confirmed_step <> 'share'
         AND a.confirmed_snapshot->'context' = 'null'::jsonb
         AND a.id = (
           SELECT a2.id FROM assignment_sessions a2
           JOIN assignment_source_bindings b2 ON b2.assignment_session_id = a2.id
             AND b2.binding_role = 'confirmed'
           WHERE a2.student_id = a.student_id AND a2.confirmed_step <> 'share'
             AND NOT EXISTS (
               SELECT 1 FROM profile_initial_enrichment_operations unanswered
               WHERE unanswered.assignment_session_id = a2.id
                 AND ${unansweredEnrichmentSql('unanswered')}
             )
           ORDER BY a2.updated_at DESC, a2.id DESC LIMIT 1
         )
         AND NOT EXISTS (
           SELECT 1 FROM profile_initial_enrichment_operations op
           WHERE op.student_id = s.id AND op.state IN
             ('waiting_evidence', 'queued', 'submitting', 'result_ready', 'succeeded')
         )
         AND NOT EXISTS (
           SELECT 1 FROM profile_initial_enrichment_operations op
           WHERE op.student_id = s.id AND op.assignment_session_id = a.id
             AND op.transcript_id = (a.confirmed_snapshot->'source'->>'transcriptId')::uuid
             AND op.transcript_hash = a.confirmed_snapshot->'source'->>'transcriptHash'
         )
       ORDER BY a.updated_at DESC LIMIT 50`,
    );
    return result.rows.map(mapRow);
  });
  const seenStudents = new Set<string>();
  for (const candidate of candidates) {
    if (seenStudents.has(candidate.studentId)) continue;
    seenStudents.add(candidate.studentId);
    await withPgClient(async (client) => {
      await client.query('BEGIN');
      try {
        const lockedResult = await client.query<AssignmentSessionRow>(
          `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
           WHERE id = $1 AND user_id = $2 FOR UPDATE`,
          [candidate.id, candidate.userId],
        );
        const locked = lockedResult.rows[0];
        if (locked) await reconcileInitialEnrichmentIntent(client, mapRow(locked));
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
  }
}

export async function getCanonicalAssignmentSessionBySourceIdentity(params: {
  userId: string;
  studentId: string;
  sourceIdentityKind: 'audio' | 'manual_transcript';
  sourceFingerprintScheme: string;
  sourceFingerprint: string;
}): Promise<AssignmentSessionRecord | null> {
  return withPgClient(async (client) => {
    const result = await client.query<AssignmentSessionRow>(
      `SELECT ${RETURNING_COLUMNS}
       FROM assignment_sessions
       WHERE id = (
         SELECT assignment_session_id
         FROM assignment_source_bindings
         WHERE user_id = $1 AND student_id = $2
           AND source_identity_kind = $3 AND source_fingerprint_scheme = $4
           AND source_fingerprint = $5
       )`,
      [
        params.userId,
        params.studentId,
        params.sourceIdentityKind,
        params.sourceFingerprintScheme,
        params.sourceFingerprint,
      ],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  });
}

export async function getCanonicalAssignmentSessionBySourceRecording(params: {
  userId: string;
  studentId: string;
  recordingId: string;
}): Promise<AssignmentSessionRecord | null> {
  return withPgClient(async (client) => {
    const result = await client.query<AssignmentSessionRow>(
      `SELECT ${RETURNING_COLUMNS}
       FROM assignment_sessions
       WHERE id = (
         SELECT b.assignment_session_id
         FROM assignment_source_bindings b
         JOIN recordings r ON r.id = $3
         WHERE b.user_id = $1 AND b.student_id = $2
           AND b.source_identity_kind = r.source_identity_kind
           AND b.source_fingerprint_scheme = r.source_fingerprint_scheme
           AND b.source_fingerprint = r.source_fingerprint
       )`,
      [params.userId, params.studentId, params.recordingId],
    );
    return result.rows[0] ? mapRow(result.rows[0]) : null;
  });
}

/** Compare the persisted Source confirmation (a) to its canonical binding (b). */
export const confirmedSourceBindingPredicate = `b.user_id = a.user_id AND b.binding_role = 'confirmed'
         AND a.confirmed_snapshot #>> '{source,sourceIdentityKind}' = b.source_identity_kind
         AND a.confirmed_snapshot #>> '{source,sourceFingerprintScheme}' = b.source_fingerprint_scheme
         AND a.confirmed_snapshot #>> '{source,sourceFingerprint}' = b.source_fingerprint
         AND lower(a.confirmed_snapshot #>> '{source,recordingId}') = b.recording_id::text
         AND lower(a.confirmed_snapshot #>> '{source,transcriptId}') = b.transcript_id::text`;

export async function isAssignmentConfirmedSourceCanonical(
  sessionId: string,
  userId: string,
  lineage?: { recordingId: string; transcriptId: string },
): Promise<boolean> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `SELECT 1
       FROM assignment_source_bindings b
       JOIN assignment_sessions a ON a.id = b.assignment_session_id
       WHERE b.assignment_session_id = $1 AND b.user_id = $2
         AND ${confirmedSourceBindingPredicate}
         AND ($3::uuid IS NULL OR b.recording_id = $3)
         AND ($4::uuid IS NULL OR b.transcript_id = $4)`,
      [sessionId, userId, lineage?.recordingId ?? null, lineage?.transcriptId ?? null],
    );
    return Boolean(result.rows[0]);
  });
}

export async function remapCanonicalAssignmentSource(params: {
  userId: string;
  targetSessionId: string;
  reason: string;
}): Promise<{ previousSessionId: string; session: AssignmentSessionRecord; changed: boolean }> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const targetResult = await client.query<AssignmentSessionRow>(
        `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
         WHERE id = $1 AND user_id = $2 FOR UPDATE`,
        [params.targetSessionId, params.userId],
      );
      if (!targetResult.rows[0]) {
        throw new AssignmentSessionRepositoryError('ASSIGNMENT_SESSION_NOT_FOUND');
      }
      const target = mapRow(targetResult.rows[0]);
      await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [target.studentId]);
      const source = target.confirmed.source;
      if (
        !source?.sourceIdentityKind ||
        !source.sourceFingerprintScheme ||
        !source.sourceFingerprint
      ) {
        throw new AssignmentSourceIdentityRequiredError();
      }
      if (
        target.recordingId !== source.recordingId ||
        target.transcriptId !== source.transcriptId
      ) {
        throw new Error('Operator remap target does not have its confirmed source lineage loaded.');
      }
      const targetLineage = await client.query<{
        workspace_id: string;
        source_identity_kind: string | null;
        source_fingerprint_scheme: string | null;
        source_fingerprint: string | null;
      }>(
        `SELECT r.workspace_id, r.source_identity_kind, r.source_fingerprint_scheme,
                r.source_fingerprint
         FROM recordings r
         JOIN transcripts t ON t.id = $2 AND t.recording_id = r.id
         WHERE r.id = $1 AND r.student_id = $3
         FOR SHARE OF r, t`,
        [source.recordingId, source.transcriptId, target.studentId],
      );
      const lineage = targetLineage.rows[0];
      if (
        !lineage ||
        lineage.source_identity_kind !== source.sourceIdentityKind ||
        lineage.source_fingerprint_scheme !== source.sourceFingerprintScheme ||
        lineage.source_fingerprint !== source.sourceFingerprint
      ) {
        throw new Error('Operator remap target source provenance does not match durable identity.');
      }
      const bindingResult = await client.query<{
        id: string;
        assignment_session_id: string;
      }>(
        `SELECT id, assignment_session_id
         FROM assignment_source_bindings
         WHERE user_id = $1 AND student_id = $2 AND source_identity_kind = $3
           AND source_fingerprint_scheme = $4 AND source_fingerprint = $5
           AND binding_role = 'confirmed'
         FOR UPDATE`,
        [
          params.userId,
          target.studentId,
          source.sourceIdentityKind,
          source.sourceFingerprintScheme,
          source.sourceFingerprint,
        ],
      );
      const binding = bindingResult.rows[0];
      if (!binding) throw new Error('Operator remap requires an existing canonical source owner.');
      if (binding.assignment_session_id === target.id) {
        await client.query('COMMIT');
        return { previousSessionId: target.id, session: target, changed: false };
      }
      const occupiedTargetSlot = await client.query(
        `SELECT 1 FROM assignment_source_bindings
         WHERE assignment_session_id = $1 AND binding_role = 'confirmed' FOR UPDATE`,
        [target.id],
      );
      if (occupiedTargetSlot.rows[0]) {
        throw new Error('Operator remap target already owns a different canonical source.');
      }
      await client.query(
        `UPDATE assignment_source_bindings
         SET assignment_session_id = $2, recording_id = $3, transcript_id = $4,
             workspace_id = $5, updated_at = NOW()
         WHERE id = $1`,
        [binding.id, target.id, source.recordingId, source.transcriptId, lineage.workspace_id],
      );
      await client.query(
        `INSERT INTO assignment_source_binding_audit (
           id, workspace_id, user_id, student_id, source_identity_kind,
           source_fingerprint_scheme, source_fingerprint, prior_assignment_session_id,
           canonical_assignment_session_id, action, reason
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'operator_remap', $10)`,
        [
          randomUUID(),
          lineage.workspace_id,
          params.userId,
          target.studentId,
          source.sourceIdentityKind,
          source.sourceFingerprintScheme,
          source.sourceFingerprint,
          binding.assignment_session_id,
          target.id,
          params.reason,
        ],
      );
      await client.query('COMMIT');
      return {
        previousSessionId: binding.assignment_session_id,
        session: target,
        changed: true,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

export async function listAssignmentSessionsForUser(
  userId: string,
  limit: number,
  scope: 'active' | 'history' = 'active',
  offset = 0,
): Promise<AssignmentSessionRecord[]> {
  const rows = await withPgClient(async (client) => {
    const result = await client.query(
      `
      SELECT ${RETURNING_COLUMNS}
      FROM assignment_sessions
      WHERE user_id = $1 AND ${ASSIGNMENT_SESSION_LIST_SQL[scope]}
      ORDER BY updated_at DESC, id DESC
      LIMIT $2
      OFFSET $3
      `,
      [userId, limit, offset],
    );
    return result.rows;
  });
  return rows.map(mapRow);
}

export async function countAssignmentSessionsForUser(
  userId: string,
  scope: 'active' | 'history' = 'active',
): Promise<number> {
  const count = await withPgClient(async (client) => {
    const result = await client.query(
      `SELECT COUNT(*) AS count FROM assignment_sessions
       WHERE user_id = $1 AND ${ASSIGNMENT_SESSION_LIST_SQL[scope]}`,
      [userId],
    );
    return result.rows[0]?.count ?? '0';
  });
  return Number.parseInt(count, 10);
}

// FOR NO KEY UPDATE serializes competing lesson-session writers (and FOR UPDATE lesson
// writers) while remaining compatible with FOR KEY SHARE FK/trigger checks from background
// writers that lock students before referencing student_lessons.
async function lockLessonRow(client: PoolClient, lessonId: string): Promise<void> {
  await client.query('SELECT id FROM student_lessons WHERE id = $1 FOR NO KEY UPDATE', [lessonId]);
}

async function findActiveLessonSession(
  client: PoolClient,
  userId: string,
  lessonId: string,
  excludeSessionId?: string,
): Promise<AssignmentSessionRecord | null> {
  const result = await client.query<AssignmentSessionRow>(
    `SELECT ${RETURNING_COLUMNS}
     FROM assignment_sessions
     WHERE user_id = $1
       AND lesson_id = $2
       ${excludeSessionId ? 'AND id <> $3' : ''}
       AND ${RESUMABLE_LESSON_ASSIGNMENT_SESSION_SQL}
     ORDER BY updated_at DESC, id DESC
     LIMIT 1`,
    excludeSessionId ? [userId, lessonId, excludeSessionId] : [userId, lessonId],
  );
  return result.rows[0] ? mapRow(result.rows[0]) : null;
}

async function findByCreationRequest(
  client: PoolClient,
  userId: string,
  requestId: string,
): Promise<AssignmentSessionRow | null> {
  const result = await client.query(
    `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions
     WHERE user_id = $1 AND creation_request_id = $2`,
    [userId, requestId],
  );
  return result.rows[0] ?? null;
}

async function findOwnedById(
  client: PoolClient,
  id: string,
  userId: string,
): Promise<AssignmentSessionRow | null> {
  const result = await client.query(
    `SELECT ${RETURNING_COLUMNS} FROM assignment_sessions WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return result.rows[0] ?? null;
}

function assertStudentReplay(
  row: AssignmentSessionRow,
  params: ConfirmStudentAssignmentSessionParams,
): AssignmentSessionRecord {
  const session = mapRow(row);
  if (session.studentId !== params.studentId || session.lessonId !== params.lessonId) {
    throw new AssignmentSessionRequestConflictError(session);
  }
  return session;
}

function mapRow(row: AssignmentSessionRow): AssignmentSessionRecord {
  return {
    homeworkIntent: row.homework_intent,
    transcriptCompletedAt: row.transcript_completed_at ?? null,
    transcriptCompletionHistory: row.transcript_completion_history,
    homeworkStartedFromRevision: row.homework_started_from_revision ?? null,
    id: row.id,
    userId: row.user_id,
    studentId: row.student_id,
    lessonId: row.lesson_id ?? null,
    recordingId: row.recording_id ?? null,
    transcriptId: row.transcript_id ?? null,
    promptPackageId: row.prompt_package_id ?? null,
    draftId: row.draft_id ?? null,
    revision: row.revision,
    confirmedStep: row.confirmed_step,
    confirmed: AssignmentConfirmedSnapshotSchema.parse(row.confirmed_snapshot),
    creationRequestId: row.creation_request_id ?? null,
    publishTarget: row.publish_target ?? null,
    selectedTtsProvider: row.selected_tts_provider ?? null,
    selectedTtsStrategy: row.selected_tts_strategy ?? null,
    selectedTtsModel: row.selected_tts_model ?? null,
    selectedPreset: row.selected_preset ?? null,
    selectedGenerationProvider: row.selected_generation_provider ?? null,
    selectedGenerationModel: row.selected_generation_model ?? null,
    teacherNotes: row.teacher_notes ?? null,
    ...(row.material ? { material: AssignmentMaterialSchema.parse(row.material) } : {}),
    selectedProfileId: row.selected_profile_id ?? null,
    selectedProfileRevisionId: row.selected_profile_revision_id ?? null,
    selectedProfileRevisionHash: row.selected_profile_revision_hash ?? null,
    shareJobId: row.share_job_id ?? null,
    pendingSourceUploadId: row.pending_source_upload_id ?? null,
    generation: row.generation ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueViolation(error: unknown): error is { code: '23505'; constraint?: unknown } {
  return !!error && typeof error === 'object' && 'code' in error && error.code === '23505';
}

function isNamedUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    isUniqueViolation(error) &&
    'constraint' in error &&
    typeof error.constraint === 'string' &&
    error.constraint === constraint
  );
}

async function requireExecutableSession(
  client: PoolClient,
  session: AssignmentSessionRecord,
): Promise<void> {
  if (await isHistoricalAssignmentSession(session, client))
    throw new HistoricalAssignmentReadOnlyError();
}
