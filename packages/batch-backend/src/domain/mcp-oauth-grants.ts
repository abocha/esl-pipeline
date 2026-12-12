import type { PoolClient } from 'pg';

import type { McpProfileDto } from '@esl-pipeline/contracts';

import { withPgClient } from '../infrastructure/db.js';

export const MCP_READ_SCOPE = 'teaching_context.read';
export const MCP_INCOME_REPORT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
export const MCP_INCOME_REPORT_READ_SCOPE = 'income_report.read';
export const MCP_TEACHING_AND_INCOME_REPORT_SCOPE = `${MCP_READ_SCOPE} ${MCP_INCOME_REPORT_READ_SCOPE}`;

export const MCP_BILLING_READ_SCOPE = 'billing.read';
export const MCP_PAYMENT_WRITE_SCOPE = 'payment.write';
export const MCP_TEACHING_AND_BILLING_SCOPE = `${MCP_READ_SCOPE} ${MCP_BILLING_READ_SCOPE}`;

export const MCP_TRANSCRIPT_READ_SCOPE = 'lesson_transcript.read';
export const MCP_TEACHING_AND_TRANSCRIPT_SCOPE = `${MCP_READ_SCOPE} ${MCP_TRANSCRIPT_READ_SCOPE}`;
export const MCP_ALL_READ_SCOPES = `${MCP_TEACHING_AND_BILLING_SCOPE} ${MCP_TRANSCRIPT_READ_SCOPE}`;

export const hasBillingScope = (scope: string): boolean =>
  scope.split(' ').includes(MCP_BILLING_READ_SCOPE);
export const hasTranscriptScope = (scope: string): boolean =>
  scope.split(' ').includes(MCP_TRANSCRIPT_READ_SCOPE);
export const hasIncomeReportScope = (scope: string): boolean =>
  scope.split(' ').includes(MCP_INCOME_REPORT_READ_SCOPE);
export const hasPaymentWriteScope = (scope: string): boolean =>
  scope.split(' ').includes(MCP_PAYMENT_WRITE_SCOPE);

export interface OAuthWorkspace {
  id: string;
  name: string;
}

export interface BoundOAuthGrant {
  id: string;
  userId: string;
  workspaceId: string;
  clientId: string;
  resource: string;
  scope: string;
}

export interface McpGrantPolicy {
  resource: string;
  billingClient?: { id: string };
  incomeReportEnabled?: boolean;
  paymentWriteWorkspaceId?: string;
}

export function advertisedPrivateScopes(policy: McpGrantPolicy): string {
  return [
    MCP_ALL_READ_SCOPES,
    ...(policy.incomeReportEnabled ? [MCP_INCOME_REPORT_READ_SCOPE] : []),
    ...(policy.paymentWriteWorkspaceId ? [MCP_PAYMENT_WRITE_SCOPE] : []),
  ].join(' ');
}

export function requestedScope(
  policy: McpGrantPolicy,
  scope: unknown,
  clientId: unknown,
): string | null {
  if (scope === MCP_READ_SCOPE) return MCP_READ_SCOPE;
  if (typeof scope !== 'string' || !policy.billingClient || clientId !== policy.billingClient.id)
    return null;
  const requested = scope.split(' ');
  const scopes = new Set(requested);
  if (!scopes.has(MCP_READ_SCOPE) || scopes.size !== requested.length) return null;
  const canonical = advertisedPrivateScopes(policy)
    .split(' ')
    .filter((candidate) => scopes.has(candidate));
  return canonical.length === scopes.size ? canonical.join(' ') : null;
}

export async function listOAuthWorkspaces(
  userId: string,
  ownerOrAdminOnly = false,
  incomeReport = false,
  paymentWorkspaceId: string | null = null,
): Promise<OAuthWorkspace[]> {
  return withPgClient(async (client) => {
    const result = await client.query<OAuthWorkspace>(
      `SELECT w.id, w.name FROM workspace_memberships m
       JOIN workspaces w ON w.id = m.workspace_id
       JOIN users u ON u.id = m.user_id
       WHERE m.user_id = $1 AND u.is_active = TRUE
         AND (NOT $2::boolean OR m.role IN ('owner', 'admin'))
         AND (NOT $3::boolean OR (w.id = $4 AND m.role = 'owner'))
         AND ($5::uuid IS NULL OR w.id = $5)
       ORDER BY w.name, w.id`,
      [userId, ownerOrAdminOnly, incomeReport, MCP_INCOME_REPORT_WORKSPACE_ID, paymentWorkspaceId],
    );
    return result.rows;
  });
}

