import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { RecordingErrorCode } from '@esl-pipeline/contracts';

import type {
  AcousticAttempt,
  AcousticTarget,
  AcousticTerminal,
  AcousticVerdict,
} from '../domain/acoustic-attempt-repository.js';
import { ACOUSTIC_ABSTENTION_REASONS } from '../domain/acoustic-job-profile.js';
import {
  ACOUSTIC_BUCKET_ENV,
  ACOUSTIC_REQUEST_ENV,
  type AcousticExecution,
  type AcousticJobResource,
  type AcousticTask,
} from '../infrastructure/acoustic-job-api.js';
import { parseVoicePlan } from '../infrastructure/voice-lab.js';

/**
 * What the reviewed worker image and its Job, bucket and result files must look like. Ported
 * unchanged in meaning from the v3 caller that passed the supervised pilot.
 */
const CLAIM_SCHEMA = 'esl-acoustic-claim-v2';
const OUTCOME_SCHEMA = 'esl-acoustic-outcome-v2';
export const ACOUSTIC_MAX_INPUT_BYTES = 512 * 1024 * 1024;
const ACOUSTIC_MAX_INPUT_SECONDS = 90 * 60;

const TASK_TIMEOUT = '300s';
const LIMITS = { cpu: '4', memory: '16Gi', 'nvidia.com/gpu': '1' };
const ABSTAINED = new Set<string>(ACOUSTIC_ABSTENTION_REASONS);
const WORKER_FAILURES = new Set([
  'input_mismatch',
  'too_long',
  'decode_failed',
  'processing_failed',
]);
const TIMINGS = ['import_s', 'download_s', 'process_s', 'server_s'];

/** A prepared recording that the worker image would refuse, or null. Unknown length passes. */
export function acousticInputProblem(media: {
  bytes: number;
  durationSeconds: number | null;
}): { status: 400 | 413; code: RecordingErrorCode; message: string } | null {
  if (media.bytes > ACOUSTIC_MAX_INPUT_BYTES) {
    return {
      status: 413,
      code: 'voice_analysis_file_too_large',
      message: 'The lesson audio is larger than 512 MiB, the limit for voice separation.',
    };
  }
  if (media.durationSeconds !== null && media.durationSeconds > ACOUSTIC_MAX_INPUT_SECONDS) {
    return {
      status: 400,
      code: 'voice_analysis_recording_too_long',
      message: 'The recording is longer than 90 minutes, the limit for voice separation.',
    };
  }
  return null;
}

/** The same run, attempt number, audio and image always give the same cloud paths. */
export function acousticAttemptId(params: {
  runId: string;
  attemptNumber: number;
  sha256: string;
  image: string;
  profile: string;
}): string {
  const { runId, attemptNumber, sha256, image, profile } = params;
  return createHash('sha256')
    .update(JSON.stringify([runId, attemptNumber, sha256, image, profile]))
    .digest('hex')
    .slice(0, 40);
}

export const acousticObjectName = (attempt: Pick<AcousticAttempt, 'id'>, name: string) =>
  `attempts/${attempt.id}/${name}`;

/** The exact text sent as an override. The worker echoes it in its claim and outcome. */
export function acousticRequestText(attempt: AcousticAttempt): string {
  return JSON.stringify({
    attemptId: attempt.id,
    profile: attempt.target.profile,
    image: attempt.target.image,
    sha256: attempt.audioSha256,
    size: attempt.audioBytes,
    input: acousticObjectName(attempt, attempt.inputObject),
    generation: attempt.inputGeneration,
  });
}

const failedChecks = (checks: Record<string, boolean>) =>
  Object.keys(checks).filter((name) => !checks[name]);
const present = (value: unknown) =>
  Boolean(value) && (typeof value !== 'object' || Object.keys(value as object).length > 0);
/** Fail closed on settings nobody reviewed: command, mounts, volumes, network, probes, holds. */
const unexpected = (value: object | undefined, known: string[]) =>
  Object.entries(value ?? {})
    .filter(([name, setting]) => !known.includes(name) && present(setting))
    .map(([name]) => name);

