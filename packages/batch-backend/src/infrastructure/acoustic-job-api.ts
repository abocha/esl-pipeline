import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { AwsClient, type AwsClientOptions, GoogleAuth } from 'google-auth-library';

import type { AcousticTarget } from '../domain/acoustic-attempt-repository.js';
import { neverConnected } from './fetch-errors.js';

/** Names shared with the reviewed worker image. Changing one requires a new image and profile. */
export const ACOUSTIC_WORKER_PROFILE = 'esl-acoustic-v4-job2';
export const ACOUSTIC_REQUEST_ENV = 'ACOUSTIC_REQUEST';
export const ACOUSTIC_BUCKET_ENV = 'ACOUSTIC_BUCKET';

const REQUEST_MS = 30_000;
const UPLOAD_MS = 10 * 60_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_LIST_PAGES = 20;
/** A permission to launch that took longer to arrive is not used. */
const SEND_WINDOW_MS = 10_000;

/**
 * Carries the operation and HTTP status only: response bodies and token errors can be private.
 * It deliberately has no `status` or `code`, which classifyTranscriptionFailure would read as a
 * retryable Scribe failure.
 */
export class AcousticApiError extends Error {
  constructor(
    readonly operation: string,
    readonly httpStatus?: number,
    /** The request cannot have reached Google. */
    readonly notSent = false,
  ) {
    super(`${operation}: ${httpStatus ? `HTTP ${httpStatus}` : 'no usable response'}`);
    this.name = 'AcousticApiError';
  }
}

export interface AcousticEnvVar {
  name?: string;
  value?: string;
}
export interface AcousticTask {
  containers?: { image?: string; env?: AcousticEnvVar[]; resources?: { limits?: object } }[];
  maxRetries?: number;
  timeout?: string;
  serviceAccount?: string;
  nodeSelector?: { accelerator?: string };
  gpuZonalRedundancyDisabled?: boolean;
  executionEnvironment?: string;
}
export interface AcousticJobResource {
  name: string;
  etag?: string;
  reconciling?: boolean;
  generation?: string;
  observedGeneration?: string;
  terminalCondition?: { state?: string };
  template?: { taskCount?: number; parallelism?: number; template?: AcousticTask };
}
export interface AcousticExecution {
  name: string;
  taskCount?: number;
  parallelism?: number;
  template?: AcousticTask;
  conditions?: { type?: string; state?: string }[];
  createTime?: string;
  startTime?: string;
  completionTime?: string;
  runningCount?: number;
  succeededCount?: number;
  failedCount?: number;
  cancelledCount?: number;
  retriedCount?: number;
}
export interface AcousticObject {
  generation: string;
  size: number;
  md5?: string;
}

export interface AcousticJobApi {
  getJob(signal?: AbortSignal): Promise<AcousticJobResource>;
  getBucket(signal?: AbortSignal): Promise<Record<string, unknown>>;
  /**
   * Sent at most once. `authorize` runs after everything is prepared, immediately before the
   * request. A permission that arrives late or after an abort is not used, and the error then has
   * `notSent`. The signal does not stop a request that was already sent.
   */
  runJob(args: {
    etag: string;
    request: string;
    authorize: () => Promise<void>;
    signal?: AbortSignal;
  }): Promise<{ operation: string | null; execution: string | null }>;
  getOperation(name: string, signal?: AbortSignal): Promise<{ execution: string | null }>;
  getExecution(name: string, signal?: AbortSignal): Promise<AcousticExecution>;
  listExecutions(signal?: AbortSignal): Promise<AcousticExecution[]>;
  cancelExecution(name: string): Promise<void>;
  /** Create-only. Without a body it creates an empty object. */
  createObject(name: string, body?: Readable, signal?: AbortSignal): Promise<void>;
  statObject(name: string, signal?: AbortSignal): Promise<AcousticObject | null>;
  readObject(name: string, signal?: AbortSignal): Promise<Buffer | null>;
  deleteObject(name: string, generation: string): Promise<void>;
}

