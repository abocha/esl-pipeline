import type { PoolClient } from 'pg';

import type { AudioInputTopology, SttProviderId } from '@esl-pipeline/contracts';

import { withPgClient } from '../infrastructure/db.js';
import type { VoicePlan } from '../infrastructure/voice-lab.js';
import {
  ACOUSTIC_ABSTENTION_REASONS,
  type AcousticAbstentionReason,
} from './acoustic-job-profile.js';

/**
 * Durable facts about acoustic Cloud Run Job attempts. Every fact is written once and never
 * changed, and every write may be repeated safely: withPgClient retries a lost connection
 * without knowing whether the first statement was committed.
 */
export interface AcousticTarget {
  project: string;
  projectNumber: string;
  region: string;
  job: string;
  bucket: string;
  image: string;
  serviceAccount: string;
  profile: string;
}

export type AcousticLaunch =
  | { operation: string | null; execution: string | null }
  | { refused: number }
  | { notSent: true }
  | { unknown: true };

export interface AcousticTerminal {
  platformSucceeded: boolean;
  succeeded: number;
  failed: number;
  cancelled: number;
  retried: number;
  createTime?: string;
  startTime?: string;
  completionTime?: string;
}

export type AcousticVerdictState = 'succeeded' | 'abstained' | 'failed' | 'lost' | 'cancelled';

export interface AcousticVerdict {
  state: AcousticVerdictState;
  reason?: string;
  plan?: VoicePlan;
  timings?: Record<string, number>;
}

export interface AcousticAttempt {
  id: string;
  runId: string;
  attemptNumber: number;
  target: AcousticTarget;
  /** Empty after purgeFinishedAcousticMetadata. */
  audioSha256: string;
  inputObject: string;
  uploadStartedAt: Date | null;
  audioBytes: number | null;
  inputGeneration: string | null;
  dispatch: 'authorized' | 'refused' | null;
  dispatchReason: string | null;
  dispatchedAt: Date | null;
  launch: AcousticLaunch | null;
  executionName: string | null;
  executionDrift: string[];
  terminal: AcousticTerminal | null;
  verdict: AcousticVerdictState | null;
  verdictReason: string | null;
  plan: unknown;
  cancelRequestedAt: Date | null;
  inputRemovedAt: Date | null;
  slotReleasedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type BeginAcousticAttemptResult =
  | { status: 'started'; attempt: AcousticAttempt }
  /** `lost`: this worker no longer owns the run. `busy`: the slot is taken. */
  | { status: 'lost' | 'busy' | 'budget_exhausted' };

const LIVE_CLAIM = `EXISTS (
  SELECT 1 FROM transcription_runs r
  WHERE r.id = transcription_run_id AND r.state = 'submitting'
    AND r.claim_token = $2 AND r.claim_expires_at > now())`;

/** Take the global slot. Nothing has been sent to the cloud while the row has no upload. */
export async function beginAcousticAttempt(params: {
  id: string;
  runId: string;
  claimToken: string;
  attemptNumber: number;
  target: AcousticTarget;
  audioSha256: string;
  inputObject: string;
  dailyLaunchLimit: number;
}): Promise<BeginAcousticAttemptResult> {
  return inTransaction<BeginAcousticAttemptResult>(async (client) => {
    const owned = await client.query(
      `SELECT 1 FROM transcription_runs
       WHERE id = $1 AND state = 'submitting' AND claim_token = $2 AND claim_expires_at > now()
       FOR UPDATE`,
      [params.runId, params.claimToken],
    );
    if (!owned.rows[0]) return { commit: false, value: { status: 'lost' } };
    await client.query(
      `INSERT INTO acoustic_attempts
         (id, transcription_run_id, attempt_number, target, audio_sha256, input_object)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT DO NOTHING`,
      [
        params.id,
        params.runId,
        params.attemptNumber,
        JSON.stringify(params.target),
        params.audioSha256,
        params.inputObject,
      ],
    );
    // Also finds the row of an earlier call whose commit answer was lost.
    const mine = await client.query(
      'SELECT * FROM acoustic_attempts WHERE id = $1 AND input_object = $2',
      [params.id, params.inputObject],
    );
    if (!mine.rows[0]) return { commit: false, value: { status: 'busy' } };
    // Holding the only slot makes this count exact: nobody else can dispatch meanwhile.
    const launches = await client.query(
      `SELECT count(*)::int AS launches FROM acoustic_attempts
       WHERE dispatched_at > now() - interval '24 hours'`,
    );
    if (Number(launches.rows[0]?.launches) >= params.dailyLaunchLimit) {
      return { commit: false, value: { status: 'budget_exhausted' } };
    }
    return { commit: true, value: { status: 'started', attempt: mapAttempt(mine.rows[0]) } };
  });
}

/**
 * The only permission to send audio to the cloud. It requires the live run lease: false when the
 * lease ended, the run was deleted, or a cancellation or a new owner was faster.
 */
export async function markAcousticUploadStarted(
  attempt: Pick<AcousticAttempt, 'id' | 'inputObject'>,
  claimToken: string,
): Promise<boolean> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `UPDATE acoustic_attempts
       SET upload_started_at = COALESCE(upload_started_at, now()), updated_at = now()
       WHERE id = $1 AND ${LIVE_CLAIM} AND input_object = $3
         AND dispatch IS NULL AND cancel_requested_at IS NULL
       RETURNING id`,
      [attempt.id, claimToken, attempt.inputObject],
    );
    return result.rows.length === 1;
  });
}

