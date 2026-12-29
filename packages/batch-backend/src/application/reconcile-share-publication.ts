import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

import type { AssignmentArtifactReference, AssignmentV1 } from '@esl-pipeline/contracts';
import { ASSIGNMENT_HTML_RENDERER_VERSION } from '@esl-pipeline/html-publisher';
import {
  type AssignmentManifest,
  getHomeworkShareBucket,
  HOMEWORK_SHARE_HOST,
  HOMEWORK_SHARE_TOKEN,
  homeworkSharePrefix,
  manifestPathFor,
  S3ManifestStore,
} from '@esl-pipeline/orchestrator';

import { type BatchBackendConfig, loadConfig } from '../config/env.js';
import { publishJobEvent } from '../domain/job-events.js';
import type { JobRecord } from '../domain/job-model.js';
import {
  failExpiredPreAuthorizationShareAttempts,
  failExpiredShareAttemptById,
  getShareAttemptReconciliationCandidate,
  listExpiredAuthorizedShareAttempts,
  markShareAttemptReviewRequired,
  reconcileShareAttemptSuccess,
  type ShareAttemptReconciliationCandidate,
} from '../domain/job-repository.js';
import { logger } from '../infrastructure/logger.js';
import { AssignmentArtifactValidationError, readAssignmentArtifact } from './assignment-artifact.js';
import { requestHomeworkMemoryGeneration } from './request-homework-memory-generation.js';

const EXPECTED_MANIFEST_SCHEMA_VERSION = 6;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const REVIEW_UNKNOWN = 'review_required: Share publication outcome unknown';
const REVIEW_CONFLICT = 'review_required: Share publication evidence conflict';
const REVIEW_INACCESSIBLE = 'review_required: Share publication evidence unavailable';
const REVIEW_AUTHORITY = 'review_required: Share publication authority invalid';

type ManifestAudioArtifact = NonNullable<
  NonNullable<AssignmentManifest['audioArtifacts']>['studyText']
>;
type AudioKind = 'study_text' | 'pronunciation_primary' | 'pronunciation_item';

export type ManifestReadOutcome =
  | { status: 'found'; manifestPath: string; manifest: AssignmentManifest }
  | { status: 'missing'; manifestPath: string }
  | { status: 'invalid'; manifestPath: string; reason: string }
  | { status: 'inaccessible'; manifestPath: string; reason: string };

export interface RemoteObjectHead {
  contentLength: number;
  etag?: string;
  sha256Metadata?: string;
  identityMetadata?: string;
  checksumSha256?: string;
}

export type RemoteObjectHeadOutcome =
  | { status: 'found'; object: RemoteObjectHead }
  | { status: 'missing' }
  | { status: 'inaccessible'; reason: string };

export type FrozenAssignmentReadOutcome =
  | { status: 'found'; assignment: AssignmentV1 }
  | { status: 'invalid'; reason: string }
  | { status: 'inaccessible'; reason: string };

export interface SharePublicationEvidenceReader {
  readManifest(attemptMdPath: string): Promise<ManifestReadOutcome>;
  headObject(bucket: string, key: string): Promise<RemoteObjectHeadOutcome>;
  readFrozenAssignment(
    artifact: AssignmentArtifactReference,
    promptPackageId: string,
  ): Promise<FrozenAssignmentReadOutcome>;
  close?(): void;
}

export interface SharePublicationStorageEnv {
  homeworkShareBucket?: string;
  homeworkShareBucketError?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  awsRegion?: string;
  filesystemUploadDir?: string;
  storageProvider: 's3' | 'filesystem';
}

export type ShareEvidenceVerificationResult =
  | {
      verdict: 'verified';
      manifestPath: string;
      htmlUrl: string;
      publishedContentHash: string;
      expectShareToken: boolean;
    }
  | { verdict: 'missing_manifest'; reason: string }
  | { verdict: 'conflicting'; reason: string }
  | { verdict: 'inaccessible'; reason: string };

export type ReconcileSingleShareResult =
  | { outcome: 'reconciled'; job: JobRecord }
  | { outcome: 'review_required'; job: JobRecord; reason: string }
  | { outcome: 'retryable_failed'; job: JobRecord }
  | { outcome: 'skipped'; reason: string };

export interface ReconcileExpiredShareAttemptsResult {
  reconciled: JobRecord[];
  reviewRequired: JobRecord[];
  failed: JobRecord[];
}

export interface ShareReconciliationDependencies {
  config: BatchBackendConfig;
  storageEnv: SharePublicationStorageEnv;
  evidenceReader: SharePublicationEvidenceReader;
  repository: {
    listExpiredAuthorized: typeof listExpiredAuthorizedShareAttempts;
    getCandidate: typeof getShareAttemptReconciliationCandidate;
    reconcileSuccess: typeof reconcileShareAttemptSuccess;
    markReviewRequired: typeof markShareAttemptReviewRequired;
    failExpiredAuthorizedById: typeof failExpiredShareAttemptById;
    failExpiredPreAuthorization: typeof failExpiredPreAuthorizationShareAttempts;
  };
  publishEvent: typeof publishJobEvent;
  requestHomeworkMemory: typeof requestHomeworkMemoryGeneration;
  now: () => Date;
}

