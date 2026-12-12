import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import { withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import {
  type HomeworkMemoryEntryStatus,
  HomeworkMemoryEntryStatusSchema,
  type HomeworkMemoryGenerationNotes,
  type HomeworkMemoryInputType,
  HomeworkMemoryInputTypeSchema,
  type HomeworkMemoryLabeledNote,
  type HomeworkMemoryNamedTarget,
  type HomeworkMemoryPronunciationFocusEntry,
  type HomeworkMemoryPublishTarget,
  type HomeworkMemoryRecord,
  HomeworkMemorySourceKindSchema,
  type HomeworkMemoryStudyTextType,
  HomeworkMemoryStudyTextTypeSchema,
  type HomeworkMemoryTaskEntry,
  type HomeworkMemoryTeacherFollowUpCue,
  type HomeworkMemoryVocabularyTarget,
} from './homework-memory-model.js';
import { CORRECTION_RESERVATION_MESSAGE } from './job-action-history-model.js';
import { supersedeStudentMemoryOpenAiBatchClaimsForOnlineWork } from './student-memory-openai-batch-repository.js';

interface HomeworkMemoryRow {
  id: string;
  student_id: string;
  job_id: string;
  assignment_lineage_key: string;
  prompt_package_id: string | null;
  draft_id: string | null;
  lesson_id: string | null;
  recording_id: string | null;
  transcript_id: string | null;
  schema_version: string;
  generated_at: Date;
  provider: string;
  model: string;
  status: string;
  source_kind: string;
  content_hash: string | null;
  generation_notes: HomeworkMemoryGenerationNotes | null;
  homework_summary: string | null;
  topic: string | null;
  grammar_targets: HomeworkMemoryNamedTarget[] | null;
  vocabulary_targets: HomeworkMemoryVocabularyTarget[] | null;
  review_targets: HomeworkMemoryLabeledNote[] | null;
  task_list: HomeworkMemoryTaskEntry[] | null;
  pronunciation_focus: HomeworkMemoryPronunciationFocusEntry[] | null;
  study_text_type: string | null;
  input_type: string | null;
  communicative_outcome: string | null;
  teacher_follow_up_cues: HomeworkMemoryTeacherFollowUpCue[] | null;
  published_at: Date;
  publish_targets: HomeworkMemoryPublishTarget[] | null;
  superseded_by_id: string | null;
  superseded_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface InsertHomeworkMemoryParams {
  id?: string;
  studentId: string;
  jobId: string;
  assignmentLineageKey: string;
  promptPackageId?: string | null;
  draftId?: string | null;
  lessonId?: string | null;
  recordingId?: string | null;
  transcriptId?: string | null;
  schemaVersion: string;
  generatedAt?: Date;
  provider: string;
  model: string;
  status: HomeworkMemoryEntryStatus;
  contentHash?: string | null;
  generationNotes?: HomeworkMemoryGenerationNotes | null;
  homeworkSummary?: string | null;
  topic?: string | null;
  grammarTargets?: HomeworkMemoryNamedTarget[];
  vocabularyTargets?: HomeworkMemoryVocabularyTarget[];
  reviewTargets?: HomeworkMemoryLabeledNote[];
  taskList?: HomeworkMemoryTaskEntry[];
  pronunciationFocus?: HomeworkMemoryPronunciationFocusEntry[];
  studyTextType?: HomeworkMemoryStudyTextType | null;
  inputType?: HomeworkMemoryInputType | null;
  communicativeOutcome?: string | null;
  teacherFollowUpCues?: HomeworkMemoryTeacherFollowUpCue[];
  publishedAt: Date;
  publishTargets?: HomeworkMemoryPublishTarget[];
}

export type InsertCanonicalReadyHomeworkMemoryParams = Omit<InsertHomeworkMemoryParams, 'status'>;
export interface CommitCanonicalReadyHomeworkMemoryParams
  extends InsertCanonicalReadyHomeworkMemoryParams {
  pendingEntryId?: string | null;
}

export interface CommitCanonicalReadyHomeworkMemoryResult {
  outcome: 'canonical_committed' | 'stale_discarded';
  entry: HomeworkMemoryRecord | null;
}
export interface EnsurePendingHomeworkMemoryEntryParams
  extends Omit<InsertHomeworkMemoryParams, 'status'> {
  automaticPublication?: boolean;
  requirePublicationHandoff?: boolean;
  bypassReadyReuse?: boolean;
  replayKey?: string;
}

export interface EnsurePendingHomeworkMemoryEntryResult {
  outcome: 'created' | 'pending_exists' | 'ready_exists' | 'stale_discarded';
  entry: HomeworkMemoryRecord;
}

interface HomeworkMemoryPublicationProvenance {
  jobId: string;
  studentId: string;
  assignmentLineageKey: string;
  publicationSequence: string;
}

export interface ListHomeworkMemoryEntriesOptions {
  studentId?: string | null;
  jobId?: string | null;
  assignmentLineageKey?: string | null;
  statuses?: HomeworkMemoryEntryStatus[];
  limit: number;
  offset: number;
  order?: 'asc' | 'desc';
  canonicalOnly?: boolean;
}

/** Retained publication proof, independent of permission to execute historical jobs. */
export function buildVerifiedHomeworkMemoryEvidenceSqlPredicate(entryAlias: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(entryAlias)) {
    throw new Error('Invalid homework-memory SQL alias');
  }
  return `EXISTS (
    WITH RECURSIVE upstream AS (
      SELECT id, source_job_id, student_id, state FROM jobs WHERE id = ${entryAlias}.job_id
      UNION
      SELECT parent.id, parent.source_job_id, parent.student_id, parent.state
      FROM jobs parent JOIN upstream child ON parent.id = child.source_job_id
    )
    SELECT 1 FROM upstream source
    WHERE source.id = ${entryAlias}.job_id AND source.state = 'succeeded'
      AND source.student_id = ${entryAlias}.student_id
      AND EXISTS (SELECT 1 FROM upstream root
        WHERE root.source_job_id IS NULL AND root.id = ${entryAlias}.assignment_lineage_key)
      AND NOT EXISTS (SELECT 1 FROM upstream
        WHERE student_id IS DISTINCT FROM ${entryAlias}.student_id)
  )`;
}

export interface ListRecentReadyHomeworkMemoryOptions {
  limit: number;
  excludeAssignmentLineageKey?: string | null;
}

const HOMEWORK_MEMORY_COLUMNS = `
  id,
  student_id,
  job_id,
  assignment_lineage_key,
  prompt_package_id,
  draft_id,
  lesson_id,
  recording_id,
  transcript_id,
  schema_version,
  generated_at,
  provider,
  model,
  status,
  source_kind,
  content_hash,
  generation_notes,
  homework_summary,
  topic,
  grammar_targets,
  vocabulary_targets,
  review_targets,
  task_list,
  pronunciation_focus,
  study_text_type,
  input_type,
  communicative_outcome,
  teacher_follow_up_cues,
  published_at,
  publish_targets,
  superseded_by_id,
  superseded_at,
  created_at,
  updated_at
`;

export async function insertHomeworkMemoryEntry(
  params: InsertHomeworkMemoryParams,
): Promise<HomeworkMemoryRecord> {
  const id = params.id ?? randomUUID();
  const generatedAt = params.generatedAt ?? new Date();

  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      INSERT INTO homework_memory_entries (
        id,
        student_id,
        job_id,
        assignment_lineage_key,
        prompt_package_id,
        draft_id,
        lesson_id,
        recording_id,
        transcript_id,
        schema_version,
        generated_at,
        provider,
        model,
        status,
        source_kind,
        content_hash,
        generation_notes,
        homework_summary,
        topic,
        grammar_targets,
        vocabulary_targets,
        review_targets,
        task_list,
        pronunciation_focus,
        study_text_type,
        input_type,
        communicative_outcome,
        teacher_follow_up_cues,
        published_at,
        publish_targets
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'published_assignment',
        $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29
      )
      RETURNING
        ${HOMEWORK_MEMORY_COLUMNS}
      `,
      [
        id,
        params.studentId,
        params.jobId,
        params.assignmentLineageKey,
        params.promptPackageId ?? null,
        params.draftId ?? null,
        params.lessonId ?? null,
        params.recordingId ?? null,
        params.transcriptId ?? null,
        params.schemaVersion,
        generatedAt,
        params.provider,
        params.model,
        params.status,
        params.contentHash ?? null,
        params.generationNotes ?? null,
        params.homeworkSummary ?? null,
        params.topic ?? null,
        JSON.stringify(params.grammarTargets ?? []),
        JSON.stringify(params.vocabularyTargets ?? []),
        JSON.stringify(params.reviewTargets ?? []),
        JSON.stringify(params.taskList ?? []),
        JSON.stringify(params.pronunciationFocus ?? []),
        params.studyTextType ?? null,
        params.inputType ?? null,
        params.communicativeOutcome ?? null,
        JSON.stringify(params.teacherFollowUpCues ?? []),
        params.publishedAt,
        JSON.stringify(params.publishTargets ?? []),
      ],
    );
    return result.rows[0];
  });

  logger.info('Homework memory entry inserted', {
    homeworkMemoryEntryId: id,
    jobId: params.jobId,
    status: params.status,
  });

  return mapRowToHomeworkMemory(row);
}

export async function insertCanonicalReadyHomeworkMemoryEntry(
  params: InsertCanonicalReadyHomeworkMemoryParams,
  options?: { client?: PoolClient },
): Promise<HomeworkMemoryRecord> {
  const result = await commitCanonicalReadyHomeworkMemoryEntry(params, options);
  if (!result.entry) {
    throw new Error('Canonical homework-memory insertion was discarded without a ready entry');
  }
  return result.entry;
}

export async function commitCanonicalReadyHomeworkMemoryEntry(
  params: CommitCanonicalReadyHomeworkMemoryParams,
  options?: { client?: PoolClient },
): Promise<CommitCanonicalReadyHomeworkMemoryResult> {
  const id = params.id ?? randomUUID();
  const generatedAt = params.generatedAt ?? new Date();

  const write = async (client: PoolClient) => {
    if (!options?.client) await client.query('BEGIN');
    try {
      await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [
        params.assignmentLineageKey,
      ]);
      await client.query('SELECT id FROM students WHERE id = $1 FOR UPDATE', [params.studentId]);

      const source = await loadHomeworkMemoryPublicationProvenance(client, params.jobId);
      if (
        !source ||
        source.studentId !== params.studentId ||
        source.assignmentLineageKey !== params.assignmentLineageKey
      ) {
        throw new Error('Homework-memory canonical commit source provenance no longer matches');
      }

      if (params.pendingEntryId) {
        const pendingResult = await client.query<HomeworkMemoryRow>(
          `SELECT ${HOMEWORK_MEMORY_COLUMNS} FROM homework_memory_entries WHERE id = $1 FOR UPDATE`,
          [params.pendingEntryId],
        );
        const pending = pendingResult.rows[0];
        if (
          pending?.status === 'superseded' &&
          pending.job_id === params.jobId &&
          pending.student_id === params.studentId &&
          pending.assignment_lineage_key === params.assignmentLineageKey &&
          pending.superseded_by_id
        ) {
          const completed = (
            await client.query<HomeworkMemoryRow>(
              `SELECT * FROM homework_memory_entries WHERE id = $1 AND student_id = $2
             AND status = 'ready' AND generation_notes ->> 'pendingEntryId' = $3`,
              [pending.superseded_by_id, params.studentId, pending.id],
            )
          ).rows[0];
          if (completed) {
            if (!options?.client) await client.query('COMMIT');
            return {
              outcome: 'canonical_committed' as const,
              entry: mapRowToHomeworkMemory(completed),
            };
          }
        }
        if (
          pending?.status !== 'pending' ||
          pending.job_id !== params.jobId ||
          pending.student_id !== params.studentId ||
          pending.assignment_lineage_key !== params.assignmentLineageKey ||
          (pending.content_hash ?? null) !== (params.contentHash ?? null) ||
          pending.published_at.getTime() !== params.publishedAt.getTime() ||
          pending.provider !== params.provider ||
          pending.model !== params.model
        ) {
          if (!options?.client) await client.query('COMMIT');
          return { outcome: 'stale_discarded' as const, entry: null };
        }
        if (
          isAutomaticPublication(pending.generation_notes) &&
          !(await isCurrentHomeworkPublication(client, params))
        ) {
          await client.query(
            `UPDATE homework_memory_entries SET status = 'superseded', superseded_at = NOW()
             WHERE id = $1 AND status = 'pending'`,
            [pending.id],
          );
          if (!options?.client) await client.query('COMMIT');
          return { outcome: 'stale_discarded' as const, entry: null };
        }
      }

      const newerReadyResult = await client.query<HomeworkMemoryRow>(
        `
        SELECT homework_memory_entries.*
        FROM homework_memory_entries
        INNER JOIN jobs source_job ON source_job.id = homework_memory_entries.job_id
        WHERE homework_memory_entries.assignment_lineage_key = $1
          AND homework_memory_entries.status = 'ready'
          AND (
            source_job.publication_sequence > $2::bigint
            OR (
              source_job.publication_sequence = 0
              AND $2::bigint = 0
              AND homework_memory_entries.published_at > $3
            )
          )
        ORDER BY source_job.publication_sequence DESC, homework_memory_entries.created_at DESC, homework_memory_entries.id DESC
        LIMIT 1
        `,
        [params.assignmentLineageKey, source.publicationSequence, params.publishedAt],
      );
      const newerReady = newerReadyResult.rows[0];
      if (newerReady) {
        if (params.pendingEntryId) {
          await client.query(
            `
            UPDATE homework_memory_entries
            SET status = 'superseded', superseded_by_id = $1, superseded_at = $2, updated_at = NOW()
            WHERE id = $3 AND status = 'pending'
            `,
            [newerReady.id, generatedAt, params.pendingEntryId],
          );
        }
        if (!options?.client) await client.query('COMMIT');
        return {
          outcome: 'stale_discarded' as const,
          entry: mapRowToHomeworkMemory(newerReady),
        };
      }

      const insertResult = await client.query(
        `
        INSERT INTO homework_memory_entries (
          id,
          student_id,
          job_id,
          assignment_lineage_key,
          prompt_package_id,
          draft_id,
          lesson_id,
          recording_id,
          transcript_id,
          schema_version,
          generated_at,
          provider,
          model,
          status,
          source_kind,
          content_hash,
          generation_notes,
          homework_summary,
          topic,
          grammar_targets,
          vocabulary_targets,
          review_targets,
          task_list,
          pronunciation_focus,
          study_text_type,
          input_type,
          communicative_outcome,
          teacher_follow_up_cues,
          published_at,
          publish_targets
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'ready',
          'published_assignment', $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
          $26, $27, $28
        )
        RETURNING
          ${HOMEWORK_MEMORY_COLUMNS}
        `,
        [
          id,
          params.studentId,
          params.jobId,
          params.assignmentLineageKey,
          params.promptPackageId ?? null,
          params.draftId ?? null,
          params.lessonId ?? null,
          params.recordingId ?? null,
          params.transcriptId ?? null,
          params.schemaVersion,
          generatedAt,
          params.provider,
          params.model,
          params.contentHash ?? null,
          params.generationNotes ?? null,
          params.homeworkSummary ?? null,
          params.topic ?? null,
          JSON.stringify(params.grammarTargets ?? []),
          JSON.stringify(params.vocabularyTargets ?? []),
          JSON.stringify(params.reviewTargets ?? []),
          JSON.stringify(params.taskList ?? []),
          JSON.stringify(params.pronunciationFocus ?? []),
          params.studyTextType ?? null,
          params.inputType ?? null,
          params.communicativeOutcome ?? null,
          JSON.stringify(params.teacherFollowUpCues ?? []),
          params.publishedAt,
          JSON.stringify(params.publishTargets ?? []),
        ],
      );

      await client.query(
        `
        UPDATE homework_memory_entries
        SET
          status = 'superseded',
          superseded_by_id = $1,
          superseded_at = $2,
          updated_at = NOW()
        FROM jobs source_job
        WHERE homework_memory_entries.job_id = source_job.id
          AND homework_memory_entries.assignment_lineage_key = $3
          AND homework_memory_entries.status = 'ready'
          AND homework_memory_entries.id <> $1
          AND (
            source_job.publication_sequence < $4::bigint
            OR homework_memory_entries.job_id = $5
            OR (
              source_job.publication_sequence = 0
              AND $4::bigint = 0
              AND homework_memory_entries.published_at < $6
            )
          )
        `,
        [
          id,
          generatedAt,
          params.assignmentLineageKey,
          source.publicationSequence,
          params.jobId,
          params.publishedAt,
        ],
      );

      if (params.pendingEntryId) {
        await client.query(
          `
          UPDATE homework_memory_entries
          SET status = 'superseded', superseded_by_id = $1, superseded_at = $2, updated_at = NOW()
          WHERE id = $3 AND status = 'pending'
          `,
          [id, generatedAt, params.pendingEntryId],
        );
      }

      if (!options?.client) await client.query('COMMIT');
      return {
        outcome: 'canonical_committed' as const,
        entry: mapRowToHomeworkMemory(insertResult.rows[0]),
      };
    } catch (error) {
      if (!options?.client) await client.query('ROLLBACK');
      throw error;
    }
  };
  const result = options?.client ? await write(options.client) : await withPgClient(write);

  logger.info('Canonical homework-memory ready commit resolved', {
    event:
      result.outcome === 'canonical_committed'
        ? 'homework_memory_canonical_ready_committed'
        : 'homework_memory_canonical_result_discarded_stale',
    homeworkMemoryEntryId: result.entry?.id ?? null,
    jobId: params.jobId,
    assignmentLineageKey: params.assignmentLineageKey,
  });

  return result;
}

export async function insertCanonicalReadyHomeworkMemoryEntryWithinTransaction(
  client: PoolClient,
  params: InsertCanonicalReadyHomeworkMemoryParams,
): Promise<HomeworkMemoryRecord> {
  return insertCanonicalReadyHomeworkMemoryEntry(params, { client });
}

export function ensurePendingHomeworkMemoryEntry(
  params: EnsurePendingHomeworkMemoryEntryParams & { automaticPublication?: false },
): Promise<EnsurePendingHomeworkMemoryEntryResult>;
export function ensurePendingHomeworkMemoryEntry(
  params: EnsurePendingHomeworkMemoryEntryParams,
): Promise<EnsurePendingHomeworkMemoryEntryResult | null>;
export async function ensurePendingHomeworkMemoryEntry(
  params: EnsurePendingHomeworkMemoryEntryParams,
): Promise<EnsurePendingHomeworkMemoryEntryResult | null> {
  const id = params.id ?? randomUUID();
  const generatedAt = params.generatedAt ?? new Date();

  return withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      // Match Batch import's item/claim -> lineage lock order. Recovery can only see
      // committed intents, so even a lost enqueue leaves no active predecessor claim.
      await supersedeStudentMemoryOpenAiBatchClaimsForOnlineWork(
        { workload: 'homework_memory', canonicalScopeKey: params.assignmentLineageKey },
        { client },
      );
      await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [
        params.assignmentLineageKey,
      ]);

      if (params.automaticPublication && !(await isCurrentHomeworkPublication(client, params))) {
        await client.query('ROLLBACK');
        return null;
      }

      if (params.replayKey) {
        const existing = (
          await client.query<HomeworkMemoryRow>(
            `SELECT * FROM homework_memory_entries WHERE assignment_lineage_key = $1
           AND generation_notes ->> 'replayKey' = $2
           AND generation_notes ->> 'pendingEntryId' IS NULL FOR UPDATE`,
            [params.assignmentLineageKey, params.replayKey],
          )
        ).rows[0];
        if (existing) {
          if (existing.status === 'failed') {
            await client.query(
              `UPDATE homework_memory_entries SET status = 'pending', updated_at = NOW() WHERE id = $1`,
              [existing.id],
            );
            existing.status = 'pending';
          }
          await client.query(existing.status === 'pending' ? 'COMMIT' : 'ROLLBACK');
          return {
            outcome: existing.status === 'pending' ? 'pending_exists' : 'ready_exists',
            entry: mapRowToHomeworkMemory(existing),
          };
        }
        params = {
          ...params,
          generationNotes: { ...params.generationNotes, replayKey: params.replayKey },
        };
        if (params.bypassReadyReuse) {
          await client.query(
            `UPDATE homework_memory_entries SET status = 'superseded',
            generation_notes = COALESCE(generation_notes, '{}'::jsonb) || jsonb_build_object('obsoleteReason', 'new_manual_replay'),
            updated_at = NOW() WHERE assignment_lineage_key = $1 AND status IN ('pending', 'failed')
            AND job_id = $2`,
            [params.assignmentLineageKey, params.jobId],
          );
        }
      }

      const source = await loadHomeworkMemoryPublicationProvenance(client, params.jobId);
      if (
        !source ||
        source.studentId !== params.studentId ||
        source.assignmentLineageKey !== params.assignmentLineageKey
      ) {
        throw new Error('Homework-memory pending source provenance no longer matches');
      }

      // A concurrent recovery or the publisher may already have resolved this exact
      // publication (including ready reuse). Roll back the tentative Batch fence too.
      const handoff = await client.query(
        'DELETE FROM homework_memory_handoffs WHERE assignment_lineage_key = $1 AND job_id = $2 AND student_id = $3',
        [params.assignmentLineageKey, params.jobId, params.studentId],
      );
      if (params.requirePublicationHandoff && !handoff.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }

      if (!params.bypassReadyReuse) {
        const readyResult = await client.query<HomeworkMemoryRow>(
          `
          SELECT
            ${HOMEWORK_MEMORY_COLUMNS}
          FROM homework_memory_entries
          WHERE assignment_lineage_key = $1
            AND status = 'ready'
            AND content_hash IS NOT DISTINCT FROM $2
            AND student_id = $3
            AND ${buildVerifiedHomeworkMemoryEvidenceSqlPredicate('homework_memory_entries')}
          ORDER BY generated_at DESC, created_at DESC, id DESC
          LIMIT 1
          `,
          [params.assignmentLineageKey, params.contentHash ?? null, params.studentId],
        );

        const latestReady = readyResult.rows[0];
        if (latestReady) {
          if (params.automaticPublication) {
            await supersedeOlderPending(
              client,
              params,
              source.publicationSequence,
              latestReady.id,
              generatedAt,
            );
          }
          await client.query('COMMIT');
          return {
            outcome: 'ready_exists',
            entry: mapRowToHomeworkMemory(latestReady),
          };
        }
      }

      const newerReadyResult = await client.query<HomeworkMemoryRow>(
        `
        SELECT homework_memory_entries.*
        FROM homework_memory_entries
        INNER JOIN jobs source_job ON source_job.id = homework_memory_entries.job_id
        WHERE homework_memory_entries.assignment_lineage_key = $1
          AND homework_memory_entries.status = 'ready'
          AND (
            source_job.publication_sequence > $2::bigint
            OR (
              source_job.publication_sequence = 0
              AND $2::bigint = 0
              AND homework_memory_entries.published_at > $3
            )
          )
        ORDER BY source_job.publication_sequence DESC, homework_memory_entries.created_at DESC, homework_memory_entries.id DESC
        LIMIT 1
        `,
        [params.assignmentLineageKey, source.publicationSequence, params.publishedAt],
      );
      const newerReady = newerReadyResult.rows[0];
      if (newerReady) {
        await client.query('ROLLBACK');
        return {
          outcome: 'stale_discarded',
          entry: mapRowToHomeworkMemory(newerReady),
        };
      }

      const newerPendingResult = await client.query<HomeworkMemoryRow>(
        `
        SELECT homework_memory_entries.*
        FROM homework_memory_entries
        INNER JOIN jobs source_job ON source_job.id = homework_memory_entries.job_id
        WHERE homework_memory_entries.assignment_lineage_key = $1
          AND homework_memory_entries.status = 'pending'
          AND (
            source_job.publication_sequence > $2::bigint
            OR (
              source_job.publication_sequence = 0
              AND $2::bigint = 0
              AND homework_memory_entries.published_at > $3
            )
          )
        ORDER BY source_job.publication_sequence DESC, homework_memory_entries.created_at DESC, homework_memory_entries.id DESC
        LIMIT 1
        `,
        [params.assignmentLineageKey, source.publicationSequence, params.publishedAt],
      );
      const newerPending = newerPendingResult.rows[0];
      if (newerPending) {
        await client.query('ROLLBACK');
        return {
          outcome: 'stale_discarded',
          entry: mapRowToHomeworkMemory(newerPending),
        };
      }

      const pendingResult = await client.query<HomeworkMemoryRow>(
        `
        SELECT
          ${HOMEWORK_MEMORY_COLUMNS}
        FROM homework_memory_entries
        WHERE assignment_lineage_key = $1
          AND student_id = $4
          AND (status = 'pending' OR ($3::uuid IS NOT NULL AND status IN ('failed', 'superseded')))
          AND content_hash IS NOT DISTINCT FROM $2
          AND ($3::uuid IS NULL OR job_id = $3)
        ORDER BY (status = 'pending') DESC, generated_at DESC, created_at DESC, id DESC
        LIMIT 1
        FOR UPDATE
        `,
        [
          params.assignmentLineageKey,
          params.contentHash ?? null,
          params.automaticPublication ? params.jobId : null,
          params.studentId,
        ],
      );

      const latestPending = pendingResult.rows[0];
      if (latestPending) {
        if (latestPending.status !== 'pending') {
          await client.query('ROLLBACK');
          return null;
        }
        // An operator can resume already-durable online work without changing its target.
        if (params.replayKey && !latestPending.generation_notes?.replayKey) {
          const adopted = await client.query<HomeworkMemoryRow>(
            `UPDATE homework_memory_entries
             SET generation_notes = COALESCE(generation_notes, '{}'::jsonb) || jsonb_build_object('replayKey', $2::text)
             WHERE id = $1 RETURNING *`,
            [latestPending.id, params.replayKey],
          );
          Object.assign(latestPending, adopted.rows[0]);
        }
        await client.query('COMMIT');
        return {
          outcome: 'pending_exists',
          entry: mapRowToHomeworkMemory(latestPending),
        };
      }

      const insertResult = await client.query<HomeworkMemoryRow>(
        `
        INSERT INTO homework_memory_entries (
          id,
          student_id,
          job_id,
          assignment_lineage_key,
          prompt_package_id,
          draft_id,
          lesson_id,
          recording_id,
          transcript_id,
          schema_version,
          generated_at,
          provider,
          model,
          status,
          source_kind,
          content_hash,
          generation_notes,
          homework_summary,
          topic,
          grammar_targets,
          vocabulary_targets,
          review_targets,
          task_list,
          pronunciation_focus,
          study_text_type,
          input_type,
          communicative_outcome,
          teacher_follow_up_cues,
          published_at,
          publish_targets
        )
        VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending',
          'published_assignment', $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25,
          $26, $27, $28
        )
        RETURNING
          ${HOMEWORK_MEMORY_COLUMNS}
        `,
        [
          id,
          params.studentId,
          params.jobId,
          params.assignmentLineageKey,
          params.promptPackageId ?? null,
          params.draftId ?? null,
          params.lessonId ?? null,
          params.recordingId ?? null,
          params.transcriptId ?? null,
          params.schemaVersion,
          generatedAt,
          params.provider,
          params.model,
          params.contentHash ?? null,
          params.generationNotes ?? null,
          params.homeworkSummary ?? null,
          params.topic ?? null,
          JSON.stringify(params.grammarTargets ?? []),
          JSON.stringify(params.vocabularyTargets ?? []),
          JSON.stringify(params.reviewTargets ?? []),
          JSON.stringify(params.taskList ?? []),
          JSON.stringify(params.pronunciationFocus ?? []),
          params.studyTextType ?? null,
          params.inputType ?? null,
          params.communicativeOutcome ?? null,
          JSON.stringify(params.teacherFollowUpCues ?? []),
          params.publishedAt,
          JSON.stringify(params.publishTargets ?? []),
        ],
      );

      const insertedRow = insertResult.rows[0];
      if (!insertedRow) {
        throw new Error('Failed to insert pending homework memory entry');
      }

      await supersedeOlderPending(client, params, source.publicationSequence, id, generatedAt);

      await client.query('COMMIT');
      const inserted = mapRowToHomeworkMemory(insertedRow);
      logger.info('Pending homework memory entry inserted', {
        homeworkMemoryEntryId: inserted.id,
        jobId: params.jobId,
        assignmentLineageKey: params.assignmentLineageKey,
      });
      return {
        outcome: 'created',
        entry: inserted,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

export async function getHomeworkMemoryEntryById(id: string): Promise<HomeworkMemoryRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        ${HOMEWORK_MEMORY_COLUMNS}
      FROM homework_memory_entries
      WHERE id = $1
      `,
      [id],
    );
    return result.rows[0];
  });

  return row ? mapRowToHomeworkMemory(row) : null;
}

