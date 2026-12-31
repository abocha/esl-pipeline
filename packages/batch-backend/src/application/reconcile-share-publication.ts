import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { z } from 'zod';

import type { AssignmentArtifactReference, AssignmentV1 } from '@esl-pipeline/contracts';
import { ASSIGNMENT_HTML_RENDERER_VERSION } from '@esl-pipeline/html-publisher';
import {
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
import {
  AssignmentArtifactValidationError,
  readAssignmentArtifact,
} from './assignment-artifact.js';
import { requestHomeworkMemoryGeneration } from './request-homework-memory-generation.js';

const EXPECTED_MANIFEST_SCHEMA_VERSION = 6;
const SHA256_HEX = /^[0-9a-f]{64}$/;

const REVIEW_UNKNOWN = 'review_required: Share publication outcome unknown';
const REVIEW_CONFLICT = 'review_required: Share publication evidence conflict';
const REVIEW_INACCESSIBLE = 'review_required: Share publication evidence unavailable';
const REVIEW_AUTHORITY = 'review_required: Share publication authority invalid';

const Sha256HexSchema = z.string().regex(SHA256_HEX);
const AudioEvidenceSchema = z.object({
  key: z.string().min(1),
  url: z.string().min(1),
  sha256: Sha256HexSchema,
  sizeBytes: z.number().int().positive().optional(),
  etag: z.string().optional(),
});
const ClipEvidenceSchema = AudioEvidenceSchema.extend({ id: z.string().regex(/\S/) });

/** Every manifest field that reconciliation relies on. The file is untrusted at any depth. */
const ManifestEvidenceSchema = z.object({
  schemaVersion: z.literal(EXPECTED_MANIFEST_SCHEMA_VERSION),
  publishTarget: z.literal('html'),
  assignmentHash: Sha256HexSchema,
  mdHash: Sha256HexSchema,
  timestamp: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
  publication: z.object({
    schemaVersion: z.literal(1),
    rendererVersion: z.number(),
    title: z.string(),
    icon: z.string(),
    studyTextAudioUrl: z.string().nullable(),
    pronunciationAudioUrl: z.string().nullable(),
  }),
  htmlUrl: z.string().min(1),
  htmlKey: z.string().min(1),
  htmlHash: Sha256HexSchema,
  htmlEtag: z.string().optional(),
  audioArtifacts: z
    .object({
      studyText: AudioEvidenceSchema.optional(),
      // A field of older manifests; the current renderer never publishes it.
      pronunciationShadowSentence: z.undefined().optional(),
      pronunciation: z
        .object({
          primaryClip: ClipEvidenceSchema.nullish(),
          itemClips: z.array(ClipEvidenceSchema).optional(),
        })
        .optional(),
    })
    .optional(),
});

export type ManifestReadOutcome =
  | { status: 'found'; manifestPath: string; manifest: unknown }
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
      homeworkDisplay: { title: string; icon?: string };
    }
  | { verdict: 'missing_manifest'; reason: string }
  | { verdict: 'untracked'; reason: string }
  | { verdict: 'conflicting'; reason: string }
  | { verdict: 'inaccessible'; reason: string };

export type ReconcileSingleShareResult =
  | { outcome: 'reconciled'; job: JobRecord }
  | { outcome: 'review_required'; job: JobRecord; reason: string }
  | { outcome: 'retryable_failed'; job: JobRecord }
  /** Proves only that this attempt left no manifest. A retry must still hold this attempt. */
  | { outcome: 'manifest_missing'; shareAttemptId: string }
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

/**
 * Only NoSuchKey proves that a key is absent. NoSuchBucket and a bare 404 (all that HEAD can
 * report) also occur when the storage or its configuration is wrong.
 */
function isMissingS3Key(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'NoSuchKey';
}

function isFsNotFoundError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

