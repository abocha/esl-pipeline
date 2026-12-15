import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { saveMaterial, teacherMaterials } from '../../domain/student-materials.js';
import type { AsyncPreHandler } from './context.js';

const links = z.array(z.guid()).max(100);
const metadata = z.object({
  title: z.string().trim().min(1).max(160),
  category: z.enum(['reference', 'practice', 'other']),
  lessonIds: links,
});
const maxBytes = 5 * 1024 * 1024;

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
    if (!req.isMultipart()) return reply.code(415).send();
    let pdf: Buffer | undefined;
    let fields: unknown;
    for await (const part of req.parts({
      limits: { files: 1, fields: 1, parts: 3, fieldSize: 8192, fileSize: maxBytes + 1 },
    })) {
      if (part.type === 'file') {
        if (part.fieldname !== 'file' || part.mimetype !== 'application/pdf')
          return reply.code(415).send();
        pdf = await part.toBuffer();
        if (part.file.truncated || pdf.length > maxBytes) return reply.code(413).send();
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
    if (!parsed.success || !pdf) return reply.code(400).send();
    if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-')) || !pdf.subarray(-1024).includes('%%EOF'))
      return reply.code(415).send();
    const { lessonIds, title, category } = parsed.data;
    const result = await saveMaterial(req.params.id, await workspaceFor(req), lessonIds, {
      title,
      category,
      pdf,
    });
    return result ? reply.code(201).send(result) : reply.code(404).send();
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
