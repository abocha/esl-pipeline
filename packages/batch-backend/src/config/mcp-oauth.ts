import type { Configuration } from 'oidc-provider';
import { z } from 'zod';

import type { McpGrantPolicy } from '../domain/mcp-oauth-grants.js';

export interface McpOAuthConfig extends McpGrantPolicy {
  issuer: string;
  refreshCookieName: string;
  cookieKeys: string[];
  jwks: { keys: Array<Record<string, unknown>> };
  billingClient?: { id: string; secret: string; redirectUri: string };
  allowHttpForTests?: boolean;
  clients?: Configuration['clients'];
  fetch?: Configuration['fetch'];
}

export function loadMcpOAuthConfig(refreshCookieName: string): McpOAuthConfig | null {
  if (process.env.MCP_OAUTH_ENABLED !== 'true') return null;
  const issuer = process.env.MCP_OAUTH_ISSUER;
  const resource = process.env.MCP_OAUTH_RESOURCE;
  const cookieKeysText = process.env.MCP_OAUTH_COOKIE_KEYS;
  const jwksText = process.env.MCP_OAUTH_JWKS;
  if (!issuer || !resource || !cookieKeysText || !jwksText) {
    throw new Error(
      'MCP OAuth is enabled but its issuer, resource, cookie keys, or JWKS is missing',
    );
  }
  let cookieKeys: string[];
  let jwks: McpOAuthConfig['jwks'];
  try {
    cookieKeys = JSON.parse(cookieKeysText);
    jwks = JSON.parse(jwksText);
  } catch {
    throw new Error('MCP OAuth key configuration is invalid JSON');
  }
  const id = process.env.MCP_OAUTH_BILLING_CLIENT_ID;
  const secret = process.env.MCP_OAUTH_BILLING_CLIENT_SECRET;
  const redirectUri = process.env.MCP_OAUTH_BILLING_CLIENT_REDIRECT_URI;
  let billingClient: McpOAuthConfig['billingClient'];
  if ([id, secret, redirectUri].some((value) => value !== undefined)) {
    if (!id || !secret || !redirectUri) {
      throw new Error(
        'MCP billing client ID, secret, and redirect URI must be configured together',
      );
    }
    billingClient = { id, secret, redirectUri };
  }
  const incomeReportEnabled = process.env.MCP_OAUTH_INCOME_REPORT_ENABLED === 'true';
  if (
    incomeReportEnabled &&
    (!billingClient || process.env.MCP_OAUTH_INCOME_REPORT_CLIENT_ID !== billingClient.id)
  ) {
    throw new Error('The income report pilot requires the explicitly identified private v3 client');
  }
  const paymentWriteWorkspaceId =
    process.env.MCP_OAUTH_PAYMENT_WRITE_ENABLED === 'true'
      ? process.env.MCP_OAUTH_PAYMENT_WRITE_WORKSPACE_ID
      : undefined;
  if (
    process.env.MCP_OAUTH_PAYMENT_WRITE_ENABLED === 'true' &&
    (!paymentWriteWorkspaceId ||
      !billingClient ||
      process.env.MCP_OAUTH_PAYMENT_WRITE_CLIENT_ID !== billingClient.id)
  ) {
    throw new Error('The payment write pilot requires an explicit workspace and private v3 client');
  }
  return validateMcpOAuthConfig({
    issuer,
    resource,
    refreshCookieName,
    cookieKeys,
    jwks,
    billingClient,
    incomeReportEnabled,
    paymentWriteWorkspaceId: paymentWriteWorkspaceId?.toLowerCase(),
  });
}

export function validateMcpOAuthConfig(config: McpOAuthConfig): McpOAuthConfig {
  const issuer = new URL(config.issuer);
  const resource = new URL(config.resource);
  const scheme = config.allowHttpForTests ? 'http:' : 'https:';
  if (
    (issuer.protocol !== 'https:' && issuer.protocol !== scheme) ||
    issuer.origin !== resource.origin ||
    resource.protocol !== issuer.protocol ||
    issuer.pathname !== '/api/oauth' ||
    resource.pathname !== '/api/mcp' ||
    issuer.search ||
    issuer.hash ||
    resource.search ||
    resource.hash ||
    config.issuer !== issuer.href.replace(/\/$/, '') ||
    config.resource !== resource.href.replace(/\/$/, '')
  ) {
    throw new Error(
      'MCP OAuth issuer and resource must be canonical same-origin /api/oauth and /api/mcp URLs',
    );
  }
  if (
    !Array.isArray(config.cookieKeys) ||
    config.cookieKeys.length === 0 ||
    config.cookieKeys.some((key) => typeof key !== 'string' || key.length < 32)
  ) {
    throw new Error('MCP OAuth cookie signing keys must each contain at least 32 characters');
  }
  if (
    !Array.isArray(config.jwks?.keys) ||
    config.jwks.keys.length === 0 ||
    config.jwks.keys.some((key) => !key || typeof key !== 'object' || !('d' in key))
  ) {
    throw new Error('MCP OAuth requires a private signing JWKS');
  }
  if (config.billingClient) {
    const { id, secret, redirectUri } = config.billingClient;
    // Static billing client IDs cannot overlap the supported URL-based CIMD clients.
    if (
      !/^[A-Za-z0-9._~-]+$/.test(id) ||
      config.clients?.some((client) => client.client_id === id)
    ) {
      throw new Error('MCP billing requires a distinct, non-URL OAuth client ID');
    }
    if (secret.length < 32 || secret.trim() !== secret) {
      throw new Error('MCP billing requires a client secret of at least 32 characters');
    }
    const redirect = URL.parse(redirectUri);
    if (
      !redirect ||
      redirect.origin !== 'https://chatgpt.com' ||
      redirect.username ||
      redirect.password ||
      redirect.href !== redirectUri ||
      /[?#*]/.test(redirectUri)
    ) {
      throw new Error('MCP billing requires one exact HTTPS ChatGPT redirect URI');
    }
  }
  if (
    config.paymentWriteWorkspaceId !== undefined &&
    (!config.billingClient || !z.uuid().safeParse(config.paymentWriteWorkspaceId).success)
  ) {
    throw new Error('The payment write pilot requires a workspace UUID and a private v3 client');
  }
  return config;
}
