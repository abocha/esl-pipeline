import { existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigurationError } from '@esl-pipeline/contracts';
import { resolveManifestStoreConfig } from '@esl-pipeline/shared-infrastructure';
import type {
  SpeechPerformancePlanner,
  SpeechPerformancePlannerFallbackReason,
  VoicePlanRanker,
} from '@esl-pipeline/tts-core';

import {
  RemoteConfigProvider,
  type RemoteConfigProviderOptions,
} from './adapters/config/remote.js';
import { S3ManifestStore, type S3ManifestStoreOptions } from './adapters/manifest/s3.js';
import type { ConfigProvider } from './config.js';
import { createFilesystemConfigProvider } from './config.js';
import type {
  AssignmentProgressCallbacks,
  GetAssignmentStatusRequestV2,
  NewAssignmentFlags,
  NewAssignmentRequestV2,
  OrchestratorDependencies,
  OrchestratorV2ExecutionContext,
  RerunAssignmentRequestV2,
  RerunFlags,
  RerunPlanRequest,
  RerunPlanRequestV2,
  RerunPlanResult,
} from './index.js';
import type { ManifestStore } from './manifest.js';
import { createFilesystemManifestStore, manifestPathFor } from './manifest.js';
import {
  noopLogger,
  noopMetrics,
  type PipelineLogger,
  type PipelineMetrics,
} from './observability.js';

// Re-export loadEnvFiles for backward compatibility

type OrchestratorModule = typeof import('./index.js');

const orchestratorModuleLoader = (() => {
  let cache: Promise<OrchestratorModule> | null = null;
  return () => {
    if (!cache) {
      cache = import('./index.js');
    }
    return cache;
  };
})();

export interface ResolveConfigPathsOptions {
  cwd?: string;
  configDir?: string;
  presetsPath?: string;
  voicesPath?: string;
  studentsDir?: string;
  memoizeConfigPaths?: boolean;
}

export interface ResolvedConfigPaths {
  configRoot: string;
  presetsPath: string;
  voicesPath: string;
  studentsDir: string;
}

interface ConfigPathsCacheEntry {
  result: ResolvedConfigPaths;
  meta: {
    presets: { path: string; mtimeMs: number; size: number; exists: boolean };
    voices: { path: string; mtimeMs: number; size: number; exists: boolean };
    students: { path: string; mtimeMs: number; size: number; exists: boolean };
  };
}

const configPathsCache = new Map<string, ConfigPathsCacheEntry>();

function readBoolEnv(key: string, def: boolean): boolean {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return def;
  const lowered = raw.toLowerCase();
  return lowered === '1' || lowered === 'true' || lowered === 'yes';
}

function statPath(path: string): { path: string; mtimeMs: number; size: number; exists: boolean } {
  try {
    const stats = statSync(path);
    return { path, mtimeMs: stats.mtimeMs, size: stats.size, exists: true };
  } catch {
    return { path, mtimeMs: 0, size: 0, exists: false };
  }
}

