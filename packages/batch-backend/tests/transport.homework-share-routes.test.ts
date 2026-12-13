import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { homeworkSharePrefix } from '@esl-pipeline/orchestrator';

import { safeHttpLogUrl } from '../src/transport/calendar-callback-logging.js';
import { registerHomeworkShareRoutes } from '../src/transport/homework-share-routes.js';

const token = 'AAAAAAAAAAAAAAAAAAAAAA';
const path = '/_homework-share/' + token;
const headers = { host: 'homework.eslpipeline.com' };
const prefix = homeworkSharePrefix(token);

describe('unlisted homework route', () => {
  let app: ReturnType<typeof Fastify>;
  const send = vi.fn();
  beforeEach(() => {
    send.mockReset();
    app = Fastify();
    registerHomeworkShareRoutes(app, 'fixture-private', {
      send,
      destroy: vi.fn(),
    } as unknown as S3Client);
  });
  afterEach(async () => app.close());

  it('serves HTML directly by capability, without cookies or cache', async () => {
    send.mockResolvedValue({ Body: Readable.from(['<!doctype html><p>Lesson</p>']) });
    const result = await app.inject({ url: path, headers });
    expect(result.statusCode).toBe(200);
    expect(result.body).toContain('Lesson');
    expect(result.headers['cache-control']).toBe('private, no-store');
    expect(result.headers['referrer-policy']).toBe('no-referrer');
    expect(result.headers.location).toBeUndefined();
    expect(send.mock.calls[0]?.[0].input).toMatchObject({
      Bucket: 'fixture-private',
      Key: prefix + '/index.html',
    });
  });

  it('serves byte ranges and checks the revocation point before media', async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({
      Body: Readable.from([Buffer.from('abc')]),
      ContentRange: 'bytes 4-6/10',
      ContentLength: 3,
    });
    const result = await app.inject({
      url: path + '/audio-0.mp3',
      headers: { ...headers, range: 'bytes=4-6' },
    });
    expect(result.statusCode).toBe(206);
    expect(result.body).toBe('abc');
    expect(result.headers['content-range']).toBe('bytes 4-6/10');
    expect(result.headers['content-type']).toBe('audio/mpeg');
    expect(send.mock.calls.map(([cmd]) => cmd.input)).toEqual([
      { Bucket: 'fixture-private', Key: prefix + '/index.html' },
      { Bucket: 'fixture-private', Key: prefix + '/audio-0.mp3', Range: 'bytes=4-6' },
    ]);
  });

  it('returns audio metadata for HEAD without opening an S3 media stream', async () => {
    send.mockResolvedValueOnce({}).mockResolvedValueOnce({ ContentLength: 42 });
    const result = await app.inject({ method: 'HEAD', url: `${path}/audio-0.mp3`, headers });
    expect(result.statusCode).toBe(200);
    expect(result.body).toBe('');
    expect(result.headers['content-length']).toBe('42');
    expect(send.mock.calls.map(([cmd]) => cmd.constructor.name)).toEqual([
      'HeadObjectCommand',
      'HeadObjectCommand',
    ]);
  });

  it('denies the application host, malformed IDs, and other object paths', async () => {
    for (const request of [
      { url: path, headers: { host: 'app.eslpipeline.com' } },
      { url: '/_homework-share/too-short', headers },
      { url: path + '/%2e%2e%2faudio-0.mp3', headers },
    ]) {
      expect((await app.inject(request)).statusCode).toBe(404);
    }
    expect(send).not.toHaveBeenCalled();
    expect(safeHttpLogUrl(path)).toBe('homework_share');
  });

  it('returns 404 for the revoked page and its audio even with the original token', async () => {
    send.mockRejectedValue({ $metadata: { httpStatusCode: 403 } });
    expect((await app.inject({ url: path, headers })).statusCode).toBe(404);
    expect((await app.inject({ url: path + '/audio-0.mp3', headers })).statusCode).toBe(404);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.every(([cmd]) => cmd.input.Key.endsWith('/index.html'))).toBe(true);
  });
});
