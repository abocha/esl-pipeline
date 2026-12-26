// packages/batch-backend/src/config/env.ts
// Centralized environment-based configuration for the batch-backend.
// - Safe Docker/Docker Compose defaults.
// - Postgres/Redis are optional and enabled via env flags.
// - Only throws when a feature is explicitly enabled but misconfigured.
import { join, resolve as resolvePath } from 'node:path';

import type {
  GenerationProvider,
  GenerationQuotaSource,
  SttProviderId,
} from '@esl-pipeline/contracts';
import {
  DEFAULT_RECORDING_UPLOAD_DISK_RESERVE_BYTES,
  DEFAULT_RECORDING_UPLOAD_MAX_BYTES,
} from '@esl-pipeline/contracts';
import { readBool, readInt, readString } from '@esl-pipeline/shared-infrastructure';

import {
  assertSupportedGenerationTarget,
  type GenerationTarget,
  type GenerationWorkload,
} from '../application/generation-policy.js';

export type GenerationSafetyMode = 'off' | 'warn' | 'hard_stop';

export type NodeEnv = 'development' | 'test' | 'production';

export interface GoogleCalendarConfig {
  enabled: boolean;
  configurationError?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  activeKeyId: string;
  encryptionKeys: Record<string, string>;
}

export interface AcousticJobConfig {
  target: {
    project: string;
    projectNumber: string;
    region: string;
    job: string;
    bucket: string;
    image: string;
    serviceAccount: string;
  };
  credentialsFile: string;
  dailyLaunchLimit: number;
}

export interface BatchBackendConfig {
  materialTranscript?: { apiKey?: string; timeoutMs: number };
  googleCalendar?: GoogleCalendarConfig;
  nodeEnv: NodeEnv;
  httpPort: number;
  pg: {
    enabled: boolean;
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    connectionString?: string;
    applicationName: string;
    poolMax: number;
    idleTimeoutMs: number;
    connectionTimeoutMs: number;
    autoMigrateOnBoot: boolean;
    migrationLockKey: string;
    migrationsDir?: string;
  };
  redis: {
    enabled: boolean;
    host: string;
    port: number;
    password?: string;
  };
  queue: {
    name: string;
  };
  transcription: {
    queueName: string;
    mode: 'timeline' | 'stack';
    maxConcurrency: number;
    sttProvider: SttProviderId;
    hardOverride?: SttProviderId;
    sttProviders: SttProviderId[];
    claimTtlMs?: number;
    reconciliationIntervalMs: number;
    reconciliationBatchSize: number;
  };
  studentMemory: {
    queueName: string;
    maxConcurrency: number;
    openAiBatchEnabled: boolean;
  };
  recordings: {
    maxFileSize: number;
    diskReserveBytes: number;
    audioCleanupEnabled: boolean;
    audioRecoveryTtlDays: number;
  };
  deepgram: {
    apiKey?: string;
    accessToken?: string;
    model: string;
    language: string;
    storeRawResponse: boolean;
  };
  stt: {
    voiceLabDir?: string;
    /** Selects the acoustic Cloud Run Job for new mixed ElevenLabs recordings. */
    acousticBackend?: 'cloud_run_job';
    /** Lets this process run and settle Job attempts, also after the backend is deselected. */
    acousticJob?: AcousticJobConfig;
    defaultProvider: SttProviderId;
    trustedSplitProvider?: SttProviderId;
    providerOrder: SttProviderId[];
    storeRawResponse: boolean;
    providers: {
      deepgram: {
        apiKey?: string;
        accessToken?: string;
        model: string;
        language: string;
      };
      elevenlabs: {
        apiKey?: string;
        fallbackApiKey?: string;
        model: string;
      };
      google: {
        projectId?: string;
        location: string;
        recognizer?: string;
        model: string;
        languageCodes: string[];
        gcsStagingBucket?: string;
        gcsStagingPrefix: string;
      };
    };
  };
  worker: {
    concurrency: number;
    maxConcurrentFfmpeg: number;
    ttsCacheDir: string;
    ttsCacheMaxAgeDays: number;
    ttsCacheMaxBytes: number;
    ttsCacheMaintenanceIntervalMinutes: number;
    ttsCacheMaintenanceLockKey: string;
  };

  mail: {
    enabled: boolean;
    host: string;
    port: number;
    user?: string;
    password?: string;
    from: string;
    secure: boolean;
  };
  orchestrator: {
    elevenLabsApiKey?: string;
    manifestStore: 'filesystem' | 's3';
    manifestBucket?: string;
    manifestPrefix?: string;
    manifestRoot?: string;
    configProvider: 'local' | 'http';
    configEndpoint?: string;
    configToken?: string;
    configCacheTtlMs?: number;
    configCacheStaleIfErrorMs?: number;
    configConditionalRequests?: boolean;
    configDir?: string;
  };
  auth: {
    jwtSecret: string;
    jwtExpiresIn: string;
    refreshTokenExpiresIn: string;
    bcryptRounds: number;
    refreshCookieName: string;
    refreshCookieSecure: boolean;
    refreshCookieSameSite: 'lax' | 'strict' | 'none';
    refreshCookieDomain?: string;
    refreshCookiePath: string;
  };
  security: {
    maxFileSize: number;
    allowedMimeTypes: string[];
    uploadRateLimit: number;
    uploadBurstLimit: number;
    enableFileValidation: boolean;
    enableFileSanitization: boolean;
    enableRateLimiting: boolean;
    enableSecurityLogging: boolean;
    corsOrigin?: string;
    corsCredentials: boolean;
    enableCors: boolean;
    securityHeadersEnabled: boolean;
    hstsMaxAge: number;
    uploadQuotaPerUser: number;
    jobSubmissionRateLimit: number;
  };
  storage: {
    provider: 's3' | 'filesystem';
    bucketName?: string;
    pathPrefix?: string;
    presignedUrlExpiresIn: number;
  };
  openAiAdminKey?: string;
  generation: {
    targets: Record<GenerationWorkload, GenerationTarget>;
    quotaSourceMode: GenerationQuotaSource;
    safetyMode: GenerationSafetyMode;
    maxOutputTokensHard: number;
    models: {
      openai: { model: string; allowed: string[] };
    };
    providers: {
      openai: {
        apiKey?: string;
        requestTimeoutMs: number;
        retryMax: number;
        retryBackoffMs: number;
        dailyTokenBudgets: { efficient: number; larger: number };
        dailyRequestBudget?: number;
        rpmBudget?: number;
        tpmBudget?: number;
      };
    };
  };
  speechPlanner: {
    enabled: boolean;
    provider: SpeechPlannerProvider;
    model: string;
    maxOutputTokens: number;
    rpmBudget: number;
    dailyRequestBudget: number;
    debugLogPlan: boolean;
  };
  voiceRanker: {
    enabled: boolean;
    model: string;
    maxOutputTokens: number;
    rpmBudget: number;
    dailyRequestBudget: number;
    debugLogPlan: boolean;
  };
  prompt: {
    templatePath: string;
  };
  drafts: {
    localExport: boolean;
  };
  jobOptions: {
    allowStaticFallback: boolean;
  };
  opsControl: {
    enabled: boolean;
    botSharedSecret?: string;
    statusCommand: string;
    backupCommand: string;
    artifactIntegrityCommand: string;
    actionTimeoutMs: number;
    actionHistoryLimit: number;
    actionRetentionDays: number;
  };
  experimental: {
    extendedApiEnabled: boolean;
  };
}

