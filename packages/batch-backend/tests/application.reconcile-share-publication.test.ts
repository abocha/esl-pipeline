import { createHash, randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import type { AssignmentV1 } from '@esl-pipeline/contracts';
import { ASSIGNMENT_HTML_RENDERER_VERSION } from '@esl-pipeline/html-publisher';
import {
  type AssignmentManifest,
  HOMEWORK_SHARE_HOST,
  homeworkSharePrefix,
} from '@esl-pipeline/orchestrator';

import { assignmentHash } from '../src/application/assignment-artifact.js';
import {
  buildShareAttemptManifestMdPath,
  type FrozenAssignmentReadOutcome,
  type ManifestReadOutcome,
  reconcileExpiredShareAttempts,
  reconcileShareAttemptForJob,
  type RemoteObjectHead,
  type RemoteObjectHeadOutcome,
  type SharePublicationEvidenceReader,
  type SharePublicationStorageEnv,
  type ShareReconciliationDependencies,
  verifySharePublicationEvidence,
} from '../src/application/reconcile-share-publication.js';
import type { BatchBackendConfig } from '../src/config/env.js';
import type { JobEvent } from '../src/domain/job-events.js';
import type { JobRecord } from '../src/domain/job-model.js';
import type { ShareAttemptReconciliationCandidate } from '../src/domain/job-repository.js';
import { assignmentFixture } from './assignment-v1.test-harness.js';

const SHARE_TOKEN = `${'A'.repeat(21)}A`;
const OTHER_TOKEN = `${'B'.repeat(21)}Q`;
const PRIVATE_BUCKET = 'synthetic-private-homework';
const STANDARD_BUCKET = 'synthetic-standard-assets';
const REGION = 'ap-southeast-1';

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function hexToBase64(hex: string): string {
  return Buffer.from(hex, 'hex').toString('base64');
}

interface SyntheticStoredObject {
  body: Buffer;
  sha256: string;
  checksumSha256?: string;
  etag: string;
  identity?: string;
}

class SyntheticShareStorage {
  readonly manifests = new Map<string, string>();
  readonly objects = new Map<string, SyntheticStoredObject>();
  readonly frozenAssignments = new Map<string, AssignmentV1>();
  writeCount = 0;
  ttsCount = 0;
  inaccessibleManifest = false;
  inaccessibleObjects = false;
  inaccessibleFrozen = false;
  headDelayMs = 0;

  objectKey(bucket: string, key: string): string {
    return `${bucket}::${key}`;
  }

  putObject(
    bucket: string,
    key: string,
    body: Buffer | string,
    options: { identity?: string; sha256Override?: string; includeChecksum?: boolean } = {},
  ): { sha256: string; etag: string; sizeBytes: number } {
    this.writeCount += 1;
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const bodySha256 = sha256Hex(buf);
    const sha256 = options.sha256Override ?? bodySha256;
    const etag = `"${sha256.slice(0, 32)}"`;
    this.objects.set(this.objectKey(bucket, key), {
      body: buf,
      sha256,
      checksumSha256: options.includeChecksum ? hexToBase64(bodySha256) : undefined,
      etag,
      identity: options.identity,
    });
    return { sha256, etag, sizeBytes: buf.length };
  }

  putManifest(attemptMdPath: string, manifest: AssignmentManifest | string): string {
    this.writeCount += 1;
    const manifestPath = attemptMdPath.replace(/\.md$/, '.manifest.json');
    this.manifests.set(
      manifestPath,
      typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2),
    );
    return manifestPath;
  }

  createReader(): SharePublicationEvidenceReader {
    return {
      readManifest: async (attemptMdPath: string): Promise<ManifestReadOutcome> => {
        const manifestPath = attemptMdPath.replace(/\.md$/, '.manifest.json');
        if (this.inaccessibleManifest) {
          return { status: 'inaccessible', manifestPath, reason: 'Synthetic manifest outage' };
        }
        const raw = this.manifests.get(manifestPath);
        if (raw === undefined) {
          return { status: 'missing', manifestPath };
        }
        try {
          const parsed = JSON.parse(raw) as AssignmentManifest;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { status: 'invalid', manifestPath, reason: 'Manifest is not an object' };
          }
          return { status: 'found', manifestPath, manifest: parsed };
        } catch {
          return { status: 'invalid', manifestPath, reason: 'Malformed JSON' };
        }
      },
      headObject: async (bucket: string, key: string): Promise<RemoteObjectHeadOutcome> => {
        if (this.headDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.headDelayMs));
        }
        if (this.inaccessibleObjects) {
          return { status: 'inaccessible', reason: 'Synthetic S3 outage' };
        }
        const stored = this.objects.get(this.objectKey(bucket, key));
        if (!stored) {
          return { status: 'missing' };
        }
        const head: RemoteObjectHead = {
          contentLength: stored.body.length,
          etag: stored.etag,
          sha256Metadata: stored.sha256,
          identityMetadata: stored.identity,
          checksumSha256: stored.checksumSha256,
        };
        return { status: 'found', object: head };
      },
      readFrozenAssignment: async (artifact): Promise<FrozenAssignmentReadOutcome> => {
        if (this.inaccessibleFrozen) {
          return { status: 'inaccessible', reason: 'Synthetic frozen storage outage' };
        }
        const assignment = this.frozenAssignments.get(artifact.storageUri);
        if (!assignment) {
          return { status: 'invalid', reason: 'Frozen assignment missing' };
        }
        if (assignmentHash(assignment) !== artifact.contentHash) {
          return { status: 'invalid', reason: 'Frozen assignment hash mismatch' };
        }
        return { status: 'found', assignment };
      },
    };
  }
}