export async function getVerifiedReadyHomeworkMemoryEntryById(
  id: string,
): Promise<HomeworkMemoryRecord | null> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `SELECT * FROM homework_memory_entries homework
      WHERE homework.id = $1 AND homework.status = 'ready'
        AND ${buildVerifiedHomeworkMemoryEvidenceSqlPredicate('homework')}`,
      [id],
    );
    return result.rows[0] ? mapRowToHomeworkMemory(result.rows[0]) : null;
  });
}

export async function getLatestReadyHomeworkMemoryByAssignmentLineageKey(
  assignmentLineageKey: string,
): Promise<HomeworkMemoryRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        ${HOMEWORK_MEMORY_COLUMNS}
      FROM homework_memory_entries
      WHERE assignment_lineage_key = $1
        AND status = 'ready'
      ORDER BY generated_at DESC, created_at DESC, id DESC
      LIMIT 1
      `,
      [assignmentLineageKey],
    );
    return result.rows[0];
  });

  return row ? mapRowToHomeworkMemory(row) : null;
}

export async function getLatestPendingHomeworkMemoryByAssignmentLineageKey(
  assignmentLineageKey: string,
): Promise<HomeworkMemoryRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        ${HOMEWORK_MEMORY_COLUMNS}
      FROM homework_memory_entries
      WHERE assignment_lineage_key = $1
        AND status = 'pending'
      ORDER BY generated_at DESC, created_at DESC, id DESC
      LIMIT 1
      `,
      [assignmentLineageKey],
    );
    return result.rows[0];
  });

  return row ? mapRowToHomeworkMemory(row) : null;
}

