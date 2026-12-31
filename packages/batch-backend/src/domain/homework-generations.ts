import type { PoolClient } from 'pg';

import {
  type DraftGenerationStatus,
  type GenerateDraftRequest,
  type GenerateDraftResponse,
  HOMEWORK_MODELS,
  type HomeworkGeneration,
  type HomeworkModel,
} from '@esl-pipeline/contracts';

import { withPgClient } from '../infrastructure/db.js';
import { assignmentPackageSourceSql } from './prompt-package-repository.js';

const currentModel =
  'COALESCE((SELECT model FROM homework_generation_settings WHERE singleton), $1::text)';

export function getHomeworkModel(): Promise<HomeworkModel> {
  return withPgClient(
    async (client) =>
      (await client.query(`SELECT ${currentModel} AS model`, [HOMEWORK_MODELS[0]])).rows[0].model,
  );
}

export function setHomeworkModel(model: HomeworkModel) {
  return withPgClient(async (client) => {
    await client.query(
      `INSERT INTO homework_generation_settings (model) VALUES ($1)
      ON CONFLICT (singleton) DO UPDATE SET model = EXCLUDED.model`,
      [model],
    );
  });
}

/**
 * A generation that must settle before another may replace it: it is running, or its answer is paid
 * for, still stored and not attached to the assignment as a draft. An answer that the assignment can
 * no longer use does not count. Every click makes a new prompt package, so a running generation
 * belongs to the assignment. An answer that the server still has to attach waits without a limit.
 */
export async function findUnsettledHomeworkRun(
  client: PoolClient,
  assignmentSessionId: string,
): Promise<{
  id: string;
  userId: string;
  promptPackageId: string;
  answered: boolean;
  /** The server saves the draft, so this run settles even when its lesson or context has changed. */
  serverOwned: boolean;
} | null> {
  const found = await client.query(
    `SELECT g.id, g.user_id AS "userId", p.id AS "promptPackageId", g.status='succeeded' AS answered,
        g.delivery IS NOT NULL AS "serverOwned"
      FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
      JOIN assignment_sessions a ON a.id=p.assignment_session_id
      WHERE a.id=$1 AND ((g.status='running'
        AND NOT (g.reclaim_after < now() AND g.heartbeat_at < now() - interval '45 seconds'))
      OR (g.status='succeeded' AND g.delivery='pending')
      OR (g.status='succeeded' AND g.delivery IS NULL AND g.result IS NOT NULL
        AND g.finished_at >= now() - interval '1 hour' AND a.prompt_package_id=p.id AND a.draft_id IS NULL AND g.user_id=a.user_id
        AND p.student_id=a.student_id AND p.recording_id=a.recording_id
        AND p.transcript_id=a.transcript_id AND p.lesson_id IS NOT DISTINCT FROM a.lesson_id
        AND ${assignmentPackageSourceSql}))
      ORDER BY answered, g.started_at DESC LIMIT 1`,
    [assignmentSessionId],
  );
  return found.rows[0] ?? null;
}

/** Answers of this package's assignment that are paid for and not attached yet, oldest first. */
export function pendingGenerationDeliveries(promptPackageId: string): Promise<string[]> {
  return withPgClient(async (client) => {
    const found = await client.query<{ id: string }>(
      `SELECT g.id FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
        WHERE g.delivery='pending' AND g.status='succeeded' AND p.assignment_session_id=(
          SELECT assignment_session_id FROM prompt_packages WHERE id=$1)
        ORDER BY g.started_at`,
      [promptPackageId],
    );
    return found.rows.map((row) => row.id);
  });
}

export type HomeworkRunStart =
  | { model: HomeworkModel }
  | {
      conflict: 'generation_in_progress' | 'generation_result_waiting' | 'generation_superseded';
    };

