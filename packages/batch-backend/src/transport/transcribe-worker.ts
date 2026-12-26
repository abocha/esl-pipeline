// packages/batch-backend/src/transport/transcribe-worker.ts
// Worker entrypoint wiring BullMQ to the transcription processor.
import { fileURLToPath } from 'node:url';

import { reconcileAcousticAttempts } from '../application/acoustic-job-analysis.js';
import { processTranscribeJob } from '../application/process-transcribe-job.js';
import { reconcileTranscriptionDelivery } from '../application/reconcile-transcription-delivery.js';
import { reconcileUploadCandidates } from '../application/reconcile-upload-candidates.js';
import { sweepRecordingAudio } from '../application/sweep-recording-audio.js';
import { validateTranscriptionConfig } from '../application/validate-transcription-config.js';
import { loadBatchBackendEnv } from '../bootstrap/env.js';
import { loadConfig } from '../config/env.js';
import { checkAcousticIdentity } from '../infrastructure/acoustic-job-api.js';
import { runMigrationsIfConfigured } from '../infrastructure/migrations.js';
import { enableRedisRecordingEventBridge } from '../infrastructure/recording-event-redis-bridge.js';
import { createTranscribeWorker } from '../infrastructure/transcribe-queue.js';
import { reportWorkerReady } from '../infrastructure/worker-readiness.js';

async function getLogger() {
  const { logger } = await import('../infrastructure/logger.js');
  return logger;
}

export async function startTranscribeWorker(): Promise<void> {
  loadBatchBackendEnv(import.meta.url, 'batch-backend-transcribe-worker');
  const config = loadConfig();
  const logger = await getLogger();
  logger.info('Startup configuration resolved', {
    event: 'startup_configuration',
    service: 'transcribe-worker',
    pgEnabled: config.pg.enabled,
    autoMigrateOnBoot: config.pg.autoMigrateOnBoot,
    poolMax: config.pg.poolMax,
    idleTimeoutMs: config.pg.idleTimeoutMs,
    connectionTimeoutMs: config.pg.connectionTimeoutMs,
    sttStoreRawResponse: config.stt.storeRawResponse,
    acousticBackend: config.stt.acousticBackend ?? null,
    acousticJobConfigured: Boolean(config.stt.acousticJob),
    recordingAudioCleanupEnabled: config.recordings.audioCleanupEnabled,
    recordingAudioRecoveryTtlDays: config.recordings.audioRecoveryTtlDays,
  });
  await runMigrationsIfConfigured();
  await validateTranscriptionConfig();
  await enableRedisRecordingEventBridge();
  await reconcileTranscriptionDelivery({ limit: config.transcription.reconciliationBatchSize });
  await reconcileUploadCandidates({ limit: config.transcription.reconciliationBatchSize });
  let cleanupRunning = false;
  const runRecordingAudioCleanup = async () => {
    if (cleanupRunning || !config.recordings.audioCleanupEnabled) return;
    cleanupRunning = true;
    try {
      await sweepRecordingAudio({
        enabled: true,
        recoveryTtlDays: config.recordings.audioRecoveryTtlDays,
        limit: config.transcription.reconciliationBatchSize,
      });
    } catch (error) {
      logger.error(error as Error, {
        component: 'transcribe-worker',
        message: 'Recording audio cleanup sweep failed',
      });
    } finally {
      cleanupRunning = false;
    }
  };
  await runRecordingAudioCleanup();
  if (config.stt.acousticJob) {
    const { credentialsFile, target } = config.stt.acousticJob;
    // Later failures only say that there is no token. Other recordings do not need this identity,
    // so a problem is reported and does not stop the worker.
    try {
      await checkAcousticIdentity(credentialsFile, target.project);
      logger.info('Acoustic Job identity files are valid', { event: 'acoustic_identity_ready' });
    } catch (error) {
      logger.error('Acoustic Job identity files are not usable', {
        event: 'acoustic_identity_invalid',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  let acousticRunning = false;
  // Runs whenever the Job is configured, also after the backend is deselected, so that a rollback
  // still confirms running executions and removes audio copies.
  const runAcousticReconciliation = async () => {
    const settings = config.stt.acousticJob;
    if (acousticRunning || !settings) return;
    acousticRunning = true;
    try {
      await reconcileAcousticAttempts({
        settings,
        limit: config.transcription.reconciliationBatchSize,
      });
    } catch (error) {
      logger.error(error as Error, {
        component: 'transcribe-worker',
        message: 'Acoustic attempt reconciliation failed',
      });
    } finally {
      acousticRunning = false;
    }
  };
  // Not awaited: a slow cloud answer must not delay the start of the worker.
  void runAcousticReconciliation();
  const reconciliationTimer = setInterval(() => {
    void reconcileTranscriptionDelivery({
      limit: config.transcription.reconciliationBatchSize,
    }).catch((error) => {
      logger.error(error as Error, {
        component: 'transcribe-worker',
        message: 'Transcription delivery reconciliation failed',
      });
    });
    void reconcileUploadCandidates({ limit: config.transcription.reconciliationBatchSize }).catch(
      (error) => {
        logger.error(error as Error, {
          component: 'transcribe-worker',
          message: 'Recording upload candidate reconciliation failed',
        });
      },
    );
    void runRecordingAudioCleanup();
    void runAcousticReconciliation();
  }, config.transcription.reconciliationIntervalMs);
  reconciliationTimer.unref();
  const worker = createTranscribeWorker(async (bullJob) => {
    await processTranscribeJob(bullJob.data);
  });

  worker.on('error', (err: Error) => {
    logger.error(err, {
      component: 'transcribe-worker',
      message: 'Unhandled BullMQ transcribe worker error',
    });
  });

  const shutdown = async (signal: string) => {
    logger.info(`Shutting down transcribe worker (${signal})`, {
      component: 'transcribe-worker',
    });
    try {
      clearInterval(reconciliationTimer);
      await worker.close();
      logger.info('Transcribe worker closed cleanly', { component: 'transcribe-worker' });
      process.exit(0);
    } catch (error) {
      logger.error(error as Error, {
        component: 'transcribe-worker',
        message: 'Error during transcribe worker shutdown',
      });
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await reportWorkerReady(worker, 'transcribe-worker', logger);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void startTranscribeWorker().catch((error) => {
    void (async () => {
      try {
        const logger = await getLogger();
        logger.error(error as Error, {
          component: 'transcribe-worker',
          message: 'Failed to start transcribe worker',
        });
      } catch {
        console.error(error instanceof Error ? error.message : String(error));
      }
      process.exit(1);
    })();
  });
}
