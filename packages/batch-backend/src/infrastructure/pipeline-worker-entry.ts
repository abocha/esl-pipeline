import { PipelineError } from '@esl-pipeline/contracts';

import { type BatchBackendConfig, loadConfig } from '../config/env.js';
import { getFfmpegSemaphore } from './ffmpeg-semaphore.js';
import { logger as rootLogger } from './logger.js';
import {
  getPipeline,
  type RunAssignmentPayload,
  type RunRerunAssignmentPayload,
} from './orchestrator-service.js';
import { applyUserSettingsToEnv } from './pipeline-worker-env.js';
import { buildNewAssignmentFlags, buildRerunFlags } from './pipeline-worker-flags.js';
import { toWorkerV2FailureError } from './pipeline-worker-v2.js';

type WorkerExecutionMode = 'new_assignment' | 'rerun';

interface WorkerRunMessage {
  type: 'run';
  executionMode?: WorkerExecutionMode;
  payload: RunAssignmentPayload | RunRerunAssignmentPayload;
  runId: string;
}

interface WorkerAbortMessage {
  type: 'abort';
  reason?: string;
}

type WorkerMessage = WorkerRunMessage | WorkerAbortMessage;

let currentAbortController: AbortController | null = null;

interface PipelineRunResult {
  manifestPath?: string;
  htmlUrl?: string;
}

function isPipelineCancelledErrorLike(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === 'PipelineCancelledError' ||
    error.message.toLowerCase() === 'cancelled' ||
    error.message.toLowerCase().startsWith('cancelled:')
  );
}

async function executePipeline(
  payload: RunAssignmentPayload | RunRerunAssignmentPayload,
  executionMode: WorkerExecutionMode,
  runId: string,
  config: BatchBackendConfig,
  signal?: AbortSignal,
) {
  const log = rootLogger.child({ jobId: payload.jobId, runId, component: 'pipeline-worker' });
  const pipeline = getPipeline(config);

  // Initialize FFmpeg semaphore with configured limit
  const ffmpegSemaphore = getFfmpegSemaphore(config.worker.maxConcurrentFfmpeg);

  const requiresTtsSemaphore =
    executionMode === 'rerun'
      ? !((payload as RunRerunAssignmentPayload).republishOnly ?? false)
      : Boolean((payload as RunAssignmentPayload).withTts);

  // Acquire semaphore before TTS operations if TTS is enabled
  let semaphoreAcquired = false;
  const operationId = `job-${payload.jobId}-${runId}`;

  if (requiresTtsSemaphore) {
    await ffmpegSemaphore.acquire(operationId);
    semaphoreAcquired = true;
    log.debug('Acquired FFmpeg semaphore', { operationId });
  }

  try {
    const started = Date.now();
    const result =
      executionMode === 'rerun'
        ? await runRerunPipeline(
            pipeline,
            payload as RunRerunAssignmentPayload,
            config.worker.ttsCacheDir,
            signal,
          )
        : await runAssignmentPipeline(
            pipeline,
            payload as RunAssignmentPayload,
            config.worker.ttsCacheDir,
            signal,
          );
    const duration = Date.now() - started;

    log.info('Assignment pipeline succeeded (worker)', {
      manifestPath: result.manifestPath,
      durationMs: duration,
    });

    return {
      manifestPath: result.manifestPath,
      htmlUrl: result.htmlUrl,
    };
  } finally {
    // Release semaphore after TTS operations complete
    if (semaphoreAcquired) {
      await ffmpegSemaphore.release(operationId);
      log.debug('Released FFmpeg semaphore', { operationId });
    }
  }
}

