import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import {
  type GenerateDraftRequest,
  type GenerateDraftResponse,
  HOMEWORK_MODELS,
  type HomeworkAdminOverview,
} from '@esl-pipeline/contracts';

import {
  deliverGeneratedDraft,
  matchesAcceptedDraft,
} from '../../application/deliver-generated-draft.js';
import { generateDraft } from '../../application/generate-draft.js';
import type { ProviderStructuredRawExecutionResult } from '../../application/generation-providers.js';
import { readOrganizationQuota } from '../../application/organization-quota.js';
import { lockGenerationTarget } from '../../domain/assignment-session-repository.js';
import {
  finishHomeworkRun,
  getHomeworkModel,
  heartbeatHomeworkRun,
  pendingGenerationDeliveries,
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
    const read = () => readHomeworkRun(params.data.runId, userId, query.data.promptPackageId);
    let run = await read();
    if (run?.delivery?.state === 'pending') {
      await deliverOrLog(params.data.runId);
      run = await read();
    }
    if (!run) return errorResponse(reply, 'not_found');
    if (!(await isPromptPackageSourceCanonical(query.data.promptPackageId))) {
      // The answer no longer fits this lesson, but the tutor may learn what became of it.
      if (!run.delivery) return errorResponse(reply, 'not_found');
      delete run.result;
    }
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
  const { assignment, promptPackageId } = body;
  // An answer that could not be attached earlier comes before a new paid one.
  for (const pending of await pendingGenerationDeliveries(promptPackageId))
    await deliverOrLog(pending);
  const start = await startHomeworkRun(
    id,
    userId,
    promptPackageId,
    config.generation.providers.openai.requestTimeoutMs,
    assignment && {
      replaces: assignment.replaces,
      accepts: async (client) => {
        const target = await lockGenerationTarget(client, {
          sessionId: assignment.sessionId,
          userId,
          promptPackageId,
        });
        return (
          target !== null &&
          matchesAcceptedDraft(target, promptPackageId, {
            draftId: assignment.replaces?.draftId ?? null,
            workingVersion: assignment.replaces?.workingVersion ?? null,
          })
        );
      },
    },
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
        promptPackageId,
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
  } finally {
    // The answer is stored before anything else can fail, so later steps never need the AI again.
    try {
      await repeat(() => finishHomeworkRun(id, generated, receipt));
    } finally {
      clearInterval(heartbeat);
    }
  }
  if (!generated || !assignment) return generated;
  const delivery = await repeat(() => deliverGeneratedDraft(id)).catch((error: unknown) => {
    logDeliveryFailure(id, error);
    return null;
  });
  return { ...generated, delivery: delivery ?? { state: 'pending' as const, draftId: null } };
}

/** Repeats a database or storage step that is safe to repeat, never the AI request. */
async function repeat<T>(step: () => Promise<T>): Promise<T> {
  for (const pause of [500, 2000]) {
    try {
      return await step();
    } catch {
      await delay(pause);
    }
  }
  return step();
}

async function deliverOrLog(runId: string): Promise<void> {
  await deliverGeneratedDraft(runId).catch((error: unknown) => logDeliveryFailure(runId, error));
}

function logDeliveryFailure(runId: string, error: unknown): void {
  // The message can quote lesson content.
  logger.error('Generated draft is stored but not attached yet', {
    event: 'generated_draft_delivery_failed',
    runId,
    error: error instanceof Error ? error.name : 'unknown',
  });
}