export function resolveConfigPaths(options: ResolveConfigPathsOptions = {}): ResolvedConfigPaths {
  const cwd = resolve(options.cwd ?? process.cwd());
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const distConfigs = resolve(moduleDir, './configs');
  const packageConfigs = resolve(moduleDir, '../configs');
  const memoizeEnabled =
    options.memoizeConfigPaths ?? readBoolEnv('ESL_PIPELINE_CACHE_CONFIG', false);
  const cacheKey = memoizeEnabled
    ? JSON.stringify({
        cwd,
        configDir: options.configDir ? resolve(options.configDir) : undefined,
        presetsPath: options.presetsPath ? resolvePath(options.presetsPath, cwd) : undefined,
        voicesPath: options.voicesPath ? resolvePath(options.voicesPath, cwd) : undefined,
        studentsDir: options.studentsDir ? resolvePath(options.studentsDir, cwd) : undefined,
      })
    : null;
  const candidateConfigDirs = [
    options.configDir,
    process.env.ESL_PIPELINE_CONFIG_DIR,
    distConfigs,
    packageConfigs,
  ]
    .filter(Boolean)
    .map((dir) => resolve(String(dir)));

  const presetsPath =
    options.presetsPath && existsSync(resolvePath(options.presetsPath, cwd))
      ? resolvePath(options.presetsPath, cwd)
      : findFirstExistingPath(candidateConfigDirs.map((dir) => join(dir, 'presets.json')));

  if (!presetsPath) {
    throw new ConfigurationError(
      `Unable to locate presets.json. Checked: ${candidateConfigDirs
        .map((dir) => join(dir, 'presets.json'))
        .join(', ')}`,
    );
  }

  const voicesPath =
    options.voicesPath && existsSync(resolvePath(options.voicesPath, cwd))
      ? resolvePath(options.voicesPath, cwd)
      : findFirstExistingPath(candidateConfigDirs.map((dir) => join(dir, 'voices.yml')));

  if (!voicesPath) {
    throw new ConfigurationError(
      `Unable to locate voices.yml. Checked: ${candidateConfigDirs
        .map((dir) => join(dir, 'voices.yml'))
        .join(', ')}`,
    );
  }

  const studentsDir =
    options.studentsDir && existsSync(resolvePath(options.studentsDir, cwd))
      ? resolvePath(options.studentsDir, cwd)
      : findFirstExistingPath(candidateConfigDirs.map((dir) => join(dir, 'students')));

  if (!studentsDir) {
    throw new ConfigurationError(
      `Unable to locate students directory. Checked: ${candidateConfigDirs
        .map((dir) => join(dir, 'students'))
        .join(', ')}`,
    );
  }

  const configRoot = dirname(presetsPath);

  const result: ResolvedConfigPaths = {
    configRoot,
    presetsPath,
    voicesPath,
    studentsDir,
  };

  if (!memoizeEnabled || !cacheKey) {
    return result;
  }

  const currentMeta = {
    presets: statPath(presetsPath),
    voices: statPath(voicesPath),
    students: statPath(studentsDir),
  };

  const cached = configPathsCache.get(cacheKey);
  if (cached) {
    const fresh =
      cached.meta.presets.path === currentMeta.presets.path &&
      cached.meta.presets.exists === currentMeta.presets.exists &&
      cached.meta.presets.mtimeMs === currentMeta.presets.mtimeMs &&
      cached.meta.presets.size === currentMeta.presets.size &&
      cached.meta.voices.path === currentMeta.voices.path &&
      cached.meta.voices.exists === currentMeta.voices.exists &&
      cached.meta.voices.mtimeMs === currentMeta.voices.mtimeMs &&
      cached.meta.voices.size === currentMeta.voices.size &&
      cached.meta.students.path === currentMeta.students.path &&
      cached.meta.students.exists === currentMeta.students.exists &&
      cached.meta.students.mtimeMs === currentMeta.students.mtimeMs &&
      cached.meta.students.size === currentMeta.students.size;
    if (fresh) {
      return cached.result;
    }
  }

  configPathsCache.set(cacheKey, { result, meta: currentMeta });
  return result;
}

export type CreatePipelineOptions = ResolveConfigPathsOptions & {
  defaultOutDir?: string;
  manifestStore?: ManifestStore;
  configProvider?: ConfigProvider;
  configProviderConfig?: { type: 'remote'; options: RemoteConfigProviderOptions };
  manifestStoreConfig?: { type: 's3'; options: S3ManifestStoreOptions };
  logger?: PipelineLogger;
  metrics?: PipelineMetrics;
  speechPlanner?: SpeechPerformancePlanner;
  speechPlannerUnavailableReason?: SpeechPerformancePlannerFallbackReason;
  speechPlannerDebugLogPlan?: boolean;
  voiceRanker?: VoicePlanRanker;
};

export type PipelineNewAssignmentOptions = NewAssignmentFlags;
export type PipelineRerunOptions = RerunFlags;

