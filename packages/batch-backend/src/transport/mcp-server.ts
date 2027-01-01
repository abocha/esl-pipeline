import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, type Tool } from '@modelcontextprotocol/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type Provider from 'oidc-provider';
import { z } from 'zod';

import {
  type FindStudentResultDto,
  formatStudentPaymentAmount,
  type GetStudentTeachingContextResultDto,
  mcpLessonDetailInputSchema,
  mcpLessonDetailSchema,
  mcpLessonHistoryInputSchema,
  mcpLessonHistorySchema,
  mcpLessonSearchInputSchema,
  mcpLessonSearchSchema,
  mcpLessonTranscriptInputSchema,
  mcpLessonTranscriptSchema,
  mcpPaymentPreviewInputSchema,
  mcpPaymentPreviewSchema,
  mcpProfileSchema,
  mcpStudentInputSchema,
  mcpTeachingSnapshotSchema,
  studentMemoryAvailabilitySchema,
} from '@esl-pipeline/contracts';

import { findStudent } from '../application/find-student.js';
import {
  listMcpStudentLessons,
  McpLessonHistoryInputError,
  readMcpStudentLesson,
  readMcpTeachingSnapshot,
  searchMcpStudentLessons,
} from '../application/mcp-lesson-history.js';
import {
  McpLessonTranscriptInputError,
  readMcpLessonTranscript,
} from '../application/mcp-lesson-transcript.js';
import {
  mcpBillingInputSchema,
  mcpBillingResultSchema,
  readMcpStudentBilling,
} from '../application/mcp-student-billing.js';
import { createPaymentPreview, PaymentPreviewError } from '../application/mcp-student-payment.js';
import {
  mcpTeachingContextSchema,
  projectMcpTeachingContext,
} from '../application/mcp-teaching-context.js';
import { getStudentTeachingContext } from '../application/student-teaching-context.js';
import { readMcpIncomeReport } from '../application/teacher-business-dashboard.js';
import type { McpOAuthConfig } from '../config/mcp-oauth.js';
import {
  getMcpProfile,
  hasPaymentWriteScope,
  MCP_ALL_READ_SCOPES,
  MCP_BILLING_READ_SCOPE,
  MCP_INCOME_REPORT_READ_SCOPE,
  MCP_INCOME_REPORT_WORKSPACE_ID,
  MCP_PAYMENT_WRITE_SCOPE,
  MCP_READ_SCOPE,
  MCP_TEACHING_AND_BILLING_SCOPE,
  MCP_TEACHING_AND_INCOME_REPORT_SCOPE,
  MCP_TEACHING_AND_TRANSCRIPT_SCOPE,
  MCP_TRANSCRIPT_READ_SCOPE,
} from '../domain/mcp-oauth-grants.js';
import { withSanitizedPgLogging } from '../infrastructure/db.js';
import {
  getProtectedResourceMetadataUrl,
  type McpOAuthCredential,
  verifyMcpOAuthCredential,
} from './mcp-oauth.js';
import { paymentConfirmationPath } from './mcp-payment-confirmation.js';

const authSchemes = [{ type: 'oauth2', scopes: [MCP_READ_SCOPE] }] as const;
const billingSchemes = [
  { type: 'oauth2', scopes: [MCP_READ_SCOPE, MCP_BILLING_READ_SCOPE] },
] as const;
const paymentWriteSchemes = [
  { type: 'oauth2', scopes: [MCP_READ_SCOPE, MCP_PAYMENT_WRITE_SCOPE] },
] as const;
const incomeReportSchemes = [
  { type: 'oauth2', scopes: [MCP_READ_SCOPE, MCP_INCOME_REPORT_READ_SCOPE] },
] as const;
const incomeReportInput = z
  .object({
    month: z
      .string()
      .regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/)
      .optional(),
  })
  .strict();
const incomeReportOutput = z
  .object({
    scope: z.literal('active_assigned_learners'),
    month: z.string(),
    timezone: z.string(),
    infographicHtml: z.string(),
  })
  .strict();
