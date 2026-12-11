import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import type { McpPaymentPreviewInput } from '@esl-pipeline/contracts';

import { type BoundOAuthGrant, MCP_PAYMENT_WRITE_SCOPE } from '../domain/mcp-oauth-grants.js';
import { setStudentActivityActor } from '../domain/student-activity-recording.js';
import { readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import {
  getRemainingStudentCredits,
  hasMatchingStudentReceipt,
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
  received_date: string;
  timezone: string;
  credits: number | null;
  expires_at: Date;
  expired: boolean;
  payment_id: string | null;
  credit_event_id: string | null;
  remaining_credits: string | null;
}

type PaymentAccess = Pick<BoundOAuthGrant, 'userId' | 'workspaceId' | 'clientId' | 'resource'>;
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
  lock: boolean,
) {
  const {
    rows: [target],
  } = await client.query<{ student: string; workspace: string }>(
    `SELECT s.student, w.name AS workspace
     FROM mcp_oauth_grants g
     JOIN users u ON u.id = g.user_id AND u.is_active
     JOIN workspaces w ON w.id = g.workspace_id
     JOIN workspace_memberships m ON m.user_id = u.id AND m.workspace_id = w.id
     JOIN students s ON s.id = $7 AND s.workspace_id = w.id AND s.archived_at IS NULL
     WHERE g.id = $1 AND g.user_id = $2 AND g.workspace_id = $3
       AND g.client_id = $4 AND g.resource = $5
       AND $6 = ANY(string_to_array(g.scope, ' '))
       AND m.role IN ('owner', 'admin')
       AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
     ${lock ? 'FOR SHARE OF g, u, w, m FOR NO KEY UPDATE OF s' : ''}`,
    [
      grantId,
      access.userId,
      access.workspaceId,
      access.clientId,
      access.resource,
      MCP_PAYMENT_WRITE_SCOPE,
      studentId,
    ],
  );
  if (!target) throw new PaymentPreviewError(404, 'Payment preview unavailable.');
  return {
    id: studentId,
    name: target.student,
    workspaceId: access.workspaceId,
    workspaceName: target.workspace,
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
): Promise<PaymentPreview> {
  return withPgTransaction(async (client) => {
    const studentId = input.studentId.toLowerCase();
    const target = await requirePaymentContext(client, grant, grant.id, studentId, false);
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
        workspace_name, learner_name, amount_minor, currency, received_on, timezone, credits, expires_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,clock_timestamp() + interval '10 minutes')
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
        input.amountMinor,
        input.currency,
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
      preview.amount_minor !== input.amountMinor ||
      preview.currency !== input.currency ||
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
      confirm,
    );
    checkPreview(preview, target);
    if (!confirm || preview.payment_id) return preview;

    // Tutor confirmations serialize on the learner row. The canonical ledger
    // also detects an existing matching receipt recorded directly in Business.
    const payment = {
      amountMinor: preview.amount_minor,
      currency: preview.currency,
      receivedAt: preview.received_date,
    };
    if (await hasMatchingStudentReceipt(client, target, payment)) {
      throw new PaymentPreviewError(
        409,
        'A matching receipt already exists. Review the payment in Business.',
      );
    }
    await setStudentActivityActor(client, access.userId);
    const { paymentId, creditEventId } = await insertReceivedStudentPayment(
      client,
      target,
      payment,
      access.userId,
      preview.credits === null ? null : { lessons: preview.credits, note: null },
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
