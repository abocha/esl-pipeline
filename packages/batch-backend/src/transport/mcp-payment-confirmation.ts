import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { formatStudentPaymentAmount } from '@esl-pipeline/contracts';

import {
  type PaymentPreview,
  PaymentPreviewError,
  reviewPaymentPreview,
} from '../application/mcp-student-payment.js';
import { StudentScheduleBillingError } from '../application/student-schedule-billing.js';
import type { McpGrantPolicy } from '../domain/mcp-oauth-grants.js';
import { withSanitizedPgLogging } from '../infrastructure/db.js';

const route = '/mcp/payment-confirmation/:id';
const requestSchema = z.object({ csrf: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const idSchema = z.uuid();
type BrowserUser = { id: string; refreshToken: string };

export function paymentConfirmationPath(id: string): string {
  return `/api/mcp/payment-confirmation/${id}`;
}

export function registerMcpPaymentConfirmation(
  app: FastifyInstance,
  options: {
    grantPolicy: McpGrantPolicy;
    origin: string;
    workspaceId: string;
    clientId: string;
    requirePipelineUser: (request: FastifyRequest) => Promise<BrowserUser | null>;
    escapeHtml: (text: string) => string;
    csrf: (id: string, user: BrowserUser) => string;
    csrfMatches: (actual: string, expected: string) => boolean;
  },
): void {
  const { escapeHtml } = options;

  function sendPage(reply: FastifyReply, title: string, body: string) {
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header('referrer-policy', 'same-origin')
      .header('x-frame-options', 'DENY')
      .header(
        'content-security-policy',
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      )
      .send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
        <style>body{font:17px system-ui;max-width:34rem;margin:8vh auto;padding:1rem;line-height:1.5}dd{margin:0 0 .8rem;font-weight:600;overflow-wrap:anywhere}button{font:inherit;padding:.6rem 1rem;cursor:pointer}</style>
        <h1>${title}</h1>${body}</html>`);
  }

  function previewPage(reply: FastifyReply, preview: PaymentPreview, user: BrowserUser) {
    const amount = formatStudentPaymentAmount(preview.amount_minor, preview.currency);
    const details = `<dl>
      <dt>Workspace</dt><dd>${escapeHtml(preview.workspace_name)}</dd>
      <dt>Learner</dt><dd><a href="/students/${preview.student_id}/overview" target="_blank" rel="noopener noreferrer">${escapeHtml(preview.learner_name)}</a></dd>
      <dt>Amount received</dt><dd>${escapeHtml(amount)}</dd>
      <dt>Receipt reference</dt><dd>${escapeHtml(preview.receipt_reference)}</dd>
      <dt>Date received</dt><dd>${preview.received_date} (${escapeHtml(preview.timezone)})</dd>
      <dt>Lesson credits to add</dt><dd>${preview.credits ?? 'None'}</dd></dl>`;
    if (preview.payment_id) {
      return sendPage(
        reply,
        'Payment recorded',
        `${details}<dl>
        <dt>Payment ID</dt><dd>${preview.payment_id}</dd>
        ${preview.credit_event_id ? `<dt>Credit event ID</dt><dd>${preview.credit_event_id}</dd>` : ''}
        <dt>Credit balance when recorded</dt><dd>${preview.remaining_credits}</dd></dl>`,
      );
    }
    return sendPage(
      reply,
      'Confirm received payment',
      `${details}
      <p>Confirm only if you already received this payment.</p>
      <form action="${paymentConfirmationPath(preview.id)}" method="post">
        <input type="hidden" name="csrf" value="${options.csrf(preview.id, user)}">
        <button type="submit">Record received payment</button></form>`,
    );
  }

  async function handle(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    return withSanitizedPgLogging(async () => {
      const id = idSchema.safeParse(request.params.id);
      if (!id.success) return sendPage(reply.code(404), 'Payment preview unavailable', '');
      const user = await options.requirePipelineUser(request);
      if (!user || request.headers.authorization !== undefined) {
        return sendPage(
          reply.code(401),
          'Sign in to ESL Pipeline',
          '<p><a href="/">Sign in</a>, then reopen the payment link.</p>',
        );
      }
      const confirm = request.method === 'POST';
      if (confirm) {
        const body = requestSchema.safeParse(request.body);
        if (
          request.headers.origin !== options.origin ||
          request.headers['content-type']?.split(';', 1)[0] !==
            'application/x-www-form-urlencoded' ||
          !body.success ||
          !options.csrfMatches(body.data.csrf, options.csrf(id.data, user))
        ) {
          return sendPage(
            reply.code(403),
            'Confirmation rejected',
            '<p>Reopen the ESL Pipeline preview to confirm.</p>',
          );
        }
      }
      try {
        const preview = await reviewPaymentPreview(
          { ...options, userId: user.id },
          id.data,
          confirm,
          options.grantPolicy,
        );
        return previewPage(reply, preview, user);
      } catch (error) {
        if (error instanceof PaymentPreviewError || error instanceof StudentScheduleBillingError) {
          return sendPage(
            reply.code(error.status),
            'Payment preview unavailable',
            `<p>${escapeHtml(error.message)}</p>`,
          );
        }
        return sendPage(
          reply.code(503),
          'Payment status unavailable',
          '<p>Reopen this preview to check whether it was recorded before retrying.</p>',
        );
      }
    });
  }

  app.get(route, handle);
  app.post(route, { bodyLimit: 2048 }, handle);
}
