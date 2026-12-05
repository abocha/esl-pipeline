import { z } from 'zod';

import {
  type BoundOAuthGrant,
  MCP_TEACHING_AND_BILLING_SCOPE,
} from '../domain/mcp-oauth-grants.js';
import { withPgClient } from '../infrastructure/db.js';

const paymentLimit = 20;
const defaultWorkspaceId = '00000000-0000-4000-8000-000000000001';

export const mcpBillingInputSchema = z
  .object({ studentId: z.string().uuid(), receivedFrom: z.iso.date() })
  .strict();

export const mcpBillingResultSchema = z
  .object({
    remainingCredits: z.number().int(),
    payments: z
      .array(
        z
          .object({
            paymentId: z.string().uuid(),
            amountMinor: z.number().int().positive(),
            currency: z.string().regex(/^[A-Z]{3}$/),
            occurredOn: z.iso.date(),
          })
          .strict(),
      )
      .max(paymentLimit),
    hasMore: z.boolean(),
  })
  .strict();

export async function readMcpStudentBilling(
  grant: BoundOAuthGrant,
  input: z.infer<typeof mcpBillingInputSchema>,
): Promise<z.infer<typeof mcpBillingResultSchema> | null> {
  if (grant.scope !== MCP_TEACHING_AND_BILLING_SCOPE) return null;
  return withPgClient(async (client) => {
    const result = await client.query<{ remaining_credits: number; payments: unknown[] }>(
      `SELECT
        (SELECT COALESCE(SUM(c.quantity_delta), 0)::int FROM student_credit_events c
         WHERE c.student_id = s.id AND c.voided_at IS NULL
           AND COALESCE(c.workspace_id, $8::uuid) = g.workspace_id) AS remaining_credits,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'paymentId', p.id, 'amountMinor', p.amount_minor,
           'currency', p.currency, 'occurredOn', to_char(p.received_at, 'YYYY-MM-DD')
         ) ORDER BY p.received_at DESC, p.id DESC), '[]'::jsonb)
         FROM (SELECT id, amount_minor, currency, received_at FROM student_payment_records
               WHERE student_id = s.id AND voided_at IS NULL AND received_at >= $7::date
                 AND COALESCE(workspace_id, $8::uuid) = g.workspace_id
               ORDER BY received_at DESC, id DESC LIMIT $9) p) AS payments
       FROM mcp_oauth_grants g
       JOIN users u ON u.id = g.user_id AND u.is_active = TRUE
       JOIN workspace_memberships m ON m.user_id = g.user_id AND m.workspace_id = g.workspace_id
          AND m.role IN ('owner', 'admin')
       JOIN students s ON s.id = $6 AND COALESCE(s.workspace_id, $8::uuid) = g.workspace_id
       WHERE g.id = $1 AND g.user_id = $2 AND g.workspace_id = $3 AND g.client_id = $4
         AND g.resource = $5 AND g.scope = $10 AND g.revoked_at IS NULL AND g.expires_at > NOW()
         AND s.archived_at IS NULL`,
      [
        grant.id,
        grant.userId,
        grant.workspaceId,
        grant.clientId,
        grant.resource,
        input.studentId,
        input.receivedFrom,
        defaultWorkspaceId,
        paymentLimit + 1,
        MCP_TEACHING_AND_BILLING_SCOPE,
      ],
    );
    const row = result.rows[0];
    return row
      ? mcpBillingResultSchema.parse({
          remainingCredits: row.remaining_credits,
          payments: row.payments.slice(0, paymentLimit),
          hasMore: row.payments.length > paymentLimit,
        })
      : null;
  });
}
