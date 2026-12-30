import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';

import type { AudioInputTopology, SttProviderId } from '@esl-pipeline/contracts';

import type { BatchBackendConfig } from '../config/env.js';
import {
  type AcousticAttempt,
  type AcousticLaunch,
  type AcousticTarget,
  authorizeAcousticDispatch,
  beginAcousticAttempt,
  bindAcousticExecution,
  cancelAcousticAttempt,
  findReusableAcousticAbstention,
  listAcousticAttemptsForRun,
  listOpenAcousticAttempts,
  markAcousticUploadStarted,
  purgeFinishedAcousticMetadata,
  recordAcousticInput,
  recordAcousticInputRemoved,
  recordAcousticLaunch,
  recordAcousticTerminal,
  recordAcousticVerdict,
  refuseAcousticDispatch,
} from '../domain/acoustic-attempt-repository.js';
import {
  ACOUSTIC_WORKER_PROFILE,
  AcousticApiError,
  type AcousticExecution,
  type AcousticJobApi,
  createGoogleAcousticApi,
  getAcousticAccessToken,
} from '../infrastructure/acoustic-job-api.js';
import { logger } from '../infrastructure/logger.js';
import type { TranscriptionStorage } from '../infrastructure/transcription-storage.js';
import { parseVoicePlan, type VoicePlan } from '../infrastructure/voice-lab.js';
import {
  ACOUSTIC_MAX_INPUT_BYTES,
  acousticAttemptId,
  acousticBucketDrift,
  acousticExecutionDrift,
  acousticExecutionEnded,
  acousticJobDrift,
  acousticObjectName,
  acousticRequestText,
  acousticTerminal,
  carriesAcousticRequest,
  judgeAcousticResult,
} from './acoustic-job-contract.js';

export type AcousticJobSettings = NonNullable<BatchBackendConfig['stt']['acousticJob']>;

const POLL_MS = 3_000;
/** How long one delivery waits before it returns the run to the queue. */
const WAIT_MS = 10 * 60_000;
/** A task is limited to 300 s. After this long, the run stops waiting for an unclear launch. */
const OVERDUE_MS = 30 * 60_000;
const BACKOFF_MS = 5 * 60_000;
/** Includes attempts that never ran, for example after an interrupted upload. */
const MAX_ATTEMPTS = 12;
const MAX_PAID_LAUNCHES = 2;
/** These answers prove that no execution was created. 408, 409, 429 and 5xx prove nothing. */
const REFUSED = new Set([400, 401, 403, 404, 412]);

/** Final: no Scribe request may follow. Has no `status` or `code`, so it is never retryable. */
export class AcousticAnalysisError extends Error {
  constructor(readonly reason: string) {
    super(`Acoustic analysis did not produce a voice plan: ${reason}.`);
    this.name = 'AcousticAnalysisError';
  }
}

/** Nothing is decided yet. The run waits for another delivery without spending a Scribe slot. */
export class AcousticAnalysisDeferredError extends Error {
  constructor(readonly reason: string) {
    super(`Acoustic analysis continues in a later delivery: ${reason}.`);
    this.name = 'AcousticAnalysisDeferredError';
  }
}

export interface AcousticJobDependencies {
  createApi: (target: AcousticTarget) => AcousticJobApi;
  sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;
  now: () => number;
  findReusableAbstention: typeof findReusableAcousticAbstention;
}

export interface AcousticAbstentionReuseScope {
  workspaceId: string;
  audioTopology: AudioInputTopology;
  mediaPreparationVersion: string | null;
  provider: SttProviderId;
  requestProfile: string;
}

export interface AnalyzeJobVoicesArgs {
  settings: AcousticJobSettings;
  runId: string;
  claimToken: string;
  storage: TranscriptionStorage;
  uri: string;
  sha256: string;
  bytes: number;
  signal: AbortSignal;
  /** When supplied, reuses a matching prior deterministic abstention before launching a GPU Job. */
  reuseScope?: AcousticAbstentionReuseScope;
}

