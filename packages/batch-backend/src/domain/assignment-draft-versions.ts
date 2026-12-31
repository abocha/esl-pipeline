import type { PoolClient } from 'pg';

import type {
  AssignmentDraftVersion,
  GenerateDraftResponse,
  RestoreAssignmentDraftVersionRequest,
} from '@esl-pipeline/contracts';

import { withPgClient } from '../infrastructure/db.js';
import { ArtifactWorkingConflictError } from './artifact-working-conflict.js';
import type { AssignmentSessionRecord } from './assignment-session-model.js';
import {
  AssignmentSessionRepositoryError,
  AssignmentSessionRevisionConflictError,
  assertExpectedRevision,
  attachUnconfirmedDraft,
  lockOpenHomeworkSession,
  type PackageContextRow,
  packageMatchesContext,
} from './assignment-session-repository.js';
import type { DraftRecord } from './draft-model.js';
import { advanceDraft, getDraftByIdForUpdate, insertNewDraft } from './draft-repository.js';
import { findUnsettledHomeworkRun } from './homework-generations.js';
import { assignmentPackageSourceSql } from './prompt-package-repository.js';

export class AssignmentDraftVersionError extends Error {
  constructor(
    readonly code:
      | 'assignment_version_not_found'
      | 'assignment_version_unavailable'
      | 'assignment_version_source_changed'
      | 'assignment_version_action_changed'
      | 'assignment_version_prompt_required'
      | 'assignment_version_incompatible',
  ) {
    super(code);
    this.name = 'AssignmentDraftVersionError';
  }
}

export interface DraftVersionContent {
  storageUri: string;
  contentHash: string;
}

export interface DraftVersionRecord {
  view: AssignmentDraftVersion;
  runId: string | null;
  promptPackageId: string;
  /** Null when only the retained answer of the run holds the content. */
  content: DraftVersionContent | null;
}

/** The place of a version in the list. `at` keeps the database precision. */
export interface DraftVersionCursor {
  at: string;
  id: string;
}

/**
 * Draft `d` still holds exactly what run `g` delivered, and no version says so yet. Every later save
 * raises the working version, and every later run changes the prompt package too.
 */
const heldByRunSql = `g.status = 'succeeded' AND g.draft_id = d.id
  AND g.prompt_package_id = d.prompt_package_id AND d.format = 'assignment_v1'
  AND d.working_version = CASE WHEN g.delivery = 'attached' AND g.base_draft_id = d.id
    THEN g.base_draft_version + 1 ELSE 1 END
  AND NOT EXISTS (SELECT 1 FROM assignment_draft_versions kept WHERE kept.homework_generation_id = g.id)`;

/**
 * The stored versions, and what can be proved without one: answers from before versions were stored,
 * and saved drafts that the assignment does not use now.
 */
const historySql = `
  SELECT v.id::text AS id, v.homework_generation_id AS run_id, v.prompt_package_id,
    v.storage_uri, v.content_hash, v.created_at AS at
  FROM assignment_draft_versions v WHERE v.assignment_session_id = $1
  UNION ALL
  SELECT g.id::text, g.id, g.prompt_package_id, d.storage_uri, d.content_hash,
    COALESCE(g.finished_at, g.started_at)
  FROM homework_generations g
  JOIN prompt_packages p ON p.id = g.prompt_package_id
  LEFT JOIN drafts d ON ${heldByRunSql}
  WHERE p.assignment_session_id = $1 AND g.user_id = $2 AND g.status = 'succeeded'
    AND g.delivery IS DISTINCT FROM 'pending'
    AND NOT EXISTS (SELECT 1 FROM assignment_draft_versions v WHERE v.homework_generation_id = g.id)
  UNION ALL
  SELECT d.id || '.' || d.working_version, NULL, d.prompt_package_id, d.storage_uri, d.content_hash,
    d.updated_at
  FROM drafts d
  JOIN prompt_packages p ON p.id = d.prompt_package_id
  JOIN assignment_sessions a ON a.id = p.assignment_session_id
  WHERE a.id = $1 AND d.format = 'assignment_v1' AND d.id IS DISTINCT FROM a.draft_id
    AND (d.created_by IS NULL OR d.created_by = $2)
    AND NOT EXISTS (SELECT 1 FROM assignment_draft_versions v WHERE v.assignment_session_id = $1
      AND v.prompt_package_id = d.prompt_package_id AND v.content_hash = d.content_hash)
    AND NOT EXISTS (SELECT 1 FROM homework_generations g WHERE ${heldByRunSql} AND g.user_id = $2)`;

