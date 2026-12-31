// packages/batch-backend/src/domain/job-repository.ts
// PostgreSQL-backed repository for JobRecord.
// - Uses withPgClient() from infrastructure/db.
// - All queries parameterized.
// - State transitions guarded by expectedState to avoid races.
import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';

import type { VoiceProviderErrorCategory } from '@esl-pipeline/contracts';
import { AssignmentArtifactReferenceSchema } from '@esl-pipeline/contracts';
import { ASSIGNMENT_HTML_RENDERER_VERSION } from '@esl-pipeline/html-publisher';
import { HOMEWORK_SHARE_HOST } from '@esl-pipeline/orchestrator';
import { parseTtsModelId } from '@esl-pipeline/tts-core';

import { requireTypedAssignment } from '../application/historical-assignment.js';
import { buildLearningPresetProvenance } from '../application/learning-preset.js';
import { createPgPool, withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import { enqueueHomeworkEmail } from './homework-email.js';
import { recordHomeworkMemoryHandoff } from './homework-memory-repository.js';
import { JobActionType } from './job-actions.js';
import {
  assertTransition,
  JobRecord,
  JobState,
  JobUploadOption,
  PublishTarget,
  TtsModelId,
  TtsProviderId,
  TtsStrategy,
} from './job-model.js';
import type { HomeworkNoticeDisplay } from './learner-notice-content.js';

/**
 * PostgreSQL row structure for jobs table
 */
interface JobRow {
  id: string;
  assignment_session_id?: string | null;
  student_id?: string | null;
  student_name?: string | null;
  state: string;
  md: string | null;
  md_storage_uri: string | null;
  assignment_artifact?: unknown;
  assignment_renderer_version?: number | null;
  recording_id: string | null;
  transcript_id: string | null;
  prompt_package_id: string | null;
  draft_id: string | null;
  lesson_id: string | null;
  preset: string | null;
  learning_preset_id: string | null;
  learning_preset_version: string | null;
  prompt_snapshot_version: string | null;
  prompt_alias: string | null;
  with_tts: boolean | null;
  upload: string | null;
  voice_id: string | null;
  voice_accent: string | null;
  force_tts: boolean | null;
  compress_image: boolean | null;
  user_id: string | null;
  created_at: Date;
  updated_at: Date;
  error_message: string | null;
  result_path: string | null;
  voice_accents: string | null;
  voice_persona: string | null;
  publish_target: string | null;
  mode: string | null;
  tts_provider: string | null;
  tts_model: string | null;
  html_url: string | null;
  auto_publish: boolean | null;
  started_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  manifest_path: string | null;
  source_job_id?: string | null;
}

const ASSIGNMENT_SESSION_LINEAGE_SELECT = String.raw`
  (
    WITH RECURSIVE job_lineage AS (
      SELECT j.id, j.source_job_id
      UNION
      SELECT parent.id, parent.source_job_id
      FROM jobs parent
      JOIN job_lineage child ON parent.id = child.source_job_id
    )
    SELECT session.id
    FROM job_lineage lineage
    JOIN assignment_sessions session ON session.share_job_id = lineage.id
    WHERE session.confirmed_step = 'share'
    LIMIT 1
  ) AS assignment_session_id
`;

// insertJob.declaration()
export interface InsertJobParams {
  id?: string;
  md?: string | null;
  mdStorageUri?: string | null;
  assignmentArtifact?: import('@esl-pipeline/contracts').AssignmentArtifactReference | null;
  assignmentRendererVersion?: number | null;
  studentId?: string | null;
  recordingId?: string | null;
  transcriptId?: string | null;
  promptPackageId?: string | null;
  draftId?: string | null;
  lessonId?: string | null;
  preset?: string;
  learningPresetId?: string | null;
  learningPresetVersion?: string | null;
  promptSnapshotVersion?: string | null;
  promptAlias?: string | null;
  withTts?: boolean;
  upload?: JobUploadOption | null;
  voiceId?: string;
  voiceAccent?: string;
  forceTts?: boolean;
  publishTarget?: PublishTarget;
  ttsStrategy?: TtsStrategy;
  ttsProvider?: TtsProviderId;
  ttsModel?: TtsModelId | null;
  userId?: string;
  autoPublish?: boolean;
  sourceJobId?: string | null;
}

export interface JobListOptions {
  states?: JobState[];
  studentId?: string | null;
  from?: Date | null;
  to?: Date | null;
  limit: number;
  offset: number;
  order: 'asc' | 'desc';
  userId?: string | null;
}

export type JobWorkspaceAuthority =
  | { mode: 'recording_backed'; recordingId: string }
  | { mode: 'standalone_owner'; recordingId: null };

/**
 * Proves that an attacker-selected job and every lineage edge exposed by the
 * authenticated job/status surfaces either resolve to one recording in one
 * workspace or form an intentionally lineage-free graph owned by one user.
 * This query intentionally returns metadata only: callers must not materialize
 * job content or storage-backed fields until it succeeds. Partial lineage never
 * falls back to standalone owner authority.
 */
export async function getJobWorkspaceAuthority(
  id: string,
  workspaceId: string,
  userId: string,
): Promise<JobWorkspaceAuthority | null> {
  const row = await withPgClient(async (client) => {
    const result = await client.query<{
      authority_mode: JobWorkspaceAuthority['mode'];
      recording_id: string | null;
    }>(
      String.raw`
      WITH RECURSIVE related_job_ids(id) AS (
        SELECT j.id
        FROM jobs j
        WHERE j.id = $1
        UNION
        SELECT edge.id
        FROM related_job_ids related
        CROSS JOIN LATERAL (
          SELECT parent.source_job_id AS id
          FROM jobs parent
          WHERE parent.id = related.id AND parent.source_job_id IS NOT NULL
          UNION
          SELECT h.job_id
          FROM job_action_history h
          WHERE h.created_job_id = related.id
          UNION
          SELECT h.created_job_id
          FROM job_action_history h
          WHERE h.job_id = related.id AND h.created_job_id IS NOT NULL
        ) edge
      ),
      lineage AS (
        SELECT
          j.id,
          j.student_id,
          j.recording_id,
          j.transcript_id,
          j.prompt_package_id,
          j.draft_id,
          j.user_id,
          d.prompt_package_id AS draft_prompt_package_id,
          d.student_id AS draft_student_id,
          COALESCE(j.prompt_package_id, d.prompt_package_id) AS effective_prompt_package_id,
          p.recording_id AS prompt_recording_id,
          p.transcript_id AS prompt_transcript_id,
          p.student_id AS prompt_student_id,
          COALESCE(j.recording_id, p.recording_id) AS authority_recording_id
        FROM related_job_ids related
        JOIN jobs j ON j.id = related.id
        LEFT JOIN drafts d ON d.id = j.draft_id
        LEFT JOIN prompt_packages p ON p.id = COALESCE(j.prompt_package_id, d.prompt_package_id)
      ),
      valid_lineage AS (
        SELECT lineage.id, lineage.authority_recording_id
        FROM lineage
        JOIN recordings r
          ON r.id = lineage.authority_recording_id
         AND r.workspace_id = $2
        LEFT JOIN transcripts jt ON jt.id = lineage.transcript_id
        LEFT JOIN transcripts pt ON pt.id = lineage.prompt_transcript_id
        WHERE (lineage.recording_id IS NULL OR lineage.recording_id = r.id)
          AND (lineage.student_id IS NULL OR lineage.student_id = r.student_id)
          AND (
            lineage.transcript_id IS NULL
            OR (jt.id IS NOT NULL AND jt.recording_id = r.id)
          )
          AND (
            lineage.effective_prompt_package_id IS NULL
            OR (
              lineage.prompt_recording_id = r.id
              AND (lineage.prompt_student_id IS NULL OR lineage.prompt_student_id = r.student_id)
              AND pt.id IS NOT NULL
              AND pt.recording_id = r.id
            )
          )
          AND (
            lineage.prompt_package_id IS NULL
            OR lineage.draft_id IS NULL
            OR lineage.prompt_package_id = lineage.draft_prompt_package_id
          )
          AND (
            lineage.draft_id IS NULL
            OR (
              lineage.draft_prompt_package_id IS NOT NULL
              AND (lineage.draft_student_id IS NULL OR lineage.draft_student_id = r.student_id)
            )
          )
          AND (
            lineage.transcript_id IS NULL
            OR lineage.prompt_transcript_id IS NULL
            OR lineage.transcript_id = lineage.prompt_transcript_id
          )
      ),
      requested AS (
        SELECT authority_recording_id
        FROM valid_lineage
        WHERE id = $1
      )
      SELECT requested.authority_recording_id AS recording_id
           , 'recording_backed'::text AS authority_mode
      FROM requested
      WHERE NOT EXISTS (
        SELECT 1
        FROM lineage
        LEFT JOIN valid_lineage valid ON valid.id = lineage.id
        WHERE valid.id IS NULL
           OR valid.authority_recording_id <> requested.authority_recording_id
      )
      UNION ALL
      SELECT NULL::uuid AS recording_id,
             'standalone_owner'::text AS authority_mode
      FROM lineage requested_standalone
      WHERE requested_standalone.id = $1
        AND NOT EXISTS (
          SELECT 1
          FROM lineage related
          WHERE related.student_id IS NOT NULL
             OR related.recording_id IS NOT NULL
             OR related.transcript_id IS NOT NULL
             OR related.prompt_package_id IS NOT NULL
             OR related.draft_id IS NOT NULL
             OR related.user_id IS DISTINCT FROM $3
        )
      `,
      [id, workspaceId, userId],
    );
    return result.rows[0] ?? null;
  });

  if (!row) return null;
  return row.authority_mode === 'recording_backed'
    ? { mode: 'recording_backed', recordingId: row.recording_id! }
    : { mode: 'standalone_owner', recordingId: null };
}

export interface JobListFilters {
  states?: JobState[];
  studentId?: string | null;
  from?: Date | null;
  to?: Date | null;
  userId?: string | null;
}

export interface JobSummaryCounts {
  total: number;
  queued: number;
  running: number;
  awaitingApproval: number;
  succeeded: number;
  failed: number;
  ttsEnabled: number;
  ttsSucceeded: number;
}

export interface ReadinessMetricsFilters {
  from: Date;
  to: Date;
  userId?: string | null;
}

export interface ReadinessMetricsSnapshot {
  publishSucceeded: number;
  publishFailed: number;
  publishTotal: number;
  latencySampleSize: number;
  medianPublishLatencyMs: number | null;
  firstSessionTotalUsers: number;
  firstSessionSucceededUsers: number;
  voiceValidationFailures: number;
  voiceStrictMismatches: number;
  voiceProviderErrors: number;
  voiceProviderErrorBreakdown: Partial<Record<VoiceProviderErrorCategory, number>>;
  voiceFallbackSelections: number | null;
  voiceReuseSelections: number | null;
}

interface FailedJobErrorRow {
  error: string | null;
}

export interface StudentJobSummaryRow {
  studentId: string;
  lastLessonAt: Date | null;
  pendingDrafts: number;
}

export interface UpdateJobMetadataParams {
  id: string;
  expectedState?: JobState;
  preset?: string;
  learningPresetId?: string;
  publishTarget?: PublishTarget;
  withTts?: boolean;
  forceTts?: boolean;
  ttsStrategy?: TtsStrategy;
  ttsProvider?: TtsProviderId;
  ttsModel?: TtsModelId | null;
  upload?: JobUploadOption | null;
  voiceId?: string;
  voiceAccent?: string;
}

export async function insertJob(
  params: InsertJobParams,
  options?: { client?: PoolClient },
): Promise<JobRecord> {
  return insertJobWithState(params, 'queued', options);
}

export async function insertApprovalJob(
  params: InsertJobParams,
  options?: { client?: PoolClient },
): Promise<JobRecord> {
  return insertJobWithState(params, 'awaiting_approval', options);
}

async function insertJobWithState(
  params: InsertJobParams,
  state: JobState,
  options?: { client?: PoolClient },
): Promise<JobRecord> {
  requireTypedAssignment(params.assignmentArtifact);
  const id = params.id ?? randomUUID();
  const now = new Date();

  const insert = async (client: PoolClient) => {
    const result = await client.query(
      String.raw`
      INSERT INTO jobs (
        id,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        auto_publish,
        source_job_id,
        created_at,
        updated_at,
        user_id,
        student_id
      )
      VALUES (
        $1, $2, $3, $4, $30::jsonb, $31, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29
      )
      RETURNING
        id,
        student_id,
        (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        html_url,
        auto_publish,
        created_at,
        updated_at,
        started_at,
        finished_at,
        error,
        manifest_path,
        source_job_id,
        user_id
      `,
      [
        id,
        state,
        params.md ?? null,
        params.mdStorageUri ?? null,
        params.recordingId ?? null,
        params.transcriptId ?? null,
        params.promptPackageId ?? null,
        params.draftId ?? null,
        params.lessonId ?? null,
        params.preset ?? null,
        params.learningPresetId ?? null,
        params.learningPresetVersion ?? null,
        params.promptSnapshotVersion ?? null,
        params.promptAlias ?? null,
        params.withTts ?? false,
        params.upload ?? null,
        params.voiceId ?? null,
        params.voiceAccent ?? null,
        params.forceTts ?? null,
        params.publishTarget ?? null,
        params.ttsStrategy ?? null,
        params.ttsProvider ?? null,
        params.ttsModel ?? null,
        params.autoPublish ?? false,
        params.sourceJobId ?? null,
        now,
        now,
        params.userId ?? null,
        params.studentId ?? null,
        params.assignmentArtifact ? JSON.stringify(params.assignmentArtifact) : null,
        params.assignmentRendererVersion ?? ASSIGNMENT_HTML_RENDERER_VERSION,
      ],
    );
    return result.rows[0];
  };
  const row = options?.client ? await insert(options.client) : await withPgClient(insert);

  logger.info('Job inserted', { jobId: id, state });

  return mapRowToJob(row);
}

// getJobById.declaration()
export async function getJobById(
  id: string,
  options?: { client?: PoolClient; forUpdate?: boolean },
): Promise<JobRecord | null> {
  const load = async (client: PoolClient) => {
    const result = await client.query(
      String.raw`
      SELECT
        j.id,
        ${ASSIGNMENT_SESSION_LINEAGE_SELECT},
        j.student_id,
        (SELECT s.student FROM students s WHERE s.id = j.student_id) AS student_name,
        j.state,
        j.md,
        j.md_storage_uri,
        j.assignment_artifact,
        j.assignment_renderer_version,
        j.recording_id,
        j.transcript_id,
        j.prompt_package_id,
        j.draft_id,
        j.lesson_id,
        j.preset,
        j.learning_preset_id,
        j.learning_preset_version,
        j.prompt_snapshot_version,
        j.prompt_alias,
        j.with_tts,
        j.upload,
        j.voice_id,
        j.voice_accent,
        j.force_tts,
        j.publish_target,
        j.mode,
        j.tts_provider,
        j.tts_model,
        j.html_url,
        j.auto_publish,
        j.created_at,
        j.updated_at,
        j.started_at,
        j.finished_at,
        j.error,
        j.manifest_path,
        j.source_job_id,
        j.user_id
      FROM jobs j
      WHERE j.id = $1
      ${options?.forUpdate ? 'FOR UPDATE' : ''}
      `,
      [id],
    );
    return result.rows[0];
  };
  const row = options?.client ? await load(options.client) : await withPgClient(load);

  return row ? mapRowToJob(row) : null;
}

// These checks also apply before session confirmation: the worker can run as soon
// as the queue accepts the reservation. Never infer ownership from the public DTO.
const SHARE_REVIEW = 'review_required: Share publication outcome unknown';
const SHARE_LEASE = "interval '90 seconds'";
// Authorized without a stored token: a page may exist under a URL nobody recorded.
const UNTRACKED_PUBLICATION = "(share_phase = 'authorized' AND share_token IS NULL)";

// Lock the root before taking the descendant snapshot. All publication sequence
// writers take this lock, including children with a different advisory key.
async function hasPublishedDescendant(client: PoolClient, id: string): Promise<boolean> {
  const published = await client.query(
    `WITH RECURSIVE lineage AS (
       SELECT id, state, publication_sequence, html_url, published_content_hash
       FROM jobs WHERE source_job_id = $1
       UNION ALL
       SELECT j.id, j.state, j.publication_sequence, j.html_url, j.published_content_hash
       FROM jobs j JOIN lineage l ON j.source_job_id = l.id
     )
     SELECT 1 FROM lineage WHERE state = 'succeeded' OR publication_sequence > 0
       OR html_url IS NOT NULL OR published_content_hash IS NOT NULL LIMIT 1`,
    [id],
  );
  return published.rows.length !== 0;
}

export async function renewShareLease(id: string, attempt: string): Promise<boolean> {
  return withPgClient(async (client) => {
    // A plain UPDATE can evaluate clock_timestamp() before a lock wait and
    // keep that result if the blocking transaction only locked the tuple.
    const result = await client.query(
      `WITH owned AS MATERIALIZED (
         SELECT share_lease_until FROM jobs
         WHERE id = $1 AND state = 'running' AND share_attempt_id = $2
         FOR UPDATE
       )
       UPDATE jobs SET share_lease_until = clock_timestamp() + ${SHARE_LEASE}
       WHERE id = $1 AND (SELECT share_lease_until > clock_timestamp() FROM owned)`,
      [id, attempt],
    );
    return result.rowCount === 1;
  });
}

export interface ShareAttempt {
  id: string;
  attempt: string;
  contentHash: string;
}

// Commit before forking or allowing the first external write. Losing a commit
// response must never grant another authorization, even to the same child.
// Authorization stores the proposed private token once; a retry gets the stored one.
// The token is a URL secret: keep it out of JobRecord, logs and error messages.
export async function advanceShareAttempt(
  owner: ShareAttempt,
  phase: 'executing' | 'authorized',
  proposedShareToken?: string,
): Promise<string | undefined> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        jobStateCoordinationKey(owner.id),
      ]);
      if (
        !(await lockShareAttempt(client, owner, phase === 'executing' ? 'claimed' : 'executing'))
      ) {
        throw new Error('Share attempt no longer eligible');
      }
      const changed = await client.query<{ share_token: string | null }>(
        `UPDATE jobs SET share_phase = $2, share_token = COALESCE(share_token, $3::text)
         WHERE id = $1 AND share_lease_until > clock_timestamp()
         RETURNING share_token`,
        [owner.id, phase, proposedShareToken ?? null],
      );
      const row = changed.rows[0];
      if (!row) throw new Error('Share lease expired');
      await client.query('COMMIT');
      return row.share_token ?? undefined;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

