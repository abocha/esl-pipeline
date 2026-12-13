import { createHash, randomBytes } from 'node:crypto';
import { CopyObjectCommand, GetPublicAccessBlockCommand, S3Client } from '@aws-sdk/client-s3';

import { ConfigurationError } from '@esl-pipeline/contracts';
import {
  type AssignmentRenderOptions,
  renderAndPublishAssignmentToS3,
} from '@esl-pipeline/html-publisher';
import { uploadFile } from '@esl-pipeline/storage-uploader';

import type { AudioArtifact, AudioArtifacts } from './audio-artifacts.js';
import { resolveStudentFacingAudioMetadata } from './audio-artifacts.js';

export const HOMEWORK_SHARE_HOST = 'homework.eslpipeline.com';
export const HOMEWORK_SHARE_TOKEN = /^[A-Za-z0-9_-]{21}[AQgw]$/;

export function homeworkSharePrefix(token: string): string {
  return `homework-shares/${createHash('sha256').update(token, 'ascii').digest('hex')}`;
}

export function getHomeworkShareBucket(): string | undefined {
  const bucket = process.env.ESL_HOMEWORK_SHARE_BUCKET?.trim();
  if (
    bucket &&
    (bucket === process.env.S3_BUCKET?.trim() || !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket))
  ) {
    throw new ConfigurationError(
      'ESL_HOMEWORK_SHARE_BUCKET must be a dedicated private S3 bucket.',
    );
  }
  return bucket || undefined;
}

type RenderInput = AssignmentRenderOptions &
  Pick<Parameters<typeof renderAndPublishAssignmentToS3>[0], 'assignment'>;

function existingAudioSource(artifact: AudioArtifact, privateBucket: string) {
  if (!artifact.url) return null;
  const url = new URL(artifact.url);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  ) {
    throw new Error('Cannot reuse audio outside configured homework storage');
  }
  if (url.hostname === HOMEWORK_SHARE_HOST) {
    const [, token, asset, extra] = url.pathname.split('/');
    if (
      !extra &&
      token &&
      HOMEWORK_SHARE_TOKEN.test(token) &&
      asset &&
      /^audio-[0-9]+\.mp3$/.test(asset) &&
      artifact.key === `${homeworkSharePrefix(token)}/${asset}`
    ) {
      return { bucket: privateBucket, key: artifact.key };
    }
    throw new Error('Stored homework audio does not belong to that publication');
  }
  const bucket = process.env.S3_BUCKET;
  if (
    bucket &&
    (url.hostname === `${bucket}.s3.amazonaws.com` ||
      url.hostname === `${bucket}.s3.${process.env.AWS_REGION ?? 'ap-southeast-1'}.amazonaws.com`)
  ) {
    const key = decodeURIComponent(url.pathname.slice(1));
    const namespace = (process.env.S3_PREFIX ?? '').replace(/^\/+|\/+$/g, '');
    const localKey =
      namespace && key.startsWith(`${namespace}/`) ? key.slice(namespace.length + 1) : key;
    if (
      /^audio\/(?:final|pronunciation|pronunciation-item)\/.+\.mp3$/u.test(localKey) &&
      !key.split('/').some((part) => part === '.' || part === '..')
    ) {
      return { bucket, key };
    }
  }
  throw new Error('Cannot reuse audio outside configured homework storage');
}

export async function publishPrivateHomework(
  bucket: string,
  input: RenderInput,
  artifacts: AudioArtifacts,
  uploadLocalAudio: boolean,
): ReturnType<typeof renderAndPublishAssignmentToS3> {
  const token = randomBytes(16).toString('base64url');
  const prefix = homeworkSharePrefix(token);
  const shareUrl = `https://${HOMEWORK_SHARE_HOST}/${token}`;
  const region = process.env.AWS_REGION ?? 'ap-southeast-1';
  const s3 = new S3Client({ region });
  const entries = [
    { kind: 'study_text' as const, artifact: artifacts.studyText },
    { kind: 'pronunciation_primary' as const, artifact: artifacts.pronunciation?.primaryClip },
    ...(artifacts.pronunciation?.itemClips ?? []).map((artifact) => ({
      kind: 'pronunciation_item' as const,
      artifact,
    })),
  ];
  try {
    const { PublicAccessBlockConfiguration: block } = await s3.send(
      new GetPublicAccessBlockCommand({ Bucket: bucket }),
    );
    if (
      !block?.BlockPublicAcls ||
      !block.IgnorePublicAcls ||
      !block.BlockPublicPolicy ||
      !block.RestrictPublicBuckets
    ) {
      throw new ConfigurationError('The homework bucket must block all public access.');
    }
    for (const [index, { kind, artifact }] of entries.entries()) {
      if (!artifact) continue;
      const source = existingAudioSource(artifact, bucket);
      const key = `${prefix}/audio-${index}.mp3`;
      if (source) {
        await s3.send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: key,
            CopySource: `${source.bucket}/${source.key.split('/').map(encodeURIComponent).join('/')}`,
          }),
        );
      } else if (uploadLocalAudio && artifact.path) {
        await uploadFile(artifact.path, {
          backend: 's3',
          bucket,
          key,
          region,
          prefix: '',
          public: false,
          skipIfExists: false,
          mp3Metadata: resolveStudentFacingAudioMetadata(input.assignment.metadata.title, kind),
        });
      } else {
        continue;
      }
      artifact.key = key;
      artifact.url = `${shareUrl}/audio-${index}.mp3`;
    }
    const uploaded = await renderAndPublishAssignmentToS3({
      ...input,
      studyTextAudioUrl: artifacts.studyText?.url,
      pronunciationAudioUrl: artifacts.pronunciation?.primaryClip?.url,
      pronunciationAudio: artifacts.pronunciation,
      bucket,
      key: `${prefix}/index.html`,
      publicRead: false,
    });
    return { ...uploaded, url: shareUrl };
  } finally {
    s3.destroy();
  }
}
