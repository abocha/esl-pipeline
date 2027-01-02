import './support/bootstrap-pg-test-env.js';

import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import cookie from '@fastify/cookie';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import Fastify from 'fastify';
import { Client as PgClient } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  mcpLessonHistorySchema,
  mcpLessonTranscriptSchema,
  serializeAssignmentV1,
} from '@esl-pipeline/contracts';

import { assignmentHash } from '../src/application/assignment-artifact.js';
import { recordStudentPayment } from '../src/application/student-schedule-billing.js';
import {
  getBusinessScheduleSurface,
  getBusinessStatsSurface,
} from '../src/application/teacher-business-dashboard.js';
import { loadConfig } from '../src/config/env.js';
import type { McpOAuthConfig } from '../src/config/mcp-oauth.js';
import {
  attachAssignmentSourceCandidate,
  confirmAssignmentSessionStepPersistence,
  confirmStudentAssignmentSession,
} from '../src/domain/assignment-session-repository.js';
import {
  type BoundOAuthGrant,
  bindOAuthGrant,
  getMcpProfile,
  MCP_INCOME_REPORT_WORKSPACE_ID,
} from '../src/domain/mcp-oauth-grants.js';
import { insertCanonicalReadyStudentMemorySnapshot } from '../src/domain/student-memory-snapshot-repository.js';
import { insertStudent } from '../src/domain/student-repository.js';
import { createAuthService } from '../src/infrastructure/auth-service.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { logger } from '../src/infrastructure/logger.js';
import { McpOAuthAdapter } from '../src/infrastructure/mcp-oauth-adapter.js';
import { runMigrations } from '../src/infrastructure/migrations.js';
import { FilesystemTranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { authenticate, configureAuthMiddleware } from '../src/transport/auth-middleware.js';
import { registerStudentRoutes } from '../src/transport/extended-routes/students-routes.js';
import {
  getProtectedResourceMetadataUrl,
  registerMcpOAuthRoutes,
  verifyMcpOAuthCredential,
} from '../src/transport/mcp-oauth.js';
import { registerMcpServer } from '../src/transport/mcp-server.js';
import { freshAssignmentFixture, promptPackageFixture } from './assignment-v1.test-harness.js';
import { insertLessonMemory } from './support/student-memory-fixture.js';
import { requirePgTestEnv } from './support/test-env.js';

requirePgTestEnv();

const issuer = 'http://127.0.0.1:3000/api/oauth';
const resource = 'http://127.0.0.1:3000/api/mcp';
const canonicalResourceMetadataUrl = getProtectedResourceMetadataUrl(resource);
const clientId = 'test-chatgpt';
const redirectUri = 'http://127.0.0.1:3000/callback';
const billingClient = {
  id: 'fixture-connector-v3',
  secret: randomBytes(32).toString('hex'),
  redirectUri: 'https://chatgpt.com/connector/oauth/fixture-v3',
};
const billingOAuthParams = { client_id: billingClient.id, redirect_uri: billingClient.redirectUri };
const billingAuthorization = `Basic ${Buffer.from(`${billingClient.id}:${billingClient.secret}`).toString('base64')}`;
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...privateKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256', use: 'sig' };
const oauthConfig: McpOAuthConfig = {
  issuer,
  resource,
  refreshCookieName: 'esl_refresh',
  cookieKeys: ['test-cookie-key-with-at-least-32-characters'],
  jwks: { keys: [jwk] },
  allowHttpForTests: true,
  clients: [
    {
      client_id: clientId,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
  ],
};
const authService = createAuthService({
  jwtSecret: 'test-rest-key-with-adequate-length',
  jwtExpiresIn: '15m',
  refreshTokenExpiresIn: '7d',
  bcryptRounds: 4,
});

type TestApp = Awaited<ReturnType<typeof makeApp>>;
type Injection = Awaited<ReturnType<TestApp['app']['inject']>>;
let testApp: TestApp;

async function makeApp(config = oauthConfig) {
  const app = Fastify({ logger: false });
  await app.register(cookie);
  configureAuthMiddleware(authService);
  const provider = registerMcpOAuthRoutes(app, config, authService);
  registerMcpServer(app, provider, config);
  if (config.paymentWriteWorkspaceId) {
    registerStudentRoutes(app, {
      authenticate,
      config: loadConfig(),
      paymentWriteWorkspaceId: config.paymentWriteWorkspaceId,
    });
  }
  app.get('/rest-protected', { preHandler: authenticate }, async () => ({ ok: true }));
  await app.ready();
  return { app, provider };
}

async function reset(): Promise<void> {
  await withPgClient(async (client) => {
    await client.query('TRUNCATE mcp_oauth_artifacts, mcp_oauth_grants, users, workspaces CASCADE');
  });
}

async function seedUser(memberships = 1, primaryWorkspaceId = randomUUID()) {
  const userId = randomUUID();
  const workspaceIds = Array.from({ length: memberships }, (_, index) =>
    index === 0 ? primaryWorkspaceId : randomUUID(),
  );
  await withPgClient(async (client) => {
    await client.query(
      `INSERT INTO users (id, email, password_hash, role, is_active)
       VALUES ($1, $2, 'unused', 'user', TRUE)`,
      [userId, `${userId}@example.test`],
    );
    for (const [index, workspaceId] of workspaceIds.entries()) {
      await client.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
        workspaceId,
        `Workspace ${index + 1}`,
      ]);
      await client.query(
        "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
        [workspaceId, userId],
      );
    }
  });
  const tokens = authService.generateTokens(userId, `${userId}@example.test`, 'user');
  return {
    userId,
    workspaceIds,
    restToken: tokens.accessToken,
    refreshCookie: tokens.refreshToken,
  };
}

function internalPath(url: string): string {
  const parsed = new URL(url, 'http://127.0.0.1:3000');
  return parsed.pathname.replace(/^\/api/, '') + parsed.search;
}

class Browser {
  private cookies = new Map<
    string,
    { value: string; path: string; secure: boolean; host: string }
  >();
  constructor(
    private app: TestApp['app'],
    refreshCookie?: string,
    private origin = 'http://127.0.0.1:3000',
  ) {
    if (refreshCookie)
      this.cookies.set('esl_refresh', {
        value: refreshCookie,
        path: '/',
        secure: this.origin.startsWith('https:'),
        host: new URL(this.origin).hostname,
      });
  }

  cookieHeaderFor(url: string): string {
    const target = new URL(url, this.origin);
    return [...this.cookies]
      .filter(
        ([, cookie]) =>
          cookie.host === target.hostname &&
          (!cookie.secure || target.protocol === 'https:') &&
          (target.pathname === cookie.path ||
            target.pathname.startsWith(`${cookie.path.replace(/\/$/, '')}/`)),
      )
      .map(([name, cookie]) => `${name}=${cookie.value}`)
      .join('; ');
  }

  async request(method: 'GET' | 'POST', url: string, payload?: string): Promise<Injection> {
    const target = new URL(url, this.origin);
    const cookieHeader = this.cookieHeaderFor(target.href);
    const response = await this.app.inject({
      method,
      url: internalPath(url),
      headers: {
        host: target.host,
        'x-forwarded-proto': target.protocol.slice(0, -1),
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
        ...(payload ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(payload ? { payload } : {}),
    });
    for (const header of Array.isArray(response.headers['set-cookie'])
      ? response.headers['set-cookie']
      : response.headers['set-cookie']
        ? [response.headers['set-cookie']]
        : []) {
      const [pair, ...attributes] = header.split(';');
      const position = pair!.indexOf('=');
      const name = pair!.slice(0, position);
      const value = pair!.slice(position + 1);
      const path =
        attributes
          .find((attribute) => attribute.trim().toLowerCase().startsWith('path='))
          ?.trim()
          .slice('path='.length) ??
        (target.pathname.replace(/\/[^/]*$/, '') || '/');
      const secure = attributes.some((attribute) => attribute.trim().toLowerCase() === 'secure');
      if (attributes.some((attribute) => attribute.trim().toLowerCase() === 'max-age=0')) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, { value, path, secure, host: target.hostname });
      }
    }
    return response;
  }
}

const verifier = 'a'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

function authorizeUrl(
  overrides: Record<string, string> = {},
  authIssuer = issuer,
  authResource = resource,
): string {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: 'teaching_context.read',
    resource: authResource,
    state: 'test-state',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...overrides,
  });
  return `${authIssuer}/auth?${params}`;
}

async function follow(
  browser: Browser,
  response: Injection,
  callbackUri = redirectUri,
): Promise<Injection> {
  let current = response;
  for (let i = 0; i < 8 && current.statusCode >= 300 && current.statusCode < 400; i++) {
    const next = current.headers.location;
    if (!next || next.startsWith(callbackUri)) return current;
    current = await browser.request('GET', next);
  }
  return current;
}

async function authorize(
  browser: Browser,
  workspaceId?: string,
  authIssuer = issuer,
  authResource = resource,
  params: Record<string, string> = {},
  approveTranscript = true,
  approveIncomeReport = true,
  approveBilling = true,
  approvePaymentWrite = false,
) {
  const initial = await browser.request('GET', authorizeUrl(params, authIssuer, authResource));
  const callbackUri = params.redirect_uri ?? redirectUri;
  const consent = await follow(browser, initial, callbackUri);
  if (consent.statusCode !== 200) return { consent };
  const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)?.[1];
  expect(csrf).toBeTruthy();
  const path = /action="([^"]+)"/.exec(consent.body)?.[1];
  expect(path).toBeTruthy();
  const offeredWorkspaceIds = /name="offeredWorkspaceIds" value="([^"]+)"/.exec(consent.body)?.[1];
  expect(offeredWorkspaceIds).toBeTruthy();
  const soleWorkspaceId = /name="workspaceId" value="([^"]+)"/.exec(consent.body)?.[1];
  const submitted = await browser.request(
    'POST',
    path!,
    new URLSearchParams({
      csrf: csrf!,
      offeredWorkspaceIds: offeredWorkspaceIds!,
      ...(approveTranscript && consent.body.includes('name="approveTranscript"')
        ? { approveTranscript: 'yes' }
        : {}),
      ...(approveBilling && consent.body.includes('name="approveBilling"')
        ? { approveBilling: 'yes' }
        : {}),
      ...(approveIncomeReport && consent.body.includes('name="approveIncomeReport"')
        ? { approveIncomeReport: 'yes' }
        : {}),
      ...(approvePaymentWrite && consent.body.includes('name="approvePaymentWrite"')
        ? { approvePaymentWrite: 'yes' }
        : {}),
      ...(workspaceId || soleWorkspaceId ? { workspaceId: workspaceId ?? soleWorkspaceId! } : {}),
    }).toString(),
  );
  const callback = await follow(browser, submitted, callbackUri);
  return { consent, callback };
}

async function exchange(
  app: TestApp['app'],
  code: string,
  codeVerifier = verifier,
  options: Record<string, string> = {},
  authorization?: string,
) {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
    resource,
    ...options,
  });
  if (options.resource === '') form.delete('resource');
  return app.inject({
    method: 'POST',
    url: '/oauth/token',
    headers: {
      host: '127.0.0.1:3000',
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    },
    payload: form.toString(),
  });
}

async function issue(browser: Browser) {
  const { callback } = await authorize(browser);
  expect(callback?.statusCode).toBe(303);
  const code = new URL(callback!.headers.location!).searchParams.get('code')!;
  const response = await exchange(testApp.app, code);
  expect(response.statusCode).toBe(200);
  return response.json() as { access_token: string; refresh_token: string; scope: string };
}

async function refresh(
  refreshToken: string,
  options: Record<string, string> = {},
  app = testApp.app,
  authorization?: string,
) {
  return app.inject({
    method: 'POST',
    url: '/oauth/token',
    headers: {
      host: '127.0.0.1:3000',
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    },
    payload: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
      resource,
      ...options,
    }).toString(),
  });
}

async function callProfile(token?: string, args: Record<string, unknown> = {}) {
  return testApp.app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    payload: {
      jsonrpc: '2.0',
      id: 67,
      method: 'tools/call',
      params: { name: 'get_profile', arguments: args },
    },
  });
}

function rpcBody(response: Injection) {
  return JSON.parse(
    response.body.startsWith('{') ? response.body : /^data: (.+)$/m.exec(response.body)![1]!,
  );
}

async function readProfile(token: string) {
  const response = await callProfile(token);
  expect(response.statusCode).toBe(200);
  const result = rpcBody(response).result;
  expect(result.isError).toBe(false);
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  return result.structuredContent as { id: string; email?: string; nickname?: string };
}

