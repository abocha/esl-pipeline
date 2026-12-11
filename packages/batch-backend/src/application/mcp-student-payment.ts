import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import { type McpPaymentPreviewInput, parseStudentPaymentAmount } from '@esl-pipeline/contracts';

import {
  type BoundOAuthGrant,
  hasPaymentWriteScope,
  type McpGrantPolicy,
  readEligibleOAuthGrant,
} from '../domain/mcp-oauth-grants.js';
import { setStudentActivityActor } from '../domain/student-activity-recording.js';
import { readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import {
  getRemainingStudentCredits,
  insertReceivedStudentPayment,
  withPgTransaction,
} from './student-schedule-billing.js';

export interface PaymentPreview {
  id: string;
  grant_id: string;
  student_id: string;
  learner_name: string;
  workspace_name: string;
  amount_minor: number;
  currency: string;
  receipt_reference: string;
  received_date: string;
  timezone: string;
  credits: number | null;
  expires_at: Date;
  expired: boolean;
  payment_id: string | null;
  credit_event_id: string | null;
  remaining_credits: string | null;
}

type PaymentAccess = Pick<BoundOAuthGrant, 'userId' | 'workspaceId' | 'clientId'>;
const previewColumns =
  "*, to_char(received_on, 'YYYY-MM-DD') AS received_date, expires_at <= clock_timestamp() AS expired";

export class PaymentPreviewError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 410,
    message: string,
  ) {
    super(message);
  }
}

async function requirePaymentContext(
  client: PoolClient,
  access: PaymentAccess,
  grantId: string,
  studentId: string,
  policy: McpGrantPolicy,
  lock: boolean,
) {
  const grant = await readEligibleOAuthGrant(client, grantId, policy, true);
  if (
    !grant ||
    !hasPaymentWriteScope(grant.scope) ||
    grant.userId !== access.userId ||
    grant.workspaceId !== access.workspaceId ||
    grant.clientId !== access.clientId
  )
    throw new PaymentPreviewError(404, 'Payment preview unavailable.');
  const {
    rows: [target],
  } = await client.query<{ student: string }>(
    `SELECT student FROM students WHERE id = $1 AND workspace_id = $2 AND archived_at IS NULL
     ${lock ? 'FOR NO KEY UPDATE' : ''}`,
    [studentId, grant.workspaceId],
  );
  if (!target) throw new PaymentPreviewError(404, 'Payment preview unavailable.');
  return {
    id: studentId,
    name: target.student,
    workspaceId: access.workspaceId,
    workspaceName: grant.workspaceName,
    timezone: await readWorkspaceTimezone(client, access.workspaceId),
  };
}

function checkPreview(
  preview: PaymentPreview,
  target: Awaited<ReturnType<typeof requirePaymentContext>>,
) {
  if (preview.payment_id) return;
  if (preview.expired) {
    throw new PaymentPreviewError(410, 'This preview has expired. Ask Tutor for a new preview.');
  }
  if (
    preview.learner_name !== target.name ||
    preview.workspace_name !== target.workspaceName ||
    preview.timezone !== target.timezone
  ) {
    throw new PaymentPreviewError(
      409,
      'The learner or workspace details changed. Ask Tutor for a new preview.',
    );
  }
}

export async function createPaymentPreview(
  grant: BoundOAuthGrant,
  input: McpPaymentPreviewInput,
  policy: McpGrantPolicy,
): Promise<PaymentPreview> {
  return withPgTransaction(async (client) => {
    const studentId = input.studentId.toLowerCase();
    const target = await requirePaymentContext(client, grant, grant.id, studentId, policy, false);
    const amountMinor = parseStudentPaymentAmount(input.amount)!; // Validated by the MCP input schema.
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: target.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    if (input.receivedOn > today) {
      throw new PaymentPreviewError(
        400,
        'The receipt date is in the future in the workspace timezone.',
      );
    }
    await client.query(
      `INSERT INTO mcp_payment_previews (
        id, grant_id, request_id, actor_id, workspace_id, student_id,
        workspace_name, learner_name, amount_minor, currency, receipt_reference, received_on, timezone, credits, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp() + interval '10 minutes')
       ON CONFLICT (grant_id, request_id) DO NOTHING`,
      [
        randomUUID(),
        grant.id,
        input.requestId,
        grant.userId,
        grant.workspaceId,
        studentId,
        target.workspaceName,
        target.name,
        amountMinor,
        input.currency,
        input.receiptReference,
        input.receivedOn,
        target.timezone,
        input.credits,
      ],
    );
    const {
      rows: [preview],
    } = await client.query<PaymentPreview>(
      `SELECT ${previewColumns} FROM mcp_payment_previews WHERE grant_id = $1 AND request_id = $2`,
      [grant.id, input.requestId],
    );
    if (!preview) throw new PaymentPreviewError(404, 'Payment preview unavailable.');
    if (
      preview.student_id !== studentId ||
      preview.amount_minor !== amountMinor ||
      preview.currency !== input.currency ||
      preview.receipt_reference !== input.receiptReference ||
      preview.received_date !== input.receivedOn ||
      preview.credits !== input.credits
    ) {
      throw new PaymentPreviewError(
        409,
        'This request ID already identifies a different payment preview.',
      );
    }
    checkPreview(preview, target);
    return preview;
  });
}

export async function reviewPaymentPreview(
  access: PaymentAccess,
  previewId: string,
  confirm: boolean,
  policy: McpGrantPolicy,
): Promise<PaymentPreview> {
  return withPgTransaction(async (client) => {
    const {
      rows: [preview],
    } = await client.query<PaymentPreview>(
      `SELECT ${previewColumns}
       FROM mcp_payment_previews WHERE id = $1 AND actor_id = $2 AND workspace_id = $3
       ${confirm ? 'FOR UPDATE' : ''}`,
      [previewId, access.userId, access.workspaceId],
    );
    if (!preview) throw new PaymentPreviewError(404, 'Payment preview unavailable.');
    const target = await requirePaymentContext(
      client,
      access,
      preview.grant_id,
      preview.student_id,
      policy,
      confirm,
    );
    checkPreview(preview, target);
    if (!confirm || preview.payment_id) return preview;

    const payment = {
      amountMinor: preview.amount_minor,
      currency: preview.currency,
      receivedAt: preview.received_date,
      receiptReference: preview.receipt_reference,
    };
    await setStudentActivityActor(client, access.userId);
    const { paymentId, creditEventId } = await insertReceivedStudentPayment(
      client,
      target,
      payment,
      access.userId,
      preview.credits === null ? null : { lessons: preview.credits, note: null },
      true,
    );
    const balance = await getRemainingStudentCredits(client, target);
    const {
      rows: [recorded],
    } = await client.query<PaymentPreview>(
      `UPDATE mcp_payment_previews p
       SET payment_id = $2, credit_event_id = $3, remaining_credits = $4, confirmed_at = clock_timestamp()
       FROM mcp_oauth_grants g
       WHERE p.id = $1 AND g.id = p.grant_id
         AND g.expires_at > clock_timestamp() AND p.expires_at > clock_timestamp()
       RETURNING p.*, to_char(p.received_on, 'YYYY-MM-DD') AS received_date, false AS expired`,
      [preview.id, paymentId, creditEventId, balance],
    );
    if (!recorded) {
      throw new PaymentPreviewError(
        410,
        'This payment confirmation expired before it could finish.',
      );
    }
    return recorded;
  });
}