const transcriptSchemes = [
  { type: 'oauth2', scopes: [MCP_READ_SCOPE, MCP_TRANSCRIPT_READ_SCOPE] },
] as const;
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const findDescription =
  'Find up to five matching learner names in your connected ESL Pipeline workspace. Search by name or teacher-set alias. If ambiguous, ask the tutor to clarify before using a student ID.';
const contextDescription =
  'Read the current teaching context for one learner in your connected ESL Pipeline workspace.';
const findInputSchema = z.object({ name: z.string().trim().min(1).max(100) }).strict();
const contextInputSchema = z.object({ studentId: z.string().uuid() }).strict();
const findResultSchema = z
  .object({
    status: z.enum(['none', 'single', 'ambiguous']),
    candidates: z.array(z.object({ studentId: z.string(), name: z.string() }).strict()).max(5),
    hasMore: z.boolean(),
  })
  .strict();
const contextResultSchema = z
  .object({ context: mcpTeachingContextSchema, availability: studentMemoryAvailabilitySchema })
  .strict();
const profileInputSchema = z.object({}).strict();
const profileDescription =
  "Return the profile represented by this request's authenticated credentials. The opaque id is unique within this app and remains unchanged across token refresh, reconnection, and display-metadata changes.";
const profileMeta = { securitySchemes: authSchemes, 'openai/profile': true } as const;
const profileTool = {
  title: 'Get profile',
  description: profileDescription,
  inputSchema: profileInputSchema,
  outputSchema: mcpProfileSchema,
  annotations,
  _meta: profileMeta,
};

function challenge(config: McpOAuthConfig) {
  const metadata = getProtectedResourceMetadataUrl(config.resource);
  return `Bearer resource_metadata="${metadata}", scope="${MCP_READ_SCOPE}", error="invalid_token", error_description="Connect an ESL Pipeline account with teaching context read access"`;
}

function authError(config: McpOAuthConfig) {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: 'Authentication required.' }],
    _meta: { 'mcp/www_authenticate': [challenge(config)] },
  };
}

function unavailable() {
  return {
    isError: true as const,
    content: [{ type: 'text' as const, text: 'Teaching context unavailable.' }],
  };
}