/** Compares the prompt package of each row of `history` with the assignment ($1) of the user ($2). */
const comparedSql = (history: string) => `
  WITH history AS (${history})
  SELECT h.*, to_char(h.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at_text,
    p.notes, p.resolved_profile_id, p.resolved_profile_revision_id, p.resolved_profile_hash,
    pr.content_hash AS resolved_profile_revision_content_hash, g.actual_model,
    g.result IS NOT NULL AND g.finished_at >= now() - interval '1 hour' AS has_answer,
    COALESCE(working.prompt_package_id = p.id AND working.content_hash = h.content_hash, false) AS current,
    p.lesson_id IS NOT DISTINCT FROM a.lesson_id AS same_lesson,
    confirmed.is_current AS source_confirmed,
    CASE
      WHEN (p.assignment_session_id = a.id
        AND p.student_id = a.student_id AND r.student_id = a.student_id
        AND p.recording_id = a.recording_id AND p.transcript_id = a.transcript_id
        AND ${assignmentPackageSourceSql}) IS NOT TRUE THEN 'different'
      WHEN p.transcript_content_hash = t.content_hash THEN 'same'
      WHEN p.transcript_content_hash IS NULL AND confirmed.is_current THEN 'unverified'
      ELSE 'changed'
    END AS source
  FROM history h
  JOIN assignment_sessions a ON a.id = $1 AND a.user_id = $2
  JOIN prompt_packages p ON p.id = h.prompt_package_id
  JOIN recordings r ON r.id = p.recording_id
  JOIN workspace_memberships wm ON wm.workspace_id = r.workspace_id AND wm.user_id = a.user_id
  JOIN transcripts t ON t.id = p.transcript_id
  CROSS JOIN LATERAL (SELECT (
    a.confirmed_snapshot #>> '{source,transcriptHash}' = t.content_hash
    AND a.confirmed_snapshot #>> '{source,transcriptWorkingVersion}' = t.working_version::text
    AND a.confirmed_snapshot #>> '{source,lessonId}' IS NOT DISTINCT FROM a.lesson_id::text
  ) IS TRUE AS is_current) confirmed
  LEFT JOIN drafts working ON working.id = a.draft_id
  LEFT JOIN homework_generations g ON g.id = h.run_id
  LEFT JOIN student_profile_revisions pr ON pr.student_id = p.student_id
    AND (pr.id = p.resolved_profile_revision_id OR pr.legacy_revision_id = p.resolved_profile_revision_id)`;

interface ComparedRow extends PackageContextRow {
  id: string;
  run_id: string | null;
  prompt_package_id: string;
  storage_uri: string | null;
  content_hash: string | null;
  at: Date;
  at_text: string;
  actual_model: string | null;
  has_answer: boolean;
  current: boolean;
  same_lesson: boolean;
  source_confirmed: boolean;
  source: AssignmentDraftVersion['source'];
}

function compareContext(
  row: ComparedRow,
  session: AssignmentSessionRecord,
): AssignmentDraftVersion['context'] {
  const context = session.confirmed.context;
  if (!context || !row.source_confirmed) return 'unconfirmed';
  return row.same_lesson && packageMatchesContext(row, context) ? 'same' : 'changed';
}