// The parent can die without reporting, and only failed or queued work can be
// retried. Keep the phase: it tells recovery whether a retry is safe.
export async function failExpiredShareAttempts(): Promise<JobRecord[]> {
  const expired = await withPgClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `WITH expired AS (
         SELECT id FROM jobs
         WHERE state = 'running' AND share_lease_until <= clock_timestamp()
         ORDER BY share_lease_until LIMIT 20
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j SET state = 'failed', share_lease_until = NULL,
         share_phase = CASE WHEN ${UNTRACKED_PUBLICATION} THEN 'review_required' ELSE share_phase END,
         error = CASE WHEN ${UNTRACKED_PUBLICATION} THEN $1
                      ELSE 'Share interrupted. Retry publication.' END,
         finished_at = NOW(), updated_at = NOW()
       FROM expired WHERE j.id = expired.id
       RETURNING j.id`,
      [SHARE_REVIEW],
    );
    return result.rows;
  });
  const jobs = await Promise.all(expired.map(({ id }) => getJobById(id)));
  return jobs.filter((job): job is JobRecord => job !== null);
}

export async function failExpiredPreAuthorizationShareAttempts(limit = 20): Promise<JobRecord[]> {
  const expired = await withPgClient(async (client) => {
    const result = await client.query<{ id: string }>(
      `WITH expired AS (
         SELECT id FROM jobs
         WHERE state = 'running'
           AND share_phase IN ('claimed', 'executing')
           AND share_lease_until <= clock_timestamp()
         ORDER BY share_lease_until LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE jobs j SET state = 'failed', share_lease_until = NULL,
         error = 'Share interrupted. Retry publication.',
         finished_at = NOW(), updated_at = NOW()
       FROM expired WHERE j.id = expired.id
       RETURNING j.id`,
      [limit],
    );
    return result.rows;
  });
  const jobs = await Promise.all(expired.map(({ id }) => getJobById(id)));
  return jobs.filter((job): job is JobRecord => job !== null);
}