export async function listHomeworkMemoryEntries(
  options: ListHomeworkMemoryEntriesOptions,
): Promise<HomeworkMemoryRecord[]> {
  const {
    studentId,
    jobId,
    assignmentLineageKey,
    statuses,
    limit,
    offset,
    order = 'desc',
    canonicalOnly = false,
  } = options;
  const values: (string | string[] | number)[] = [];
  const clauses: string[] = [];

  if (studentId) {
    values.push(studentId);
    clauses.push(`student_id = $${values.length}`);
  }

  if (jobId) {
    values.push(jobId);
    clauses.push(`job_id = $${values.length}`);
  }

  if (assignmentLineageKey) {
    values.push(assignmentLineageKey);
    clauses.push(`assignment_lineage_key = $${values.length}`);
  }

  if (statuses && statuses.length > 0) {
    values.push(statuses);
    clauses.push(`status = ANY($${values.length}::text[])`);
  }
  if (canonicalOnly)
    clauses.push(buildVerifiedHomeworkMemoryEvidenceSqlPredicate('homework_memory_entries'));

  values.push(limit);
  const limitParam = values.length;
  values.push(offset);
  const offsetParam = values.length;

  const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const orderDirection = order === 'asc' ? 'ASC' : 'DESC';

  const rows = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        ${HOMEWORK_MEMORY_COLUMNS}
      FROM homework_memory_entries
      ${whereClause}
      ORDER BY generated_at ${orderDirection}, created_at ${orderDirection}, id ${orderDirection}
      LIMIT $${limitParam}
      OFFSET $${offsetParam}
      `,
      values,
    );
    return result.rows;
  });

  return rows.map((row) => mapRowToHomeworkMemory(row));
}

export async function listRecentReadyHomeworkMemoryByStudentId(
  studentId: string,
  options: ListRecentReadyHomeworkMemoryOptions,
): Promise<HomeworkMemoryRecord[]> {
  const values: (string | number)[] = [studentId];
  const clauses = [
    'student_id = $1',
    `status = 'ready'`,
    buildVerifiedHomeworkMemoryEvidenceSqlPredicate('homework_memory_entries'),
  ];

  if (options.excludeAssignmentLineageKey) {
    values.push(options.excludeAssignmentLineageKey);
    clauses.push(`assignment_lineage_key <> $${values.length}`);
  }

  values.push(options.limit);
  const limitParam = values.length;

  const rows = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      SELECT
        ${HOMEWORK_MEMORY_COLUMNS}
      FROM homework_memory_entries
      WHERE ${clauses.join(' AND ')}
      ORDER BY generated_at DESC, created_at DESC, id DESC
      LIMIT $${limitParam}
      `,
      values,
    );
    return result.rows;
  });

  return rows.map((row) => mapRowToHomeworkMemory(row));
}