function toRecord(row: ComparedRow, session: AssignmentSessionRecord): DraftVersionRecord {
  const { source } = row;
  const context = compareContext(row, session);
  const available = row.content_hash !== null || row.has_answer;
  const open = !session.shareJobId && session.confirmedStep !== 'share';
  let action: AssignmentDraftVersion['action'] = null;
  if (available && open && !row.current) {
    if (context === 'same' && (source === 'same' || source === 'unverified')) action = 'restore';
    else if (context === 'changed' && source === 'same') action = 'use_as_basis';
  }
  return {
    view: {
      id: row.id,
      origin: row.run_id ? 'generated' : 'saved',
      createdAt: row.at.toISOString(),
      model: row.actual_model,
      current: row.current,
      available,
      source,
      context,
      canPreview: available && source !== 'different',
      action,
    },
    runId: row.run_id,
    promptPackageId: row.prompt_package_id,
    content:
      row.storage_uri && row.content_hash
        ? { storageUri: row.storage_uri, contentHash: row.content_hash }
        : null,
  };
}

export async function listDraftVersions(
  session: AssignmentSessionRecord,
  limit: number,
  after: DraftVersionCursor | null,
): Promise<{ versions: DraftVersionRecord[]; next: DraftVersionCursor | null }> {
  const { rows } = await withPgClient((client) =>
    client.query<ComparedRow>(
      `${comparedSql(historySql)}
       WHERE $3::timestamptz IS NULL OR (h.at, h.id) < ($3::timestamptz, $4::text)
       ORDER BY h.at DESC, h.id DESC LIMIT $5`,
      [session.id, session.userId, after?.at ?? null, after?.id ?? null, limit + 1],
    ),
  );
  const page = rows.slice(0, limit);
  const last = rows.length > limit ? page.at(-1) : undefined;
  return {
    versions: page.map((row) => toRecord(row, session)),
    next: last ? { at: last.at_text, id: last.id } : null,
  };
}

export async function findDraftVersion(
  client: PoolClient,
  session: AssignmentSessionRecord,
  versionId: string,
): Promise<DraftVersionRecord | null> {
  const { rows } = await client.query<ComparedRow>(`${comparedSql(historySql)} WHERE h.id = $3`, [
    session.id,
    session.userId,
    versionId,
  ]);
  return rows[0] ? toRecord(rows[0], session) : null;
}

/** An answer that no saved draft holds stays readable for an hour, as it does by its run. */
export async function readRetainedAnswer(runId: string): Promise<GenerateDraftResponse | null> {
  return withPgClient(async (client) => {
    const { rows } = await client.query<{ result: GenerateDraftResponse | null }>(
      `SELECT result FROM homework_generations
       WHERE id = $1 AND finished_at >= now() - interval '1 hour'`,
      [runId],
    );
    return rows[0]?.result ?? null;
  });
}

/** Keeps the answer of a run for as long as its assignment. Runs in the caller's transaction. */
export async function keepGeneratedVersion(
  client: PoolClient,
  runId: string,
  content: DraftVersionContent,
): Promise<void> {
  await client.query(
    `INSERT INTO assignment_draft_versions
       (id, assignment_session_id, homework_generation_id, prompt_package_id, storage_uri, content_hash, created_at)
     SELECT g.id, a.id, g.id, p.id, $2, $3, COALESCE(g.finished_at, g.started_at)
     FROM homework_generations g
     JOIN prompt_packages p ON p.id = g.prompt_package_id
     JOIN assignment_sessions a ON a.id = p.assignment_session_id
     WHERE g.id = $1
     ON CONFLICT DO NOTHING`,
    [runId, content.storageUri, content.contentHash],
  );
}

/**
 * Keeps the working draft before another version takes its place, unless the same content of the same
 * prompt is a version already. The caller holds the assignment and draft locks.
 */