const googleApi =
  (settings: AcousticJobSettings) =>
  (target: AcousticTarget): AcousticJobApi =>
    createGoogleAcousticApi({
      target,
      getAccessToken: () => getAcousticAccessToken(settings.credentialsFile, target.project),
    });

const neverRan = ({ dispatch, launch }: AcousticAttempt) =>
  dispatch !== 'authorized' || Boolean(launch && ('refused' in launch || 'notSent' in launch));

/**
 * Get the validated voice plan of this run from the Cloud Run Job. Each run owns numbered
 * attempts in the database. An attempt that may have been sent is only ever observed, by this or
 * any later owner of the run; it is never sent again.
 */
export async function analyzeJobVoices(
  args: AnalyzeJobVoicesArgs,
  overrides: Partial<AcousticJobDependencies> = {},
): Promise<VoicePlan> {
  const deps: AcousticJobDependencies = {
    createApi: overrides.createApi ?? googleApi(args.settings),
    sleep: overrides.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })),
    now: overrides.now ?? Date.now,
    findReusableAbstention: overrides.findReusableAbstention ?? findReusableAcousticAbstention,
  };
  if (args.bytes > ACOUSTIC_MAX_INPUT_BYTES) throw new AcousticAnalysisError('too_large');

  let attempts = await listAcousticAttemptsForRun(args.runId);
  const abandoned = attempts.at(-1);
  if (abandoned?.dispatch === null) {
    // Its owner lost the run before asking for permission to send, and can no longer get it.
    const refused = await refuseAcousticDispatch({
      id: abandoned.id,
      inputObject: abandoned.inputObject,
      reason: 'abandoned',
      claimToken: args.claimToken,
    });
    if (refused === 'unchanged') throw new AcousticAnalysisDeferredError('owner_changed');
    if (refused !== 'discarded') await tidy(refused, deps);
    attempts = await listAcousticAttemptsForRun(args.runId);
  }

  let last = attempts.at(-1);
  if (last) {
    if (last.audioSha256 !== args.sha256) throw new AcousticAnalysisError('input_changed');
    if (last.dispatch === 'authorized') {
      last = await waitForResult(last, args.signal, deps);
      const plan = acceptResult(last);
      if (plan) return plan;
    }
    if (last.verdict === 'cancelled') throw new AcousticAnalysisError('cancelled');
    if (last.attemptNumber >= MAX_ATTEMPTS) throw new AcousticAnalysisError('attempts_exhausted');
    if (attempts.filter((attempt) => !neverRan(attempt)).length >= MAX_PAID_LAUNCHES) {
      throw new AcousticAnalysisError(last.verdictReason ?? 'launches_exhausted');
    }
    if (
      neverRan(last) &&
      last.dispatchReason !== 'abandoned' &&
      deps.now() - last.updatedAt.getTime() < BACKOFF_MS * last.attemptNumber
    ) {
      throw new AcousticAnalysisDeferredError('backoff');
    }
  } else if (args.reuseScope) {
    const prior = await deps.findReusableAbstention({
      ...args.reuseScope,
      sha256: args.sha256,
      image: args.settings.target.image,
      workerProfile: ACOUSTIC_WORKER_PROFILE,
      excludeRunId: args.runId,
    });
    if (prior) {
      logger.info('Acoustic analysis reused prior workspace abstention without GPU launch', {
        event: 'acoustic_abstention_reused',
        runId: args.runId,
        priorRunId: prior.runId,
        priorAttemptId: prior.attemptId,
        acousticReason: prior.reason,
        acousticImage: args.settings.target.image,
        acousticWorkerProfile: ACOUSTIC_WORKER_PROFILE,
      });
      throw new AcousticAnalysisError(`abstained_${prior.reason}`);
    }
  }

  const launched = await launchAttempt(args, (last?.attemptNumber ?? 0) + 1, deps);
  const plan = acceptResult(await waitForResult(launched, args.signal, deps));
  if (plan) return plan;
  throw new AcousticAnalysisDeferredError('launch_failed');
}

