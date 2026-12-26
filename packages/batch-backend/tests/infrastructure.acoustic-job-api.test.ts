import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AwsClient } from 'google-auth-library';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  acousticBucketDrift,
  acousticExecutionEnded,
  acousticInputProblem,
  acousticJobDrift,
  acousticRequestText,
  acousticTerminal,
  judgeAcousticResult,
} from '../src/application/acoustic-job-contract.js';
import {
  ACOUSTIC_JOB_ELEVENLABS_PROFILE,
  MIXED_ELEVENLABS_PROFILE,
  resolveTranscriptionRoute,
} from '../src/application/transcription-routing.js';
import { loadConfig } from '../src/config/env.js';
import type { AcousticAttempt } from '../src/domain/acoustic-attempt-repository.js';
import {
  ACOUSTIC_WORKER_PROFILE,
  type AcousticJobResource,
  checkAcousticIdentity,
  createGoogleAcousticApi,
  loadAcousticGoogleAuth,
} from '../src/infrastructure/acoustic-job-api.js';
import { FAKE_TARGET, FakeAcousticCloud } from './support/fake-acoustic-cloud.js';

const target = { ...FAKE_TARGET, profile: ACOUSTIC_WORKER_PROFILE };
const PREFIX = 'ESL_STT_ACOUSTIC_JOB_';
const settings: Record<string, string> = {
  PROJECT_ID: FAKE_TARGET.project,
  PROJECT_NUMBER: FAKE_TARGET.projectNumber,
  REGION: FAKE_TARGET.region,
  NAME: FAKE_TARGET.job,
  BUCKET: FAKE_TARGET.bucket,
  IMAGE: FAKE_TARGET.image,
  SERVICE_ACCOUNT: FAKE_TARGET.serviceAccount,
  CREDENTIALS_FILE: '/run/secrets/acoustic.json',
  DAILY_LAUNCH_LIMIT: '20',
};
const stubSettings = (changes: Record<string, string> = {}) => {
  for (const [name, value] of Object.entries({ ...settings, ...changes })) {
    vi.stubEnv(PREFIX + name, value);
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('acoustic Job configuration and routing', () => {
  it('changes nothing while the backend is not configured', () => {
    const config = loadConfig();
    expect(config.stt.acousticJob).toBeUndefined();
    expect(
      resolveTranscriptionRoute({
        config,
        topology: 'mixed_recording',
        requestedProvider: 'elevenlabs',
      }).profile,
    ).toBe(MIXED_ELEVENLABS_PROFILE);
  });

  it('selects the Job for new runs and keeps the profile of existing runs', () => {
    stubSettings();
    const route = (pinnedProfile?: string) =>
      resolveTranscriptionRoute({
        config: loadConfig(),
        topology: 'mixed_recording',
        requestedProvider: 'elevenlabs',
        pinnedProfile,
      }).profile;
    expect(route()).toBe(MIXED_ELEVENLABS_PROFILE);
    expect(route(ACOUSTIC_JOB_ELEVENLABS_PROFILE)).toBe(ACOUSTIC_JOB_ELEVENLABS_PROFILE);
    vi.stubEnv('ESL_STT_ACOUSTIC_BACKEND', 'cloud_run_job');
    expect(route()).toBe(ACOUSTIC_JOB_ELEVENLABS_PROFILE);
    expect(route(MIXED_ELEVENLABS_PROFILE)).toBe(MIXED_ELEVENLABS_PROFILE);
  });

  it.each([
    [{ BUCKET: '' }, 'BUCKET'],
    [{ IMAGE: 'example/worker:latest' }, 'IMAGE'],
    [{ DAILY_LAUNCH_LIMIT: '' }, 'DAILY_LAUNCH_LIMIT'],
  ])('refuses incomplete settings %j', (changes, name) => {
    stubSettings(changes as Record<string, string>);
    expect(() => loadConfig()).toThrow(PREFIX + name);
  });

  it('refuses a selected backend without settings', () => {
    vi.stubEnv('ESL_STT_ACOUSTIC_BACKEND', 'cloud_run_job');
    expect(() => loadConfig()).toThrow('Missing or invalid acoustic Job settings');
  });
});

describe('acoustic Google credentials', () => {
  const federation = {
    type: 'external_account',
    audience:
      '//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/pool/providers/aws',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/caller@fake-project.iam.gserviceaccount.com:generateAccessToken',
    credential_source: { environment_id: 'aws1' },
  };
  const load = async (content: unknown) => {
    const directory = await mkdtemp(join(tmpdir(), 'esl-acoustic-auth-'));
    try {
      const file = join(directory, 'credentials.json');
      await writeFile(file, JSON.stringify(content));
      return await loadAcousticGoogleAuth(file, 'fake-project');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };

  it('accepts AWS federation for this project only', async () => {
    await expect(load(federation)).resolves.toBeDefined();
    for (const change of [
      { type: 'service_account', private_key: 'not-a-key' },
      { token_url: 'https://attacker.test/token' },
      {
        service_account_impersonation_url: federation.service_account_impersonation_url.replace(
          'fake-project',
          'other-project',
        ),
      },
    ]) {
      await expect(load({ ...federation, ...change })).rejects.toThrow('Invalid acoustic Job');
    }
  });

  it('reads EC2 credentials with an IMDSv2 token, and only from the known address', async () => {
    const tokenUrl = 'http://169.254.169.254/latest/api/token';
    const withTokenUrl = (url: string) => ({
      ...federation,
      credential_source: { environment_id: 'aws1', imdsv2_session_token_url: url },
    });
    for (const url of ['http://attacker.test/latest/api/token', '']) {
      await expect(load(withTokenUrl(url))).rejects.toThrow('Invalid acoustic Job');
    }

    for (const name of [
      'AWS_REGION',
      'AWS_DEFAULT_REGION',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
    ]) {
      vi.stubEnv(name, '');
    }
    const client = (await (await load(withTokenUrl(tokenUrl))).getClient()) as AwsClient;
    const requests: { method?: string; url: string; token: string | null }[] = [];
    vi.spyOn(client.transporter, 'request').mockImplementation((async (options: {
      method?: string;
      url: string;
      headers?: ConstructorParameters<typeof Headers>[0];
    }) => {
      const token = new Headers(options.headers).get('x-aws-ec2-metadata-token');
      requests.push({ method: options.method, url: options.url, token });
      if (options.url === tokenUrl) return { data: 'session' };
      if (options.url.endsWith('/availability-zone')) return { data: 'ap-southeast-1a' };
      if (options.url.endsWith('/security-credentials')) return { data: 'role' };
      return { data: { AccessKeyId: 'id', SecretAccessKey: 'fake', Token: 'temporary' } };
    }) as never);
    await client.retrieveSubjectToken();
    const reads = requests.filter(({ url }) => url !== tokenUrl);
    expect(requests[0]).toMatchObject({ method: 'PUT', url: tokenUrl });
    expect(reads).toHaveLength(3);
    expect(reads.every(({ token }) => token === 'session')).toBe(true);
  });

  it('signs with the dedicated AWS identity only, also when its file is missing', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'SHARED');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'shared-fake');
    vi.stubEnv('AWS_REGION', 'us-east-1');
    const directory = await mkdtemp(join(tmpdir(), 'esl-acoustic-aws-'));
    const identity = join(directory, 'aws.json');
    const writeIdentity = (AccessKeyId: string) =>
      writeFile(identity, JSON.stringify({ Version: 1, AccessKeyId, SecretAccessKey: 'fake' }));
    const source = { environment_id: 'aws1', aws_credentials_file: identity };
    try {
      await writeIdentity('DEDICATED');
      const auth = await load({
        ...federation,
        credential_source: { ...source, aws_region: 'ap-southeast-1' },
      });
      const client = (await auth.getClient()) as AwsClient;
      const subject = async () => decodeURIComponent(await client.retrieveSubjectToken());
      const first = await subject();
      expect(first).toContain('Credential=DEDICATED/');
      expect(first).toContain('sts.ap-southeast-1.amazonaws.com');
      expect(first).not.toContain('SHARED');

      await writeIdentity('REPLACED');
      expect(await subject()).toContain('Credential=REPLACED/');

      await writeFile(identity, 'private detail');
      const error = await client.retrieveSubjectToken().catch((reason: unknown) => reason);
      expect(String(error)).toContain('dedicated AWS credentials');
      expect(String(error)).not.toContain('private detail');
      await rm(identity);
      await expect(client.retrieveSubjectToken()).rejects.toThrow('dedicated AWS credentials');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    for (const incomplete of [
      source,
      { ...source, aws_credentials_file: 'relative.json', aws_region: 'ap-southeast-1' },
      { ...source, aws_region: 'attacker.test/' },
      { environment_id: 'aws1', aws_region: 'ap-southeast-1' },
    ]) {
      await expect(load({ ...federation, credential_source: incomplete })).rejects.toThrow(
        'Invalid acoustic Job',
      );
    }
  });

  describe('in production', () => {
    const federationFile = '/app/secrets-acoustic/google-federation.json';
    const awsFile = '/app/secrets-acoustic/aws-credentials.json';
    const dedicated = {
      environment_id: 'aws1',
      aws_credentials_file: awsFile,
      aws_region: 'ap-southeast-1',
    };
    const reading = (files: Record<string, string>) =>
      vi.fn(async (file: string) => {
        const content = files[file];
        if (content === undefined) throw new Error(`ENOENT ${file}`);
        return content;
      });
    const federated = (credentialSource: object) =>
      JSON.stringify({ ...federation, credential_source: credentialSource });
    const key = JSON.stringify({ AccessKeyId: 'DEDICATED', SecretAccessKey: 'fake' });

    beforeEach(() => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'SHARED');
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'shared-fake');
      vi.stubEnv('AWS_REGION', 'us-east-1');
    });

    it.each([
      [
        'a generated file without our settings',
        {
          environment_id: 'aws1',
          region_url: 'http://169.254.169.254/latest/meta-data/placement/availability-zone',
          url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials',
          regional_cred_verification_url:
            'https://sts.{region}.amazonaws.com?Action=GetCallerIdentity&Version=2011-06-15',
        },
      ],
      ['no region', { environment_id: 'aws1', aws_credentials_file: awsFile }],
      ['no AWS file', { environment_id: 'aws1', aws_region: 'ap-southeast-1' }],
      ['a bad region', { ...dedicated, aws_region: 'attacker.test/' }],
      ['a shared mount', { ...dedicated, aws_credentials_file: '/app/secrets/aws.json' }],
    ])('rejects %s before a signer exists', async (_name, credentialSource) => {
      const read = reading({ [federationFile]: federated(credentialSource), [awsFile]: key });
      for (const use of [loadAcousticGoogleAuth, checkAcousticIdentity]) {
        await expect(use(federationFile, 'fake-project', read)).rejects.toThrow(
          'Invalid acoustic Job',
        );
      }
      expect(read).not.toHaveBeenCalledWith(awsFile);
    });

    it('rejects a federation file at another path', async () => {
      const other = '/app/secrets/google-federation.json';
      const read = reading({ [other]: federated(dedicated), [awsFile]: key });
      await expect(loadAcousticGoogleAuth(other, 'fake-project', read)).rejects.toThrow(
        'Invalid acoustic Job',
      );
    });

    it('signs with the dedicated key only', async () => {
      const read = reading({ [federationFile]: federated(dedicated), [awsFile]: key });
      await expect(
        checkAcousticIdentity(federationFile, 'fake-project', read),
      ).resolves.toBeUndefined();
      const auth = await loadAcousticGoogleAuth(federationFile, 'fake-project', read);
      const client = (await auth.getClient()) as AwsClient;
      const subject = decodeURIComponent(await client.retrieveSubjectToken());
      expect(subject).toContain('Credential=DEDICATED/');
      expect(subject).not.toContain('SHARED');
    });

    it('reports unreadable files without their content', async () => {
      const cases: [Record<string, string>, string][] = [
        [{ [federationFile]: 'private detail' }, 'federation file is not readable'],
        [
          { [federationFile]: federated(dedicated), [awsFile]: 'private detail' },
          'dedicated AWS credentials',
        ],
        [{ [federationFile]: federated(dedicated) }, 'dedicated AWS credentials'],
      ];
      for (const [files, message] of cases) {
        const error = await checkAcousticIdentity(
          federationFile,
          'fake-project',
          reading(files),
        ).catch((reason: unknown) => reason);
        expect(String(error)).toContain(message);
        expect(String(error)).not.toContain('private detail');
      }
    });
  });
});