export function createGoogleAcousticApi(options: {
  target: AcousticTarget;
  getAccessToken: () => Promise<string>;
  fetch?: typeof fetch;
  /** Monotonic milliseconds. */
  now?: () => number;
}): AcousticJobApi {
  const { project, projectNumber, region, job, bucket } = options.target;
  const send = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => performance.now());
  const root = 'https://run.googleapis.com/v2/';
  const jobPath = `projects/${project}/locations/${region}/jobs/${job}`;
  const bucketUrl = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}`;
  const objectUrl = (name: string, query: Record<string, string> = {}) =>
    `${bucketUrl}/o/${encodeURIComponent(name)}?${new URLSearchParams(query)}`;

  /** The name, only if it belongs to this project, region and Job. */
  const parents = [project, projectNumber].map((id) => `projects/${id}/locations/${region}/`);
  const owned = (name: unknown, collection: string): string | null =>
    typeof name === 'string' &&
    parents.some(
      (parent) =>
        name.startsWith(`${parent}${collection}/`) &&
        /^[\w-]+$/.test(name.slice(parent.length + collection.length + 1)),
    )
      ? name
      : null;
  const ownExecution = (name: unknown) => owned(name, `jobs/${job}/executions`);
  const checked = (operation: string, name: string | null): string => {
    if (!name) throw new AcousticApiError(`${operation} (foreign resource)`);
    return name;
  };

  /** One deadline for the whole work. Failures become AcousticApiError without private details. */
  async function guarded<T>(
    operation: string,
    ms: number,
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    let stop: () => void = () => undefined;
    // The work may ignore the signal, so the caller stops waiting for it on its own.
    const stopped = new Promise<never>((_, reject) => {
      stop = () => {
        reject(new AcousticApiError(operation));
        controller.abort();
      };
    });
    const timer = setTimeout(stop, ms);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      return await Promise.race([work(controller.signal), stopped]);
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof AcousticApiError) throw error;
      throw new AcousticApiError(operation, undefined, neverConnected(error));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }

  const bearer = (signal?: AbortSignal) =>
    guarded('get access token', REQUEST_MS, signal, options.getAccessToken);

  interface Exchange {
    method?: string;
    body?: string | ReadableStream;
    contentType?: string;
    ms?: number;
    signal?: AbortSignal;
    acceptMissing?: boolean;
  }

  /** Calls fetch without awaiting anything first; runJob relies on that. */
  function exchange(operation: string, url: string, token: string, request: Exchange = {}) {
    const { method = 'GET', body, contentType, ms = REQUEST_MS, signal, acceptMissing } = request;
    return guarded(operation, ms, signal, async (inner) => {
      const init = {
        method,
        body,
        headers: {
          authorization: `Bearer ${token}`,
          ...(contentType ? { 'content-type': contentType } : {}),
        },
        redirect: 'error',
        signal: inner,
        ...(typeof body === 'object' ? { duplex: 'half' } : {}),
      };
      const response = await send(url, init as unknown as RequestInit);
      if (!response.ok && !(acceptMissing && response.status === 404)) {
        void response.body?.cancel().catch(() => undefined);
        throw new AcousticApiError(operation, response.status);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body?.getReader();
      while (reader) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_JSON_BYTES) {
          void reader.cancel().catch(() => undefined);
          throw new AcousticApiError(operation);
        }
        chunks.push(value);
      }
      return { status: response.status, bytes: Buffer.concat(chunks) };
    });
  }

  const call = async (operation: string, url: string, request: Exchange = {}) =>
    exchange(operation, url, await bearer(request.signal), request);

  function parse(operation: string, bytes: Buffer): Record<string, unknown> {
    try {
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      if (value && typeof value === 'object') return value as Record<string, unknown>;
    } catch {
      // Reported below.
    }
    throw new AcousticApiError(operation);
  }
  const getJson = async (operation: string, url: string, signal?: AbortSignal) =>
    parse(operation, (await call(operation, url, { signal })).bytes);
  const nameOf = (value: unknown) => (value as { name?: unknown } | undefined)?.name;
  const executionOf = (operation: Record<string, unknown>) =>
    ownExecution(nameOf(operation.response)) ?? ownExecution(nameOf(operation.metadata));

  return {
    async getJob(signal) {
      const value = await getJson('get job', root + jobPath, signal);
      const name = checked('get job', owned(value.name, 'jobs'));
      if (!name.endsWith(`/${job}`)) checked('get job', null);
      return value as unknown as AcousticJobResource;
    },

    getBucket: (signal) => getJson('get bucket', bucketUrl, signal),

    async runJob({ etag, request, authorize, signal }) {
      const token = await bearer(signal);
      const body = JSON.stringify({
        etag,
        overrides: {
          containerOverrides: [{ env: [{ name: ACOUSTIC_REQUEST_ENV, value: request }] }],
        },
      });
      // Measured from before the question: a slow database answer or a paused process must not turn
      // an old permission into a launch that an operator already wrote off.
      const askedAt = now();
      await authorize();
      if (signal?.aborted || now() - askedAt > SEND_WINDOW_MS) {
        throw new AcousticApiError('run job (permission expired)', undefined, true);
      }
      const { bytes } = await exchange('run job', `${root}${jobPath}:run`, token, {
        method: 'POST',
        contentType: 'application/json',
        body,
      });
      const operation = parse('run job', bytes);
      return { operation: owned(operation.name, 'operations'), execution: executionOf(operation) };
    },

    async getOperation(name, signal) {
      const url = root + checked('get operation', owned(name, 'operations'));
      return { execution: executionOf(await getJson('get operation', url, signal)) };
    },

    async getExecution(name, signal) {
      const url = root + checked('get execution', ownExecution(name));
      const value = await getJson('get execution', url, signal);
      checked('get execution', ownExecution(value.name));
      return value as unknown as AcousticExecution;
    },

    async listExecutions(signal) {
      const executions: AcousticExecution[] = [];
      let pageToken = '';
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const query = new URLSearchParams({ pageSize: '100', ...(pageToken && { pageToken }) });
        const url = `${root}${jobPath}/executions?${query}`;
        const value = await getJson('list executions', url, signal);
        const items = (value.executions ?? []) as AcousticExecution[];
        for (const item of items) checked('list executions', ownExecution(item?.name));
        executions.push(...items);
        pageToken = typeof value.nextPageToken === 'string' ? value.nextPageToken : '';
        if (!pageToken) return executions;
      }
      // An incomplete list must not look complete.
      throw new AcousticApiError('list executions');
    },

    async cancelExecution(name) {
      const url = `${root}${checked('cancel execution', ownExecution(name))}:cancel`;
      await call('cancel execution', url, {
        method: 'POST',
        contentType: 'application/json',
        body: '{}',
      });
    },

    async createObject(name, body, signal) {
      const query = new URLSearchParams({ uploadType: 'media', ifGenerationMatch: '0', name });
      const url = `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`;
      await call('create object', url, {
        method: 'POST',
        contentType: 'application/octet-stream',
        body: body ? Readable.toWeb(body) : '',
        ms: body ? UPLOAD_MS : REQUEST_MS,
        signal,
      });
    },

    async statObject(name, signal) {
      const { status, bytes } = await call('stat object', objectUrl(name), {
        acceptMissing: true,
        signal,
      });
      if (status === 404) return null;
      const value = parse('stat object', bytes);
      const generation = String(value.generation);
      const size = Number(value.size);
      if (!/^[1-9]\d*$/.test(generation) || !Number.isSafeInteger(size)) {
        throw new AcousticApiError('stat object');
      }
      return {
        generation,
        size,
        ...(typeof value.md5Hash === 'string' ? { md5: value.md5Hash } : {}),
      };
    },

    async readObject(name, signal) {
      const { status, bytes } = await call('read object', objectUrl(name, { alt: 'media' }), {
        acceptMissing: true,
        signal,
      });
      return status === 404 ? null : bytes;
    },

    async deleteObject(name, generation) {
      await call('delete object', objectUrl(name, { generation }), {
        method: 'DELETE',
        acceptMissing: true,
      });
    },
  };
}

const SCOPES = ['https://www.googleapis.com/auth/cloud-platform'];
const TOKEN_URL = 'https://sts.googleapis.com/v1/token';
const EC2_METADATA = 'http://169.254.169.254/latest';
const IMDSV2_TOKEN_URL = `${EC2_METADATA}/api/token`;

/** The only identity files that production accepts. Only the transcribe worker mounts them. */
const PRODUCTION_FEDERATION_FILE = '/app/secrets-acoustic/google-federation.json';
const PRODUCTION_AWS_FILE = '/app/secrets-acoustic/aws-credentials.json';

/** The generated Google file, with two settings of ours that name a dedicated AWS identity. */
type FederationFile = Partial<AwsClientOptions> & {
  credential_source?: { aws_credentials_file?: unknown; aws_region?: unknown };
};

type ReadText = (file: string) => Promise<string>;
const readText: ReadText = (file) => readFile(file, 'utf8');

/** Null for anything but a JSON object. A parser message can quote the file, so it is dropped. */
async function readJson<T>(file: string, read: ReadText): Promise<T | null> {
  try {
    const value = JSON.parse(await read(file)) as T | null;
    return typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** The JSON that AWS tools print for `credential_process`. */
async function readAwsCredentials(file: string, read: ReadText) {
  const value: Record<string, unknown> =
    (await readJson<Record<string, unknown>>(file, read)) ?? {};
  const { AccessKeyId, SecretAccessKey, SessionToken } = value;
  if (
    typeof AccessKeyId !== 'string' ||
    !AccessKeyId ||
    typeof SecretAccessKey !== 'string' ||
    !SecretAccessKey
  ) {
    throw new Error('The dedicated AWS credentials of the acoustic caller are not readable.');
  }
  return {
    accessKeyId: AccessKeyId,
    secretAccessKey: SecretAccessKey,
    ...(typeof SessionToken === 'string' ? { token: SessionToken } : {}),
  };
}

/**
 * AWS workload identity federation only, from a file dedicated to this caller. There is no
 * fallback to Application Default Credentials: in production those are a service-account key
 * that belongs to other providers. The file holds no secret, and every address in it is checked.
 *
 * `aws_credentials_file` names a dedicated AWS identity. Without it the library signs with the
 * `AWS_*` variables or the EC2 role. In production those variables hold the storage principal that
 * all containers share, so there the dedicated files are required, before any signer exists.
 */
async function readFederation(credentialsFile: string, project: string, read: ReadText) {
  const config = await readJson<FederationFile>(credentialsFile, read);
  if (!config) throw new Error('The acoustic Job federation file is not readable.');
  const { audience, service_account_impersonation_url: impersonationUrl } = config;
  const awsFile = config.credential_source?.aws_credentials_file;
  const awsRegion = config.credential_source?.aws_region;
  const dedicated =
    typeof awsFile === 'string' &&
    isAbsolute(awsFile) &&
    typeof awsRegion === 'string' &&
    /^[a-z]{2}(?:-[a-z]+)+-\d$/.test(awsRegion)
      ? { file: awsFile, region: awsRegion }
      : null;
  // Present when the file was generated for hosts that require IMDSv2. Without it the library
  // sends IMDSv1 requests, which such hosts refuse.
  const imdsv2 = config.credential_source?.imdsv2_session_token_url;
  const accountProject =
    /^https:\/\/iamcredentials\.googleapis\.com\/v1\/projects\/-\/serviceAccounts\/[a-z][a-z0-9-]+@([a-z][a-z0-9-]+)\.iam\.gserviceaccount\.com:generateAccessToken$/.exec(
      impersonationUrl ?? '',
    )?.[1];
  if (
    config.type !== 'external_account' ||
    config.credential_source?.environment_id !== 'aws1' ||
    (imdsv2 !== undefined && imdsv2 !== IMDSV2_TOKEN_URL) ||
    ((awsFile !== undefined || awsRegion !== undefined) && !dedicated) ||
    config.token_url !== TOKEN_URL ||
    accountProject !== project ||
    !audience ||
    !/^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[\w-]+\/providers\/[\w-]+$/.test(
      audience,
    )
  ) {
    throw new Error('Invalid acoustic Job AWS federation configuration.');
  }
  if (
    process.env.NODE_ENV === 'production' &&
    (credentialsFile !== PRODUCTION_FEDERATION_FILE || dedicated?.file !== PRODUCTION_AWS_FILE)
  ) {
    throw new Error(
      `Invalid acoustic Job AWS federation configuration: production requires ${PRODUCTION_FEDERATION_FILE} with aws_region and the aws_credentials_file ${PRODUCTION_AWS_FILE}.`,
    );
  }
  return { audience, impersonationUrl, imdsv2, dedicated };
}

/** Reads the identity files as a launch would, without signing anything or using the network. */
export async function checkAcousticIdentity(
  credentialsFile: string,
  project: string,
  read: ReadText = readText,
): Promise<void> {
  const { dedicated } = await readFederation(credentialsFile, project, read);
  if (dedicated) await readAwsCredentials(dedicated.file, read);
}

export async function loadAcousticGoogleAuth(
  credentialsFile: string,
  project: string,
  read: ReadText = readText,
): Promise<GoogleAuth> {
  const { audience, impersonationUrl, imdsv2, dedicated } = await readFederation(
    credentialsFile,
    project,
    read,
  );
  return new GoogleAuth({
    authClient: new AwsClient({
      audience,
      token_url: TOKEN_URL,
      subject_token_type: 'urn:ietf:params:aws:token-type:aws4_request',
      service_account_impersonation_url: impersonationUrl,
      // The library accepts exactly one of the two sources.
      ...(dedicated
        ? {
            aws_security_credentials_supplier: {
              getAwsRegion: async () => dedicated.region,
              // Read for every exchange, so a replaced key needs no restart. The federation file
              // itself is read once per process.
              getAwsSecurityCredentials: () => readAwsCredentials(dedicated.file, read),
            },
          }
        : {
            credential_source: {
              environment_id: 'aws1',
              regional_cred_verification_url:
                'https://sts.{region}.amazonaws.com?Action=GetCallerIdentity&Version=2011-06-15',
              region_url: `${EC2_METADATA}/meta-data/placement/availability-zone`,
              url: `${EC2_METADATA}/meta-data/iam/security-credentials`,
              ...(imdsv2 ? { imdsv2_session_token_url: imdsv2 } : {}),
            },
          }),
      scopes: SCOPES,
    }),
  });
}

const authByFile = new Map<string, Promise<GoogleAuth>>();

/** The library caches the short-lived token inside one GoogleAuth, so it is shared per file. */
export async function getAcousticAccessToken(
  credentialsFile: string,
  project: string,
): Promise<string> {
  const key = JSON.stringify([credentialsFile, project]);
  let auth = authByFile.get(key);
  if (!auth) {
    auth = loadAcousticGoogleAuth(credentialsFile, project);
    authByFile.set(key, auth);
    auth.catch(() => authByFile.delete(key));
  }
  const token = await (await auth).getAccessToken();
  if (!token) throw new Error('No Google access token.');
  return token;
}
