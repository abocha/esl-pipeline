import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import type { AssignmentDraftVersionPage } from '@esl-pipeline/contracts';

import {
  listAssignmentDraftVersions,
  previewAssignmentDraftVersion,
  restoreAssignmentDraftVersion,
} from '../../application/assignment-draft-versions.js';
import { toAssignmentSessionDto } from '../../application/assignment-sessions.js';
import { HistoricalAssignmentReadOnlyError } from '../../application/historical-assignment.js';
import { ArtifactWorkingConflictError } from '../../domain/artifact-working-conflict.js';
import {
  AssignmentDraftVersionError,
  type DraftVersionCursor,
} from '../../domain/assignment-draft-versions.js';
import {
  AssignmentSessionRepositoryError,
  AssignmentSessionRevisionConflictError,
} from '../../domain/assignment-session-repository.js';
import type { DraftRecord } from '../../domain/draft-model.js';
import { logger } from '../../infrastructure/logger.js';
import { getAuthenticatedUser } from '../auth-middleware.js';
import { errorResponse } from '../route-helpers.js';
import type { ExtendedRoutesContext } from './context.js';

const sessionParams = z.object({ id: z.string().uuid() });
const versionParams = sessionParams.extend({ versionId: z.string().min(1).max(100) });
const cursorSchema = z.object({ at: z.string().datetime({ precision: 6 }), id: z.string() });
const restoreSchema = z
  .object({
    action: z.enum(['restore', 'use_as_basis']),
    expectedRevision: z.number().int().positive(),
    expectedDraft: z
      .object({ id: z.string().uuid(), workingVersion: z.number().int().positive() })
      .strict()
      .nullable(),
    promptPackageId: z.string().uuid().optional(),
  })
  .strict();

export function registerAssignmentDraftVersionRoutes(
  app: FastifyInstance,
  { authenticate }: Pick<ExtendedRoutesContext, 'authenticate'>,
) {
  const base = '/assignment-sessions/:id/draft-versions';
  const options = { preHandler: [authenticate] };

  app.get(base, options, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const params = sessionParams.safeParse(request.params);
    const query = z.object({ cursor: z.string().optional() }).safeParse(request.query);
    const after = query.data?.cursor ? readCursor(query.data.cursor) : null;
    if (!params.success) return errorResponse(reply, 'not_found');
    if (!query.success || after === undefined) return errorResponse(reply, 'validation_failed');
    try {
      const { versions, next } = await listAssignmentDraftVersions({
        userId: getAuthenticatedUser(request)!.id,
        sessionId: params.data.id,
        after,
      });
      const nextCursor = next && Buffer.from(JSON.stringify(next)).toString('base64url');
      return { versions, nextCursor } satisfies AssignmentDraftVersionPage;
    } catch (error) {
      return refuse(reply, error);
    }
  });

  app.get(`${base}/:versionId`, options, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const params = versionParams.safeParse(request.params);
    if (!params.success) return errorResponse(reply, 'not_found');
    try {
      return await previewAssignmentDraftVersion({
        userId: getAuthenticatedUser(request)!.id,
        sessionId: params.data.id,
        versionId: params.data.versionId,
      });
    } catch (error) {
      return refuse(reply, error);
    }
  });

  app.post(`${base}/:versionId/restore`, options, async (request, reply) => {
    const params = versionParams.safeParse(request.params);
    const body = restoreSchema.safeParse(request.body);
    if (!params.success) return errorResponse(reply, 'not_found');
    if (!body.success) return errorResponse(reply, 'validation_failed');
    try {
      return await restoreAssignmentDraftVersion(
        {
          userId: getAuthenticatedUser(request)!.id,
          sessionId: params.data.id,
          versionId: params.data.versionId,
        },
        body.data,
      );
    } catch (error) {
      return refuse(reply, error);
    }
  });
}

function readCursor(value: string): DraftVersionCursor | undefined {
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    return undefined;
  }
}

function refuse(reply: FastifyReply, error: unknown) {
  if (error instanceof HistoricalAssignmentReadOnlyError)
    return reply.code(410).send({ error: error.code, code: error.code, message: error.message });
  if (error instanceof AssignmentDraftVersionError) {
    if (error.code === 'assignment_version_not_found') return errorResponse(reply, 'not_found');
    return reply
      .code(error.code === 'assignment_version_incompatible' ? 422 : 409)
      .send({ code: error.code });
  }
  if (error instanceof AssignmentSessionRevisionConflictError)
    return reply.code(409).send({
      code: 'assignment_session_revision_conflict',
      session: toAssignmentSessionDto(error.session),
    });
  if (error instanceof ArtifactWorkingConflictError) {
    const { workingVersion, contentHash } = error.latest as DraftRecord;
    return reply
      .code(409)
      .send({ code: 'artifact_working_conflict', artifact: { workingVersion, contentHash } });
  }
  if (error instanceof AssignmentSessionRepositoryError) {
    if (error.code === 'ASSIGNMENT_SESSION_NOT_FOUND') return errorResponse(reply, 'not_found');
    return reply.code(409).send({
      code: error.code.replace(/^ASSIGNMENT_(?=GENERATION_)/, '').toLowerCase(),
    });
  }
  // The message can quote lesson content.
  logger.error('Assignment draft version request failed', {
    event: 'assignment_draft_version_failed',
    error: error instanceof Error ? error.name : 'unknown',
  });
  return errorResponse(reply, 'internal_error');
}