/** Recorded even after a refusal, so that cleanup can delete exactly this generation. */
export async function recordAcousticInput(
  attempt: Pick<AcousticAttempt, 'id' | 'inputObject'>,
  input: { bytes: number; generation: string },
): Promise<AcousticAttempt> {
  return recordFact(
    attempt.id,
    `UPDATE acoustic_attempts SET audio_bytes = $2, input_generation = $3, updated_at = now()
     WHERE id = $1 AND input_object = $4 AND input_generation IS NULL`,
    [input.bytes, input.generation, attempt.inputObject],
  );
}

/**
 * The only permission to send the paid request. It requires the live run lease, so a worker that
 * lost the run cannot dispatch, and it can be granted to one dispatchToken only.
 */
export async function authorizeAcousticDispatch(params: {
  id: string;
  claimToken: string;
  dispatchToken: string;
}): Promise<boolean> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `UPDATE acoustic_attempts
       SET dispatch = 'authorized', dispatch_token = $3,
           dispatched_at = COALESCE(dispatched_at, now()), updated_at = now()
       WHERE id = $1 AND ${LIVE_CLAIM}
         AND (dispatch IS NULL OR (dispatch = 'authorized' AND dispatch_token = $3))
         AND input_generation IS NOT NULL AND cancel_requested_at IS NULL
         AND slot_released_at IS NULL
       RETURNING id`,
      [params.id, params.claimToken, params.dispatchToken],
    );
    return result.rows.length === 1;
  });
}

/**
 * Decide that the paid request is never sent, and free the slot. Returns `discarded` when no cloud
 * object can exist: the row is removed and does not count as an attempt. Returns `unchanged` when
 * the permission was already granted. A worker that takes over a run passes its claimToken, so it
 * cannot refuse the attempt of a still newer owner; that also returns `unchanged`.
 */
export async function refuseAcousticDispatch(params: {
  id: string;
  inputObject: string;
  reason: string;
  claimToken?: string;
}): Promise<AcousticAttempt | 'discarded' | 'unchanged'> {
  return withPgClient(async (client) => {
    const claim = `($2::uuid IS NULL OR ${LIVE_CLAIM})`;
    await client.query(
      `DELETE FROM acoustic_attempts
       WHERE id = $1 AND ${claim} AND input_object = $3
         AND dispatch IS NULL AND upload_started_at IS NULL`,
      [params.id, params.claimToken ?? null, params.inputObject],
    );
    await client.query(
      `UPDATE acoustic_attempts
       SET dispatch = 'refused', dispatch_reason = $4, slot_released_at = now(), updated_at = now()
       WHERE id = $1 AND ${claim} AND input_object = $3 AND dispatch IS NULL`,
      [params.id, params.claimToken ?? null, params.inputObject, params.reason],
    );
    const result = await client.query(
      'SELECT * FROM acoustic_attempts WHERE id = $1 AND input_object = $2',
      [params.id, params.inputObject],
    );
    if (!result.rows[0]) return 'discarded';
    const attempt = mapAttempt(result.rows[0]);
    return attempt.dispatch === 'refused' ? attempt : 'unchanged';
  });
}