/** The plan, or null when a new launch is allowed. Everything else is final. */
function acceptResult(attempt: AcousticAttempt): VoicePlan | null {
  if (attempt.verdict === 'succeeded') {
    try {
      return parseVoicePlan(attempt.plan, attempt.audioSha256);
    } catch {
      throw new AcousticAnalysisError('invalid_plan');
    }
  }
  if (attempt.verdict === 'cancelled') throw new AcousticAnalysisError('cancelled');
  if (neverRan(attempt)) return null;
  if (attempt.verdict === 'abstained') {
    throw new AcousticAnalysisError(`abstained_${attempt.verdictReason}`);
  }
  // Only a confirmed end of a task that failed without saying why justifies a second payment.
  if (
    attempt.terminal &&
    !attempt.terminal.platformSucceeded &&
    attempt.terminal.cancelled === 0 &&
    ['not_started', 'no_outcome'].includes(attempt.verdictReason ?? '')
  ) {
    return null;
  }
  throw new AcousticAnalysisError(attempt.verdictReason ?? 'unknown');
}

async function launchAttempt(
  args: AnalyzeJobVoicesArgs,
  attemptNumber: number,
  deps: AcousticJobDependencies,
): Promise<AcousticAttempt> {
  const { runId, claimToken, sha256, signal, settings } = args;
  const target: AcousticTarget = { ...settings.target, profile: ACOUSTIC_WORKER_PROFILE };
  const id = acousticAttemptId({
    runId,
    attemptNumber,
    sha256,
    image: target.image,
    profile: target.profile,
  });
  const begun = await beginAcousticAttempt({
    id,
    runId,
    claimToken,
    attemptNumber,
    target,
    audioSha256: sha256,
    inputObject: randomBytes(16).toString('hex'),
    dailyLaunchLimit: settings.dailyLaunchLimit,
  });
  if (begun.status !== 'started') throw new AcousticAnalysisDeferredError(begun.status);

  let attempt = begun.attempt;
  const dispatchToken = randomUUID();
  const request = { permitted: false };
  let launch: AcousticLaunch;
  try {
    const api = deps.createApi(target);
    const etag = await preflight(attempt, api, signal);
    const input = await uploadInput(attempt, args, api);
    attempt = await recordAcousticInput(attempt, input);
    launch = await api.runJob({
      etag,
      request: acousticRequestText(attempt),
      signal,
      authorize: async () => {
        const granted = await authorizeAcousticDispatch({ id, claimToken, dispatchToken });
        if (!granted) throw new AcousticAnalysisDeferredError('dispatch_refused');
        request.permitted = true;
      },
    });
  } catch (error) {
    if (!request.permitted) {
      await abandon(attempt, dispatchToken, error, deps);
      throw error;
    }
    launch = launchFailure(error);
    logger.warn('The acoustic Job launch has no usable answer', {
      event: 'acoustic_launch_unconfirmed',
      attemptId: id,
      launch,
    });
  }
  return recordAcousticLaunch(id, dispatchToken, launch);
}

function launchFailure(error: unknown): AcousticLaunch {
  if (!(error instanceof AcousticApiError)) return { unknown: true };
  if (error.notSent) return { notSent: true };
  return error.httpStatus !== undefined && REFUSED.has(error.httpStatus)
    ? { refused: error.httpStatus }
    : { unknown: true };
}

/** Reads only. Returns the etag that ties the launch to the definition that was compared. */
async function preflight(
  attempt: AcousticAttempt,
  api: AcousticJobApi,
  signal: AbortSignal,
): Promise<string> {
  const job = await api.getJob(signal);
  const drift = acousticJobDrift(job, attempt.target).map((name) => `job.${name}`);
  const bucket = await api.getBucket(signal);
  drift.push(...acousticBucketDrift(bucket, attempt.target).map((name) => `bucket.${name}`));
  if (drift.length > 0 || !job.etag) {
    logger.error('The acoustic Job or bucket differs from the reviewed configuration', {
      event: 'acoustic_target_drift',
      drift,
    });
    throw new AcousticAnalysisDeferredError('target_drift');
  }
  // Somebody else's execution, or one whose attempt an operator released too early.
  if (!(await api.listExecutions(signal)).every(acousticExecutionEnded)) {
    throw new AcousticAnalysisDeferredError('job_busy');
  }
  // A claim outlives a restored database: this identity has already been computed once.
  if (await api.statObject(acousticObjectName(attempt, 'claim.json'), signal)) {
    throw new AcousticAnalysisError('attempt_already_used');
  }
  return job.etag;
}