describe('acoustic Google API', () => {
  const answering = (answer: () => Response | Promise<Response>) =>
    createGoogleAcousticApi({
      target,
      getAccessToken: async () => 'fake-token',
      fetch: (async () => answer()) as typeof fetch,
    });

  it('keeps private response text out of errors and off the retryable status field', async () => {
    const api = answering(() => new Response('private detail', { status: 503 }));
    const error = await api.getBucket().catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: 'get bucket: HTTP 503', httpStatus: 503 });
    expect(error).not.toHaveProperty('status');
    expect(error).not.toHaveProperty('code');
  });

  it('refuses resources of another Job and an execution list that never ends', async () => {
    const foreign = `projects/${target.project}/locations/${target.region}/jobs/other/executions/e1`;
    await expect(answering(() => Response.json({})).getExecution(foreign)).rejects.toThrow(
      'foreign resource',
    );
    const list = answering(() => Response.json({ executions: [{ name: foreign }] }));
    await expect(list.listExecutions()).rejects.toThrow('foreign resource');
    const endless = answering(() => Response.json({ nextPageToken: 'again' }));
    await expect(endless.listExecutions()).rejects.toThrow('list executions');
  });

  it('does not send the launch when permission is refused', async () => {
    const send = vi.fn();
    const api = createGoogleAcousticApi({ target, getAccessToken: async () => 't', fetch: send });
    const authorize = async () => {
      throw new Error('no permission');
    };
    await expect(api.runJob({ etag: 'e', request: '{}', authorize })).rejects.toThrow(
      'no permission',
    );
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['late', 'after an abort'])('does not use a permission that arrives %s', async (when) => {
    const send = vi.fn();
    const controller = new AbortController();
    let time = 0;
    const api = createGoogleAcousticApi({
      target,
      getAccessToken: async () => 't',
      fetch: send,
      now: () => time,
    });
    const authorize = async () => {
      if (when === 'late') time += 10_001;
      else controller.abort(new Error('lease lost'));
    };
    await expect(
      api.runJob({ etag: 'e', request: '{}', authorize, signal: controller.signal }),
    ).rejects.toMatchObject({ notSent: true });
    expect(send).not.toHaveBeenCalled();
  });

  it('stops waiting when the caller aborts, even if the transport ignores the signal', async () => {
    const controller = new AbortController();
    const waiting = answering(() => new Promise<Response>(() => undefined)).getJob(
      controller.signal,
    );
    controller.abort(new Error('lease lost'));
    await expect(waiting).rejects.toThrow('lease lost');
  });
});

