// packages/batch-backend/src/transport/worker-runner.ts
// Worker entrypoint wiring BullMQ to our processQueueJob application service.
// Usage (after build):
//   node dist/transport/worker-runner.js
//
// The worker:
// - Listens to the configured BullMQ queue.
// - For each message, forwards the full queue payload to processQueueJob.
// - Logs lifecycle events and shuts down gracefully on SIGINT/SIGTERM.
import { fileURLToPath } from 'node:url';

import { startCalendarDispatcher } from '../application/calendar-dispatcher.js';
import { startHomeworkEmailDispatcher } from '../application/homework-email-dispatcher.js';
import { processQueueJob } from '../application/process-queue-job.js';
import { reconcileExpiredShareAttempts } from '../application/reconcile-share-publication.js';
import { loadBatchBackendEnv } from '../bootstrap/env.js';
import { loadConfig } from '../config/env.js';
import { deleteExpiredPairings } from '../domain/portal-access.js';
import { enableRedisJobEventBridge } from '../infrastructure/job-event-redis-bridge.js';
import { runMigrationsIfConfigured } from '../infrastructure/migrations.js';
import { createJobWorker } from '../infrastructure/queue-bullmq.js';
import { reportWorkerReady } from '../infrastructure/worker-readiness.js';

const SWEEP_INTERVAL_MS = 30_000;

async function getLogger() {
  const { logger } = await import('../infrastructure/logger.js');
  return logger;
}

// startWorker.declaration()
export async function startWorker(): Promise<void> {
  loadBatchBackendEnv(import.meta.url, 'batch-backend-worker-runner');
  const config = loadConfig();
  const logger = await getLogger();
  logger.info('Startup configuration resolved', {
    event: 'startup_configuration',
    service: 'worker-runner',
    pgEnabled: config.pg.enabled,
    autoMigrateOnBoot: config.pg.autoMigrateOnBoot,
    poolMax: config.pg.poolMax,
    idleTimeoutMs: config.pg.idleTimeoutMs,
    connectionTimeoutMs: config.pg.connectionTimeoutMs,
  });
  await runMigrationsIfConfigured();
  await enableRedisJobEventBridge();
  const worker = createJobWorker(async (bullJob) => {
    await processQueueJob(bullJob.data);
  });

  worker.on('error', (err: Error) => {
    logger.error(err, {
      component: 'worker',
      message: 'Unhandled BullMQ worker error',
    });
  });

  const emailDispatcher = startHomeworkEmailDispatcher();
  const calendarDispatcher = startCalendarDispatcher();

  let sweepingShares = false;
  const reconcileExpiredShares = async () => {
    if (sweepingShares) return;
    sweepingShares = true;
    try {
      const result = await reconcileExpiredShareAttempts();
      for (const job of result.reconciled) {
        logger.info('Expired Share attempt reconciled to succeeded', {
          component: 'worker',
          jobId: job.id,
        });
      }
      for (const job of result.reviewRequired) {
        logger.info('Expired Share attempt closed for manual review', {
          component: 'worker',
          jobId: job.id,
        });
      }
      for (const job of result.failed) {
        logger.info('Expired Share attempt closed', { component: 'worker', jobId: job.id });
      }
    } catch (error) {
      logger.error(error as Error, {
        component: 'worker',
        message: 'Failed to reconcile expired Share attempts',
      });
    } finally {
      sweepingShares = false;
    }
  };
  // Runs whatever the learner switches are, so turning the portal off does not keep these rows.
  const removeExpiredPairings = () =>
    deleteExpiredPairings().catch((error: unknown) => {
      logger.error(error as Error, {
        component: 'worker',
        message: 'Failed to remove expired Telegram pairings',
      });
    });
  const sweep = () => {
    void reconcileExpiredShares();
    void removeExpiredPairings();
  };
  sweep();
  const sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const shutdown = async (signal: string) => {
    logger.info(`Shutting down worker (${signal})`, { component: 'worker' });
    clearInterval(sweepTimer);
    try {
      await emailDispatcher?.close();
      await calendarDispatcher.close();
      await worker.close();
      logger.info('Worker closed cleanly', { component: 'worker' });
      process.exit(0);
    } catch (error) {
      logger.error(error as Error, {
        component: 'worker',
        message: 'Error during worker shutdown',
      });
      process.exit(1);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await reportWorkerReady(worker, 'batch-worker', logger);
}

// Allow running directly: node dist/transport/worker-runner.js
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void startWorker().catch((error) => {
    void (async () => {
      try {
        const logger = await getLogger();
        logger.error(error as Error, {
          component: 'worker',
          message: 'Failed to start worker',
        });
      } catch {
        console.error(error instanceof Error ? error.message : String(error));
      }
      process.exit(1);
    })();
  });
}