/** Only a definite refusal, or a request that never left this process, frees the slot. */
export async function recordAcousticLaunch(
  id: string,
  dispatchToken: string,
  launch: AcousticLaunch,
): Promise<AcousticAttempt> {
  return recordFact(
    id,
    `UPDATE acoustic_attempts
     SET launch = $2::jsonb, updated_at = now(),
         slot_released_at = CASE WHEN $3::boolean THEN COALESCE(slot_released_at, now())
                                 ELSE slot_released_at END
     WHERE id = $1 AND dispatch_token = $4 AND launch IS NULL AND execution_name IS NULL`,
    [JSON.stringify(launch), 'refused' in launch || 'notSent' in launch, dispatchToken],
  );
}

export async function bindAcousticExecution(
  id: string,
  execution: { name: string; drift: string[] },
): Promise<AcousticAttempt> {
  return recordFact(
    id,
    `UPDATE acoustic_attempts
     SET execution_name = $2, execution_drift = $3::jsonb, updated_at = now()
     WHERE id = $1 AND dispatch = 'authorized' AND execution_name IS NULL`,
    [execution.name, JSON.stringify(execution.drift)],
  );
}

/** Confirmed end of the bound execution. This frees the slot. */
export async function recordAcousticTerminal(
  id: string,
  terminal: AcousticTerminal,
): Promise<AcousticAttempt> {
  return recordFact(
    id,
    `UPDATE acoustic_attempts
     SET terminal = $2::jsonb, slot_released_at = COALESCE(slot_released_at, now()),
         updated_at = now()
     WHERE id = $1 AND execution_name IS NOT NULL AND terminal IS NULL`,
    [JSON.stringify(terminal)],
  );
}

export async function recordAcousticVerdict(
  id: string,
  verdict: AcousticVerdict,
): Promise<AcousticAttempt> {
  return recordFact(
    id,
    `UPDATE acoustic_attempts
     SET verdict = $2, verdict_reason = $3, plan = $4::jsonb, timings = $5::jsonb,
         updated_at = now()
     WHERE id = $1 AND verdict IS NULL`,
    [
      verdict.state,
      verdict.reason ?? null,
      verdict.plan ? JSON.stringify(verdict.plan) : null,
      verdict.timings ? JSON.stringify(verdict.timings) : null,
    ],
  );
}

/**
 * Stop an attempt. Before dispatch nothing is ever sent and the slot is free at once. Afterwards
 * its result can no longer be accepted, but the slot stays taken until the end is confirmed.
 */
export async function cancelAcousticAttempt(
  id: string,
  reason: string,
): Promise<AcousticAttempt | null> {
  return withPgClient(async (client) => {
    await client.query(
      `UPDATE acoustic_attempts
       SET cancel_requested_at = COALESCE(cancel_requested_at, now()),
           dispatch = COALESCE(dispatch, 'refused'),
           dispatch_reason = CASE WHEN dispatch IS NULL THEN $2 ELSE dispatch_reason END,
           slot_released_at = CASE WHEN dispatch IS NULL THEN now() ELSE slot_released_at END,
           verdict = 'cancelled', verdict_reason = $2, updated_at = now()
       WHERE id = $1 AND verdict IS NULL AND (dispatch IS NULL OR slot_released_at IS NULL)`,
      [id, reason],
    );
    return selectAttempt(client, id);
  });
}

export async function recordAcousticInputRemoved(id: string): Promise<AcousticAttempt> {
  return recordFact(
    id,
    `UPDATE acoustic_attempts SET input_removed_at = now(), updated_at = now()
     WHERE id = $1 AND slot_released_at IS NOT NULL AND input_removed_at IS NULL`,
    [],
  );
}

/**
 * Remove the speech intervals and the audio hash of attempts whose run is finished or deleted. No
 * delivery can resume them. Attempts that still hold the slot are left alone: the hash is part of
 * the request text that identifies their execution. So are attempts with a cloud copy of the audio
 * or without a verdict; the reconciler closes an unreadable result of a finished run as lost.
 * Identity, launch, end, verdict and timings stay as a spend record.
 */
export async function purgeFinishedAcousticMetadata(): Promise<void> {
  await withPgClient((client) =>
    client.query(
      `UPDATE acoustic_attempts a
       SET plan = NULL, audio_sha256 = NULL, metadata_purged_at = now(), updated_at = now()
       WHERE a.metadata_purged_at IS NULL AND a.slot_released_at IS NOT NULL
         AND (a.upload_started_at IS NULL OR a.input_removed_at IS NOT NULL)
         AND (a.terminal IS NULL OR a.verdict IS NOT NULL)
         AND NOT EXISTS (
           SELECT 1 FROM transcription_runs r
           WHERE r.id = a.transcription_run_id AND r.state NOT IN ('succeeded', 'failed'))`,
    ),
  );
}