function sanitizeForFs(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9_-]/g, '_');
}

export function buildShareAttemptManifestMdPath(
  jobId: string,
  shareAttempt: string,
  uploadDir = process.env.FILESYSTEM_UPLOAD_DIR || './uploads',
): string {
  return path.resolve(
    uploadDir,
    'assignments',
    `${sanitizeForFs(jobId)}.${sanitizeForFs(shareAttempt)}.md`,
  );
}

function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

function resolveUploadTarget(
  upload: string | null | undefined,
  provider: 's3' | 'filesystem',
): 's3' | undefined {
  if (upload === 'none') return undefined;
  if (upload === 's3') return 's3';
  if (upload === 'auto' || upload == null) {
    return provider === 'filesystem' ? undefined : 's3';
  }
  return undefined;
}

function normalizePrefix(prefix?: string): string {
  if (!prefix) return '';
  return prefix.replace(/^[/\\]+/, '').replace(/[/\\]+$/, '');
}

function buildHtmlArtifactKey(hash: string, keyPrefix?: string): string {
  const normalizedPrefix = normalizePrefix(keyPrefix);
  const baseKey = `materials/html/artifacts/${hash}.html`;
  return normalizedPrefix ? `${normalizedPrefix}/${baseKey}` : baseKey;
}

function deriveS3ObjectUrl(
  bucket: string,
  region: string,
  key: string,
  urlStyle: 'regional' | 'global',
): string {
  const normalizedKey = key.replace(/^[/\\]+/, '').replaceAll('\\', '/');
  const encodedKey = normalizedKey.split('/').map(encodeURIComponent).join('/');
  return urlStyle === 'global'
    ? `https://${bucket}.s3.amazonaws.com/${encodedKey}`
    : `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;
}

function sanitizeStudentFacingTitle(title?: string): string {
  const unwrapped = title?.replace(/^homework\s+assignment\s*:\s*/i, '').trim() ?? '';
  const sanitized = unwrapped
    .replaceAll(/[/\\:*?"<>|]+/g, '-')
    .replaceAll(/\s+/g, ' ')
    .replaceAll(/[-.\s]+$/g, '')
    .trim();
  return sanitized || 'Homework Assignment';
}

function resolveStudentFacingFileStem(title: string | undefined, kind: AudioKind): string {
  const lessonTitle = sanitizeStudentFacingTitle(title);
  return kind === 'study_text' ? `${lessonTitle} - Study Text` : `${lessonTitle} - Pronunciation`;
}

function resolveStandardAudioArtifactKey(
  audioHash: string,
  prefix: string | undefined,
  kind: AudioKind,
  title?: string,
): string {
  const normalizedPrefix = normalizePrefix(prefix);
  const key =
    kind === 'study_text'
      ? `audio/final/${audioHash}/${resolveStudentFacingFileStem(title, kind)}.mp3`
      : kind === 'pronunciation_primary'
        ? `audio/pronunciation/${audioHash}/${resolveStudentFacingFileStem(title, kind)}.mp3`
        : `audio/pronunciation-item/${audioHash}.mp3`;
  return normalizedPrefix ? `${normalizedPrefix}/${key}` : key;
}

function isValidStandardAudioKey(key: string, prefix: string | undefined): boolean {
  if (!key || key.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    return false;
  }
  const namespace = normalizePrefix(prefix);
  const localKey =
    namespace && key.startsWith(`${namespace}/`) ? key.slice(namespace.length + 1) : key;
  if (namespace && !key.startsWith(`${namespace}/`)) return false;
  return /^audio\/(?:final|pronunciation|pronunciation-item)\/.+\.mp3$/u.test(localKey);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isS3NotFoundError(error: unknown): boolean {
  const err = error as {
    name?: string;
    Code?: string;
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    err?.name === 'NotFound' ||
    err?.name === 'NoSuchKey' ||
    err?.Code === 'NotFound' ||
    err?.Code === 'NoSuchKey' ||
    err?.code === 'NotFound' ||
    err?.code === 'NoSuchKey' ||
    err?.$metadata?.httpStatusCode === 404
  );
}

function isFsNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

function parseS3Uri(uri: string): { bucket: string; key: string } | null {
  if (!uri.startsWith('s3://')) return null;
  const withoutScheme = uri.slice('s3://'.length);
  const slashIndex = withoutScheme.indexOf('/');
  if (slashIndex <= 0 || slashIndex === withoutScheme.length - 1) return null;
  return {
    bucket: withoutScheme.slice(0, slashIndex),
    key: withoutScheme.slice(slashIndex + 1),
  };
}

function createS3ClientFromEnv(region: string): S3Client {
  const endpoint = process.env.S3_ENDPOINT;
  let credentials: { accessKeyId: string; secretAccessKey: string } | undefined;
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    credentials = {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    };
  } else if (process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY) {
    credentials = {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    };
  }
  return new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(credentials ? { credentials } : {}),
  });
}

export function createDefaultShareEvidenceReader(
  config: BatchBackendConfig,
  storageEnv: SharePublicationStorageEnv,
): SharePublicationEvidenceReader {
  const manifestRegion = process.env.AWS_REGION || process.env.S3_REGION || 'us-east-1';
  const objectRegion =
    storageEnv.awsRegion ?? process.env.AWS_REGION ?? process.env.S3_REGION ?? 'ap-southeast-1';
  let manifestS3Client: S3Client | null = null;
  let objectS3Client: S3Client | null = null;
  let s3ManifestStore: S3ManifestStore | null = null;

  const getManifestS3 = () => {
    if (!manifestS3Client) {
      manifestS3Client = createS3ClientFromEnv(manifestRegion);
    }
    if (!s3ManifestStore) {
      s3ManifestStore = new S3ManifestStore({
        bucket: config.orchestrator.manifestBucket!,
        prefix: config.orchestrator.manifestPrefix,
        rootDir: config.orchestrator.manifestRoot,
        client: manifestS3Client,
      });
    }
    return { client: manifestS3Client, store: s3ManifestStore };
  };

  const getObjectS3 = () => {
    if (!objectS3Client) {
      objectS3Client = createS3ClientFromEnv(objectRegion);
    }
    return objectS3Client;
  };

  return {
    async readManifest(attemptMdPath: string): Promise<ManifestReadOutcome> {
      if (config.orchestrator.manifestStore === 's3') {
        if (!config.orchestrator.manifestBucket) {
          return {
            status: 'inaccessible',
            manifestPath: attemptMdPath,
            reason: 'Manifest S3 bucket not configured',
          };
        }
        const { client, store } = getManifestS3();
        const manifestPath = store.manifestPathFor(attemptMdPath);
        const parsedUri = parseS3Uri(manifestPath);
        if (!parsedUri) {
          return {
            status: 'inaccessible',
            manifestPath,
            reason: 'Invalid S3 manifest URI',
          };
        }
        let body: string | undefined;
        try {
          const response = await client.send(
            new GetObjectCommand({ Bucket: parsedUri.bucket, Key: parsedUri.key }),
          );
          body = await response.Body?.transformToString();
        } catch (error) {
          if (isS3NotFoundError(error)) {
            return { status: 'missing', manifestPath };
          }
          return {
            status: 'inaccessible',
            manifestPath,
            reason: 'Manifest storage read failed',
          };
        }
        if (!body?.trim()) {
          return { status: 'invalid', manifestPath, reason: 'Empty manifest body' };
        }
        try {
          const parsed: unknown = JSON.parse(body);
          if (!isPlainRecord(parsed)) {
            return { status: 'invalid', manifestPath, reason: 'Manifest JSON is not an object' };
          }
          return {
            status: 'found',
            manifestPath,
            manifest: parsed as unknown as AssignmentManifest,
          };
        } catch {
          return { status: 'invalid', manifestPath, reason: 'Malformed manifest JSON' };
        }
      }

      const manifestPath = manifestPathFor(attemptMdPath);
      let contents: string;
      try {
        contents = await readFile(manifestPath, 'utf8');
      } catch (error) {
        if (isFsNotFoundError(error)) {
          return { status: 'missing', manifestPath };
        }
        return {
          status: 'inaccessible',
          manifestPath,
          reason: 'Manifest file could not be read',
        };
      }
      if (!contents.trim()) {
        return { status: 'invalid', manifestPath, reason: 'Empty manifest file' };
      }
      try {
        const parsed: unknown = JSON.parse(contents);
        if (!isPlainRecord(parsed)) {
          return { status: 'invalid', manifestPath, reason: 'Manifest JSON is not an object' };
        }
        return {
          status: 'found',
          manifestPath,
          manifest: parsed as unknown as AssignmentManifest,
        };
      } catch {
        return { status: 'invalid', manifestPath, reason: 'Malformed manifest JSON' };
      }
    },

    async headObject(bucket: string, key: string): Promise<RemoteObjectHeadOutcome> {
      try {
        const head = await getObjectS3().send(
          new HeadObjectCommand({ Bucket: bucket, Key: key, ChecksumMode: 'ENABLED' }),
        );
        return {
          status: 'found',
          object: {
            contentLength: typeof head.ContentLength === 'number' ? head.ContentLength : 0,
            etag: head.ETag,
            sha256Metadata: head.Metadata?.sha256,
            identityMetadata: head.Metadata?.identity,
            checksumSha256: head.ChecksumSHA256,
          },
        };
      } catch (error) {
        if (isS3NotFoundError(error)) {
          return { status: 'missing' };
        }
        return { status: 'inaccessible', reason: 'Remote object storage check failed' };
      }
    },

    async readFrozenAssignment(
      artifact: AssignmentArtifactReference,
      promptPackageId: string,
    ): Promise<FrozenAssignmentReadOutcome> {
      try {
        const assignment = await readAssignmentArtifact(artifact, promptPackageId);
        return { status: 'found', assignment };
      } catch (error) {
        if (
          error instanceof AssignmentArtifactValidationError ||
          (error instanceof Error &&
            (error.name === 'ZodError' ||
              /mismatch|not found|required|invalid|missing/i.test(error.message)))
        ) {
          return {
            status: 'invalid',
            reason: 'Frozen assignment artifact failed identity verification',
          };
        }
        return {
          status: 'inaccessible',
          reason: 'Frozen assignment artifact storage unavailable',
        };
      }
    },

    close() {
      manifestS3Client?.destroy();
      objectS3Client?.destroy();
      manifestS3Client = null;
      objectS3Client = null;
      s3ManifestStore = null;
    },
  };
}

function resolveDefaultStorageEnv(config: BatchBackendConfig): SharePublicationStorageEnv {
  let homeworkShareBucket: string | undefined;
  let homeworkShareBucketError: string | undefined;
  try {
    homeworkShareBucket = getHomeworkShareBucket();
  } catch {
    homeworkShareBucket = undefined;
    homeworkShareBucketError = 'Homework bucket configuration is invalid';
  }
  return {
    homeworkShareBucket,
    homeworkShareBucketError,
    s3Bucket: process.env.S3_BUCKET?.trim() || config.storage.bucketName?.trim() || undefined,
    s3Prefix: process.env.S3_PREFIX ?? config.storage.pathPrefix ?? '',
    awsRegion: process.env.AWS_REGION ?? process.env.S3_REGION ?? 'ap-southeast-1',
    filesystemUploadDir: process.env.FILESYSTEM_UPLOAD_DIR || './uploads',
    storageProvider: config.storage.provider,
  };
}

interface ExpectedAudioObjectCheck {
  index: number;
  kind: AudioKind;
  slot: string;
  key: string;
  url: string;
  expectedSha256: string;
  expectedIdentity?: string;
  expectedSizeBytes?: number;
  expectedEtag?: string;
}

export async function verifySharePublicationEvidence(args: {
  candidate: ShareAttemptReconciliationCandidate;
  storageEnv: SharePublicationStorageEnv;
  evidenceReader: SharePublicationEvidenceReader;
}): Promise<ShareEvidenceVerificationResult> {
  const { candidate, storageEnv, evidenceReader } = args;
  const { job, shareAttemptId, shareToken } = candidate;

  if (!candidate.authorityValid) {
    return { verdict: 'conflicting', reason: 'Job authority or lineage is invalid' };
  }
  const artifact = job.assignmentArtifact;
  if (!artifact || artifact.format !== 'assignment_v1' || !SHA256_HEX.test(artifact.contentHash)) {
    return { verdict: 'conflicting', reason: 'Frozen assignment artifact reference is invalid' };
  }
  if (job.assignmentRendererVersion !== ASSIGNMENT_HTML_RENDERER_VERSION) {
    return { verdict: 'conflicting', reason: 'Frozen renderer version is unsupported' };
  }
  if (job.publishTarget !== 'html') {
    return { verdict: 'conflicting', reason: 'Job publish target is not html' };
  }
  if (!job.promptPackageId) {
    return { verdict: 'conflicting', reason: 'Structured job prompt identity is missing' };
  }

  if (storageEnv.homeworkShareBucketError) {
    return { verdict: 'conflicting', reason: storageEnv.homeworkShareBucketError };
  }

  const isPrivateMode = shareToken !== null;
  let targetBucket: string;
  let sharePrefix: string | undefined;
  let expectedPrivateHtmlUrl: string | undefined;
  let expectedPrivateHtmlKey: string | undefined;

  if (isPrivateMode) {
    if (!HOMEWORK_SHARE_TOKEN.test(shareToken)) {
      return { verdict: 'conflicting', reason: 'Stored publication token format is invalid' };
    }
    if (!storageEnv.homeworkShareBucket) {
      return {
        verdict: 'conflicting',
        reason: 'Homework bucket configuration does not match stored publication',
      };
    }
    targetBucket = storageEnv.homeworkShareBucket;
    sharePrefix = homeworkSharePrefix(shareToken);
    expectedPrivateHtmlUrl = `https://${HOMEWORK_SHARE_HOST}/${shareToken}`;
    expectedPrivateHtmlKey = `${sharePrefix}/index.html`;
  } else {
    if (storageEnv.homeworkShareBucket) {
      return {
        verdict: 'conflicting',
        reason: 'Homework bucket configuration does not match untracked publication',
      };
    }
    if (!storageEnv.s3Bucket) {
      return {
        verdict: 'inaccessible',
        reason: 'Standard publication S3 bucket is not configured',
      };
    }
    targetBucket = storageEnv.s3Bucket;
  }

  const attemptMdPath = buildShareAttemptManifestMdPath(
    job.id,
    shareAttemptId,
    storageEnv.filesystemUploadDir,
  );
  let manifestRead: ManifestReadOutcome;
  try {
    manifestRead = await evidenceReader.readManifest(attemptMdPath);
  } catch {
    return { verdict: 'inaccessible', reason: 'Manifest storage read failed' };
  }
  if (manifestRead.status === 'missing') {
    return { verdict: 'missing_manifest', reason: 'Attempt manifest not found' };
  }
  if (manifestRead.status === 'inaccessible') {
    return { verdict: 'inaccessible', reason: manifestRead.reason };
  }
  if (manifestRead.status === 'invalid') {
    return { verdict: 'conflicting', reason: manifestRead.reason };
  }

  const { manifest, manifestPath } = manifestRead;

  let frozenRead: FrozenAssignmentReadOutcome;
  try {
    frozenRead = await evidenceReader.readFrozenAssignment(artifact, job.promptPackageId);
  } catch {
    return { verdict: 'inaccessible', reason: 'Frozen assignment artifact storage unavailable' };
  }
  if (frozenRead.status === 'inaccessible') {
    return { verdict: 'inaccessible', reason: frozenRead.reason };
  }
  if (frozenRead.status === 'invalid') {
    return { verdict: 'conflicting', reason: frozenRead.reason };
  }
  const assignment = frozenRead.assignment;

  if (manifest.schemaVersion !== EXPECTED_MANIFEST_SCHEMA_VERSION) {
    return { verdict: 'conflicting', reason: 'Manifest schema version mismatch' };
  }
  if (manifest.publishTarget !== 'html') {
    return { verdict: 'conflicting', reason: 'Manifest publish target mismatch' };
  }
  if (
    manifest.assignmentHash !== artifact.contentHash ||
    manifest.mdHash !== artifact.contentHash
  ) {
    return { verdict: 'conflicting', reason: 'Manifest assignment hash mismatch' };
  }
  if (typeof manifest.timestamp !== 'string' || Number.isNaN(Date.parse(manifest.timestamp))) {
    return { verdict: 'conflicting', reason: 'Manifest timestamp is invalid' };
  }
  if (!isPlainRecord(manifest.publication)) {
    return { verdict: 'conflicting', reason: 'Manifest publication metadata missing' };
  }
  const expectedIcon = assignment.metadata.icon ?? '🎧';
  if (
    manifest.publication.schemaVersion !== 1 ||
    manifest.publication.rendererVersion !== job.assignmentRendererVersion ||
    manifest.publication.title !== assignment.metadata.title ||
    manifest.publication.icon !== expectedIcon
  ) {
    return { verdict: 'conflicting', reason: 'Manifest publication metadata mismatch' };
  }

  if (
    typeof manifest.htmlUrl !== 'string' ||
    !manifest.htmlUrl.trim() ||
    typeof manifest.htmlKey !== 'string' ||
    !manifest.htmlKey.trim() ||
    typeof manifest.htmlHash !== 'string' ||
    !SHA256_HEX.test(manifest.htmlHash)
  ) {
    return { verdict: 'conflicting', reason: 'Manifest HTML publication fields incomplete' };
  }

  const awsRegion = storageEnv.awsRegion ?? 'ap-southeast-1';
  if (isPrivateMode) {
    if (
      manifest.htmlUrl !== expectedPrivateHtmlUrl ||
      manifest.htmlKey !== expectedPrivateHtmlKey
    ) {
      return {
        verdict: 'conflicting',
        reason: 'Manifest HTML target does not match authorized publication',
      };
    }
  } else {
    const expectedStandardHtmlKey = buildHtmlArtifactKey(manifest.htmlHash, storageEnv.s3Prefix);
    if (manifest.htmlKey !== expectedStandardHtmlKey) {
      return { verdict: 'conflicting', reason: 'Manifest HTML key mismatch' };
    }
    const regionalUrl = deriveS3ObjectUrl(
      targetBucket,
      awsRegion,
      expectedStandardHtmlKey,
      'regional',
    );
    const globalUrl = deriveS3ObjectUrl(targetBucket, awsRegion, expectedStandardHtmlKey, 'global');
    if (manifest.htmlUrl !== regionalUrl && manifest.htmlUrl !== globalUrl) {
      return { verdict: 'conflicting', reason: 'Manifest HTML URL mismatch' };
    }
  }

  if (manifest.audioArtifacts?.pronunciationShadowSentence !== undefined) {
    return { verdict: 'conflicting', reason: 'Unexpected legacy pronunciation audio field' };
  }

  const uploadEnabled = resolveUploadTarget(job.upload, storageEnv.storageProvider) === 's3';
  const expectsTtsUpload = job.withTts === true && uploadEnabled;
  const studyText = manifest.audioArtifacts?.studyText;
  const pronunciation = manifest.audioArtifacts?.pronunciation;
  const primaryClip = pronunciation?.primaryClip ?? undefined;
  const itemClips = pronunciation?.itemClips ?? [];

  if (job.withTts !== true) {
    if (
      studyText !== undefined ||
      pronunciation !== undefined ||
      manifest.publication.studyTextAudioUrl !== null ||
      manifest.publication.pronunciationAudioUrl !== null
    ) {
      return { verdict: 'conflicting', reason: 'Unexpected audio metadata for no-TTS job' };
    }
  }

  if (!assignment.pronunciation && pronunciation !== undefined) {
    return {
      verdict: 'conflicting',
      reason: 'Unexpected pronunciation audio for assignment without pronunciation',
    };
  }
  if (expectsTtsUpload) {
    if (!studyText) {
      return { verdict: 'conflicting', reason: 'Required study text audio missing from manifest' };
    }
    if (assignment.pronunciation && !pronunciation) {
      return {
        verdict: 'conflicting',
        reason: 'Required pronunciation audio section missing from manifest',
      };
    }
  }

  const expectedStudyTextUrl = studyText?.url ?? null;
  const expectedPronunciationUrl = assignment.pronunciation ? (primaryClip?.url ?? null) : null;
  if (
    manifest.publication.studyTextAudioUrl !== expectedStudyTextUrl ||
    manifest.publication.pronunciationAudioUrl !== expectedPronunciationUrl
  ) {
    return { verdict: 'conflicting', reason: 'Manifest publication audio URLs do not match clips' };
  }

  const rawAudioEntries: Array<{
    index: number;
    kind: AudioKind;
    slot: string;
    artifact: ManifestAudioArtifact;
  }> = [];

  if (studyText !== undefined) {
    rawAudioEntries.push({
      index: 0,
      kind: 'study_text',
      slot: 'study_text',
      artifact: studyText,
    });
  }
  if (primaryClip !== undefined) {
    if (typeof primaryClip.id !== 'string' || !primaryClip.id.trim()) {
      return { verdict: 'conflicting', reason: 'Pronunciation primary clip missing slot id' };
    }
    rawAudioEntries.push({
      index: 1,
      kind: 'pronunciation_primary',
      slot: primaryClip.id,
      artifact: primaryClip,
    });
  }
  for (const [offset, clip] of itemClips.entries()) {
    if (typeof clip.id !== 'string' || !clip.id.trim()) {
      return { verdict: 'conflicting', reason: 'Pronunciation item clip missing slot id' };
    }
    rawAudioEntries.push({
      index: 2 + offset,
      kind: 'pronunciation_item',
      slot: clip.id,
      artifact: clip,
    });
  }

  const audioChecks: ExpectedAudioObjectCheck[] = [];
  const publishedSlots: string[] = [];

  for (const entry of rawAudioEntries) {
    const audio = entry.artifact;
    if (
      typeof audio.key !== 'string' ||
      !audio.key.trim() ||
      typeof audio.url !== 'string' ||
      !audio.url.trim()
    ) {
      return { verdict: 'conflicting', reason: 'Audio artifact missing remote key or URL' };
    }
    if (
      audio.sizeBytes !== undefined &&
      (!Number.isInteger(audio.sizeBytes) || audio.sizeBytes <= 0)
    ) {
      return { verdict: 'conflicting', reason: 'Audio artifact sizeBytes is invalid' };
    }

    if (isPrivateMode) {
      const expectedKey = `${sharePrefix}/audio-${entry.index}.mp3`;
      const expectedUrl = `${expectedPrivateHtmlUrl}/audio-${entry.index}.mp3`;
      if (audio.key !== expectedKey || audio.url !== expectedUrl) {
        return {
          verdict: 'conflicting',
          reason: 'Audio artifact target does not match authorized publication',
        };
      }
      if (typeof audio.sha256 !== 'string' || !SHA256_HEX.test(audio.sha256)) {
        return { verdict: 'conflicting', reason: 'Private audio artifact missing sha256 digest' };
      }
      publishedSlots.push(`${entry.index}:${entry.slot}`);
      audioChecks.push({
        index: entry.index,
        kind: entry.kind,
        slot: entry.slot,
        key: audio.key,
        url: audio.url,
        expectedSha256: audio.sha256,
        expectedIdentity: `${artifact.contentHash}:audio:${entry.slot}`,
        expectedSizeBytes: audio.sizeBytes,
        expectedEtag: audio.etag,
      });
    } else {
      const expectedSha256 = audio.sha256 ?? audio.hash;
      if (typeof expectedSha256 !== 'string' || !SHA256_HEX.test(expectedSha256)) {
        return { verdict: 'conflicting', reason: 'Audio artifact missing content digest' };
      }
      if (!isValidStandardAudioKey(audio.key, storageEnv.s3Prefix)) {
        return { verdict: 'conflicting', reason: 'Audio artifact key outside storage namespace' };
      }
      if (audio.hash) {
        const expectedKey = resolveStandardAudioArtifactKey(
          audio.hash,
          storageEnv.s3Prefix,
          entry.kind,
          assignment.metadata.title,
        );
        if (audio.key !== expectedKey) {
          return { verdict: 'conflicting', reason: 'Audio artifact key mismatch' };
        }
      }
      const regionalUrl = deriveS3ObjectUrl(targetBucket, awsRegion, audio.key, 'regional');
      const globalUrl = deriveS3ObjectUrl(targetBucket, awsRegion, audio.key, 'global');
      if (audio.url !== regionalUrl && audio.url !== globalUrl) {
        return { verdict: 'conflicting', reason: 'Audio artifact URL mismatch' };
      }
      audioChecks.push({
        index: entry.index,
        kind: entry.kind,
        slot: entry.slot,
        key: audio.key,
        url: audio.url,
        expectedSha256,
        expectedSizeBytes: audio.sizeBytes,
        expectedEtag: audio.etag,
      });
    }
  }

  const expectedHtmlIdentity = isPrivateMode
    ? `${artifact.contentHash}:html:r${job.assignmentRendererVersion}:${createHash('sha256')
        .update(publishedSlots.join('\n'))
        .digest('hex')}`
    : undefined;

  let htmlHead: RemoteObjectHeadOutcome;
  try {
    htmlHead = await evidenceReader.headObject(targetBucket, manifest.htmlKey);
  } catch {
    return { verdict: 'inaccessible', reason: 'Remote object storage check failed' };
  }
  if (htmlHead.status === 'inaccessible') {
    return { verdict: 'inaccessible', reason: htmlHead.reason };
  }
  if (htmlHead.status === 'missing') {
    return { verdict: 'conflicting', reason: 'Remote HTML object missing for attempt manifest' };
  }
  const htmlObj = htmlHead.object;
  if (
    htmlObj.contentLength <= 0 ||
    htmlObj.sha256Metadata !== manifest.htmlHash ||
    (manifest.htmlEtag !== undefined && htmlObj.etag !== manifest.htmlEtag)
  ) {
    return { verdict: 'conflicting', reason: 'Remote HTML object integrity mismatch' };
  }
  if (isPrivateMode) {
    if (
      htmlObj.identityMetadata !== expectedHtmlIdentity ||
      htmlObj.checksumSha256 !== hexToBase64(manifest.htmlHash)
    ) {
      return { verdict: 'conflicting', reason: 'Remote HTML object identity or checksum mismatch' };
    }
  }

  for (const check of audioChecks) {
    let audioHead: RemoteObjectHeadOutcome;
    try {
      audioHead = await evidenceReader.headObject(targetBucket, check.key);
    } catch {
      return { verdict: 'inaccessible', reason: 'Remote object storage check failed' };
    }
    if (audioHead.status === 'inaccessible') {
      return { verdict: 'inaccessible', reason: audioHead.reason };
    }
    if (audioHead.status === 'missing') {
      return { verdict: 'conflicting', reason: 'Remote audio object missing for attempt manifest' };
    }
    const audioObj = audioHead.object;
    if (
      audioObj.contentLength <= 0 ||
      (check.expectedSizeBytes !== undefined &&
        audioObj.contentLength !== check.expectedSizeBytes) ||
      audioObj.sha256Metadata !== check.expectedSha256 ||
      (check.expectedEtag !== undefined && audioObj.etag !== check.expectedEtag)
    ) {
      return { verdict: 'conflicting', reason: 'Remote audio object integrity mismatch' };
    }
    if (isPrivateMode) {
      if (
        audioObj.identityMetadata !== check.expectedIdentity ||
        audioObj.checksumSha256 !== hexToBase64(check.expectedSha256)
      ) {
        return {
          verdict: 'conflicting',
          reason: 'Remote audio object identity or checksum mismatch',
        };
      }
    }
  }

  return {
    verdict: 'verified',
    manifestPath,
    htmlUrl: manifest.htmlUrl,
    publishedContentHash: artifact.contentHash,
    expectShareToken: isPrivateMode,
  };
}