describe('MCP OAuth foundation with PostgreSQL', () => {
  beforeAll(async () => {
    await runMigrations();
    testApp = await makeApp();
  });
  beforeEach(reset);
  afterAll(async () => {
    await testApp?.app.close();
    await reset();
    await closePgPool();
  });

  describe('Tutor payment recording', () => {
    const teaching = 'teaching_context.read';
    const paymentWrite = `${teaching} payment.write`;
    const origin = new URL(resource).origin;
    let owner: Awaited<ReturnType<typeof seedUser>>;
    let workspaceId: string;
    let studentId: string;
    let target: TestApp;
    let request: {
      studentId: string;
      requestId: string;
      amount: string;
      currency: string;
      receiptReference: string;
      receivedOn: string;
      credits: number | null;
    };

    beforeEach(async () => {
      owner = await seedUser(2);
      workspaceId = owner.workspaceIds[0]!;
      studentId = (await insertStudent({ student: 'Fictional <Learner>', workspaceId })).id;
      await withPgClient((client) =>
        client.query(
          "INSERT INTO workspace_business_settings (workspace_id, timezone) VALUES ($1, 'Asia/Ho_Chi_Minh')",
          [workspaceId],
        ),
      );
      target = await makeApp({
        ...oauthConfig,
        billingClient,
        paymentWriteWorkspaceId: workspaceId,
      });
      request = {
        studentId,
        requestId: randomUUID(),
        amount: '12000',
        currency: 'VND',
        receiptReference: 'bank:fixture-001',
        receivedOn: '2024-02-29',
        credits: 8,
      };
    });

    afterEach(async () => target?.app.close());

    function consent(scope = paymentWrite, approve = true, selected = workspaceId, person = owner) {
      return authorize(
        new Browser(target.app, person.refreshCookie),
        selected,
        issuer,
        resource,
        { ...billingOAuthParams, scope },
        true,
        true,
        true,
        approve,
      );
    }

    async function connect(scope = paymentWrite) {
      const { callback } = await consent(scope);
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const response = await exchange(
        target.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(response.statusCode).toBe(200);
      return response.json<{ access_token: string; refresh_token: string; scope: string }>();
    }

    async function rpc(
      token: string | undefined,
      method: string,
      params: object,
      app = target.app,
    ) {
      const response = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });
      expect(response.statusCode).toBe(200);
      return rpcBody(response);
    }

    it('reserves Cyrillic names across concurrent creation and settings in the same workspace', async () => {
      const headers = { authorization: `Bearer ${owner.restToken}` };
      const create = (student: string) =>
        target.app.inject({ method: 'POST', url: '/students', headers, payload: { student } });
      const rename = (displayName: string, prior: string) =>
        target.app.inject({
          method: 'PUT',
          url: `/students/${studentId}/settings`,
          headers,
          payload: { displayName, aliases: [], expected: { displayName: prior, aliases: [] } },
        });
      expect((await rename('Александр', 'Fictional <Learner>')).statusCode).toBe(204);
      expect((await create('АЛЕКСАНДР')).statusCode).toBe(409);
      expect((await create('Вера')).statusCode).toBe(201);
      expect((await rename('ВЕРА', 'Александр')).statusCode).toBe(409);
      const results = await Promise.all([create('МАРИЯ'), rename('Мария', 'Александр')]);
      expect(results.filter((result) => result.statusCode === 409)).toHaveLength(1);
      expect(results.filter((result) => [201, 204].includes(result.statusCode))).toHaveLength(1);
      const rows = await withPgClient((db) =>
        db.query(
          'SELECT coalesce(display_name,student) AS name FROM students WHERE workspace_id=$1',
          [workspaceId],
        ),
      );
      expect(rows.rows.filter((row) => row.name.toLowerCase() === 'мария')).toHaveLength(1);
    });

    it('edits teacher settings and resolves aliases through v3 without changing billing or history', async () => {
      const { access_token: token } = await connect(teaching);
      const other = await seedUser();
      const second = await insertStudent({ student: 'Second', workspaceId });
      const foreign = await insertStudent({
        student: 'Foreign',
        workspaceId: other.workspaceIds[0],
      });
      const headers = { authorization: `Bearer ${owner.restToken}` };
      const edit = (id: string, displayName: string, aliases: string[], extra = {}) =>
        target.app.inject({
          method: 'PUT',
          url: `/students/${id}/settings`,
          headers,
          payload: {
            displayName,
            aliases,
            expected: {
              displayName: id === second.id ? 'Second' : 'Fictional <Learner>',
              aliases: [],
            },
            ...extra,
          },
        });
      const lookup = async (name: string) =>
        (await rpc(token, 'tools/call', { name: 'find_student', arguments: { name } })).result
          .structuredContent;
      await withPgClient(async (db) => {
        await db.query(
          "UPDATE students SET search_aliases=ARRAY['Саша','Foreign only'] WHERE id=$1",
          [foreign.id],
        );
        await db.query("UPDATE students SET email = 'original@example.test' WHERE id=$1", [
          studentId,
        ]);
        await db.query(
          `INSERT INTO student_lessons(id,student_id,workspace_id,starts_at,status)
          SELECT gen_random_uuid(), $1,$2, now()-n*interval '1 day', status FROM
          unnest(ARRAY['completed','completed','no_show','canceled']) WITH ORDINALITY AS lessons(status,n)`,
          [studentId, workspaceId],
        );
        await db.query(
          `INSERT INTO student_payment_records(id,student_id,workspace_id,amount_minor,currency,voided_at)
          SELECT gen_random_uuid(), $1,$2,101, CASE WHEN n=22 THEN 'EUR' ELSE 'USD' END,
          CASE WHEN n=23 THEN now() END FROM generate_series(1,23) n`,
          [studentId, workspaceId],
        );
      });
      expect((await edit(foreign.id, 'Changed', ['Саша'])).statusCode).toBe(404);
      expect(await lookup('Foreign only')).toMatchObject({ status: 'none' });
      expect(
        (
          await target.app.inject({
            method: 'GET',
            url: `/students/${studentId}/surfaces/overview`,
            headers: { authorization: `Bearer ${other.restToken}` },
          })
        ).statusCode,
      ).toBe(404);
      expect((await edit(studentId, 'Second', [])).statusCode).toBe(409);
      expect(
        (await edit(studentId, 'Alex', [], { email: 'changed@example.test' })).statusCode,
      ).toBe(400);
      expect((await edit(studentId, 'Alex', ['Саша', ' саша '])).statusCode).toBe(400);
      expect((await edit(studentId, ' Alex ', ['Саша', 'Сашенька', 'Sasha'])).statusCode).toBe(204);
      const stored = { displayName: 'Alex', aliases: ['Саша', 'Сашенька', 'Sasha'] };
      const stale = await edit(studentId, 'Fictional <Learner>', ['Sasha']);
      expect(stale.statusCode).toBe(409);
      expect(stale.json().error).toBe('student_settings_stale');
      const staleAliases = await edit(studentId, 'New label', [], {
        expected: { displayName: 'Alex', aliases: [] },
      });
      expect(staleAliases.statusCode).toBe(409);
      expect(staleAliases.json().error).toBe('student_settings_stale');
      const directory = await target.app.inject({
        method: 'GET',
        url: '/students?q=' + encodeURIComponent('сАША'),
        headers,
      });
      expect(directory.json().items).toMatchObject([
        {
          id: studentId,
          student: 'Fictional <Learner>',
          ...stored,
          email: 'original@example.test',
        },
      ]);
      const single = {
        status: 'single',
        hasMore: false,
        candidates: [{ studentId, name: 'Alex' }],
      };
      for (const name of ['САША', 'Саш', 'sasha', 'Alex', 'Fictional'])
        expect(await lookup(name)).toEqual(single);
      const from = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
      const to = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
      const schedule = await getBusinessScheduleSurface(workspaceId, { from, to });
      expect(schedule.lessons).toContainEqual(
        expect.objectContaining({ studentId, studentName: 'Alex' }),
      );
      expect(schedule.recentPayments).toContainEqual(
        expect.objectContaining({ studentId, studentName: 'Alex' }),
      );
      expect(schedule.reminders).toContainEqual(
        expect.objectContaining({
          studentId,
          studentName: 'Alex',
          copyText: expect.stringContaining('Hi Fictional <Learner>'),
        }),
      );
      const stats = await getBusinessStatsSurface(workspaceId);
      expect(stats.pipeline).toContainEqual(
        expect.objectContaining({ studentId, studentName: 'Alex' }),
      );
      expect((await edit(second.id, 'Another', ['саша'])).statusCode).toBe(204);
      expect((await edit(studentId, 'Second', [], { expected: stored })).json().error).toBe(
        'student_exists',
      );
      expect(await lookup('Саша')).toMatchObject({
        status: 'ambiguous',
        candidates: [{ studentId }, { studentId: second.id }],
      });
      const overview = await target.app.inject({
        method: 'GET',
        url: `/students/${studentId}/surfaces/overview`,
        headers,
      });
      expect(overview.statusCode, overview.body).toBe(200);
      expect(overview.json().lifetimeTotals).toEqual({
        completedLessons: 2,
        payments: [
          { currency: 'EUR', amountMinor: 101 },
          { currency: 'USD', amountMinor: 2121 },
        ],
      });
      expect((await edit(studentId, 'Alex', [], { expected: stored })).statusCode).toBe(204);
      await withPgClient((db) =>
        db.query('UPDATE students SET archived_at=now() WHERE id=$1', [second.id]),
      );
      expect((await edit(second.id, 'Archived', [])).statusCode).toBe(404);
      expect(await lookup('Саша')).toMatchObject({ status: 'none' });
      expect(await lookup('Sasha')).toMatchObject({ status: 'none' });
    });

    const prepare = async (token: string, args: object = request) =>
      (await rpc(token, 'tools/call', { name: 'prepare_student_payment', arguments: args })).result;

    const review = (url: string, cookie = owner.refreshCookie) =>
      new Browser(target.app, cookie).request('GET', url);

    async function confirm(
      url: string,
      csrf: string,
      {
        user = owner,
        from = origin,
        extra = {},
        token,
      }: {
        user?: typeof owner;
        from?: string;
        extra?: Record<string, string>;
        token?: string;
      } = {},
    ) {
      return target.app.inject({
        method: 'POST',
        url: internalPath(url),
        headers: {
          cookie: `esl_refresh=${user.refreshCookie}`,
          origin: from,
          'content-type': 'application/x-www-form-urlencoded',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        payload: new URLSearchParams({ csrf, ...extra }).toString(),
      });
    }

    async function preview(token: string, args: object = request) {
      const result = await prepare(token, args);
      expect(result.isError).not.toBe(true);
      const url: string = result.structuredContent.confirmationUrl;
      const page = await review(url);
      expect(page.statusCode).toBe(200);
      const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)?.[1];
      expect(csrf).toBeTruthy();
      return { url, csrf: csrf!, page, data: result.structuredContent };
    }

    async function ledger() {
      return withPgClient(async (client) => ({
        payments: (
          await client.query(
            'SELECT id, workspace_id, amount_minor, currency, received_at::text AS received_on, created_by FROM student_payment_records WHERE student_id = $1',
            [studentId],
          )
        ).rows,
        credits: (
          await client.query(
            'SELECT id, source_payment_id, quantity_delta, created_by FROM student_credit_events WHERE student_id = $1',
            [studentId],
          )
        ).rows,
      }));
    }

    it('keeps payment write separately opted in and limited to pilot workspace owners and admins', async () => {
      const disabledTools = (await rpc(undefined, 'tools/list', {}, testApp.app)).result.tools;
      expect(
        disabledTools.some(({ name }: { name: string }) => name === 'prepare_student_payment'),
      ).toBe(false);
      const withoutConsent = await consent(paymentWrite, false);
      expect(withoutConsent.consent.body).toContain('name="approvePaymentWrite"');
      expect(withoutConsent.callback?.json()).toEqual({ error: 'payment_write_consent_required' });
      expect((await consent(paymentWrite, true, owner.workspaceIds[1])).callback?.statusCode).toBe(
        403,
      );

      const member = await seedUser();
      await withPgClient((client) =>
        client.query(
          "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1,$2,'member')",
          [workspaceId, member.userId],
        ),
      );
      expect((await consent(paymentWrite, true, workspaceId, member)).consent.statusCode).toBe(403);

      for (const scope of [teaching, `${teaching} billing.read`]) {
        const grant = await connect(scope);
        expect(grant.scope).toBe(scope);
        const denied = await prepare(grant.access_token);
        expect(denied.isError).toBe(true);
        expect(denied._meta['mcp/www_authenticate'][0]).toContain(`scope="${scope} payment.write"`);
      }
      const grant = await connect();
      expect(grant.scope).toBe(paymentWrite);
      const read = (
        await rpc(grant.access_token, 'tools/call', {
          name: 'get_student_billing',
          arguments: { studentId },
        })
      ).result;
      expect(read.isError).toBe(true);
      const toolNames = (await rpc(grant.access_token, 'tools/list', {})).result.tools.map(
        ({ name }: { name: string }) => name,
      );
      expect(toolNames.filter((name: string) => name.includes('payment'))).toEqual([
        'prepare_student_payment',
      ]);
      expect(await ledger()).toEqual({ payments: [], credits: [] });
    });

    it('commits the exact browser preview once and returns the original receipt after retry', async () => {
      const { access_token: token } = await connect();
      const other = await seedUser();
      const outside = await insertStudent({
        student: 'Outside workspace',
        workspaceId: other.workspaceIds[0],
      });
      const unassigned = await insertStudent({ student: 'Unassigned learner' });
      for (const invalid of [
        { studentId: outside.id },
        { studentId: unassigned.id },
        { currency: 'QQQ' },
        { receivedOn: '2025-02-29' },
        { receivedOn: '2099-01-01' },
        { credits: 0 },
        { credits: undefined },
        { amount: '21474836.48', currency: 'EUR' },
        { amount: '12000.01' },
        { amount: '2.345', currency: 'KWD' },
        { receiptReference: undefined },
        { confirmed: true },
      ]) {
        const denied = await rpc(token, 'tools/call', {
          name: 'prepare_student_payment',
          arguments: { ...request, ...invalid },
        });
        expect(denied.result?.isError === true || !!denied.error).toBe(true);
      }
      const original = await preview(token);
      expect(original.data).toMatchObject({
        learner: 'Fictional <Learner>',
        receivedOn: '2024-02-29',
        timezone: 'Asia/Ho_Chi_Minh',
        amountMinor: 1200000,
        amountDisplay: 'VND 12,000.00',
        currency: 'VND',
        receiptReference: request.receiptReference,
        credits: 8,
      });
      expect(original.page.body).toContain('Fictional &lt;Learner&gt;');
      // A teacher-only rename must neither rewrite nor invalidate the pending receipt.
      const renamed = await target.app.inject({
        method: 'PUT',
        url: `/students/${studentId}/settings`,
        headers: { authorization: `Bearer ${owner.restToken}` },
        payload: {
          displayName: 'New teaching label',
          aliases: ['Саша'],
          expected: { displayName: 'Fictional <Learner>', aliases: [] },
        },
      });
      expect(renamed.statusCode).toBe(204);
      const reopened = await review(original.url);
      expect(reopened.statusCode).toBe(200);
      expect(reopened.body).toContain('Fictional &lt;Learner&gt;');
      expect(reopened.body).not.toContain('New teaching label');
      expect(original.page.body).toContain(`/students/${studentId}/overview`);
      expect(original.page.body).toContain('VND 12,000.00');
      expect(
        (
          await prepare(token, {
            ...request,
            requestId: randomUUID(),
            receiptReference: 'bank:kwd',
            amount: '2.340',
            currency: 'KWD',
          })
        ).structuredContent,
      ).toMatchObject({ amountMinor: 234, amountDisplay: 'KWD 2.34' });
      expect((await prepare(token)).structuredContent.confirmationUrl).toBe(original.url);
      expect((await prepare(token, { ...request, amount: '1' })).isError).toBe(true);
      const competing = await preview(token, { ...request, requestId: randomUUID(), credits: 9 });
      expect((await review(original.url, other.refreshCookie)).statusCode).toBe(404);
      expect((await review(original.url, '')).statusCode).toBe(401);
      expect((await confirm(original.url, original.csrf, { user: other })).statusCode).toBe(403);
      expect(
        (await confirm(original.url, original.csrf, { from: 'https://example.test' })).statusCode,
      ).toBe(403);
      expect(
        (await confirm(original.url, original.csrf, { extra: { amountMinor: '1' } })).statusCode,
      ).toBe(403);
      expect((await confirm(original.url, competing.csrf)).statusCode).toBe(403);
      expect((await confirm(original.url, original.csrf, { token })).statusCode).toBe(401);
      expect(await ledger()).toEqual({ payments: [], credits: [] });

      const [first, retry] = await Promise.all([
        confirm(original.url, original.csrf),
        confirm(original.url, original.csrf),
      ]);
      expect([first.statusCode, retry.statusCode]).toEqual([200, 200]);
      expect(retry.body).toBe(first.body);
      expect((await confirm(competing.url, competing.csrf)).statusCode).toBe(409);
      const recorded = await ledger();
      expect(recorded.payments).toEqual([
        expect.objectContaining({
          workspace_id: workspaceId,
          amount_minor: 1200000,
          currency: 'VND',
          received_on: '2024-02-29',
          created_by: owner.userId,
        }),
      ]);
      expect(recorded.credits).toEqual([
        expect.objectContaining({
          source_payment_id: recorded.payments[0]!.id,
          quantity_delta: 8,
          created_by: owner.userId,
        }),
      ]);
      expect(first.body).toContain(recorded.payments[0]!.id);
      expect(first.body).toContain(recorded.credits[0]!.id);
      expect(first.body).toContain('Credit balance when recorded</dt><dd>8');
      // A lost POST response can be recovered by reopening the same link.
      expect((await review(original.url)).body).toBe(first.body);
    });

    it('uses the same identified receipt in Business and Tutor and accepts distinct equal payments', async () => {
      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_memberships SET role = 'member' WHERE user_id = $1 AND workspace_id = $2",
          [owner.userId, owner.workspaceIds[1]],
        ),
      );
      const token = (await connect()).access_token;
      const headers = { authorization: `Bearer ${owner.restToken}` };
      const payment = { amountMinor: 1200000, currency: 'VND', receivedAt: request.receivedOn };
      const business = (receiptReference?: string, fields = payment) =>
        target.app.inject({
          method: 'POST',
          url: `/students/${studentId}/packages`,
          headers,
          payload: {
            requestId: randomUUID(),
            lessons: 8,
            payment: { ...fields, receiptReference },
          },
        });
      const surface = await target.app.inject({
        method: 'GET',
        url: `/students/${studentId}/surfaces/schedule-billing`,
        headers,
      });
      expect(surface.statusCode).toBe(200);
      expect(surface.json().paymentReferenceRequired).toBe(true);
      expect((await business()).statusCode).toBe(400);
      expect(
        (await business('bank:bad-precision', { ...payment, amountMinor: 1200001 })).statusCode,
      ).toBe(400);

      const fromBusiness = await business(request.receiptReference);
      expect(fromBusiness.statusCode).toBe(201);
      expect(fromBusiness.json()).toMatchObject({
        paymentReferenceRequired: true,
        payments: [
          expect.objectContaining({ ...payment, receiptReference: request.receiptReference }),
        ],
        creditSummary: { remaining: 8 },
      });
      const repeated = await preview(token);
      expect((await confirm(repeated.url, repeated.csrf)).statusCode).toBe(409);
      expect((await ledger()).credits).toHaveLength(1);

      // Equal amount, currency, date and learner still represent a distinct receipt.
      const fromTutor = await preview(token, {
        ...request,
        requestId: randomUUID(),
        receiptReference: 'bank:fixture-002',
      });
      const recorded = await confirm(fromTutor.url, fromTutor.csrf);
      expect(recorded.statusCode).toBe(200);
      expect(recorded.body).toContain('VND 12,000.00');
      expect((await business('bank:fixture-002')).statusCode).toBe(409);

      const racing = await preview(token, {
        ...request,
        requestId: randomUUID(),
        receiptReference: 'bank:fixture-003',
      });
      const results = await Promise.all([
        business('bank:fixture-003'),
        confirm(racing.url, racing.csrf),
      ]);
      expect(results.filter((response) => response.statusCode === 409)).toHaveLength(1);
      expect(
        results.filter((response) => response.statusCode === 200 || response.statusCode === 201),
      ).toHaveLength(1);
      const persisted = await ledger();
      expect(persisted.payments).toHaveLength(3);
      expect(persisted.credits).toHaveLength(3);
      expect(persisted.credits.map((entry) => entry.source_payment_id).sort()).toEqual(
        persisted.payments.map((entry) => entry.id).sort(),
      );
    });

    it('blocks an active matching unreferenced receipt in both pilot entry points without changing the ledger', async () => {
      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_memberships SET role = 'member' WHERE user_id = $1 AND workspace_id = $2",
          [owner.userId, owner.workspaceIds[1]],
        ),
      );
      const payment = { amountMinor: 1200000, currency: 'VND', receivedAt: request.receivedOn };
      await recordStudentPayment(workspaceId, studentId, payment, owner.userId);
      const before = await ledger();
      expect(before.payments).toHaveLength(1);
      expect(before.credits).toEqual([]);

      const token = (await connect()).access_token;
      const pending = await preview(token);
      const confirmed = await confirm(pending.url, pending.csrf);
      expect(confirmed.statusCode).toBe(409);
      expect(confirmed.body).toContain('Reconcile it in Business');
      const business = await target.app.inject({
        method: 'POST',
        url: `/students/${studentId}/packages`,
        headers: { authorization: `Bearer ${owner.restToken}` },
        payload: {
          requestId: randomUUID(),
          lessons: 8,
          payment: { ...payment, receiptReference: request.receiptReference },
        },
      });
      expect(business.statusCode).toBe(409);
      expect(await ledger()).toEqual(before);
      expect((await review(pending.url)).body).toContain('Confirm received payment');

      const differentDate = '2024-02-28';
      await withPgClient((client) =>
        client.query(
          `INSERT INTO student_payment_records
           (id, student_id, workspace_id, amount_minor, currency, received_at, voided_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())`,
          [
            randomUUID(),
            studentId,
            workspaceId,
            payment.amountMinor,
            payment.currency,
            differentDate,
          ],
        ),
      );
      const distinct = await preview(token, {
        ...request,
        requestId: randomUUID(),
        receivedOn: differentDate,
        receiptReference: 'bank:distinct',
      });
      expect((await confirm(distinct.url, distinct.csrf)).statusCode).toBe(200);
    });

    it('retains referenced receipts and linked credits when their workspaces are removed', async () => {
      const token = (await connect()).access_token;
      const original = await preview(token);
      expect((await confirm(original.url, original.csrf)).statusCode).toBe(200);
      const recorded = await ledger();
      const paymentId: string = recorded.payments[0]!.id;
      const creditId: string = recorded.credits[0]!.id;
      const otherWorkspace = owner.workspaceIds[1]!;
      const otherLearner = await insertStudent({
        student: 'Second fictional learner',
        workspaceId: otherWorkspace,
      });
      const payment = {
        amountMinor: 1200000,
        currency: 'VND',
        receivedAt: request.receivedOn,
        receiptReference: request.receiptReference,
      };
      const otherSurface = await recordStudentPayment(
        otherWorkspace,
        otherLearner.id,
        payment,
        owner.userId,
        true,
      );
      const otherPaymentId = otherSurface.payments[0]!.id;
      const deleteWorkspace = (id: string) =>
        withPgClient((client) => client.query('DELETE FROM workspaces WHERE id = $1', [id]));
      await deleteWorkspace(workspaceId);

      expect((await review(original.url)).statusCode).toBe(404);
      const detached = await ledger();
      expect(detached.payments).toEqual([{ ...recorded.payments[0], workspace_id: null }]);
      expect(detached.credits).toEqual(recorded.credits);
      await expect(
        recordStudentPayment(otherWorkspace, otherLearner.id, payment, owner.userId, true),
      ).rejects.toMatchObject({ code: 'billing_request_conflict' });

      await deleteWorkspace(otherWorkspace);
      await withPgClient(async (client) => {
        const receipts = await client.query(
          'SELECT id, workspace_id, receipt_reference FROM student_payment_records WHERE id = ANY($1::uuid[])',
          [[paymentId, otherPaymentId]],
        );
        expect(receipts.rows).toHaveLength(2);
        for (const id of [paymentId, otherPaymentId]) {
          expect(receipts.rows).toContainEqual({
            id,
            workspace_id: null,
            receipt_reference: request.receiptReference,
          });
        }
        const credits = await client.query(
          'SELECT id, workspace_id, source_payment_id FROM student_credit_events WHERE id = $1',
          [creditId],
        );
        expect(credits.rows).toEqual([
          { id: creditId, workspace_id: null, source_payment_id: paymentId },
        ]);
      });
    });

    it('applies current combined-grant eligibility to exchange, MCP and browser confirmation', async () => {
      workspaceId = MCP_INCOME_REPORT_WORKSPACE_ID;
      await withPgClient(async (client) => {
        await client.query(
          "INSERT INTO workspaces (id, name) VALUES ($1, 'Default') ON CONFLICT DO NOTHING",
          [workspaceId],
        );
        await client.query(
          "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
          [workspaceId, owner.userId],
        );
      });
      studentId = (await insertStudent({ student: 'Fictional report learner', workspaceId })).id;
      request = { ...request, studentId };
      await target.app.close();
      const current = {
        ...oauthConfig,
        billingClient,
        paymentWriteWorkspaceId: workspaceId,
        incomeReportEnabled: true,
      };
      target = await makeApp(current);
      const scope = `${teaching} billing.read income_report.read payment.write`;
      const { access_token: token, refresh_token: refreshToken } = await connect(scope);
      const pending = await preview(token);
      const noWrite = await refresh(
        refreshToken,
        { ...billingOAuthParams, scope: teaching },
        target.app,
        billingAuthorization,
      );
      expect(noWrite.statusCode).toBe(200);
      expect((await prepare(noWrite.json().access_token)).isError).toBe(true);

      const callMcp = (app = target.app) =>
        app.inject({
          method: 'POST',
          url: '/mcp',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json, text/event-stream',
          },
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        });
      const codeFor = async () => {
        const { callback } = await consent(scope);
        expect(callback?.statusCode).toBe(303);
        return new URL(callback!.headers.location!).searchParams.get('code')!;
      };
      const demotedCode = await codeFor();
      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1 AND workspace_id = $2",
          [owner.userId, workspaceId],
        ),
      );
      expect((await callMcp()).statusCode).toBe(401);
      expect((await confirm(pending.url, pending.csrf)).statusCode).toBe(404);
      expect(
        (
          await exchange(
            target.app,
            demotedCode,
            verifier,
            billingOAuthParams,
            billingAuthorization,
          )
        ).statusCode,
      ).toBeGreaterThanOrEqual(400);

      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_memberships SET role = 'owner' WHERE user_id = $1 AND workspace_id = $2",
          [owner.userId, workspaceId],
        ),
      );
      for (const config of [
        { ...current, incomeReportEnabled: false },
        { ...current, paymentWriteWorkspaceId: owner.workspaceIds[1] },
        { ...current, paymentWriteWorkspaceId: undefined },
      ]) {
        const changed = await makeApp(config);
        try {
          expect((await callMcp(changed.app)).statusCode).toBe(401);
          expect(
            (await new Browser(changed.app, owner.refreshCookie).request('GET', pending.url))
              .statusCode,
          ).toBe(404);
          const code = await codeFor();
          expect(
            (await exchange(changed.app, code, verifier, billingOAuthParams, billingAuthorization))
              .statusCode,
          ).toBeGreaterThanOrEqual(400);
        } finally {
          await changed.app.close();
        }
      }
      expect(await ledger()).toEqual({ payments: [], credits: [] });
      await withPgClient((client) =>
        client.query(
          "INSERT INTO student_credit_events (id, student_id, event_type, quantity_delta) VALUES ($1, $2, 'credit_added', 3)",
          [randomUUID(), studentId],
        ),
      );
      const success = await confirm(pending.url, pending.csrf);
      expect(success.statusCode).toBe(200);
      expect(success.body).toContain('Credit balance when recorded</dt><dd>11');
    });

    it('rolls back a partial payment and credit write, then retries the same confirmation', async () => {
      const { access_token: token } = await connect();
      const recoverable = await preview(token);
      await withPgClient((client) =>
        client.query(
          'ALTER TABLE student_credit_events ADD CONSTRAINT fixture_reject_credit CHECK (quantity_delta <> 8)',
        ),
      );
      try {
        expect((await confirm(recoverable.url, recoverable.csrf)).statusCode).toBe(503);
        expect(await ledger()).toEqual({ payments: [], credits: [] });
      } finally {
        await withPgClient((client) =>
          client.query('ALTER TABLE student_credit_events DROP CONSTRAINT fixture_reject_credit'),
        );
      }
      const recorded = await confirm(recoverable.url, recoverable.csrf);
      expect(recorded.statusCode).toBe(200);
      expect(await ledger()).toMatchObject({
        payments: [expect.anything()],
        credits: [expect.objectContaining({ quantity_delta: 8 })],
      });
    });

    it('revalidates expiry, timezone, learner and grant, and serializes competing cash-only previews', async () => {
      const { access_token: token } = await connect();
      const expired = await preview(token);
      await withPgClient((client) =>
        client.query('UPDATE mcp_payment_previews SET expires_at = now() WHERE request_id = $1', [
          request.requestId,
        ]),
      );
      expect((await confirm(expired.url, expired.csrf)).statusCode).toBe(410);
      const cashOnly = await preview(token, { ...request, requestId: randomUUID(), credits: null });
      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_business_settings SET timezone = 'UTC' WHERE workspace_id = $1",
          [workspaceId],
        ),
      );
      expect((await confirm(cashOnly.url, cashOnly.csrf)).statusCode).toBe(409);
      await withPgClient((client) =>
        client.query(
          "UPDATE workspace_business_settings SET timezone = 'Asia/Ho_Chi_Minh' WHERE workspace_id = $1",
          [workspaceId],
        ),
      );
      await withPgClient((client) =>
        client.query('UPDATE students SET workspace_id = $2 WHERE id = $1', [
          studentId,
          owner.workspaceIds[1],
        ]),
      );
      expect((await confirm(cashOnly.url, cashOnly.csrf)).statusCode).toBe(404);
      await withPgClient(async (client) => {
        await client.query('UPDATE students SET workspace_id = $2 WHERE id = $1', [
          studentId,
          workspaceId,
        ]);
        await client.query("UPDATE workspace_memberships SET role = 'member' WHERE user_id = $1", [
          owner.userId,
        ]);
      });
      expect((await confirm(cashOnly.url, cashOnly.csrf)).statusCode).toBe(404);
      await withPgClient((client) =>
        client.query("UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1", [
          owner.userId,
        ]),
      );
      const revokeMe = await preview(token, { ...request, requestId: randomUUID() });
      await withPgClient((client) =>
        client.query('UPDATE mcp_oauth_grants SET revoked_at = now() WHERE user_id = $1', [
          owner.userId,
        ]),
      );
      expect((await confirm(revokeMe.url, revokeMe.csrf)).statusCode).toBe(404);
      expect(await ledger()).toEqual({ payments: [], credits: [] });
      const next = (await connect()).access_token;
      const fresh = await preview(next, { ...request, requestId: randomUUID(), credits: null });
      const duplicate = await preview(next, { ...request, requestId: randomUUID(), credits: null });
      const outcomes = await Promise.all([
        confirm(fresh.url, fresh.csrf),
        confirm(duplicate.url, duplicate.csrf),
      ]);
      expect(outcomes.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
      expect(outcomes.find(({ statusCode }) => statusCode === 200)?.body).toContain(
        'Credit balance when recorded</dt><dd>0',
      );
      expect(await ledger()).toMatchObject({ payments: [expect.anything()], credits: [] });
    });
  });

  it('uses a confidential v3 client while the shared CIMD client keeps teaching access', async () => {
    const sharedClient = {
      client_id: 'https://chatgpt.com/oauth/client.json',
      redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    };
    const app = await makeApp({
      ...oauthConfig,
      billingClient,
      fetch: async (input) => {
        if (String(input) !== sharedClient.client_id) return new Response(null, { status: 404 });
        return Response.json({
          client_id: sharedClient.client_id,
          redirect_uris: [sharedClient.redirect_uri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        });
      },
    });
    try {
      const user = await seedUser();
      const browser = new Browser(app.app, user.refreshCookie);
      const wrongRedirect = await browser.request(
        'GET',
        authorizeUrl({ ...billingOAuthParams, redirect_uri: billingClient.redirectUri + '/other' }),
      );
      expect(wrongRedirect.statusCode).toBe(400);

      const { callback } = await authorize(
        browser,
        undefined,
        issuer,
        resource,
        billingOAuthParams,
      );
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const missingAuth = await exchange(app.app, code, verifier, billingOAuthParams);
      expect(missingAuth.json().error).toBe('invalid_client');
      const invalidAuth = `Basic ${Buffer.from(`${billingClient.id}:incorrect`).toString('base64')}`;
      const wrongAuth = await exchange(app.app, code, verifier, billingOAuthParams, invalidAuth);
      expect(wrongAuth.json().error).toBe('invalid_client');
      const token = await exchange(
        app.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(token.statusCode).toBe(200);
      expect(token.json().scope).toBe('teaching_context.read');
      const missingRefreshAuth = await refresh(
        token.json().refresh_token,
        { client_id: billingClient.id },
        app.app,
      );
      expect(missingRefreshAuth.json().error).toBe('invalid_client');

      const sharedBrowser = new Browser(app.app, user.refreshCookie);
      const sharedTeaching = await authorize(
        sharedBrowser,
        undefined,
        issuer,
        resource,
        sharedClient,
      );
      expect(sharedTeaching.callback?.statusCode).toBe(303);
      const sharedCode = new URL(sharedTeaching.callback!.headers.location!).searchParams.get(
        'code',
      )!;
      const sharedToken = await exchange(app.app, sharedCode, verifier, sharedClient);
      expect(sharedToken.statusCode).toBe(200);
      expect(sharedToken.json().scope).toBe('teaching_context.read');
      const tools = await app.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${sharedToken.json().access_token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(tools.statusCode).toBe(200);
      expect(rpcBody(tools).result.tools.map(({ name }: { name: string }) => name)).toEqual([
        'find_student',
        'get_student_teaching_context',
        'get_profile',
        'get_student_teaching_snapshot',
        'list_student_lessons',
        'search_student_lessons',
        'get_student_lesson',
      ]);
      const sharedBilling = await authorize(sharedBrowser, undefined, issuer, resource, {
        ...sharedClient,
        scope: 'teaching_context.read billing.read',
      });
      expect(sharedBilling.consent.statusCode).toBe(403);
      expect(sharedBilling.callback).toBeUndefined();
    } finally {
      await app.app.close();
    }
  });

  it('keeps the workspace income report behind explicit active-learner consent', async () => {
    const owner = await seedUser(2, '00000000-0000-4000-8000-000000000001');
    const [workspaceId, otherWorkspaceId] = owner.workspaceIds;
    const pilot = await makeApp({ ...oauthConfig, billingClient, incomeReportEnabled: true });
    const disabled = await makeApp({ ...oauthConfig, billingClient });
    const teaching = 'teaching_context.read';
    const income = `${teaching} income_report.read`;
    const connect = (
      scope: string,
      approve = true,
      selectedWorkspace = workspaceId,
      browser = new Browser(pilot.app, owner.refreshCookie),
      approveBilling = true,
      approveTranscript = true,
    ) =>
      authorize(
        browser,
        selectedWorkspace,
        issuer,
        resource,
        { ...billingOAuthParams, scope },
        approveTranscript,
        approve,
        approveBilling,
      );
    const tokenFor = async (scope: string, selectedWorkspace = workspaceId, browser?: Browser) => {
      const { callback } = await connect(scope, true, selectedWorkspace, browser);
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const response = await exchange(
        pilot.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(response.statusCode).toBe(200);
      return response.json<{ access_token: string; refresh_token: string }>();
    };
    const rpc = (token: string, method: string, params?: object, app = pilot.app) =>
      app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });
    const report = (token: string, input: object = { month: '2026-12' }) =>
      rpc(token, 'tools/call', { name: 'get_workspace_income_report', arguments: input });
    try {
      const active = await insertStudent({ student: 'Pilot learner', workspaceId });
      const archived = await insertStudent({ student: 'Archived pilot learner', workspaceId });
      const unassigned = await insertStudent({ student: 'Legacy pilot learner' });
      const foreign = await insertStudent({
        student: 'Unrelated workspace learner',
        workspaceId: otherWorkspaceId,
      });
      await withPgClient(async (db) => {
        await db.query('UPDATE students SET archived_at = NOW() WHERE id = $1', [archived.id]);
        await db.query('UPDATE students SET workspace_id = NULL WHERE id = $1', [unassigned.id]);
        for (const [studentId, rowWorkspace, amount, currency] of [
          [active.id, workspaceId, 12000, 'USD'],
          [active.id, workspaceId, 5000, 'EUR'],
          [archived.id, workspaceId, 90000, 'CAD'],
          [unassigned.id, workspaceId, 90000, 'AUD'],
          [active.id, null, 90000, 'GBP'],
          [foreign.id, otherWorkspaceId, 90000, 'CHF'],
          [foreign.id, workspaceId, 90000, 'JPY'],
          [active.id, otherWorkspaceId, 90000, 'NZD'],
        ]) {
          await db.query(
            'INSERT INTO student_payment_records (id, student_id, workspace_id, amount_minor, currency, received_at) VALUES ($1, $2, $3, $4, $5, $6)',
            [randomUUID(), studentId, rowWorkspace, amount, currency, '2026-12-01'],
          );
        }
        for (const [studentId, rowWorkspace, days] of [
          [active.id, workspaceId, 1],
          [active.id, workspaceId, 2],
          [active.id, null, 3],
          [archived.id, workspaceId, 4],
          [unassigned.id, workspaceId, 5],
          [foreign.id, otherWorkspaceId, 6],
        ]) {
          await db.query(
            "INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, planned_charge) VALUES ($1, $2, $3, NOW() + $4 * interval '1 day', true)",
            [randomUUID(), studentId, rowWorkspace, days],
          );
        }
        await db.query(
          "INSERT INTO student_credit_events (id, student_id, workspace_id, event_type, quantity_delta) VALUES ($1, $2, $3, 'credit_added', 1), ($4, $2, NULL, 'credit_added', 5)",
          [randomUUID(), active.id, workspaceId, randomUUID()],
        );
      });
      const nonDefault = await authorize(
        new Browser(pilot.app, owner.refreshCookie),
        otherWorkspaceId,
        issuer,
        resource,
        { ...billingOAuthParams, scope: income },
      );
      expect(nonDefault.callback?.statusCode).toBe(403);
      expect(nonDefault.callback?.json().error).toBe('workspace_required');

      const denied = await connect(income, false);
      expect(denied.consent.body).toContain(
        'Archived learners and unassigned records are excluded',
      );
      expect(denied.callback?.statusCode).toBe(403);
      expect(denied.callback?.json().error).toBe('income_report_consent_required');

      const teachingToken = (await tokenFor(teaching)).access_token;
      const reconnectBrowser = new Browser(pilot.app, owner.refreshCookie);
      const billed = await tokenFor(`${teaching} billing.read`, workspaceId, reconnectBrowser);
      const billingToken = billed.access_token;
      for (const token of [teachingToken, billingToken]) {
        const result = rpcBody(await report(token)).result;
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toBeUndefined();
        expect(result._meta['mcp/www_authenticate'][0]).toContain('income_report.read');
      }
      expect((await rpc(teachingToken, 'tools/list', undefined, disabled.app)).body).not.toContain(
        'get_workspace_income_report',
      );
      expect((await rpc(teachingToken, 'tools/list')).body).toContain(
        'get_workspace_income_report',
      );
      const anonymous = await pilot.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });
      expect(anonymous.statusCode).toBe(200);
      expect(anonymous.body).not.toContain('get_workspace_income_report');
      const foreignToken = (await tokenFor(teaching, otherWorkspaceId)).access_token;
      expect((await rpc(foreignToken, 'tools/list')).body).not.toContain(
        'get_workspace_income_report',
      );

      // ChatGPT keeps previously granted scopes when reopening the tool's authorization challenge.
      const challenge = rpcBody(await report(billingToken)).result._meta['mcp/www_authenticate'][0];
      const challengedScopes = /scope="([^"]+)"/.exec(challenge)?.[1];
      expect(challengedScopes).toBe(income);
      const reconnectScopes = `billing.read ${challengedScopes}`;
      const deniedReport = await connect(reconnectScopes, false, workspaceId, reconnectBrowser);
      expect(deniedReport.consent.body).toContain('name="approveIncomeReport"');
      expect(deniedReport.consent.body).toContain('name="approveBilling"');
      expect(deniedReport.callback?.json().error).toBe('income_report_consent_required');
      const deniedBilling = await connect(
        reconnectScopes,
        true,
        workspaceId,
        reconnectBrowser,
        false,
      );
      expect(deniedBilling.callback?.json().error).toBe('billing_consent_required');
      const deniedTranscript = await connect(
        `${reconnectScopes} lesson_transcript.read`,
        true,
        workspaceId,
        reconnectBrowser,
        true,
        false,
      );
      expect(deniedTranscript.callback?.json().error).toBe('transcript_consent_required');
      const reconnectToken = (await tokenFor(reconnectScopes, workspaceId, reconnectBrowser))
        .access_token;
      expect(rpcBody(await report(reconnectToken)).result.structuredContent.scope).toBe(
        'active_assigned_learners',
      );
      expect(rpcBody(await report(billingToken)).result.structuredContent).toBeUndefined();
      const preservedBilling = rpcBody(
        await rpc(reconnectToken, 'tools/call', {
          name: 'get_student_billing',
          arguments: { studentId: active.id, receivedFrom: '2026-12-01' },
        }),
      ).result;
      expect(preservedBilling.structuredContent.payments).toHaveLength(2);
      const transcriptAndIncome = (
        await tokenFor(`${reconnectScopes} lesson_transcript.read`, workspaceId, reconnectBrowser)
      ).access_token;
      expect(rpcBody(await report(transcriptAndIncome)).result.structuredContent.scope).toBe(
        'active_assigned_learners',
      );
      const unsolicitedUpgrade = await refresh(
        billed.refresh_token,
        { client_id: billingClient.id, scope: reconnectScopes },
        pilot.app,
        billingAuthorization,
      );
      expect(unsolicitedUpgrade.statusCode).toBe(400);
      expect(unsolicitedUpgrade.json().error).toBe('invalid_scope');

      const { access_token: incomeToken, refresh_token: incomeRefresh } = await tokenFor(income);
      expect((await rpc(incomeToken, 'tools/list', undefined, disabled.app)).statusCode).toBe(401);
      const result = rpcBody(await report(incomeToken)).result.structuredContent;
      expect(result).toMatchObject({ scope: 'active_assigned_learners', month: '2026-12' });
      expect(result.infographicHtml).toContain('120,00 USD');
      expect(result.infographicHtml).toContain('50,00 EUR');
      expect(result.infographicHtml).toContain('Суммы могут отличаться от раздела Business.');
      expect(result.infographicHtml).not.toMatch(/CAD|AUD|GBP|CHF|JPY|NZD|Pilot learner/);
      expect(result.infographicHtml).not.toContain(active.id);
      expect(result.infographicHtml).toContain('<dt>Покрыто кредитами</dt><dd>1</dd>');
      expect(result.infographicHtml).toContain('<dt>Без покрытия</dt><dd>1</dd>');
      expect(
        rpcBody(await report(incomeToken, { month: '2026-12', workspaceId: otherWorkspaceId }))
          .result.isError,
      ).toBe(true);
      const perStudent = rpcBody(
        await rpc(incomeToken, 'tools/call', {
          name: 'get_student_billing',
          arguments: { studentId: active.id, receivedFrom: '2026-12-01' },
        }),
      ).result;
      expect(perStudent.isError).toBe(true);
      expect(perStudent.structuredContent).toBeUndefined();

      const narrowed = await refresh(
        incomeRefresh,
        { client_id: billingClient.id, scope: teaching },
        pilot.app,
        billingAuthorization,
      );
      expect(narrowed.statusCode).toBe(200);
      expect(
        rpcBody(await report(narrowed.json().access_token)).result.structuredContent,
      ).toBeUndefined();
      await withPgClient((db) =>
        db.query(
          "UPDATE workspace_memberships SET role = 'admin' WHERE user_id = $1 AND workspace_id = $2",
          [owner.userId, workspaceId],
        ),
      );
      expect((await report(incomeToken)).statusCode).toBe(401);
      expect((await report(reconnectToken)).statusCode).toBe(401);
      expect((await report(transcriptAndIncome)).statusCode).toBe(401);
    } finally {
      await pilot.app.close();
      await disabled.app.close();
    }
  });

  it('requires explicit billing consent and workspace ownership, and honors narrowed tokens', async () => {
    const owner = await seedUser(2, '00000000-0000-4000-8000-000000000001');
    const [workspaceId, foreignWorkspaceId] = owner.workspaceIds;
    const billingApp = await makeApp({ ...oauthConfig, billingClient });
    const teachingScope = 'teaching_context.read';
    const scope = `${teachingScope} billing.read`;
    const browser = new Browser(billingApp.app, owner.refreshCookie);
    const connect = (requested: string, session = browser) =>
      authorize(session, workspaceId, issuer, resource, {
        ...billingOAuthParams,
        scope: requested,
      });
    const tokensFor = async (consent: Awaited<ReturnType<typeof connect>>) => {
      expect(consent.callback?.statusCode).toBe(303);
      const code = new URL(consent.callback!.headers.location!).searchParams.get('code')!;
      const token = await exchange(
        billingApp.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(token.statusCode, token.body).toBe(200);
      return token.json<{ access_token: string; refresh_token: string }>();
    };
    const rpc = (
      token: string | undefined,
      method: string,
      params?: Record<string, unknown>,
      app = billingApp.app,
    ) =>
      app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      });
    const tool = (token: string, studentId: string) =>
      rpc(token, 'tools/call', {
        name: 'get_student_billing',
        arguments: { studentId, receivedFrom: '2026-12-01' },
      });
    try {
      const student = await insertStudent({ student: 'Fixture learner', workspaceId });
      const foreign = await insertStudent({
        student: 'Other workspace learner',
        workspaceId: foreignWorkspaceId,
      });
      const unowned = await insertStudent({ student: 'Learner without workspace ownership' });
      const paymentId = '12345678-1234-4abc-8def-1234567890ab';
      await withPgClient(async (db) => {
        await db.query(
          `INSERT INTO student_payment_records
             (id, student_id, workspace_id, amount_minor, currency, received_at, note, external_url, voided_at)
           VALUES ($1, $2, $3, 800000, 'RUB', '2026-12-02', 'not shared', 'https://example.test/private', NULL),
                  ($4, $2, $3, 100, 'RUB', '2026-11-30', NULL, NULL, NULL),
                  ($5, $2, $3, 100, 'RUB', '2026-12-03', NULL, NULL, now()),
                  ($6, $2, NULL, 200, 'RUB', '2026-12-03', NULL, NULL, NULL),
                  ($7, $2, $8, 300, 'RUB', '2026-12-03', NULL, NULL, NULL)`,
          [
            paymentId,
            student.id,
            workspaceId,
            randomUUID(),
            randomUUID(),
            randomUUID(),
            randomUUID(),
            foreignWorkspaceId,
          ],
        );
        await db.query(
          `INSERT INTO student_credit_events (id, student_id, workspace_id, event_type, quantity_delta)
           VALUES ($1, $2, $3, 'credit_adjusted', 3),
                  ($4, $2, NULL, 'credit_adjusted', 8),
                  ($5, $2, $6, 'credit_adjusted', 9)`,
          [randomUUID(), student.id, workspaceId, randomUUID(), randomUUID(), foreignWorkspaceId],
        );
      });
      const teaching = await connect(teachingScope);
      expect(teaching.consent.body).not.toContain('recorded student payments');
      const { access_token: teachingToken, refresh_token: teachingRefresh } =
        await tokensFor(teaching);
      const unsolicitedUpgrade = await refresh(
        teachingRefresh,
        { client_id: billingClient.id, scope },
        billingApp.app,
        billingAuthorization,
      );
      expect(unsolicitedUpgrade.json().error).toBe('invalid_scope');
      const disabledTools = await rpc(undefined, 'tools/list', undefined, testApp.app);
      expect(disabledTools.statusCode).toBe(200);
      expect(disabledTools.body).not.toContain('get_student_billing');
      expect((await rpc(teachingToken, 'tools/list')).body).toContain('get_student_billing');
      const denied = rpcBody(await tool(teachingToken, student.id)).result;
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toBeUndefined();
      const auth = denied._meta['mcp/www_authenticate'][0] as string;
      expect(auth).toContain('insufficient_scope');
      expect(auth).toContain(`scope="${scope}"`);
      expect(auth).toContain('error_description=');
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(auth)?.[1];
      expect(metadataUrl).toBeTruthy();
      const metadata = new URL(metadataUrl!);
      const response = await billingApp.app.inject(metadata.pathname + metadata.search);
      expect(response.json().scopes_supported).toEqual([teachingScope, 'billing.read']);
      const disabledMetadata = await testApp.app.inject(metadata.pathname + metadata.search);
      expect(disabledMetadata.json().scopes_supported).toEqual([teachingScope]);

      const billing = await connect(scope);
      expect(billing.consent.body).toContain('recorded student payments and credit balances');
      const { access_token: token, refresh_token: refreshToken } = await tokensFor(billing);
      expect((await rpc(token, 'tools/list')).body).toContain('get_student_billing');
      const billingResult = rpcBody(await tool(token, student.id)).result.structuredContent;
      expect(billingResult).toEqual({
        remainingCredits: 3,
        payments: [{ paymentId, amountMinor: 800000, currency: 'RUB', occurredOn: '2026-12-02' }],
        hasMore: false,
      });
      expect(rpcBody(await tool(token, foreign.id)).result.isError).toBe(true);
      const missingOwnership = rpcBody(await tool(token, unowned.id)).result;
      expect(missingOwnership.isError).toBe(true);
      expect(missingOwnership.structuredContent).toBeUndefined();

      const profileParams = { name: 'get_profile', arguments: {} };
      const profile = rpcBody(await rpc(token, 'tools/call', profileParams)).result;
      expect(profile.isError).toBe(false);
      const oldProfile = rpcBody(await rpc(teachingToken, 'tools/call', profileParams)).result;
      expect(oldProfile.structuredContent).toEqual(profile.structuredContent);

      const narrowed = await refresh(
        refreshToken,
        { client_id: billingClient.id, scope: teachingScope },
        billingApp.app,
        billingAuthorization,
      );
      expect(narrowed.statusCode).toBe(200);
      expect(narrowed.json().scope).toBe(teachingScope);
      const narrowedToken = narrowed.json<{ access_token: string }>().access_token;
      const narrowedProfile = await rpc(narrowedToken, 'tools/call', profileParams);
      expect(narrowedProfile.statusCode).toBe(200);
      expect(rpcBody(narrowedProfile).result.structuredContent).toEqual(profile.structuredContent);
      const narrowedTeaching = await rpc(narrowedToken, 'tools/call', {
        name: 'find_student',
        arguments: { name: 'Fixture learner' },
      });
      expect(rpcBody(narrowedTeaching).result.structuredContent).toMatchObject({
        status: 'single',
        candidates: [{ studentId: student.id }],
      });
      const narrowedBilling = await tool(narrowedToken, student.id);
      expect(narrowedBilling.statusCode).toBe(200);
      expect(rpcBody(narrowedBilling).result).toMatchObject({ isError: true });
      expect(rpcBody(narrowedBilling).result.structuredContent).toBeUndefined();
      expect(rpcBody(narrowedBilling).result._meta['mcp/www_authenticate'][0]).toContain(
        'insufficient_scope',
      );

      await withPgClient(async (db) =>
        db.query("UPDATE workspace_memberships SET role = 'member' WHERE user_id = $1", [
          owner.userId,
        ]),
      );
      expect((await tool(token, student.id)).statusCode).toBe(401);
      expect(
        (await connect(scope, new Browser(billingApp.app, owner.refreshCookie))).consent.statusCode,
      ).toBe(403);
      expect((await rpc(teachingToken, 'tools/list')).statusCode).toBe(200);
    } finally {
      await billingApp.app.close();
    }
  });

  it('keeps MCP profile identity across grants, refresh, metadata changes and membership recreation', async () => {
    const user = await seedUser(2);
    const issueWorkspace = async (workspaceId: string) => {
      const { callback } = await authorize(
        new Browser(testApp.app, user.refreshCookie),
        workspaceId,
      );
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const response = await exchange(testApp.app, code);
      expect(response.statusCode).toBe(200);
      return response.json() as { access_token: string; refresh_token: string };
    };
    const first = await issueWorkspace(user.workspaceIds[0]!);
    const profile = await readProfile(first.access_token);
    expect(profile.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect([user.userId, ...user.workspaceIds]).not.toContain(profile.id);
    expect(profile.nickname).toBe(`${user.userId}@example.test — Workspace 1`);
    expect((await readProfile(first.access_token)).id).toBe(profile.id);
    const rotated = await refresh(first.refresh_token);
    expect(rotated.statusCode).toBe(200);
    expect((await readProfile(rotated.json().access_token)).id).toBe(profile.id);
    const reconnected = await issueWorkspace(user.workspaceIds[0]!);
    expect((await readProfile(reconnected.access_token)).id).toBe(profile.id);
    expect(
      (await readProfile((await issueWorkspace(user.workspaceIds[1]!)).access_token)).id,
    ).not.toBe(profile.id);
    const other = await seedUser();
    await withPgClient(async (db) =>
      db.query(
        "INSERT INTO workspace_memberships (user_id, workspace_id, role) VALUES ($1, $2, 'member')",
        [other.userId, user.workspaceIds[0]],
      ),
    );
    const { callback } = await authorize(
      new Browser(testApp.app, other.refreshCookie),
      user.workspaceIds[0],
    );
    const otherToken = (
      await exchange(testApp.app, new URL(callback!.headers.location!).searchParams.get('code')!)
    ).json().access_token;
    expect((await readProfile(otherToken)).id).not.toBe(profile.id);

    await withPgClient(async (db) => {
      await db.query('UPDATE users SET email = $2 WHERE id = $1', [
        user.userId,
        'renamed@example.test',
      ]);
      await db.query('UPDATE workspaces SET name = $2 WHERE id = $1', [
        user.workspaceIds[0],
        'Renamed workspace',
      ]);
    });
    expect(await readProfile(reconnected.access_token)).toEqual({
      id: profile.id,
      email: 'renamed@example.test',
      nickname: 'renamed@example.test — Renamed workspace',
    });
    await withPgClient(async (db) =>
      db.query('DELETE FROM workspace_memberships WHERE user_id = $1 AND workspace_id = $2', [
        user.userId,
        user.workspaceIds[0],
      ]),
    );
    expect((await callProfile(reconnected.access_token)).statusCode).toBe(401);
    expect((await refresh(rotated.json().refresh_token)).statusCode).toBe(400);
    await withPgClient(async (db) => {
      const stored = await db.query(
        'SELECT id FROM mcp_profile_identities WHERE user_id = $1 AND workspace_id = $2',
        [user.userId, user.workspaceIds[0]],
      );
      expect(stored.rows).toEqual([{ id: profile.id }]);
      await db.query(
        "INSERT INTO workspace_memberships (user_id, workspace_id, role) VALUES ($1, $2, 'owner')",
        [user.userId, user.workspaceIds[0]],
      );
    });
    const restored = await issueWorkspace(user.workspaceIds[0]!);
    expect((await readProfile(restored.access_token)).id).toBe(profile.id);
    await withPgClient(async (db) =>
      db.query('UPDATE users SET is_active = FALSE WHERE id = $1', [user.userId]),
    );
    expect((await callProfile(restored.access_token)).statusCode).toBe(401);
  });

  it('provisions one immutable MCP identity under concurrent grant binding and rolls back on failure', async () => {
    const user = await seedUser(2);
    const grant = (id: string, workspaceId = user.workspaceIds[0]!): BoundOAuthGrant => ({
      id,
      userId: user.userId,
      workspaceId,
      clientId,
      resource,
      scope: 'teaching_context.read',
    });
    const grants = Array.from({ length: 8 }, () => grant(randomUUID()));
    expect(await Promise.all(grants.map((bound) => bindOAuthGrant(bound, 3600)))).toEqual(
      Array(8).fill(true),
    );
    const profiles = await Promise.all(grants.map(getMcpProfile));
    expect(new Set(profiles.map((profile) => profile?.id)).size).toBe(1);
    expect(profiles[0]?.id).toBeTruthy();
    const duplicate = grant(randomUUID());
    expect(
      (await Promise.all(Array.from({ length: 4 }, () => bindOAuthGrant(duplicate, 3600)))).filter(
        Boolean,
      ),
    ).toHaveLength(1);
    expect((await getMcpProfile(duplicate))?.id).toBe(profiles[0]!.id);
    const failed = grant(randomUUID(), user.workspaceIds[1]);
    await withPgClient(async (db) => {
      expect((await db.query('SELECT id FROM mcp_profile_identities')).rows).toEqual([
        { id: profiles[0]!.id },
      ]);
      // Force a real provisioning constraint failure after the grant INSERT.
      await db.query(
        `ALTER TABLE mcp_profile_identities ALTER COLUMN id SET DEFAULT '${profiles[0]!.id}'::uuid`,
      );
    });
    try {
      await expect(bindOAuthGrant(failed, 3600)).rejects.toMatchObject({ code: '23505' });
      await withPgClient(async (db) => {
        expect(
          (await db.query('SELECT id FROM mcp_oauth_grants WHERE id = $1', [failed.id])).rows,
        ).toEqual([]);
      });
    } finally {
      await withPgClient(async (db) =>
        db.query(
          'ALTER TABLE mcp_profile_identities ALTER COLUMN id SET DEFAULT gen_random_uuid()',
        ),
      );
    }
    await withPgClient(async (db) =>
      db.query('DELETE FROM workspace_memberships WHERE user_id = $1', [user.userId]),
    );
    expect(await bindOAuthGrant(grant(randomUUID()), 3600)).toBe(false);
    expect(await getMcpProfile(grants[0]!)).toBeNull();
  });

  it('fails closed for missing MCP profile identity without writing or accepting account selectors', async () => {
    const user = await seedUser();
    const token = (await issue(new Browser(testApp.app, user.refreshCookie))).access_token;
    await withPgClient(async (db) => db.query('DELETE FROM mcp_profile_identities'));
    const missing = rpcBody(await callProfile(token)).result;
    expect(missing.isError).toBe(true);
    expect(missing.structuredContent).toBeUndefined();
    expect(missing.content).toEqual([{ type: 'text', text: 'Profile identity unavailable.' }]);
    await withPgClient(async (db) =>
      expect((await db.query('SELECT id FROM mcp_profile_identities')).rows).toEqual([]),
    );
    expect(rpcBody(await callProfile(token, { userId: user.userId })).result.isError).toBe(true);
    const anonymous = rpcBody(await callProfile()).result;
    expect(anonymous.isError).toBe(true);
    expect(anonymous.structuredContent).toBeUndefined();
    expect(anonymous._meta['mcp/www_authenticate'][0]).toContain(canonicalResourceMetadataUrl);
    for (const credential of [user.restToken, 'invalid']) {
      const denied = await callProfile(credential);
      expect(denied.statusCode).toBe(401);
      expect(denied.headers['www-authenticate']).toContain('scope="teaching_context.read"');
    }
  });

  it.each(['expired', 'missing', 'replaced authorization'] as const)(
    'refreshes a matching stored token after its browser session is %s',
    async (sessionState) => {
      const user = await seedUser();
      const browser = new Browser(testApp.app, user.refreshCookie);
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      try {
        const issued = await issue(browser);
        const profile = await readProfile(issued.access_token);
        const adapter = new McpOAuthAdapter('RefreshToken');
        const stored = await adapter.find(issued.refresh_token);
        expect(!!stored).toBe(true);
        expect(stored?.jti === issued.refresh_token).toBe(true);
        const issuedDiagnostic = info.mock.calls
          .map((call) => call[1])
          .find(
            (fields) => fields?.event === 'mcp_oauth_diagnostic' && fields?.operation === 'token',
          );
        await withPgClient(async (client) => {
          const result = await client.query<{ matches: boolean; plaintext_absent: boolean }>(
            `SELECT id_hash = $1 AS matches, NOT (payload ? 'jti') AS plaintext_absent
             FROM mcp_oauth_artifacts WHERE kind = 'RefreshToken' AND grant_id = $2`,
            [createHash('sha256').update(issued.refresh_token).digest('hex'), stored!.grantId],
          );
          expect(result.rows).toEqual([{ matches: true, plaintext_absent: true }]);
          if (sessionState === 'expired') {
            await client.query(
              "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'Session' AND uid = $1",
              [stored!.sessionUid],
            );
          } else if (sessionState === 'missing') {
            await client.query(
              "DELETE FROM mcp_oauth_artifacts WHERE kind = 'Session' AND uid = $1",
              [stored!.sessionUid],
            );
          }
        });
        if (sessionState === 'replaced authorization') await issue(browser);
        // The same issued value still resolves through the real PostgreSQL adapter.
        expect(!!(await adapter.find(issued.refresh_token))).toBe(true);
        const response = await refresh(issued.refresh_token);
        const diagnostic = [...info.mock.calls, ...warn.mock.calls]
          .map((call) => call[1])
          .find(
            (fields) =>
              fields?.event === 'mcp_oauth_diagnostic' && fields?.grantType === 'refresh_token',
          );
        expect(diagnostic?.grantRef === issuedDiagnostic?.grantRef).toBe(true);
        expect(response.statusCode).toBe(200);
        expect(diagnostic).toMatchObject({
          refreshConsumed: true,
          refreshSaved: true,
          refreshRotated: true,
          familyRevoked: false,
        });
        expect(
          (await verifyMcpOAuthCredential(
            testApp.provider,
            response.json().access_token,
            oauthConfig,
          )) !== null,
        ).toBe(true);
        expect((await readProfile(response.json().access_token)).id === profile.id).toBe(true);
        await withPgClient(async (client) => {
          const identities = await client.query('SELECT id FROM mcp_profile_identities');
          expect(identities.rows).toEqual([{ id: profile.id }]);
        });
        const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
        for (const secret of [
          issued.access_token,
          issued.refresh_token,
          response.json().access_token,
          response.json().refresh_token,
        ]) {
          expect(logs.includes(secret)).toBe(false);
        }
      } finally {
        info.mockRestore();
        warn.mockRestore();
      }
    },
  );

  it.each([
    'revoked grant',
    'expired grant',
    'expired refresh',
    'removed membership',
    'inactive user',
  ] as const)('rejects refresh with %s after the browser session ends', async (invalidState) => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const stored = await new McpOAuthAdapter('RefreshToken').find(issued.refresh_token);
    await withPgClient(async (client) => {
      await client.query("DELETE FROM mcp_oauth_artifacts WHERE kind = 'Session' AND uid = $1", [
        stored!.sessionUid,
      ]);
      switch (invalidState) {
        case 'revoked grant':
          await client.query('UPDATE mcp_oauth_grants SET revoked_at = NOW() WHERE id = $1', [
            stored!.grantId,
          ]);
          break;
        case 'expired grant':
          await client.query(
            "UPDATE mcp_oauth_grants SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1",
            [stored!.grantId],
          );
          break;
        case 'expired refresh':
          await client.query(
            "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'RefreshToken' AND grant_id = $1",
            [stored!.grantId],
          );
          break;
        case 'removed membership':
          await client.query('DELETE FROM workspace_memberships WHERE user_id = $1', [user.userId]);
          break;
        case 'inactive user':
          await client.query('UPDATE users SET is_active = FALSE WHERE id = $1', [user.userId]);
          break;
      }
    });
    const response = await refresh(issued.refresh_token);
    expect(response.statusCode >= 400 && response.statusCode < 500).toBe(true);
    expect(response.json().access_token === undefined).toBe(true);
    expect((await callProfile(issued.access_token)).statusCode).toBe(
      invalidState === 'expired refresh' ? 200 : 401,
    );
  });

  it('distinguishes unknown credentials from a matching legacy token rejected by session binding', async () => {
    const user = await seedUser();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    try {
      const issued = await issue(new Browser(testApp.app, user.refreshCookie));
      const token = await testApp.provider.RefreshToken.find(issued.refresh_token);
      expect(!!token).toBe(true);
      // Recreate the persisted binding on credentials issued before the correction.
      token!.expiresWithSession = true;
      await token!.save();
      await withPgClient(async (client) => {
        await client.query(
          "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'Session' AND uid = $1",
          [token!.sessionUid],
        );
      });
      const stored = await new McpOAuthAdapter('RefreshToken').find(issued.refresh_token);
      expect(!!stored && stored.jti === issued.refresh_token && !stored.consumed).toBe(true);
      expect((await refresh(issued.refresh_token)).statusCode).toBe(400);
      const known = warn.mock.calls
        .map((call) => call[1])
        .find(
          (fields) =>
            fields?.event === 'mcp_oauth_diagnostic' && fields?.grantType === 'refresh_token',
        );
      expect(known).toMatchObject({
        oauthError: 'invalid_grant',
        reason: 'refresh_not_found',
        refreshConsumed: false,
        refreshSaved: false,
        refreshRotated: false,
        familyRevoked: false,
      });
      const issuedDiagnostic = info.mock.calls
        .map((call) => call[1])
        .find(
          (fields) => fields?.event === 'mcp_oauth_diagnostic' && fields?.operation === 'token',
        );
      expect(!!known?.grantRef && known.grantRef === issuedDiagnostic?.grantRef).toBe(true);
      warn.mockClear();
      const unknown = randomUUID();
      expect((await refresh(unknown)).statusCode).toBe(400);
      const missed = warn.mock.calls
        .map((call) => call[1])
        .find((fields) => fields?.event === 'mcp_oauth_diagnostic');
      expect(missed).toMatchObject({
        oauthError: 'invalid_grant',
        reason: 'refresh_not_found',
        refreshConsumed: false,
        refreshSaved: false,
        familyRevoked: false,
      });
      expect(missed?.grantRef === undefined).toBe(true);
      expect(!!(await new McpOAuthAdapter('RefreshToken').find(issued.refresh_token))).toBe(true);
      const logs = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      for (const secret of [issued.access_token, issued.refresh_token, unknown])
        expect(logs.includes(secret)).toBe(false);
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('logs sanitized, correlated code/refresh outcomes, replay revocation and new authorization', async () => {
    const user = await seedUser();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    try {
      const browser = new Browser(testApp.app, user.refreshCookie);
      const { callback } = await authorize(browser);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const issued = (await exchange(testApp.app, code)).json();
      const rotated = await refresh(issued.refresh_token);
      expect(rotated.statusCode).toBe(200);
      expect((await refresh(issued.refresh_token)).statusCode).toBe(400);
      expect((await refresh(rotated.json().refresh_token)).statusCode).toBe(400);
      const next = await authorize(browser);
      const nextCode = new URL(next.callback!.headers.location!).searchParams.get('code')!;
      const wrongPkce = await exchange(testApp.app, nextCode, 'b'.repeat(43));
      expect(wrongPkce.statusCode).toBe(400);
      // Authorization codes are consumed before later validation; use a fresh one.
      const third = await authorize(browser);
      const thirdCode = new URL(third.callback!.headers.location!).searchParams.get('code')!;
      expect((await exchange(testApp.app, thirdCode, verifier, { resource: '' })).statusCode).toBe(
        400,
      );
      const fourth = await authorize(browser);
      const fourthCode = new URL(fourth.callback!.headers.location!).searchParams.get('code')!;
      expect(
        (
          await exchange(testApp.app, fourthCode, verifier, {
            resource: 'https://sensitive.test/private',
          })
        ).statusCode,
      ).toBe(400);

      const fields = [...info.mock.calls, ...warn.mock.calls].map((call) => call[1]);
      const events = fields.filter((field) => field?.event === 'mcp_oauth_diagnostic');
      const tokens = events.filter((field) => field?.operation === 'token');
      expect(tokens).toHaveLength(7);
      expect(tokens).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            grantType: 'authorization_code',
            status: 200,
            resourceState: 'expected',
          }),
          expect.objectContaining({
            grantType: 'refresh_token',
            status: 200,
            refreshConsumed: true,
            refreshSaved: true,
            refreshRotated: true,
          }),
          expect.objectContaining({
            oauthError: 'invalid_grant',
            reason: 'refresh_replayed',
            familyRevoked: true,
          }),
          expect.objectContaining({ oauthError: 'invalid_grant', reason: 'refresh_not_found' }),
          expect.objectContaining({
            oauthError: 'invalid_grant',
            reason: 'pkce_verification_failed',
          }),
          expect.objectContaining({ oauthError: 'invalid_target', resourceState: 'absent' }),
          expect.objectContaining({ oauthError: 'invalid_target', resourceState: 'unexpected' }),
        ]),
      );
      const family = tokens.find((field) => field?.refreshRotated)?.grantRef;
      expect(family).toMatch(/^[a-f0-9]{24}$/);
      expect(tokens.find((field) => field?.reason === 'refresh_replayed')?.grantRef).toBe(family);
      expect(events.filter((field) => field?.operation === 'authorization')).toHaveLength(4);
      for (const event of events) {
        expect(event?.requestId).toMatch(/^[a-f0-9-]{36}$/);
        expect(event?.timestamp).toMatch(/^\d{4}-\d\d-\d\dT/);
        expect(event?.durationMs).toBeGreaterThanOrEqual(0);
        expect(event?.clientClass).toBe('other');
      }
      expect(new Set(events.map((event) => event?.requestId)).size).toBe(events.length);
      const serialized = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      for (const secret of [
        code,
        nextCode,
        thirdCode,
        fourthCode,
        issued.access_token,
        issued.refresh_token,
        rotated.json().access_token,
        rotated.json().refresh_token,
        user.restToken,
        user.refreshCookie,
        user.userId,
        ...user.workspaceIds,
        'https://sensitive.test/private',
        verifier,
        'b'.repeat(43),
      ]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('logs early protocol rejections and server failures without request or exception contents', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    const secret = 'private-credential-header-cookie-body-student-data';
    let find: ReturnType<typeof vi.spyOn> | undefined;
    try {
      const post = (payload: string, contentType = 'application/x-www-form-urlencoded') =>
        testApp.app.inject({
          method: 'POST',
          url: '/oauth/token',
          headers: {
            'content-type': contentType,
            cookie: `private=${secret}`,
            'x-private': secret,
          },
          payload,
        });
      expect((await post(`client_id=${clientId}&refresh_token=${secret}`)).statusCode).toBe(400);
      expect(
        (
          await post(
            `grant_type=refresh_token&grant_type=authorization_code&client_id=${clientId}&refresh_token=${secret}`,
          )
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await post(
            new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: secret,
              refresh_token: secret,
            }).toString(),
          )
        ).statusCode,
      ).toBe(401);
      expect((await post(secret, 'application/json')).statusCode).toBe(400);
      find = vi
        .spyOn(testApp.provider.RefreshToken, 'find')
        .mockRejectedValueOnce(new Error(secret));
      expect((await refresh(secret)).statusCode).toBe(500);
      const rejected = warn.mock.calls
        .map((call) => call[1])
        .filter((field) => field?.event === 'mcp_oauth_diagnostic');
      expect(rejected).toHaveLength(5);
      expect(rejected).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: 400,
            oauthError: 'invalid_request',
            reason: 'grant_type_missing',
          }),
          expect.objectContaining({
            status: 400,
            oauthError: 'invalid_request',
            reason: 'duplicate_grant_type',
          }),
          expect.objectContaining({ status: 401, oauthError: 'invalid_client' }),
          expect.objectContaining({
            status: 400,
            oauthError: 'invalid_request',
            reason: 'unsupported_content_type',
            resourceState: 'unavailable',
          }),
          expect.objectContaining({
            status: 500,
            oauthError: 'server_error',
            reason: 'server_failure',
          }),
        ]),
      );
      expect(
        JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]),
      ).not.toContain(secret);
    } finally {
      find?.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it('logs provider-supported endpoint aliases without changing their OAuth responses', async () => {
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    try {
      for (const path of [
        '/token',
        '/TOKEN',
        '/token/',
        '/TOKEN/',
        '/token/revocation',
        '/TOKEN/REVOCATION',
        '/token/revocation/',
      ]) {
        const before = warn.mock.calls.length;
        const response = await testApp.app.inject({
          method: 'POST',
          url: `/oauth${path}`,
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: '',
        });
        expect(response.statusCode).toBe(400);
        expect(response.json().error).toBe('invalid_request');
        const events = warn.mock.calls.slice(before).map((call) => call[1]);
        expect(events).toEqual([
          expect.objectContaining({
            event: 'mcp_oauth_diagnostic',
            status: 400,
            oauthError: 'invalid_request',
            operation: path.toLowerCase().includes('revocation') ? 'revocation' : 'token',
          }),
        ]);
      }
      for (const path of ['/auth', '/AUTH', '/auth/']) {
        const before = warn.mock.calls.length;
        const response = await testApp.app.inject({ method: 'GET', url: `/oauth${path}` });
        expect(response.statusCode).toBe(400);
        expect(warn.mock.calls.slice(before).map((call) => call[1])).toEqual([
          expect.objectContaining({
            event: 'mcp_oauth_diagnostic',
            operation: 'authorization',
            status: 400,
          }),
        ]);
      }
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it('preserves server-failure diagnostics when session persistence fails again during cleanup', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    await issue(browser);
    const secret = 'session-persistence-private-credential-student-payload';
    const save = vi
      .spyOn(testApp.provider.Session.adapter, 'upsert')
      .mockRejectedValue(new Error(secret));
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    const error = vi.spyOn(logger, 'error');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await browser.request('GET', authorizeUrl());
      expect(response.statusCode).toBe(500);
      expect(save.mock.calls.length).toBeGreaterThanOrEqual(2);
      const events = warn.mock.calls
        .map((call) => call[1])
        .filter((fields) => fields?.event === 'mcp_oauth_diagnostic');
      expect(events).toEqual([
        expect.objectContaining({
          operation: 'authorization',
          status: 500,
          oauthError: 'server_error',
          reason: 'server_failure',
        }),
      ]);
      expect(
        JSON.stringify([...info.mock.calls, ...warn.mock.calls, ...error.mock.calls]),
      ).not.toContain(secret);
      expect(error).toHaveBeenCalledWith('MCP OAuth provider request failed', {
        event: 'mcp_oauth_provider_error',
        oauthError: 'server_error',
        reason: 'server_failure',
      });
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
      stderr.mockRestore();
    }
  });

  it('authorizes an existing user with one workspace and exchanges a single-use PKCE code', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const { consent, callback } = await authorize(browser);
    expect(consent.body).toContain('Workspace 1');
    expect(callback?.statusCode).toBe(303);
    const callbackUrl = new URL(callback!.headers.location!);
    expect(callbackUrl.searchParams.get('iss')).toBe(issuer);
    const code = callbackUrl.searchParams.get('code')!;
    const tokenResponse = await exchange(testApp.app, code);
    expect(tokenResponse.statusCode).toBe(200);
    const issued = tokenResponse.json();
    expect(issued.refresh_token).toBeTypeOf('string');
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toMatchObject({ userId: user.userId, workspaceId: user.workspaceIds[0] });
    expect((await exchange(testApp.app, code)).statusCode).toBe(400);
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    expect(
      (
        await testApp.app.inject({
          method: 'GET',
          url: '/rest-protected',
          headers: { authorization: `Bearer ${issued.access_token}` },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      await verifyMcpOAuthCredential(testApp.provider, user.restToken, oauthConfig),
    ).toBeNull();
  });

  it('requires exact redirect, PKCE S256, resource, and read scope', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const invalidRedirect = await browser.request(
      'GET',
      authorizeUrl({ redirect_uri: 'http://127.0.0.1:3000/other' }),
    );
    expect(invalidRedirect.statusCode).toBe(400);
    for (const overrides of [
      { code_challenge_method: 'plain' },
      { resource: 'http://127.0.0.1:3000/api/other' },
      { scope: 'teaching_context.write' },
      { scope: 'openid teaching_context.read' },
    ] as Record<string, string>[]) {
      const response = await browser.request('GET', authorizeUrl(overrides));
      const outcome = await follow(browser, response);
      const rejected =
        outcome.statusCode === 403 ||
        (outcome.statusCode >= 300 &&
          outcome.statusCode < 400 &&
          !!new URL(outcome.headers.location!, redirectUri).searchParams.get('error'));
      expect(rejected).toBe(true);
    }
    const { callback } = await authorize(browser);
    const code = new URL(callback!.headers.location!).searchParams.get('code')!;
    expect((await exchange(testApp.app, code, 'b'.repeat(43))).statusCode).toBe(400);

    const withoutPkce = new URL(authorizeUrl());
    withoutPkce.searchParams.delete('code_challenge');
    const rejected = await browser.request('GET', withoutPkce.toString());
    expect(new URL(rejected.headers.location!, redirectUri).searchParams.get('error')).toBeTruthy();

    const next = await authorize(browser);
    const nextCode = new URL(next.callback!.headers.location!).searchParams.get('code')!;
    expect(
      (
        await exchange(testApp.app, nextCode, verifier, {
          redirect_uri: 'http://127.0.0.1:3000/other',
        })
      ).statusCode,
    ).toBe(400);

    const noResource = await authorize(browser);
    const noResourceCode = new URL(noResource.callback!.headers.location!).searchParams.get(
      'code',
    )!;
    expect(
      (await exchange(testApp.app, noResourceCode, verifier, { resource: '' })).statusCode,
    ).toBe(400);
  });

  it('denies zero memberships and requires an explicit choice for multiple workspaces', async () => {
    const zero = await seedUser(0);
    const denied = await authorize(new Browser(testApp.app, zero.refreshCookie));
    expect(denied.consent.statusCode).toBe(403);
    const many = await seedUser(2);
    const browser = new Browser(testApp.app, many.refreshCookie);
    const { consent, callback } = await authorize(browser);
    expect(consent.body).toContain('Choose a workspace');
    expect(callback?.statusCode).toBe(403);
    const selected = await authorize(browser, many.workspaceIds[1]);
    const code = new URL(selected.callback!.headers.location!).searchParams.get('code')!;
    const issued = (await exchange(testApp.app, code)).json();
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toMatchObject({ userId: many.userId, workspaceId: many.workspaceIds[1] });
  });

  it('rotates refresh tokens and rejects replay', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const next = await refresh(issued.refresh_token);
    expect(next.statusCode).toBe(200);
    expect(next.json().refresh_token).not.toBe(issued.refresh_token);
    expect(
      await verifyMcpOAuthCredential(testApp.provider, next.json().access_token, oauthConfig),
    ).toMatchObject({ userId: user.userId });
    expect((await refresh(issued.refresh_token)).statusCode).toBe(400);
    expect((await refresh(next.json().refresh_token)).statusCode).toBe(400);
    expect(
      await verifyMcpOAuthCredential(testApp.provider, next.json().access_token, oauthConfig),
    ).toBeNull();
    const grants = await withPgClient(async (client) =>
      client.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM mcp_oauth_grants'),
    );
    expect(grants.rows[0]?.revoked_at).not.toBeNull();
  });

  it('revokes a bound grant and rejects expired access tokens', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const grant = await verifyMcpOAuthCredential(
      testApp.provider,
      issued.access_token,
      oauthConfig,
    );
    expect(grant).not.toBeNull();
    await withPgClient(async (client) => {
      await client.query(
        "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'AccessToken'",
      );
    });
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    const rotated = await refresh(issued.refresh_token);
    expect(rotated.statusCode).toBe(200);
    const revoke = await testApp.app.inject({
      method: 'POST',
      url: `/oauth/grants/${grant!.id}/revoke`,
      headers: { authorization: `Bearer ${user.restToken}` },
    });
    expect(revoke.statusCode).toBe(204);
    expect(
      await verifyMcpOAuthCredential(testApp.provider, rotated.json().access_token, oauthConfig),
    ).toBeNull();
    expect((await refresh(rotated.json().refresh_token)).statusCode).toBe(400);
  });

  it('fails closed after membership removal or user deactivation and deletion', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    await withPgClient(async (client) => {
      await client.query('DELETE FROM workspace_memberships WHERE user_id = $1', [user.userId]);
    });
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    await withPgClient(async (client) => {
      await client.query(
        "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
        [user.workspaceIds[0], user.userId],
      );
      await client.query('UPDATE users SET is_active = FALSE WHERE id = $1', [user.userId]);
    });
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    await withPgClient(async (client) => {
      await client.query('DELETE FROM users WHERE id = $1', [user.userId]);
    });
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
  });

  it('serves read-only tools through stateless Streamable HTTP with workspace-bound OAuth', async () => {
    const user = await seedUser();
    const otherUser = await seedUser();
    const tokenOne = (await issue(new Browser(testApp.app, user.refreshCookie))).access_token;
    const tokenTwo = (await issue(new Browser(testApp.app, otherUser.refreshCookie))).access_token;
    const students = await Promise.all(
      Array.from({ length: 7 }, (_, index) =>
        insertStudent({ student: `Anna ${index + 1}`, workspaceId: user.workspaceIds[0] }),
      ),
    );
    const foreign = await insertStudent({
      student: 'Foreign Learner',
      workspaceId: otherUser.workspaceIds[0],
    });

    const url = await testApp.app.listen({ host: '127.0.0.1', port: 0 });
    const connect = async (token?: string, modern = false) => {
      const client = new Client(
        { name: 'mcp-test-client', version: '1.0.0' },
        modern ? { versionNegotiation: { mode: 'auto' } } : {},
      );
      const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
        requestInit: token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
      });
      await client.connect(transport);
      return client;
    };
    const client = await connect(tokenOne);
    const rawDiscovery = await testApp.app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      payload: { jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} },
    });
    expect(rawDiscovery.statusCode).toBe(200);
    const wireDiscovery = JSON.parse(
      rawDiscovery.body.startsWith('{')
        ? rawDiscovery.body
        : /^data: (.+)$/m.exec(rawDiscovery.body)![1]!,
    );
    expect(
      wireDiscovery.result.tools.map((tool: { securitySchemes: unknown }) => tool.securitySchemes),
    ).toEqual(Array(7).fill([{ type: 'oauth2', scopes: ['teaching_context.read'] }]));
    expect(rawDiscovery.body).not.toContain('Anna 1');
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => tool.name)).toEqual([
      'find_student',
      'get_student_teaching_context',
      'get_profile',
      'get_student_teaching_snapshot',
      'list_student_lessons',
      'search_student_lessons',
      'get_student_lesson',
    ]);
    expect(Object.keys(tools[0]!.inputSchema.properties ?? {})).toEqual(['name']);
    expect(Object.keys(tools[1]!.inputSchema.properties ?? {})).toEqual(['studentId']);
    expect(Object.keys(tools[1]!.outputSchema!.properties ?? {})).toEqual([
      'context',
      'availability',
    ]);
    expect(tools[1]!.outputSchema!.required).toEqual(['context', 'availability']);
    const profileTool = wireDiscovery.result.tools[2];
    expect(profileTool.inputSchema).toEqual({
      type: 'object',
      properties: {},
      additionalProperties: false,
    });
    expect(profileTool._meta['openai/profile']).toBe(true);
    expect(profileTool.outputSchema).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          pattern: '\\S',
          description:
            'Opaque profile identifier, unique within this app and unchanged across token refresh, reconnection, and display-metadata changes. Never reassigned to another profile.',
        },
        name: { type: 'string', description: 'Display name for the authenticated profile.' },
        email: {
          type: 'string',
          description: 'Email address for display; not used as the profile identity.',
        },
        nickname: {
          type: 'string',
          description: 'A useful label that helps users distinguish connected profiles.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    });
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
      expect(tool._meta?.securitySchemes).toEqual([
        { type: 'oauth2', scopes: ['teaching_context.read'] },
      ]);
      expect(tool.outputSchema).toBeTruthy();
    }
    const matches = await client.callTool({ name: 'find_student', arguments: { name: 'Anna' } });
    expect(matches.structuredContent).toMatchObject({
      status: 'ambiguous',
      hasMore: true,
      candidates: expect.arrayContaining([{ studentId: students[0]!.id, name: 'Anna 1' }]),
    });
    expect((matches.structuredContent as { candidates: unknown[] }).candidates).toHaveLength(5);
    const context = await client.callTool({
      name: 'get_student_teaching_context',
      arguments: { studentId: students[0]!.id },
    });
    expect(context.structuredContent).toMatchObject({
      availability: {
        state: 'absent',
        reason: 'no_established_snapshot',
        lessonReferenceCount: 0,
        homeworkReferenceCount: 0,
      },
      context: {
        contractVersion: 'mcp_teaching_context.v1',
        student: { studentId: students[0]!.id, name: 'Anna 1' },
        profile: null,
        memory: null,
        recentLessons: [],
        recentHomework: [],
      },
    });
    expect(JSON.stringify(context)).not.toMatch(
      /workspaceId|userId|provenance|profileId|snapshotId|revisionId/,
    );
    const foreignResult = await client.callTool({
      name: 'get_student_teaching_context',
      arguments: { studentId: foreign.id },
    });
    const missingResult = await client.callTool({
      name: 'get_student_teaching_context',
      arguments: { studentId: randomUUID() },
    });
    expect(foreignResult).toEqual(missingResult);
    expect(
      (await client.callTool({ name: 'find_student', arguments: { name: 'Foreign' } }))
        .structuredContent,
    ).toMatchObject({ status: 'none', candidates: [], hasMore: false });

    const second = await connect(tokenTwo, true);
    expect(second.getProtocolEra()).toBe('modern');
    expect(
      (await second.callTool({ name: 'find_student', arguments: { name: 'Anna' } }))
        .structuredContent,
    ).toMatchObject({ status: 'none', candidates: [], hasMore: false });
    expect(
      (await second.callTool({ name: 'find_student', arguments: { name: 'Foreign' } }))
        .structuredContent,
    ).toMatchObject({
      status: 'single',
      candidates: [{ studentId: foreign.id, name: 'Foreign Learner' }],
      hasMore: false,
    });
    expect(
      (
        await second.callTool({
          name: 'get_student_teaching_context',
          arguments: { studentId: foreign.id },
        })
      ).structuredContent,
    ).toMatchObject({ context: { student: { studentId: foreign.id, name: 'Foreign Learner' } } });
    expect(
      (
        await second.callTool({
          name: 'get_student_teaching_context',
          arguments: { studentId: students[0]!.id },
        })
      ).isError,
    ).toBe(true);

    const anonymous = await connect();
    expect((await anonymous.listTools()).tools).toHaveLength(7);
    const linking = await anonymous.callTool({ name: 'find_student', arguments: { name: 'Anna' } });
    expect(linking.isError).toBe(true);
    expect(linking._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining(`resource_metadata="${canonicalResourceMetadataUrl}"`),
    ]);
    const contextLinking = await anonymous.callTool({
      name: 'get_student_teaching_context',
      arguments: { studentId: students[0]!.id },
    });
    expect(contextLinking.isError).toBe(true);
    expect(contextLinking._meta?.['mcp/www_authenticate']).toEqual([
      expect.stringContaining(`resource_metadata="${canonicalResourceMetadataUrl}"`),
    ]);
    const rpc = async (
      authorization: string,
      name: 'find_student' | 'get_student_teaching_context',
    ) =>
      testApp.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name,
            arguments: name === 'find_student' ? { name: 'Anna' } : { studentId: students[0]!.id },
          },
        },
      });
    for (const credential of [user.restToken, 'invalid']) {
      for (const name of ['find_student', 'get_student_teaching_context'] as const) {
        const denied = await rpc(`Bearer ${credential}`, name);
        expect(denied.statusCode).toBe(401);
        expect(denied.headers['www-authenticate']).toContain('scope="teaching_context.read"');
        expect(denied.headers['www-authenticate']).toContain(
          `resource_metadata="${canonicalResourceMetadataUrl}"`,
        );
      }
    }
    const getChallenge = await testApp.app.inject('/mcp');
    expect(getChallenge.statusCode).toBe(401);
    expect(getChallenge.headers['www-authenticate']).toContain(
      `resource_metadata="${canonicalResourceMetadataUrl}"`,
    );
    expect(
      (
        await testApp.app.inject({
          method: 'GET',
          url: '/mcp',
          headers: { authorization: `Bearer ${tokenOne}` },
        })
      ).statusCode,
    ).toBe(405);
    await withPgClient(async (db) =>
      db.query('DELETE FROM workspace_memberships WHERE user_id = $1 AND workspace_id = $2', [
        user.userId,
        user.workspaceIds[0],
      ]),
    );
    for (const name of ['find_student', 'get_student_teaching_context'] as const)
      expect((await rpc(`Bearer ${tokenOne}`, name)).statusCode).toBe(401);
    await withPgClient(async (db) =>
      db.query('UPDATE mcp_oauth_grants SET revoked_at = NOW() WHERE workspace_id = $1', [
        otherUser.workspaceIds[0],
      ]),
    );
    for (const name of ['find_student', 'get_student_teaching_context'] as const)
      expect((await rpc(`Bearer ${tokenTwo}`, name)).statusCode).toBe(401);
    const expiringUser = await seedUser();
    const expiringToken = (await issue(new Browser(testApp.app, expiringUser.refreshCookie)))
      .access_token;
    await withPgClient(async (db) =>
      db.query(
        "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'AccessToken'",
      ),
    );
    for (const name of ['find_student', 'get_student_teaching_context'] as const)
      expect((await rpc(`Bearer ${expiringToken}`, name)).statusCode).toBe(401);
    await Promise.all([client.close(), second.close(), anonymous.close()]);
  });

  it('reads only the exact confirmed transcript through Connector v3 OAuth and Streamable HTTP', async () => {
    const owner = await seedUser();
    const foreignOwner = await seedUser();
    const workspaceId = owner.workspaceIds[0]!;
    const [student, other, foreign] = await Promise.all([
      insertStudent({ student: 'Transcript fixture', workspaceId }),
      insertStudent({ student: 'Other fixture', workspaceId }),
      insertStudent({ student: 'Foreign fixture', workspaceId: foreignOwner.workspaceIds[0] }),
    ]);
    const fixtures = await mkdtemp(join(tmpdir(), 'esl118-transcripts-'));
    const storage = new FilesystemTranscriptionStorage(fixtures);
    vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', fixtures);
    const app = await makeApp({ ...oauthConfig, billingClient });
    const opened: Client[] = [];
    const openStream = FilesystemTranscriptionStorage.prototype.getStream;
    const getStream = vi.spyOn(FilesystemTranscriptionStorage.prototype, 'getStream');

    async function occurrence(studentId = student.id, space = workspaceId, minute = '05') {
      const lessonId = randomUUID();
      await withPgClient((db) =>
        db.query(
          "INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, status) VALUES ($1, $2, $3, $4, 'completed')",
          [lessonId, studentId, space, '2025-06-05T10:' + minute + ':00Z'],
        ),
      );
      return lessonId;
    }

    async function seedSource(
      lessonId: string,
      text: string,
      state: 'confirmed' | 'working' | 'transcript_only' | 'unfinished_none' | 'unattached',
    ) {
      const transcriptId = randomUUID();
      const recordingId = randomUUID();
      const sessionId = randomUUID();
      const fingerprint = randomBytes(32).toString('hex');
      const pinned = await storage.putTranscript({ transcriptId, text });
      const working =
        state === 'unattached'
          ? pinned
          : await storage.putTranscript({
              transcriptId,
              text: 'PRIVATE_CHANGED_WORKING_COPY from later edits.',
            });
      const source = {
        lessonId,
        transcriptId,
        recordingId,
        transcriptWorkingVersion: 1,
        transcriptHash: pinned.sha256,
        transcriptStorageUri: pinned.uri,
        sourceIdentityKind: 'audio',
        sourceFingerprintScheme: 'prepared-media-sha256-v1',
        sourceFingerprint: fingerprint,
      };
      const completedAt = state === 'transcript_only' ? '2025-06-05T11:00:00.000Z' : null;
      const history = completedAt
        ? [
            {
              expectedRevision: 1,
              resultingRevision: 2,
              studentId: student.id,
              completedAt,
              source,
            },
          ]
        : [];
      await withPgClient(async (db) => {
        await db.query(
          "INSERT INTO recordings (id, source, workspace_id, student_id, bytes, status, audio_lifecycle, source_identity_kind, source_fingerprint_scheme, source_fingerprint) VALUES ($1, 'upload', $2, $3, 100, 'ingested', 'deleted', 'audio', 'prepared-media-sha256-v1', $4)",
          [recordingId, workspaceId, student.id, fingerprint],
        );
        await db.query(
          'INSERT INTO transcripts (id, recording_id, storage_uri, working_version, content_hash) VALUES ($1, $2, $3, $4, $5)',
          [transcriptId, recordingId, working.uri, state === 'unattached' ? 1 : 2, working.sha256],
        );
        if (state === 'unattached') return;
        await db.query(
          'INSERT INTO assignment_sessions (id, user_id, student_id, lesson_id, recording_id, transcript_id, revision, confirmed_step, confirmed_snapshot, homework_intent, transcript_completed_at, transcript_completion_history) VALUES ($1, $2, $3, $4, $5, $6, 2, $7, $8, $9, $10, $11)',
          [
            sessionId,
            owner.userId,
            student.id,
            lessonId,
            recordingId,
            transcriptId,
            state === 'working' ? 'student' : 'source',
            {
              student: { studentId: student.id },
              source: state === 'working' ? null : source,
              context: null,
              create: null,
            },
            state === 'transcript_only' || state === 'unfinished_none' ? 'none' : 'create',
            completedAt,
            JSON.stringify(history),
          ],
        );
        await db.query(
          "INSERT INTO assignment_source_bindings (id, workspace_id, user_id, student_id, assignment_session_id, source_identity_kind, source_fingerprint_scheme, source_fingerprint, binding_role, recording_id, transcript_id) VALUES ($1, $2, $3, $4, $5, 'audio', 'prepared-media-sha256-v1', $6, $7, $8, $9)",
          [
            randomUUID(),
            workspaceId,
            owner.userId,
            student.id,
            sessionId,
            fingerprint,
            state === 'working' ? 'working' : 'confirmed',
            recordingId,
            transcriptId,
          ],
        );
      });
      return { source, pinned, sessionId };
    }

    async function consent(
      scope: string,
      person = owner,
      staticClient = true,
      approveTranscript = true,
    ) {
      return authorize(
        new Browser(app.app, person.refreshCookie),
        person.workspaceIds[0],
        issuer,
        resource,
        { ...(staticClient ? billingOAuthParams : {}), scope },
        approveTranscript,
      );
    }

    async function connect(scope: string, person = owner) {
      const { consent: page, callback } = await consent(scope, person);
      expect(page.body.includes('confirmed transcript of a selected lesson')).toBe(
        scope.includes('lesson_transcript.read'),
      );
      expect(page.body.includes('recorded student payments and credit balances')).toBe(
        scope.includes('billing.read'),
      );
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const response = await exchange(
        app.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(response.statusCode).toBe(200);
      return response.json<{ access_token: string; refresh_token: string; scope: string }>();
    }

    try {
      const url = await app.app.listen({ host: '127.0.0.1', port: 0 });
      async function clientFor(token?: string) {
        const client = new Client({ name: 'fixture-tutor', version: '1' });
        opened.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(url + '/mcp'), {
            requestInit: { headers: token ? { authorization: 'Bearer ' + token } : {} },
          }),
        );
        return client;
      }

      const regular = await occurrence();
      const lessonOnly = await occurrence(student.id, workspaceId, '10');
      const absent = await occurrence();
      const draft = await occurrence();
      const unfinished = await occurrence();
      const foreignLesson = await occurrence(foreign.id, foreignOwner.workspaceIds[0]);
      const firstLine = '[Teacher 00:14] I went to the market.\r\n';
      const text =
        firstLine +
        'x'.repeat(3999 - firstLine.length) +
        '😀\r\n[Speaker 3 01:41] I had gone earlier.\r\n' +
        'narrow ' +
        'z'.repeat(900) +
        ' narrow synthetic target.\r\n' +
        'lantern sample.\r\n'.repeat(8);
      const original = await seedSource(regular, text, 'confirmed');
      const manual = await seedSource(
        lessonOnly,
        'Lesson-only evidence includes a lantern.',
        'transcript_only',
      );
      await seedSource(draft, 'Do not disclose draft.', 'working');
      await seedSource(
        unfinished,
        'Do not disclose unfinished no-homework source.',
        'unfinished_none',
      );

      const transcriptScope = 'teaching_context.read lesson_transcript.read';
      const billingScope = 'teaching_context.read billing.read';
      const allScope = billingScope + ' lesson_transcript.read';
      const deniedPublic = await consent(transcriptScope, owner, false);
      expect(deniedPublic.callback).toBeUndefined();
      const declined = await consent(transcriptScope, owner, true, false);
      expect(declined.callback?.statusCode).toBe(403);
      const issued = await connect(transcriptScope);
      expect(issued.scope).toBe(transcriptScope);
      const transcriptClient = await clientFor(issued.access_token);
      const teachingClient = await clientFor((await connect('teaching_context.read')).access_token);
      const billingOnlyClient = await clientFor((await connect(billingScope)).access_token);
      const allClient = await clientFor((await connect(allScope)).access_token);
      const foreignClient = await clientFor(
        (await connect(transcriptScope, foreignOwner)).access_token,
      );
      const anonymous = await clientFor();

      const descriptor = (await transcriptClient.listTools()).tools.find(
        (tool) => tool.name === 'get_lesson_transcript',
      );
      expect(descriptor?.annotations?.readOnlyHint).toBe(true);
      expect(descriptor?._meta?.securitySchemes).toEqual([
        { type: 'oauth2', scopes: ['teaching_context.read', 'lesson_transcript.read'] },
      ]);
      const get = async (client: Client, args: Record<string, unknown> = {}) => {
        const result = await client.callTool({
          name: 'get_lesson_transcript',
          arguments: {
            studentId: student.id,
            lessonId: regular,
            query: 'went to the market',
            ...args,
          },
        });
        return {
          ...result,
          structuredContent:
            result.structuredContent === undefined
              ? undefined
              : mcpLessonTranscriptSchema.parse(result.structuredContent),
        };
      };

      for (const client of [anonymous, teachingClient, billingOnlyClient]) {
        const denied = await get(client);
        expect(denied.isError).toBe(true);
        expect(denied._meta?.['mcp/www_authenticate']).toEqual([
          expect.stringContaining('lesson_transcript.read'),
        ]);
        expect(denied.structuredContent).toBeUndefined();
      }
      const billingFromTranscript = await transcriptClient.callTool({
        name: 'get_student_billing',
        arguments: { studentId: student.id, receivedFrom: '2025-01-01' },
      });
      expect(billingFromTranscript.isError).toBe(true);
      expect(
        (
          await allClient.callTool({
            name: 'get_student_billing',
            arguments: { studentId: student.id, receivedFrom: '2025-01-01' },
          })
        ).structuredContent,
      ).toMatchObject({ remainingCredits: 0 });
      const narrowed = await refresh(
        issued.refresh_token,
        { client_id: billingClient.id, scope: 'teaching_context.read' },
        app.app,
        billingAuthorization,
      );
      expect(narrowed.statusCode).toBe(200);
      expect((await get(await clientFor(narrowed.json().access_token))).isError).toBe(true);
      for (const denied of [
        await get(transcriptClient, { studentId: other.id }),
        await get(transcriptClient, { studentId: foreign.id, lessonId: foreignLesson }),
        await get(foreignClient),
      ]) {
        expect(denied.isError).toBe(true);
        expect(denied.structuredContent).toBeUndefined();
      }

      const brief = await transcriptClient.callTool({
        name: 'get_student_teaching_context',
        arguments: { studentId: student.id },
      });
      expect(brief.structuredContent).toMatchObject({
        context: { contractVersion: 'mcp_teaching_context.v1' },
      });
      expect(JSON.stringify(brief)).not.toContain('I went to the market');
      const day = await transcriptClient.callTool({
        name: 'list_student_lessons',
        arguments: { studentId: student.id, from: '2025-06-05', to: '2025-06-05' },
      });
      expect(mcpLessonHistorySchema.parse(day.structuredContent).lessons).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ lessonId: regular }),
          expect.objectContaining({ lessonId: lessonOnly }),
        ]),
      );
      for (const [lessonId, status] of [
        [absent, 'no_transcript'],
        [draft, 'not_confirmed'],
        [unfinished, 'not_confirmed'],
      ]) {
        expect((await get(transcriptClient, { lessonId })).structuredContent).toEqual({
          status,
          excerpts: [],
          nextCursor: null,
        });
      }
      expect((await get(transcriptClient, { lessonId: undefined })).isError).toBe(true);
      expect((await get(transcriptClient, { query: undefined })).isError).toBe(true);
      expect(getStream).not.toHaveBeenCalled();

      const excerpt = await get(transcriptClient);
      expect(excerpt.structuredContent).toEqual({
        status: 'available',
        excerpts: [
          { text: 'I went to the market.', speaker: 'Teacher', timestamp: '00:14', clipped: false },
        ],
        nextCursor: null,
      });
      expect(JSON.stringify(excerpt)).not.toMatch(
        /local:\/\/|recordingId|transcriptId|PRIVATE_CHANGED_WORKING_COPY/,
      );
      expect(getStream.mock.calls[0]?.[0]).toBe(original.pinned.uri);
      expect((await get(allClient, { query: 'gone earlier' })).structuredContent?.excerpts).toEqual(
        [{ text: 'I had gone earlier.', speaker: 'Speaker 3', timestamp: '01:41', clipped: false }],
      );
      expect(
        (await get(transcriptClient, { lessonId: lessonOnly, query: 'lantern' })).structuredContent,
      ).toEqual({
        status: 'available',
        excerpts: [{ text: 'Lesson-only evidence includes a lantern.', clipped: false }],
        nextCursor: null,
      });
      expect((await get(transcriptClient, { query: 'zucchini' })).structuredContent?.status).toBe(
        'no_match',
      );

      const clipped = await get(transcriptClient, { query: 'narrow synthetic target' });
      expect(clipped.structuredContent?.excerpts[0]).toMatchObject({
        text: expect.stringContaining('narrow synthetic target'),
        clipped: true,
      });
      expect(
        (await get(transcriptClient, { query: 'lantern' })).structuredContent?.excerpts,
      ).toHaveLength(5);

      const first = (await get(transcriptClient, { query: undefined, fullText: true }))
        .structuredContent!;
      expect(first.text).toHaveLength(3999);
      expect(first.nextCursor).toEqual(expect.any(String));
      const continuation = { query: undefined, fullText: true, cursor: first.nextCursor };
      const second = (await get(transcriptClient, continuation)).structuredContent!;
      expect(String(first.text) + second.text).toBe(text);
      expect(second.nextCursor).toBeNull();
      getStream.mockClear();
      expect(
        (await get(transcriptClient, { ...continuation, lessonId: lessonOnly })).structuredContent
          ?.status,
      ).toBe('source_changed');
      expect((await get(allClient, continuation)).structuredContent?.status).toBe('source_changed');
      expect(getStream).not.toHaveBeenCalled();

      // A working replacement leaves the confirmed Source (and its cursor) available.
      const newAudio = await seedSource(
        regular,
        '[Teacher 00:23] A replacement draft.',
        'unattached',
      );
      const lessonMemory = {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'fixture',
        requestedAt: new Date(),
      };
      const confirm = (
        id: string,
        expectedRevision: number,
        lessonId: string,
        recordingId: string,
        transcriptId: string,
      ) =>
        confirmAssignmentSessionStepPersistence({
          id,
          userId: owner.userId,
          request: {
            step: 'source',
            expectedRevision,
            lessonId,
            recordingId,
            transcriptId,
            transcriptWorkingVersion: 1,
          },
          lessonMemory,
        });
      await withPgClient((db) =>
        db.query(
          'UPDATE transcripts SET storage_uri = $2, content_hash = $3, working_version = 1 WHERE id = $1',
          [original.source.transcriptId, original.pinned.uri, original.pinned.sha256],
        ),
      );
      const reaffirmed = await confirm(
        original.sessionId,
        2,
        regular,
        original.source.recordingId,
        original.source.transcriptId,
      );
      const attachment = await attachAssignmentSourceCandidate({
        id: original.sessionId,
        userId: owner.userId,
        expectedRevision: reaffirmed.session.revision,
        recordingId: newAudio.source.recordingId,
        transcriptId: newAudio.source.transcriptId,
      });
      expect(attachment.session.transcriptId).toBe(newAudio.source.transcriptId);
      expect((await get(transcriptClient)).structuredContent).toEqual(excerpt.structuredContent);
      expect((await get(transcriptClient, continuation)).structuredContent).toEqual(second);
      expect(
        (await get(transcriptClient, { query: 'replacement draft' })).structuredContent?.status,
      ).toBe('no_match');

      await confirm(
        original.sessionId,
        attachment.session.revision,
        regular,
        newAudio.source.recordingId,
        newAudio.source.transcriptId,
      );
      getStream.mockClear();
      expect((await get(transcriptClient, continuation)).structuredContent?.status).toBe(
        'source_changed',
      );
      expect(getStream).not.toHaveBeenCalled();
      expect(
        (await get(transcriptClient, { query: 'replacement draft' })).structuredContent?.excerpts,
      ).toEqual([
        { text: 'A replacement draft.', speaker: 'Teacher', timestamp: '00:23', clipped: false },
      ]);

      // The normal attachment path clones a prior source owned by this learner and
      // keeps the original content-addressed storage object without copying bytes.
      const reusedLesson = await occurrence(student.id, workspaceId, '35');
      const fresh = await confirmStudentAssignmentSession({
        userId: owner.userId,
        requestId: randomUUID(),
        studentId: student.id,
        lessonId: reusedLesson,
      });
      const reused = await attachAssignmentSourceCandidate({
        id: fresh.id,
        userId: owner.userId,
        expectedRevision: fresh.revision,
        recordingId: original.source.recordingId,
        transcriptId: original.source.transcriptId,
      });
      expect(reused.session.recordingId).not.toBe(original.source.recordingId);
      expect(reused.session.transcriptId).not.toBe(original.source.transcriptId);
      const confirmedReuse = await confirm(
        fresh.id,
        reused.session.revision,
        reusedLesson,
        reused.session.recordingId!,
        reused.session.transcriptId!,
      );
      expect(confirmedReuse.session.confirmed.source?.transcriptStorageUri).toBe(
        original.pinned.uri,
      );
      getStream.mockClear();
      expect((await get(transcriptClient, { lessonId: reusedLesson })).structuredContent).toEqual(
        excerpt.structuredContent,
      );
      expect(getStream).toHaveBeenCalledExactlyOnceWith(
        original.pinned.uri,
        expect.any(AbortSignal),
      );
      // A foreign prior asset cannot authorize an otherwise correct hash.
      await withPgClient((db) =>
        db.query('UPDATE recordings SET student_id = $2 WHERE id = $1', [
          original.source.recordingId,
          other.id,
        ]),
      );
      getStream.mockClear();
      expect(
        (await get(transcriptClient, { lessonId: reusedLesson })).structuredContent?.status,
      ).toBe('unavailable');
      expect(getStream).not.toHaveBeenCalled();

      // Same-workspace ownership alone is insufficient without prior Source history.
      await withPgClient(async (db) => {
        await db.query('UPDATE recordings SET student_id = $2 WHERE id = $1', [
          original.source.recordingId,
          student.id,
        ]);
        await db.query('DELETE FROM lesson_memory_entries WHERE transcript_id = $1', [
          original.source.transcriptId,
        ]);
      });
      expect(
        (await get(transcriptClient, { lessonId: reusedLesson })).structuredContent?.status,
      ).toBe('unavailable');
      expect(getStream).not.toHaveBeenCalled();

      const duplicate = await seedSource(
        regular,
        'Conflicting source; do not select arbitrarily.',
        'confirmed',
      );
      getStream.mockClear();
      expect((await get(transcriptClient)).structuredContent?.status).toBe('ambiguous');
      expect(getStream).not.toHaveBeenCalled();
      await withPgClient((db) =>
        db.query(
          'DELETE FROM assignment_source_bindings WHERE assignment_session_id = ANY($1::uuid[])',
          [[original.sessionId, duplicate.sessionId]],
        ),
      );
      expect((await get(transcriptClient)).structuredContent?.status).toBe('unavailable');
      expect(getStream).not.toHaveBeenCalled();

      const failureLesson = await occurrence();
      const s3Source = await seedSource(failureLesson, 'Synthetic object contents.', 'confirmed');
      const bucketName = 'private-fixture-bucket';
      const objectKey = 'private-fixture-prefix/' + s3Source.pinned.uri.slice('local://'.length);
      const storageUri = 's3://' + bucketName + '/' + objectKey;
      const providerDiagnostic = 'SYNTHETIC_PROVIDER_DIAGNOSTIC';
      await withPgClient((db) =>
        db.query(
          "UPDATE assignment_sessions SET confirmed_snapshot = jsonb_set(confirmed_snapshot, '{source,transcriptStorageUri}', to_jsonb($2::text)) WHERE id = $1",
          [s3Source.sessionId, storageUri],
        ),
      );
      vi.stubEnv('STORAGE_PROVIDER', 's3');
      vi.stubEnv('S3_BUCKET_NAME', bucketName);
      vi.stubEnv('S3_ACCESS_KEY_ID', 'fixture-access-key');
      vi.stubEnv('S3_SECRET_ACCESS_KEY', 'fixture-secret-key');
      const providerFailure = vi
        .spyOn(S3Client.prototype, 'send')
        .mockRejectedValueOnce(new Error(providerDiagnostic + ' ' + storageUri));
      const storageLog = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
      try {
        const failure = await get(transcriptClient, { lessonId: failureLesson });
        expect(failure.structuredContent).toEqual({
          status: 'unavailable',
          excerpts: [],
          nextCursor: null,
        });
        const request = providerFailure.mock.calls[0]?.[0];
        expect(request).toBeInstanceOf(GetObjectCommand);
        expect((request as GetObjectCommand).input).toMatchObject({
          Bucket: bucketName,
          Key: objectKey,
        });
        expect(storageLog).toHaveBeenCalledExactlyOnceWith(
          'Failed to fetch object stream from S3',
          {
            event: 'storage_object_stream_read_failed',
          },
        );
        for (const secret of [bucketName, objectKey, storageUri, providerDiagnostic]) {
          expect(JSON.stringify([storageLog.mock.calls, failure])).not.toContain(secret);
        }
      } finally {
        providerFailure.mockRestore();
        storageLog.mockRestore();
        vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
      }

      const localPath = join(fixtures, manual.pinned.uri.slice('local://'.length));
      await writeFile(localPath, 'Corrupted bytes');
      expect(
        (await get(transcriptClient, { lessonId: lessonOnly, query: 'lantern' })).structuredContent
          ?.status,
      ).toBe('unavailable');
      await rm(localPath);
      expect(
        (await get(transcriptClient, { lessonId: lessonOnly, query: 'lantern' })).structuredContent
          ?.status,
      ).toBe('unavailable');

      await storage.putTranscript({
        transcriptId: manual.source.transcriptId,
        text: 'Lesson-only evidence includes a lantern.',
      });
      const { id: grantId } = (await verifyMcpOAuthCredential(app.provider!, issued.access_token, {
        ...oauthConfig,
        billingClient,
      }))!;
      getStream.mockImplementationOnce(async function (
        this: FilesystemTranscriptionStorage,
        uri: string,
      ) {
        await withPgClient((db) =>
          db.query('UPDATE mcp_oauth_grants SET revoked_at = now() WHERE id = $1', [grantId]),
        );
        return openStream.call(this, uri);
      });
      const revokedDuringRead = await get(transcriptClient, {
        lessonId: lessonOnly,
        query: 'lantern',
      });
      expect(revokedDuringRead.isError).toBe(true);
      expect(revokedDuringRead.structuredContent).toBeUndefined();
      getStream.mockClear();
      const revoked = await app.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: 'Bearer ' + issued.access_token,
          accept: 'application/json, text/event-stream',
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'get_lesson_transcript',
            arguments: { studentId: student.id, lessonId: lessonOnly, fullText: true },
          },
        },
      });
      expect(revoked.statusCode).toBe(401);
      expect(getStream).not.toHaveBeenCalled();
    } finally {
      getStream.mockRestore();
      vi.unstubAllEnvs();
      await Promise.all(opened.map((client) => client.close()));
      await app.app.close();
      await rm(fixtures, { recursive: true, force: true });
    }
  });

  it('reads the selected v3 learner snapshot and dated lesson details through MCP', async () => {
    const user = await seedUser(1, '00000000-0000-4000-8000-000000000001');
    const foreignUser = await seedUser();
    const workspaceId = user.workspaceIds[0]!;
    const [student, other, foreign] = await Promise.all([
      insertStudent({ student: 'Fixture Date Learner', workspaceId }),
      insertStudent({ student: 'Fixture Other Learner', workspaceId }),
      insertStudent({ student: 'Foreign Learner', workspaceId: foreignUser.workspaceIds[0] }),
    ]);
    const [regular, lessonOnly, bare, previousDate, canceled, future, foreignLesson] = Array.from(
      { length: 7 },
      () => randomUUID(),
    ) as [string, string, string, string, string, string, string];
    const homeworkUrl = 'https://example.test/published/past-tense';
    const sourceUrl = 'https://calendar.google.com/calendar/event?eid=synthetic-fixture';
    const publishedJob = randomUUID();
    const scheduledLesson = randomUUID();
    const scheduledHomeworkUrl = 'https://example.test/published/scheduled';
    await withPgClient(async (db) => {
      await db.query(
        "INSERT INTO workspace_business_settings (workspace_id, timezone) VALUES ($1, 'Asia/Ho_Chi_Minh')",
        [workspaceId],
      );
      await db.query(
        `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, status, title, notes)
         VALUES ($1, $8, $9, '2025-06-04T17:00:00.000001Z', 'completed', 'Past tense', 'PRIVATE_LESSON_NOTES'),
                ($2, $8, $9, '2025-06-04T17:00:00.000002Z', 'completed', 'Pronunciation', NULL),
                ($3, $8, $9, '2025-06-05T16:59:59.999999Z', 'completed', 'Conversation', NULL),
                ($4, $8, $9, '2025-06-04T16:59:59.999999Z', 'completed', 'Previous day', NULL),
                ($5, $8, $9, '2025-06-05T13:00:00Z', 'canceled', 'Canceled', NULL),
                ($6, $8, $9, now() + interval '1 year', 'completed', 'Future', NULL),
                ($7, $10, $11, '2025-06-05T08:00:00Z', 'completed', 'Foreign', NULL)`,
        [
          regular,
          lessonOnly,
          bare,
          previousDate,
          canceled,
          future,
          foreignLesson,
          student.id,
          workspaceId,
          foreign.id,
          foreignUser.workspaceIds[0],
        ],
      );
      await db.query(
        `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, status)
         VALUES ($1, $2, $3, '2025-06-06T09:00:00Z', 'scheduled'),
                ($4, $5, $3, '2025-06-05T08:00:00Z', 'completed')`,
        [scheduledLesson, student.id, workspaceId, randomUUID(), other.id],
      );
      await db.query('UPDATE student_lessons SET title = $2 WHERE student_id = $1', [
        other.id,
        'Second learner only',
      ]);
      const calendarGrant = randomUUID();
      const connection = randomUUID();
      const schedule = randomUUID();
      await db.query(
        `INSERT INTO google_oauth_grants
          (id,workspace_id,authorizing_user_id,issuer,subject,client_id,google_email,granted_scopes,refresh_credential)
         VALUES ($1,$2,$3,'https://accounts.google.com','fixture','fixture','fixture@example.test',
          ARRAY['https://www.googleapis.com/auth/calendar.events'],'synthetic-only')`,
        [calendarGrant, workspaceId, user.userId],
      );
      await db.query(
        `INSERT INTO workspace_calendar_connections
          (id,workspace_id,grant_id,calendar_id,calendar_name,calendar_timezone,status)
         VALUES ($1,$2,$3,'fixture-calendar','Fixture','Asia/Ho_Chi_Minh','connected')`,
        [connection, workspaceId, calendarGrant],
      );
      await db.query(
        `INSERT INTO calendar_schedule_bindings
          (id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker)
         VALUES ($1,$2,$3,$4,'fixture-event','one_off','test-marker')`,
        [schedule, workspaceId, student.id, connection],
      );
      await db.query(
        `INSERT INTO calendar_lesson_bindings
          (lesson_id,schedule_binding_id,connection_id,provider_event_id,provider_status,event_url)
         VALUES ($1,$2,$3,'fixture-event','confirmed',$4)`,
        [regular, schedule, connection, sourceUrl],
      );
      // Retained publication fixtures mimic existing rows. Production write fences
      // remain enabled outside this transaction in the disposable test database.
      await db.query('BEGIN');
      try {
        await db.query('ALTER TABLE jobs DISABLE TRIGGER historical_jobs_read_only');
        await db.query(
          'ALTER TABLE homework_memory_entries DISABLE TRIGGER historical_homework_memory_read_only',
        );
        await db.query(
          `INSERT INTO jobs (id, student_id, lesson_id, state, html_url, md, finished_at)
           VALUES ($1, $2, $3, 'succeeded', $4, 'PRIVATE_JOB_BODY', '2025-06-07T13:00Z'),
                  ($5, $2, $3, 'failed', 'https://example.test/draft', 'PRIVATE_DRAFT', '2025-06-08T13:00Z'),
                  ($6, $7, $3, 'succeeded', 'https://example.test/foreign', NULL, '2025-06-09T13:00Z'),
                  ($8, $2, $9, 'succeeded', $10, NULL, '2025-06-06T11:00Z')`,
          [
            publishedJob,
            student.id,
            regular,
            homeworkUrl,
            randomUUID(),
            randomUUID(),
            foreign.id,
            randomUUID(),
            scheduledLesson,
            scheduledHomeworkUrl,
          ],
        );
        await db.query(
          `INSERT INTO homework_memory_entries
             (id, student_id, job_id, assignment_lineage_key, lesson_id, schema_version,
              provider, model, status, published_at, generated_at, content_hash, homework_summary, topic)
           VALUES ($1, $2, $3, $3, $4, 'homework-memory.v1',
                   'openai', 'fixture', 'ready', '2025-06-07T13:00Z', now(), 'fixture-hash', 'Past-tense practice.', 'Holiday idioms')`,
          [randomUUID(), student.id, publishedJob, regular],
        );
        await db.query('ALTER TABLE jobs ENABLE TRIGGER historical_jobs_read_only');
        await db.query(
          'ALTER TABLE homework_memory_entries ENABLE TRIGGER historical_homework_memory_read_only',
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    });

    const archivedRecording = randomUUID();
    const archivedTranscript = randomUUID();
    await withPgClient(async (db) => {
      await db.query('BEGIN');
      try {
        await db.query(
          `INSERT INTO recordings (id, source, workspace_id, student_id, bytes, status, audio_lifecycle, source_identity_kind, source_fingerprint_scheme, source_fingerprint)
           VALUES ($1, 'upload', $2, $3, 100, 'ingested', 'deleted', 'audio', 'prepared-media-sha256-v1', $4)`,
          [archivedRecording, workspaceId, student.id, 'a'.repeat(64)],
        );
        await db.query(
          'INSERT INTO transcripts (id, recording_id, storage_uri) VALUES ($1, $2, $3)',
          [archivedTranscript, archivedRecording, 's3://fixture/PRIVATE_ARCHIVE_SOURCE'],
        );
        await db.query('ALTER TABLE jobs DISABLE TRIGGER historical_jobs_read_only');
        await db.query(
          `INSERT INTO jobs (id, student_id, lesson_id, recording_id, transcript_id, state, created_at)
           SELECT $1, $2, $3, $4, $5, 'succeeded', applied_at - interval '1 hour'
           FROM schema_migrations WHERE id = '0044_assignment_step_confirmation_contract'`,
          [randomUUID(), student.id, bare, archivedRecording, archivedTranscript],
        );
        await db.query('ALTER TABLE jobs ENABLE TRIGGER historical_jobs_read_only');
        await db.query(
          `INSERT INTO lesson_memory_entries
            (id, student_id, recording_id, transcript_id, schema_version, generated_at, provider,
             model, status, source_kind, superseded_at, lesson_summary, grammar_reviewed)
           SELECT $1, $2, $3, $4, 'lesson-memory.v1', applied_at - interval '1 hour',
             'openai', 'fixture', 'superseded', 'lesson_transcript', applied_at,
             'PRIVATE_ARCHIVE_NARRATIVE', '[{"name":"Past forms","note":"Used in prompted sentences."}]'::jsonb
           FROM schema_migrations WHERE id = '0044_assignment_step_confirmation_contract'`,
          [randomUUID(), student.id, archivedRecording, archivedTranscript],
        );
        await db.query('COMMIT');
      } catch (error) {
        await db.query('ROLLBACK');
        throw error;
      }
    });
    const regularAnalysis = await insertLessonMemory({
      studentId: student.id,
      status: 'ready',
      withConfirmedSource: true,
      lessonId: regular,
    });
    const scheduledAnalysis = await insertLessonMemory({
      studentId: student.id,
      status: 'ready',
      withConfirmedSource: true,
      lessonId: scheduledLesson,
    });
    const lessonOnlyAnalysis = await insertLessonMemory({
      studentId: student.id,
      status: 'ready',
      withConfirmedSource: true,
      lessonId: lessonOnly,
      homeworkIntent: 'none',
    });
    await withPgClient(async (db) => {
      await db.query(
        `UPDATE assignment_sessions SET transcript_completed_at = $2::timestamptz,
           transcript_completion_history = jsonb_build_array(jsonb_build_object(
             'source', confirmed_snapshot->'source', 'completedAt', $2::timestamptz,
             'studentId', student_id, 'resultingRevision', revision
           ))
         WHERE id = (SELECT assignment_session_id FROM lesson_memory_entries WHERE id = $1)`,
        [lessonOnlyAnalysis, '2025-06-08T09:00:00Z'],
      );
      await db.query(
        `UPDATE lesson_memory_entries SET lesson_summary = $2,
             generated_at = '2025-06-08T09:00:00Z',
             mistake_patterns = '[{"label":"past tense","explanation":"Verb form consistency","confidence":"high",
               "evidence":[{"evidenceQuote":"PRIVATE_TRANSCRIPT_QUOTE"}]}]',
             grammar_reviewed = '[{"name":"Irregular past","note":"Retold yesterday’s events."}]',
             topics_discussed = '[{"topic":"Spoken English","note":"Practiced narrative transitions."}]',
             progress_signals = '[{"label":"Sequence","note":"Used clear time markers."}]',
             student_facts = '[{"fact":"PRIVATE_ANALYSIS_FACT"}]'
         WHERE id = $1`,
        [regularAnalysis, 'Practiced recounting past events.'],
      );
      await db.query(
        `UPDATE lesson_memory_entries SET lesson_summary = 'Practiced final consonants.',
           topics_discussed = '[{"topic":"Spoken English","note":"Practiced C++ vocabulary."}]'
         WHERE id = $1`,
        [lessonOnlyAnalysis],
      );
      // The source was confirmed while the scheduled occurrence was in progress.
      // Its analysis and publication were saved after the scheduled end.
      await db.query(
        `UPDATE assignment_sessions SET created_at = '2025-06-06T09:15:00Z', updated_at = '2025-06-06T09:15:00Z'
         WHERE id = (SELECT assignment_session_id FROM lesson_memory_entries WHERE id = $1)`,
        [scheduledAnalysis],
      );
      await db.query(
        `UPDATE lesson_memory_entries SET generated_at = '2025-06-06T10:30:00Z',
           lesson_summary = 'Practiced time markers.'
         WHERE id = $1`,
        [scheduledAnalysis],
      );
    });

    await insertCanonicalReadyStudentMemorySnapshot({
      studentId: student.id,
      schemaVersion: 'student-memory-snapshot.v1',
      generatedAt: new Date('2025-06-10T09:00:00Z'),
      provider: 'openai',
      model: 'fixture',
      lessonMemoryEntryIds: [regularAnalysis, lessonOnlyAnalysis],
      recentProgress: [{ label: 'Narrative', note: 'Sequenced past events independently.' }],
      recurringIssues: [
        {
          label: 'Endings',
          issueType: 'pronunciation',
          note: 'Review final consonants.',
          confidence: 'high',
        },
      ],
      unresolvedIssues: [
        {
          label: 'Irregular past',
          issueType: 'grammar',
          note: 'Needs spaced retrieval.',
          priority: 'medium',
        },
      ],
      recommendedAssignmentDirections: [
        {
          direction: 'Retell a story about PRIVATE_PERSONAL_DIRECTION',
          rationale: 'Practice irregular past forms using PRIVATE_SNAPSHOT_FACT.',
        },
      ],
      personalFacts: [
        {
          fact: 'PRIVATE_SNAPSHOT_FACT',
          category: 'personal',
          authority: 'student_stated',
          confidence: 'high',
          evidence: [],
          reviewNeeded: false,
        },
      ],
      snapshotSummary: 'PRIVATE_NARRATIVE_OVERVIEW',
    });
    await withPgClient((db) =>
      db.query(
        `INSERT INTO student_memory_snapshots
        (id, student_id, schema_version, generated_at, provider, model, status, lesson_memory_entry_ids, snapshot_summary)
       VALUES ($1, $2, 'student-memory-snapshot.v1', now(), 'openai', 'fixture', 'ready', $3, 'INVALID_SNAPSHOT')`,
        [randomUUID(), other.id, [regularAnalysis]],
      ),
    );

    const app = await makeApp({ ...oauthConfig, billingClient });
    try {
      const { callback } = await authorize(
        new Browser(app.app, user.refreshCookie),
        workspaceId,
        issuer,
        resource,
        billingOAuthParams,
      );
      expect(callback?.statusCode).toBe(303);
      const code = new URL(callback!.headers.location!).searchParams.get('code')!;
      const tokens = await exchange(
        app.app,
        code,
        verifier,
        billingOAuthParams,
        billingAuthorization,
      );
      expect(tokens.statusCode).toBe(200);
      expect(tokens.json().scope).toBe('teaching_context.read');
      const token = tokens.json<{ access_token: string }>().access_token;

      const call = (name: string, args: Record<string, unknown>, bearer: string | null = token) =>
        app.app.inject({
          method: 'POST',
          url: '/mcp',
          headers: {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
          },
          payload: {
            jsonrpc: '2.0',
            id: 119,
            method: 'tools/call',
            params: { name, arguments: args },
          },
        });
      const read = async (name: string, args: Record<string, unknown>) => {
        const response = await call(name, args);
        expect(response.statusCode).toBe(200);
        const result = rpcBody(response).result;
        expect(result?.isError, response.body).not.toBe(true);
        expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
        expect(response.body).not.toMatch(
          /PRIVATE_|INVALID_SNAPSHOT|provenance|transcriptId|recordingId|workspaceId|jobId|snapshotId/,
        );
        return result.structuredContent;
      };

      const lookup = await call('find_student', { name: 'Fixture Date Learner' });
      expect(lookup.statusCode).toBe(200);
      const match = rpcBody(lookup).result.structuredContent;
      expect(match).toMatchObject({ status: 'single', candidates: [{ studentId: student.id }] });
      const studentId = match.candidates[0].studentId;
      const brief = rpcBody(await call('get_student_teaching_context', { studentId })).result
        .structuredContent;
      expect(brief.context.contractVersion).toBe('mcp_teaching_context.v1');
      expect(brief.context.memory).not.toHaveProperty('recommendedAssignmentDirections');

      const snapshotResult = await read('get_student_teaching_snapshot', { studentId });
      expect(snapshotResult.snapshot).not.toHaveProperty('recommendedAssignmentDirections');
      expect(snapshotResult).toMatchObject({
        studentId,
        availability: { state: 'available', lessonReferenceCount: 2 },
        snapshot: {
          generatedAt: '2025-06-10T09:00:00.000Z',
          summary: ['Sequenced past events independently.', 'Review final consonants.'],

          recurringIssues: [{ confidence: 'high' }],
          unresolvedIssues: [{ priority: 'medium' }],
        },
      });
      expect(await read('get_student_teaching_snapshot', { studentId: other.id })).toMatchObject({
        snapshot: null,
        availability: { state: 'repair_required' },
      });
      const empty = await insertStudent({ student: 'No snapshot yet', workspaceId });
      expect(await read('get_student_teaching_snapshot', { studentId: empty.id })).toMatchObject({
        snapshot: null,
        availability: { state: 'absent' },
      });

      const day = { studentId, from: '2025-06-05', to: '2025-06-05' };
      const search = 'search_student_lessons';
      const archivedQuery = { studentId, query: 'Past forms', includeArchivedAnalysis: true };
      const first = await read('list_student_lessons', { ...day, limit: 3 });

      expect(first.lessons[0]).not.toHaveProperty('archivedAnalysisAvailable');
      const archivedPage = await read('list_student_lessons', {
        ...day,
        limit: 1,
        includeArchivedAnalysis: true,
      });
      expect(archivedPage.lessons).toMatchObject([
        { lessonId: bare, analysisAvailable: false, archivedAnalysisAvailable: true },
      ]);
      expect(
        rpcBody(await call('list_student_lessons', { ...day, cursor: archivedPage.nextCursor }))
          .result.isError,
      ).toBe(true);
      expect(await read('get_student_lesson', { studentId, lessonId: bare })).not.toHaveProperty(
        'archivedAnalysis',
      );
      expect(
        await read('get_student_lesson', {
          studentId,
          lessonId: bare,
          includeArchivedAnalysis: true,
        }),
      ).toMatchObject({
        analysis: null,
        archivedAnalysis: {
          evidenceKind: 'pre_cutover_unverified_source',
          grammarReviewed: [{ label: 'Past forms', note: 'Used in prompted sentences.' }],
        },
      });
      expect(await read(search, { studentId, query: archivedQuery.query })).toMatchObject({
        status: 'no_match',
      });
      expect(await read(search, archivedQuery)).toMatchObject({
        lessons: [
          { lessonId: bare, archivedAnalysisAvailable: true, matchedIn: ['archived_analysis'] },
        ],
        coverage: expect.stringContaining('pre-cutover'),
      });
      expect(
        await read(search, { ...archivedQuery, query: 'PRIVATE_ARCHIVE_NARRATIVE' }),
      ).toMatchObject({ status: 'no_match' });
      expect(
        await read('get_student_lesson', {
          studentId,
          lessonId: canceled,
          includeArchivedAnalysis: true,
        }),
      ).toMatchObject({ archivedAnalysis: null });
      expect(
        rpcBody(
          await call('get_student_lesson', {
            studentId: other.id,
            lessonId: bare,
            includeArchivedAnalysis: true,
          }),
        ).result.isError,
      ).toBe(true);

      await withPgClient((db) =>
        db.query(
          `INSERT INTO lesson_memory_entries
             (id, student_id, recording_id, transcript_id, schema_version, generated_at, provider,
              model, status, source_kind, superseded_at, lesson_summary)
           SELECT $1, $2, $3, $4, 'lesson-memory.v1', applied_at - interval '2 hours',
             'openai', 'fixture', 'superseded', 'lesson_transcript', applied_at, 'Conflicting row'
           FROM schema_migrations WHERE id = '0044_assignment_step_confirmation_contract'`,
          [randomUUID(), student.id, archivedRecording, archivedTranscript],
        ),
      );
      expect(
        await read('get_student_lesson', {
          studentId,
          lessonId: bare,
          includeArchivedAnalysis: true,
        }),
      ).toMatchObject({
        analysis: null,
        archivedAnalysis: null,
        lesson: { archivedAnalysisAvailable: false },
      });
      expect(await read(search, archivedQuery)).toMatchObject({ status: 'no_match' });
      expect(first.timezone).toBe('Asia/Ho_Chi_Minh');
      expect(first.lessons.map((lesson: { lessonId: string }) => lesson.lessonId)).toEqual([
        bare,
        canceled,
        lessonOnly,
      ]);
      expect(first.lessons).toMatchObject([
        {
          date: '2025-06-05',
          taught: true,
          status: 'completed',
          analysisAvailable: false,
          publishedHomeworkAvailable: false,
        },
        {
          date: '2025-06-05',
          taught: false,
          status: 'canceled',
          analysisAvailable: false,
          publishedHomeworkAvailable: false,
        },
        {
          date: '2025-06-05',
          taught: true,
          status: 'completed',
          analysisAvailable: true,
          publishedHomeworkAvailable: false,
        },
      ]);
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(
        await read('list_student_lessons', { ...day, cursor: first.nextCursor }),
      ).toMatchObject({
        lessons: [
          {
            lessonId: regular,
            date: '2025-06-05',
            analysisAvailable: true,
            publishedHomeworkAvailable: true,
          },
        ],
        nextCursor: null,
      });
      expect(await read('list_student_lessons', { studentId, to: '2025-06-04' })).toMatchObject({
        lessons: [{ lessonId: previousDate, date: '2025-06-04' }],
      });

      expect(await read(search, { ...day, query: 'pAsT tense' })).toMatchObject({
        status: 'matches',
        timezone: 'Asia/Ho_Chi_Minh',
        lessons: [
          {
            lessonId: regular,
            date: '2025-06-05',
            taught: true,
            sourceUrl,
            homeworkUrl,
            matchedIn: ['lesson_title', 'saved_analysis', 'published_homework'],
          },
        ],
        nextCursor: null,
      });
      expect(await read(search, { studentId, query: 'holiday idioms' })).toMatchObject({
        status: 'matches',
        lessons: [{ lessonId: regular, matchedIn: ['published_homework'], homeworkUrl }],
      });
      expect(await read(search, { studentId, query: 'C++' })).toMatchObject({
        status: 'matches',
        lessons: [{ lessonId: lessonOnly, matchedIn: ['saved_analysis'], homeworkUrl: null }],
      });
      const searchArgs = { ...day, query: 'spoken English', limit: 1 };
      const searchPage = await read(search, searchArgs);
      expect(searchPage.lessons).toMatchObject([{ lessonId: lessonOnly }]);
      expect(searchPage.nextCursor).toEqual(expect.any(String));
      const continuation = { ...searchArgs, cursor: searchPage.nextCursor };
      expect(await read(search, continuation)).toMatchObject({
        lessons: [{ lessonId: regular, date: '2025-06-05', matchedIn: ['saved_analysis'] }],
        nextCursor: null,
      });
      for (const changed of [
        { query: 'different phrase' },
        { studentId: other.id },
        { from: '2025-06-04' },
        { includeArchivedAnalysis: true },
        { cursor: first.nextCursor },
      ]) {
        expect(rpcBody(await call(search, { ...continuation, ...changed })).result.isError).toBe(
          true,
        );
      }
      for (const query of [
        'past tens',
        'holiday %',
        'topic',
        'English Practiced',
        'Future',
        'Foreign',
        'Second learner only',
        'PRIVATE_LESSON_NOTES',
        'PRIVATE_JOB_BODY',
        'PRIVATE_DRAFT',
        'PRIVATE_TRANSCRIPT_QUOTE',
        'PRIVATE_ANALYSIS_FACT',
      ]) {
        expect(await read(search, { studentId, query })).toMatchObject({
          status: 'no_match',
          coverage: expect.stringContaining('may lack searchable analysis or homework metadata'),
          lessons: [],
          nextCursor: null,
        });
      }
      expect(
        await read(search, { studentId: other.id, query: 'Second learner only' }),
      ).toMatchObject({
        status: 'matches',
        lessons: [{ title: 'Second learner only', matchedIn: ['lesson_title'] }],
      });
      expect(await read(search, { studentId: other.id, query: 'holiday idioms' })).toMatchObject({
        status: 'no_match',
      });
      expect(await read(search, { studentId, query: 'Canceled' })).toMatchObject({
        lessons: [{ lessonId: canceled, taught: false, matchedIn: ['lesson_title'] }],
      });
      expect(
        rpcBody(await call(search, { studentId: foreign.id, query: 'Foreign' })).result,
      ).toEqual(rpcBody(await call(search, { studentId: randomUUID(), query: 'Foreign' })).result);

      expect(await read('get_student_lesson', { studentId, lessonId: regular })).toMatchObject({
        lesson: { lessonId: regular, date: '2025-06-05', taught: true },
        sourceUrl,
        analysis: {
          generatedAt: '2025-06-08T09:00:00.000Z',
          summary: 'Practiced recounting past events.',
          mistakes: [{ confidence: 'high' }],
          grammarReviewed: [{ label: 'Irregular past', note: 'Retold yesterday’s events.' }],
          progress: [{ label: 'Sequence', note: 'Used clear time markers.' }],
        },
        homework: {
          url: homeworkUrl,
          publishedAt: '2025-06-07T13:00:00.000Z',
          summary: 'Past-tense practice.',
        },
      });
      expect(await read('get_student_lesson', { studentId, lessonId: lessonOnly })).toMatchObject({
        lesson: { lessonId: lessonOnly, taught: true },
        analysis: { summary: 'Practiced final consonants.' },
        homework: null,
      });
      expect(await read('get_student_lesson', { studentId, lessonId: bare })).toMatchObject({
        lesson: { status: 'completed', taught: true },
        analysis: null,
        homework: null,
      });
      expect(await read('get_student_lesson', { studentId, lessonId: canceled })).toMatchObject({
        lesson: { status: 'canceled', taught: false },
        analysis: null,
        homework: null,
      });

      const notFound = rpcBody(
        await call('get_student_lesson', { studentId, lessonId: randomUUID() }),
      ).result;
      expect(notFound).toMatchObject({ isError: true });
      for (const [id, lessonId] of [
        [student.id, future],
        [student.id, foreignLesson],
        [other.id, regular],
        [foreign.id, foreignLesson],
      ]) {
        expect(
          rpcBody(await call('get_student_lesson', { studentId: id, lessonId })).result,
        ).toEqual(notFound);
      }
      for (const name of ['get_student_teaching_snapshot', 'list_student_lessons']) {
        const denied = rpcBody(await call(name, { studentId: foreign.id })).result;
        expect(denied).toEqual(rpcBody(await call(name, { studentId: randomUUID() })).result);
        expect(denied.structuredContent).toBeUndefined();
        expect(denied.isError).toBe(true);
      }
      for (const args of [
        { ...day, studentId: other.id, cursor: first.nextCursor },
        { ...day, from: '2025-06-04', cursor: first.nextCursor },
        { ...day, to: '2025-06-04' },
      ]) {
        expect(rpcBody(await call('list_student_lessons', args)).result.isError).toBe(true);
      }

      expect(
        await read('list_student_lessons', {
          studentId,
          from: '2025-06-06',
          to: '2025-06-06',
        }),
      ).toMatchObject({
        lessons: [
          {
            lessonId: scheduledLesson,
            status: 'scheduled',
            taught: false,
            analysisAvailable: true,
            publishedHomeworkAvailable: true,
          },
        ],
      });
      expect(
        await read('get_student_lesson', { studentId, lessonId: scheduledLesson }),
      ).toMatchObject({
        lesson: { lessonId: scheduledLesson, status: 'scheduled', taught: false },
        analysis: { summary: 'Practiced time markers.' },
        homework: { url: scheduledHomeworkUrl },
      });

      const dir = await mkdtemp(join(tmpdir(), 'mcp-homework-'));
      vi.stubEnv('FILESYSTEM_UPLOAD_DIR', dir);
      vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
      try {
        await mkdir(join(dir, 'drafts/content'), { recursive: true });
        const published = freshAssignmentFixture();
        const newer = {
          ...published,
          teacherRationale: null,
          learnerRationale: 'Newer draft benefit.',
        };
        const save = async (assignment: typeof published, workingVersion: number) => {
          const contentHash = assignmentHash(assignment);
          await writeFile(
            join(dir, 'drafts/content', contentHash + '.json'),
            serializeAssignmentV1(assignment),
          );
          return {
            format: 'assignment_v1',
            schemaVersion: 1,
            serializationVersion: 1,
            workingVersion,
            contentHash,
            storageUri: `local://drafts/content/${contentHash}.json`,
          };
        };
        const frozen = await save(published, 1);
        const draft = await save(newer, 2);
        const prompt = randomUUID();
        const draftId = randomUUID();
        const selected = randomUUID();
        const url = 'https://example.test/published/frozen';
        await withPgClient(async (db) => {
          await db.query(
            `INSERT INTO prompt_packages (id, recording_id, transcript_id, student_id, template_version, storage_uri, request_envelope)
            VALUES ($1,$2,$3,$4,'v1','local://prompts/homework',$5)`,
            [
              prompt,
              archivedRecording,
              archivedTranscript,
              studentId,
              promptPackageFixture().requestEnvelope,
            ],
          );
          await db.query(
            `INSERT INTO drafts (id,prompt_package_id,student_id,storage_uri,working_version,content_hash,format)
            VALUES ($1,$2,$3,$4,2,$5,'assignment_v1')`,
            [draftId, prompt, studentId, draft.storageUri, draft.contentHash],
          );
        });
        const publish = (
          id: string,
          link: string,
          artifact: typeof frozen,
          hash = artifact.contentHash,
        ) =>
          withPgClient((db) =>
            db.query(
              `INSERT INTO jobs (id, student_id, lesson_id, prompt_package_id, draft_id, state,
              html_url, assignment_artifact, assignment_renderer_version, finished_at,
              publish_target, publication_sequence, published_content_hash)
             VALUES ($1,$2,$3,$4,$5,'succeeded',$6,$7,2,clock_timestamp(),'html',$8,$9)`,
              [
                id,
                studentId,
                regular,
                prompt,
                draftId,
                link,
                artifact,
                artifact.workingVersion,
                hash,
              ],
            ),
          );
        await publish(selected, url, frozen);
        const detail = { studentId, lessonId: regular };
        const full = { ...detail, fullHomeworkPublicationId: selected };
        const notes = (await read('get_student_lesson', detail)).homework;
        expect(notes).toMatchObject({
          url,
          publicationId: selected,
          teacherNotesStatus: 'available',
          teacherRationale: published.teacherRationale,
        });
        expect(notes).not.toHaveProperty('assignment');
        expect(JSON.stringify(notes)).not.toContain(published.learnerRationale);
        for (const result of [
          await read('list_student_lessons', day),
          await read(search, { studentId, query: 'Past tense' }),
        ]) {
          expect(JSON.stringify(result)).not.toMatch(
            /teacherRationale|publicationId|ESL24_TEACHER_ONLY|learnerRationale/,
          );
        }
        await publish(randomUUID(), 'https://example.test/next', draft);
        expect((await read('get_student_lesson', detail)).homework).toMatchObject({
          teacherNotesStatus: 'not_saved',
          teacherRationale: null,
        });
        const saved = (await read('get_student_lesson', full)).homework;
        expect(saved.url).toBe(url);
        expect(saved.assignment).toEqual(published);
        for (const args of [
          { ...full, studentId: other.id },
          { ...full, lessonId: scheduledLesson },
          { ...full, studentId: foreign.id, lessonId: foreignLesson },
        ]) {
          expect(rpcBody(await call('get_student_lesson', args)).result).toEqual(notFound);
        }
        const foreignAccess = (await issue(new Browser(testApp.app, foreignUser.refreshCookie)))
          .access_token;
        expect(rpcBody(await call('get_student_lesson', full, foreignAccess)).result).toEqual(
          notFound,
        );
        await writeFile(
          join(dir, 'drafts/content', draft.contentHash + '.json'),
          serializeAssignmentV1(published),
        );
        const unavailable = (await read('get_student_lesson', detail)).homework;
        expect(unavailable).toMatchObject({
          url: 'https://example.test/next',
          teacherNotesStatus: 'unavailable',
          teacherRationale: null,
        });
        const mismatch = randomUUID();
        await publish(mismatch, 'https://example.test/mismatch', frozen, draft.contentHash);
        const unverified = (
          await read('get_student_lesson', { ...detail, fullHomeworkPublicationId: mismatch })
        ).homework;
        expect(unverified).toMatchObject({
          url: 'https://example.test/mismatch',
          teacherNotesStatus: 'unavailable',
          teacherRationale: null,
        });
        expect(unverified).not.toHaveProperty('assignment');
        await withPgClient((db) =>
          db.query(
            "UPDATE workspace_memberships SET role='viewer' WHERE user_id=$1 AND workspace_id=$2",
            [user.userId, workspaceId],
          ),
        );
        const restricted = (await read('get_student_lesson', full)).homework;
        expect(restricted).toMatchObject({
          teacherNotesStatus: 'unavailable',
          teacherRationale: null,
        });
        expect(restricted).not.toHaveProperty('assignment');
        expect((await read('get_student_lesson', detail)).homework.teacherRationale).toBeNull();
      } finally {
        vi.unstubAllEnvs();
        await rm(dir, { recursive: true, force: true });
      }
      const legacyLesson = randomUUID();
      const afterClockChange = randomUUID();
      await withPgClient(async (db) => {
        await db.query(
          "UPDATE workspace_business_settings SET timezone = 'America/Havana' WHERE workspace_id = $1",
          [workspaceId],
        );
        await db.query(
          `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at, status)
           VALUES ($1, $3, NULL, '2025-11-02T04:30:00Z', 'completed'),
                  ($2, $3, $4, '2025-11-02T05:30:00Z', 'completed')`,
          [legacyLesson, afterClockChange, student.id, workspaceId],
        );
      });
      const repeatedMidnight = { studentId, from: '2025-11-02', to: '2025-11-02' };
      const repeats = await read('list_student_lessons', repeatedMidnight);
      expect(repeats.lessons).toMatchObject([
        { lessonId: afterClockChange, date: '2025-11-02', startsAt: '2025-11-02T05:30:00.000Z' },
        { lessonId: legacyLesson, date: '2025-11-02', startsAt: '2025-11-02T04:30:00.000Z' },
      ]);
      expect(
        await read('list_student_lessons', {
          studentId,
          from: '2025-11-01',
          to: '2025-11-01',
        }),
      ).toMatchObject({ lessons: [] });
      expect(await read('get_student_lesson', { studentId, lessonId: legacyLesson })).toMatchObject(
        {
          lesson: { lessonId: legacyLesson, date: '2025-11-02', taught: true },
        },
      );
      const foreignToken = (await issue(new Browser(testApp.app, foreignUser.refreshCookie)))
        .access_token;
      expect(
        rpcBody(await call('list_student_lessons', repeatedMidnight, foreignToken)).result,
      ).toEqual(notFound);
      expect(
        rpcBody(await call(search, { studentId, query: 'past tense' }, foreignToken)).result,
      ).toEqual(notFound);
      expect(
        rpcBody(
          await call('get_student_lesson', { studentId, lessonId: legacyLesson }, foreignToken),
        ).result,
      ).toEqual(notFound);

      const adapter = new McpOAuthAdapter('AccessToken');
      const payload = await adapter.find(token);
      expect(payload).toBeTruthy();
      const deniedToken = randomUUID();
      await adapter.upsert(
        deniedToken,
        { ...payload!, jti: deniedToken, scope: 'billing.read' },
        900,
      );
      for (const [name, args] of [
        ['get_student_teaching_snapshot', { studentId }],
        ['list_student_lessons', day],
        [search, { studentId, query: 'past tense' }],
        ['get_student_lesson', { studentId, lessonId: regular }],
      ] as const) {
        expect((await call(name, args, deniedToken)).statusCode).toBe(401);
        const anonymous = rpcBody(await call(name, args, null)).result;
        expect(anonymous.isError).toBe(true);
        expect(anonymous.structuredContent).toBeUndefined();
        expect(anonymous._meta['mcp/www_authenticate'][0]).toContain('teaching_context.read');
      }
    } finally {
      await app.app.close();
    }
  });

  it('validates browser Origin before MCP discovery or authenticated execution', async () => {
    const user = await seedUser();
    const token = (await issue(new Browser(testApp.app, user.refreshCookie))).access_token;
    const student = await insertStudent({
      student: 'Origin Learner',
      workspaceId: user.workspaceIds[0],
    });
    const post = (origin: string | undefined, method: 'tools/list' | 'tools/call') =>
      testApp.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          ...(origin === undefined ? {} : { origin }),
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method,
          params:
            method === 'tools/list'
              ? {}
              : {
                  name: 'get_student_teaching_context',
                  arguments: { studentId: student.id },
                },
        },
      });

    for (const allowed of [undefined, new URL(resource).origin]) {
      expect((await post(allowed, 'tools/list')).statusCode).toBe(200);
      expect((await post(allowed, 'tools/call')).statusCode).toBe(200);
    }
    for (const rejected of [
      'https://attacker.example',
      'null',
      'not-an-origin',
      'http://127.0.0.1:3000/path',
      'http://127.0.0.1:3000, https://attacker.example',
    ]) {
      for (const method of ['tools/list', 'tools/call'] as const) {
        const response = await post(rejected, method);
        expect(response.statusCode).toBe(403);
        expect(response.headers['www-authenticate']).toBeUndefined();
      }
      expect(
        (
          await testApp.app.inject({
            method: 'GET',
            url: '/mcp',
            headers: {
              origin: rejected,
              authorization: `Bearer ${token}`,
            },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await testApp.app.inject({
          method: 'GET',
          url: '/mcp',
          headers: {
            origin: new URL(resource).origin,
            authorization: `Bearer ${token}`,
          },
        })
      ).statusCode,
    ).toBe(405);
    expect(
      (
        await testApp.app.inject({
          method: 'GET',
          url: '/mcp',
          headers: {
            origin: 'https://attacker.example',
            'x-forwarded-host': 'attacker.example',
            'x-forwarded-proto': 'https',
            authorization: `Bearer ${token}`,
          },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('logs only safe database failure codes for both tools and credential verification', async () => {
    const user = await seedUser();
    const token = (await issue(new Browser(testApp.app, user.refreshCookie))).access_token;
    const student = await insertStudent({
      student: 'Private Learner',
      workspaceId: user.workspaceIds[0],
    });
    const originalQuery = PgClient.prototype.query;
    const querySpy = vi.spyOn(PgClient.prototype, 'query');
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const failure = Object.assign(
      new Error('permission denied for table students; Private Learner'),
      {
        code: '42501',
      },
    );
    failure.stack = 'private SQL and learner data in database exception stack';
    let failingTable = 'students';
    querySpy.mockImplementation(function (this: PgClient, ...args) {
      if (typeof args[0] === 'string' && args[0].includes(`FROM ${failingTable}`)) {
        return Promise.reject(failure);
      }
      return Reflect.apply(originalQuery, this, args);
    });
    const call = (name: string, args: Record<string, string>) =>
      testApp.app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      });
    try {
      for (const [name, args] of [
        ['find_student', { name: 'Private Learner' }],
        ['get_student_teaching_context', { studentId: student.id }],
      ] as const) {
        const response = await call(name, args);
        expect(response.statusCode).toBe(200);
        expect(response.body).toContain('Teaching context unavailable.');
      }
      failingTable = 'mcp_oauth_artifacts';
      const denied = await call('find_student', { name: 'Private Learner' });
      expect(denied.statusCode).toBe(401);
      expect(denied.headers['www-authenticate']).toContain('resource_metadata=');
      expect(errorSpy).toHaveBeenCalledTimes(3);
      for (const [message, fields] of errorSpy.mock.calls) {
        expect(message).toBe('Sensitive Postgres operation failed');
        expect(fields).toEqual({ component: 'pg', event: 'sensitive_pg_failed', code: '42501' });
      }
      expect(JSON.stringify([errorSpy.mock.calls, warnSpy.mock.calls, denied.body])).not.toMatch(
        /permission denied|Private Learner|private SQL|SELECT|stack/i,
      );
    } finally {
      querySpy.mockRestore();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('publishes discovery and keeps bearer secrets out of persisted artifact keys', async () => {
    expect(getProtectedResourceMetadataUrl('https://esl-pipeline.run.place/api/mcp')).toBe(
      'https://esl-pipeline.run.place/.well-known/oauth-protected-resource/api/mcp',
    );
    const canonicalMetadata = await testApp.app.inject(
      new URL(canonicalResourceMetadataUrl).pathname,
    );
    expect(canonicalMetadata.statusCode).toBe(200);
    expect(canonicalMetadata.headers['content-type']).toContain('application/json');
    expect(canonicalMetadata.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      scopes_supported: ['teaching_context.read'],
    });
    const compatibilityMetadata = await testApp.app.inject('/.well-known/oauth-protected-resource');
    expect(compatibilityMetadata.statusCode).toBe(200);
    expect(compatibilityMetadata.headers['content-type']).toContain('application/json');
    expect(compatibilityMetadata.json()).toEqual(canonicalMetadata.json());
    const discovery = await new Browser(testApp.app).request(
      'GET',
      `${issuer}/.well-known/oauth-authorization-server`,
    );
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json()).toMatchObject({
      issuer,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: expect.arrayContaining(['S256']),
      authorization_endpoint: `${issuer}/auth`,
      token_endpoint: `${issuer}/token`,
      revocation_endpoint: `${issuer}/token/revocation`,
      scopes_supported: ['teaching_context.read'],
    });
    expect(discovery.json()).not.toHaveProperty('dpop_signing_alg_values_supported');
    expect(discovery.json()).not.toHaveProperty('userinfo_endpoint');
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    await withPgClient(async (client) => {
      const rows = await client.query<{ id_hash: string; payload: unknown }>(
        "SELECT id_hash, payload FROM mcp_oauth_artifacts WHERE kind IN ('AccessToken', 'RefreshToken')",
      );
      expect(rows.rows.length).toBeGreaterThan(0);
      for (const row of rows.rows) {
        expect(row.id_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(JSON.stringify(row.payload)).not.toContain(issued.access_token);
        expect(JSON.stringify(row.payload)).not.toContain(issued.refresh_token);
      }
    });
  });

  it('cuts OAuth over and back without accepting credentials from the other resource', async () => {
    const oldConfig = {
      ...oauthConfig,
      issuer: 'https://esl-pipeline.run.place/api/oauth',
      resource: 'https://esl-pipeline.run.place/api/mcp',
      allowHttpForTests: false,
    };
    const newConfig = {
      ...oldConfig,
      issuer: 'https://app.eslpipeline.com/api/oauth',
      resource: 'https://app.eslpipeline.com/api/mcp',
    };
    const oldApp = await makeApp(oldConfig);
    const newApp = await makeApp(newConfig);
    try {
      const user = await seedUser();
      const issueAt = async (target: TestApp, config: McpOAuthConfig) => {
        const browser = new Browser(target.app, user.refreshCookie, new URL(config.issuer).origin);
        const { callback } = await authorize(
          browser,
          user.workspaceIds[0],
          config.issuer,
          config.resource,
        );
        expect(callback?.statusCode).toBe(303);
        const callbackUrl = new URL(callback!.headers.location!);
        expect(callbackUrl.searchParams.get('iss')).toBe(config.issuer);
        const response = await browser.request(
          'POST',
          `${config.issuer}/token`,
          new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: clientId,
            redirect_uri: redirectUri,
            code: callbackUrl.searchParams.get('code')!,
            code_verifier: verifier,
            resource: config.resource,
          }).toString(),
        );
        expect(response.statusCode).toBe(200);
        return response.json() as { access_token: string; refresh_token: string };
      };
      const oldTokens = await issueAt(oldApp, oldConfig);
      const newTokens = await issueAt(newApp, newConfig);
      const oldGrant = await verifyMcpOAuthCredential(
        oldApp.provider,
        oldTokens.access_token,
        oldConfig,
      );
      const newGrant = await verifyMcpOAuthCredential(
        newApp.provider,
        newTokens.access_token,
        newConfig,
      );
      expect(oldGrant).not.toBeNull();
      expect(newGrant).not.toBeNull();
      expect((await getMcpProfile(oldGrant!))?.id).toBe((await getMcpProfile(newGrant!))?.id);
      expect(
        await verifyMcpOAuthCredential(newApp.provider, oldTokens.access_token, newConfig),
      ).toBeNull();
      expect(
        await verifyMcpOAuthCredential(oldApp.provider, newTokens.access_token, oldConfig),
      ).toBeNull();
      for (const [target, config, foreignTokens, foreignResource] of [
        [newApp, newConfig, oldTokens, oldConfig.resource],
        [oldApp, oldConfig, newTokens, newConfig.resource],
      ] as const) {
        const metadata = await target.app.inject('/.well-known/oauth-protected-resource/api/mcp');
        expect(metadata.json()).toMatchObject({
          resource: config.resource,
          authorization_servers: [config.issuer],
        });
        const browser = new Browser(target.app, undefined, new URL(config.issuer).origin);
        for (const requestedResource of [foreignResource, config.resource]) {
          const response = await browser.request(
            'POST',
            `${config.issuer}/token`,
            new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: clientId,
              refresh_token: foreignTokens.refresh_token,
              resource: requestedResource,
            }).toString(),
          );
          expect(response.statusCode).toBe(400);
          expect(response.json()).not.toHaveProperty('access_token');
        }
        const rpc = await target.app.inject({
          method: 'POST',
          url: '/mcp',
          headers: {
            origin: new URL(foreignResource).origin,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
          },
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        });
        expect(rpc.statusCode).toBe(403);
      }
    } finally {
      await oldApp.app.close();
      await newApp.app.close();
    }
  });

  it('accepts ChatGPT CIMD metadata without registering another user identity', async () => {
    const metadata = {
      client_id: 'https://chatgpt.com/oauth/client.json',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_name: 'ChatGPT',
    };
    const fetched: string[] = [];
    const cimdApp = await makeApp({
      ...oauthConfig,
      clients: undefined,
      fetch: async (input) => {
        fetched.push(String(input));
        return new Response(JSON.stringify(metadata), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      const user = await seedUser();
      const browser = new Browser(cimdApp.app, user.refreshCookie);
      const response = await browser.request(
        'GET',
        authorizeUrl({
          client_id: metadata.client_id,
          redirect_uri: metadata.redirect_uris[0]!,
        }),
      );
      expect(response.statusCode).toBe(303);
      expect(response.headers.location).toMatch(/^\/api\/oauth\/interaction\//);
      expect(fetched).toContain(metadata.client_id);
      const consent = await follow(browser, response);
      expect(consent.statusCode).toBe(200);
      expect(consent.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; base-uri 'none'; frame-ancestors 'none'",
      );
      expect(consent.headers['referrer-policy']).toBe('no-referrer');
    } finally {
      await cimdApp.app.close();
    }
  });

  it('accepts the exact Codex desktop CIMD client only with its constrained loopback callback', async () => {
    const desktopClientId = 'https://chatgpt.com/oauth/codex/client.json';
    const webClientId = 'https://chatgpt.com/oauth/client.json';
    const callbackClientId = 'https://chatgpt.com/oauth/callback-42/client.json';
    const arbitraryClientId = 'https://chatgpt.com/oauth/codex-copy/client.json';
    const desktopMetadata = {
      client_id: desktopClientId,
      client_name: 'Codex',
      application_type: 'native',
      redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      token_endpoint_auth_methods_supported: ['none'],
    };
    const clientMetadata = new Map<string, Record<string, unknown>>([
      [desktopClientId, desktopMetadata],
      [
        webClientId,
        {
          client_id: webClientId,
          client_name: 'ChatGPT',
          redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      ],
      [
        callbackClientId,
        {
          client_id: callbackClientId,
          client_name: 'ChatGPT connector',
          redirect_uris: ['https://chatgpt.com/connector/oauth/callback-42'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      ],
      [
        arbitraryClientId,
        {
          ...desktopMetadata,
          client_id: arbitraryClientId,
          redirect_uris: ['http://127.0.0.1/callback'],
        },
      ],
    ]);
    const fetched: string[] = [];
    const cimdApp = await makeApp({
      ...oauthConfig,
      clients: undefined,
      fetch: async (input) => {
        const clientId = String(input);
        fetched.push(clientId);
        const metadata = clientMetadata.get(clientId);
        return metadata
          ? new Response(JSON.stringify(metadata), {
              headers: { 'content-type': 'application/json' },
            })
          : new Response('Not found', { status: 404 });
      },
    });
    try {
      const user = await seedUser();
      const requestAuthorization = (
        clientId: string,
        redirectUri: string,
        browser = new Browser(cimdApp.app, user.refreshCookie),
      ) => browser.request('GET', authorizeUrl({ client_id: clientId, redirect_uri: redirectUri }));

      for (const redirectUri of [
        'http://127.0.0.1:57549/callback',
        'http://127.0.0.1:49152/callback',
      ]) {
        const browser = new Browser(cimdApp.app, user.refreshCookie);
        const response = await requestAuthorization(desktopClientId, redirectUri, browser);
        expect(response.statusCode).toBe(303);
        expect(response.headers.location).toMatch(/^\/api\/oauth\/interaction\//);
        const consent = await follow(browser, response);
        expect(consent.statusCode).toBe(200);
        expect(consent.headers['content-security-policy']).toBe(
          `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${new URL(redirectUri).origin}; base-uri 'none'; frame-ancestors 'none'`,
        );
      }

      for (const redirectUri of [
        'http://127.0.0.2:57549/callback',
        'http://localhost:57549/callback',
        'http://[::1]:57549/callback',
        'https://127.0.0.1:57549/callback',
        'http://127.0.0.1/callback',
        'http://127.0.0.1:not-a-port/callback',
        'http://127.0.0.1:0/callback',
        'http://127.0.0.1:65536/callback',
        'http://127.0.0.1:57549/other',
        'http://127.0.0.1:57549/callback?next=https://attacker.example',
        'http://127.0.0.1:57549/callback#fragment',
        'http://user:password@127.0.0.1:57549/callback',
        'https://chatgpt.com/connector_platform_oauth_redirect',
      ]) {
        const response = await requestAuthorization(desktopClientId, redirectUri);
        expect(response.statusCode).toBe(400);
      }

      for (const [clientId, redirectUri] of [
        [webClientId, 'http://127.0.0.1:57549/callback'],
        [callbackClientId, 'http://127.0.0.1:57549/callback'],
        [arbitraryClientId, 'http://127.0.0.1:57549/callback'],
        [desktopClientId, 'https://chatgpt.com/connector/oauth/callback-42'],
      ]) {
        const response = await requestAuthorization(clientId!, redirectUri!);
        expect(response.statusCode).toBe(400);
      }

      const browser = new Browser(cimdApp.app, user.refreshCookie);
      const callbackResponse = await requestAuthorization(
        callbackClientId,
        'https://chatgpt.com/connector/oauth/callback-42',
        browser,
      );
      expect(callbackResponse.statusCode).toBe(303);
      const consent = await follow(browser, callbackResponse);
      expect(consent.statusCode).toBe(200);
      expect(consent.headers['content-security-policy']).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https://chatgpt.com; base-uri 'none'; frame-ancestors 'none'",
      );
      expect(fetched).toContain(desktopClientId);
      expect(fetched).toContain(webClientId);
      expect(fetched).toContain(callbackClientId);
      expect(fetched).toContain(arbitraryClientId);
    } finally {
      await cimdApp.app.close();
    }
  });

  it.each([
    'missing cookie',
    'missing signature',
    'invalid signature',
    'expired',
    'consumed',
    'mismatched URL',
  ])('offers safe connection recovery for %s without granting access', async (condition) => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const consent = await follow(browser, await browser.request('GET', authorizeUrl()));
    expect(consent.statusCode).toBe(200);
    const confirmPath = /action="([^"]+)"/.exec(consent.body)![1]!;
    const interactionPath = confirmPath.replace(/\/confirm$/, '');
    const uid = interactionPath.split('/').at(-1)!;
    let cookieHeader = browser.cookieHeaderFor(interactionPath);
    if (condition === 'missing cookie') {
      cookieHeader = cookieHeader
        .split('; ')
        .filter((pair) => !pair.startsWith('mcp_oauth_interaction'))
        .join('; ');
    } else if (condition === 'missing signature') {
      cookieHeader = cookieHeader
        .split('; ')
        .filter((pair) => !pair.startsWith('mcp_oauth_interaction.sig='))
        .join('; ');
    } else if (condition === 'invalid signature') {
      cookieHeader = cookieHeader.replace(
        /mcp_oauth_interaction\.sig=[^;]+/,
        'mcp_oauth_interaction.sig=invalid',
      );
    } else if (condition === 'expired') {
      await withPgClient(async (db) =>
        db.query(
          "UPDATE mcp_oauth_artifacts SET expires_at = NOW() - INTERVAL '1 second' WHERE kind = 'Interaction' AND id_hash = $1",
          [createHash('sha256').update(uid).digest('hex')],
        ),
      );
    } else if (condition === 'consumed') {
      const interaction = await testApp.provider.Interaction.find(uid);
      await interaction!.destroy();
    }
    const path =
      condition === 'mismatched URL'
        ? interactionPath.replace(uid, 'another-attempt')
        : interactionPath;
    for (const method of ['GET', 'POST'] as const) {
      const response = await testApp.app.inject({
        method,
        url: internalPath(method === 'POST' ? `${path}/confirm` : path),
        headers: { host: '127.0.0.1:3000', cookie: cookieHeader },
      });
      expect(response.statusCode).toBe(400);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['referrer-policy']).toBe('no-referrer');
      expect(response.headers['content-security-policy']).toContain("form-action 'none'");
      expect(response.headers.location).toBeUndefined();
      expect(response.body).toContain('Return to ChatGPT and start Connect again.');
      expect(response.body).toContain('same browser profile');
      for (const secret of [uid, user.userId, user.refreshCookie, 'another-attempt']) {
        expect(response.body).not.toContain(secret);
      }
    }
    const grants = await withPgClient(async (db) => db.query('SELECT id FROM mcp_oauth_grants'));
    expect(grants.rowCount).toBe(0);
  });

  it('still requires the displayed consent CSRF when the interaction cookie is valid', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const consent = await follow(browser, await browser.request('GET', authorizeUrl()));
    const path = /action="([^"]+)"/.exec(consent.body)![1]!;
    const fields = Object.fromEntries(
      ['csrf', 'offeredWorkspaceIds', 'workspaceId'].map((name) => [
        name,
        new RegExp(`name="${name}" value="([^"]+)"`).exec(consent.body)![1]!,
      ]),
    );
    for (const csrf of ['', 'forged-csrf']) {
      const response = await browser.request(
        'POST',
        path,
        new URLSearchParams({ ...fields, csrf }).toString(),
      );
      expect(response.statusCode).toBe(403);
      expect(response.json()).toEqual({ error: 'invalid_csrf' });
    }
    const grants = await withPgClient(async (db) => db.query('SELECT id FROM mcp_oauth_grants'));
    expect(grants.rowCount).toBe(0);
  });

  it('does not turn unexpected interaction failures into session recovery or log premature authorization', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const consent = await follow(browser, await browser.request('GET', authorizeUrl()));
    const path = /action="([^"]+)"/.exec(consent.body)![1]!;
    const fields = Object.fromEntries(
      ['csrf', 'offeredWorkspaceIds', 'workspaceId'].map((name) => [
        name,
        new RegExp(`name="${name}" value="([^"]+)"`).exec(consent.body)![1]!,
      ]),
    );
    const resultSpy = vi
      .spyOn(testApp.provider, 'interactionResult')
      .mockRejectedValue(new Error('save failed'));
    const infoSpy = vi.spyOn(logger, 'info');
    try {
      const response = await browser.request('POST', path, new URLSearchParams(fields).toString());
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain('Start a new connection');
      expect(
        infoSpy.mock.calls.filter(([, fields]) => fields?.event === 'mcp_oauth_authorized'),
      ).toHaveLength(0);
    } finally {
      resultSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it('correlates saved consent and rejects repeated confirmation without creating another grant', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const infoSpy = vi.spyOn(logger, 'info');
    try {
      const { consent, callback } = await authorize(browser);
      expect(callback?.statusCode).toBe(303);
      const markers = infoSpy.mock.calls.filter(
        ([, fields]) => fields?.event === 'mcp_oauth_authorized',
      );
      expect(markers).toHaveLength(1);
      expect(markers[0]![1]).toMatchObject({
        requestId: expect.any(String),
        grantRef: expect.any(String),
      });
      const path = /action="([^"]+)"/.exec(consent.body)![1]!;
      const fields = Object.fromEntries(
        ['csrf', 'offeredWorkspaceIds', 'workspaceId'].map((name) => [
          name,
          new RegExp(`name="${name}" value="([^"]+)"`).exec(consent.body)![1]!,
        ]),
      );
      const response = await browser.request('POST', path, new URLSearchParams(fields).toString());
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain('Return to ChatGPT and start Connect again.');
      expect(
        infoSpy.mock.calls.filter(([, fields]) => fields?.event === 'mcp_oauth_authorized'),
      ).toHaveLength(1);
      const grants = await withPgClient(async (db) => db.query('SELECT id FROM mcp_oauth_grants'));
      expect(grants.rowCount).toBe(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it('uses the externally mounted interaction path for browser cookies and discovery-driven scope', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const discovery = (
      await browser.request('GET', `${issuer}/.well-known/openid-configuration`)
    ).json();
    const metadata = (
      await browser.request('GET', '/api/.well-known/oauth-protected-resource')
    ).json();
    expect(discovery.scopes_supported).toEqual(metadata.scopes_supported);
    const initial = await browser.request(
      'GET',
      authorizeUrl({ scope: discovery.scopes_supported.join(' ') }),
    );
    const interactionPath = initial.headers.location!;
    expect(interactionPath).toMatch(/^\/api\/oauth\/interaction\//);
    expect(browser.cookieHeaderFor(interactionPath)).toContain('mcp_oauth_interaction=');
    expect(browser.cookieHeaderFor('/api/other')).not.toContain('mcp_oauth_interaction=');
    const consent = await follow(browser, initial);
    expect(consent.statusCode).toBe(200);
    const path = /action="([^"]+)"/.exec(consent.body)![1]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)![1]!;
    const offeredWorkspaceIds = /name="offeredWorkspaceIds" value="([^"]+)"/.exec(
      consent.body,
    )![1]!;
    const workspaceId = /name="workspaceId" value="([^"]+)"/.exec(consent.body)![1]!;
    const submitted = await browser.request(
      'POST',
      path,
      new URLSearchParams({
        csrf,
        offeredWorkspaceIds,
        workspaceId,
      }).toString(),
    );
    expect(submitted.statusCode).toBe(303);
    expect(submitted.headers.location).toMatch(/^\/api\/oauth\/auth\//);
    expect(browser.cookieHeaderFor(submitted.headers.location!)).toContain('mcp_oauth_resume=');
    expect(browser.cookieHeaderFor('/api/other')).not.toContain('mcp_oauth_resume=');
    expect((await follow(browser, submitted)).statusCode).toBe(303);
  });

  it('keeps the displayed sole workspace fixed when membership changes before confirmation', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const consent = await follow(browser, await browser.request('GET', authorizeUrl()));
    expect(consent.body).toContain('Workspace 1');
    const oldWorkspaceId = user.workspaceIds[0]!;
    const newWorkspaceId = randomUUID();
    await withPgClient(async (client) => {
      await client.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [
        newWorkspaceId,
        'Replacement workspace',
      ]);
      await client.query('DELETE FROM workspace_memberships WHERE user_id = $1', [user.userId]);
      await client.query(
        "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
        [newWorkspaceId, user.userId],
      );
    });
    const path = /action="([^"]+)"/.exec(consent.body)![1]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(consent.body)![1]!;
    const offered = /name="offeredWorkspaceIds" value="([^"]+)"/.exec(consent.body)![1]!;
    expect(offered).toBe(oldWorkspaceId);
    const response = await browser.request(
      'POST',
      path,
      new URLSearchParams({
        csrf,
        offeredWorkspaceIds: offered,
        workspaceId: oldWorkspaceId,
      }).toString(),
    );
    expect(response.statusCode).toBe(403);
    const grants = await withPgClient(async (client) =>
      client.query('SELECT id FROM mcp_oauth_grants'),
    );
    expect(grants.rowCount).toBe(0);
  });

  it('handles concurrent code and refresh consumption as OAuth errors and revokes the family', async () => {
    const user = await seedUser();
    const browser = new Browser(testApp.app, user.refreshCookie);
    const { callback } = await authorize(browser);
    const code = new URL(callback!.headers.location!).searchParams.get('code')!;
    const codeResults = await Promise.all([
      exchange(testApp.app, code),
      exchange(testApp.app, code),
    ]);
    expect(codeResults.every((result) => [200, 400].includes(result.statusCode))).toBe(true);
    expect(codeResults.some((result) => result.statusCode === 400)).toBe(true);
    for (const result of codeResults.filter((item) => item.statusCode === 200)) {
      expect(
        await verifyMcpOAuthCredential(testApp.provider, result.json().access_token, oauthConfig),
      ).toBeNull();
    }
    const codeGrant = await withPgClient(async (client) =>
      client.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM mcp_oauth_grants'),
    );
    expect(codeGrant.rows).toHaveLength(1);
    expect(codeGrant.rows[0]?.revoked_at).not.toBeNull();

    const fresh = await issue(new Browser(testApp.app, user.refreshCookie));
    const refreshResults = await Promise.all([
      refresh(fresh.refresh_token),
      refresh(fresh.refresh_token),
    ]);
    expect(refreshResults.every((result) => [200, 400].includes(result.statusCode))).toBe(true);
    expect(refreshResults.some((result) => result.statusCode === 400)).toBe(true);
    for (const result of refreshResults.filter((result) => result.statusCode === 200)) {
      expect(
        await verifyMcpOAuthCredential(testApp.provider, result.json().access_token, oauthConfig),
      ).toBeNull();
    }
    expect(
      await verifyMcpOAuthCredential(testApp.provider, fresh.access_token, oauthConfig),
    ).toBeNull();
  });

  it('revokes the Pipeline grant when the provider revocation endpoint revokes a token', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const bound = await verifyMcpOAuthCredential(
      testApp.provider,
      issued.access_token,
      oauthConfig,
    );
    expect(bound).not.toBeNull();
    const info = vi.spyOn(logger, 'info');
    const response = await testApp.app.inject({
      method: 'POST',
      url: '/oauth/token/revocation',
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ client_id: clientId, token: issued.refresh_token }).toString(),
    });
    const diagnostic = info.mock.calls
      .map((call) => call[1])
      .find((fields) => fields?.event === 'mcp_oauth_diagnostic');
    info.mockRestore();
    expect(diagnostic).toMatchObject({ operation: 'revocation', status: 200, familyRevoked: true });
    expect(response.statusCode).toBe(200);
    const rows = await withPgClient(async (client) =>
      client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM mcp_oauth_grants WHERE id = $1',
        [bound!.id],
      ),
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    expect((await refresh(issued.refresh_token)).statusCode).toBe(400);
  });

  it('invalidates the family when two consumers race on the same PostgreSQL artifact', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const adapter = new McpOAuthAdapter('RefreshToken');
    const outcomes = await Promise.allSettled([
      adapter.consume(issued.refresh_token),
      adapter.consume(issued.refresh_token),
    ]);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
    expect(rejected).toMatchObject({ reason: { error: 'invalid_grant' } });
    const rows = await withPgClient(async (client) =>
      client.query<{ revoked_at: Date | null }>('SELECT revoked_at FROM mcp_oauth_grants'),
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
  });

  it('serializes provider revocation and overlapping token writes on the durable grant row', async () => {
    const user = await seedUser();
    const issued = await issue(new Browser(testApp.app, user.refreshCookie));
    const grant = await verifyMcpOAuthCredential(
      testApp.provider,
      issued.access_token,
      oauthConfig,
    );
    expect(grant).not.toBeNull();
    const accessAdapter = new McpOAuthAdapter('AccessToken');
    const payload = await accessAdapter.find(issued.access_token);
    expect(payload).toBeTruthy();

    let signalLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      signalLocked = resolve;
    });
    const release = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const blocker = withPgClient(async (client) => {
      await client.query('BEGIN');
      try {
        await client.query('SELECT id FROM mcp_oauth_grants WHERE id = $1 FOR UPDATE', [grant!.id]);
        signalLocked();
        await release;
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    });
    await locked;
    const overlappingWrite = accessAdapter.upsert(
      'overlap-token',
      { ...payload!, jti: 'overlap-token' },
      900,
    );
    const providerRevocation = accessAdapter.revokeByGrantId(grant!.id);
    releaseLock();
    await blocker;
    const outcomes = await Promise.allSettled([overlappingWrite, providerRevocation]);
    expect(outcomes[1]?.status).toBe('fulfilled');
    expect(
      await verifyMcpOAuthCredential(testApp.provider, issued.access_token, oauthConfig),
    ).toBeNull();
    expect(
      await verifyMcpOAuthCredential(testApp.provider, 'overlap-token', oauthConfig),
    ).toBeNull();
    const rows = await withPgClient(async (client) =>
      client.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM mcp_oauth_grants WHERE id = $1',
        [grant!.id],
      ),
    );
    expect(rows.rows[0]?.revoked_at).not.toBeNull();
  });

  it('rejects sender-constrained artifacts and supports HTTPS behind Caddy and nginx', async () => {
    const caddy = readFileSync(new URL('../../../deploy/caddy/Caddyfile', import.meta.url), 'utf8');
    const nginx = readFileSync(new URL('../../batch-frontend/nginx.conf', import.meta.url), 'utf8');
    expect(caddy).toContain('header_up X-Forwarded-Proto {scheme}');
    const canonicalMetadataRoute =
      /location = \/\.well-known\/oauth-protected-resource\/api\/mcp \{([\s\S]*?)\n {2}\}/u.exec(
        nginx,
      )?.[1];
    expect(canonicalMetadataRoute).toBeDefined();
    expect(canonicalMetadataRoute).toContain('proxy_pass http://batch-backend:8080$request_uri;');
    expect(canonicalMetadataRoute).toContain(
      'proxy_set_header X-Forwarded-Proto $pipeline_external_proto;',
    );
    expect(canonicalMetadataRoute).toContain('proxy_set_header Host $host;');
    expect(canonicalMetadataRoute).toContain('proxy_set_header X-Forwarded-Host $host;');
    expect(canonicalMetadataRoute).not.toContain('try_files');
    expect(nginx).toContain('location /api/ {');
    expect(nginx).toContain('proxy_pass http://batch-backend:8080$backend_request_uri;');
    expect(nginx).toContain('proxy_set_header X-Forwarded-Proto $pipeline_external_proto;');
    expect(nginx).toContain('https https;');
    expect(nginx).toContain('proxy_set_header X-Forwarded-Host $host;');
    expect(nginx).toContain('proxy_set_header X-Forwarded-For $remote_addr;');
    const httpsIssuer = 'https://app.eslpipeline.com/api/oauth';
    const httpsResource = 'https://app.eslpipeline.com/api/mcp';
    const config: McpOAuthConfig = {
      ...oauthConfig,
      issuer: httpsIssuer,
      resource: httpsResource,
      allowHttpForTests: false,
    };
    const httpsApp = await makeApp(config);
    try {
      const user = await seedUser();
      const browser = new Browser(httpsApp.app, user.refreshCookie, 'https://app.eslpipeline.com');
      const discovery = await browser.request(
        'GET',
        `${httpsIssuer}/.well-known/openid-configuration`,
      );
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json()).toMatchObject({
        issuer: httpsIssuer,
        authorization_endpoint: `${httpsIssuer}/auth`,
        token_endpoint: `${httpsIssuer}/token`,
      });
      expect(discovery.json()).not.toHaveProperty('dpop_signing_alg_values_supported');
      const initial = await browser.request('GET', authorizeUrl({}, httpsIssuer, httpsResource));
      expect(initial.statusCode).toBe(303);
      expect(initial.headers.location).toMatch(/^\/api\/oauth\/interaction\//);
      const setCookie = initial.headers['set-cookie'];
      expect(JSON.stringify(setCookie)).toMatch(/; secure(?:;|")/i);
      expect(browser.cookieHeaderFor(initial.headers.location!)).toContain(
        'mcp_oauth_interaction=',
      );
      expect(
        browser.cookieHeaderFor('http://app.eslpipeline.com/api/oauth/interaction/x'),
      ).not.toContain('mcp_oauth_interaction=');
      expect(
        browser.cookieHeaderFor('https://esl-pipeline.run.place/api/oauth/interaction/x'),
      ).toBe('');
      const consent = await follow(browser, initial);
      expect(consent.statusCode).toBe(200);
    } finally {
      await httpsApp.app.close();
    }

    const restUser = await seedUser();
    const issued = await issue(new Browser(testApp.app, restUser.refreshCookie));
    const adapter = new McpOAuthAdapter('AccessToken');
    const payload = await adapter.find(issued.access_token);
    expect(payload).toBeTruthy();
    await adapter.upsert(
      'dpop-bound-token',
      { ...payload!, jti: 'dpop-bound-token', jkt: 'key-thumbprint' },
      900,
    );
    expect(
      await verifyMcpOAuthCredential(testApp.provider, 'dpop-bound-token', oauthConfig),
    ).toBeNull();
    await adapter.upsert(
      'mtls-bound-token',
      {
        ...payload!,
        jti: 'mtls-bound-token',
        'x5t#S256': 'certificate-thumbprint',
      },
      900,
    );
    expect(
      await verifyMcpOAuthCredential(testApp.provider, 'mtls-bound-token', oauthConfig),
    ).toBeNull();
  });
});