export interface ShareAttemptReconciliationCandidate {
  job: JobRecord;
  shareAttemptId: string;
  sharePhase: 'authorized';
  /** Secret private homework link token when configured. Never expose in DTOs, events, logs or errors. */
  shareToken: string | null;
  /** Read-only snapshot of frozen owner/lineage/renderer integrity and absence of published descendants. */
  authorityValid: boolean;
}

const SHARE_CANDIDATE_AUTHORITY_SQL = `(
  j.assignment_renderer_version = $rendererVersion
  AND EXISTS (
    SELECT 1 FROM assignment_sessions s
    WHERE s.share_job_id = j.id
      AND ${assignmentShareJobIntegritySql('j', 's')}
  )
  AND NOT EXISTS (
    WITH RECURSIVE lineage AS (
      SELECT id, state, publication_sequence, html_url, published_content_hash
      FROM jobs WHERE source_job_id = j.id
      UNION ALL
      SELECT child.id, child.state, child.publication_sequence, child.html_url, child.published_content_hash
      FROM jobs child JOIN lineage l ON child.source_job_id = l.id
    )
    SELECT 1 FROM lineage
    WHERE state = 'succeeded' OR publication_sequence > 0
      OR html_url IS NOT NULL OR published_content_hash IS NOT NULL
  )
)`;

interface ShareCandidateRow extends JobRow {
  share_attempt_id: string;
  share_phase: 'authorized';
  share_token: string | null;
  authority_valid: boolean;
}

const SHARE_CANDIDATE_SELECT_COLUMNS = `
  j.share_attempt_id,
  j.share_phase,
  j.share_token,
  j.id,
  j.student_id,
  (SELECT st.student FROM students st WHERE st.id = j.student_id) AS student_name,
  j.state,
  j.md,
  j.md_storage_uri,
  j.assignment_artifact,
  j.assignment_renderer_version,
  j.recording_id,
  j.transcript_id,
  j.prompt_package_id,
  j.draft_id,
  j.lesson_id,
  j.preset,
  j.learning_preset_id,
  j.learning_preset_version,
  j.prompt_snapshot_version,
  j.prompt_alias,
  j.with_tts,
  j.upload,
  j.voice_id,
  j.voice_accent,
  j.force_tts,
  j.publish_target,
  j.mode,
  j.tts_provider,
  j.tts_model,
  j.html_url,
  j.auto_publish,
  j.created_at,
  j.updated_at,
  j.started_at,
  j.finished_at,
  j.error,
  j.manifest_path,
  j.source_job_id,
  j.user_id
`;

function mapShareCandidateRow(row: ShareCandidateRow): ShareAttemptReconciliationCandidate {
  return {
    job: mapRowToJob(row),
    shareAttemptId: row.share_attempt_id,
    sharePhase: row.share_phase,
    shareToken: row.share_token,
    authorityValid: Boolean(row.authority_valid),
  };
}

export async function listExpiredAuthorizedShareAttempts(
  limit = 20,
): Promise<ShareAttemptReconciliationCandidate[]> {
  const rows = await withPgClient(async (client) => {
    const result = await client.query<ShareCandidateRow>(
      `SELECT
         ${SHARE_CANDIDATE_SELECT_COLUMNS},
         ${SHARE_CANDIDATE_AUTHORITY_SQL.replace('$rendererVersion', '$2')} AS authority_valid
       FROM jobs j
       WHERE j.state = 'running'
         AND j.share_phase = 'authorized'
         AND j.share_attempt_id IS NOT NULL
         AND j.share_lease_until <= clock_timestamp()
         AND j.source_job_id IS NULL
         AND j.assignment_artifact IS NOT NULL
         AND j.publish_target = 'html'
         AND j.html_url IS NULL
         AND j.published_content_hash IS NULL
         AND j.publication_sequence = 0
         AND j.manifest_path IS NULL
         AND COALESCE(j.error, '') NOT ILIKE 'cancelled%'
       ORDER BY j.share_lease_until ASC, j.id ASC
       LIMIT $1`,
      [limit, ASSIGNMENT_HTML_RENDERER_VERSION],
    );
    return result.rows;
  });
  return rows.map(mapShareCandidateRow);
}

export async function getShareAttemptReconciliationCandidate(
  jobId: string,
  options?: { allowFailedAuthorized?: boolean },
): Promise<ShareAttemptReconciliationCandidate | null> {
  const allowFailedAuthorized = options?.allowFailedAuthorized === true;
  const row = await withPgClient(async (client) => {
    const result = await client.query<ShareCandidateRow>(
      `SELECT
         ${SHARE_CANDIDATE_SELECT_COLUMNS},
         ${SHARE_CANDIDATE_AUTHORITY_SQL.replace('$rendererVersion', '$2')} AS authority_valid
       FROM jobs j
       WHERE j.id = $1
         AND (
           (j.state = 'running' AND j.share_lease_until <= clock_timestamp())
           OR ($3::boolean AND j.state = 'failed' AND j.share_lease_until IS NULL)
         )
         AND j.share_phase = 'authorized'
         AND j.share_attempt_id IS NOT NULL
         AND j.source_job_id IS NULL
         AND j.assignment_artifact IS NOT NULL
         AND j.publish_target = 'html'
         AND j.html_url IS NULL
         AND j.published_content_hash IS NULL
         AND j.publication_sequence = 0
         AND j.manifest_path IS NULL
         AND COALESCE(j.error, '') NOT ILIKE 'cancelled%'`,
      [jobId, ASSIGNMENT_HTML_RENDERER_VERSION, allowFailedAuthorized],
    );
    return result.rows[0] ?? null;
  });
  return row ? mapShareCandidateRow(row) : null;
}

const JOB_UPDATE_RETURNING_COLUMNS = `
  id,
  student_id,
  (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
  state,
  md,
  md_storage_uri,
  assignment_artifact,
  assignment_renderer_version,
  recording_id,
  transcript_id,
  prompt_package_id,
  draft_id,
  lesson_id,
  preset,
  learning_preset_id,
  learning_preset_version,
  prompt_snapshot_version,
  prompt_alias,
  with_tts,
  upload,
  voice_id,
  voice_accent,
  force_tts,
  publish_target,
  mode,
  tts_provider,
  tts_model,
  html_url,
  auto_publish,
  created_at,
  updated_at,
  started_at,
  finished_at,
  error,
  manifest_path,
  source_job_id,
  user_id
`;

async function lockReconcilableShareAttempt(
  client: PoolClient,
  args: {
    id: string;
    attempt: string;
    contentHash: string;
    htmlUrl: string;
    expectedUserId?: string | null;
    allowFailedAuthorized?: boolean;
  },
): Promise<'running' | 'failed' | null> {
  const result = await client.query<{ state: 'running' | 'failed' }>(
    `SELECT j.state FROM jobs j JOIN assignment_sessions s ON s.share_job_id = j.id
     WHERE j.id = $1
       AND (
         (j.state = 'running' AND j.share_lease_until <= clock_timestamp())
         OR ($8::boolean AND j.state = 'failed' AND j.share_lease_until IS NULL)
       )
       AND j.share_attempt_id = $2
       AND j.share_phase = 'authorized'
       AND COALESCE(j.error, '') NOT ILIKE 'cancelled%'
       AND j.assignment_artifact ->> 'contentHash' = $3
       AND j.assignment_renderer_version = $4
       AND j.publish_target = 'html'
       AND j.html_url IS NULL
       AND j.published_content_hash IS NULL
       AND j.publication_sequence = 0
       AND j.manifest_path IS NULL
       AND ${assignmentShareJobIntegritySql('j', 's')}
       AND j.share_token IS NOT NULL AND $5::text = $6::text || j.share_token
       AND ($7::uuid IS NULL OR j.user_id = $7::uuid)
     FOR UPDATE OF s, j`,
    [
      args.id,
      args.attempt,
      args.contentHash,
      ASSIGNMENT_HTML_RENDERER_VERSION,
      args.htmlUrl,
      `https://${HOMEWORK_SHARE_HOST}/`,
      args.expectedUserId ?? null,
      args.allowFailedAuthorized === true,
    ],
  );
  const lockedState = result.rows[0]?.state ?? null;
  if (!lockedState) return null;
  if (await hasPublishedDescendant(client, args.id)) return null;
  return lockedState;
}