async function pathExists(target: string): Promise<boolean> {
  return access(target).then(
    () => true,
    () => false,
  );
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

function parseManifestBody(body: string | undefined, manifestPath: string): ManifestReadOutcome {
  if (!body?.trim()) {
    return { status: 'invalid', manifestPath, reason: 'Empty manifest' };
  }
  try {
    return { status: 'found', manifestPath, manifest: JSON.parse(body) };
  } catch {
    return { status: 'invalid', manifestPath, reason: 'Malformed manifest JSON' };
  }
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
          if (isMissingS3Key(error)) {
            return { status: 'missing', manifestPath };
          }
          return {
            status: 'inaccessible',
            manifestPath,
            reason: 'Manifest storage read failed',
          };
        }
        return parseManifestBody(body, manifestPath);
      }

      const manifestPath = manifestPathFor(attemptMdPath);
      let contents: string;
      try {
        contents = await readFile(manifestPath, 'utf8');
      } catch (error) {
        // Without its directory, an absent file may only mean an unmounted upload volume.
        if (isFsNotFoundError(error) && (await pathExists(path.dirname(manifestPath)))) {
          return { status: 'missing', manifestPath };
        }
        return {
          status: 'inaccessible',
          manifestPath,
          reason: 'Manifest file could not be read',
        };
      }
      return parseManifestBody(contents, manifestPath);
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
        if (isMissingS3Key(error)) {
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
    awsRegion: process.env.AWS_REGION ?? process.env.S3_REGION ?? 'ap-southeast-1',
    filesystemUploadDir: process.env.FILESYSTEM_UPLOAD_DIR || './uploads',
    storageProvider: config.storage.provider,
  };
}

interface ExpectedAudioObjectCheck {
  key: string;
  expectedSha256: string;
  expectedIdentity: string;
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

  if (shareToken === null) {
    // The key and URL of a public page derive from the manifest's own htmlHash, and the stored
    // object carries no assignment identity. Nothing independent ties that page to this assignment.
    return { verdict: 'untracked', reason: 'Publication outside the private bucket is not bound' };
  }

  if (storageEnv.homeworkShareBucketError) {
    return { verdict: 'conflicting', reason: storageEnv.homeworkShareBucketError };
  }
  if (!HOMEWORK_SHARE_TOKEN.test(shareToken)) {
    return { verdict: 'conflicting', reason: 'Stored publication token format is invalid' };
  }
  const targetBucket = storageEnv.homeworkShareBucket;
  if (!targetBucket) {
    return {
      verdict: 'conflicting',
      reason: 'Homework bucket configuration does not match stored publication',
    };
  }
  const sharePrefix = homeworkSharePrefix(shareToken);
  const expectedHtmlUrl = `https://${HOMEWORK_SHARE_HOST}/${shareToken}`;
  const expectedHtmlKey = `${sharePrefix}/index.html`;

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

  const parsedManifest = ManifestEvidenceSchema.safeParse(manifestRead.manifest);
  if (!parsedManifest.success) {
    return { verdict: 'conflicting', reason: 'Manifest is malformed or incomplete' };
  }
  const manifest = parsedManifest.data;
  const { manifestPath } = manifestRead;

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

  if (
    manifest.assignmentHash !== artifact.contentHash ||
    manifest.mdHash !== artifact.contentHash
  ) {
    return { verdict: 'conflicting', reason: 'Manifest assignment hash mismatch' };
  }
  const expectedIcon = assignment.metadata.icon ?? '🎧';
  if (
    manifest.publication.rendererVersion !== job.assignmentRendererVersion ||
    manifest.publication.title !== assignment.metadata.title ||
    manifest.publication.icon !== expectedIcon
  ) {
    return { verdict: 'conflicting', reason: 'Manifest publication metadata mismatch' };
  }