export async function supersedeReadyHomeworkMemoryEntriesForAssignmentLineage(params: {
  assignmentLineageKey: string;
  supersededById: string;
  excludeEntryId?: string | null;
  supersededAt?: Date;
}): Promise<HomeworkMemoryRecord[]> {
  const supersededAt = params.supersededAt ?? new Date();
  const values: (string | Date)[] = [
    params.supersededById,
    supersededAt,
    params.assignmentLineageKey,
  ];
  const clauses = [`assignment_lineage_key = $3`, `status = 'ready'`, `id <> $1`];

  if (params.excludeEntryId) {
    values.push(params.excludeEntryId);
    clauses.push(`id <> $${values.length}`);
  }

  const rows = await withPgClient(async (client: PoolClient) => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [
        params.assignmentLineageKey,
      ]);
      await client.query(
        `SELECT s.id FROM students s JOIN jobs j ON j.student_id = s.id
        WHERE j.id = $1 FOR UPDATE OF s`,
        [params.assignmentLineageKey],
      );
      const result = await client.query(
        `
      UPDATE homework_memory_entries
      SET
        status = 'superseded',
        superseded_by_id = $1,
        superseded_at = $2,
        updated_at = NOW()
      WHERE ${clauses.join(' AND ')}
      RETURNING
        ${HOMEWORK_MEMORY_COLUMNS}
      `,
        values,
      );
      await client.query('COMMIT');
      return result.rows;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  if (rows.length > 0) {
    logger.info('Homework memory entries superseded for assignment lineage scope', {
      assignmentLineageKey: params.assignmentLineageKey,
      supersededById: params.supersededById,
      supersededCount: rows.length,
    });
  }

  return rows.map((row) => mapRowToHomeworkMemory(row));
}