interface SyntheticJobRow {
  job: JobRecord;
  shareAttemptId: string | null;
  sharePhase: 'claimed' | 'executing' | 'authorized' | 'cancelled' | 'review_required' | null;
  shareToken: string | null;
  shareLeaseUntil: Date | null;
  publicationSequence: number;
  publishedContentHash: string | null;
  sessionOwnerValid: boolean;
  hasPublishedDescendant: boolean;
}

class SyntheticDisposableDb {
  readonly jobs = new Map<string, SyntheticJobRow>();
  readonly handoffs: Array<{ lineageKey: string; jobId: string; studentId: string }> = [];
  readonly emailOutbox: Array<{ jobId: string; rootId: string }> = [];
  now = new Date('2026-12-29T00:00:00.000Z');
  private lockTail = Promise.resolve();

  private async withLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  insert(row: SyntheticJobRow): void {
    this.jobs.set(row.job.id, row);
  }

  private isAuthorityValid(row: SyntheticJobRow): boolean {
    return (
      row.sessionOwnerValid &&
      !row.hasPublishedDescendant &&
      row.job.assignmentRendererVersion === ASSIGNMENT_HTML_RENDERER_VERSION
    );
  }

  private isUnpublished(row: SyntheticJobRow): boolean {
    return (
      row.job.htmlUrl == null &&
      row.job.manifestPath == null &&
      row.publishedContentHash === null &&
      row.publicationSequence === 0
    );
  }

  private isCancelled(row: SyntheticJobRow): boolean {
    return (
      row.sharePhase === 'cancelled' ||
      Boolean(row.job.error && row.job.error.toLowerCase().startsWith('cancelled'))
    );
  }