function createServer(config: McpOAuthConfig, grant: McpOAuthCredential | null): McpServer {
  const server = new McpServer({ name: 'esl-pipeline', version: '1.0.0' });
  server.registerTool(
    'find_student',
    {
      title: 'Find student',
      description: findDescription,
      inputSchema: findInputSchema,
      outputSchema: findResultSchema,
      annotations,
      _meta: { securitySchemes: authSchemes },
    },
    async ({ name }) => {
      if (!grant) return authError(config);
      try {
        const result: FindStudentResultDto = await findStudent({
          workspaceId: grant.workspaceId,
          name,
        });
        return {
          content: [
            {
              type: 'text',
              text:
                result.status === 'none'
                  ? 'No matching student found.'
                  : `${result.candidates.length} matching student${result.candidates.length === 1 ? '' : 's'} found${result.hasMore ? '; more matches exist' : ''}.`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return unavailable();
      }
    },
  );
  server.registerTool(
    'get_student_teaching_context',
    {
      title: 'Get student teaching context',
      description: contextDescription,
      inputSchema: contextInputSchema,
      outputSchema: contextResultSchema,
      annotations,
      _meta: { securitySchemes: authSchemes },
    },
    async ({ studentId }) => {
      if (!grant) return authError(config);
      try {
        const source = await getStudentTeachingContext({
          workspaceId: grant.workspaceId,
          studentId,
        });
        if (!source)
          return { isError: true, content: [{ type: 'text', text: 'Student not found.' }] };
        const result: GetStudentTeachingContextResultDto = {
          context: projectMcpTeachingContext(source),
          availability: source.availability,
        };
        return {
          content: [
            {
              type: 'text',
              text: `Current teaching context for ${result.context.student.name}: level ${result.context.profile?.level ?? 'not recorded'}, ${result.context.recentLessons.length} recent lessons and ${result.context.recentHomework.length} recent homework entries.`,
            },
          ],
          structuredContent: result,
        };
      } catch {
        return unavailable();
      }
    },
  );
  server.registerTool('get_profile', profileTool, async () => {
    if (!grant) return authError(config);
    try {
      const profile = await getMcpProfile(grant);
      if (profile) {
        return {
          isError: false,
          structuredContent: profile,
          content: [{ type: 'text', text: JSON.stringify(profile) }],
        };
      }
    } catch {
      // Never fabricate an identity or repair persistence from a read tool.
    }
    return { isError: true, content: [{ type: 'text', text: 'Profile identity unavailable.' }] };
  });
  // SDK 2.1 exposes extension metadata but does not yet accept OpenAI's
  // top-level securitySchemes field. Publish both forms for ChatGPT clients.
  const tools = [
    {
      name: 'find_student',
      title: 'Find student',
      description: findDescription,
      inputSchema: z.toJSONSchema(findInputSchema),
      outputSchema: z.toJSONSchema(findResultSchema),
      annotations,
      securitySchemes: authSchemes,
      _meta: { securitySchemes: authSchemes },
    },
    {
      name: 'get_student_teaching_context',
      title: 'Get student teaching context',
      description: contextDescription,
      inputSchema: z.toJSONSchema(contextInputSchema),
      outputSchema: z.toJSONSchema(contextResultSchema),
      annotations,
      securitySchemes: authSchemes,
      _meta: { securitySchemes: authSchemes },
    },
    {
      ...profileTool,
      name: 'get_profile',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      outputSchema: z.toJSONSchema(mcpProfileSchema),
      securitySchemes: authSchemes,
    },
  ] as unknown as Tool[];
  function registerTeachingRead<Schema extends z.ZodObject>(
    name: string,
    title: string,
    description: string,
    inputSchema: Schema,
    outputSchema: z.ZodObject,
    read: (
      workspaceId: string,
      input: z.output<Schema>,
      userId: string,
    ) => Promise<Record<string, unknown> | null>,
  ) {
    const descriptor = {
      title,
      description,
      inputSchema,
      outputSchema,
      annotations,
      _meta: { securitySchemes: authSchemes },
    };
    server.registerTool<z.ZodObject, z.ZodObject>(name, descriptor, async (input) => {
      if (!grant) return authError(config);
      try {
        const result = await read(grant.workspaceId, input as z.output<Schema>, grant.userId);
        if (result) {
          return {
            structuredContent: result,
            content: [{ type: 'text', text: JSON.stringify(result) }],
          };
        }
        return { isError: true, content: [{ type: 'text', text: 'Student or lesson not found.' }] };
      } catch (error) {
        if (error instanceof McpLessonHistoryInputError) {
          return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
        return unavailable();
      }
    });
    tools.push({
      ...descriptor,
      name,
      inputSchema: z.toJSONSchema(inputSchema),
      outputSchema: z.toJSONSchema(outputSchema),
      securitySchemes: authSchemes,
    } as unknown as Tool);
  }

  registerTeachingRead(
    'get_student_teaching_snapshot',
    'Get teaching snapshot',
    'Read the stored teaching snapshot for a selected learner, including progress, confidence, review priorities, and freshness. Use when asked for deeper long-term teaching context.',
    mcpStudentInputSchema,
    mcpTeachingSnapshotSchema,
    (workspaceId, { studentId }) => readMcpTeachingSnapshot(workspaceId, studentId),
  );
  registerTeachingRead(
    'list_student_lessons',
    'List dated student lessons',
    'Find a selected learner’s past lesson occurrences. Dates are inclusive in the workspace timezone. Set from and to to the same date for an exact day. Keep same-day occurrences distinct and use nextCursor with the same filters and archive opt-in. Set includeArchivedAnalysis only for explicit historical review.',
    mcpLessonHistoryInputSchema,
    mcpLessonHistorySchema,
    listMcpStudentLessons,
  );
  registerTeachingRead(
    'search_student_lessons',
    'Search one learner’s lesson and homework history',
    'Search a selected learner’s available past lesson titles, saved teaching analyses and published homework metadata for a literal topic or phrase. Return dated matches, saved links and coverage. Keep the same query, dates and archive option when paging. Opt in to separately labeled archived evidence only for explicit historical review.',
    mcpLessonSearchInputSchema,
    mcpLessonSearchSchema,
    searchMcpStudentLessons,
  );
  registerTeachingRead(
    'get_student_lesson',
    'Get saved student lesson',
    'Open one past occurrence using its studentId and lessonId from a dated lesson lookup or search. Read saved analysis, the published homework link and Teacher notes when available. Keep Teacher notes and raw assignments private to teachers. Never substitute Lesson guidance or learner rationale for missing notes. Report missing or unavailable notes. Only for explicit full homework requests, repeat with fullHomeworkPublicationId from homework.publicationId. For explicit historical review only, includeArchivedAnalysis returns separately labeled archive evidence, never a confirmed analysis.',
    mcpLessonDetailInputSchema,
    mcpLessonDetailSchema,
    readMcpStudentLesson,
  );

  if (config.billingClient && (!grant || grant.clientId === config.billingClient.id)) {
    const name = 'get_student_billing';
    const descriptor = {
      title: 'Get student billing',
      description:
        'Read the current lesson credit balance and up to 20 recorded, non-voided payments from an inclusive payment date. This does not record income or change balances.',
      inputSchema: mcpBillingInputSchema,
      outputSchema: mcpBillingResultSchema,
      annotations,
      _meta: { securitySchemes: billingSchemes },
    };
    server.registerTool(name, descriptor, async (input) => {
      if (!grant?.canReadBilling) {
        const metadata = new URL(getProtectedResourceMetadataUrl(config.resource));
        const scope = grant?.canReadTranscript
          ? MCP_ALL_READ_SCOPES
          : MCP_TEACHING_AND_BILLING_SCOPE;
        metadata.searchParams.set(
          'scope',
          grant?.canReadTranscript ? scope : MCP_BILLING_READ_SCOPE,
        );
        const error = grant ? 'insufficient_scope' : 'invalid_token';
        return {
          isError: true,
          content: [{ type: 'text', text: 'Separate billing authorization is required.' }],
          _meta: {
            'mcp/www_authenticate': [
              `Bearer resource_metadata="${metadata.href}", scope="${scope}", error="${error}", error_description="Connect with student billing read access"`,
            ],
          },
        };
      }
      try {
        const billing = await readMcpStudentBilling(grant, input);
        if (billing) {
          return {
            structuredContent: billing,
            content: [{ type: 'text', text: 'Student billing records retrieved.' }],
          };
        }
      } catch {
        // Do not expose internal billing data when a request fails.
      }
      return { isError: true, content: [{ type: 'text', text: 'Student billing unavailable.' }] };
    });
    tools.push({
      ...descriptor,
      name,
      inputSchema: z.toJSONSchema(mcpBillingInputSchema),
      outputSchema: z.toJSONSchema(mcpBillingResultSchema),
      securitySchemes: billingSchemes,
    } as unknown as Tool);
  }
  if (
    config.incomeReportEnabled &&
    config.billingClient &&
    grant?.clientId === config.billingClient.id &&
    grant.workspaceId === MCP_INCOME_REPORT_WORKSPACE_ID
  ) {
    const name = 'get_workspace_income_report';
    const descriptor = {
      title: 'Get workspace income report',
      description:
        'Use for an explicit ESL income infographic request. Read one workspace-local month of cash receipts by currency and a separate credit-coverage projection, limited to active assigned learners. Excludes archived and unassigned records. Use the returned standalone HTML and preserve its scope and forecast notes.',
      inputSchema: incomeReportInput,
      outputSchema: incomeReportOutput,
      annotations,
      _meta: { securitySchemes: incomeReportSchemes },
    };
    server.registerTool(name, descriptor, async (input) => {
      if (!grant?.canReadIncomeReport) {
        const metadata = new URL(getProtectedResourceMetadataUrl(config.resource));
        metadata.searchParams.set('scope', MCP_INCOME_REPORT_READ_SCOPE);
        return {
          isError: true,
          content: [
            { type: 'text', text: 'Separate workspace income report authorization is required.' },
          ],
          _meta: {
            'mcp/www_authenticate': [
              `Bearer resource_metadata="${metadata.href}", scope="${MCP_TEACHING_AND_INCOME_REPORT_SCOPE}", error="${grant ? 'insufficient_scope' : 'invalid_token'}"`,
            ],
          },
        };
      }
      try {
        const report = await readMcpIncomeReport(grant, input);
        if (report) {
          return {
            structuredContent: report,
            content: [
              { type: 'text', text: 'Income report for active assigned learners retrieved.' },
            ],
          };
        }
      } catch {
        // Keep report data and internal errors out of denied responses.
      }
      return {
        isError: true,
        content: [{ type: 'text', text: 'Workspace income report unavailable.' }],
      };
    });
    tools.push({
      ...descriptor,
      name,
      inputSchema: z.toJSONSchema(incomeReportInput),
      outputSchema: z.toJSONSchema(incomeReportOutput),
      securitySchemes: incomeReportSchemes,
    } as unknown as Tool);
  }
  if (config.billingClient && (!grant || grant.clientId === config.billingClient.id)) {
    const name = 'get_lesson_transcript';
    const descriptor = {
      title: 'Read selected lesson transcript',
      description:
        'Read confirmed transcript evidence for one exact studentId and lessonId from list_student_lessons. Use only on request. Provide a query for excerpts. Set fullText only on explicit request, and repeat both IDs and fullText with the returned cursor.',
      inputSchema: mcpLessonTranscriptInputSchema,
      outputSchema: mcpLessonTranscriptSchema,
      annotations,
      _meta: { securitySchemes: transcriptSchemes },
    };
    server.registerTool(name, descriptor, async (input) => {
      if (!grant?.canReadTranscript) {
        const metadata = new URL(getProtectedResourceMetadataUrl(config.resource));
        const scope = grant?.canReadBilling
          ? MCP_ALL_READ_SCOPES
          : MCP_TEACHING_AND_TRANSCRIPT_SCOPE;
        metadata.searchParams.set(
          'scope',
          grant?.canReadBilling ? scope : MCP_TRANSCRIPT_READ_SCOPE,
        );
        const error = grant ? 'insufficient_scope' : 'invalid_token';
        return {
          isError: true,
          content: [
            { type: 'text', text: 'Separate lesson transcript authorization is required.' },
          ],
          _meta: {
            'mcp/www_authenticate': [
              `Bearer resource_metadata="${metadata.href}", scope="${scope}", error="${error}", error_description="Connect with lesson transcript read access"`,
            ],
          },
        };
      }
      try {
        const result = await readMcpLessonTranscript(grant, input, config.cookieKeys[0]!);
        if (result) {
          return {
            structuredContent: result,
            content: [{ type: 'text', text: `Lesson transcript result: ${result.status}` }],
          };
        }
      } catch (error) {
        if (error instanceof McpLessonTranscriptInputError) {
          return { isError: true, content: [{ type: 'text', text: error.message }] };
        }
      }
      return { isError: true, content: [{ type: 'text', text: 'Lesson transcript unavailable.' }] };
    });
    tools.push({
      ...descriptor,
      name,
      inputSchema: z.toJSONSchema(mcpLessonTranscriptInputSchema),
      outputSchema: z.toJSONSchema(mcpLessonTranscriptSchema),
      securitySchemes: transcriptSchemes,
    } as unknown as Tool);
  }
  if (
    config.paymentWriteWorkspaceId &&
    grant?.workspaceId === config.paymentWriteWorkspaceId &&
    grant.clientId === config.billingClient?.id
  ) {
    const name = 'prepare_student_payment';
    const descriptor = {
      title: 'Prepare a received payment',
      description:
        'Prepare a record for money already received. Resolve the learner with find_student and ask the tutor to identify the exact ESL learner if several match. Get the exact amount, currency, workspace-local receipt date, credit count, and original receipt reference from the tutor. Reuse that reference across Tutor and Business. Use null credits only for a cash-only receipt. Show amountDisplay in the preview and use the ESL Pipeline link for confirmation and the recorded IDs and balance.',
      inputSchema: mcpPaymentPreviewInputSchema,
      outputSchema: mcpPaymentPreviewSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { securitySchemes: paymentWriteSchemes },
    };
    server.registerTool(name, descriptor, async (input) => {
      if (!grant.canPreparePayment) {
        const scope = hasPaymentWriteScope(grant.scope)
          ? grant.scope
          : `${grant.scope} ${MCP_PAYMENT_WRITE_SCOPE}`;
        const metadata = new URL(getProtectedResourceMetadataUrl(config.resource));
        metadata.searchParams.set('scope', scope);
        return {
          isError: true,
          content: [{ type: 'text', text: 'Separate payment authorization is required.' }],
          _meta: {
            'mcp/www_authenticate': [
              `Bearer resource_metadata="${metadata.href}", scope="${scope}", error="insufficient_scope"`,
            ],
          },
        };
      }
      try {
        const preview = await createPaymentPreview(grant, input, config);
        return {
          structuredContent: {
            workspace: preview.workspace_name,
            studentId: preview.student_id,
            learner: preview.learner_name,
            amountMinor: preview.amount_minor,
            amountDisplay: formatStudentPaymentAmount(preview.amount_minor, preview.currency),
            currency: preview.currency,
            receiptReference: preview.receipt_reference,
            receivedOn: preview.received_date,
            timezone: preview.timezone,
            credits: preview.credits,
            expiresAt: preview.expires_at.toISOString(),
            confirmationUrl: new URL(paymentConfirmationPath(preview.id), config.resource).href,
          },
          content: [
            {
              type: 'text',
              text: 'Open the ESL Pipeline link to review the payment and its status.',
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                error instanceof PaymentPreviewError
                  ? error.message
                  : 'Payment preview unavailable.',
            },
          ],
        };
      }
    });
    tools.push({
      ...descriptor,
      name,
      inputSchema: z.toJSONSchema(mcpPaymentPreviewInputSchema),
      outputSchema: z.toJSONSchema(mcpPaymentPreviewSchema),
      securitySchemes: paymentWriteSchemes,
    } as unknown as Tool);
  }
  server.server.setRequestHandler('tools/list', () => ({ tools }));
  return server;
}

export function registerMcpServer(
  app: FastifyInstance,
  provider: Provider,
  config: McpOAuthConfig,
): void {
  // The OAuth resource URL is canonical and configured at startup; request host and
  // forwarded headers are not authority for browser-origin validation.
  const trustedOrigin = new URL(config.resource).origin;
  const validateOrigin = async (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== trustedOrigin) {
      return reply.code(403).send({ error: 'forbidden' });
    }
  };
  const handler = createMcpHandler(async ({ requestInfo }) => {
    const bearer = requestInfo?.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
    const grant = bearer ? await verifyMcpOAuthCredential(provider, bearer, config) : null;
    return createServer(config, grant);
  });
  const nodeHandler = toNodeHandler(handler);
  app.get('/mcp', { onRequest: validateOrigin }, (request, reply) =>
    withSanitizedPgLogging(async () => {
      reply.header('cache-control', 'no-store');
      const bearer = request.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
      if (!bearer || !(await verifyMcpOAuthCredential(provider, bearer, config))) {
        return reply
          .code(401)
          .header('www-authenticate', challenge(config))
          .send({ error: 'unauthorized' });
      }
      return reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' });
    }),
  );
  app.post('/mcp', { onRequest: validateOrigin }, (request, reply) =>
    withSanitizedPgLogging(async () => {
      reply.header('cache-control', 'no-store');
      const authorization = request.headers.authorization;
      if (
        (authorization && !/^Bearer ([^\s]+)$/i.test(authorization)) ||
        (authorization &&
          !(await verifyMcpOAuthCredential(provider, authorization.slice(7), config)))
      ) {
        return reply
          .code(401)
          .header('www-authenticate', challenge(config))
          .send({ error: 'unauthorized' });
      }
      reply.hijack();
      reply.raw.setHeader('cache-control', 'no-store');
      await nodeHandler(request.raw, reply.raw, request.body);
    }),
  );
}