export async function reuseVerifiedReadyHomeworkMemory(pendingEntryId: string): Promise<boolean> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `UPDATE homework_memory_entries pending
       SET status = 'superseded', superseded_by_id = ready.id, superseded_at = NOW()
       FROM homework_memory_entries ready
       WHERE pending.id = $1 AND pending.status = 'pending'
         AND ready.status = 'ready'
         AND ready.student_id = pending.student_id
         AND ready.assignment_lineage_key = pending.assignment_lineage_key
         AND ready.content_hash = pending.content_hash
         AND ${buildVerifiedHomeworkMemoryEvidenceSqlPredicate('ready')}`,
      [pendingEntryId],
    );
    return result.rowCount === 1;
  });
}

export async function markHomeworkMemoryEntryFailed(params: {
  id: string;
  errorMessage: string;
  providerRequestId?: string | null;
  usage?: unknown;
}): Promise<HomeworkMemoryRecord | null> {
  const row = await withPgClient(async (client: PoolClient) => {
    const result = await client.query(
      `
      UPDATE homework_memory_entries
      SET
        status = 'failed',
        generation_notes = COALESCE(generation_notes, '{}'::jsonb) || jsonb_build_object(
          'error', $2::text, 'failedAt', $5::text,
          'providerRequestId', COALESCE($3::text, generation_notes ->> 'providerRequestId'),
          'usage', COALESCE($4::jsonb, generation_notes -> 'usage')),
        updated_at = NOW()
      WHERE id = $1
        AND status = 'pending'
      RETURNING
        ${HOMEWORK_MEMORY_COLUMNS}
      `,
      [
        params.id,
        params.errorMessage,
        params.providerRequestId ?? null,
        params.usage == null ? null : JSON.stringify(params.usage),
        new Date().toISOString(),
      ],
    );
    return result.rows[0];
  });

  return row ? mapRowToHomeworkMemory(row) : null;
}