/** Stream the retained recording once and prove that the stored copy is the same bytes. */
async function uploadInput(
  attempt: AcousticAttempt,
  { storage, uri, sha256, claimToken, signal }: AnalyzeJobVoicesArgs,
  api: AcousticJobApi,
): Promise<{ bytes: number; generation: string }> {
  const name = acousticObjectName(attempt, attempt.inputObject);
  const content = createHash('sha256');
  const checksum = createHash('md5'); // Only to compare with the checksum that GCS reports.
  const seen = { bytes: 0, complete: false, tooLarge: false };
  const source = await storage.getStream(uri, signal);
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      seen.bytes += chunk.length;
      if (seen.bytes > ACOUSTIC_MAX_INPUT_BYTES) {
        seen.tooLarge = true;
        callback(new Error('The recording is larger than the acoustic input limit.'));
        return;
      }
      content.update(chunk);
      checksum.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      seen.complete = true;
      callback();
    },
  });
  // A read failure destroys the meter, which fails the upload below.
  pipeline(source, meter, { signal }).catch(() => undefined);
  try {
    // Asked as late as possible: the preflight and opening the source can outlive the lease.
    if (!(await markAcousticUploadStarted(attempt, claimToken))) {
      throw new AcousticAnalysisDeferredError('upload_refused');
    }
    await api.createObject(name, meter, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (seen.tooLarge) throw new AcousticAnalysisError('too_large');
    // A lost answer is settled by reading the object back.
    if (!(error instanceof AcousticApiError) || !seen.complete) throw error;
  } finally {
    source.destroy();
    meter.destroy();
  }
  if (!seen.complete) throw new AcousticAnalysisDeferredError('upload_incomplete');
  if (content.digest('hex') !== sha256) throw new AcousticAnalysisError('audio_mismatch');
  const stored = await api.statObject(name, signal);
  if (!stored || stored.size !== seen.bytes || stored.md5 !== checksum.digest('base64')) {
    throw new AcousticAnalysisDeferredError('upload_unconfirmed');
  }
  return { bytes: stored.size, generation: stored.generation };
}