export async function reconcileShareAttemptSuccess(args: {
  id: string;
  attempt: string;
  contentHash: string;
  manifestPath: string;
  htmlUrl: string;
  expectedUserId?: string | null;
  allowFailedAuthorized?: boolean;
  finishedAt?: Date;
  homeworkDisplay?: HomeworkNoticeDisplay;
}): Promise<JobRecord | null> {
  if (!args.htmlUrl.trim() || !args.manifestPath.trim() || !args.contentHash) {
    return null;
  }
  const finishedAt = args.finishedAt ?? new Date();
  const row = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        jobStateCoordinationKey(args.id),
      ]);
      const lockedState = await lockReconcilableShareAttempt(client, args);
      if (!lockedState) {
        await client.query('COMMIT');
        return null;
      }
      const publication = await reservePublishedJobSequence(client, args.id);
      const result = await client.query<JobRow>(
        `UPDATE jobs
         SET
           state = 'succeeded',
           error = NULL,
           share_lease_until = NULL,
           manifest_path = $1,
           html_url = $2,
           publication_sequence = COALESCE($3, publication_sequence),
           published_content_hash = $4,
           finished_at = COALESCE($5, finished_at),
           updated_at = now()
         WHERE id = $6
           AND state = $7
           AND share_attempt_id = $8
           AND share_phase = 'authorized'
           AND COALESCE(error, '') NOT ILIKE 'cancelled%'
           AND html_url IS NULL
           AND manifest_path IS NULL
           AND published_content_hash IS NULL
           AND publication_sequence = 0
         RETURNING ${JOB_UPDATE_RETURNING_COLUMNS}`,
        [
          args.manifestPath,
          args.htmlUrl,
          publication?.sequence ?? null,
          args.contentHash,
          finishedAt,
          args.id,
          lockedState,
          args.attempt,
        ],
      );
      const published = result.rows[0];
      if (!published) {
        await client.query('ROLLBACK');
        return null;
      }
      await finalizePublishedJobEffects(
        client,
        args.id,
        published,
        publication,
        args.homeworkDisplay,
      );
      await client.query('COMMIT');
      return published;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  if (!row) return null;
  logger.info('Reconciled Share publication success from verified evidence', {
    jobId: args.id,
    state: row.state,
  });
  return mapRowToJob(row);
}

export async function markShareAttemptReviewRequired(args: {
  id: string;
  attempt: string;
  reason?: string;
  allowFailedAuthorized?: boolean;
}): Promise<JobRecord | null> {
  const reviewError =
    args.reason && args.reason.startsWith('review_required:') ? args.reason : SHARE_REVIEW;
  const row = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        jobStateCoordinationKey(args.id),
      ]);
      await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [args.id]);
      const result = await client.query<JobRow>(
        `UPDATE jobs
         SET
           state = 'failed',
           share_phase = 'review_required',
           share_lease_until = NULL,
           error = $3,
           finished_at = COALESCE(finished_at, NOW()),
           updated_at = NOW()
         WHERE id = $1
           AND share_attempt_id = $2
           AND share_phase = 'authorized'
           AND (
             (state = 'running' AND share_lease_until <= clock_timestamp())
             OR ($4::boolean AND state = 'failed' AND share_lease_until IS NULL)
           )
           AND COALESCE(error, '') NOT ILIKE 'cancelled%'
           AND html_url IS NULL
           AND manifest_path IS NULL
           AND published_content_hash IS NULL
           AND publication_sequence = 0
         RETURNING ${JOB_UPDATE_RETURNING_COLUMNS}`,
        [args.id, args.attempt, reviewError, args.allowFailedAuthorized === true],
      );
      await client.query('COMMIT');
      return result.rows[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return row ? mapRowToJob(row) : null;
}

export async function failExpiredShareAttemptById(args: {
  id: string;
  attempt: string;
}): Promise<JobRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        jobStateCoordinationKey(args.id),
      ]);
      await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [args.id]);
      const result = await client.query<JobRow>(
        `UPDATE jobs
         SET
           state = 'failed',
           share_lease_until = NULL,
           error = 'Share interrupted. Retry publication.',
           finished_at = COALESCE(finished_at, NOW()),
           updated_at = NOW()
         WHERE id = $1
           AND state = 'running'
           AND share_attempt_id = $2
           AND share_phase = 'authorized'
           AND share_token IS NOT NULL
           AND share_lease_until <= clock_timestamp()
           AND COALESCE(error, '') NOT ILIKE 'cancelled%'
           AND html_url IS NULL
           AND manifest_path IS NULL
           AND published_content_hash IS NULL
           AND publication_sequence = 0
         RETURNING ${JOB_UPDATE_RETURNING_COLUMNS}`,
        [args.id, args.attempt],
      );
      await client.query('COMMIT');
      return result.rows[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return row ? mapRowToJob(row) : null;
}

async function finalizePublishedJobEffects(
  client: PoolClient,
  id: string,
  published: Pick<JobRow, 'student_id' | 'assignment_artifact' | 'lesson_id'> | undefined,
  publication: { rootId: string; sequence: string } | null,
  homeworkDisplay?: HomeworkNoticeDisplay,
): Promise<void> {
  if (publication && published?.student_id && published.assignment_artifact) {
    if (
      process.env.STUDENT_PORTAL_ENABLED === 'true' &&
      process.env.STUDENT_HOMEWORK_EMAIL_ENABLED === 'true' &&
      published.lesson_id
    ) {
      await enqueueHomeworkEmail(client, id, publication.rootId, homeworkDisplay);
    }
    await recordHomeworkMemoryHandoff(client, {
      assignmentLineageKey: publication.rootId,
      jobId: id,
      studentId: published.student_id,
    });
  }
}

async function lockShareAttempt(
  client: PoolClient,
  owner: ShareAttempt,
  phase: string,
  publishedUrl: string | null = null,
) {
  const result = await client.query(
    `SELECT 1 FROM jobs j JOIN assignment_sessions s ON s.share_job_id = j.id
     WHERE j.id = $1 AND j.state = 'running' AND j.share_attempt_id = $2
       AND j.share_phase = $3 AND j.share_lease_until > clock_timestamp()
       AND j.assignment_artifact ->> 'contentHash' = $4
       AND j.assignment_renderer_version = $5 AND j.publish_target = 'html'
       AND j.html_url IS NULL AND j.published_content_hash IS NULL AND j.publication_sequence = 0
       AND j.manifest_path IS NULL AND ${assignmentShareJobIntegritySql('j', 's')}
       AND ($6::text IS NULL OR j.share_token IS NULL OR $6::text = $7::text || j.share_token)
     FOR UPDATE OF s, j`,
    [
      owner.id,
      owner.attempt,
      phase,
      owner.contentHash,
      ASSIGNMENT_HTML_RENDERER_VERSION,
      publishedUrl,
      `https://${HOMEWORK_SHARE_HOST}/`,
    ],
  );
  return result.rows.length === 1 && !(await hasPublishedDescendant(client, owner.id));
}

/** An authorized attempt may have published. Read its manifest before asking for a retry. */
export class ShareReconciliationRequiredError extends Error {
  readonly code = 'share_reconciliation_required';

  constructor() {
    super('Share attempt needs a manifest check before it can be retried');
  }
}

