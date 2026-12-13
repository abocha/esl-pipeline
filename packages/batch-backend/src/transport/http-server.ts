// packages/batch-backend/src/transport/http-server.ts
//
// Fastify HTTP server exposing a minimal API:
// - POST /jobs      -> submit a new ESL pipeline job
// - GET /jobs/:id   -> fetch job status
// Designed to be run as a containerized service.

import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance } from 'fastify';

import { getHomeworkShareBucket } from '@esl-pipeline/orchestrator';

import { resumePersistedOpsActionsOnStartup } from '../application/ops-control.js';
import { validateTranscriptionConfig } from '../application/validate-transcription-config.js';
import { loadBatchBackendEnv } from '../bootstrap/env.js';
import { loadConfig } from '../config/env.js';
import { loadMcpOAuthConfig } from '../config/mcp-oauth.js';
import { createAuthService } from '../infrastructure/auth-service.js';
import {
  createFileSanitizationService,
  type FileSanitizationService,
} from '../infrastructure/file-sanitization-service.js';
import { createFileStorageService } from '../infrastructure/file-storage-service.js';
import {
  createFileValidationService,
  createRecordingUploadValidationService,
  type FileValidationService,
} from '../infrastructure/file-validation-service.js';
import { enableRedisJobEventBridge } from '../infrastructure/job-event-redis-bridge.js';
import { runMigrationsIfConfigured } from '../infrastructure/migrations.js';
import { enableRedisRecordingEventBridge } from '../infrastructure/recording-event-redis-bridge.js';
import { createRedisClient } from '../infrastructure/redis.js';
import {
  createStorageConfigService,
  type StorageConfig,
  StorageConfigurationService,
} from '../infrastructure/storage-config.js';
import { authenticate, configureAuthMiddleware } from './auth-middleware.js';
import { registerCoreRoutes } from './core-routes.js';
import { registerErrorHandler } from './error-handler.js';
import { registerExtendedRoutes } from './extended-routes.js';
import { registerHomeworkShareRoutes } from './homework-share-routes.js';
import { registerMcpOAuthRoutes } from './mcp-oauth.js';
import { registerMcpServer } from './mcp-server.js';
import {
  createRateLimiterService,
  createUploadRateLimitMiddleware,
  RateLimiterService,
} from './rate-limit-middleware.js';
import { registerSecurityHeaders } from './security-headers.js';

async function getLogger() {
  const { logger } = await import('../infrastructure/logger.js');
  return logger;
}

function createJobSubmissionRateLimiter(config: ReturnType<typeof loadConfig>) {
  if (!config.security.enableRateLimiting || config.security.jobSubmissionRateLimit <= 0) {
    return null;
  }

  return new RateLimiterService(createRedisClient(), {
    windowSize: 60 * 1000,
    maxRequests: config.security.jobSubmissionRateLimit,
    burstLimit: config.security.jobSubmissionRateLimit * 2,
    burstWindow: 10 * 1000,
    keyPrefix: 'rate_limit:job_submit',
  });
}

function buildStorageConfigurationService(config: ReturnType<typeof loadConfig>) {
  const baseStorageConfig = createStorageConfigService().getFullConfig();
  const s3Overrides: Partial<StorageConfig['s3']> = {};

  if (config.storage.bucketName) {
    Object.assign(s3Overrides, { bucket: config.storage.bucketName });
  }
  if (config.storage.pathPrefix) {
    Object.assign(s3Overrides, { pathPrefix: config.storage.pathPrefix });
  }

  return createStorageConfigService({
    provider: config.storage.provider,
    s3: {
      ...baseStorageConfig.s3,
      ...s3Overrides,
    },
    filesystem: {
      uploadDir: process.env.FILESYSTEM_UPLOAD_DIR || baseStorageConfig.filesystem.uploadDir,
    },
    lifecycle: {
      ...baseStorageConfig.lifecycle,
      presignedUrlExpiresIn: config.storage.presignedUrlExpiresIn,
    },
  });
}