export function startHomeworkRun(
  id: string,
  userId: string,
  promptPackageId: string,
  timeoutMs: number,
  assignment?: {
    replaces: NonNullable<GenerateDraftRequest['assignment']>['replaces'];
    /** Decides under the assignment lock whether it still is what the tutor saw. */
    accepts: (client: PoolClient) => Promise<boolean>;
  },
): Promise<HomeworkRunStart> {
  return withPgClient(async (client) => {
    await client.query(`UPDATE homework_generations SET result = NULL
      WHERE result IS NOT NULL AND finished_at < now() - interval '1 hour'
        AND delivery IS DISTINCT FROM 'pending'`);
    await client.query(`UPDATE homework_generations SET status='interrupted',finished_at=heartbeat_at
      WHERE status='running' AND reclaim_after < now() AND heartbeat_at < now() - interval '45 seconds'`);
    // This short transaction ends before the provider call. The assignment row lock orders competing
    // tabs, and the same lock guards every change of the assignment's current package and draft.
    await client.query('BEGIN');
    try {
      const start = await claim(client);
      await client.query('COMMIT');
      return start;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  async function claim(client: PoolClient): Promise<HomeworkRunStart> {
    const session = (
      await client.query(
        `SELECT s.id, s.prompt_package_id FROM assignment_sessions s
          JOIN prompt_packages p ON p.assignment_session_id=s.id WHERE p.id=$1 FOR UPDATE OF s`,
        [promptPackageId],
      )
    ).rows[0];
    const unsettled = session && (await findUnsettledHomeworkRun(client, session.id));
    if (unsettled && !unsettled.answered) return { conflict: 'generation_in_progress' };
    // The result could not be attached to an assignment that has moved on.
    if (!assignment && session && session.prompt_package_id !== promptPackageId)
      return { conflict: 'generation_superseded' };
    if (unsettled) return { conflict: 'generation_result_waiting' };
    if (assignment && !(await assignment.accepts(client)))
      return { conflict: 'generation_superseded' };
    // One statement snapshots the global choice.
    const result = await client.query(
      `INSERT INTO homework_generations
      (id, user_id, prompt_package_id, requested_model, reclaim_after, delivery, base_draft_id, base_draft_version)
      VALUES ($2,$3,$4,${currentModel},now()+interval '1 minute'+$5*interval '1 millisecond',$6,$7,$8)
      ON CONFLICT DO NOTHING RETURNING requested_model`,
      [
        HOMEWORK_MODELS[0],
        id,
        userId,
        promptPackageId,
        timeoutMs,
        assignment ? 'pending' : null,
        assignment?.replaces?.draftId ?? null,
        assignment?.replaces?.workingVersion ?? null,
      ],
    );
    const model = result.rows[0]?.requested_model;
    return model ? { model } : { conflict: 'generation_in_progress' };
  }
}

export function heartbeatHomeworkRun(id: string) {
  return withPgClient(async (client) => {
    await client.query(
      "UPDATE homework_generations SET heartbeat_at=now() WHERE id=$1 AND status='running'",
      [id],
    );
  });
}

/** Stores the answer and its receipt. Safe to repeat when the acknowledgement was lost. */
export function finishHomeworkRun(
  id: string,
  generated: GenerateDraftResponse | null,
  receipt:
    | { model?: string; providerRequestId?: string; usage?: GenerateDraftResponse['usage'] }
    | undefined,
) {
  return withPgClient(async (client) => {
    const usage = receipt?.usage;
    const tokens =
      usage?.totalTokens ??
      (usage?.inputTokens != null && usage.outputTokens != null
        ? usage.inputTokens + usage.outputTokens
        : null);
    const result = await client.query(
      `UPDATE homework_generations SET finished_at=now(), status=$2,
      actual_model=$3, tokens=$4, response_id=$5, result=$6,
      delivery=CASE WHEN $2='succeeded' THEN delivery END
      WHERE id=$1 AND status IN ('running','interrupted',$2)`,
      [
        id,
        generated ? 'succeeded' : 'failed',
        receipt?.model ?? null,
        tokens,
        receipt?.providerRequestId ?? null,
        generated,
      ],
    );
    if (!result.rowCount) throw new Error('Homework run is no longer active');
  });
}

// Matches the server-owned runs that findUnsettledHomeworkRun waits for. They block the assignment
// whatever it points at now, so every page has to see them.
const unsettledDelivery = `(g.delivery = 'pending' AND assignment_sessions.share_job_id IS NULL
    AND (g.status = 'succeeded' OR (g.status = 'running'
      AND NOT (g.reclaim_after < now() AND g.heartbeat_at < now() - interval '45 seconds'))))`;

const liveStatus = `CASE WHEN g.status='running' AND g.heartbeat_at < now() - interval '45 seconds'
    THEN CASE WHEN g.reclaim_after < now() THEN 'interrupted' ELSE 'checking' END ELSE g.status END`;

/**
 * The generation of an `assignment_sessions` row that the tutor still has to know about: one that the
 * server has to settle, or else the newest one for the current prompt or draft. A failure stops mattering when the draft is saved again. Two versions stop
 * mattering when the tutor confirms one.
 */
export const assignmentGenerationSql = `(SELECT CASE
    WHEN run.status = 'succeeded' THEN
      CASE WHEN run.delivery = 'pending' OR (run.delivery IS NULL AND run.has_result
          AND assignment_sessions.draft_id IS NULL)
        THEN json_build_object('runId', run.id, 'promptPackageId', run.prompt_package_id, 'status', 'answered')
      WHEN run.delivery = 'set_aside' AND NOT EXISTS (SELECT 1 FROM drafts d
          WHERE d.id = assignment_sessions.draft_id
            AND assignment_sessions.confirmed_snapshot #>> '{create,draftId}' = d.id::text
            AND assignment_sessions.confirmed_snapshot #>> '{create,draftWorkingVersion}' = d.working_version::text)
        THEN json_build_object('runId', run.id, 'promptPackageId', run.prompt_package_id, 'status', 'set_aside') END
    WHEN run.status IN ('running', 'checking') OR NOT EXISTS (SELECT 1 FROM drafts d
        WHERE d.id = assignment_sessions.draft_id AND d.updated_at > run.ended_at)
      THEN json_build_object('runId', run.id, 'promptPackageId', run.prompt_package_id, 'status', run.status) END
  FROM (SELECT g.id, g.prompt_package_id, ${liveStatus} AS status, g.delivery,
      g.result IS NOT NULL AND g.finished_at >= now() - interval '1 hour' AS has_result,
      coalesce(g.finished_at, g.heartbeat_at) AS ended_at
    FROM homework_generations g JOIN prompt_packages p ON p.id = g.prompt_package_id
    WHERE p.assignment_session_id = assignment_sessions.id
      AND g.user_id = assignment_sessions.user_id
      AND (${unsettledDelivery} OR (p.recording_id = assignment_sessions.recording_id
        AND (g.prompt_package_id = assignment_sessions.prompt_package_id
          OR assignment_sessions.draft_id IN (g.base_draft_id, g.draft_id))))
    ORDER BY ${unsettledDelivery} DESC, g.started_at DESC LIMIT 1) run)`;

// Provider metadata is recorded only after an answer arrives, so it separates a received but
// unusable result from a failure where nothing came back.
const outcome = `${liveStatus} AS status,
  floor(1000 * extract(epoch FROM (coalesce(g.finished_at, CASE WHEN g.heartbeat_at < now() - interval '45 seconds'
    THEN g.heartbeat_at ELSE now() END) - g.started_at)))::float8 AS "durationMs",
  CASE WHEN g.status='failed' AND num_nonnulls(g.actual_model, g.tokens, g.response_id) > 0
    THEN 'generation_output_unusable' END AS "failureCode"`;

export function readHomeworkRun(
  id: string,
  userId: string,
  promptPackageId: string,
): Promise<DraftGenerationStatus | null> {
  return withPgClient(async (client) => {
    const row = (
      await client.query(
        `SELECT ${outcome}, g.delivery, g.draft_id AS "draftId",
        CASE WHEN g.finished_at >= now() - interval '1 hour' THEN g.result END AS result
      FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
      JOIN recordings r ON r.id=p.recording_id
      JOIN workspace_memberships m ON m.workspace_id=r.workspace_id AND m.user_id=g.user_id
      WHERE g.id=$1 AND g.user_id=$2 AND g.prompt_package_id=$3`,
        [id, userId, promptPackageId],
      )
    ).rows[0];
    if (!row) return null;
    return {
      status: row.status,
      durationMs: row.durationMs,
      ...(row.failureCode ? { failureCode: row.failureCode } : {}),
      ...(row.result ? { result: row.result } : {}),
      ...(row.status === 'succeeded' && row.delivery
        ? { delivery: { state: row.delivery, draftId: row.draftId } }
        : {}),
    };
  });
}

export function recentHomeworkRuns(): Promise<HomeworkGeneration[]> {
  return withPgClient(async (client) => {
    const rows = await client.query(`SELECT g.id, g.started_at AS "startedAt", ${outcome},
      g.requested_model AS "requestedModel",g.actual_model AS "actualModel", g.tokens,
      g.response_id AS "responseId",
      coalesce(nullif(p.resolved_template_version_label,''),p.resolved_template_revision_id::text,p.template_version) AS "promptVersion"
      FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
      ORDER BY g.started_at DESC LIMIT 30`);
    return rows.rows.map((row) => ({ ...row, startedAt: row.startedAt.toISOString() }));
  });
}