async function supersedeOlderPending(
  client: PoolClient,
  params: EnsurePendingHomeworkMemoryEntryParams,
  publicationSequence: string,
  id: string,
  generatedAt: Date,
) {
  await client.query(
    `
      UPDATE homework_memory_entries
      SET
        status = 'superseded',
        superseded_by_id = $1,
        superseded_at = $2,
        updated_at = NOW()
      FROM jobs source_job
      WHERE homework_memory_entries.job_id = source_job.id
        AND homework_memory_entries.assignment_lineage_key = $3
        AND homework_memory_entries.status = 'pending'
        AND homework_memory_entries.id <> $1
        AND homework_memory_entries.student_id = $6
        AND (
          source_job.publication_sequence < $4::bigint
          OR (
            source_job.publication_sequence = 0
            AND $4::bigint = 0
            AND homework_memory_entries.published_at < $5
          )
        )
    `,
    [
      id,
      generatedAt,
      params.assignmentLineageKey,
      publicationSequence,
      params.publishedAt,
      params.studentId,
    ],
  );
}

function isAutomaticPublication(notes: HomeworkMemoryGenerationNotes | null | undefined) {
  return Boolean(notes?.publishKind && !notes.replayKey);
}

export async function isHomeworkMemoryDispatchCurrent(
  entry: HomeworkMemoryRecord,
): Promise<boolean> {
  if (!isAutomaticPublication(entry.generationNotes)) return true;
  return withPgClient((client) => isCurrentHomeworkPublication(client, entry));
}

