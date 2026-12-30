import { isUtf8 } from 'node:buffer';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { fileTypeFromBuffer } from 'file-type';
import { z } from 'zod';

import {
  type FileFormat,
  fileTypes,
  saveMaterial,
  teacherMaterials,
  type Upload,
} from '../../domain/student-materials.js';
import { getAuthenticatedUser } from '../auth-middleware.js';
import type { AsyncPreHandler } from './context.js';

const links = z.array(z.guid()).max(100);
const metadata = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.enum(['reference', 'practice', 'other']),
  lessonIds: links,
});
const maxBytes = 5 * 1024 * 1024;

const external = metadata.extend({
  url: z
    .string()
    .trim()
    .max(2048)
    .url()
    .transform((value) => new URL(value))
    .refine(
      (url) =>
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        url.href.length <= 2048 &&
        url.hostname !== 'homework.eslpipeline.com' &&
        !(url.hostname === 'learner.eslpipeline.com' && url.pathname.startsWith('/worksheet/')),
    ),
});
async function detect(content: Buffer, name: string, mime: string): Promise<FileFormat | null> {
  const ext = name.split('.').pop()?.toLowerCase();
  if (!content.length || !ext) return null;
  if (ext === 'txt' || ext === 'md' || ext === 'markdown') {
    if (
      !['text/plain', 'text/markdown', 'application/octet-stream', 'text/x-markdown'].includes(
        mime,
      ) ||
      !isUtf8(content) ||
      content.includes(0)
    )
      return null;
    return ext === 'txt' ? 'txt' : 'md';
  }
  const format = ext === 'jpeg' ? 'jpg' : ext;
  if (format !== 'pdf' && format !== 'png' && format !== 'jpg' && format !== 'mp3') return null;
  if (mime !== fileTypes[format] && mime !== 'application/octet-stream') return null;
  if (format === 'pdf' && !content.subarray(-1024).includes('%%EOF')) return null;
  try {
    return (await fileTypeFromBuffer(content))?.mime === fileTypes[format] ? format : null;
  } catch {
    return null;
  }
}
export function registerStudentMaterials(
  app: FastifyInstance,
  guards: AsyncPreHandler[],
  workspaceFor: (request: FastifyRequest) => Promise<string>,
) {
  const path = '/students/:id/materials';
  app.get<{ Params: { id: string } }>(path, { preHandler: guards }, async (req, reply) => {
    const result = await teacherMaterials(req.params.id, await workspaceFor(req));
    return result
      ? reply.header('Cache-Control', 'private, no-store').send(result)
      : reply.code(404).send();
  });
  app.post<{ Params: { id: string } }>(path, { preHandler: guards }, async (req, reply) => {
    const key = z.uuid().optional().safeParse(req.headers['idempotency-key']);
    if (!key.success) return reply.code(400).send();
    const user = getAuthenticatedUser(req);
    if (!user) return reply.code(401).send();
    const create = async (lessonIds: string[], upload: Upload) => {
      const result = await saveMaterial(req.params.id, await workspaceFor(req), lessonIds, {
        ...upload,
        ...(key.data && { request: { key: key.data, userId: user.id } }),
      });
      if (!result) return reply.code(404).send();
      if ('conflict' in result && result.conflict) return reply.code(409).send();
      return reply.code(201).send({ id: result.id });
    };
    if (!req.isMultipart()) {
      const parsed = external.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send();
      const { title, category, lessonIds, url } = parsed.data;
      return create(lessonIds, {
        title,
        category,
        format: 'link',
        url: url.href,
        content: null,
      });
    }
    let content: Buffer | undefined;
    let format: FileFormat | null = null;
    let fields: unknown;
    for await (const part of req.parts({
      limits: { files: 1, fields: 1, parts: 3, fieldSize: 8192, fileSize: maxBytes + 1 },
    })) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file') return reply.code(400).send();
        content = await part.toBuffer();
        if (part.file.truncated || content.length > maxBytes) return reply.code(413).send();
        format = await detect(content, part.filename, part.mimetype);
        if (!format) return reply.code(415).send();
      } else if (
        part.fieldname === 'metadata' &&
        !part.valueTruncated &&
        typeof part.value === 'string'
      ) {
        try {
          fields = JSON.parse(part.value);
        } catch {
          return reply.code(400).send();
        }
      } else return reply.code(400).send();
    }
    const parsed = metadata.safeParse(fields);
    if (!parsed.success || !format || !content) return reply.code(400).send();
    const { lessonIds, title, category } = parsed.data;
    return create(lessonIds, {
      title,
      category,
      format,
      content,
      url: null,
    });
  });
  app.put<{ Params: { id: string; materialId: string } }>(
    path + '/:materialId/lessons',
    { preHandler: guards },
    async (req, reply) => {
      const parsed = z.object({ lessonIds: links }).safeParse(req.body);
      if (!parsed.success || !z.guid().safeParse(req.params.materialId).success)
        return reply.code(400).send();
      const result = await saveMaterial(
        req.params.id,
        await workspaceFor(req),
        parsed.data.lessonIds,
        req.params.materialId,
      );
      return result ? reply.send(result) : reply.code(404).send();
    },
  );
}
