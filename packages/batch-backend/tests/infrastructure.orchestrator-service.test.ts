import { beforeEach, describe, expect, it, vi } from 'vitest';

import { assignmentFixture } from './assignment-v1.test-harness.js';

const ORCHESTRATOR_SERVICE_TEST_TIMEOUT_MS = 45_000;

/**
 * NOTE ON VITEST HOISTING:
 * - vi.mock() calls are hoisted before this module body.
 * - Mock factories MUST NOT close over later-defined bindings (TDZ).
 * - Keep factories simple; configure behaviors in beforeEach or tests.
 */

// Mock child_process.fork to prevent real worker process spawning
const mockChildProcess = {
  send: vi.fn(),
  on: vi.fn(),
  kill: vi.fn(),
  disconnect: vi.fn(),
  connected: true,
  pid: 12_345,
};

vi.mock('node:child_process', () => ({
  fork: vi.fn(() => mockChildProcess),
}));

// Hoisted, minimal mocks for env + orchestrator. No TDZ captures.
vi.mock('../src/config/env', () => ({
  loadConfig: vi.fn(),
}));

const newAssignmentMock = vi.fn();
const resolveJobOptionsMock = vi.fn();
const pipelineMock = {
  newAssignment: newAssignmentMock,
  configProvider: {
    loadPresets: vi.fn(),
    loadStudentProfiles: vi.fn(),
    resolveVoicesPath: vi.fn(),
  },
  configPaths: {
    configRoot: '/repo/packages/orchestrator/configs',
    presetsPath: '/repo/packages/orchestrator/configs/presets.json',
    voicesPath: '/repo/packages/orchestrator/configs/voices.yml',
    studentsDir: '/repo/packages/orchestrator/configs/students',
  },
};
vi.mock('@esl-pipeline/orchestrator', () => ({
  createPipeline: vi.fn().mockImplementation((_options: any) => pipelineMock),
  resolveJobOptions: resolveJobOptionsMock,
  resolveConfigPaths: vi.fn().mockReturnValue({
    configRoot: '/repo/packages/orchestrator/configs',
    presetsPath: '/repo/packages/orchestrator/configs/presets.json',
    voicesPath: '/repo/packages/orchestrator/configs/voices.yml',
    studentsDir: '/repo/packages/orchestrator/configs/students',
  }),
}));

// Logger and metrics: keep simple and isolated from TDZ.
vi.mock('../src/infrastructure/logger', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    child: vi.fn().mockReturnValue({
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
    }),
  },
}));

vi.mock('../src/infrastructure/metrics', () => ({
  metrics: {
    increment: vi.fn(),
    timing: vi.fn(),
  },
}));

// Helper functions to simulate worker process behavior
function simulateWorkerSuccess(result: any) {
  const onMessageHandler = mockChildProcess.on.mock.calls.find(
    (call) => call[0] === 'message',
  )?.[1];
  if (onMessageHandler) {
    onMessageHandler({ type: 'success', result });
  }
}

function simulateWorkerError(error: { message: string; stack?: string; name?: string }) {
  const onMessageHandler = mockChildProcess.on.mock.calls.find(
    (call) => call[0] === 'message',
  )?.[1];
  if (onMessageHandler) {
    onMessageHandler({ type: 'error', error });
  }
}