export async function createHttpServer(): Promise<FastifyInstance> {
  const config = loadConfig();
  const authService = createAuthService({
    jwtSecret: config.auth.jwtSecret,
    jwtExpiresIn: config.auth.jwtExpiresIn,
    refreshTokenExpiresIn: config.auth.refreshTokenExpiresIn,
    bcryptRounds: config.auth.bcryptRounds,
  });
  configureAuthMiddleware(authService);
  const app = Fastify({
    logger: false,
  });

  await app.register(cookie);
  registerErrorHandler(app);
  registerSecurityHeaders(app);
  const homeworkShareBucket = getHomeworkShareBucket();
  if (homeworkShareBucket) registerHomeworkShareRoutes(app, homeworkShareBucket);

  const extendedApiEnabled = config.experimental.extendedApiEnabled;
  const jobRateLimiter = createJobSubmissionRateLimiter(config);
  const jobRateLimitMiddleware = jobRateLimiter
    ? createUploadRateLimitMiddleware(jobRateLimiter)
    : null;

  registerCoreRoutes(app, {
    config,
    jobRateLimitMiddleware,
    authenticate,
  });

  if (extendedApiEnabled) {
    const mcpOAuthConfig = loadMcpOAuthConfig(config.auth.refreshCookieName);
    if (mcpOAuthConfig) {
      const provider = registerMcpOAuthRoutes(app, mcpOAuthConfig, authService);
      registerMcpServer(app, provider, mcpOAuthConfig);
    }
    const fileValidationService: FileValidationService | null = config.security.enableFileValidation
      ? createFileValidationService()
      : null;
    const recordingUploadValidationService: FileValidationService | null = config.security
      .enableFileValidation
      ? createRecordingUploadValidationService({
          maxFileSize: config.recordings.maxFileSize,
        })
      : null;
    const fileSanitizationService: FileSanitizationService | null = config.security
      .enableFileSanitization
      ? createFileSanitizationService()
      : null;

    const rateLimiterService = await createRateLimiterService();
    const uploadRateLimitMiddleware = createUploadRateLimitMiddleware(rateLimiterService);

    const storageConfig: StorageConfigurationService = buildStorageConfigurationService(config);
    const fileStorageService = createFileStorageService(storageConfig);

    registerExtendedRoutes(app, {
      config,
      paymentWriteWorkspaceId: mcpOAuthConfig?.paymentWriteWorkspaceId,
      authService,
      authenticate,
      uploadRateLimitMiddleware,
      fileValidationService,
      recordingUploadValidationService,
      fileSanitizationService,
      storageConfig,
      fileStorageService,
    });
  } else {
    if (process.env.MCP_OAUTH_ENABLED === 'true') {
      throw new Error('MCP OAuth requires the extended authentication API');
    }
    const logger = await getLogger();
    logger.info('Extended API disabled; skipping uploads/auth/admin routes');
  }

  return app;
}

// startHttpServer.declaration()
// Public entrypoint used in production; behavior MUST remain unchanged.
export async function startHttpServer(): Promise<void> {
  loadBatchBackendEnv(import.meta.url, 'batch-backend-http-server');
  const config = loadConfig();
  const logger = await getLogger();
  try {
    logger.info('Startup configuration resolved', {
      event: 'startup_configuration',
      service: 'http-server',
      pgEnabled: config.pg.enabled,
      autoMigrateOnBoot: config.pg.autoMigrateOnBoot,
      poolMax: config.pg.poolMax,
      idleTimeoutMs: config.pg.idleTimeoutMs,
      connectionTimeoutMs: config.pg.connectionTimeoutMs,
    });
    await runMigrationsIfConfigured();
    await resumePersistedOpsActionsOnStartup();
    await validateTranscriptionConfig({ config });
    await enableRedisJobEventBridge();
    await enableRedisRecordingEventBridge();
    const app = await createHttpServer();
    await app.listen({
      port: config.httpPort,
      host: '0.0.0.0',
    });
    logger.info('HTTP server listening', {
      event: 'http_server_started',
      port: config.httpPort,
    });
  } catch (error: unknown) {
    logger.error(error instanceof Error ? error : String(error), {
      event: 'http_server_start_failed',
    });
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void startHttpServer();
}