function taskDrift(
  spec: { taskCount?: number; parallelism?: number; task?: AcousticTask },
  target: AcousticTarget,
  env: Record<string, string>,
): string[] {
  const { taskCount, parallelism, task } = spec;
  const container = task?.containers?.[0];
  const variables = container?.env ?? [];
  return [
    ...failedChecks({
      taskCount: taskCount === 1,
      parallelism: parallelism === 1,
      // Absent means the documented default of 3 retries.
      maxRetries: task?.maxRetries === 0,
      timeout: task?.timeout === TASK_TIMEOUT,
      serviceAccount: task?.serviceAccount === target.serviceAccount,
      gpu:
        task?.nodeSelector?.accelerator === 'nvidia-l4' &&
        task?.gpuZonalRedundancyDisabled === true,
      executionEnvironment:
        task?.executionEnvironment === undefined ||
        task.executionEnvironment === 'EXECUTION_ENVIRONMENT_GEN2',
      containers: task?.containers?.length === 1,
      image: container?.image === target.image,
      limits: isDeepStrictEqual({ ...container?.resources?.limits }, LIMITS),
      env:
        variables.length === Object.keys(env).length &&
        isDeepStrictEqual(
          Object.fromEntries(variables.map((item) => [item.name, item.value])),
          env,
        ),
    }),
    ...unexpected(task, [
      'containers',
      'maxRetries',
      'timeout',
      'serviceAccount',
      'nodeSelector',
      'gpuZonalRedundancyDisabled',
      'executionEnvironment',
    ]),
    ...unexpected(container, ['name', 'image', 'env', 'resources']),
  ];
}

export function acousticJobDrift(job: AcousticJobResource, target: AcousticTarget): string[] {
  return [
    ...failedChecks({
      etag: typeof job.etag === 'string' && job.etag.length > 0,
      reconciling: !job.reconciling,
      ready: job.terminalCondition?.state === 'CONDITION_SUCCEEDED',
      generation: Boolean(job.generation) && job.generation === job.observedGeneration,
    }),
    ...taskDrift(
      {
        taskCount: job.template?.taskCount,
        parallelism: job.template?.parallelism,
        task: job.template?.template,
      },
      target,
      { [ACOUSTIC_BUCKET_ENV]: target.bucket },
    ),
  ];
}

/** Compares the execution with the reviewed task plus exactly our request. */
export function acousticExecutionDrift(
  execution: AcousticExecution,
  attempt: AcousticAttempt,
): string[] {
  const { taskCount, parallelism, template } = execution;
  return taskDrift({ taskCount, parallelism, task: template }, attempt.target, {
    [ACOUSTIC_BUCKET_ENV]: attempt.target.bucket,
    [ACOUSTIC_REQUEST_ENV]: acousticRequestText(attempt),
  });
}

export function acousticBucketDrift(
  bucket: Record<string, unknown>,
  target: AcousticTarget,
): string[] {
  const settings = bucket as {
    name?: string;
    projectNumber?: string;
    location?: string;
    iamConfiguration?: {
      publicAccessPrevention?: string;
      uniformBucketLevelAccess?: { enabled?: boolean };
    };
    versioning?: { enabled?: boolean };
    softDeletePolicy?: { retentionDurationSeconds?: string | number };
    lifecycle?: { rule?: unknown };
  };
  const access = settings.iamConfiguration;
  return [
    ...failedChecks({
      name: settings.name === target.bucket,
      projectNumber: settings.projectNumber === target.projectNumber,
      location: settings.location === target.region.toUpperCase(),
      publicAccess: access?.publicAccessPrevention === 'enforced',
      uniformAccess: access?.uniformBucketLevelAccess?.enabled === true,
      versioning: !settings.versioning?.enabled,
      // An absent value is unknown, not zero.
      softDelete: String(settings.softDeletePolicy?.retentionDurationSeconds) === '0',
      // Exactly one rule without filters, so it covers every object an attempt can create.
      lifecycle: isDeepStrictEqual(settings.lifecycle?.rule, [
        { action: { type: 'Delete' }, condition: { age: 1 } },
      ]),
    }),
    ...unexpected(bucket, [
      'kind',
      'selfLink',
      'id',
      'name',
      'projectNumber',
      'generation',
      'metageneration',
      'location',
      'locationType',
      'storageClass',
      'etag',
      'timeCreated',
      'updated',
      'lifecycle',
      'versioning',
      'softDeletePolicy',
      'iamConfiguration',
      'satisfiesPZS',
      'satisfiesPZI',
    ]),
  ];
}