export type SpeechPlannerProvider = 'openai';

function normalizeSameSite(value: string): 'lax' | 'strict' | 'none' {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'lax' || normalized === 'strict' || normalized === 'none') {
    return normalized;
  }
  throw new Error('REFRESH_COOKIE_SAMESITE must be one of: lax, strict, none');
}

function normalizeGenerationProvider(value: string): GenerationProvider {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'openai') {
    return normalized;
  }
  throw new Error(
    'Generation provider must be openai; Google AI Studio and OpenRouter generation are retired',
  );
}

function normalizeGenerationQuotaSource(value: string): GenerationQuotaSource {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'configured' || normalized === 'provider' || normalized === 'hybrid') {
    return normalized;
  }
  throw new Error('GEN_QUOTA_SOURCE_MODE must be one of: configured, provider, hybrid');
}

function normalizeSttProvider(value: string): SttProviderId {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'deepgram' || normalized === 'elevenlabs' || normalized === 'google') {
    return normalized;
  }
  throw new Error('STT provider must be one of: deepgram, elevenlabs, google');
}

function parseSttProviders(value: string): SttProviderId[] {
  const tokens = value
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  if (tokens.length === 0) return [];
  return [...new Set(tokens.map((token) => normalizeSttProvider(token)))];
}

function warnDeprecatedEnvAlias(legacyName: string, replacementName: string): void {
  if (!process.env[legacyName]) return;
  console.warn(`[config_deprecated] ${legacyName} is deprecated. Use ${replacementName} instead.`);
}

function normalizeGenerationSafetyMode(value: string): GenerationSafetyMode {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'off' || normalized === 'warn' || normalized === 'hard_stop') {
    return normalized;
  }
  throw new Error('GEN_SAFETY_MODE must be one of: off, warn, hard_stop');
}

const PG_BIGINT_MIN = -9_223_372_036_854_775_808n;
const PG_BIGINT_MAX = 9_223_372_036_854_775_807n;

function readStringList(name: string, fallback: string): string[] {
  const raw = readString(name, fallback) ?? fallback;
  return raw
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
}