export interface OrchestratorPipeline {
  configPaths: ResolvedConfigPaths;
  defaults: {
    presetsPath: string;
    voicesPath: string;
    outDir?: string;
  };
  manifestStore: ManifestStore;
  configProvider: ConfigProvider;
  logger: PipelineLogger;
  metrics: PipelineMetrics;
  newAssignment(
    flags: PipelineNewAssignmentOptions,
    callbacks?: AssignmentProgressCallbacks,
    dependencies?: Pick<OrchestratorDependencies, 'runId' | 'signal'>,
  ): Promise<Awaited<ReturnType<OrchestratorModule['newAssignment']>>>;
  rerunAssignment(
    flags: PipelineRerunOptions,
    dependencies?: Pick<OrchestratorDependencies, 'runId' | 'signal'>,
  ): Promise<Awaited<ReturnType<OrchestratorModule['rerunAssignment']>>>;
  planRerunAssignment(
    request: RerunPlanRequest,
    dependencies?: Pick<OrchestratorDependencies, 'runId'>,
  ): Promise<RerunPlanResult>;
  getAssignmentStatus(
    mdPath: string,
    dependencies?: Pick<OrchestratorDependencies, 'runId'>,
  ): Promise<Awaited<ReturnType<OrchestratorModule['getAssignmentStatus']>>>;
  executeNewAssignmentV2(
    request: NewAssignmentRequestV2,
    context?: OrchestratorV2ExecutionContext,
  ): Promise<Awaited<ReturnType<OrchestratorModule['executeNewAssignmentV2']>>>;
  executeRerunAssignmentV2(
    request: RerunAssignmentRequestV2,
    context?: OrchestratorV2ExecutionContext,
  ): Promise<Awaited<ReturnType<OrchestratorModule['executeRerunAssignmentV2']>>>;
  executeGetAssignmentStatusV2(
    request: GetAssignmentStatusRequestV2,
    context?: OrchestratorV2ExecutionContext,
  ): Promise<Awaited<ReturnType<OrchestratorModule['executeGetAssignmentStatusV2']>>>;
  executePlanRerunAssignmentV2(
    request: RerunPlanRequestV2,
    context?: OrchestratorV2ExecutionContext,
  ): Promise<Awaited<ReturnType<OrchestratorModule['executePlanRerunAssignmentV2']>>>;
}