export async function recoverAssignmentShareJob(
  params: {
    sessionId: string;
    userId: string;
    jobId: string;
    /** The ended attempt whose manifest was read and found missing. Compared under the job lock. */
    missingManifestAttempt?: string;
  },
  reactivateQueue: () => Promise<void>,
): Promise<JobRecord | null> {
  const client = await createPgPool().connect();
  const lockKey = jobStateCoordinationKey(params.jobId);
  let lockAttempted = false;
  let transactionOpen = false;
  try {
    lockAttempted = true;
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    await client.query('BEGIN');
    transactionOpen = true;
    const eligible = await client.query<{
      state: JobState;
      share_phase: string | null;
      share_attempt_id: string | null;
      live: boolean | null;
      renderer: number;
      cancelled: boolean | null;
      has_token: boolean;
    }>(
      `SELECT j.state, j.share_phase, j.share_attempt_id,
              j.share_lease_until > clock_timestamp() AS live,
              j.share_token IS NOT NULL AS has_token,
              j.error ILIKE 'cancelled%' AS cancelled, j.assignment_renderer_version AS renderer
       FROM jobs j JOIN assignment_sessions s ON s.share_job_id = j.id
       WHERE j.id = $3 AND j.state IN ('failed', 'queued', 'running')
         AND j.publish_target = 'html' AND j.html_url IS NULL
         AND j.published_content_hash IS NULL AND j.publication_sequence = 0
         AND j.assignment_artifact IS NOT NULL AND j.manifest_path IS NULL
         AND s.id = $1 AND s.user_id = $2 AND ${assignmentShareJobIntegritySql('j', 's')}
       FOR UPDATE OF s, j`,
      [params.sessionId, params.userId, params.jobId],
    );
    const job = eligible.rows[0];
    if (
      !job ||
      job.cancelled ||
      job.share_phase === 'cancelled' ||
      (job.state === 'running' && job.live) ||
      (await hasPublishedDescendant(client, params.jobId))
    ) {
      await client.query('COMMIT');
      transactionOpen = false;
      return null;
    }
    // Before authorization nothing was published: a stale child cannot authorize without
    // this attempt and a live lease, so a retry only repeats TTS. After authorization the
    // stored token makes the retry converge on the same create-only objects and URL.
    const retryable =
      job.renderer === ASSIGNMENT_HTML_RENDERER_VERSION &&
      (job.state === 'queued'
        ? job.share_phase === null
        : job.share_phase === 'claimed' ||
          job.share_phase === 'executing' ||
          (job.share_phase === 'authorized' && job.has_token));
    if (!retryable) {
      // An older API may have reset a job under review to queued.
      if (job.share_phase !== 'review_required' || job.state !== 'failed') {
        await client.query(
          `UPDATE jobs SET state = 'failed', share_phase = 'review_required',
            share_lease_until = NULL, error = $2, finished_at = COALESCE(finished_at, NOW()), updated_at = NOW()
           WHERE id = $1`,
          [params.jobId, SHARE_REVIEW],
        );
      }
      await client.query('COMMIT');
      transactionOpen = false;
      return await getJobById(params.jobId, { client });
    }
    // The lease may have ended, or another attempt may have run, after the caller's last look.
    // Attempt ids are never reused and an ended lease cannot be renewed, so a match is final.
    if (
      job.share_phase === 'authorized' &&
      job.share_attempt_id !== params.missingManifestAttempt
    ) {
      throw new ShareReconciliationRequiredError();
    }
    if (job.state !== 'queued') {
      await client.query(
        `UPDATE jobs SET state = 'queued', error = NULL, started_at = NULL, finished_at = NULL,
          share_phase = NULL, share_attempt_id = NULL, share_lease_until = NULL, updated_at = NOW()
         WHERE id = $1`,
        [params.jobId],
      );
    }
    await client.query('COMMIT');
    transactionOpen = false;

    // Commit queued before BullMQ dispatch, but keep competing state transitions behind this lock.
    await reactivateQueue();
    return await getJobById(params.jobId, { client });
  } catch (error) {
    if (transactionOpen) await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    let releaseError: Error | undefined;
    if (lockAttempted) {
      try {
        const unlocked = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
          [lockKey],
        );
        if (unlocked.rows[0]?.unlocked !== true) {
          releaseError = new Error('Assignment Share recovery lock was not held during cleanup');
        }
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error(String(error));
      }
    }
    // Destroy a connection whose session lock cleanup was uncertain; connection close releases it.
    client.release(releaseError);
  }
}

export async function resetFailedAssignmentCorrectionJob(
  params: {
    jobId: string;
    sourceJobId: string;
    expectedAssignmentHash: string;
  },
  options?: { client?: PoolClient },
): Promise<JobRecord | null> {
  const reset = async (client: PoolClient) => {
    const result = await client.query<{ id: string }>(
      String.raw`
      UPDATE jobs j
      SET state = 'queued', error = NULL, started_at = NULL, finished_at = NULL,
          manifest_path = NULL, html_url = NULL, updated_at = NOW()
      WHERE j.id = $1
        AND j.state = 'failed'
        AND j.source_job_id = $2
        AND j.md IS NULL
        AND j.assignment_artifact IS NOT NULL AND j.assignment_artifact ->> 'contentHash' = $3
        AND EXISTS (
          SELECT 1
          FROM job_action_history h
          WHERE h.job_id = $2
            AND h.created_job_id = j.id
            AND h.action_type = $4
            AND h.requested_by::text = j.user_id::text
            AND h.payload_json #>> '{operation}' = 'publish_correction'
            AND h.payload_json #>> '{publishedJobId}' = $2::text
            AND h.payload_json #>> '{draftId}' = j.draft_id::text
            AND h.payload_json #>> '{draftHash}' = $3
            AND jsonb_typeof(h.payload_json -> 'draftWorkingVersion') = 'number'
            AND h.payload_json #>> '{draftWorkingVersion}' ~ '^[1-9][0-9]*$'
        )
      RETURNING j.id
      `,
      [params.jobId, params.sourceJobId, params.expectedAssignmentHash, JobActionType.RERUN],
    );
    if (!result.rows[0]) return null;
    return getJobById(params.jobId, { client });
  };
  return options?.client ? reset(options.client) : withPgClient(reset);
}

export async function listJobs(options: JobListOptions): Promise<JobRecord[]> {
  const values: (string | string[] | number | Date)[] = [];
  const clauses = buildJobFilterClauses(options, values);
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const orderDirection = options.order === 'asc' ? 'ASC' : 'DESC';

  values.push(options.limit);
  const limitParam = values.length;
  values.push(options.offset);
  const offsetParam = values.length;

  const rows = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        j.id,
        ${ASSIGNMENT_SESSION_LINEAGE_SELECT},
        j.student_id,
        (SELECT s.student FROM students s WHERE s.id = j.student_id) AS student_name,
        j.state,
        j.md,
        j.md_storage_uri,
        j.assignment_artifact,
        j.assignment_renderer_version,
        j.recording_id,
        j.transcript_id,
        j.prompt_package_id,
        j.draft_id,
        j.lesson_id,
        j.preset,
        j.learning_preset_id,
        j.learning_preset_version,
        j.prompt_snapshot_version,
        j.prompt_alias,
        j.with_tts,
        j.upload,
        j.voice_id,
        j.voice_accent,
        j.force_tts,
        j.publish_target,
        j.mode,
        j.tts_provider,
        j.tts_model,
        j.html_url,
        j.auto_publish,
        j.created_at,
        j.updated_at,
        j.started_at,
        j.finished_at,
        j.error,
        j.manifest_path,
        j.source_job_id,
        j.user_id
      FROM jobs j
      ${whereClause}
      ORDER BY j.created_at ${orderDirection}, j.id ${orderDirection}
      LIMIT $${limitParam} OFFSET $${offsetParam}
      `,
      values,
    );
    return result.rows;
  });

  return rows.map((row) => mapRowToJob(row));
}

export async function countJobs(filters: JobListFilters = {}): Promise<number> {
  const values: (string | string[] | Date)[] = [];
  const clauses = buildJobFilterClauses(filters, values);
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const result = await withPgClient(async (client: PoolClient) => {
    const queryResult = await client.query(
      `
      SELECT COUNT(*) as count
      FROM jobs j
      ${whereClause}
      `,
      values,
    );
    return queryResult;
  });

  return Number.parseInt(result.rows[0]?.count ?? '0', 10);
}

export async function getJobSummary(filters: JobListFilters = {}): Promise<JobSummaryCounts> {
  const values: (string | string[] | Date)[] = [];
  const clauses = buildJobFilterClauses(filters, values);
  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        COUNT(*)::int as total,
        COUNT(*) FILTER (WHERE j.state = 'queued')::int as queued,
        COUNT(*) FILTER (WHERE j.state = 'running')::int as running,
        COUNT(*) FILTER (WHERE j.state = 'awaiting_approval')::int as awaiting_approval,
        COUNT(*) FILTER (WHERE j.state = 'succeeded')::int as succeeded,
        COUNT(*) FILTER (WHERE j.state = 'failed')::int as failed,
        COUNT(*) FILTER (WHERE j.with_tts IS TRUE)::int as tts_enabled,
        COUNT(*) FILTER (WHERE j.with_tts IS TRUE AND j.state = 'succeeded')::int as tts_succeeded
      FROM jobs j
      ${whereClause}
      `,
      values,
    );
    return result.rows[0];
  });

  return {
    total: row?.total ?? 0,
    queued: row?.queued ?? 0,
    running: row?.running ?? 0,
    awaitingApproval: row?.awaiting_approval ?? 0,
    succeeded: row?.succeeded ?? 0,
    failed: row?.failed ?? 0,
    ttsEnabled: row?.tts_enabled ?? 0,
    ttsSucceeded: row?.tts_succeeded ?? 0,
  };
}

