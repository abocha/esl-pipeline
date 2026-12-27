import { CopyObjectCommand, GetPublicAccessBlockCommand, S3Client } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as uploader from '@esl-pipeline/storage-uploader';

import { createPipeline } from '../src/pipeline.js';
import type { AudioArtifacts } from '../src/runtime/audio-artifacts.js';
import {
  getHomeworkShareBucket,
  HOMEWORK_SHARE_TOKEN,
  homeworkSharePrefix,
  publishPrivateHomework,
} from '../src/runtime/homework-share.js';
import { assignmentFixture } from './assignment-fixture.js';

const storedToken = 'A'.repeat(22);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function allowPrivateBucket() {
  return vi.spyOn(S3Client.prototype, 'send').mockImplementation(async (command) =>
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
  it.each(['refused', 'manifest failed', 'pre-publish failure', 'private bucket disabled'])(
    'enforces Share checkpoint order when %s',
    { timeout: 30_000 },
    async (fault) => {
      vi.stubEnv(
        'ESL_HOMEWORK_SHARE_BUCKET',
        fault === 'pre-publish failure'
          ? 'invalid bucket'
          : fault === 'private bucket disabled'
            ? ''
            : 'private-homework',
      );
      const events: string[] = [];
      allowPrivateBucket();
      vi.spyOn(uploader, 'uploadFile').mockImplementation(async (_path, opts) => {
        events.push('upload');
        expect(opts.key).toBe(`${homeworkSharePrefix(storedToken)}/index.html`);
        return { key: opts.key ?? '', url: 'https://storage.invalid/internal' };
      });
      const pipeline = createPipeline({
        manifestStore: {
          manifestPathFor: () => 'fixture.manifest.json',
          readManifest: async () => null,
          writeManifest: async () => {
            events.push('manifest');
            throw new Error('manifest failed');
          },
        },
      });
      const result = await pipeline.executeNewAssignmentV2(
        {
          assignment: {
            assignment: assignmentFixture(),
            md: 'fixture.md',
            publishTarget: 'html',
            withTts: false,
          },
        },
        {
          dependencies: {
            htmlPublicationCheckpoint: async (hash, proposed) => {
              expect(hash).toMatch(/^[a-f0-9]{64}$/);
              if (fault === 'private bucket disabled') expect(proposed).toBeUndefined();
              else expect(proposed).toMatch(HOMEWORK_SHARE_TOKEN);
              events.push('authorized');
              if (fault === 'refused') throw new Error('refused');
              return storedToken;
            },
          },
        },
      );
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(storedToken);
      expect(events).toEqual(
        fault === 'manifest failed'
          ? ['authorized', 'upload', 'manifest']
          : fault === 'pre-publish failure'
            ? []
            : ['authorized'],
      );
    },
  );

  it.each([
    ['before audio', 0],
    ['between audio and HTML', 1],
    ['after HTML', 2],
  ])('converges on one URL and the first objects after a crash %s', async (_label, crashAt) => {
    allowPrivateBucket();
    const objects = new Map<string, { identity: string | undefined; sha256: string }>();
    let writes = 0;
    let crashed = false;
    vi.spyOn(uploader, 'uploadFile').mockImplementation(async (_path, opts) => {
      if (!crashed && writes === crashAt) {
        crashed = true;
        throw new Error('storage unavailable');
      }
      const key = opts.key ?? '';
      const existing = objects.get(key);
      if (existing) expect(existing.identity).toBe(opts.createOnlyIdentity);
      const stored = existing ?? {
        identity: opts.createOnlyIdentity,
        sha256: String(writes++).padStart(64, '0'),
      };
      objects.set(key, stored);
      return {
        key,
        url: 'https://storage.invalid/internal',
        reused: Boolean(existing),
        sha256: stored.sha256,
      };
    });
    const publish = () =>
      publishPrivateHomework(
        'private-homework',
        { assignment: assignmentFixture() },
        { studyText: { path: '/fixture/test.mp3' } },
        true,
        { token: storedToken, assignmentHash: 'c'.repeat(64) },
      );
    if (crashAt < 2) await expect(publish()).rejects.toThrow('storage unavailable');
    else {
      await publish();
      crashed = true;
    }
    const result = await publish();
    const prefix = homeworkSharePrefix(storedToken);
    expect(result).toMatchObject({
      url: `https://homework.eslpipeline.com/${storedToken}`,
      renderHash: '1'.padStart(64, '0'),
      reused: crashAt === 2,
    });
    expect([...objects.entries()]).toEqual([
      [
        `${prefix}/audio-0.mp3`,
        { identity: `${'c'.repeat(64)}:audio:study_text`, sha256: '0'.repeat(64) },
      ],
      [
        `${prefix}/index.html`,
        {
          identity: expect.stringMatching(/^c{64}:html:r\d+:[a-f0-9]{64}$/),
          sha256: '1'.padStart(64, '0'),
        },
      ],
    ]);
  });

  it('gives the page another identity when its set of audio clips changes', async () => {
    allowPrivateBucket();
    const identities: (string | undefined)[] = [];
    vi.spyOn(uploader, 'uploadFile').mockImplementation(async (_path, opts) => {
      if (opts.key?.endsWith('/index.html')) identities.push(opts.createOnlyIdentity);
      return { key: opts.key ?? '', url: 'https://storage.invalid/internal' };
    });
    for (const artifacts of [{ studyText: { path: '/fixture/test.mp3' } }, {}]) {
      await publishPrivateHomework(
        'private-homework',
        { assignment: assignmentFixture() },
        artifacts,
        true,
        { token: storedToken, assignmentHash: 'c'.repeat(64) },
      );
    }
    expect(identities[0]).toBeTruthy();
    expect(identities[1]).not.toBe(identities[0]);
  });

  it('refuses to copy over audio of a durable first Share', async () => {
    const send = allowPrivateBucket();
    const prefix = homeworkSharePrefix(storedToken);
    await expect(
      publishPrivateHomework(
        'private-homework',
        { assignment: assignmentFixture() },
        {
          studyText: {
            url: `https://homework.eslpipeline.com/${storedToken}/audio-0.mp3`,
            key: `${prefix}/audio-0.mp3`,
          },
        },
        true,
        { token: storedToken, assignmentHash: 'c'.repeat(64) },
      ),
    ).rejects.toThrow('cannot copy');
    expect(send.mock.calls.some(([command]) => command instanceof CopyObjectCommand)).toBe(false);
  });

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