/**
 * Operator statement that the sender is stopped and that no execution of this launch exists or is
 * still running. The code never concludes this by itself. It refuses while a worker owns the run,
 * and for half an hour while the send has no recorded end: such a process can still send. The
 * attempt is closed as lost and is not launched again.
 */
export async function releaseUnresolvedAcousticAttempt(
  id: string,
): Promise<AcousticAttempt | null> {
  return withPgClient(async (client) => {
    await client.query(
      `UPDATE acoustic_attempts
       SET slot_released_at = now(), verdict = COALESCE(verdict, 'lost'),
           verdict_reason = COALESCE(verdict_reason, 'operator_released'), updated_at = now()
       WHERE id = $1 AND dispatch = 'authorized' AND terminal IS NULL
         AND slot_released_at IS NULL
         AND (launch IS NOT NULL OR dispatched_at < now() - interval '30 minutes')
         AND NOT EXISTS (
           SELECT 1 FROM transcription_runs r
           WHERE r.id = transcription_run_id AND r.state = 'submitting'
             AND r.claim_expires_at > now())`,
      [id],
    );
    return selectAttempt(client, id);
  });
}

export interface ReusableAcousticAbstentionMatch {
  attemptId: string;
  runId: string;
  recordingId: string;
  reason: AcousticAbstentionReason;
}

/**
 * Find a prior confirmed deterministic acoustic abstention for the exact same workspace, prepared
 * audio fingerprint, preparation version, request route, GPU image digest, and worker profile.
 * Joins `recordings.sha256` rather than `acoustic_attempts.audio_sha256`, so it remains accurate
 * after `purgeFinishedAcousticMetadata` clears attempt-row metadata and naturally disappears if the
 * workspace recording is deleted. Never matches transient, crashed, lost, cancelled, or Scribe
 * failures, nor any audio that has succeeded on GPU under the same exact scope.
 */
export async function findReusableAcousticAbstention(params: {
  workspaceId: string;
  sha256: string;
  audioTopology: AudioInputTopology;
  mediaPreparationVersion: string | null;
  provider: SttProviderId;
  requestProfile: string;
  image: string;
  workerProfile: string;
  excludeRunId?: string;
}): Promise<ReusableAcousticAbstentionMatch | null> {
  return withPgClient(async (client) => {
    const result = await client.query<{
      attempt_id: string;
      run_id: string;
      recording_id: string;
      reason: AcousticAbstentionReason;
    }>(
      `SELECT
         a.id AS attempt_id,
         tr.id AS run_id,
         r.id AS recording_id,
         a.verdict_reason AS reason
       FROM recordings r
       JOIN transcription_runs tr
         ON tr.recording_id = r.id
        AND tr.workspace_id = r.workspace_id
       JOIN acoustic_attempts a
         ON a.transcription_run_id = tr.id
       WHERE r.workspace_id = $1
         AND r.sha256 = $2
         AND r.audio_topology = $3
         AND r.media_preparation_version IS NOT DISTINCT FROM $4
         AND tr.provider = $5
         AND tr.request_profile = $6
         AND tr.state = 'failed'
         AND tr.error_code = 'speakers_not_separated'
         AND tr.submission_slots_reserved = 0
         AND ($9::uuid IS NULL OR tr.id <> $9)
         AND a.target->>'image' = $7
         AND a.target->>'profile' = $8
         AND a.verdict = 'abstained'
         AND a.verdict_reason = ANY($10::text[])
         AND a.terminal->>'platformSucceeded' = 'true'
         AND jsonb_array_length(COALESCE(a.execution_drift, '[]'::jsonb)) = 0
         AND NOT EXISTS (
           SELECT 1
           FROM recordings r2
           JOIN transcription_runs tr2
             ON tr2.recording_id = r2.id
            AND tr2.workspace_id = r2.workspace_id
           JOIN acoustic_attempts a2
             ON a2.transcription_run_id = tr2.id
           WHERE r2.workspace_id = $1
             AND r2.sha256 = $2
             AND r2.audio_topology = $3
             AND r2.media_preparation_version IS NOT DISTINCT FROM $4
             AND tr2.provider = $5
             AND tr2.request_profile = $6
             AND ($9::uuid IS NULL OR tr2.id <> $9)
             AND a2.target->>'image' = $7
             AND a2.target->>'profile' = $8
             AND a2.verdict = 'succeeded'
             AND a2.terminal->>'platformSucceeded' = 'true'
         )
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT 1`,
      [
        params.workspaceId,
        params.sha256,
        params.audioTopology,
        params.mediaPreparationVersion,
        params.provider,
        params.requestProfile,
        params.image,
        params.workerProfile,
        params.excludeRunId ?? null,
        [...ACOUSTIC_ABSTENTION_REASONS],
      ],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      attemptId: String(row.attempt_id),
      runId: String(row.run_id),
      recordingId: String(row.recording_id),
      reason: row.reason,
    };
  });
}