export const carriesAcousticRequest = (execution: AcousticExecution, request: string) =>
  (execution.template?.containers?.[0]?.env ?? []).some(
    (item) => item.name === ACOUSTIC_REQUEST_ENV && item.value === request,
  );

const completion = (execution: AcousticExecution) =>
  execution.conditions?.find((item) => item.type === 'Completed')?.state;

/** Nothing is running any more. Says nothing about success. */
export const acousticExecutionEnded = (execution: AcousticExecution) =>
  Boolean(execution.completionTime) &&
  !execution.runningCount &&
  ['CONDITION_SUCCEEDED', 'CONDITION_FAILED'].includes(completion(execution) ?? '');

/** Call only for an ended execution. The API omits counters that are zero. */
export function acousticTerminal(execution: AcousticExecution): AcousticTerminal {
  const succeeded = execution.succeededCount ?? 0;
  const failed = execution.failedCount ?? 0;
  const cancelled = execution.cancelledCount ?? 0;
  const retried = execution.retriedCount ?? 0;
  return {
    platformSucceeded:
      completion(execution) === 'CONDITION_SUCCEEDED' &&
      succeeded === 1 &&
      failed + cancelled + retried === 0,
    succeeded,
    failed,
    cancelled,
    retried,
    createTime: execution.createTime,
    startTime: execution.startTime,
    completionTime: execution.completionTime,
  };
}

function readObject(bytes: Buffer): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (value && typeof value === 'object') return value as Record<string, unknown>;
  } catch {
    // An unreadable file matches no expected identity.
  }
  return {};
}

/** Call only after the bound execution is confirmed terminal, so an absent file is final. */
export function judgeAcousticResult(
  attempt: AcousticAttempt,
  files: { claim: Buffer | null; outcome: Buffer | null },
): AcousticVerdict {
  const fail = (reason: string): AcousticVerdict => ({ state: 'failed', reason });
  const platformSucceeded = attempt.terminal?.platformSucceeded === true;
  if (attempt.executionDrift.length > 0) return fail('execution_drift');
  // A successful task always leaves a claim. Then only the one-day lifecycle rule removes it.
  if (!files.claim) return fail(platformSucceeded ? 'result_expired' : 'not_started');
  const request = acousticRequestText(attempt);
  const claim = readObject(files.claim);
  if (
    claim.schema !== CLAIM_SCHEMA ||
    claim.request !== request ||
    !claim.token ||
    claim.execution !== attempt.executionName?.split('/').at(-1)
  ) {
    return fail('claim_mismatch');
  }
  if (!files.outcome) return { state: 'lost', reason: 'no_outcome' };
  const outcome = readObject(files.outcome);
  if (
    outcome.schema !== OUTCOME_SCHEMA ||
    outcome.request !== request ||
    outcome.claimToken !== claim.token
  ) {
    return fail('outcome_mismatch');
  }
  const reason = typeof outcome.reason === 'string' ? outcome.reason : '';
  // The worker exits with an error after a typed failure, so its reason comes first.
  if (outcome.status === 'failed') return fail(WORKER_FAILURES.has(reason) ? reason : 'unknown');
  // A process can write a valid outcome and still crash. Then nothing in it is accepted.
  if (!platformSucceeded) return fail('execution_failed');
  if (outcome.status === 'abstained' && ABSTAINED.has(reason)) {
    return { state: 'abstained', reason };
  }
  const plan = outcome.plan as { unknown?: unknown } | undefined;
  if (outcome.status !== 'succeeded' || !Array.isArray(plan?.unknown)) {
    return fail('invalid_outcome');
  }
  const timings = (outcome.timings ?? {}) as Record<string, unknown>;
  try {
    return {
      state: 'succeeded',
      plan: parseVoicePlan(plan, attempt.audioSha256),
      timings: Object.fromEntries(
        TIMINGS.map((name) => [name, timings[name]] as const).filter(
          (entry): entry is [string, number] => Number.isFinite(entry[1]),
        ),
      ),
    };
  } catch {
    return fail('invalid_plan');
  }
}
