import { createHash } from 'node:crypto';

import type { AcousticTarget } from '../../src/domain/acoustic-attempt-repository.js';
import {
  type AcousticExecution,
  type AcousticJobApi,
  createGoogleAcousticApi,
} from '../../src/infrastructure/acoustic-job-api.js';

/** Cloud Run and Cloud Storage as seen through fetch. Shapes follow the observed REST answers. */
export const FAKE_TARGET = {
  project: 'fake-project',
  projectNumber: '123456789012',
  region: 'asia-southeast1',
  job: 'fake-acoustic',
  bucket: 'fake-acoustic-bucket',
  image: `asia-southeast1-docker.pkg.dev/fake-project/acoustic/worker@sha256:${'c'.repeat(64)}`,
  serviceAccount: 'worker@fake-project.iam.gserviceaccount.com',
};

type WorkerResult =
  | { status: 'succeeded'; plan: unknown }
  | { status: 'abstained' | 'failed'; reason: string }
  /** The task ends without writing any file. */
  | 'crashed'
  /** The task is still running. */
  | 'running';

type LaunchAnswer = 'ok' | 'lost' | 'lost_without_execution' | 'never_connected' | number;

const task = (env: { name: string; value: string }[], image = FAKE_TARGET.image) => ({
  containers: [
    {
      image,
      env,
      resources: { limits: { cpu: '4', 'nvidia.com/gpu': '1', memory: '16Gi' } },
    },
  ],
  maxRetries: 0,
  timeout: '300s',
  serviceAccount: FAKE_TARGET.serviceAccount,
  executionEnvironment: 'EXECUTION_ENVIRONMENT_GEN2',
  nodeSelector: { accelerator: 'nvidia-l4' },
  gpuZonalRedundancyDisabled: true,
  sandboxes: {},
});

export class FakeAcousticCloud {
  readonly objects = new Map<string, { bytes: Buffer; generation: string }>();
  readonly executions: AcousticExecution[] = [];
  readonly calls: string[] = [];
  readonly cancelled: string[] = [];
  launches = 0;
  launchAnswer: LaunchAnswer = 'ok';
  result: (request: { sha256: string }) => WorkerResult = () => 'running';
  /** Runs when the audio has been received, before it becomes an object. */
  beforeStore: (() => Promise<void>) | undefined;
  jobChanges: { etag?: string } = {};
  image = FAKE_TARGET.image;
  /** Runs before each answer, with the method and path. */
  onCall: ((call: string) => Promise<void>) | undefined;
  /** Runs after the database permitted a launch, before the caller learns about it. */
  afterPermission: (() => Promise<void>) | undefined;
  /** Added to the monotonic clock of the callers. */
  pausedMs = 0;
  /** Claim and outcome files answer 403, while every other storage operation works. */
  resultsUnreadable = false;
  /** Deleting an object answers 403. */
  deletesRefused = false;
  private generation = 1_700_000_000_000_000;

  readonly createApi = (target: AcousticTarget): AcousticJobApi => {
    const api = createGoogleAcousticApi({
      target,
      getAccessToken: async () => 'fake-token',
      fetch: this.fetch as typeof fetch,
      now: () => performance.now() + this.pausedMs,
    });
    const authorizeThenWait = async (authorize: () => Promise<void>) => {
      await authorize();
      const hook = this.afterPermission;
      this.afterPermission = undefined;
      await hook?.();
    };
    return {
      ...api,
      runJob: (args) => api.runJob({ ...args, authorize: () => authorizeThenWait(args.authorize) }),
    };
  };

  get audioObjects(): string[] {
    return [...this.objects]
      .filter(([name, object]) => !name.endsWith('.json') && object.bytes.length > 0)
      .map(([name]) => name);
  }

  job() {
    return {
      name: `projects/${FAKE_TARGET.project}/locations/${FAKE_TARGET.region}/jobs/${FAKE_TARGET.job}`,
      generation: '1',
      observedGeneration: '1',
      etag: '"job-etag"',
      terminalCondition: { type: 'Ready', state: 'CONDITION_SUCCEEDED' },
      template: {
        parallelism: 1,
        taskCount: 1,
        template: task([{ name: 'ACOUSTIC_BUCKET', value: FAKE_TARGET.bucket }], this.image),
      },
      latestCreatedExecution: {},
      satisfiesPzs: true,
      ...this.jobChanges,
    };
  }