export async function getAcousticAttempt(id: string): Promise<AcousticAttempt | null> {
  return withPgClient((client) => selectAttempt(client, id));
}

export async function listAcousticAttemptsForRun(runId: string): Promise<AcousticAttempt[]> {
  return withPgClient(async (client) => {
    const result = await client.query(
      'SELECT * FROM acoustic_attempts WHERE transcription_run_id = $1 ORDER BY attempt_number',
      [runId],
    );
    return result.rows.map(mapAttempt);
  });
}

/** Attempts that hold the slot, still have a cloud copy of the audio, or lack a verdict. */
export async function listOpenAcousticAttempts(
  limit: number,
): Promise<{ attempt: AcousticAttempt; runActive: boolean }[]> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `SELECT a.*, COALESCE(r.state NOT IN ('succeeded', 'failed'), false) AS run_active
       FROM acoustic_attempts a
       LEFT JOIN transcription_runs r ON r.id = a.transcription_run_id
       WHERE a.slot_released_at IS NULL
          OR (a.upload_started_at IS NOT NULL AND a.input_removed_at IS NULL)
          OR (a.terminal IS NOT NULL AND a.verdict IS NULL)
       ORDER BY (a.slot_released_at IS NULL) DESC,
                (a.upload_started_at IS NOT NULL AND a.input_removed_at IS NULL) DESC, a.updated_at
       LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => ({
      attempt: mapAttempt(row),
      runActive: row.run_active === true,
    }));
  });
}

/** `sql` uses $1 for the id. A fact that already exists is kept, and the stored row is returned. */
async function recordFact(id: string, sql: string, values: unknown[]): Promise<AcousticAttempt> {
  return withPgClient(async (client) => {
    await client.query(sql, [id, ...values]);
    const attempt = await selectAttempt(client, id);
    if (!attempt) throw new Error('The acoustic attempt no longer exists.');
    return attempt;
  });
}

async function selectAttempt(client: PoolClient, id: string): Promise<AcousticAttempt | null> {
  const result = await client.query('SELECT * FROM acoustic_attempts WHERE id = $1', [id]);
  return result.rows[0] ? mapAttempt(result.rows[0]) : null;
}

async function inTransaction<T>(
  work: (client: PoolClient) => Promise<{ commit: boolean; value: T }>,
): Promise<T> {
  return withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      const { commit, value } = await work(client);
      await client.query(commit ? 'COMMIT' : 'ROLLBACK');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}

const asDate = (value: unknown) => (value instanceof Date ? value : null);
const asText = (value: unknown) => (typeof value === 'string' ? value : null);

function mapAttempt(row: Record<string, unknown>): AcousticAttempt {
  return {
    id: String(row.id),
    runId: String(row.transcription_run_id),
    attemptNumber: Number(row.attempt_number),
    target: row.target as AcousticTarget,
    audioSha256: asText(row.audio_sha256) ?? '',
    inputObject: String(row.input_object),
    uploadStartedAt: asDate(row.upload_started_at),
    audioBytes: row.audio_bytes === null ? null : Number(row.audio_bytes),
    inputGeneration: asText(row.input_generation),
    dispatch: row.dispatch as AcousticAttempt['dispatch'],
    dispatchReason: asText(row.dispatch_reason),
    dispatchedAt: asDate(row.dispatched_at),
    launch: row.launch as AcousticLaunch | null,
    executionName: asText(row.execution_name),
    executionDrift: Array.isArray(row.execution_drift) ? row.execution_drift.map(String) : [],
    terminal: row.terminal as AcousticTerminal | null,
    verdict: row.verdict as AcousticVerdictState | null,
    verdictReason: asText(row.verdict_reason),
    plan: row.plan,
    cancelRequestedAt: asDate(row.cancel_requested_at),
    inputRemovedAt: asDate(row.input_removed_at),
    slotReleasedAt: asDate(row.slot_released_at),
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
  };
}
