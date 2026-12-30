import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  type GenerateDraftRequest,
  type GenerateDraftResponse,
  HOMEWORK_MODELS,
  type HomeworkAdminOverview,
} from '@esl-pipeline/contracts';

import { generateDraft } from '../../application/generate-draft.js';
import type { ProviderStructuredRawExecutionResult } from '../../application/generation-providers.js';
import { readOrganizationQuota } from '../../application/organization-quota.js';
import {
  finishHomeworkRun,
  getHomeworkModel,
  heartbeatHomeworkRun,
  readHomeworkRun,
  recentHomeworkRuns,
  setHomeworkModel,
  startHomeworkRun,
} from '../../domain/homework-generations.js';
import { isPromptPackageSourceCanonical } from '../../domain/prompt-package-repository.js';
import { getUserById } from '../../domain/user-repository.js';
import { logger } from '../../infrastructure/logger.js';
import { getAuthenticatedUser, requireRole } from '../auth-middleware.js';
import { errorResponse } from '../route-helpers.js';
import type { ExtendedRoutesContext } from './context.js';

export function registerHomeworkRoutes(
  app: FastifyInstance,
  { authenticate, config }: Pick<ExtendedRoutesContext, 'authenticate' | 'config'>,
) {
  const currentAdmin = async (request: FastifyRequest, reply: FastifyReply) => {
    const id = getAuthenticatedUser(request)?.id;
    const user = id && (await getUserById(id));
    if (!user || !user.isActive || user.role !== 'admin')
      return reply.code(403).send({ error: 'forbidden' });
  };
  const admin = { preHandler: [authenticate, requireRole(['admin']), currentAdmin] };
  app.get('/admin/homework', admin, async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const [model, recent] = await Promise.all([getHomeworkModel(), recentHomeworkRuns()]);
    return { model, recent } satisfies HomeworkAdminOverview;
  });
  app.put('/admin/homework/model', admin, async (request, reply) => {
    const parsed = z
      .object({ model: z.enum(HOMEWORK_MODELS) })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    await setHomeworkModel(parsed.data.model);
    return parsed.data;
  });
  app.get('/admin/homework/quota', admin, async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    return readOrganizationQuota(config.openAiAdminKey);
  });
  app.get('/generation/drafts/:runId', { preHandler: [authenticate] }, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    const params = z.object({ runId: z.string().uuid() }).safeParse(request.params);
    const query = z.object({ promptPackageId: z.string().uuid() }).safeParse(request.query);
    const userId = getAuthenticatedUser(request)?.id;
    if (!params.success || !query.success || !userId) return errorResponse(reply, 'not_found');
    const run = await readHomeworkRun(params.data.runId, userId, query.data.promptPackageId);
    if (!run || !(await isPromptPackageSourceCanonical(query.data.promptPackageId)))
      return errorResponse(reply, 'not_found');
    return run;
  });
}

// Keep the synchronous API for existing clients. A disconnected browser can reattach by ID.
export async function runHomeworkGeneration(
  body: GenerateDraftRequest,
  userId: string,
  config: ExtendedRoutesContext['config'],
) {
  const id = body.runId ?? randomUUID();
  const start = await startHomeworkRun(
    id,
    userId,
    body.promptPackageId,
    config.generation.providers.openai.requestTimeoutMs,
  );
  if ('conflict' in start) return start;
  const heartbeat = setInterval(() => {
    void heartbeatHomeworkRun(id).catch(() =>
      logger.warn('Homework generation heartbeat failed', { id }),
    );
  }, 10000);
  let receipt: ProviderStructuredRawExecutionResult | undefined;
  let generated: GenerateDraftResponse | null = null;
  try {
    generated = await generateDraft(
      {
        promptPackageId: body.promptPackageId,
        maxOutputTokens: body.maxOutputTokens,
        provider: 'openai',
        model: start.model,
      },
      {
        config,
        onProviderResult: (result) => {
          receipt = result;
        },
      },
    );
    return generated;
  } finally {
    clearInterval(heartbeat);
    await finishHomeworkRun(id, generated, receipt);
  }
}