// Publication already holds the root lock. A rerun must never displace a missed
// handoff, even if it received a higher publication sequence.
export async function recordHomeworkMemoryHandoff(
  client: PoolClient,
  params: Pick<InsertHomeworkMemoryParams, 'assignmentLineageKey' | 'studentId' | 'jobId'>,
) {
  if (!(await isCurrentHomeworkPublication(client, params))) return;
  await client.query(
    `INSERT INTO homework_memory_handoffs (assignment_lineage_key, job_id, student_id)
     VALUES ($1, $2, $3) ON CONFLICT (assignment_lineage_key) DO UPDATE
     SET job_id = EXCLUDED.job_id, student_id = EXCLUDED.student_id, retry_at = EXCLUDED.retry_at`,
    [params.assignmentLineageKey, params.jobId, params.studentId],
  );
}

// Admission and commit lock the same root job as reservePublishedJobSequence first.
// A publication may have no memory row yet, or reuse one from a much earlier publication.
async function isCurrentHomeworkPublication(
  client: PoolClient,
  params: Pick<InsertHomeworkMemoryParams, 'assignmentLineageKey' | 'studentId' | 'jobId'>,
): Promise<boolean> {
  const result = await client.query<{ id: string }>(
    `WITH RECURSIVE lineage AS (
       SELECT id, source_job_id, user_id, draft_id, prompt_package_id, recording_id,
              transcript_id, lesson_id, publication_sequence, assignment_artifact, published_content_hash, md
       FROM jobs
       WHERE id = $1 AND source_job_id IS NULL AND student_id = $2
         AND state = 'succeeded' AND publish_target = 'html' AND assignment_artifact IS NOT NULL
       UNION ALL
       SELECT j.id, j.source_job_id, j.user_id, j.draft_id, j.prompt_package_id, j.recording_id,
              j.transcript_id, j.lesson_id, j.publication_sequence, j.assignment_artifact, j.published_content_hash, j.md
       FROM jobs j JOIN lineage p ON j.source_job_id = p.id
       WHERE j.student_id = $2 AND j.user_id = p.user_id
         AND j.draft_id = p.draft_id AND j.prompt_package_id = p.prompt_package_id
         AND j.recording_id IS NOT DISTINCT FROM p.recording_id
         AND j.transcript_id IS NOT DISTINCT FROM p.transcript_id
         AND j.lesson_id IS NOT DISTINCT FROM p.lesson_id
         AND j.state = 'succeeded' AND j.publish_target = 'html' AND j.assignment_artifact IS NOT NULL
     )
     SELECT j.id FROM lineage j
     WHERE j.publication_sequence > 0
       AND j.published_content_hash = j.assignment_artifact ->> 'contentHash'
       -- Rerun history retains request metadata. Only the correction reservation writes
       -- the dedicated audit message and creates a child without a rerun manifest path.
       AND (j.source_job_id IS NULL OR (j.md IS NULL AND (
         SELECT count(*) = 1 AND bool_and(
           h.job_id = j.source_job_id AND h.requested_by = j.user_id
           AND h.action_type = 'rerun' AND h.outcome = 'succeeded'
           AND h.message = $3 AND h.error_code IS NULL
           AND h.payload_json = jsonb_build_object(
             'operation', 'publish_correction', 'publishedJobId', j.source_job_id,
             'draftId', j.draft_id, 'draftHash', j.assignment_artifact -> 'contentHash',
             'draftWorkingVersion', j.assignment_artifact -> 'workingVersion'
           )
         )
         FROM job_action_history h WHERE h.created_job_id = j.id
       )))
     ORDER BY j.publication_sequence DESC FETCH FIRST 1 ROW WITH TIES`,
    [params.assignmentLineageKey, params.studentId, CORRECTION_RESERVATION_MESSAGE],
  );
  return result.rows.length === 1 && result.rows[0]?.id === params.jobId;
}