export async function keepWorkingVersion(
  client: PoolClient,
  sessionId: string,
  draftId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO assignment_draft_versions
       (id, assignment_session_id, homework_generation_id, prompt_package_id, storage_uri, content_hash, created_at)
     SELECT COALESCE(run.id, gen_random_uuid()), $1, run.id, d.prompt_package_id, d.storage_uri,
       d.content_hash, COALESCE(run.finished_at, d.updated_at)
     FROM drafts d
     LEFT JOIN LATERAL (SELECT g.id, g.finished_at FROM homework_generations g
       WHERE ${heldByRunSql}
       ORDER BY g.started_at LIMIT 1) run ON true
     WHERE d.id = $2 AND NOT EXISTS (SELECT 1 FROM assignment_draft_versions v
       WHERE v.assignment_session_id = $1 AND v.prompt_package_id = d.prompt_package_id
         AND v.content_hash = d.content_hash)`,
    [sessionId, draftId],
  );
}

/**
 * Puts a version in the place of the working draft and keeps the outgoing one, in one transaction.
 * The caller has checked `content` against `promptPackageId`: the prompt of the version, or for
 * `use_as_basis` one of the confirmed context. A repeat finds its content in place and changes nothing.
 */
export async function restoreDraftVersion(params: {
  sessionId: string;
  userId: string;
  versionId: string;
  request: RestoreAssignmentDraftVersionRequest;
  promptPackageId: string;
  content: DraftVersionContent;
}): Promise<{ session: AssignmentSessionRecord; draft: DraftRecord }> {
  const { promptPackageId, content, request } = params;
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const restored = await restore(client);
      await client.query('COMMIT');
      return restored;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  async function restore(client: PoolClient) {
    const session = await lockOpenHomeworkSession(client, {
      id: params.sessionId,
      userId: params.userId,
    });
    const working = session.draftId ? await getDraftByIdForUpdate(client, session.draftId) : null;
    if (
      working?.promptPackageId === promptPackageId &&
      working.contentHash === content.contentHash
    ) {
      return { session, draft: working };
    }
    assertExpectedRevision(session, request.expectedRevision);
    if ((working?.id ?? null) !== (request.expectedDraft?.id ?? null))
      throw new AssignmentSessionRevisionConflictError(session);
    if (working && working.workingVersion !== request.expectedDraft?.workingVersion)
      throw new ArtifactWorkingConflictError(working);
    const unsettled = await findUnsettledHomeworkRun(client, session.id);
    if (unsettled)
      throw new AssignmentSessionRepositoryError(
        unsettled.answered
          ? 'ASSIGNMENT_GENERATION_RESULT_WAITING'
          : 'ASSIGNMENT_GENERATION_IN_PROGRESS',
      );
    const version = await findDraftVersion(client, session, params.versionId);
    if (!version) throw new AssignmentDraftVersionError('assignment_version_not_found');
    if (version.view.action !== request.action)
      throw new AssignmentDraftVersionError('assignment_version_action_changed');
    if (
      request.action === 'use_as_basis' &&
      !(await isPromptOfConfirmedContext(client, session, promptPackageId))
    )
      throw new AssignmentDraftVersionError('assignment_version_prompt_required');

    if (version.runId) await keepGeneratedVersion(client, version.runId, content);
    if (working) await keepWorkingVersion(client, session.id, working.id);
    // The working draft keeps its identity, so a tab that still shows it cannot save over this one.
    const draft = working
      ? await advanceDraft(client, {
          id: working.id,
          expectedWorkingVersion: request.expectedDraft!.workingVersion,
          ...content,
          promptPackageId,
        })
      : await insertNewDraft(client, {
          ...content,
          promptPackageId,
          studentId: session.studentId,
          lessonId: session.lessonId,
          format: 'assignment_v1',
          workingVersion: 1,
          createdBy: session.userId,
        });
    if (!draft) throw new Error('Locked working draft changed during restore');
    // An answer that was set aside is in use now, so it needs no more attention.
    await client.query(
      `UPDATE homework_generations SET delivery = 'attached', draft_id = $2
       WHERE id = $1 AND delivery = 'set_aside'`,
      [version.runId, draft.id],
    );
    return { session: await attachUnconfirmedDraft(client, session.id, draft), draft };
  }
}

async function isPromptOfConfirmedContext(
  client: PoolClient,
  session: AssignmentSessionRecord,
  promptPackageId: string,
): Promise<boolean> {
  const { rows } = await client.query<ComparedRow>(
    comparedSql(`SELECT NULL AS id, NULL::uuid AS run_id, $3::uuid AS prompt_package_id,
      NULL AS storage_uri, NULL AS content_hash, now() AS at`),
    [session.id, session.userId, promptPackageId],
  );
  return rows[0]?.source === 'same' && compareContext(rows[0], session) === 'same';
}
