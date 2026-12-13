import { CopyObjectCommand, GetPublicAccessBlockCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as uploader from '@esl-pipeline/storage-uploader';

import type { AudioArtifacts } from '../src/runtime/audio-artifacts.js';
import {
  getHomeworkShareBucket,
  HOMEWORK_SHARE_TOKEN,
  homeworkSharePrefix,
  publishPrivateHomework,
} from '../src/runtime/homework-share.js';
import { assignmentFixture } from './assignment-fixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function allowPrivateBucket() {
  return vi
    .spyOn(S3Client.prototype, 'send')
    .mockImplementation(async (command) =>
      command instanceof GetPublicAccessBlockCommand
        ? {
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: true,
              IgnorePublicAcls: true,
              BlockPublicPolicy: true,
              RestrictPublicBuckets: true,
            },
          }
        : {},
    );
}

describe('private homework publisher', () => {
  it('uploads only private objects and freezes a separate copy on republish', async () => {
    const upload = vi.spyOn(uploader, 'uploadFile').mockImplementation(async (_path, opts) => ({
      key: opts.key ?? '',
      url: 'https://storage.invalid/internal-only',
    }));
    const copy = allowPrivateBucket();
    const artifacts: AudioArtifacts = { studyText: { path: '/fixture/test.mp3' } };
    const request = { assignment: assignmentFixture() };
    const first = await publishPrivateHomework('private-homework', request, artifacts, true);
    const firstToken = new URL(first.url).pathname.slice(1);
    expect(HOMEWORK_SHARE_TOKEN.test(firstToken)).toBe(true);
    expect(first.key).toBe(homeworkSharePrefix(firstToken) + '/index.html');
    expect(first.html).toContain(first.url + '/audio-0.mp3');
    expect(first.html).not.toContain('storage.invalid');
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls.map(([, opts]) => [opts.bucket, opts.prefix, opts.public])).toEqual([
      ['private-homework', '', false],
      ['private-homework', '', false],
    ]);

    const second = await publishPrivateHomework('private-homework', request, artifacts, true);
    expect(second.url).not.toBe(first.url);
    expect(second.key).not.toBe(first.key);
    expect(second.html).toContain(second.url + '/audio-0.mp3');
    expect(second.html).not.toContain(first.url);
    const cmd = copy.mock.calls
      .map(([command]) => command)
      .find((command) => command instanceof CopyObjectCommand);
    expect(cmd).toBeInstanceOf(CopyObjectCommand);
    expect(cmd).toMatchObject({
      input: {
        Bucket: 'private-homework',
        CopySource: 'private-homework/' + homeworkSharePrefix(firstToken) + '/audio-0.mp3',
      },
    });
  });

  it('fails before uploading when any bucket public access block is off', async () => {
    vi.spyOn(S3Client.prototype, 'send').mockResolvedValue({
      PublicAccessBlockConfiguration: { BlockPublicAcls: true },
    } as never);
    const upload = vi.spyOn(uploader, 'uploadFile');
    await expect(
      publishPrivateHomework('private-homework', { assignment: assignmentFixture() }, {}, false),
    ).rejects.toThrow(/block all public access/);
    expect(upload).not.toHaveBeenCalled();
  });

  it('requires a separate bucket and rejects audio from arbitrary hosts', async () => {
    vi.stubEnv('S3_BUCKET', 'legacy-public');
    vi.stubEnv('ESL_HOMEWORK_SHARE_BUCKET', 'legacy-public');
    expect(() => getHomeworkShareBucket()).toThrow(/dedicated private/);
    allowPrivateBucket();
    const upload = vi.spyOn(uploader, 'uploadFile');
    await expect(
      publishPrivateHomework(
        'private-homework',
        { assignment: assignmentFixture() },
        {
          studyText: { url: 'https://example.test/audio/final/x.mp3' },
        },
        true,
      ),
    ).rejects.toThrow(/outside configured/);
    expect(upload).not.toHaveBeenCalled();
  });
});