export async function bindOAuthGrant(
  input: BoundOAuthGrant,
  lifetimeSeconds: number,
): Promise<boolean> {
  return withPgClient(async (client) => {
    // Data-modifying CTEs share one transaction: a provisioning failure cannot
    // leave a newly bound grant without its identity. The pair constraint
    // serializes concurrent bindings without replacing the winning UUID.
    const result = await client.query<{ bound: boolean }>(
      `WITH bound_grant AS (
       INSERT INTO mcp_oauth_grants
         (id, user_id, workspace_id, client_id, resource, scope, expires_at)
       SELECT $1, u.id, w.id, $4, $5, $6, NOW() + $7 * INTERVAL '1 second'
       FROM users u
       JOIN workspace_memberships m ON m.user_id = u.id
       JOIN workspaces w ON w.id = m.workspace_id
       WHERE u.id = $2 AND u.is_active = TRUE AND w.id = $3
         AND ($6 = $8 OR m.role IN ('owner', 'admin'))
         AND (NOT $9::boolean OR (w.id = $10 AND m.role = 'owner'))
       ON CONFLICT (id) DO NOTHING
       RETURNING user_id, workspace_id
       ), provisioned_profile AS (
         INSERT INTO mcp_profile_identities (user_id, workspace_id)
         SELECT user_id, workspace_id FROM bound_grant
         ON CONFLICT (user_id, workspace_id) DO NOTHING
       )
       SELECT EXISTS (SELECT 1 FROM bound_grant) AS bound`,
      [
        input.id,
        input.userId,
        input.workspaceId,
        input.clientId,
        input.resource,
        input.scope,
        lifetimeSeconds,
        MCP_READ_SCOPE,
        hasIncomeReportScope(input.scope),
        MCP_INCOME_REPORT_WORKSPACE_ID,
      ],
    );
    return result.rows[0]?.bound === true;
  });
}

export async function getMcpProfile(grant: BoundOAuthGrant): Promise<McpProfileDto | null> {
  return withPgClient(async (client) => {
    const result = await client.query<{ id: string; email: string; workspace_name: string }>(
      `SELECT p.id, u.email, w.name AS workspace_name
       FROM mcp_oauth_grants g
       JOIN users u ON u.id = g.user_id AND u.is_active = TRUE
       JOIN workspaces w ON w.id = g.workspace_id
       JOIN workspace_memberships m ON m.user_id = u.id AND m.workspace_id = w.id
       JOIN mcp_profile_identities p ON p.user_id = u.id AND p.workspace_id = w.id
       WHERE g.id = $1 AND g.user_id = $2 AND g.workspace_id = $3
         AND g.client_id = $4 AND g.resource = $5 AND g.scope = $6
         AND g.revoked_at IS NULL AND g.expires_at > NOW()`,
      [grant.id, grant.userId, grant.workspaceId, grant.clientId, grant.resource, grant.scope],
    );
    const row = result.rows[0];
    return row
      ? { id: row.id, email: row.email, nickname: `${row.email} — ${row.workspace_name}` }
      : null;
  });
}

export async function readEligibleOAuthGrant(
  client: PoolClient,
  grantId: string,
  policy: McpGrantPolicy,
  lock = false,
): Promise<(BoundOAuthGrant & { workspaceName: string }) | null> {
  const result = await client.query<{
    id: string;
    user_id: string;
    workspace_id: string;
    client_id: string;
    resource: string;
    scope: string;
    workspace_name: string;
  }>(
    `SELECT g.id, g.user_id, g.workspace_id, g.client_id, g.resource, g.scope, w.name AS workspace_name
       FROM mcp_oauth_grants g
       JOIN users u ON u.id = g.user_id AND u.is_active = TRUE
       JOIN workspaces w ON w.id = g.workspace_id
       JOIN workspace_memberships m ON m.user_id = g.user_id AND m.workspace_id = w.id
       WHERE g.id = $1 AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
         AND (g.scope = $2 OR m.role IN ('owner', 'admin'))
         AND (NOT ($3 = ANY(string_to_array(g.scope, ' ')))
           OR (g.workspace_id = $4 AND m.role = 'owner'))
       ${lock ? 'FOR SHARE OF g, u, w, m' : ''}`,
    [grantId, MCP_READ_SCOPE, MCP_INCOME_REPORT_READ_SCOPE, MCP_INCOME_REPORT_WORKSPACE_ID],
  );
  const row = result.rows[0];
  if (
    !row ||
    row.resource !== policy.resource ||
    requestedScope(policy, row.scope, row.client_id) !== row.scope ||
    (hasPaymentWriteScope(row.scope) && row.workspace_id !== policy.paymentWriteWorkspaceId)
  )
    return null;
  return {
    id: row.id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    clientId: row.client_id,
    resource: row.resource,
    scope: row.scope,
    workspaceName: row.workspace_name,
  };
}

export async function findValidOAuthGrant(
  grantId: string,
  policy: McpGrantPolicy,
): Promise<BoundOAuthGrant | null> {
  return withPgClient((client) => readEligibleOAuthGrant(client, grantId, policy));
}

export async function revokeOAuthGrant(grantId: string, userId: string): Promise<boolean> {
  return withPgClient(async (client) => {
    const result = await client.query(
      `UPDATE mcp_oauth_grants SET revoked_at = NOW()
       WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL`,
      [grantId, userId],
    );
    return result.rowCount === 1;
  });
}