function buildDependencies(
  overrides?: Partial<ShareReconciliationDependencies>,
): { deps: ShareReconciliationDependencies; ownsReader: boolean } {
  const config = overrides?.config ?? loadConfig();
  const storageEnv = overrides?.storageEnv ?? resolveDefaultStorageEnv(config);
  const ownsReader = !overrides?.evidenceReader;
  const evidenceReader =
    overrides?.evidenceReader ?? createDefaultShareEvidenceReader(config, storageEnv);
  const repository = overrides?.repository ?? {
    listExpiredAuthorized: listExpiredAuthorizedShareAttempts,
    getCandidate: getShareAttemptReconciliationCandidate,
    reconcileSuccess: reconcileShareAttemptSuccess,
    markReviewRequired: markShareAttemptReviewRequired,
    failExpiredAuthorizedById: failExpiredShareAttemptById,
    failExpiredPreAuthorization: failExpiredPreAuthorizationShareAttempts,
  };
  return {
    ownsReader,
    deps: {
      config,
      storageEnv,
      evidenceReader,
      repository,
      publishEvent: overrides?.publishEvent ?? publishJobEvent,
      requestHomeworkMemory: overrides?.requestHomeworkMemory ?? requestHomeworkMemoryGeneration,
      now: overrides?.now ?? (() => new Date()),
    },
  };
}