export async function getReadinessMetrics(
  filters: ReadinessMetricsFilters,
): Promise<ReadinessMetricsSnapshot> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      String.raw`
      WITH window_jobs AS (
        SELECT
          j.id,
          j.user_id,
          j.state,
          j.publish_target,
          j.created_at,
          j.finished_at,
          j.error
        FROM jobs j
        WHERE j.created_at >= $1
          AND j.created_at <= $2
          AND ($3::uuid IS NULL OR j.user_id = $3::uuid)
      ),
      publish_jobs AS (
        SELECT *
        FROM window_jobs
        WHERE publish_target = 'html'
      ),
      terminal_publish_jobs AS (
        SELECT *
        FROM publish_jobs
        WHERE state IN ('succeeded', 'failed')
      ),
      first_session_candidates AS (
        SELECT
          user_id,
          state,
          ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at ASC, id ASC) AS rank_in_window
        FROM publish_jobs
        WHERE user_id IS NOT NULL
      ),
      first_session AS (
        SELECT
          COUNT(*)::int AS total_users,
          COUNT(*) FILTER (WHERE state = 'succeeded')::int AS succeeded_users
        FROM first_session_candidates
        WHERE rank_in_window = 1
      ),
      terminal_aggregates AS (
        SELECT
          COUNT(*) FILTER (WHERE state = 'succeeded')::int AS publish_succeeded,
          COUNT(*) FILTER (WHERE state = 'failed')::int AS publish_failed,
          COUNT(*)::int AS publish_total,
          COUNT(*) FILTER (WHERE state = 'succeeded' AND finished_at IS NOT NULL)::int AS latency_sample_size,
          PERCENTILE_CONT(0.5) WITHIN GROUP (
            ORDER BY EXTRACT(EPOCH FROM (finished_at - created_at)) * 1000
          ) FILTER (WHERE state = 'succeeded' AND finished_at IS NOT NULL)
            AS median_publish_latency_ms
        FROM terminal_publish_jobs
      ),
      voice_alignment_aggregates AS (
        SELECT
          COUNT(*) FILTER (
            WHERE state = 'failed'
              AND error IS NOT NULL
              AND (
                error ILIKE '%Front matter:%'
                OR error ILIKE '%study_text_type%'
                OR error ILIKE '%speaker_profiles%'
                OR error ILIKE '%speaker_labels%'
              )
          )::int AS voice_validation_failures,
          COUNT(*) FILTER (
            WHERE state = 'failed'
              AND error IS NOT NULL
              AND (
                error ILIKE '%does not match study-text content%'
                OR error ILIKE '%unsupported accent%'
                OR error ILIKE '%unsupported style%'
                OR error ILIKE '%does not exist in the current voice catalog%'
                OR error ILIKE '%has no matching speaker_profile%'
              )
          )::int AS voice_strict_mismatches,
          COUNT(*) FILTER (
            WHERE state = 'failed'
              AND error IS NOT NULL
              AND error ~* '\\[(invalid_voice_id|unsupported_voice_capability|provider_rate_limit|provider_timeout|provider_contract_error)\\]'
          )::int AS voice_provider_errors,
          COUNT(*) FILTER (
            WHERE state = 'failed' AND error IS NOT NULL AND error ~* '\\[invalid_voice_id\\]'
          )::int AS provider_invalid_voice_id,
          COUNT(*) FILTER (
            WHERE state = 'failed' AND error IS NOT NULL AND error ~* '\\[unsupported_voice_capability\\]'
          )::int AS provider_unsupported_voice_capability,
          COUNT(*) FILTER (
            WHERE state = 'failed' AND error IS NOT NULL AND error ~* '\\[provider_rate_limit\\]'
          )::int AS provider_rate_limit,
          COUNT(*) FILTER (
            WHERE state = 'failed' AND error IS NOT NULL AND error ~* '\\[provider_timeout\\]'
          )::int AS provider_timeout,
          COUNT(*) FILTER (
            WHERE state = 'failed' AND error IS NOT NULL AND error ~* '\\[provider_contract_error\\]'
          )::int AS provider_contract_error,
          NULL::int AS voice_fallback_selections,
          NULL::int AS voice_reuse_selections
        FROM window_jobs
      )
      SELECT
        ta.publish_succeeded,
        ta.publish_failed,
        ta.publish_total,
        ta.latency_sample_size,
        ta.median_publish_latency_ms,
        fs.total_users::int AS first_session_total_users,
        fs.succeeded_users::int AS first_session_succeeded_users,
        va.voice_validation_failures,
        va.voice_strict_mismatches,
        va.voice_provider_errors,
        va.provider_invalid_voice_id,
        va.provider_unsupported_voice_capability,
        va.provider_rate_limit,
        va.provider_timeout,
        va.provider_contract_error,
        va.voice_fallback_selections,
        va.voice_reuse_selections
      FROM terminal_aggregates ta
      CROSS JOIN first_session fs
      CROSS JOIN voice_alignment_aggregates va
      `,
      [filters.from, filters.to, filters.userId ?? null],
    );
    return result.rows[0];
  });

  return {
    publishSucceeded: Number(row?.publish_succeeded ?? 0),
    publishFailed: Number(row?.publish_failed ?? 0),
    publishTotal: Number(row?.publish_total ?? 0),
    latencySampleSize: Number(row?.latency_sample_size ?? 0),
    medianPublishLatencyMs:
      row?.median_publish_latency_ms == null ? null : Number(row.median_publish_latency_ms),
    firstSessionTotalUsers: Number(row?.first_session_total_users ?? 0),
    firstSessionSucceededUsers: Number(row?.first_session_succeeded_users ?? 0),
    voiceValidationFailures: Number(row?.voice_validation_failures ?? 0),
    voiceStrictMismatches: Number(row?.voice_strict_mismatches ?? 0),
    voiceProviderErrors: Number(row?.voice_provider_errors ?? 0),
    voiceProviderErrorBreakdown: {
      invalid_voice_id: Number(row?.provider_invalid_voice_id ?? 0),
      unsupported_voice_capability: Number(row?.provider_unsupported_voice_capability ?? 0),
      provider_rate_limit: Number(row?.provider_rate_limit ?? 0),
      provider_timeout: Number(row?.provider_timeout ?? 0),
      provider_contract_error: Number(row?.provider_contract_error ?? 0),
    },
    voiceFallbackSelections:
      row?.voice_fallback_selections == null ? null : Number(row.voice_fallback_selections),
    voiceReuseSelections:
      row?.voice_reuse_selections == null ? null : Number(row.voice_reuse_selections),
  };
}