export function createPipeline(options: CreatePipelineOptions = {}): OrchestratorPipeline {
  const configPaths = resolveConfigPaths(options);
  const defaults = {
    presetsPath: options.presetsPath
      ? resolvePath(options.presetsPath, options.cwd ?? process.cwd())
      : configPaths.presetsPath,
    voicesPath: options.voicesPath
      ? resolvePath(options.voicesPath, options.cwd ?? process.cwd())
      : configPaths.voicesPath,
    outDir: options.defaultOutDir
      ? resolvePath(options.defaultOutDir, options.cwd ?? process.cwd())
      : undefined,
  };

  // Add new validation checks as per the user's request, ensuring correct placement
  if (!existsSync(defaults.presetsPath)) {
    throw new ConfigurationError(`Presets file not found at ${defaults.presetsPath}`);
  }
  if (!existsSync(defaults.voicesPath)) {
    throw new ConfigurationError(`Voices file not found at ${defaults.voicesPath}`);
  }

  const manifestStore = resolveManifestStore(options);
  const configProvider = resolveConfigProvider(options, configPaths);
  const logger = options.logger ?? noopLogger;
  const metrics = options.metrics ?? noopMetrics;

  return {
    configPaths,
    defaults,
    manifestStore,
    configProvider,
    logger,
    metrics,
    async newAssignment(flags, callbacks, dependencies) {
      const { newAssignment } = await orchestratorModuleLoader();
      const merged: NewAssignmentFlags = {
        ...flags,
        presetsPath: flags.presetsPath ?? defaults.presetsPath,
        voices: flags.voices ?? defaults.voicesPath,
      };
      if (!merged.out && defaults.outDir) {
        merged.out = defaults.outDir;
      }
      return newAssignment(merged, callbacks, {
        manifestStore,
        configProvider,
        logger,
        metrics,
        runId: dependencies?.runId,
        signal: dependencies?.signal,
        speechPlanner: options.speechPlanner,
        speechPlannerUnavailableReason: options.speechPlannerUnavailableReason,
        speechPlannerDebugLogPlan: options.speechPlannerDebugLogPlan,
        voiceRanker: options.voiceRanker,
      });
    },
    async rerunAssignment(flags, dependencies) {
      const { rerunAssignment } = await orchestratorModuleLoader();
      const merged: RerunFlags = {
        ...flags,
        voices: flags.voices ?? defaults.voicesPath,
      };
      if (!merged.out && defaults.outDir) {
        merged.out = defaults.outDir;
      }
      return rerunAssignment(merged, {
        manifestStore,
        configProvider,
        logger,
        metrics,
        runId: dependencies?.runId,
        signal: dependencies?.signal,
        speechPlanner: options.speechPlanner,
        speechPlannerUnavailableReason: options.speechPlannerUnavailableReason,
        speechPlannerDebugLogPlan: options.speechPlannerDebugLogPlan,
        voiceRanker: options.voiceRanker,
      });
    },
    async planRerunAssignment(request, dependencies) {
      const { planRerunAssignment } = await orchestratorModuleLoader();
      return planRerunAssignment(request, {
        manifestStore,
        configProvider,
        logger,
        metrics,
        runId: dependencies?.runId,
      });
    },
    async getAssignmentStatus(mdPath: string, dependencies) {
      const { getAssignmentStatus } = await orchestratorModuleLoader();
      return getAssignmentStatus(mdPath, {
        manifestStore,
        configProvider,
        logger,
        metrics,
        runId: dependencies?.runId,
      });
    },
    async executeNewAssignmentV2(request, context = {}) {
      const { executeNewAssignmentV2 } = await orchestratorModuleLoader();
      const merged: NewAssignmentRequestV2 = {
        ...request,
        assignment: {
          ...request.assignment,
          presetsPath: request.assignment.presetsPath ?? defaults.presetsPath,
          voices: request.assignment.voices ?? defaults.voicesPath,
          out: request.assignment.out ?? defaults.outDir,
        },
      };

      return executeNewAssignmentV2(merged, {
        ...context,
        dependencies: {
          htmlPublicationCheckpoint: context.dependencies?.htmlPublicationCheckpoint,
          manifestStore,
          configProvider,
          logger,
          metrics,
          runId: context.dependencies?.runId,
          signal: context.dependencies?.signal,
          speechPlanner: options.speechPlanner,
          speechPlannerUnavailableReason: options.speechPlannerUnavailableReason,
          speechPlannerDebugLogPlan: options.speechPlannerDebugLogPlan,
          voiceRanker: options.voiceRanker,
        },
      });
    },
    async executeRerunAssignmentV2(request, context = {}) {
      const { executeRerunAssignmentV2 } = await orchestratorModuleLoader();
      const merged: RerunAssignmentRequestV2 = {
        ...request,
        assignment: {
          ...request.assignment,
          voices: request.assignment.voices ?? defaults.voicesPath,
          out: request.assignment.out ?? defaults.outDir,
        },
      };
      return executeRerunAssignmentV2(merged, {
        ...context,
        dependencies: {
          manifestStore,
          configProvider,
          logger,
          metrics,
          runId: context.dependencies?.runId,
          signal: context.dependencies?.signal,
          speechPlanner: options.speechPlanner,
          speechPlannerUnavailableReason: options.speechPlannerUnavailableReason,
          speechPlannerDebugLogPlan: options.speechPlannerDebugLogPlan,
          voiceRanker: options.voiceRanker,
        },
      });
    },
    async executeGetAssignmentStatusV2(request, context = {}) {
      const { executeGetAssignmentStatusV2 } = await orchestratorModuleLoader();
      return executeGetAssignmentStatusV2(request, {
        ...context,
        dependencies: {
          manifestStore,
          configProvider,
          logger,
          metrics,
          runId: context.dependencies?.runId,
          signal: context.dependencies?.signal,
        },
      });
    },
    async executePlanRerunAssignmentV2(request, context = {}) {
      const { executePlanRerunAssignmentV2 } = await orchestratorModuleLoader();
      return executePlanRerunAssignmentV2(request, {
        ...context,
        dependencies: {
          manifestStore,
          configProvider,
          logger,
          metrics,
          runId: context.dependencies?.runId,
          signal: context.dependencies?.signal,
        },
      });
    },
  };
}