async function loadHomeworkMemoryPublicationProvenance(
  client: PoolClient,
  jobId: string,
): Promise<HomeworkMemoryPublicationProvenance | null> {
  const result = await client.query<{
    id: string;
    student_id: string | null;
    assignment_lineage_key: string;
    publication_sequence: string;
  }>(
    `
    WITH RECURSIVE upstream AS (
      SELECT id, source_job_id
      FROM jobs
      WHERE id = $1

      UNION

      SELECT parent.id, parent.source_job_id
      FROM jobs parent
      INNER JOIN upstream child ON parent.id = child.source_job_id
    )
    SELECT
      source.id,
      source.student_id,
      root.id AS assignment_lineage_key,
      source.publication_sequence::text
    FROM jobs source
    CROSS JOIN LATERAL (
      SELECT id
      FROM upstream
      WHERE source_job_id IS NULL
      LIMIT 1
    ) root
    WHERE source.id = $1
      AND source.state = 'succeeded'
    `,
    [jobId],
  );
  const row = result.rows[0];
  if (!row?.student_id) {
    return null;
  }
  return {
    jobId: row.id,
    studentId: row.student_id,
    assignmentLineageKey: row.assignment_lineage_key,
    publicationSequence: row.publication_sequence,
  };
}

function mapRowToHomeworkMemory(row: HomeworkMemoryRow): HomeworkMemoryRecord {
  return {
    id: row.id,
    studentId: row.student_id,
    jobId: row.job_id,
    assignmentLineageKey: row.assignment_lineage_key,
    promptPackageId: row.prompt_package_id ?? null,
    draftId: row.draft_id ?? null,
    lessonId: row.lesson_id ?? null,
    recordingId: row.recording_id ?? null,
    transcriptId: row.transcript_id ?? null,
    schemaVersion: row.schema_version,
    generatedAt: row.generated_at,
    provider: row.provider,
    model: row.model,
    status: HomeworkMemoryEntryStatusSchema.parse(row.status),
    sourceKind: HomeworkMemorySourceKindSchema.parse(row.source_kind),
    contentHash: row.content_hash ?? null,
    generationNotes: row.generation_notes ?? null,
    homeworkSummary: row.homework_summary ?? null,
    topic: row.topic ?? null,
    grammarTargets: row.grammar_targets ?? [],
    vocabularyTargets: row.vocabulary_targets ?? [],
    reviewTargets: row.review_targets ?? [],
    taskList: row.task_list ?? [],
    pronunciationFocus: row.pronunciation_focus ?? [],
    studyTextType: row.study_text_type
      ? HomeworkMemoryStudyTextTypeSchema.parse(row.study_text_type)
      : null,
    inputType: row.input_type ? HomeworkMemoryInputTypeSchema.parse(row.input_type) : null,
    communicativeOutcome: row.communicative_outcome ?? null,
    teacherFollowUpCues: row.teacher_follow_up_cues ?? [],
    publishedAt: row.published_at,
    publishTargets: row.publish_targets ?? [],
    supersededById: row.superseded_by_id ?? null,
    supersededAt: row.superseded_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