describe('infrastructure/orchestrator-service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset cached pipeline inside SUT by re-importing module after mocks.
    // Each test dynamically imports to avoid sharing state.
  });

  it('getPipeline creates pipeline once, maps env, and caches result', {
    timeout: ORCHESTRATOR_SERVICE_TEST_TIMEOUT_MS,
  }, async () => {
    const { loadConfig } = await import('../src/config/env.js');
    const { createPipeline } = await import('@esl-pipeline/orchestrator');

    (loadConfig as any).mockReturnValue({
      orchestrator: {
        manifestStore: 'filesystem',
        configProvider: 'local',
      },
    });

    const { getPipeline } = await import('../src/infrastructure/orchestrator-service.js');

    const p1 = getPipeline();
    const p2 = getPipeline();

    expect(loadConfig).toHaveBeenCalledTimes(1);
    expect(createPipeline).toHaveBeenCalledTimes(1);
    expect(p1).toBe(p2);
  });

  it('extends the Share watchdog only on heartbeat and rejects a stalled child', async () => {
    const { runAssignmentJob } = await import('../src/infrastructure/orchestrator-service.js');
    vi.useFakeTimers();
    try {
      const result = runAssignmentJob(
        {
          jobId: 'fixture',
          shareAttempt: 'attempt',
          md: 'fixture.md',
          assignment: assignmentFixture(),
        },
        'fixture',
      );
      const message = mockChildProcess.on.mock.calls.find(([event]) => event === 'message')![1];
      vi.advanceTimersByTime(50_000);
      message({ type: 'heartbeat' });
      vi.advanceTimersByTime(50_000);
      expect(mockChildProcess.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(10_000);
      await expect(result).rejects.toThrow('heartbeat lost');
      expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a clean child exit without an IPC result', async () => {
    const { runAssignmentJob } = await import('../src/infrastructure/orchestrator-service.js');
    const result = runAssignmentJob(
      { jobId: 'fixture', md: 'fixture.md', assignment: assignmentFixture() },
      'fixture',
    );
    const onExit = mockChildProcess.on.mock.calls.find(([event]) => event === 'exit')![1];
    onExit(0);
    await expect(result).rejects.toThrow('without an IPC result');
  });

  it('runAssignmentJob calls pipeline.newAssignment with expected flags and dependencies and returns manifestPath', async () => {
    const { loadConfig } = await import('../src/config/env.js');
    const { getPipeline, runAssignmentJob } = await import(
      '../src/infrastructure/orchestrator-service.js'
    );

    (loadConfig as any).mockReturnValue({
      orchestrator: {
        manifestStore: 'filesystem',
        configProvider: 'local',
      },
    });

    // Ensure pipeline is initialized
    getPipeline();

    newAssignmentMock.mockResolvedValue({ manifestPath: '/manifests/job-1.json' });

    // Start the job (returns a promise that will be resolved by worker simulation)
    const resultPromise = runAssignmentJob(
      {
        jobId: 'job-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
        preset: 'b1-default',
        withTts: true,
        upload: 's3',
      },
      'run-1',
    );

    // Simulate worker success
    simulateWorkerSuccess({ manifestPath: '/manifests/job-1.json' });

    const result = await resultPromise;

    expect(result).toEqual({ manifestPath: '/manifests/job-1.json' });
    expect(mockChildProcess.send).toHaveBeenNthCalledWith(1, {
      type: 'run',
      executionMode: 'new_assignment',
      payload: {
        jobId: 'job-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
        preset: 'b1-default',
        withTts: true,
        upload: 's3',
      },
      runId: 'run-1',
    });
  });

  it('runAssignmentJob rethrows when pipeline.newAssignment fails', async () => {
    const { loadConfig } = await import('../src/config/env.js');
    const { getPipeline, runAssignmentJob } = await import(
      '../src/infrastructure/orchestrator-service.js'
    );

    (loadConfig as any).mockReturnValue({
      orchestrator: {
        manifestStore: 'filesystem',
        configProvider: 'local',
      },
    });

    getPipeline();

    const error = new Error('pipeline failed');
    newAssignmentMock.mockRejectedValue(error);

    // Start the job (returns a promise that will be rejected by worker simulation)
    const resultPromise = runAssignmentJob(
      {
        jobId: 'job-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
      },
      'run-2',
    );

    // Simulate worker error - pass the error as a structured object
    // The orchestrator-service will construct new Error(msg.error.message)
    simulateWorkerError({ message: 'pipeline failed' });

    await expect(resultPromise).rejects.toMatchObject({ message: 'pipeline failed' });
  });

  it('runAssignmentJob rejects immediately when signal is already aborted', async () => {
    const { runAssignmentJob } = await import('../src/infrastructure/orchestrator-service.js');

    const controller = new AbortController();
    controller.abort('user requested stop');

    await expect(
      runAssignmentJob(
        {
          jobId: 'job-1',
          assignment: assignmentFixture(),
          md: 'fixtures/ok.md',
        },
        'run-aborted',
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({
      name: 'PipelineCancelledError',
      message: 'cancelled: user requested stop',
    });
  });

  it('runAssignmentJob forwards abort signal to worker and rejects as cancelled', async () => {
    const { runAssignmentJob } = await import('../src/infrastructure/orchestrator-service.js');
    const controller = new AbortController();

    const resultPromise = runAssignmentJob(
      {
        jobId: 'job-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
      },
      'run-cancel',
      { signal: controller.signal },
    );

    controller.abort('cancelled by action');

    await expect(resultPromise).rejects.toMatchObject({
      name: 'PipelineCancelledError',
      message: 'cancelled: cancelled by action',
    });

    expect(mockChildProcess.send).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ type: 'run' }),
    );
    expect(mockChildProcess.send).toHaveBeenNthCalledWith(2, {
      type: 'abort',
      reason: 'cancelled by action',
    });
  });

  it('runRerunAssignmentJob forwards rerun payload and execution mode to worker', async () => {
    const { runRerunAssignmentJob } = await import('../src/infrastructure/orchestrator-service.js');

    const resultPromise = runRerunAssignmentJob(
      {
        jobId: 'job-rerun-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
        manifestMd: 'fixtures/source.md',
        republishOnly: true,
        upload: 's3',
      },
      'run-rerun-1',
    );

    simulateWorkerSuccess({ manifestPath: '/manifests/job-rerun-1.json' });
    const result = await resultPromise;

    expect(result).toEqual({ manifestPath: '/manifests/job-rerun-1.json' });
    expect(mockChildProcess.send).toHaveBeenCalledWith({
      type: 'run',
      executionMode: 'rerun',
      payload: {
        jobId: 'job-rerun-1',
        assignment: assignmentFixture(),
        md: 'fixtures/ok.md',
        manifestMd: 'fixtures/source.md',
        republishOnly: true,
        upload: 's3',
      },
      runId: 'run-rerun-1',
    });
  });

  it('isManifestBucketMissingError detects provider identity from name, causeName, and code', async () => {
    const { isManifestBucketMissingError } = await import(
      '../src/infrastructure/orchestrator-service.js'
    );

    const byName = new Error('bucket missing');
    byName.name = 'NoSuchBucket';
    expect(isManifestBucketMissingError(byName)).toBe(true);

    expect(
      isManifestBucketMissingError({
        message: 'bucket missing',
        causeName: 'PermanentRedirect',
      }),
    ).toBe(true);

    expect(
      isManifestBucketMissingError({
        message: 'bucket missing',
        code: 'NoSuchBucket',
      }),
    ).toBe(true);
  });

  it('getJobOptionsFromOrchestrator delegates to orchestrator metadata helper', async () => {
    const { loadConfig } = await import('../src/config/env.js');
    const { getPipeline, getJobOptionsFromOrchestrator } = await import(
      '../src/infrastructure/orchestrator-service.js'
    );

    (loadConfig as any).mockReturnValue({
      orchestrator: {
        manifestStore: 'filesystem',
        configProvider: 'local',
      },
    });

    resolveJobOptionsMock.mockResolvedValue({
      presets: ['alpha'],
      voiceAccents: [],
      voices: [],
      uploadOptions: ['auto', 's3', 'none'],
      ttsStrategies: ['auto'],
    });

    getPipeline();
    const result = await getJobOptionsFromOrchestrator();

    expect(resolveJobOptionsMock).toHaveBeenCalledWith(pipelineMock);
    expect(result.presets).toEqual(['alpha']);
  });
});