function dispatchHomeworkMemoryAfterReconcile(
  deps: ShareReconciliationDependencies,
  succeeded: JobRecord,
): void {
  if (!succeeded.studentId || !(deps.config as { generation?: unknown }).generation) {
    return;
  }
  void deps
    .requestHomeworkMemory({
      config: deps.config,
      params: {
        jobId: succeeded.id,
        studentId: succeeded.studentId,
        publishKind: 'initial',
        requirePublicationHandoff: true,
      },
    })
    .catch((enqueueError) => {
      logger.warn('Homework-memory enqueue failed after Share reconciliation; continuing', {
        event: 'homework_memory_enqueue_failed_non_blocking',
        jobId: succeeded.id,
        error: enqueueError instanceof Error ? enqueueError.message : String(enqueueError),
      });
    });
}

async function reconcileCandidate(
  candidate: ShareAttemptReconciliationCandidate,
  deps: ShareReconciliationDependencies,
  options: { allowFailedAuthorized: boolean; closeMissingTokenizedRunning: boolean },
): Promise<ReconcileSingleShareResult> {
  const { job, shareAttemptId, shareToken } = candidate;

  if (!candidate.authorityValid) {
    const reviewed = await deps.repository.markReviewRequired({
      id: job.id,
      attempt: shareAttemptId,
      reason: REVIEW_AUTHORITY,
      allowFailedAuthorized: options.allowFailedAuthorized,
    });
    if (!reviewed) {
      return { outcome: 'skipped', reason: 'Attempt state changed before review closure' };
    }
    deps.publishEvent({ type: 'job_state_changed', job: reviewed });
    return { outcome: 'review_required', job: reviewed, reason: REVIEW_AUTHORITY };
  }

  const verification = await verifySharePublicationEvidence({
    candidate,
    storageEnv: deps.storageEnv,
    evidenceReader: deps.evidenceReader,
  });

  if (verification.verdict === 'verified') {
    const succeeded = await deps.repository.reconcileSuccess({
      id: job.id,
      attempt: shareAttemptId,
      contentHash: verification.publishedContentHash,
      manifestPath: verification.manifestPath,
      htmlUrl: verification.htmlUrl,
      expectShareToken: verification.expectShareToken,
      expectedUserId: job.userId ?? null,
      allowFailedAuthorized: options.allowFailedAuthorized,
      finishedAt: deps.now(),
    });
    if (!succeeded) {
      return { outcome: 'skipped', reason: 'Success reconciliation lost state race or fence' };
    }
    deps.publishEvent({ type: 'job_state_changed', job: succeeded });
    dispatchHomeworkMemoryAfterReconcile(deps, succeeded);
    return { outcome: 'reconciled', job: succeeded };
  }

  if (verification.verdict === 'missing_manifest' && shareToken !== null) {
    if (!options.closeMissingTokenizedRunning) {
      return { outcome: 'skipped', reason: verification.reason };
    }
    const failed = await deps.repository.failExpiredAuthorizedById({
      id: job.id,
      attempt: shareAttemptId,
    });
    if (!failed) {
      return { outcome: 'skipped', reason: 'Attempt state changed before failure closure' };
    }
    deps.publishEvent({ type: 'job_state_changed', job: failed });
    return { outcome: 'retryable_failed', job: failed };
  }

  const reviewReason =
    verification.verdict === 'inaccessible'
      ? REVIEW_INACCESSIBLE
      : verification.verdict === 'conflicting'
        ? REVIEW_CONFLICT
        : REVIEW_UNKNOWN;

  const reviewed = await deps.repository.markReviewRequired({
    id: job.id,
    attempt: shareAttemptId,
    reason: reviewReason,
    allowFailedAuthorized: options.allowFailedAuthorized,
  });
  if (!reviewed) {
    return { outcome: 'skipped', reason: 'Attempt state changed before review closure' };
  }
  deps.publishEvent({ type: 'job_state_changed', job: reviewed });
  return { outcome: 'review_required', job: reviewed, reason: reviewReason };
}