describe('acoustic result contract', () => {
  const sha256 = 'a'.repeat(64);
  const cloud = new FakeAcousticCloud();
  const attempt = {
    id: '1'.repeat(40),
    target,
    audioSha256: sha256,
    audioBytes: 10,
    inputObject: '2'.repeat(32),
    inputGeneration: '7',
    executionName: 'projects/p/locations/r/jobs/j/executions/e1',
    executionDrift: [],
    terminal: { platformSucceeded: true, succeeded: 1, failed: 0, cancelled: 0, retried: 0 },
  } as unknown as AcousticAttempt;
  const plan = {
    schema: 'auto-dialogue-v1',
    sha256,
    state: 'ok',
    duration: 10,
    unknown: [],
    speech: [
      [0, 1, 'V1'],
      [2, 3, 'V2'],
    ],
    exclusions: [],
  };
  const claim = {
    schema: 'esl-acoustic-claim-v2',
    request: acousticRequestText(attempt),
    execution: 'e1',
    token: 'token',
  };
  const outcome = {
    status: 'succeeded',
    plan,
    timings: { process_s: 2, other: 'text' },
    schema: 'esl-acoustic-outcome-v2',
    request: claim.request,
    claimToken: 'token',
  };
  const file = (value: unknown) => (value === null ? null : Buffer.from(JSON.stringify(value)));
  const judge = (changes: { claim?: unknown; outcome?: unknown } = {}, on = attempt) =>
    judgeAcousticResult(on, {
      claim: file(changes.claim === undefined ? claim : changes.claim),
      outcome: file(changes.outcome === undefined ? outcome : changes.outcome),
    });

  it('names the exceeded input limit and accepts the exact limits', () => {
    const bytes = 512 * 1024 * 1024;
    const problem = (media: { bytes: number; durationSeconds: number | null }) =>
      acousticInputProblem(media)?.code ?? null;
    expect(problem({ bytes, durationSeconds: 5400 })).toBeNull();
    expect(problem({ bytes, durationSeconds: null })).toBeNull();
    expect(problem({ bytes: bytes + 1, durationSeconds: 1 })).toBe('voice_analysis_file_too_large');
    expect(problem({ bytes, durationSeconds: 5400.1 })).toBe('voice_analysis_recording_too_long');
  });

  it('sends the exact request fields the worker accepts, in its order', () => {
    expect(Object.keys(JSON.parse(acousticRequestText(attempt)))).toEqual([
      'attemptId',
      'profile',
      'image',
      'sha256',
      'size',
      'input',
      'generation',
    ]);
  });

  it('accepts only a complete result of this request, execution and audio', () => {
    expect(judge()).toMatchObject({ state: 'succeeded', plan, timings: { process_s: 2 } });
    const crashed = { ...attempt, terminal: { ...attempt.terminal!, platformSucceeded: false } };
    const drifted = { ...attempt, executionDrift: ['image'] };
    expect(judge({}, drifted).reason).toBe('execution_drift');
    expect(judge({}, crashed).reason).toBe('execution_failed');
    expect(judge({ claim: null }).reason).toBe('result_expired');
    expect(judge({ claim: null }, crashed).reason).toBe('not_started');
    expect(judge({ claim: { ...claim, execution: 'e2' } }).reason).toBe('claim_mismatch');
    expect(judge({ outcome: null })).toEqual({ state: 'lost', reason: 'no_outcome' });
    expect(judge({ outcome: { ...outcome, request: '{}' } }).reason).toBe('outcome_mismatch');
    expect(judge({ outcome: { ...outcome, claimToken: 'x' } }).reason).toBe('outcome_mismatch');
    expect(judge({ outcome: { ...outcome, plan: { ...plan, unknown: undefined } } }).reason).toBe(
      'invalid_outcome',
    );
    expect(
      judge({ outcome: { ...outcome, plan: { ...plan, sha256: 'b'.repeat(64) } } }).reason,
    ).toBe('invalid_plan');
    expect(
      judge({ outcome: { ...outcome, status: 'failed', reason: 'too_long' } }, crashed).reason,
    ).toBe('too_long');
  });

  it('accepts the observed resource shapes and fails closed on unreviewed settings', () => {
    const job = cloud.job() as AcousticJobResource;
    expect(acousticJobDrift(job, target)).toEqual([]);
    expect(acousticBucketDrift(cloud.bucket(), target)).toEqual([]);
    const container = { ...job.template?.template?.containers?.[0], command: ['sh'] };
    const changed = {
      ...job,
      template: {
        ...job.template,
        template: { ...job.template?.template, maxRetries: undefined, containers: [container] },
      },
    };
    expect(acousticJobDrift(changed, target)).toEqual(['maxRetries', 'command']);
    expect(
      acousticBucketDrift(
        { ...cloud.bucket(), softDeletePolicy: undefined, retentionPolicy: { isLocked: true } },
        target,
      ),
    ).toEqual(['softDelete', 'retentionPolicy']);
  });

  it('treats an execution as ended only after its final condition', () => {
    const execution = {
      name: 'e',
      completionTime: '2026-01-01T00:00:00Z',
      conditions: [{ type: 'Completed', state: 'CONDITION_FAILED' }],
      cancelledCount: 1,
    };
    expect(acousticExecutionEnded(execution)).toBe(true);
    expect(acousticExecutionEnded({ ...execution, runningCount: 1 })).toBe(false);
    expect(acousticExecutionEnded({ ...execution, completionTime: undefined })).toBe(false);
    expect(acousticTerminal(execution)).toMatchObject({ platformSucceeded: false, cancelled: 1 });
  });
});