  bucket(): Record<string, unknown> {
    return {
      kind: 'storage#bucket',
      name: FAKE_TARGET.bucket,
      projectNumber: FAKE_TARGET.projectNumber,
      location: 'ASIA-SOUTHEAST1',
      locationType: 'region',
      storageClass: 'STANDARD',
      lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 1 } }] },
      softDeletePolicy: { retentionDurationSeconds: '0' },
      iamConfiguration: {
        uniformBucketLevelAccess: { enabled: true },
        publicAccessPrevention: 'enforced',
      },
      satisfiesPZS: true,
    };
  }

  /** End an execution the way the platform and the worker would. */
  finish(execution: AcousticExecution, result: Exclude<WorkerResult, 'running'> | 'cancelled') {
    const text = this.requestOf(execution);
    const { attemptId } = JSON.parse(text) as { attemptId: string };
    const succeeded = typeof result === 'object' && result.status !== 'failed';
    if (typeof result === 'object') {
      const token = 'claim-token';
      this.store(`attempts/${attemptId}/claim.json`, {
        schema: 'esl-acoustic-claim-v2',
        request: text,
        execution: execution.name.split('/').at(-1),
        token,
      });
      this.store(`attempts/${attemptId}/outcome.json`, {
        ...result,
        timings: { process_s: 1.5 },
        schema: 'esl-acoustic-outcome-v2',
        request: text,
        claimToken: token,
      });
    }
    execution.completionTime = '2026-01-01T00:01:00Z';
    execution.conditions = [
      { type: 'Completed', state: succeeded ? 'CONDITION_SUCCEEDED' : 'CONDITION_FAILED' },
    ];
    delete execution.runningCount;
    if (succeeded) execution.succeededCount = 1;
    else if (result === 'cancelled') execution.cancelledCount = 1;
    else execution.failedCount = 1;
  }

  private requestOf(execution: AcousticExecution): string {
    const env = execution.template?.containers?.[0]?.env ?? [];
    return env.find((item) => item.name === 'ACOUSTIC_REQUEST')?.value ?? '';
  }

  private store(name: string, content: unknown) {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(JSON.stringify(content));
    this.generation += 1;
    this.objects.set(name, { bytes, generation: String(this.generation) });
  }

  private launch(request: string): AcousticExecution {
    const index = this.executions.length + 1;
    const execution: AcousticExecution = {
      name: `${this.job().name}/executions/${FAKE_TARGET.job}-e${index}`,
      parallelism: 1,
      taskCount: 1,
      createTime: '2026-01-01T00:00:00Z',
      template: task(
        [
          { name: 'ACOUSTIC_BUCKET', value: FAKE_TARGET.bucket },
          { name: 'ACOUSTIC_REQUEST', value: request },
        ],
        this.image,
      ),
      conditions: [{ type: 'Started', state: 'CONDITION_SUCCEEDED' }],
      runningCount: 1,
    };
    this.executions.push(execution);
    const parsed = JSON.parse(request) as { sha256: string; input: string; generation: string };
    // The worker reads exactly this generation, so it must exist when the launch is sent.
    if (this.objects.get(parsed.input)?.generation !== parsed.generation) {
      throw new Error('The launch names an input generation that does not exist.');
    }
    const result = this.result(parsed);
    if (result !== 'running') this.finish(execution, result);
    return execution;
  }

  private readonly fetch = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    this.calls.push(`${method} ${path}`);
    await this.onCall?.(`${method} ${path}`);
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const missing = () => json({ error: { message: 'private detail' } }, 404);
    const job = this.job();

    if (url.hostname === 'run.googleapis.com') {
      const resource = path.slice('/v2/'.length);
      if (resource === job.name) return json(job);
      if (resource === `${job.name}:run`) return this.answerLaunch(String(init.body), job.etag);
      if (resource === `${job.name}/executions`) return json({ executions: this.executions });
      const name = resource.replace(/:cancel$/, '');
      const execution = this.executions.find((item) => item.name === name);
      if (!execution) return missing();
      if (resource.endsWith(':cancel')) this.cancelled.push(name);
      return json(execution);
    }

    const bucketPath = `/storage/v1/b/${FAKE_TARGET.bucket}`;
    if (path === bucketPath) return json(this.bucket());
    if (path === `/upload${bucketPath}/o`) {
      const bytes = Buffer.from(await new Response(init.body as never).arrayBuffer());
      if (bytes.length > 0) {
        const hook = this.beforeStore;
        this.beforeStore = undefined;
        await hook?.();
      }
      const name = url.searchParams.get('name') ?? '';
      if (url.searchParams.get('ifGenerationMatch') !== '0' || this.objects.has(name)) {
        return json({}, 412);
      }
      this.store(name, bytes);
      return json({});
    }
    const name = path.slice(`${bucketPath}/o/`.length);
    const object = this.objects.get(name);
    if (this.resultsUnreadable && url.searchParams.get('alt') === 'media') return json({}, 403);
    if (this.deletesRefused && method === 'DELETE') return json({}, 403);
    if (!object) return missing();
    if (method === 'DELETE') {
      if (url.searchParams.get('generation') !== object.generation) return missing();
      this.objects.delete(name);
      return new Response(null, { status: 204 });
    }
    if (url.searchParams.get('alt') === 'media') return new Response(new Uint8Array(object.bytes));
    return json({
      generation: object.generation,
      size: String(object.bytes.length),
      md5Hash: createHash('md5').update(object.bytes).digest('base64'),
    });
  };

  private answerLaunch(body: string, etag: string): Response {
    const answer = this.launchAnswer;
    this.launches += 1;
    if (typeof answer === 'number') return new Response('private detail', { status: answer });
    if (answer === 'never_connected') {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }
    if (answer === 'lost_without_execution') throw new TypeError('fetch failed');
    const parsed = JSON.parse(body) as {
      etag: string;
      overrides: { containerOverrides: { env: { name: string; value: string }[] }[] };
    };
    if (parsed.etag !== etag) return new Response(null, { status: 412 });
    const execution = this.launch(parsed.overrides.containerOverrides[0]?.env[0]?.value ?? '');
    if (answer === 'lost') throw new TypeError('fetch failed');
    return new Response(
      JSON.stringify({
        name: `projects/${FAKE_TARGET.project}/locations/${FAKE_TARGET.region}/operations/op-1`,
        metadata: { name: execution.name },
      }),
    );
  }
}