export async function reconcileShareAttemptForJob(
  jobId: string,
  options?: {
    allowFailedAuthorized?: boolean;
    overrides?: Partial<ShareReconciliationDependencies>;
  },
): Promise<ReconcileSingleShareResult> {
  const { deps, ownsReader } = buildDependencies(options?.overrides);
  const allowFailedAuthorized = options?.allowFailedAuthorized === true;
  try {
    const candidate = await deps.repository.getCandidate(jobId, { allowFailedAuthorized });
    if (!candidate) {
      return { outcome: 'skipped', reason: 'Job is not an eligible expired authorized Share' };
    }
    return await reconcileCandidate(candidate, deps, {
      allowFailedAuthorized,
      closeMissingTokenizedRunning: false,
    });
  } finally {
    if (ownsReader) deps.evidenceReader.close?.();
  }
}

export async function reconcileExpiredShareAttempts(options?: {
  limit?: number;
  overrides?: Partial<ShareReconciliationDependencies>;
}): Promise<ReconcileExpiredShareAttemptsResult> {
  const { deps, ownsReader } = buildDependencies(options?.overrides);
  const limit = options?.limit ?? 20;
  const reconciled: JobRecord[] = [];
  const reviewRequired: JobRecord[] = [];
  const failed: JobRecord[] = [];

  try {
    const preAuthClosed = await deps.repository.failExpiredPreAuthorization(limit);
    for (const job of preAuthClosed) {
      deps.publishEvent({ type: 'job_state_changed', job });
      failed.push(job);
    }

    const candidates = await deps.repository.listExpiredAuthorized(limit);
    for (const candidate of candidates) {
      const result = await reconcileCandidate(candidate, deps, {
        allowFailedAuthorized: false,
        closeMissingTokenizedRunning: true,
      });
      if (result.outcome === 'reconciled') {
        reconciled.push(result.job);
      } else if (result.outcome === 'review_required') {
        reviewRequired.push(result.job);
      } else if (result.outcome === 'retryable_failed') {
        failed.push(result.job);
      }
    }

    return { reconciled, reviewRequired, failed };
  } finally {
    if (ownsReader) deps.evidenceReader.close?.();
  }
}