function resolveManifestStore(options: CreatePipelineOptions): ManifestStore {
  if (options.manifestStore) return options.manifestStore;

  if (options.manifestStoreConfig?.type === 's3') {
    return new S3ManifestStore(options.manifestStoreConfig.options);
  }

  const config = resolveManifestStoreConfig({ cwd: options.cwd });
  if (config.type === 's3' && config.s3Options) {
    return new S3ManifestStore({
      bucket: config.s3Options.bucket,
      prefix: config.s3Options.prefix,
      region: config.s3Options.region,
      rootDir: config.s3Options.rootDir,
    });
  }

  return createFilesystemManifestStore();
}

function resolveConfigProvider(
  options: CreatePipelineOptions,
  configPaths: ResolvedConfigPaths,
): ConfigProvider {
  if (options.configProvider) return options.configProvider;

  if (options.configProviderConfig?.type === 'remote') {
    return new RemoteConfigProvider(options.configProviderConfig.options);
  }

  const envProvider = process.env.ESL_PIPELINE_CONFIG_PROVIDER?.toLowerCase();
  if (envProvider === 'remote' || envProvider === 'http') {
    const baseUrl = process.env.ESL_PIPELINE_CONFIG_ENDPOINT;
    if (!baseUrl) {
      throw new ConfigurationError(
        'ESL_PIPELINE_CONFIG_ENDPOINT must be set when ESL_PIPELINE_CONFIG_PROVIDER is remote/http.',
      );
    }
    return new RemoteConfigProvider({
      baseUrl,
      token: process.env.ESL_PIPELINE_CONFIG_TOKEN,
      presetsPath: process.env.ESL_PIPELINE_CONFIG_PRESETS_PATH,
      studentsPath: process.env.ESL_PIPELINE_CONFIG_STUDENTS_PATH,
      voicesPath: process.env.ESL_PIPELINE_CONFIG_VOICES_PATH,
      cacheTtlMs: parseNonNegativeIntEnv('ESL_PIPELINE_CONFIG_CACHE_TTL_MS'),
      staleIfErrorMs: parseNonNegativeIntEnv('ESL_PIPELINE_CONFIG_CACHE_STALE_IF_ERROR_MS'),
      conditionalRequests: parseBoolEnv('ESL_PIPELINE_CONFIG_CONDITIONAL_REQUESTS'),
    });
  }

  return createFilesystemConfigProvider({
    presetsPath: configPaths.presetsPath,
    voicesPath: configPaths.voicesPath,
    studentsDir: configPaths.studentsDir,
  });
}

function parseNonNegativeIntEnv(key: string): number | undefined {
  const raw = process.env[key];
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new ConfigurationError(`${key} must be a non-negative integer when set.`);
  }
  return parsed;
}

function parseBoolEnv(key: string): boolean | undefined {
  const raw = process.env[key];
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new ConfigurationError(
    `${key} must be one of: 1, 0, true, false, yes, no, on, off when set.`,
  );
}

function findFirstExistingPath(paths: string[]): string | undefined {
  for (const path of paths) {
    if (path && existsSync(path)) {
      return path;
    }
  }
  return undefined;
}

function resolvePath(input: string, base: string): string {
  return isAbsolute(input) ? input : resolve(base, input);
}

export function resolveManifestPath(mdPath: string): string {
  return manifestPathFor(mdPath);
}

export {
  type LoadEnvOptions,
  type LoadEnvSummary,
  loadEnvFiles,
  loadEnvFilesWithSummary,
} from '@esl-pipeline/shared-infrastructure';