  createRepository(): ShareReconciliationDependencies['repository'] {
    return {
      listExpiredAuthorized: async (limit = 20) => {
        const result: ShareAttemptReconciliationCandidate[] = [];
        for (const row of this.jobs.values()) {
          if (
            row.job.state === 'running' &&
            row.sharePhase === 'authorized' &&
            row.shareAttemptId !== null &&
            row.shareLeaseUntil !== null &&
            row.shareLeaseUntil.getTime() <= this.now.getTime() &&
            row.job.sourceJobId == null &&
            row.job.assignmentArtifact != null &&
            row.job.publishTarget === 'html' &&
            this.isUnpublished(row) &&
            !this.isCancelled(row)
          ) {
            result.push({
              job: { ...row.job },
              shareAttemptId: row.shareAttemptId,
              sharePhase: 'authorized',
              shareToken: row.shareToken,
              authorityValid: this.isAuthorityValid(row),
            });
          }
        }
        return result.slice(0, limit);
      },

      getCandidate: async (jobId, options) => {
        const row = this.jobs.get(jobId);
        if (!row) return null;
        const allowFailed = options?.allowFailedAuthorized === true;
        const stateOk =
          (row.job.state === 'running' &&
            row.shareLeaseUntil !== null &&
            row.shareLeaseUntil.getTime() <= this.now.getTime()) ||
          (allowFailed && row.job.state === 'failed' && row.shareLeaseUntil === null);
        if (
          !stateOk ||
          row.sharePhase !== 'authorized' ||
          row.shareAttemptId === null ||
          row.job.sourceJobId != null ||
          row.job.assignmentArtifact == null ||
          row.job.publishTarget !== 'html' ||
          !this.isUnpublished(row) ||
          this.isCancelled(row)
        ) {
          return null;
        }
        return {
          job: { ...row.job },
          shareAttemptId: row.shareAttemptId,
          sharePhase: 'authorized',
          shareToken: row.shareToken,
          authorityValid: this.isAuthorityValid(row),
        };
      },

      reconcileSuccess: async (args) =>
        this.withLock(() => {
          const row = this.jobs.get(args.id);
          if (!row) return null;
          const stateOk =
            (row.job.state === 'running' &&
              row.shareLeaseUntil !== null &&
              row.shareLeaseUntil.getTime() <= this.now.getTime()) ||
            (args.allowFailedAuthorized === true &&
              row.job.state === 'failed' &&
              row.shareLeaseUntil === null);
          const tokenOk = args.expectShareToken
            ? row.shareToken !== null &&
              args.htmlUrl === `https://${HOMEWORK_SHARE_HOST}/${row.shareToken}`
            : row.shareToken === null;
          const ownerOk = !args.expectedUserId || row.job.userId === args.expectedUserId;
          if (
            !stateOk ||
            row.shareAttemptId !== args.attempt ||
            row.sharePhase !== 'authorized' ||
            this.isCancelled(row) ||
            row.job.assignmentArtifact?.contentHash !== args.contentHash ||
            !this.isAuthorityValid(row) ||
            !this.isUnpublished(row) ||
            !tokenOk ||
            !ownerOk
          ) {
            return null;
          }
          row.job = {
            ...row.job,
            state: 'succeeded',
            error: null,
            manifestPath: args.manifestPath,
            htmlUrl: args.htmlUrl,
            finishedAt: row.job.finishedAt ?? args.finishedAt ?? this.now,
            updatedAt: this.now,
          };
          row.shareLeaseUntil = null;
          row.publicationSequence = 1;
          row.publishedContentHash = args.contentHash;
          if (row.job.studentId && row.job.assignmentArtifact) {
            if (process.env.STUDENT_HOMEWORK_EMAIL_ENABLED === 'true' && row.job.lessonId) {
              this.emailOutbox.push({ jobId: row.job.id, rootId: row.job.id });
            }
            this.handoffs.push({
              lineageKey: row.job.id,
              jobId: row.job.id,
              studentId: row.job.studentId,
            });
          }
          return { ...row.job };
        }),

      markReviewRequired: async (args) =>
        this.withLock(() => {
          const row = this.jobs.get(args.id);
          if (!row) return null;
          const stateOk =
            (row.job.state === 'running' &&
              row.shareLeaseUntil !== null &&
              row.shareLeaseUntil.getTime() <= this.now.getTime()) ||
            (args.allowFailedAuthorized === true &&
              row.job.state === 'failed' &&
              row.shareLeaseUntil === null);
          if (
            !stateOk ||
            row.shareAttemptId !== args.attempt ||
            row.sharePhase !== 'authorized' ||
            this.isCancelled(row) ||
            !this.isUnpublished(row)
          ) {
            return null;
          }
          row.job = {
            ...row.job,
            state: 'failed',
            error:
              args.reason && args.reason.startsWith('review_required:')
                ? args.reason
                : 'review_required: Share publication outcome unknown',
            finishedAt: row.job.finishedAt ?? this.now,
            updatedAt: this.now,
          };
          row.sharePhase = 'review_required';
          row.shareLeaseUntil = null;
          return { ...row.job };
        }),

      failExpiredAuthorizedById: async (args) =>
        this.withLock(() => {
          const row = this.jobs.get(args.id);
          if (
            !row ||
            row.job.state !== 'running' ||
            row.shareAttemptId !== args.attempt ||
            row.sharePhase !== 'authorized' ||
            row.shareToken === null ||
            row.shareLeaseUntil === null ||
            row.shareLeaseUntil.getTime() > this.now.getTime() ||
            this.isCancelled(row) ||
            !this.isUnpublished(row)
          ) {
            return null;
          }
          row.job = {
            ...row.job,
            state: 'failed',
            error: 'Share interrupted. Retry publication.',
            finishedAt: row.job.finishedAt ?? this.now,
            updatedAt: this.now,
          };
          row.shareLeaseUntil = null;
          return { ...row.job };
        }),

      failExpiredPreAuthorization: async () =>
        this.withLock(() => {
          const closed: JobRecord[] = [];
          for (const row of this.jobs.values()) {
            if (
              row.job.state === 'running' &&
              (row.sharePhase === 'claimed' || row.sharePhase === 'executing') &&
              row.shareLeaseUntil !== null &&
              row.shareLeaseUntil.getTime() <= this.now.getTime()
            ) {
              row.job = {
                ...row.job,
                state: 'failed',
                error: 'Share interrupted. Retry publication.',
                finishedAt: this.now,
                updatedAt: this.now,
              };
              row.shareLeaseUntil = null;
              closed.push({ ...row.job });
            }
          }
          return closed;
        }),
    };
  }
}