export async function listFailedJobErrorsForReadiness(
  filters: ReadinessMetricsFilters,
): Promise<string[]> {
  const rows = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT error
      FROM jobs
      WHERE created_at >= $1
        AND created_at <= $2
        AND ($3::uuid IS NULL OR user_id = $3::uuid)
        AND publish_target IS NOT NULL
        AND state = 'failed'
        AND error IS NOT NULL
      `,
      [filters.from, filters.to, filters.userId ?? null],
    );
    return result.rows as FailedJobErrorRow[];
  });

  return rows
    .map((row) => row.error)
    .filter((error): error is string => typeof error === 'string' && error.length > 0);
}

// updateJobStateAndResult.declaration()
export async function updateJobStateAndResult(args: {
  id: string;
  shareAttempt?: string;
  cancellation?: true;
  expectedState: JobState;
  nextState: JobState;
  error?: string | null;
  manifestPath?: string | null;
  htmlUrl?: string | null;
  publishedContentHash?: string | null;
  homeworkDisplay?: HomeworkNoticeDisplay;
  startedAt?: Date | null;
  finishedAt?: Date | null;
}): Promise<(JobRecord & { shareAttempt?: string }) | null> {
  const {
    id,
    expectedState,
    nextState,
    manifestPath = null,
    startedAt = null,
    finishedAt = null,
    htmlUrl = null,
    publishedContentHash = null,
  } = args;
  // A teacher cancellation is stored without an attempt. An attempt that reports
  // "cancelled" lost its lease, and that prefix would block its retry.
  const error =
    args.shareAttempt && args.error?.toLowerCase().startsWith('cancelled')
      ? `Share interrupted: ${args.error}`
      : (args.error ?? null);

  assertTransition(expectedState, nextState);

  const row = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        jobStateCoordinationKey(id),
      ]);
      const claiming = expectedState === 'queued' && nextState === 'running';
      const cancelling = nextState === 'failed' && args.cancellation === true && !args.shareAttempt;
      // Success locks through lockShareAttempt. Failure must also wait for
      // the row before the terminal UPDATE evaluates the lease deadline.
      if (args.shareAttempt && nextState === 'failed') {
        await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [id]);
      }
      if (args.shareAttempt && nextState === 'succeeded') {
        if (
          !htmlUrl?.trim() ||
          !manifestPath?.trim() ||
          !publishedContentHash ||
          !(await lockShareAttempt(
            client,
            { id, attempt: args.shareAttempt, contentHash: publishedContentHash },
            'authorized',
            htmlUrl,
          ))
        ) {
          throw new Error('Share success lacks current publication authority');
        }
      }
      const publication =
        nextState === 'succeeded' ? await reservePublishedJobSequence(client, id) : null;
      const result = await client.query(
        `
      UPDATE jobs
      SET
        state = $1,
        error = CASE WHEN $1 = 'failed' AND ${UNTRACKED_PUBLICATION} AND NOT $13
                     THEN $14 ELSE COALESCE($2, error) END,
        share_phase = CASE
          WHEN is_share THEN 'claimed'
          WHEN $13 AND share_phase IN ('claimed', 'executing') THEN 'cancelled'
          WHEN $1 = 'failed' AND ${UNTRACKED_PUBLICATION} AND NOT $13 THEN 'review_required'
          ELSE share_phase END,
        share_attempt_id = CASE WHEN is_share THEN $11 ELSE share_attempt_id END,
        share_lease_until = CASE WHEN is_share THEN clock_timestamp() + ${SHARE_LEASE}
                                 ELSE NULL END,
        manifest_path = COALESCE($3, manifest_path),
        html_url = COALESCE($4, html_url),
        started_at = COALESCE($5, started_at),
        finished_at = COALESCE($6, finished_at),
        publication_sequence = COALESCE($9, publication_sequence),
        published_content_hash = CASE
          WHEN $1 = 'succeeded' THEN COALESCE($10, published_content_hash)
          ELSE published_content_hash
        END,
        updated_at = now()
      FROM (SELECT $11::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM assignment_sessions s JOIN jobs j ON j.id = s.share_job_id
        WHERE j.id = $7 AND j.source_job_id IS NULL AND j.assignment_artifact IS NOT NULL
          AND j.publish_target = 'html'
      ) AS is_share) scope
      WHERE id = $7 AND state = $8
        AND ($13 OR (share_attempt_id IS NOT DISTINCT FROM $12::uuid
          AND ($12::uuid IS NULL OR share_lease_until > clock_timestamp())))
        AND ($11::uuid IS NULL OR share_phase IS NULL)
        AND (NOT is_share OR (html_url IS NULL AND manifest_path IS NULL
          AND published_content_hash IS NULL AND publication_sequence = 0 AND error IS NULL))
      RETURNING
        share_attempt_id,
        id,
        student_id,
        (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        html_url,
        auto_publish,
        created_at,
        updated_at,
        started_at,
        finished_at,
        error,
        manifest_path,
        source_job_id,
        user_id
      `,
        [
          nextState,
          error,
          manifestPath,
          htmlUrl,
          startedAt,
          finishedAt,
          id,
          expectedState,
          publication?.sequence ?? null,
          publishedContentHash,
          claiming ? randomUUID() : null,
          args.shareAttempt ?? null,
          cancelling,
          SHARE_REVIEW,
        ],
      );
      const published = result.rows[0];
      await finalizePublishedJobEffects(client, id, published, publication, args.homeworkDisplay);
      await client.query('COMMIT');
      return result.rows[0];
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  if (!row) {
    logger.warn('No job row updated (state race or missing)', { jobId: id });
    return null;
  }

  logger.info('Job state updated', { jobId: id, state: row.state });
  const job = mapRowToJob(row);
  return nextState === 'running' && row.share_attempt_id
    ? { ...job, shareAttempt: row.share_attempt_id }
    : job;
}

function jobStateCoordinationKey(jobId: string): string {
  return `job-state:${jobId}`;
}

async function reservePublishedJobSequence(
  client: PoolClient,
  jobId: string,
): Promise<{ rootId: string; sequence: string } | null> {
  const rootResult = await client.query<{ root_id: string; publish_target: string | null }>(
    `
    WITH RECURSIVE upstream AS (
      SELECT id, source_job_id
      FROM jobs
      WHERE id = $1

      UNION ALL

      SELECT parent.id, parent.source_job_id
      FROM jobs parent
      INNER JOIN upstream child ON parent.id = child.source_job_id
    )
    SELECT root.id AS root_id, target.publish_target
    FROM jobs target
    CROSS JOIN LATERAL (
      SELECT id
      FROM upstream
      WHERE source_job_id IS NULL
      LIMIT 1
    ) root
    WHERE target.id = $1
    `,
    [jobId],
  );
  const root = rootResult.rows[0];
  if (!root || root.publish_target !== 'html') {
    return null;
  }

  await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [root.root_id]);
  const sequenceResult = await client.query<{ next_sequence: string }>(
    `
    WITH RECURSIVE lineage AS (
      SELECT id, source_job_id, publication_sequence
      FROM jobs
      WHERE id = $1

      UNION ALL

      SELECT child.id, child.source_job_id, child.publication_sequence
      FROM jobs child
      INNER JOIN lineage parent ON child.source_job_id = parent.id
    )
    SELECT (COALESCE(MAX(publication_sequence), 0) + 1)::text AS next_sequence
    FROM lineage
    `,
    [root.root_id],
  );
  return { rootId: root.root_id, sequence: sequenceResult.rows[0]!.next_sequence };
}

function assignmentShareJobIntegritySql(jobAlias: string, sessionAlias: string): string {
  return `${jobAlias}.user_id = ${sessionAlias}.user_id
    AND ${jobAlias}.student_id = ${sessionAlias}.student_id
    AND to_jsonb(${jobAlias}.recording_id) = ${sessionAlias}.confirmed_snapshot #> '{source,recordingId}'
    AND to_jsonb(${jobAlias}.transcript_id) = ${sessionAlias}.confirmed_snapshot #> '{source,transcriptId}'
    AND to_jsonb(${jobAlias}.prompt_package_id) = ${sessionAlias}.confirmed_snapshot #> '{create,promptPackageId}'
    AND to_jsonb(${jobAlias}.draft_id) = ${sessionAlias}.confirmed_snapshot #> '{create,draftId}'
    AND COALESCE(to_jsonb(${jobAlias}.lesson_id), 'null'::jsonb) = ${sessionAlias}.confirmed_snapshot #> '{source,lessonId}'
    AND ((${jobAlias}.assignment_artifact IS NOT NULL AND ${jobAlias}.assignment_artifact = ${sessionAlias}.confirmed_snapshot #> '{create,artifact}') OR (${jobAlias}.assignment_artifact IS NULL AND NOT (${sessionAlias}.confirmed_snapshot #> '{create}') ? 'artifact' AND ${jobAlias}.md_storage_uri = ${sessionAlias}.confirmed_snapshot #>> '{create,draftStorageUri}'))
    AND ${jobAlias}.source_job_id IS NULL`;
}

export async function updateJobDraftLink(args: {
  id: string;
  expectedState: JobState;
  md?: string | null;
  mdStorageUri?: string | null;
  draftId: string;
}): Promise<JobRecord | null> {
  return updateJobDraftLinkGuarded(args, null);
}

export async function updateAssignmentShareJobDraftLink(args: {
  id: string;
  sessionId: string;
  userId: string;
  expectedState: 'awaiting_approval';
  md?: string | null;
  mdStorageUri: string;
  draftId: string;
}): Promise<JobRecord | null> {
  return updateJobDraftLinkGuarded(args, {
    sessionId: args.sessionId,
    userId: args.userId,
  });
}

async function updateJobDraftLinkGuarded(
  args: {
    id: string;
    expectedState: JobState;
    md?: string | null;
    mdStorageUri?: string | null;
    draftId: string;
  },
  assignmentShare: { sessionId: string; userId: string } | null,
): Promise<JobRecord | null> {
  const { id, expectedState, md = null, mdStorageUri = null, draftId } = args;
  const assignmentGuard = assignmentShare
    ? `AND EXISTS (
         SELECT 1 FROM assignment_sessions s
         WHERE s.id = $6 AND s.user_id = $7 AND s.share_job_id = jobs.id
           AND s.confirmed_step = 'create'
           AND s.confirmed_snapshot #>> '{create,draftId}' = $3::text
           AND (jobs.assignment_artifact IS NOT NULL OR s.confirmed_snapshot #>> '{create,draftStorageUri}' = $2)
           AND ${assignmentShareJobIntegritySql('jobs', 's')}
       )`
    : `AND NOT EXISTS (
         SELECT 1 FROM assignment_sessions s WHERE s.share_job_id = jobs.id
       )`;
  const values = assignmentShare
    ? [
        md,
        mdStorageUri,
        draftId,
        id,
        expectedState,
        assignmentShare.sessionId,
        assignmentShare.userId,
      ]
    : [md, mdStorageUri, draftId, id, expectedState];

  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      UPDATE jobs
      SET
        md = COALESCE($1, md),
        md_storage_uri = COALESCE($2, md_storage_uri),
        draft_id = $3::uuid,
        updated_at = now()
      WHERE id = $4
        AND state = $5
        ${assignmentGuard}
      RETURNING
        id,
        student_id,
        (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        html_url,
        auto_publish,
        created_at,
        updated_at,
        started_at,
        finished_at,
        error,
        manifest_path,
        source_job_id,
        user_id
      `,
      values,
    );
    return result.rows[0];
  });

  if (!row) {
    logger.warn('No job row updated (state race or missing)', { jobId: id });
    return null;
  }

  logger.info('Job draft link updated', { jobId: id, draftId });
  return mapRowToJob(row);
}

