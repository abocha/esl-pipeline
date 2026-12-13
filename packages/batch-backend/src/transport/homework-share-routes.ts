import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { FastifyInstance, FastifyReply } from 'fastify';

import {
  HOMEWORK_SHARE_HOST,
  HOMEWORK_SHARE_TOKEN,
  homeworkSharePrefix,
} from '@esl-pipeline/orchestrator';

const PATH = '/_homework-share/:token';

function shareHeaders(reply: FastifyReply) {
  return reply
    .header('Cache-Control', 'private, no-store')
    .header('Referrer-Policy', 'no-referrer')
    .header('X-Robots-Tag', 'noindex, nofollow, noarchive')
    .header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'none'",
        "script-src 'unsafe-inline'",
        "style-src 'unsafe-inline'",
        "img-src 'self' https: data:",
        "media-src 'self' blob:",
        'frame-src https://www.youtube.com https://player.vimeo.com',
      ].join('; '),
    );
}

export function registerHomeworkShareRoutes(
  app: FastifyInstance,
  bucket: string,
  client = new S3Client({ region: process.env.AWS_REGION ?? 'ap-southeast-1' }),
) {
  app.addHook('onClose', async () => client.destroy());
  app.route<{ Params: { token: string; asset?: string } }>({
    method: ['GET', 'HEAD'],
    url: PATH,
    exposeHeadRoute: false,
    handler: handle,
  });
  app.route<{ Params: { token: string; asset?: string } }>({
    method: ['GET', 'HEAD'],
    url: `${PATH}/:asset`,
    exposeHeadRoute: false,
    handler: handle,
  });

  async function handle(
    request: import('fastify').FastifyRequest<{ Params: { token: string; asset?: string } }>,
    reply: FastifyReply,
  ) {
    shareHeaders(reply);
    const { token, asset } = request.params;
    const notFound = () =>
      reply.code(404).type('text/plain; charset=utf-8').send('Homework link not found');
    if (
      request.hostname !== HOMEWORK_SHARE_HOST ||
      !HOMEWORK_SHARE_TOKEN.test(token) ||
      (asset !== undefined && !/^audio-(?:0|[1-9][0-9]{0,3})\.mp3$/.test(asset))
    ) {
      return notFound();
    }
    const prefix = homeworkSharePrefix(token);
    const page = { Bucket: bucket, Key: `${prefix}/index.html` };
    const object = asset ? { Bucket: bucket, Key: `${prefix}/${asset}` } : page;
    const range = asset ? request.headers.range : undefined;
    try {
      // The HTML object is the revocation point for the entire publication, including media.
      if (asset) await client.send(new HeadObjectCommand(page));
      reply.type(asset ? 'audio/mpeg' : 'text/html; charset=utf-8');
      if (asset) reply.header('Accept-Ranges', 'bytes');
      if (range && !/^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)) {
        const metadata = await client.send(new HeadObjectCommand(object));
        return reply
          .header('Content-Range', `bytes */${metadata.ContentLength ?? '*'}`)
          .code(416)
          .send();
      }
      if (request.method === 'HEAD') {
        const result = await client.send(new HeadObjectCommand(object));
        if (result.ContentLength !== undefined)
          reply.header('Content-Length', result.ContentLength);
        return reply.send();
      }
      const result = await client.send(new GetObjectCommand({ ...object, Range: range }));
      if (result.ContentLength !== undefined) reply.header('Content-Length', result.ContentLength);
      if (result.ContentRange) reply.code(206).header('Content-Range', result.ContentRange);
      return reply.send(result.Body);
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
        ?.httpStatusCode;
      if (status === 403 || status === 404) return notFound();
      if (status === 416) {
        const total = (error as { ActualObjectSize?: string })?.ActualObjectSize;
        if (total && /^\d+$/.test(total)) reply.header('Content-Range', `bytes */${total}`);
        return reply.code(416).send();
      }
      return reply
        .code(502)
        .type('text/plain; charset=utf-8')
        .send('Homework is temporarily unavailable');
    }
  }
}