  if (manifest.htmlUrl !== expectedHtmlUrl || manifest.htmlKey !== expectedHtmlKey) {
    return {
      verdict: 'conflicting',
      reason: 'Manifest HTML target does not match authorized publication',
    };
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

  // Mirrors publishPrivateHomework: the position names the object, and a gap keeps its number.
  const audioEntries = [
    ...(studyText ? [{ index: 0, slot: 'study_text', audio: studyText }] : []),
    ...(primaryClip ? [{ index: 1, slot: primaryClip.id, audio: primaryClip }] : []),
    ...itemClips.map((clip, offset) => ({ index: 2 + offset, slot: clip.id, audio: clip })),
  ];
  const audioChecks: ExpectedAudioObjectCheck[] = [];
  for (const { index, slot, audio } of audioEntries) {
    if (
      audio.key !== `${sharePrefix}/audio-${index}.mp3` ||
      audio.url !== `${expectedHtmlUrl}/audio-${index}.mp3`
    ) {
      return {
        verdict: 'conflicting',
        reason: 'Audio artifact target does not match authorized publication',
      };
    }
    audioChecks.push({
      key: audio.key,
      expectedSha256: audio.sha256,
      expectedIdentity: `${artifact.contentHash}:audio:${slot}`,
      expectedSizeBytes: audio.sizeBytes,
      expectedEtag: audio.etag,
    });
  }
  const audioSet = createHash('sha256')
    .update(audioEntries.map(({ index, slot }) => `${index}:${slot}`).join('\n'))
    .digest('hex');
  const expectedHtmlIdentity = `${artifact.contentHash}:html:r${job.assignmentRendererVersion}:${audioSet}`;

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
  if (
    htmlObj.identityMetadata !== expectedHtmlIdentity ||
    htmlObj.checksumSha256 !== hexToBase64(manifest.htmlHash)
  ) {
    return { verdict: 'conflicting', reason: 'Remote HTML object identity or checksum mismatch' };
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

  return {
    verdict: 'verified',
    manifestPath,
    htmlUrl: manifest.htmlUrl,
    publishedContentHash: artifact.contentHash,
    homeworkDisplay: { title: manifest.publication.title, icon: assignment.metadata.icon },
  };
}

function buildDependencies(overrides?: Partial<ShareReconciliationDependencies>): {
  deps: ShareReconciliationDependencies;
  ownsReader: boolean;
} {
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

/** Verification only reads. A failure it did not classify must not reopen or publish anything. */
async function verifyCandidate(
  candidate: ShareAttemptReconciliationCandidate,
  deps: ShareReconciliationDependencies,
): Promise<ShareEvidenceVerificationResult> {
  try {
    return await verifySharePublicationEvidence({
      candidate,
      storageEnv: deps.storageEnv,
      evidenceReader: deps.evidenceReader,
    });
  } catch (error) {
    // The message could quote the private link; the error name cannot.
    logger.error('Share publication evidence could not be evaluated', {
      jobId: candidate.job.id,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { verdict: 'conflicting', reason: 'Evidence evaluation failed' };
  }
}

async function reconcileCandidate(
  candidate: ShareAttemptReconciliationCandidate,
  deps: ShareReconciliationDependencies,
  options: { allowFailedAuthorized: boolean; closeMissingRunning: boolean },
): Promise<ReconcileSingleShareResult> {
  const { job, shareAttemptId } = candidate;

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

  const verification = await verifyCandidate(candidate, deps);

  if (verification.verdict === 'verified') {
    const succeeded = await deps.repository.reconcileSuccess({
      id: job.id,
      attempt: shareAttemptId,
      contentHash: verification.publishedContentHash,
      homeworkDisplay: verification.homeworkDisplay,
      manifestPath: verification.manifestPath,
      htmlUrl: verification.htmlUrl,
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

  if (verification.verdict === 'missing_manifest') {
    if (!options.closeMissingRunning) {
      return { outcome: 'manifest_missing', shareAttemptId };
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
      closeMissingRunning: false,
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
      let result: ReconcileSingleShareResult;
      try {
        result = await reconcileCandidate(candidate, deps, {
          allowFailedAuthorized: false,
          closeMissingRunning: true,
        });
      } catch (error) {
        // The attempt keeps its state for the next sweep; the others must not wait for it.
        logger.error('Expired Share attempt could not be reconciled; continuing', {
          jobId: candidate.job.id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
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