function uniqueStringList(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function readStrictBoolean(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  throw new Error(`${name} must be true, false, 1, or 0`);
}

function readStrictInteger(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^-?\d+$/u.test(raw)) throw new Error(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  return value;
}

/** The accepted Service experiment image. It speaks another protocol and must not be the Job. */
const ACOUSTIC_SERVICE_IMAGE_DIGEST =
  'sha256:b134cf4ef4c7fd43d26b2b50745a9dce7f58df9c3c78f4caa5425e067e047cd4';

function readAcousticJob(): Pick<BatchBackendConfig['stt'], 'acousticBackend' | 'acousticJob'> {
  const prefix = 'ESL_STT_ACOUSTIC_JOB_';
  const patterns = {
    PROJECT_ID: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
    PROJECT_NUMBER: /^[1-9]\d*$/,
    REGION: /^[a-z]+-[a-z]+\d+$/,
    NAME: /^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    BUCKET: /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/,
    IMAGE: /^[a-z0-9][\w./-]*@sha256:[0-9a-f]{64}$/,
    SERVICE_ACCOUNT: /^[a-z][a-z0-9-]+@[a-z][a-z0-9-]+\.iam\.gserviceaccount\.com$/,
    CREDENTIALS_FILE: /\S/,
  };
  type Setting = keyof typeof patterns;
  const names = Object.keys(patterns) as Setting[];
  const read = (name: string) => process.env[prefix + name]?.trim() ?? '';
  const backend = process.env.ESL_STT_ACOUSTIC_BACKEND?.trim();
  if (backend && backend !== 'cloud_run_job') {
    throw new Error('ESL_STT_ACOUSTIC_BACKEND must be cloud_run_job or empty');
  }
  // A partly configured Job must not silently fall back to another transcription mode.
  if (!backend && [...names, 'DAILY_LAUNCH_LIMIT'].every((name) => !read(name))) return {};
  const invalid = names.filter((name) => !patterns[name].test(read(name)));
  if (invalid.length > 0) {
    throw new Error(
      `Missing or invalid acoustic Job settings: ${invalid.map((name) => prefix + name).join(', ')}`,
    );
  }
  if (read('IMAGE').endsWith(ACOUSTIC_SERVICE_IMAGE_DIGEST)) {
    throw new Error(`${prefix}IMAGE names the Service image, not the Job image`);
  }
  // Required on purpose: it is a spending limit, so there is no silent default.
  const dailyLaunchLimit = readStrictInteger(`${prefix}DAILY_LAUNCH_LIMIT`, 0);
  if (dailyLaunchLimit < 1 || dailyLaunchLimit > 200) {
    throw new Error(`${prefix}DAILY_LAUNCH_LIMIT must be set between 1 and 200`);
  }
  return {
    ...(backend ? { acousticBackend: 'cloud_run_job' as const } : {}),
    acousticJob: {
      target: {
        project: read('PROJECT_ID'),
        projectNumber: read('PROJECT_NUMBER'),
        region: read('REGION'),
        job: read('NAME'),
        bucket: read('BUCKET'),
        image: read('IMAGE'),
        serviceAccount: read('SERVICE_ACCOUNT'),
      },
      credentialsFile: read('CREDENTIALS_FILE'),
      dailyLaunchLimit,
    },
  };
}

// loadConfig.declaration()
export function loadConfig(): BatchBackendConfig {
  const nodeEnv = (process.env.NODE_ENV as NodeEnv) || 'development';

  const httpPort = readInt('BATCH_BACKEND_HTTP_PORT', 8080);

  // PostgreSQL (optional; enabled by default for realistic setups)
  const pgEnabled = readBool('PG_ENABLED', true);
  const pgHost = readString('PG_HOST', 'postgres')!;
  const pgPort = readInt('PG_PORT', 5432);
  const pgUser = readString('PG_USER', 'esl')!;
  const pgPassword = readString('PG_PASSWORD', 'esl')!;
  const pgDatabase = readString('PG_DATABASE', 'esl_batch')!;
  const pgConnectionString = readString('PG_CONNECTION_STRING');
  const pgApplicationName = readString('PG_APPLICATION_NAME', 'esl-pipeline-batch-backend')!;
  const pgPoolMax = readInt('PG_POOL_MAX', 10);
  const pgIdleTimeoutMs = readInt('PG_IDLE_TIMEOUT_MS', 30_000);
  const pgConnectionTimeoutMs = readInt('PG_CONNECTION_TIMEOUT_MS', 5_000);
  const pgAutoMigrateOnBoot = readBool(
    'PG_AUTO_MIGRATE_ON_BOOT',
    nodeEnv === 'production' ? false : true,
  );
  const pgMigrationLockKey = readString('PG_MIGRATION_LOCK_KEY', '910001')!;
  const pgMigrationsDir = readString('PG_MIGRATIONS_DIR');
  if (!/^-?\d+$/.test(pgMigrationLockKey)) {
    throw new Error('PG_MIGRATION_LOCK_KEY must be an integer value representable as bigint');
  }
  if (pgPoolMax < 1 || pgPoolMax > 100) {
    throw new Error('PG_POOL_MAX must be between 1 and 100');
  }
  if (pgIdleTimeoutMs < 1000 || pgIdleTimeoutMs > 600_000) {
    throw new Error('PG_IDLE_TIMEOUT_MS must be between 1000 and 600000');
  }
  if (pgConnectionTimeoutMs < 100 || pgConnectionTimeoutMs > 120_000) {
    throw new Error('PG_CONNECTION_TIMEOUT_MS must be between 100 and 120000');
  }
  if (pgEnabled && !pgConnectionString && (!pgUser || !pgPassword || !pgDatabase || !pgHost)) {
    throw new Error('PG_ENABLED=true but Postgres configuration is incomplete');
  }

  // Redis (optional; enabled by default as queue backend)
  const redisEnabled = readBool('REDIS_ENABLED', true);
  const redisHost = readString('REDIS_HOST', 'redis')!;
  const redisPort = readInt('REDIS_PORT', 6379);
  const redisPassword = readString('REDIS_PASSWORD');
  if (redisEnabled && !redisHost) {
    throw new Error('REDIS_ENABLED=true but REDIS_HOST is missing');
  }

  // Queue
  const queueName = readString('BATCH_JOBS_QUEUE_NAME', 'esl-jobs')!;
  const transcribeQueueName = readString('TRANSCRIBE_QUEUE_NAME', 'transcribe-queue')!;
  const transcribeReconciliationIntervalMs = readInt(
    'TRANSCRIBE_RECONCILIATION_INTERVAL_MS',
    30_000,
  );
  const transcribeReconciliationBatchSize = readInt('TRANSCRIBE_RECONCILIATION_BATCH_SIZE', 100);
  const studentMemoryQueueName = readString('STUDENT_MEMORY_QUEUE_NAME', 'student-memory-queue')!;
  const studentMemoryMaxConcurrency = readInt('STUDENT_MEMORY_MAX_CONCURRENCY', 2);
  const studentMemoryOpenAiBatchEnabled = readBool('STUDENT_MEMORY_OPENAI_BATCH_ENABLED', false);

  const recordingsMaxFileSize = readInt(
    'RECORDINGS_MAX_FILE_SIZE',
    DEFAULT_RECORDING_UPLOAD_MAX_BYTES,
  );
  const recordingsDiskReserveBytes = readInt(
    'RECORDINGS_DISK_RESERVE_BYTES',
    DEFAULT_RECORDING_UPLOAD_DISK_RESERVE_BYTES,
  );
  const recordingAudioCleanupEnabled = readStrictBoolean('RECORDING_AUDIO_CLEANUP_ENABLED', false);
  const recordingAudioRecoveryTtlDays = readStrictInteger('RECORDING_AUDIO_RECOVERY_TTL_DAYS', 7);
  if (recordingAudioRecoveryTtlDays < 1 || recordingAudioRecoveryTtlDays > 3650) {
    throw new Error('RECORDING_AUDIO_RECOVERY_TTL_DAYS must be between 1 and 3650');
  }
  const transcribeMode = readString('TRANSCRIBE_MODE', 'timeline') as 'timeline' | 'stack';
  if (transcribeMode !== 'timeline' && transcribeMode !== 'stack') {
    throw new Error('TRANSCRIBE_MODE must be "timeline" or "stack"');
  }
  const transcribeMaxConcurrency = readInt('TRANSCRIBE_MAX_CONCURRENCY', 2);
  const transcribeClaimTtlMs = readInt('TRANSCRIBE_CLAIM_TTL_MS', 10 * 60 * 1000);
  if (transcribeClaimTtlMs < 60_000 || transcribeClaimTtlMs > 60 * 60 * 1000) {
    throw new Error('TRANSCRIBE_CLAIM_TTL_MS must be between 60000 and 3600000');
  }
  const sttDefaultProvider = normalizeSttProvider(
    readString('ESL_STT_DEFAULT_PROVIDER', 'elevenlabs')!,
  );
  const sttTrustedSplitProvider = normalizeSttProvider(
    readString('ESL_STT_TRUSTED_SPLIT_PROVIDER', 'deepgram')!,
  );
  const explicitSttProvider = readString('STT_PROVIDER');
  const sttProvider = normalizeSttProvider(explicitSttProvider ?? sttDefaultProvider);
  const sttHardOverride = explicitSttProvider ? sttProvider : undefined;
  const sttProviderOrderRaw = readString(
    'ESL_STT_PROVIDER_ORDER',
    `${sttDefaultProvider},deepgram,elevenlabs,google`,
  )!;
  const sttProviderOrder = parseSttProviders(sttProviderOrderRaw);
  const sttProviders = [
    ...new Set([sttProvider, sttDefaultProvider, sttTrustedSplitProvider, ...sttProviderOrder]),
  ];
  const sttStoreRawResponse = readBool(
    'ESL_STT_STORE_RAW_RESPONSE',
    readBool('DEEPGRAM_STORE_RAW_RESPONSE', true),
  );

  warnDeprecatedEnvAlias('DEEPGRAM_STORE_RAW_RESPONSE', 'ESL_STT_STORE_RAW_RESPONSE');
  warnDeprecatedEnvAlias('DEEPGRAM_API_KEY', 'ESL_STT_PROVIDER_DEEPGRAM_API_KEY');
  warnDeprecatedEnvAlias('DEEPGRAM_ACCESS_TOKEN', 'ESL_STT_PROVIDER_DEEPGRAM_ACCESS_TOKEN');
  warnDeprecatedEnvAlias('DEEPGRAM_MODEL', 'ESL_STT_PROVIDER_DEEPGRAM_MODEL');
  warnDeprecatedEnvAlias('DEEPGRAM_LANGUAGE', 'ESL_STT_PROVIDER_DEEPGRAM_LANGUAGE');
  warnDeprecatedEnvAlias('ELEVENLABS_API_KEY', 'ESL_STT_PROVIDER_ELEVENLABS_API_KEY');
  warnDeprecatedEnvAlias('ELEVENLABS_API_TOKEN', 'ESL_STT_PROVIDER_ELEVENLABS_API_TOKEN');

  const deepgramApiKey =
    readString('ESL_STT_PROVIDER_DEEPGRAM_API_KEY') ?? readString('DEEPGRAM_API_KEY');
  const deepgramAccessToken =
    readString('ESL_STT_PROVIDER_DEEPGRAM_ACCESS_TOKEN') ?? readString('DEEPGRAM_ACCESS_TOKEN');
  const deepgramModel = readString(
    'ESL_STT_PROVIDER_DEEPGRAM_MODEL',
    readString('DEEPGRAM_MODEL', 'nova-3')!,
  )!;
  const deepgramLanguage = readString(
    'ESL_STT_PROVIDER_DEEPGRAM_LANGUAGE',
    readString('DEEPGRAM_LANGUAGE', 'multi')!,
  )!;
  const elevenLabsSttApiKey =
    readString('ESL_STT_PROVIDER_ELEVENLABS_API_KEY') ??
    readString('ESL_STT_PROVIDER_ELEVENLABS_API_TOKEN') ??
    readString('ELEVENLABS_API_KEY') ??
    readString('ELEVENLABS_API_TOKEN');
  const elevenLabsSttModel = readString('ESL_STT_PROVIDER_ELEVENLABS_MODEL', 'scribe_v3')!;
  const googleSttProjectId =
    readString('GOOGLE_STT_PROJECT_ID') ?? readString('GOOGLE_CLOUD_PROJECT');
  const googleSttLocation = readString('GOOGLE_STT_LOCATION', 'us')!;
  const googleSttRecognizer = readString('GOOGLE_STT_RECOGNIZER');
  const googleSttModel = readString('GOOGLE_STT_MODEL', 'latest_long')!;
  const googleSttLanguageCodes = (readString('GOOGLE_STT_LANGUAGE_CODES', 'en-US') ?? 'en-US')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const googleSttGcsStagingBucket = readString('GOOGLE_STT_GCS_STAGING_BUCKET');
  const googleSttGcsStagingPrefix = readString('GOOGLE_STT_GCS_STAGING_PREFIX', 'stt-staging')!;

  // Worker concurrency
  const workerConcurrency = readInt('WORKER_CONCURRENCY', 5);
  const maxConcurrentFfmpeg = readInt('MAX_CONCURRENT_FFMPEG', 3);
  if (maxConcurrentFfmpeg > workerConcurrency) {
    throw new Error(
      `MAX_CONCURRENT_FFMPEG (${maxConcurrentFfmpeg}) cannot exceed WORKER_CONCURRENCY (${workerConcurrency})`,
    );
  }
  const ttsCacheDir = resolvePath(
    readString('BATCH_TTS_CACHE_DIR', join(process.cwd(), 'tmp', 'tts-cache'))!,
  );
  const ttsCacheMaxAgeDays = readInt('BATCH_TTS_CACHE_MAX_AGE_DAYS', 30);
  const ttsCacheMaxBytes = readInt('BATCH_TTS_CACHE_MAX_BYTES', 10 * 1024 * 1024 * 1024);
  const ttsCacheMaintenanceIntervalMinutes = readInt(
    'BATCH_TTS_CACHE_MAINTENANCE_INTERVAL_MINUTES',
    60,
  );
  const ttsCacheMaintenanceLockKey = readString('BATCH_TTS_CACHE_MAINTENANCE_LOCK_KEY', '910021')!;
  if (ttsCacheMaxAgeDays < 0) {
    throw new Error('BATCH_TTS_CACHE_MAX_AGE_DAYS must be a non-negative integer');
  }
  if (ttsCacheMaxBytes < 0) {
    throw new Error('BATCH_TTS_CACHE_MAX_BYTES must be a non-negative integer');
  }
  if (ttsCacheMaintenanceIntervalMinutes < 0) {
    throw new Error('BATCH_TTS_CACHE_MAINTENANCE_INTERVAL_MINUTES must be a non-negative integer');
  }
  if (!/^-?\d+$/.test(ttsCacheMaintenanceLockKey)) {
    throw new Error(
      'BATCH_TTS_CACHE_MAINTENANCE_LOCK_KEY must be an integer value representable as bigint',
    );
  }
  const ttsCacheMaintenanceLockKeyBigInt = BigInt(ttsCacheMaintenanceLockKey);
  if (
    ttsCacheMaintenanceLockKeyBigInt < PG_BIGINT_MIN ||
    ttsCacheMaintenanceLockKeyBigInt > PG_BIGINT_MAX
  ) {
    throw new Error(
      'BATCH_TTS_CACHE_MAINTENANCE_LOCK_KEY must be an integer value representable as bigint',
    );
  }

  // Mail (fully optional; dev default MailHog-like, but not required)
  const mailEnabled = readBool('MAIL_ENABLED', false);
  const mailHost = readString('MAIL_HOST', 'mailhog')!;
  const mailPort = readInt('MAIL_PORT', 1025);
  const mailUser = readString('MAIL_USER');
  const mailPassword = readString('MAIL_PASSWORD');
  const mailFrom = readString('MAIL_FROM', 'no-reply@example.local')!;
  const mailSecure = readBool('MAIL_SECURE', false);
  if (mailEnabled && !mailHost) {
    throw new Error('MAIL_ENABLED=true but MAIL_HOST is missing');
  }

  // Orchestrator-related envs
  const elevenLabsApiKey =
    readString('ESL_TTS_PROVIDER_ELEVENLABS_API_KEY') ?? readString('ELEVENLABS_API_KEY');

  const manifestStoreEnv =
    (readString('ESL_PIPELINE_MANIFEST_STORE') as 'filesystem' | 's3' | undefined) || 'filesystem';
  const manifestBucket = readString('ESL_PIPELINE_MANIFEST_BUCKET');
  const manifestPrefix = readString('ESL_PIPELINE_MANIFEST_PREFIX');
  const manifestRoot = readString('ESL_PIPELINE_MANIFEST_ROOT', process.cwd());
  if (manifestStoreEnv === 's3' && !manifestBucket) {
    throw new Error('ESL_PIPELINE_MANIFEST_STORE=s3 requires ESL_PIPELINE_MANIFEST_BUCKET');
  }

  const configProviderEnv =
    (readString('ESL_PIPELINE_CONFIG_PROVIDER') as 'local' | 'http' | undefined) || 'local';
  const configEndpoint = readString('ESL_PIPELINE_CONFIG_ENDPOINT');
  const configToken = readString('ESL_PIPELINE_CONFIG_TOKEN');
  const configCacheTtlMs = readInt('ESL_PIPELINE_CONFIG_CACHE_TTL_MS', 60_000);
  const configCacheStaleIfErrorMs = readInt('ESL_PIPELINE_CONFIG_CACHE_STALE_IF_ERROR_MS', 300_000);
  const configConditionalRequests = readBool('ESL_PIPELINE_CONFIG_CONDITIONAL_REQUESTS', true);
  if (configProviderEnv === 'http' && !configEndpoint) {
    throw new Error('ESL_PIPELINE_CONFIG_PROVIDER=http requires ESL_PIPELINE_CONFIG_ENDPOINT');
  }
  if (configCacheTtlMs < 0) {
    throw new Error('ESL_PIPELINE_CONFIG_CACHE_TTL_MS must be a non-negative integer');
  }
  if (configCacheStaleIfErrorMs < 0) {
    throw new Error('ESL_PIPELINE_CONFIG_CACHE_STALE_IF_ERROR_MS must be a non-negative integer');
  }

  const configDir = readString('ESL_PIPELINE_CONFIG_DIR');

  const promptTemplatePath = readString(
    'PROMPT_TEMPLATE_PATH',
    'packages/batch-backend/prompt-assets/templates/hw_prompt_assignment_v1.md',
  )!;
  const draftLocalExport = readBool('DRAFT_LOCAL_EXPORT', nodeEnv === 'development');
  const jobOptionsAllowStaticFallback = readBool(
    'BATCH_BACKEND_JOB_OPTIONS_ALLOW_STATIC_FALLBACK',
    false,
  );

  const opsControlEnabled = readBool('BATCH_BACKEND_ENABLE_OPS_CONTROL', false);
  const opsControlBotSharedSecret = readString('BATCH_BACKEND_OPS_CONTROL_BOT_SECRET');
  const opsControlStatusCommand = readString('BATCH_BACKEND_OPS_CONTROL_STATUS_COMMAND', '')!;
  const opsControlBackupCommand = readString('BATCH_BACKEND_OPS_CONTROL_BACKUP_COMMAND', '')!;
  const opsControlArtifactIntegrityCommand = readString(
    'BATCH_BACKEND_OPS_CONTROL_ARTIFACT_INTEGRITY_COMMAND',
    '',
  )!;
  const opsControlActionTimeoutMs = readInt(
    'BATCH_BACKEND_OPS_CONTROL_ACTION_TIMEOUT_MS',
    10 * 60 * 1000,
  );
  const opsControlActionHistoryLimit = readInt(
    'BATCH_BACKEND_OPS_CONTROL_ACTION_HISTORY_LIMIT',
    100,
  );
  const opsControlActionRetentionDays = readInt(
    'BATCH_BACKEND_OPS_CONTROL_ACTION_RETENTION_DAYS',
    30,
  );
  if (opsControlActionTimeoutMs < 1000 || opsControlActionTimeoutMs > 60 * 60 * 1000) {
    throw new Error('BATCH_BACKEND_OPS_CONTROL_ACTION_TIMEOUT_MS must be between 1000 and 3600000');
  }
  if (opsControlActionHistoryLimit < 1 || opsControlActionHistoryLimit > 1000) {
    throw new Error('BATCH_BACKEND_OPS_CONTROL_ACTION_HISTORY_LIMIT must be between 1 and 1000');
  }
  if (opsControlActionRetentionDays < 1 || opsControlActionRetentionDays > 3650) {
    throw new Error('BATCH_BACKEND_OPS_CONTROL_ACTION_RETENTION_DAYS must be between 1 and 3650');
  }

  if (typeof process.env.STUDENT_SYSTEM_SOURCE === 'string') {
    throw new TypeError(
      'STUDENT_SYSTEM_SOURCE has been removed. Student profile storage is now DB-only.',
    );
  }
  if (typeof process.env.STUDENT_SYSTEM_FS_FALLBACK === 'string') {
    throw new TypeError(
      'STUDENT_SYSTEM_FS_FALLBACK has been removed. Student profile storage is now DB-only.',
    );
  }

  // Authentication configuration
  const jwtSecret = readString('JWT_SECRET', 'your-super-secret-jwt-key-change-in-production')!;
  const jwtExpiresIn = readString('JWT_EXPIRES_IN', '15m')!;
  const refreshTokenExpiresIn = readString('REFRESH_TOKEN_EXPIRES_IN', '7d')!;
  const bcryptRounds = readInt('BCRYPT_ROUNDS', 12);
  const refreshCookieName = readString('REFRESH_COOKIE_NAME', 'esl_refresh')!;
  const refreshCookieSameSiteRaw = readString('REFRESH_COOKIE_SAMESITE', 'lax')!;
  const refreshCookieSecureDefault = nodeEnv === 'production';
  const refreshCookieSecure = readBool('REFRESH_COOKIE_SECURE', refreshCookieSecureDefault);
  const refreshCookieDomain = readString('REFRESH_COOKIE_DOMAIN');
  const refreshCookiePath = readString('REFRESH_COOKIE_PATH', '/')!;

  const refreshCookieSameSite = normalizeSameSite(refreshCookieSameSiteRaw);

  const googleCalendarEnabled = readBool('GOOGLE_CALENDAR_ENABLED', false);
  const googleCalendar: GoogleCalendarConfig = {
    enabled: googleCalendarEnabled,
    clientId: readString('GOOGLE_CALENDAR_CLIENT_ID', '')!,
    clientSecret: readString('GOOGLE_CALENDAR_CLIENT_SECRET', '')!,
    redirectUri: readString('GOOGLE_CALENDAR_REDIRECT_URI', '')!,
    activeKeyId: readString('INTEGRATION_CREDENTIAL_ACTIVE_KEY_ID', '')!,
    encryptionKeys: {},
  };
  if (googleCalendarEnabled) {
    try {
      try {
        googleCalendar.encryptionKeys = JSON.parse(
          readString('INTEGRATION_CREDENTIAL_KEYS', '{}')!,
        );
      } catch {
        throw new Error('Invalid integration credential key configuration');
      }
      const { clientId, clientSecret, redirectUri, activeKeyId, encryptionKeys } = googleCalendar;
      let callback: URL;
      try {
        callback = new URL(redirectUri);
      } catch {
        throw new Error('Invalid Google Calendar callback configuration');
      }
      if (
        !clientId ||
        !clientSecret ||
        callback.pathname !== '/api/google/calendar/callback' ||
        callback.search ||
        callback.hash ||
        callback.username ||
        callback.password ||
        (callback.protocol !== 'https:' &&
          !(nodeEnv !== 'production' && ['localhost', '127.0.0.1'].includes(callback.hostname)))
      )
        throw new Error('Invalid Google Calendar callback configuration');
      if (
        !activeKeyId ||
        !encryptionKeys ||
        typeof encryptionKeys !== 'object' ||
        Array.isArray(encryptionKeys) ||
        !encryptionKeys[activeKeyId] ||
        Object.entries(encryptionKeys).some(
          ([id, key]) =>
            !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
            typeof key !== 'string' ||
            Buffer.from(key, 'base64').length !== 32 ||
            Buffer.from(key, 'base64').toString('base64') !== key,
        )
      )
        throw new Error('Invalid integration credential key configuration');
      if (
        nodeEnv === 'production' &&
        (!refreshCookieSecure ||
          refreshCookieSameSite === 'strict' ||
          !(
            refreshCookiePath === '/' ||
            '/api/google/calendar/callback'.startsWith(`${refreshCookiePath}/`)
          ))
      )
        throw new Error('Google Calendar requires a callback-compatible refresh cookie');
    } catch {
      googleCalendar.configurationError = 'google_calendar_configuration_invalid';
    }
  }

  // Security configuration
  const maxFileSize = readInt('MAX_FILE_SIZE', 10 * 1024 * 1024); // 10MB default
  const allowedMimeTypesEnv =
    readString('ALLOWED_MIME_TYPES', 'text/markdown,text/plain') || 'text/markdown,text/plain';
  const allowedMimeTypes = allowedMimeTypesEnv.split(',').map((type) => type.trim());
  const uploadRateLimit = readInt('UPLOAD_RATE_LIMIT', 10); // 10 uploads per minute
  const uploadBurstLimit = readInt('UPLOAD_BURST_LIMIT', 20); // 20 uploads burst
  const enableFileValidation = readBool('ENABLE_FILE_VALIDATION', true);
  const enableFileSanitization = readBool('ENABLE_FILE_SANITIZATION', true);
  const enableRateLimiting = readBool('ENABLE_RATE_LIMITING', true);
  const enableSecurityLogging = readBool('ENABLE_SECURITY_LOGGING', true);
  const corsOrigin = readString('CORS_ORIGIN');
  const corsCredentials = readBool('CORS_CREDENTIALS', false);
  const enableCors = readBool('ENABLE_CORS', false);
  const securityHeadersEnabled = readBool('SECURITY_HEADERS_ENABLED', true);
  const hstsMaxAge = readInt('HSTS_MAX_AGE', 31_536_000); // 1 year in seconds
  const uploadQuotaPerUser = readInt('UPLOAD_QUOTA_PER_USER', 100 * 1024 * 1024); // 100MB default
  const jobSubmissionRateLimit = readInt('JOB_SUBMISSION_RATE_LIMIT', 0); // disabled by default; set >0 to enable rate limiting

  // Storage configuration
  const requestedStorageProvider = readString('STORAGE_PROVIDER');
  const storageBucketName =
    readString('S3_BUCKET_NAME') || readString('S3_BUCKET') || readString('STORAGE_BUCKET_NAME');
  const s3AccessKeyId = readString('S3_ACCESS_KEY_ID') || readString('AWS_ACCESS_KEY_ID');
  const s3SecretAccessKey =
    readString('S3_SECRET_ACCESS_KEY') || readString('AWS_SECRET_ACCESS_KEY');
  const hasS3Credentials = Boolean(storageBucketName && s3AccessKeyId && s3SecretAccessKey);

  let resolvedStorageProvider: 's3' | 'filesystem';
  if (requestedStorageProvider) {
    if (requestedStorageProvider !== 's3' && requestedStorageProvider !== 'filesystem') {
      throw new Error('STORAGE_PROVIDER must be either "s3" or "filesystem"');
    }
    resolvedStorageProvider = requestedStorageProvider;
  } else {
    resolvedStorageProvider = hasS3Credentials ? 's3' : 'filesystem';
  }

  if (resolvedStorageProvider === 's3' && !hasS3Credentials) {
    throw new Error(
      'STORAGE_PROVIDER=s3 requires S3_BUCKET_NAME/STORAGE_BUCKET_NAME and S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY (or AWS_ equivalents)',
    );
  }
  const storagePathPrefix = readString('S3_PATH_PREFIX') || readString('STORAGE_PATH_PREFIX');
  const presignedUrlExpiresIn = readInt('PRESIGNED_URL_EXPIRES_IN', 3600);

  const generationQuotaSourceMode = normalizeGenerationQuotaSource(
    readString('GEN_QUOTA_SOURCE_MODE', 'hybrid')!,
  );
  const generationSafetyMode = normalizeGenerationSafetyMode(
    readString('GEN_SAFETY_MODE', 'hard_stop')!,
  );
  const generationMaxOutputTokensHard = readInt('GEN_MAX_OUTPUT_TOKENS_HARD', 12000);
  const generationOpenAiModel = readString('GEN_OPENAI_MODEL', 'gpt-5.6-luna')!;
  const target = (name: string, openAiModel: string): GenerationTarget => {
    const provider = normalizeGenerationProvider(readString(`GEN_${name}_PROVIDER`, 'openai')!);
    const model = readString(`GEN_${name}_MODEL`, openAiModel)?.trim();
    if (!model) throw new Error(`GEN_${name}_MODEL is required for ${provider}`);
    assertSupportedGenerationTarget({ provider, model });
    return { provider, model };
  };
  const generationTargets = {
    draft_generation: target('ASSIGNMENT', 'gpt-6.3-astra'),
    lesson_memory: target('LESSON_MEMORY', generationOpenAiModel),
    homework_memory: target('HOMEWORK_MEMORY', generationOpenAiModel),
    student_memory_snapshot: target('STUDENT_MEMORY_SNAPSHOT', generationOpenAiModel),
    profile_revision_drafting: target('PROFILE_DRAFT', generationOpenAiModel),
  };
  // Explicit selection roster and Batch/planner access guard; never a fallback tail.
  const generationOpenAiAllowedModels = readStringList(
    'GEN_ALLOWED_MODELS_OPENAI',
    uniqueStringList([
      generationOpenAiModel,
      // Keep the previous default Batch/planner roster independent of the WebUI choice.
      readString('GEN_ASSIGNMENT_MODEL', 'gpt-6.1-sol')!,
      ...Object.entries(generationTargets)
        .filter(([workload, t]) => workload !== 'draft_generation' && t.provider === 'openai')
        .map(([, t]) => t.model),
    ]).join(','),
  );

  const generationOpenAiTimeoutMs = readInt('GEN_OPENAI_REQUEST_TIMEOUT_MS', 240_000);
  const generationOpenAiRetryMax = readInt('GEN_OPENAI_RETRY_MAX', 1);
  const generationOpenAiRetryBackoffMs = readInt('GEN_OPENAI_RETRY_BACKOFF_MS', 250);
  const generationOpenAiRpmBudget = readInt('GEN_OPENAI_RPM_BUDGET', 3);
  const generationOpenAiTpmBudget = readInt('GEN_OPENAI_TPM_BUDGET', 160_000);
  const readBudget = (name: string, fallback?: number): number | undefined => {
    const raw = readString(name);
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`${name} must be a nonnegative safe integer`);
    return value;
  };
  const generationOpenAiDailyRequestBudget = readBudget('GEN_OPENAI_DAILY_REQUEST_BUDGET');

  const openAiApiKey = readString('OPENAI_API_KEY');

  const generationOpenAiDailyTokenBudgets = {
    efficient: readBudget('GEN_OPENAI_EFFICIENT_DAILY_TOKEN_BUDGET', 2_250_000)!,
    larger: readBudget('GEN_OPENAI_LARGER_DAILY_TOKEN_BUDGET', 225_000)!,
  };

  const extendedApiEnabled = readBool('BATCH_BACKEND_ENABLE_EXTENDED_API', true);
  const speechPlannerEnabled = readBool('ESL_TTS_SPEECH_PLANNER_ENABLED', false);
  const speechPlannerProviderRaw = readString('ESL_TTS_SPEECH_PLANNER_PROVIDER', 'openai')!;
  if (speechPlannerProviderRaw !== 'openai') {
    throw new Error('ESL_TTS_SPEECH_PLANNER_PROVIDER must be "openai"');
  }
  const speechPlannerProvider: SpeechPlannerProvider = speechPlannerProviderRaw;
  const speechPlannerModel = readString('ESL_TTS_SPEECH_PLANNER_MODEL', 'gpt-5.6-luna')!;
  const speechPlannerMaxOutputTokens = readInt('ESL_TTS_SPEECH_PLANNER_MAX_OUTPUT_TOKENS', 12000);
  const speechPlannerRpmBudget = readInt('ESL_TTS_SPEECH_PLANNER_RPM_BUDGET', 4);
  const speechPlannerDailyRequestBudget = readInt(
    'ESL_TTS_SPEECH_PLANNER_DAILY_REQUEST_BUDGET',
    120,
  );
  const speechPlannerDebugLogPlan = readBool('ESL_TTS_SPEECH_PLANNER_DEBUG_LOG_PLAN', false);
  const voiceRankerEnabled = readBool('ESL_TTS_VOICE_RANKER_ENABLED', true);
  const voiceRankerModel = readString('ESL_TTS_VOICE_RANKER_MODEL', 'gpt-5.6-luna')!;
  const voiceRankerMaxOutputTokens = readInt('ESL_TTS_VOICE_RANKER_MAX_OUTPUT_TOKENS', 1200);
  const voiceRankerRpmBudget = readInt('ESL_TTS_VOICE_RANKER_RPM_BUDGET', 12);
  const voiceRankerDailyRequestBudget = readInt('ESL_TTS_VOICE_RANKER_DAILY_REQUEST_BUDGET', 1000);
  const voiceRankerDebugLogPlan = readBool('ESL_TTS_VOICE_RANKER_DEBUG_LOG_PLAN', false);
  for (const model of [
    generationOpenAiModel,
    ...generationOpenAiAllowedModels,
    speechPlannerModel,
    voiceRankerModel,
  ]) {
    assertSupportedGenerationTarget({ provider: 'openai', model });
  }

  const voiceLabDir =
    nodeEnv === 'development'
      ? readString('ESL_STT_VOICE_LAB_DIR')?.trim() || undefined
      : undefined;
  const acoustic = readAcousticJob();
  if (voiceLabDir && acoustic.acousticBackend) {
    throw new Error('Set only one of ESL_STT_VOICE_LAB_DIR and ESL_STT_ACOUSTIC_BACKEND');
  }

  return {
    materialTranscript: {
      apiKey: readString('ESL_MATERIAL_TRANSCRIPT_API_KEY')?.trim() || undefined,
      timeoutMs: Math.min(
        60_000,
        Math.max(1_000, readInt('ESL_MATERIAL_TRANSCRIPT_TIMEOUT_MS', 20_000)),
      ),
    },
    nodeEnv,
    httpPort,
    pg: {
      enabled: pgEnabled,
      host: pgHost,
      port: pgPort,
      user: pgUser,
      password: pgPassword,
      database: pgDatabase,
      connectionString: pgConnectionString,
      applicationName: pgApplicationName,
      poolMax: pgPoolMax,
      idleTimeoutMs: pgIdleTimeoutMs,
      connectionTimeoutMs: pgConnectionTimeoutMs,
      autoMigrateOnBoot: pgAutoMigrateOnBoot,
      migrationLockKey: pgMigrationLockKey,
      migrationsDir: pgMigrationsDir ?? undefined,
    },
    redis: {
      enabled: redisEnabled,
      host: redisHost,
      port: redisPort,
      password: redisPassword,
    },
    queue: {
      name: queueName,
    },
    transcription: {
      queueName: transcribeQueueName,
      mode: transcribeMode,
      maxConcurrency: transcribeMaxConcurrency,
      sttProvider,
      hardOverride: sttHardOverride,
      sttProviders,
      claimTtlMs: transcribeClaimTtlMs,
      reconciliationIntervalMs: transcribeReconciliationIntervalMs,
      reconciliationBatchSize: transcribeReconciliationBatchSize,
    },
    studentMemory: {
      queueName: studentMemoryQueueName,
      maxConcurrency: studentMemoryMaxConcurrency,
      openAiBatchEnabled: studentMemoryOpenAiBatchEnabled,
    },
    recordings: {
      maxFileSize: recordingsMaxFileSize,
      diskReserveBytes: recordingsDiskReserveBytes,
      audioCleanupEnabled: recordingAudioCleanupEnabled,
      audioRecoveryTtlDays: recordingAudioRecoveryTtlDays,
    },
    deepgram: {
      apiKey: deepgramApiKey,
      accessToken: deepgramAccessToken,
      model: deepgramModel,
      language: deepgramLanguage,
      storeRawResponse: sttStoreRawResponse,
    },
    stt: {
      voiceLabDir,
      ...acoustic,
      defaultProvider: sttDefaultProvider,
      trustedSplitProvider: sttTrustedSplitProvider,
      providerOrder: sttProviderOrder,
      storeRawResponse: sttStoreRawResponse,
      providers: {
        deepgram: {
          apiKey: deepgramApiKey,
          accessToken: deepgramAccessToken,
          model: deepgramModel,
          language: deepgramLanguage,
        },
        elevenlabs: {
          apiKey: elevenLabsSttApiKey ?? undefined,
          fallbackApiKey:
            readString('ESL_STT_PROVIDER_ELEVENLABS_FALLBACK_API_KEY')?.trim() || undefined,
          model: elevenLabsSttModel,
        },
        google: {
          projectId: googleSttProjectId ?? undefined,
          location: googleSttLocation,
          recognizer: googleSttRecognizer ?? undefined,
          model: googleSttModel,
          languageCodes: googleSttLanguageCodes,
          gcsStagingBucket: googleSttGcsStagingBucket ?? undefined,
          gcsStagingPrefix: googleSttGcsStagingPrefix,
        },
      },
    },
    worker: {
      concurrency: workerConcurrency,
      maxConcurrentFfmpeg,
      ttsCacheDir,
      ttsCacheMaxAgeDays,
      ttsCacheMaxBytes,
      ttsCacheMaintenanceIntervalMinutes,
      ttsCacheMaintenanceLockKey,
    },

    mail: {
      enabled: mailEnabled,
      host: mailHost,
      port: mailPort,
      user: mailUser,
      password: mailPassword,
      from: mailFrom,
      secure: mailSecure,
    },
    orchestrator: {
      elevenLabsApiKey,
      manifestStore: manifestStoreEnv,
      manifestBucket,
      manifestPrefix,
      manifestRoot,
      configProvider: configProviderEnv,
      configEndpoint,
      configToken,
      configCacheTtlMs,
      configCacheStaleIfErrorMs,
      configConditionalRequests,
      configDir,
    },
    googleCalendar,
    auth: {
      jwtSecret,
      jwtExpiresIn,
      refreshTokenExpiresIn,
      bcryptRounds,
      refreshCookieName,
      refreshCookieSecure,
      refreshCookieSameSite,
      refreshCookieDomain,
      refreshCookiePath,
    },
    security: {
      maxFileSize,
      allowedMimeTypes,
      uploadRateLimit,
      uploadBurstLimit,
      enableFileValidation,
      enableFileSanitization,
      enableRateLimiting,
      enableSecurityLogging,
      corsOrigin,
      corsCredentials,
      enableCors,
      securityHeadersEnabled,
      hstsMaxAge,
      uploadQuotaPerUser,
      jobSubmissionRateLimit,
    },
    storage: {
      provider: resolvedStorageProvider,
      bucketName: storageBucketName,
      pathPrefix: storagePathPrefix,
      presignedUrlExpiresIn,
    },
    openAiAdminKey: readString('OPENAI_ADMIN_KEY'),
    generation: {
      targets: generationTargets,
      quotaSourceMode: generationQuotaSourceMode,
      safetyMode: generationSafetyMode,
      maxOutputTokensHard: generationMaxOutputTokensHard,
      models: {
        openai: { model: generationOpenAiModel, allowed: generationOpenAiAllowedModels },
      },
      providers: {
        openai: {
          apiKey: openAiApiKey,
          requestTimeoutMs: generationOpenAiTimeoutMs,
          retryMax: generationOpenAiRetryMax,
          retryBackoffMs: generationOpenAiRetryBackoffMs,
          dailyTokenBudgets: generationOpenAiDailyTokenBudgets,
          dailyRequestBudget: generationOpenAiDailyRequestBudget,
          rpmBudget: generationOpenAiRpmBudget,
          tpmBudget: generationOpenAiTpmBudget,
        },
      },
    },
    speechPlanner: {
      enabled: speechPlannerEnabled,
      provider: speechPlannerProvider,
      model: speechPlannerModel,
      maxOutputTokens: speechPlannerMaxOutputTokens,
      rpmBudget: speechPlannerRpmBudget,
      dailyRequestBudget: speechPlannerDailyRequestBudget,
      debugLogPlan: speechPlannerDebugLogPlan,
    },
    voiceRanker: {
      enabled: voiceRankerEnabled,
      model: voiceRankerModel,
      maxOutputTokens: voiceRankerMaxOutputTokens,
      rpmBudget: voiceRankerRpmBudget,
      dailyRequestBudget: voiceRankerDailyRequestBudget,
      debugLogPlan: voiceRankerDebugLogPlan,
    },
    prompt: {
      templatePath: promptTemplatePath,
    },
    drafts: {
      localExport: draftLocalExport,
    },
    jobOptions: {
      allowStaticFallback: jobOptionsAllowStaticFallback,
    },
    opsControl: {
      enabled: opsControlEnabled,
      botSharedSecret: opsControlBotSharedSecret ?? undefined,
      statusCommand: opsControlStatusCommand,
      backupCommand: opsControlBackupCommand,
      artifactIntegrityCommand: opsControlArtifactIntegrityCommand,
      actionTimeoutMs: opsControlActionTimeoutMs,
      actionHistoryLimit: opsControlActionHistoryLimit,
      actionRetentionDays: opsControlActionRetentionDays,
    },
    experimental: {
      extendedApiEnabled,
    },
  };
}