/** The launch request was not sent by this process, and now never will be. */
async function abandon(
  attempt: AcousticAttempt,
  dispatchToken: string,
  error: unknown,
  deps: AcousticJobDependencies,
): Promise<void> {
  const reason =
    error instanceof AcousticAnalysisError || error instanceof AcousticAnalysisDeferredError
      ? error.reason
      : error instanceof AcousticApiError
        ? error.message
        : 'interrupted';
  try {
    const refused = await refuseAcousticDispatch({
      id: attempt.id,
      inputObject: attempt.inputObject,
      reason,
    });
    if (refused === 'discarded') return;
    // Permission was granted, perhaps with a lost answer, but the request was not sent.
    const closed =
      refused === 'unchanged'
        ? await recordAcousticLaunch(attempt.id, dispatchToken, { notSent: true })
        : refused;
    await tidy(closed, deps);
  } catch (cleanupError) {
    logger.warn('An unsent acoustic attempt was not closed', {
      event: 'acoustic_abandon_failed',
      attemptId: attempt.id,
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  }
}

/** Look until there is a result. Running out of time decides nothing and frees nothing. */
async function waitForResult(
  started: AcousticAttempt,
  signal: AbortSignal,
  deps: AcousticJobDependencies,
): Promise<AcousticAttempt> {
  let attempt = started;
  const deadline = deps.now() + WAIT_MS;
  while (!attempt.verdict && !neverRan(attempt)) {
    try {
      const api = deps.createApi(attempt.target);
      attempt = await observe(attempt, api, signal);
      // The task has ended, so the audio copy goes now, whether or not its result can be read.
      if (attempt.terminal) attempt = await tidy(attempt, deps);
      attempt = await readVerdict(attempt, api, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof AcousticApiError)) throw error;
    }
    if (attempt.verdict) break;
    const dispatchedAt = attempt.dispatchedAt?.getTime() ?? 0;
    if (deps.now() - dispatchedAt > OVERDUE_MS) throw new AcousticAnalysisError('unresolved');
    if (deps.now() >= deadline) throw new AcousticAnalysisDeferredError('still_running');
    await deps.sleep(POLL_MS, signal);
  }
  return tidy(attempt, deps);
}

/**
 * Find the execution and its confirmed end. It records what was seen and changes nothing in the
 * cloud. Reading the result is a separate step, because the slot and the audio copy depend only
 * on the end.
 */
async function observe(
  attempt: AcousticAttempt,
  api: AcousticJobApi,
  signal?: AbortSignal,
): Promise<AcousticAttempt> {
  let current = attempt;
  if (current.dispatch !== 'authorized' || current.terminal) return current;
  // Released by a definite refusal or by an operator: there is nothing to look for.
  if (current.slotReleasedAt) return current;
  if (!current.executionName) {
    const found = await findExecution(current, api, signal);
    if (!found) return current;
    current = await bindAcousticExecution(current.id, {
      name: found.name,
      drift: acousticExecutionDrift(found, current),
    });
  }
  if (!current.executionName) return current;
  const seen = await api.getExecution(current.executionName, signal);
  if (!acousticExecutionEnded(seen)) return current;
  // A second look by another method: exactly one execution may carry this request.
  const request = acousticRequestText(current);
  const same = (await api.listExecutions(signal)).filter((execution) =>
    carriesAcousticRequest(execution, request),
  );
  if (same.length !== 1) return current;
  return recordAcousticTerminal(current.id, acousticTerminal(seen));
}

/** Judge the result files of an ended execution. A read error decides nothing. */
async function readVerdict(
  attempt: AcousticAttempt,
  api: AcousticJobApi,
  signal?: AbortSignal,
): Promise<AcousticAttempt> {
  if (!attempt.terminal || attempt.verdict) return attempt;
  const claim = await api.readObject(acousticObjectName(attempt, 'claim.json'), signal);
  const outcome = await api.readObject(acousticObjectName(attempt, 'outcome.json'), signal);
  return recordAcousticVerdict(attempt.id, judgeAcousticResult(attempt, { claim, outcome }));
}

/** Find the one execution that carries our exact request. Never guess by age. */
async function findExecution(
  attempt: AcousticAttempt,
  api: AcousticJobApi,
  signal?: AbortSignal,
): Promise<AcousticExecution | null> {
  const launch = attempt.launch && 'operation' in attempt.launch ? attempt.launch : null;
  let name = launch?.execution ?? null;
  if (!name && launch?.operation) {
    try {
      ({ execution: name } = await api.getOperation(launch.operation, signal));
    } catch (error) {
      // The list below may still hold the exact request.
      if (!(error instanceof AcousticApiError)) throw error;
    }
  }
  const candidates = name
    ? [await api.getExecution(name, signal)]
    : await api.listExecutions(signal);
  const request = acousticRequestText(attempt);
  const matches = candidates.filter((execution) => carriesAcousticRequest(execution, request));
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** Remove the cloud copy now if possible. The reconciler repeats it. */
async function tidy(
  attempt: AcousticAttempt,
  deps: AcousticJobDependencies,
): Promise<AcousticAttempt> {
  try {
    return await removeInput(attempt, deps.createApi(attempt.target));
  } catch (error) {
    logger.warn('The acoustic input copy was not removed yet', {
      event: 'acoustic_input_cleanup_failed',
      attemptId: attempt.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return attempt;
  }
}

/** Delete exactly the generation this attempt uploaded, and confirm that it is gone. */
async function removeInput(
  attempt: AcousticAttempt,
  api: AcousticJobApi,
): Promise<AcousticAttempt> {
  if (!attempt.slotReleasedAt || !attempt.uploadStartedAt || attempt.inputRemovedAt) return attempt;
  const name = acousticObjectName(attempt, attempt.inputObject);
  let generation = attempt.inputGeneration;
  if (!generation) {
    // An interrupted upload may still land. An empty object at its create-only path makes storage
    // refuse it; that object holds no audio, and the bucket lifecycle rule removes it.
    try {
      await api.createObject(name);
    } catch (error) {
      if (!(error instanceof AcousticApiError)) throw error;
    }
    const found = await api.statObject(name);
    if (!found) throw new AcousticApiError('confirm input cleanup');
    generation = found.size > 0 ? found.generation : null;
  }
  if (generation) {
    await api.deleteObject(name, generation);
    if ((await api.statObject(name))?.generation === generation) {
      throw new AcousticApiError('confirm input cleanup');
    }
  }
  return recordAcousticInputRemoved(attempt.id);
}

/**
 * Settle attempts that no delivery is waiting for: stop those whose run is finished or deleted,
 * confirm the end of an execution, and remove audio copies. Losing a lease is not a reason to
 * stop paid work, so attempts of active runs are only observed. Afterwards the speech metadata of
 * finished runs is removed.
 */
export async function reconcileAcousticAttempts(
  params: { settings: AcousticJobSettings; limit: number },
  overrides: Partial<Pick<AcousticJobDependencies, 'createApi' | 'now'>> = {},
): Promise<void> {
  const createApi = overrides.createApi ?? googleApi(params.settings);
  const now = overrides.now ?? Date.now;
  for (const { attempt, runActive } of await listOpenAcousticAttempts(params.limit)) {
    try {
      await settle(attempt, runActive, createApi(attempt.target), now);
    } catch (error) {
      logger.warn('An acoustic attempt could not be reconciled', {
        event: 'acoustic_reconcile_failed',
        attemptId: attempt.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await purgeFinishedAcousticMetadata();
}

async function settle(
  open: AcousticAttempt,
  runActive: boolean,
  api: AcousticJobApi,
  now: () => number,
): Promise<void> {
  let attempt = open;
  if (!runActive && !attempt.slotReleasedAt && !attempt.verdict) {
    attempt = (await cancelAcousticAttempt(attempt.id, 'run_finished')) ?? attempt;
  }
  if (attempt.dispatch === null) return; // Its owner is still preparing it.
  try {
    attempt = await observe(attempt, api);
    if (attempt.verdict === 'cancelled' && !attempt.slotReleasedAt && attempt.executionName) {
      // A request, not an end: the slot stays taken until a later observation confirms it.
      await api.cancelExecution(attempt.executionName);
    }
  } finally {
    if (!attempt.slotReleasedAt && now() - (attempt.dispatchedAt?.getTime() ?? 0) > OVERDUE_MS) {
      logger.error('An unresolved acoustic launch blocks the GPU slot', {
        event: 'acoustic_slot_unresolved',
        attemptId: attempt.id,
        runId: attempt.runId,
        execution: attempt.executionName,
      });
    }
  }
  // Independent steps: a failure of one must neither stop nor hide the other.
  try {
    attempt = await removeInput(attempt, api);
  } catch (error) {
    logger.error('The acoustic input copy still exists in the cloud', {
      event: 'acoustic_input_cleanup_failed',
      attemptId: attempt.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  try {
    await readVerdict(attempt, api);
  } catch (error) {
    // Nothing can use the result of a finished run any more. Without a verdict its audio hash would
    // be kept for as long as the result stays unreadable. An active run keeps waiting for it.
    if (!runActive && error instanceof AcousticApiError) {
      await recordAcousticVerdict(attempt.id, { state: 'lost', reason: 'result_unreadable' });
    }
    throw error;
  }
}