function buildScenario(options: {
  mode: 'private' | 'standard';
  withTts?: boolean;
  includePronunciation?: boolean;
  leaseExpired?: boolean;
  sharePhase?: SyntheticJobRow['sharePhase'];
  state?: JobRecord['state'];
  rendererVersion?: number;
  studentId?: string | null;
} = { mode: 'private' }) {
  const storage = new SyntheticShareStorage();
  const db = new SyntheticDisposableDb();
  const baseAssignment = assignmentFixture();
  const assignment: AssignmentV1 = options.includePronunciation
    ? {
        ...baseAssignment,
        pronunciation: {
          mode: 'shadow_sentence',
          title: 'Shadow sentence',
          sentence: 'I will finish this homework today.',
          focusNotes: ['Link "will finish" smoothly.'],
        },
      }
    : { ...baseAssignment, pronunciation: undefined };
  const hash = assignmentHash(assignment);
  const jobId = randomUUID();
  const attemptId = randomUUID();
  const storageUri = `local://drafts/content/${hash}.json`;
  storage.frozenAssignments.set(storageUri, assignment);

  const withTts = options.withTts ?? true;
  const shareToken = options.mode === 'private' ? SHARE_TOKEN : null;
  const storageEnv: SharePublicationStorageEnv = {
    homeworkShareBucket: options.mode === 'private' ? PRIVATE_BUCKET : undefined,
    s3Bucket: STANDARD_BUCKET,
    s3Prefix: 'test-prefix',
    awsRegion: REGION,
    filesystemUploadDir: '/synthetic/uploads',
    storageProvider: 's3',
  };

  const job: JobRecord = {
    id: jobId,
    studentId: options.studentId === undefined ? randomUUID() : options.studentId,
    userId: randomUUID(),
    state: options.state ?? 'running',
    md: null,
    mdStorageUri: storageUri,
    assignmentArtifact: {
      format: 'assignment_v1',
      schemaVersion: 1,
      serializationVersion: 1,
      workingVersion: 1,
      contentHash: hash,
      storageUri,
    },
    assignmentRendererVersion: options.rendererVersion ?? ASSIGNMENT_HTML_RENDERER_VERSION,
    recordingId: randomUUID(),
    transcriptId: randomUUID(),
    promptPackageId: randomUUID(),
    draftId: randomUUID(),
    lessonId: randomUUID(),
    withTts,
    upload: 's3',
    publishTarget: 'html',
    htmlUrl: null,
    manifestPath: null,
    error: null,
    sourceJobId: null,
    createdAt: new Date('2026-12-28T23:55:00.000Z'),
    updatedAt: new Date('2026-12-28T23:56:00.000Z'),
    startedAt: new Date('2026-12-28T23:56:00.000Z'),
    finishedAt: null,
  };

  const leaseExpired = options.leaseExpired ?? true;
  const row: SyntheticJobRow = {
    job,
    shareAttemptId: attemptId,
    sharePhase: options.sharePhase ?? 'authorized',
    shareToken,
    shareLeaseUntil:
      job.state === 'running'
        ? new Date(db.now.getTime() + (leaseExpired ? -5_000 : 60_000))
        : null,
    publicationSequence: 0,
    publishedContentHash: null,
    sessionOwnerValid: true,
    hasPublishedDescendant: false,
  };
  db.insert(row);

  const attemptMdPath = buildShareAttemptManifestMdPath(
    jobId,
    attemptId,
    storageEnv.filesystemUploadDir,
  );

  // Simulate worker having completed uploads + manifest write, then crashing before DB success.
  let manifest: AssignmentManifest;
  if (options.mode === 'private') {
    const prefix = homeworkSharePrefix(SHARE_TOKEN);
    const shareUrl = `https://${HOMEWORK_SHARE_HOST}/${SHARE_TOKEN}`;
    const publishedSlots: string[] = [];
    let studyTextArtifact: NonNullable<AssignmentManifest['audioArtifacts']>['studyText'];
    let pronunciationArtifact: NonNullable<AssignmentManifest['audioArtifacts']>['pronunciation'];

    if (withTts) {
      const studyStored = storage.putObject(PRIVATE_BUCKET, `${prefix}/audio-0.mp3`, 'mp3-study', {
        identity: `${hash}:audio:study_text`,
        includeChecksum: true,
      });
      publishedSlots.push('0:study_text');
      studyTextArtifact = {
        key: `${prefix}/audio-0.mp3`,
        url: `${shareUrl}/audio-0.mp3`,
        sha256: studyStored.sha256,
        etag: studyStored.etag,
        sizeBytes: studyStored.sizeBytes,
        reused: false,
      };
      if (assignment.pronunciation) {
        const primaryStored = storage.putObject(
          PRIVATE_BUCKET,
          `${prefix}/audio-1.mp3`,
          'mp3-pron-primary',
          { identity: `${hash}:audio:shadow-main`, includeChecksum: true },
        );
        publishedSlots.push('1:shadow-main');
        const itemStored = storage.putObject(
          PRIVATE_BUCKET,
          `${prefix}/audio-2.mp3`,
          'mp3-pron-item',
          { identity: `${hash}:audio:chunk-1`, includeChecksum: true },
        );
        publishedSlots.push('2:chunk-1');
        pronunciationArtifact = {
          mode: 'shadow_sentence',
          primaryClip: {
            id: 'shadow-main',
            kind: 'shadow_sentence',
            engine: 'provider',
            text: assignment.pronunciation.sentence,
            key: `${prefix}/audio-1.mp3`,
            url: `${shareUrl}/audio-1.mp3`,
            sha256: primaryStored.sha256,
            etag: primaryStored.etag,
            sizeBytes: primaryStored.sizeBytes,
          },
          itemClips: [
            {
              id: 'chunk-1',
              kind: 'connected_speech_line',
              engine: 'provider',
              text: 'will finish',
              key: `${prefix}/audio-2.mp3`,
              url: `${shareUrl}/audio-2.mp3`,
              sha256: itemStored.sha256,
              etag: itemStored.etag,
              sizeBytes: itemStored.sizeBytes,
            },
          ],
        };
      }
    }

    const audioSet = sha256Hex(publishedSlots.join('\n'));
    const htmlStored = storage.putObject(
      PRIVATE_BUCKET,
      `${prefix}/index.html`,
      '<html><body>Private Homework</body></html>',
      {
        identity: `${hash}:html:r${ASSIGNMENT_HTML_RENDERER_VERSION}:${audioSet}`,
        includeChecksum: true,
      },
    );

    manifest = {
      schemaVersion: 6,
      assignmentHash: hash,
      mdHash: hash,
      publishTarget: 'html',
      htmlUrl: shareUrl,
      htmlKey: `${prefix}/index.html`,
      htmlHash: htmlStored.sha256,
      htmlEtag: htmlStored.etag,
      htmlReused: false,
      publication: {
        schemaVersion: 1,
        rendererVersion: ASSIGNMENT_HTML_RENDERER_VERSION,
        title: assignment.metadata.title,
        icon: assignment.metadata.icon ?? '🎧',
        studyTextAudioUrl: studyTextArtifact?.url ?? null,
        pronunciationAudioUrl: assignment.pronunciation
          ? (pronunciationArtifact?.primaryClip?.url ?? null)
          : null,
      },
      audioArtifacts: {
        ...(studyTextArtifact ? { studyText: studyTextArtifact } : {}),
        ...(pronunciationArtifact ? { pronunciation: pronunciationArtifact } : {}),
      },
      timestamp: '2026-12-28T23:57:00.000Z',
    };
  } else {
    const htmlBody = '<html><body>Standard Homework</body></html>';
    const renderHash = sha256Hex(`html-v1:${htmlBody}`);
    const htmlKey = `test-prefix/materials/html/artifacts/${renderHash}.html`;
    const htmlUrl = `https://${STANDARD_BUCKET}.s3.${REGION}.amazonaws.com/${htmlKey}`;
    const htmlStored = storage.putObject(STANDARD_BUCKET, htmlKey, htmlBody, {
      sha256Override: renderHash,
      includeChecksum: false,
    });

    const lessonTitle =
      assignment.metadata.title
        .replace(/^homework\s+assignment\s*:\s*/i, '')
        .replaceAll(/[/\\:*?"<>|]+/g, '-')
        .replaceAll(/\s+/g, ' ')
        .replaceAll(/[-.\s]+$/g, '')
        .trim() || 'Homework Assignment';

    let studyTextArtifact: NonNullable<AssignmentManifest['audioArtifacts']>['studyText'];
    let pronunciationArtifact: NonNullable<AssignmentManifest['audioArtifacts']>['pronunciation'];
    if (withTts) {
      const audioHash = sha256Hex('synth-request-study');
      const audioKey = `test-prefix/audio/final/${audioHash}/${lessonTitle} - Study Text.mp3`;
      const encodedKey = audioKey.split('/').map(encodeURIComponent).join('/');
      const audioUrl = `https://${STANDARD_BUCKET}.s3.${REGION}.amazonaws.com/${encodedKey}`;
      const audioStored = storage.putObject(STANDARD_BUCKET, audioKey, 'mp3-standard-study', {
        sha256Override: audioHash,
        includeChecksum: false,
      });
      studyTextArtifact = {
        hash: audioHash,
        key: audioKey,
        url: audioUrl,
        etag: audioStored.etag,
        sizeBytes: audioStored.sizeBytes,
        reused: false,
      };
      if (assignment.pronunciation) {
        const pronHash = sha256Hex('synth-request-pron');
        const pronKey = `test-prefix/audio/pronunciation/${pronHash}/${lessonTitle} - Pronunciation.mp3`;
        const encodedPronKey = pronKey.split('/').map(encodeURIComponent).join('/');
        const pronUrl = `https://${STANDARD_BUCKET}.s3.${REGION}.amazonaws.com/${encodedPronKey}`;
        const pronStored = storage.putObject(STANDARD_BUCKET, pronKey, 'mp3-standard-pron', {
          sha256Override: pronHash,
          includeChecksum: false,
        });
        pronunciationArtifact = {
          mode: 'shadow_sentence',
          primaryClip: {
            id: 'shadow-main',
            kind: 'shadow_sentence',
            engine: 'provider',
            text: assignment.pronunciation.sentence,
            hash: pronHash,
            key: pronKey,
            url: pronUrl,
            etag: pronStored.etag,
            sizeBytes: pronStored.sizeBytes,
            reused: false,
          },
          itemClips: [],
        };
      }
    }

    manifest = {
      schemaVersion: 6,
      assignmentHash: hash,
      mdHash: hash,
      publishTarget: 'html',
      htmlUrl,
      htmlKey,
      htmlHash: renderHash,
      htmlEtag: htmlStored.etag,
      htmlReused: false,
      publication: {
        schemaVersion: 1,
        rendererVersion: ASSIGNMENT_HTML_RENDERER_VERSION,
        title: assignment.metadata.title,
        icon: assignment.metadata.icon ?? '🎧',
        studyTextAudioUrl: studyTextArtifact?.url ?? null,
        pronunciationAudioUrl: assignment.pronunciation
          ? (pronunciationArtifact?.primaryClip?.url ?? null)
          : null,
      },
      audioArtifacts: {
        ...(studyTextArtifact ? { studyText: studyTextArtifact } : {}),
        ...(pronunciationArtifact ? { pronunciation: pronunciationArtifact } : {}),
      },
      timestamp: '2026-12-28T23:57:00.000Z',
    };
  }

  const manifestPath = storage.putManifest(attemptMdPath, manifest);
  // Reset counters after synthetic pre-crash publication setup.
  storage.writeCount = 0;
  storage.ttsCount = 0;

  const events: JobEvent[] = [];
  const requestHomeworkMemory = vi.fn(async () => null);
  const config = {
    orchestrator: { manifestStore: 'filesystem' },
    storage: { provider: 's3', bucketName: STANDARD_BUCKET },
    generation: { targets: {} },
  } as unknown as BatchBackendConfig;

  const overrides: Partial<ShareReconciliationDependencies> = {
    config,
    storageEnv,
    evidenceReader: storage.createReader(),
    repository: db.createRepository(),
    publishEvent: (event) => events.push(event),
    requestHomeworkMemory,
    now: () => db.now,
  };

  return {
    storage,
    db,
    row,
    jobId,
    attemptId,
    attemptMdPath,
    manifestPath,
    manifest,
    hash,
    assignment,
    storageEnv,
    events,
    requestHomeworkMemory,
    overrides,
  };
}

describe('application/reconcile-share-publication', () => {
  it('reconciles an expired private-bucket Share after crash post-manifest with zero extra publish or TTS', async () => {
    const s = buildScenario({ mode: 'private', withTts: true, includePronunciation: true });

    const result = await reconcileExpiredShareAttempts({ overrides: s.overrides });

    expect(result.reconciled).toHaveLength(1);
    expect(result.reviewRequired).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.reconciled[0]).toMatchObject({
      id: s.jobId,
      state: 'succeeded',
      manifestPath: s.manifestPath,
      htmlUrl: `https://${HOMEWORK_SHARE_HOST}/${SHARE_TOKEN}`,
    });
    expect(s.row.publicationSequence).toBe(1);
    expect(s.row.publishedContentHash).toBe(s.hash);
    expect(s.db.handoffs).toEqual([
      { lineageKey: s.jobId, jobId: s.jobId, studentId: s.row.job.studentId! },
    ]);
    expect(s.events).toHaveLength(1);
    expect(s.events[0]).toMatchObject({
      type: 'job_state_changed',
      job: { id: s.jobId, state: 'succeeded' },
    });
    expect(s.requestHomeworkMemory).toHaveBeenCalledTimes(1);
    expect(s.requestHomeworkMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          jobId: s.jobId,
          studentId: s.row.job.studentId,
          publishKind: 'initial',
          requirePublicationHandoff: true,
        }),
      }),
    );
    expect(s.storage.writeCount).toBe(0);
    expect(s.storage.ttsCount).toBe(0);
  });

  it('reconciles an expired standard-S3 Share (no share_token) once when manifest and remote HTML + audio verify', async () => {
    const s = buildScenario({ mode: 'standard', withTts: true });

    const result = await reconcileExpiredShareAttempts({ overrides: s.overrides });

    expect(result.reconciled).toHaveLength(1);
    expect(result.reconciled[0]?.state).toBe('succeeded');
    expect(s.row.publicationSequence).toBe(1);
    expect(s.row.publishedContentHash).toBe(s.hash);
    expect(s.db.handoffs).toHaveLength(1);
    expect(s.storage.writeCount).toBe(0);
    expect(s.storage.ttsCount).toBe(0);
  });

  it('reconciles an expired no-TTS Share and omits homework-memory handoff when studentId is absent', async () => {
    const s = buildScenario({ mode: 'private', withTts: false, studentId: null });

    const result = await reconcileExpiredShareAttempts({ overrides: s.overrides });

    expect(result.reconciled).toHaveLength(1);
    expect(s.row.publicationSequence).toBe(1);
    expect(s.db.handoffs).toEqual([]);
    expect(s.requestHomeworkMemory).not.toHaveBeenCalled();
    expect(s.storage.writeCount).toBe(0);
  });

  it('handles parallel reconcilers concurrently and commits the success transaction exactly once', async () => {
    const s = buildScenario({ mode: 'private', withTts: true, includePronunciation: true });
    s.storage.headDelayMs = 20;

    const [first, second, third] = await Promise.all([
      reconcileExpiredShareAttempts({ overrides: s.overrides }),
      reconcileExpiredShareAttempts({ overrides: s.overrides }),
      reconcileShareAttemptForJob(s.jobId, { overrides: s.overrides }),
    ]);

    const totalReconciled =
      first.reconciled.length +
      second.reconciled.length +
      (third.outcome === 'reconciled' ? 1 : 0);
    expect(totalReconciled).toBe(1);
    expect(first.reviewRequired).toEqual([]);
    expect(second.reviewRequired).toEqual([]);
    expect(s.row.job.state).toBe('succeeded');
    expect(s.row.publicationSequence).toBe(1);
    expect(s.db.handoffs).toHaveLength(1);
    expect(s.events).toHaveLength(1);
    expect(s.requestHomeworkMemory).toHaveBeenCalledTimes(1);
    expect(s.storage.writeCount).toBe(0);
  });

  it('preserves Stage 1 fences: live lease untouched, pre-auth closes retryable, pre-0095 untouched', async () => {
    const live = buildScenario({ mode: 'private', leaseExpired: false });
    const liveResult = await reconcileExpiredShareAttempts({ overrides: live.overrides });
    expect(liveResult).toEqual({ reconciled: [], reviewRequired: [], failed: [] });
    expect(live.row.job.state).toBe('running');

    const preAuth = buildScenario({ mode: 'private', sharePhase: 'executing' });
    const preAuthResult = await reconcileExpiredShareAttempts({ overrides: preAuth.overrides });
    expect(preAuthResult.reconciled).toEqual([]);
    expect(preAuthResult.failed).toHaveLength(1);
    expect(preAuth.row.job.state).toBe('failed');
    expect(preAuth.row.job.error).toContain('Retry');
    expect(preAuth.row.publicationSequence).toBe(0);

    // Pre-0095 manual-review row (share_attempt_id = null, share_phase = review_required)
    const legacy = buildScenario({ mode: 'standard', state: 'failed', sharePhase: 'review_required' });
    legacy.row.shareAttemptId = null;
    legacy.row.job.error = 'review_required: Share predates publication checkpoints';
    const legacySweep = await reconcileExpiredShareAttempts({ overrides: legacy.overrides });
    const legacyDirect = await reconcileShareAttemptForJob(legacy.jobId, {
      allowFailedAuthorized: true,
      overrides: legacy.overrides,
    });
    expect(legacySweep).toEqual({ reconciled: [], reviewRequired: [], failed: [] });
    expect(legacyDirect.outcome).toBe('skipped');
    expect(legacy.row.job.error).toBe('review_required: Share predates publication checkpoints');
  });

  it('respects prior cancellation and concurrent cancellation racing with remote verification', async () => {
    const alreadyCancelled = buildScenario({ mode: 'private', state: 'failed' });
    alreadyCancelled.row.job.error = 'cancelled: teacher stopped';
    const res1 = await reconcileShareAttemptForJob(alreadyCancelled.jobId, {
      allowFailedAuthorized: true,
      overrides: alreadyCancelled.overrides,
    });
    expect(res1.outcome).toBe('skipped');
    expect(alreadyCancelled.row.job.state).toBe('failed');
    expect(alreadyCancelled.row.job.error).toBe('cancelled: teacher stopped');

    // Concurrent cancellation during storage verification
    const racing = buildScenario({ mode: 'private' });
    const baseReader = racing.storage.createReader();
    const cancelDuringHead: SharePublicationEvidenceReader = {
      ...baseReader,
      headObject: async (bucket, key) => {
        racing.row.job = { ...racing.row.job, state: 'failed', error: 'cancelled: stop now' };
        racing.row.shareLeaseUntil = null;
        return baseReader.headObject(bucket, key);
      },
    };
    const res2 = await reconcileExpiredShareAttempts({
      overrides: { ...racing.overrides, evidenceReader: cancelDuringHead },
    });
    expect(res2.reconciled).toEqual([]);
    expect(res2.reviewRequired).toEqual([]);
    expect(racing.row.job.state).toBe('failed');
    expect(racing.row.job.error).toBe('cancelled: stop now');
    expect(racing.db.handoffs).toEqual([]);
  });

  it('refuses reconciliation on newer published descendant or prior publication', async () => {
    const newer = buildScenario({ mode: 'private' });
    newer.row.hasPublishedDescendant = true;
    const newerRes = await reconcileExpiredShareAttempts({ overrides: newer.overrides });
    expect(newerRes.reconciled).toEqual([]);
    expect(newerRes.reviewRequired).toHaveLength(1);
    expect(newer.row.sharePhase).toBe('review_required');
    expect(newer.row.publicationSequence).toBe(0);
    expect(newer.db.handoffs).toEqual([]);

    const prior = buildScenario({ mode: 'private' });
    prior.row.publicationSequence = 1;
    prior.row.job.htmlUrl = `https://${HOMEWORK_SHARE_HOST}/${SHARE_TOKEN}`;
    const priorRes = await reconcileExpiredShareAttempts({ overrides: prior.overrides });
    expect(priorRes).toEqual({ reconciled: [], reviewRequired: [], failed: [] });
    expect(prior.db.handoffs).toEqual([]);
  });

  it.each([
    [
      'wrong assignmentHash in manifest',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.putManifest(s.attemptMdPath, { ...s.manifest, assignmentHash: '0'.repeat(64) });
      },
    ],
    [
      'wrong renderer version in manifest',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.putManifest(s.attemptMdPath, {
          ...s.manifest,
          publication: { ...s.manifest.publication!, rendererVersion: 2 },
        });
      },
    ],
    [
      'unsupported frozen renderer in DB',
      (s: ReturnType<typeof buildScenario>) => {
        s.row.job.assignmentRendererVersion = 2;
      },
    ],
    [
      'wrong owner/lineage in DB',
      (s: ReturnType<typeof buildScenario>) => {
        s.row.sessionOwnerValid = false;
      },
    ],
    [
      'wrong share token URL in manifest',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.putManifest(s.attemptMdPath, {
          ...s.manifest,
          htmlUrl: `https://${HOMEWORK_SHARE_HOST}/${OTHER_TOKEN}`,
        });
      },
    ],
    [
      'wrong remote HTML identity',
      (s: ReturnType<typeof buildScenario>) => {
        const obj = s.storage.objects.get(
          s.storage.objectKey(PRIVATE_BUCKET, s.manifest.htmlKey!),
        )!;
        obj.identity = `${'f'.repeat(64)}:html:r3:${'0'.repeat(64)}`;
      },
    ],
    [
      'corrupted remote HTML checksum',
      (s: ReturnType<typeof buildScenario>) => {
        const obj = s.storage.objects.get(
          s.storage.objectKey(PRIVATE_BUCKET, s.manifest.htmlKey!),
        )!;
        obj.checksumSha256 = hexToBase64('f'.repeat(64));
      },
    ],
    [
      'wrong remote audio identity',
      (s: ReturnType<typeof buildScenario>) => {
        const audioKey = s.manifest.audioArtifacts!.studyText!.key!;
        const obj = s.storage.objects.get(s.storage.objectKey(PRIVATE_BUCKET, audioKey))!;
        obj.identity = `${s.hash}:audio:wrong_slot`;
      },
    ],
    [
      'missing remote HTML object',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.objects.delete(s.storage.objectKey(PRIVATE_BUCKET, s.manifest.htmlKey!));
      },
    ],
    [
      'missing remote audio object',
      (s: ReturnType<typeof buildScenario>) => {
        const audioKey = s.manifest.audioArtifacts!.studyText!.key!;
        s.storage.objects.delete(s.storage.objectKey(PRIVATE_BUCKET, audioKey));
      },
    ],
    [
      'malformed manifest JSON',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.putManifest(s.attemptMdPath, '{broken json');
      },
    ],
    [
      'missing studyText audio when withTts is true',
      (s: ReturnType<typeof buildScenario>) => {
        s.storage.putManifest(s.attemptMdPath, {
          ...s.manifest,
          publication: { ...s.manifest.publication!, studyTextAudioUrl: null },
          audioArtifacts: {},
        });
      },
    ],
    [
      'bucket config mismatch',
      (s: ReturnType<typeof buildScenario>) => {
        s.storageEnv.homeworkShareBucket = undefined;
      },
    ],
  ])(
    'rejects %s, closes to review_required without leaking token, and performs zero extra publish',
    async (_label, corrupt) => {
      const s = buildScenario({ mode: 'private', withTts: true });
      corrupt(s);
      s.storage.writeCount = 0;

      const result = await reconcileExpiredShareAttempts({ overrides: s.overrides });

      expect(result.reconciled).toEqual([]);
      expect(result.reviewRequired).toHaveLength(1);
      expect(s.row.job.state).toBe('failed');
      expect(s.row.sharePhase).toBe('review_required');
      expect(s.row.job.error).toMatch(/^review_required:/);
      expect(s.row.job.error).not.toContain(SHARE_TOKEN);
      expect(s.row.publicationSequence).toBe(0);
      expect(s.db.handoffs).toEqual([]);
      expect(s.storage.writeCount).toBe(0);
    },
  );

  it('closes missing manifest appropriately per token mode without blind retry', async () => {
    const untracked = buildScenario({ mode: 'standard', withTts: true });
    untracked.storage.manifests.delete(untracked.manifestPath);
    const r1 = await reconcileExpiredShareAttempts({ overrides: untracked.overrides });
    expect(r1.reconciled).toEqual([]);
    expect(r1.reviewRequired).toHaveLength(1);
    expect(untracked.row.sharePhase).toBe('review_required');
    expect(untracked.row.job.state).toBe('failed');
    expect(untracked.storage.writeCount).toBe(0);

    const tokenized = buildScenario({ mode: 'private', withTts: true });
    tokenized.storage.manifests.delete(tokenized.manifestPath);
    const r2 = await reconcileExpiredShareAttempts({ overrides: tokenized.overrides });
    expect(r2.reconciled).toEqual([]);
    expect(r2.reviewRequired).toEqual([]);
    expect(r2.failed).toHaveLength(1);
    expect(tokenized.row.sharePhase).toBe('authorized');
    expect(tokenized.row.job.state).toBe('failed');
    expect(tokenized.row.job.error).toContain('Retry');
    expect(tokenized.storage.writeCount).toBe(0);
  });

  it.each(['manifest', 'objects', 'frozen'] as const)(
    'closes to review_required when %s storage is inaccessible',
    async (outage) => {
      const s = buildScenario({ mode: 'private', withTts: true });
      if (outage === 'manifest') s.storage.inaccessibleManifest = true;
      if (outage === 'objects') s.storage.inaccessibleObjects = true;
      if (outage === 'frozen') s.storage.inaccessibleFrozen = true;

      const result = await reconcileExpiredShareAttempts({ overrides: s.overrides });

      expect(result.reconciled).toEqual([]);
      expect(result.reviewRequired).toHaveLength(1);
      expect(s.row.sharePhase).toBe('review_required');
      expect(s.row.job.state).toBe('failed');
      expect(s.row.job.error).toBe('review_required: Share publication evidence unavailable');
      expect(s.row.job.error).not.toContain(SHARE_TOKEN);
      expect(s.row.publicationSequence).toBe(0);
      expect(s.db.handoffs).toEqual([]);
      expect(s.storage.writeCount).toBe(0);
    },
  );

  it('rejects audio set mismatch in remote HTML identity when an audio clip is omitted', async () => {
    const s = buildScenario({ mode: 'private', withTts: true, includePronunciation: true });
    // Remove itemClip from manifest while keeping HTML identity computed with itemClip.
    const trimmedPron = {
      ...s.manifest.audioArtifacts!.pronunciation!,
      itemClips: [],
    };
    s.storage.putManifest(s.attemptMdPath, {
      ...s.manifest,
      audioArtifacts: { ...s.manifest.audioArtifacts, pronunciation: trimmedPron },
    });

    const candidate: ShareAttemptReconciliationCandidate = {
      job: s.row.job,
      shareAttemptId: s.attemptId,
      sharePhase: 'authorized',
      shareToken: SHARE_TOKEN,
      authorityValid: true,
    };
    const verdict = await verifySharePublicationEvidence({
      candidate,
      storageEnv: s.storageEnv,
      evidenceReader: s.storage.createReader(),
    });
    expect(verdict).toEqual({
      verdict: 'conflicting',
      reason: 'Remote HTML object identity or checksum mismatch',
    });
  });
});
