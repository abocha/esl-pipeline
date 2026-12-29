import {
  type DraftGenerationStatus,
  type GenerateDraftResponse,
  HOMEWORK_MODELS,
  type HomeworkGeneration,
  type HomeworkModel,
} from '@esl-pipeline/contracts';

import type { PoolClient } from 'pg';

import { withPgClient } from '../infrastructure/db.js';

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

/** Every click makes a new prompt package, so a running generation belongs to the assignment. */
export async function hasActiveHomeworkRun(client: PoolClient, assignmentSessionId: string) {
  const active = await client.query(
    `SELECT 1 FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
      WHERE p.assignment_session_id=$1 AND g.status='running'
        AND NOT (g.reclaim_after < now() AND g.heartbeat_at < now() - interval '45 seconds') LIMIT 1`,
    [assignmentSessionId],
  );
  return active.rowCount !== 0;
}

export type HomeworkRunStart =
  | { model: HomeworkModel }
  | { conflict: 'generation_in_progress' | 'generation_superseded' };

export function startHomeworkRun(
  id: string,
  userId: string,
  promptPackageId: string,
  timeoutMs: number,
): Promise<HomeworkRunStart> {
  return withPgClient(async (client) => {
    await client.query(`UPDATE homework_generations SET result = NULL
      WHERE result IS NOT NULL AND finished_at < now() - interval '1 hour'`);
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
    if (session && (await hasActiveHomeworkRun(client, session.id)))
      return { conflict: 'generation_in_progress' };
    // The result could not be attached to an assignment that has moved on.
    if (session && session.prompt_package_id !== promptPackageId)
      return { conflict: 'generation_superseded' };
    // One statement snapshots the global choice.
    const result = await client.query(
      `INSERT INTO homework_generations
      (id, user_id, prompt_package_id, requested_model,reclaim_after) VALUES ($2,$3,$4,${currentModel},now()+interval '1 minute'+$5*interval '1 millisecond')
      ON CONFLICT DO NOTHING RETURNING requested_model`,
      [HOMEWORK_MODELS[0], id, userId, promptPackageId, timeoutMs],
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
      actual_model=$3, tokens=$4, response_id=$5, result=$6
      WHERE id=$1 AND status IN ('running','interrupted')`,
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

// Provider metadata is recorded only after an answer arrives, so it separates a received but
// unusable result from a failure where nothing came back.
const outcome = `CASE WHEN g.status='running' AND g.heartbeat_at < now() - interval '45 seconds'
    THEN CASE WHEN g.reclaim_after < now() THEN 'interrupted' ELSE 'checking' END ELSE g.status END AS status,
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
        `SELECT ${outcome},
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