export async function updateJobMetadata(
  params: UpdateJobMetadataParams,
): Promise<JobRecord | null> {
  const values: (string | boolean | null)[] = [];
  const updates: string[] = [];

  if (params.preset !== undefined) {
    values.push(params.preset);
    updates.push(`preset = $${values.length}`);
  }

  if (params.learningPresetId !== undefined) {
    const provenance = buildLearningPresetProvenance(params.learningPresetId);

    values.push(provenance.learningPresetId);
    updates.push(`learning_preset_id = $${values.length}`, 'preset = NULL');

    values.push(provenance.learningPresetVersion);
    updates.push(`learning_preset_version = $${values.length}`);

    values.push(provenance.promptSnapshotVersion);
    updates.push(`prompt_snapshot_version = $${values.length}`);

    values.push(provenance.promptAlias);
    updates.push(`prompt_alias = $${values.length}`);
  }

  if (params.publishTarget !== undefined) {
    values.push(params.publishTarget);
    updates.push(`publish_target = $${values.length}`);
  }

  if (params.withTts !== undefined) {
    values.push(params.withTts);
    updates.push(`with_tts = $${values.length}`);
  }

  if (params.forceTts !== undefined) {
    values.push(params.forceTts);
    updates.push(`force_tts = $${values.length}`);
  }

  if (params.ttsStrategy !== undefined) {
    values.push(params.ttsStrategy);
    updates.push(`mode = $${values.length}`);
  }

  if (params.ttsProvider !== undefined) {
    values.push(params.ttsProvider);
    updates.push(`tts_provider = $${values.length}`);
  }

  if (params.ttsModel !== undefined) {
    values.push(params.ttsModel);
    updates.push(`tts_model = $${values.length}`);
  }

  if (params.upload !== undefined) {
    values.push(params.upload);
    updates.push(`upload = $${values.length}`);
  }

  if (params.voiceId !== undefined) {
    values.push(params.voiceId);
    updates.push(`voice_id = $${values.length}`);
  }

  if (params.voiceAccent !== undefined) {
    values.push(params.voiceAccent);
    updates.push(`voice_accent = $${values.length}`);
  }

  values.push(params.id);
  const idParam = values.length;
  let stateParam: number | null = null;
  if (params.expectedState) {
    values.push(params.expectedState);
    stateParam = values.length;
  }

  const setClause = updates.length > 0 ? `${updates.join(', ')}, ` : '';
  const whereClause = stateParam
    ? `WHERE id = $${idParam} AND state = $${stateParam}`
    : `WHERE id = $${idParam}`;

  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      UPDATE jobs
      SET
        ${setClause}
        updated_at = now()
      ${whereClause}
      RETURNING
        id,
        student_id,
        (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        html_url,
        auto_publish,
        created_at,
        updated_at,
        started_at,
        finished_at,
        error,
        manifest_path,
        source_job_id,
        user_id
      `,
      values,
    );
    return result.rows[0];
  });

  if (!row) {
    logger.warn('No job row updated (state race or missing)', { jobId: params.id });
    return null;
  }

  logger.info('Job metadata updated', {
    jobId: params.id,
    updatedFields: updates.map((field) => field.split('=')[0]?.trim()),
  });

  return mapRowToJob(row);
}

export async function approveJob(args: {
  id: string;
  expectedState: JobState;
  md?: string | null;
  mdStorageUri?: string | null;
}): Promise<JobRecord | null> {
  return approveJobGuarded(args, null);
}

export async function approveAssignmentShareJob(args: {
  id: string;
  sessionId: string;
  userId: string;
  expectedState: 'awaiting_approval';
  md?: string | null;
  mdStorageUri: string;
}): Promise<JobRecord | null> {
  return approveJobGuarded(args, { sessionId: args.sessionId, userId: args.userId });
}

async function approveJobGuarded(
  args: {
    id: string;
    expectedState: JobState;
    md?: string | null;
    mdStorageUri?: string | null;
  },
  assignmentShare: { sessionId: string; userId: string } | null,
): Promise<JobRecord | null> {
  const { id, expectedState, md = null, mdStorageUri = null } = args;

  assertTransition(expectedState, 'queued');
  const assignmentGuard = assignmentShare
    ? `AND EXISTS (
         SELECT 1 FROM assignment_sessions s
         WHERE s.id = $5 AND s.user_id = $6 AND s.share_job_id = jobs.id
           AND s.confirmed_step = 'create'
           AND (jobs.assignment_artifact IS NOT NULL OR s.confirmed_snapshot #>> '{create,draftStorageUri}' = $2)
           AND ${assignmentShareJobIntegritySql('jobs', 's')}
       )`
    : `AND NOT EXISTS (
         SELECT 1 FROM assignment_sessions s WHERE s.share_job_id = jobs.id
       )`;
  const values = assignmentShare
    ? [md, mdStorageUri, id, expectedState, assignmentShare.sessionId, assignmentShare.userId]
    : [md, mdStorageUri, id, expectedState];

  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      UPDATE jobs
      SET
        state = 'queued',
        md = COALESCE($1, md),
        md_storage_uri = COALESCE($2, md_storage_uri),
        error = NULL,
        started_at = NULL,
        finished_at = NULL,
        manifest_path = NULL,
        html_url = NULL,
        updated_at = now()
      WHERE id = $3
        AND state = $4
        AND (COALESCE($1, md) IS NOT NULL OR COALESCE($2, md_storage_uri) IS NOT NULL)
        ${assignmentGuard}
      RETURNING
        id,
        student_id,
        (SELECT s.student FROM students s WHERE s.id = jobs.student_id) AS student_name,
        state,
        md,
        md_storage_uri,
        assignment_artifact,
        assignment_renderer_version,
        recording_id,
        transcript_id,
        prompt_package_id,
        draft_id,
        lesson_id,
        preset,
        learning_preset_id,
        learning_preset_version,
        prompt_snapshot_version,
        prompt_alias,
        with_tts,
        upload,
        voice_id,
        voice_accent,
        force_tts,
        publish_target,
        mode,
        tts_provider,
        tts_model,
        html_url,
        auto_publish,
        created_at,
        updated_at,
        started_at,
        finished_at,
        error,
        manifest_path,
        source_job_id,
        user_id
      `,
      values,
    );
    return result.rows[0];
  });

  if (!row) {
    logger.warn('No job row updated (state race or missing)', { jobId: id });
    return null;
  }

  logger.info('Job approved and re-queued', { jobId: id, state: row.state });
  return mapRowToJob(row);
}

export async function getStudentJobSummaries(
  studentIds: string[],
): Promise<StudentJobSummaryRow[]> {
  if (!studentIds || studentIds.length === 0) return [];

  const rows = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        j.student_id,
        MAX(COALESCE(j.finished_at, j.updated_at, j.created_at)) AS last_lesson_at,
        COUNT(*) FILTER (WHERE j.state = 'awaiting_approval')::int AS pending_drafts
      FROM jobs j
      WHERE j.student_id = ANY($1::uuid[])
      GROUP BY j.student_id
      `,
      [studentIds],
    );
    return result.rows;
  });

  return rows.map((row) => ({
    studentId: row.student_id,
    lastLessonAt: row.last_lesson_at ?? null,
    pendingDrafts: row.pending_drafts ?? 0,
  }));
}

function mapRowToJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    assignmentSessionId: row.assignment_session_id ?? null,
    studentId: row.student_id ?? null,
    studentName: row.student_name ?? null,
    state: row.state as JobState,
    md: row.md,
    mdStorageUri: row.md_storage_uri ?? null,
    assignmentArtifact: row.assignment_artifact
      ? AssignmentArtifactReferenceSchema.parse(row.assignment_artifact)
      : null,
    assignmentRendererVersion: row.assignment_renderer_version ?? null,
    recordingId: row.recording_id ?? null,
    transcriptId: row.transcript_id ?? null,
    promptPackageId: row.prompt_package_id ?? null,
    draftId: row.draft_id ?? null,
    lessonId: row.lesson_id ?? null,
    preset: row.preset ?? null,
    learningPresetId: row.learning_preset_id ?? null,
    learningPresetVersion: row.learning_preset_version ?? null,
    promptSnapshotVersion: row.prompt_snapshot_version ?? null,
    promptAlias: row.prompt_alias ?? null,
    withTts: row.with_tts ?? null,
    upload: normalizeUploadOption(row.upload),
    voiceId: row.voice_id ?? null,
    voiceAccent: row.voice_accent ?? null,
    forceTts: row.force_tts ?? null,
    publishTarget: normalizePublishTarget(row.publish_target),
    ttsStrategy: normalizeTtsStrategy(row.mode, { jobId: row.id }),
    ttsProvider: normalizeTtsProvider(row.tts_provider, { jobId: row.id }),
    ttsModel: normalizeTtsModel(row.tts_model, { jobId: row.id }),
    htmlUrl: row.html_url ?? null,
    autoPublish: row.auto_publish ?? false,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.error,
    manifestPath: row.manifest_path,
    userId: row.user_id,
    sourceJobId: row.source_job_id ?? null,
  };
}

function buildJobFilterClauses(
  filters: JobListFilters,
  values: (string | string[] | number | Date)[],
): string[] {
  const clauses: string[] = [];

  if (filters.userId) {
    values.push(filters.userId);
    clauses.push(`j.user_id = $${values.length}`);
  }

  if (filters.states && filters.states.length > 0) {
    values.push(filters.states);
    clauses.push(`j.state = ANY($${values.length}::text[])`);
  }

  if (filters.from) {
    values.push(filters.from);
    clauses.push(`j.created_at >= $${values.length}`);
  }

  if (filters.to) {
    values.push(filters.to);
    clauses.push(`j.created_at <= $${values.length}`);
  }

  if (filters.studentId) {
    values.push(filters.studentId);
    clauses.push(`j.student_id = $${values.length}`);
  }

  return clauses;
}

function normalizePublishTarget(value: string | null | undefined): PublishTarget | null {
  if (value === 'html') {
    return value;
  }
  return null;
}

function normalizeTtsStrategy(value: unknown, ctx: { jobId: string }): TtsStrategy | null {
  if (value == null) return null;
  if (value === 'auto' || value === 'dialogue' || value === 'tts') return value;
  if (typeof value === 'string') {
    throw new TypeError(
      `Unsupported jobs.mode value "${value}" for job ${ctx.jobId}; migrate legacy rows before running this version`,
    );
  }
  throw new Error(
    `Unsupported jobs.mode value type "${typeof value}" for job ${ctx.jobId}; expected null or a TtsStrategy string`,
  );
}

function normalizeTtsProvider(value: unknown, ctx: { jobId: string }): TtsProviderId | null {
  if (value == null) return null;
  if (value === 'elevenlabs' || value === 'google' || value === 'inworld' || value === 'gemini')
    return value;
  if (typeof value === 'string') {
    throw new TypeError(
      `Unsupported jobs.tts_provider value "${value}" for job ${ctx.jobId}; migrate legacy rows before running this version`,
    );
  }
  throw new Error(
    `Unsupported jobs.tts_provider value type "${typeof value}" for job ${ctx.jobId}; expected null or a TtsProviderId string`,
  );
}

function normalizeTtsModel(value: unknown, ctx: { jobId: string }): TtsModelId | null {
  if (value == null) return null;
  if (typeof value === 'string') {
    const parsed = parseTtsModelId(value);
    if (parsed) return parsed;
    throw new TypeError(
      `Unsupported jobs.tts_model value "${value}" for job ${ctx.jobId}; migrate legacy rows before running this version`,
    );
  }
  throw new Error(
    `Unsupported jobs.tts_model value type "${typeof value}" for job ${ctx.jobId}; expected null or a TtsModelId string`,
  );
}

const JOB_UPLOAD_OPTIONS: ReadonlySet<JobUploadOption> = new Set(['auto', 's3', 'none']);

function normalizeUploadOption(value: unknown): JobUploadOption | null {
  if (typeof value !== 'string') return null;
  return JOB_UPLOAD_OPTIONS.has(value as JobUploadOption) ? (value as JobUploadOption) : null;
}