async function runAssignmentPipeline(
  pipeline: ReturnType<typeof getPipeline>,
  payload: RunAssignmentPayload,
  ttsOutDir: string,
  signal?: AbortSignal,
): Promise<PipelineRunResult> {
  const flags = buildNewAssignmentFlags(payload, ttsOutDir);
  const attempt = payload.shareAttempt;
  const htmlPublicationCheckpoint = attempt
    ? async (contentHash: string, proposedShareToken?: string) => {
        const { advanceShareAttempt } = await import('../domain/job-repository.js');
        return advanceShareAttempt(
          { id: payload.jobId, attempt, contentHash },
          'authorized',
          proposedShareToken,
        );
      }
    : undefined;

  const result = await pipeline.executeNewAssignmentV2(
    { assignment: flags },
    { dependencies: { signal, htmlPublicationCheckpoint } },
  );
  if (!result.ok) {
    throw toWorkerV2FailureError(result.error, 'orchestrator v2 newAssignment failed');
  }
  return result.data ?? {};
}

async function runRerunPipeline(
  pipeline: ReturnType<typeof getPipeline>,
  payload: RunRerunAssignmentPayload,
  ttsOutDir: string,
  signal?: AbortSignal,
): Promise<PipelineRunResult> {
  const flags = buildRerunFlags(payload, ttsOutDir);

  const result = await (
    pipeline as {
      executeRerunAssignmentV2: (...args: unknown[]) => Promise<{
        ok: boolean;
        data?: PipelineRunResult;
        error?: {
          message?: string;
          code?: string;
          causeName?: string;
          category?: string;
          stage?: string;
          retryable?: boolean;
        };
      }>;
    }
  ).executeRerunAssignmentV2({ assignment: flags }, { dependencies: { signal } });
  if (!result.ok) {
    throw toWorkerV2FailureError(result.error, 'orchestrator v2 rerunAssignment failed');
  }
  return result.data ?? {};
}

async function main() {
  if (!process.send) {
    console.error('This script must be run as a child process with IPC channel open.');
    process.exit(1);
  }

  process.on('disconnect', () => {
    console.log('Parent process disconnected; exiting worker.');
    process.exit(0);
  });

  process.on('message', async (msg: WorkerMessage) => {
    if (msg.type === 'abort') {
      currentAbortController?.abort(msg.reason);
      return;
    }
    if (msg.type !== 'run') {
      return;
    }

    const { payload, runId } = msg;
    const executionMode: WorkerExecutionMode =
      msg.executionMode === 'rerun' ? 'rerun' : 'new_assignment';
    const log = rootLogger.child({ jobId: payload.jobId, runId, component: 'pipeline-worker' });
    const config = loadConfig();
    const abortController = new AbortController();
    currentAbortController = abortController;
    const heartbeat =
      'shareAttempt' in payload && payload.shareAttempt
        ? setInterval(() => process.send?.({ type: 'heartbeat' }), 15_000)
        : undefined;

    // Apply user settings overrides
    if (payload.settings?.elevenLabsApiKey) {
      config.orchestrator.elevenLabsApiKey = payload.settings.elevenLabsApiKey;
    }

    applyUserSettingsToEnv(payload.settings, config.orchestrator.elevenLabsApiKey);

    try {
      const result = await executePipeline(
        payload,
        executionMode,
        runId,
        config,
        abortController.signal,
      );
      process.send!({ type: 'success', result }, (error: Error | null) =>
        process.exit(error ? 1 : 0),
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      const errorStack = error instanceof Error ? error.stack : undefined;
      const errorName = error instanceof Error ? error.name : 'UnknownError';

      // Enhanced logging for PipelineError
      if (error instanceof PipelineError) {
        log.error(`[Worker] PipelineError: ${errorMessage}`, {
          name: errorName,
          stack: errorStack,
        });
      } else if (isPipelineCancelledErrorLike(error)) {
        log.warn('[Worker] Pipeline cancelled', {
          name: errorName,
          message: errorMessage,
        });
      } else {
        log.error(`[Worker] Unhandled error: ${errorMessage}`, { error: error });
      }

      process.send!(
        {
          type: 'error',
          error: {
            message: errorMessage,
            stack: errorStack,
            name: errorName,
          },
        },
        () => process.exit(1),
      );
    } finally {
      clearInterval(heartbeat);
      currentAbortController = null;
    }
  });
}

main().catch((error) => {
  console.error('Worker main failed', error);
  process.exit(1);
});
