import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

import { retryCalendarOperation } from '../src/application/calendar-scheduling.js';
import { dismissLearnerRequest, readLearnerRequests } from '../src/application/portal-requests.js';
import { calendarTransaction } from '../src/domain/calendar-repository.js';
import { issueCode, manageEnrollment, verifyCode } from '../src/domain/portal-access.js';
import { portalStore, portalToken, portalTokenHash } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { logger } from '../src/infrastructure/logger.js';
import { TelegramVerificationError } from '../src/infrastructure/student-telegram.js';
import { registerStudentAccess } from '../src/transport/extended-routes/student-access-routes.js';
import { registerStudentPortal } from '../src/transport/student-portal-routes.js';
import { registerTelegram } from '../src/transport/student-telegram-routes.js';
import { seedPortalPair } from './support/student-portal-fixture.js';

afterAll(closePgPool);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const seed = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'learn-'));
  return seedPortalPair(dir).finally(() => rm(dir, { recursive: true, force: true }));
};
it('checks code ownership, browser, expiry, failures and concurrent replay; revoke and regrant never restore a session', async () => {
  const [a, b] = await seed();
  const browser = portalToken();
  const first = await issueCode(a.identity.email, browser);
  expect(first).toMatch(/^[0-9]{8}$/);
  expect(await issueCode(a.identity.email, portalToken())).toBeNull();
  expect(await verifyCode(portalToken(), first!, portalToken())).toBe(false);
  const token = portalToken();
  expect(
    (
      await Promise.all([verifyCode(browser, first!, token), verifyCode(browser, first!, token)])
    ).sort(),
  ).toEqual([false, true]);
  expect((await portalStore.readHome(token))?.lessons.map((l) => l.id)).toContain(a.lesson);
  const other = portalToken(),
    second = (await issueCode(b.identity.email, other))!;
  for (let i = 0; i < 5; i++) expect(await verifyCode(other, 'not-the-code', token)).toBe(false);
  expect(await verifyCode(other, second, portalToken())).toBe(false);
  const sql = (q: string, values: unknown[]) => withPgClient((db) => db.query(q, values));
  const id = (
    await sql('SELECT id FROM student_portal_enrollments WHERE student_id=$1', [a.student])
  ).rows[0].id;
  await sql(
    "UPDATE student_portal_codes SET sent_at=now()-interval '11 minutes',failures=0 WHERE enrollment_id=$1",
    [id],
  );
  expect(await verifyCode(browser, first!, portalToken())).toBe(false);
  const fresh = (await issueCode(a.identity.email, browser))!;
  expect(
    await calendarTransaction((db) =>
      manageEnrollment(db, a.student, randomUUID(), a.user, { action: 'revoke', id }),
    ),
  ).toBe(false);
  expect(
    await calendarTransaction((db) =>
      manageEnrollment(db, a.student, a.workspace, a.user, { action: 'revoke', id }),
    ),
  ).toBe(true);
  expect(
    await calendarTransaction((db) =>
      manageEnrollment(db, a.student, a.workspace, a.user, {
        action: 'grant',
        email: a.identity.email,
        accessAttested: true,
      }),
    ),
  ).toBe(true);
  expect(await verifyCode(browser, fresh, portalToken())).toBe(false);
  expect(await portalStore.readHome(token)).toBeNull();
});

it('gives no account oracle, checks origin and restricts the pilot to the exact approved pair', async () => {
  const [a, b] = await seed();
  vi.stubEnv('STUDENT_PORTAL_PILOT_EMAIL', a.identity.email);
  vi.stubEnv('STUDENT_PORTAL_PILOT_STUDENT_ID', a.student);
  vi.stubEnv('STUDENT_EMAIL_CODE_ENABLED', 'true');
  vi.stubEnv('RESEND_API_KEY', 'fixture');
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', send);
  const app = Fastify();
  await app.register(cookie);
  const host = 'learner.example.test';
  registerStudentPortal(
    app,
    { authorizationUrl: () => '', verify: async () => a.identity },
    host,
    async () => {},
  );
  const request = (email: string, origin = 'https://' + host) =>
    app.inject({
      method: 'POST',
      url: '/student/auth/email/request',
      headers: { host, origin },
      payload: { email },
    });
  try {
    expect((await request(a.identity.email, 'https://teacher.example.test')).statusCode).toBe(403);
    const unknown = await request('unknown@example.test'),
      denied = await request(b.identity.email);
    expect(send).not.toHaveBeenCalled();
    const accepted = await request(a.identity.email);
    for (const r of [unknown, denied, accepted]) {
      expect(r.statusCode).toBe(202);
      expect(r.body).toBe(accepted.body);
      expect(r.cookies[0]).toMatchObject({ httpOnly: true, secure: true });
    }
    expect(send).toHaveBeenCalledTimes(1);
    const retried = await app.inject({
      method: 'POST',
      url: '/student/auth/email/request',
      headers: {
        host,
        origin: 'https://' + host,
        cookie: accepted.headers['set-cookie']!.toString().split(';')[0],
      },
      payload: { email: a.identity.email },
    });
    expect(retried.cookies[0]!.value).toBe(accepted.cookies[0]!.value);
    expect(send).toHaveBeenCalledTimes(1);
    const code = JSON.parse(String(send.mock.calls[0]![1]?.body)).text.slice(0, 8);
    const result = await app.inject({
      method: 'POST',
      url: '/student/auth/email/verify',
      headers: {
        host,
        origin: 'https://' + host,
        cookie: accepted.headers['set-cookie']!.toString().split(';')[0],
      },
      payload: { email: a.identity.email, code },
    });
    expect(result.statusCode).toBe(204);
    const cookieValue = result.cookies.find((c) => c.name === '__Host-esl_student')!.value;
    const session = '__Host-esl_student=' + cookieValue;
    expect(
      (await app.inject({ url: '/student/home', headers: { host, cookie: session } })).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'PUT',
          url: '/student/account',
          headers: { host, origin: 'https://' + host, cookie: session },
          payload: { homework: true, schedule: false },
        })
      ).json().homework,
    ).toBe(true);
    const wrong = portalToken();
    expect(await portalStore.startSession(b.identity, wrong, a.student)).toBe(false);
    await portalStore.startSession(b.identity, wrong);
    expect(
      (
        await app.inject({
          url: '/student/home',
          headers: { host, cookie: '__Host-esl_student=' + wrong },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await app.close();
  }
});

it('requires verified linking, independent bot consent for the same identity, single-use state and a revocable session', async () => {
  const [a, b] = await seed(),
    token = portalToken(),
    other = portalToken();
  await portalStore.startSession(a.identity, token);
  await portalStore.startSession(b.identity, other);
  vi.stubEnv('STUDENT_TELEGRAM_ENABLED', 'true');
  vi.stubEnv('STUDENT_TELEGRAM_CLIENT_ID', '123');
  vi.stubEnv('STUDENT_TELEGRAM_BOT_TOKEN', '123:fixture');
  const app = Fastify();
  await app.register(cookie);
  const subject = randomUUID();
  let resume = () => {},
    entered = () => {};
  const paused = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const awaiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const diagnostics = vi.spyOn(logger, 'info').mockImplementation(() => undefined);
  const verify: Parameters<typeof registerTelegram>[1]['verify'] = async (
    code,
    _verifier,
    _nonce,
    mode,
  ) => {
    if (code === 'paused') {
      entered();
      await paused;
    }
    if (code === 'failed-exchange') throw new TelegramVerificationError('token_exchange');
    return {
      subject: code === 'different' ? 'other' : subject,
      chatId: mode === 'messages' ? '123456' : null,
    };
  };
  registerTelegram(app, { url: (state) => '/login?state=' + state, verify });
  const start = async (mode: string, owner = token) =>
    app.inject({
      method: 'POST',
      url: '/auth/telegram/link',
      headers: { cookie: '__Host-esl_student=' + owner },
      payload: { mode },
    });
  const callback = (res: Awaited<ReturnType<typeof start>>, code = 'same', owner = token) =>
    app.inject({
      url:
        '/auth/telegram/callback?' +
        (res.headers.location ?? res.json().url).toString().split('?')[1] +
        (code === 'declined' ? '&error=access_denied' : '&code=' + code),
      headers: {
        cookie:
          '__Host-esl_student=' + owner + '; ' + res.cookies[0]!.name + '=' + res.cookies[0]!.value,
      },
    });
  try {
    const link = await start('link');
    expect((await callback(link)).headers.location).toBe('/portal?tab=settings');
    expect((await callback(link)).headers.location).toContain('failed');
    expect((await callback(await start('messages'), 'different')).headers.location).toContain(
      'error',
    );
    expect((await callback(await start('messages'), 'same', other)).headers.location).toContain(
      'error',
    );
    const status = async () =>
      (
        await withPgClient((db) =>
          db.query('SELECT telegram_messages FROM student_portal_enrollments WHERE student_id=$1', [
            a.student,
          ]),
        )
      ).rows[0].telegram_messages;
    expect(await status()).toBe(false);
    expect((await callback(await start('messages'), 'declined')).headers.location).toBe(
      '/portal?tab=settings',
    );
    expect((await callback(await start('messages'), 'failed-exchange')).headers.location).toContain(
      'error',
    );
    const pending = callback(await start('messages'), 'paused');
    await awaiting;
    await app.inject({
      method: 'POST',
      url: '/auth/telegram/remove',
      headers: { cookie: '__Host-esl_student=' + token },
      payload: { messagesOnly: true },
    });
    resume();
    expect((await pending).headers.location).toContain('error');
    expect(await status()).toBe(false);
    expect(diagnostics.mock.calls).toEqual(
      expect.arrayContaining([
        [
          'Learner Telegram callback',
          { event: 'learner_telegram_callback', mode: 'messages', stage: 'declined' },
        ],
        [
          'Learner Telegram callback',
          { event: 'learner_telegram_callback', mode: 'messages', stage: 'token_exchange' },
        ],
        [
          'Learner Telegram callback',
          { event: 'learner_telegram_callback', mode: 'messages', stage: 'attempt_invalidated' },
        ],
      ]),
    );
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(subject);
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(token);
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain(a.identity.email);
    expect((await callback(await start('messages'))).headers.location).toBe('/portal?tab=settings');
    expect(await status()).toBe(true);
    const login = await callback(await app.inject({ url: '/auth/telegram' }));
    const session = login.cookies.find((c) => c.name === '__Host-esl_student')!.value;
    expect((await portalStore.readHome(session))?.balance).toBe(a.credits);
    await app.inject({
      method: 'POST',
      url: '/auth/telegram/remove',
      headers: { cookie: '__Host-esl_student=' + token },
      payload: { messagesOnly: false },
    });
    expect(await portalStore.readHome(session)).toBeNull();
    expect(await status()).toBe(false);
    expect(
      (await callback(await app.inject({ url: '/auth/telegram' }))).headers.location,
    ).toContain('failed');
    expect(
      await withPgClient((db) =>
        db
          .query('SELECT 1 FROM student_portal_sessions WHERE token_hash=$1', [
            portalTokenHash(token),
          ])
          .then((r) => r.rowCount),
      ),
    ).toBe(1);
  } finally {
    diagnostics.mockRestore();
    await app.close();
  }
});

it('requires an explicit attestation from the workspace admin, persists its provenance and leaves legacy access intact until revoked', async () => {
  const [a, b] = await seed(),
    admin = randomUUID(),
    peer = randomUUID(),
    otherWorkspace = randomUUID(),
    otherStudent = randomUUID();
  const q = (sql: string, values: unknown[]) => withPgClient((db) => db.query(sql, values));
  await q("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'disabled'),($3,$4,'disabled')", [
    admin,
    admin + '@example.test',
    peer,
    peer + '@example.test',
  ]);
  await q(
    "INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,'admin'),($1,$3,'member')",
    [a.workspace, admin, peer],
  );
  await q("INSERT INTO workspaces (id,name) VALUES ($1,'Other workspace')", [otherWorkspace]);
  await q("INSERT INTO students (id,workspace_id,student) VALUES ($1,$2,'Other learner')", [
    otherStudent,
    otherWorkspace,
  ]);
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
  const app = Fastify();
  registerStudentAccess(
    app,
    [
      async (req) => {
        Object.assign(req, { user: { id: req.headers.authorization === admin ? admin : peer } });
      },
    ],
    async () => a.workspace,
  );
  const request = (user: string, action?: object, path = 'portal-access', student = a.student) =>
    app.inject({
      method: action ? 'POST' : 'GET',
      url: '/students/' + student + '/' + path,
      headers: { authorization: user },
      payload: action,
    });
  try {
    const grant = { action: 'grant', email: a.identity.email, accessAttested: true };
    expect((await request(peer)).statusCode).toBe(403);
    const old = (await request(admin)).json().enrollment;
    expect(old.email).toBe(a.identity.email);
    const attestation = async (id: string) =>
      (
        await q(
          'SELECT access_attested_at,access_attested_by FROM student_portal_enrollments WHERE id=$1',
          [id],
        )
      ).rows[0];
    expect(await attestation(old.id)).toEqual({
      access_attested_at: null,
      access_attested_by: null,
    });
    expect((await request(peer, { action: 'revoke', id: old.id })).statusCode).toBe(403);
    expect((await request(admin, { action: 'revoke', id: old.id })).json().enrollment).toBeNull();
    for (const invalidGrant of [
      { action: 'grant', email: grant.email },
      { ...grant, accessAttested: false },
      { ...grant, accessAttested: 'true' },
      { ...grant, accessAttestedBy: admin },
    ]) {
      expect((await request(admin, invalidGrant)).statusCode).toBe(400);
    }
    expect((await request(peer, grant)).statusCode).toBe(403);
    expect((await request(admin, grant, 'portal-access', otherStudent)).statusCode).toBe(409);
    expect((await request(admin, { ...grant, email: b.identity.email })).statusCode).toBe(409);
    expect((await request(admin)).json().enrollment).toBeNull();
    expect(
      (
        await q('SELECT id FROM student_portal_enrollments WHERE student_id = ANY($1::uuid[])', [
          [a.student, otherStudent],
        ])
      ).rows,
    ).toEqual([{ id: old.id }]);
    const active = (await request(admin, { ...grant, email: 'Student@Example.test' })).json()
      .enrollment;
    expect(active).toMatchObject({
      email: 'student@example.test',
      verified: false,
      booking: false,
    });
    expect(active).not.toHaveProperty('access_attested_by');
    expect(await attestation(active.id)).toEqual({
      access_attested_at: expect.any(Date),
      access_attested_by: admin,
    });
    expect((await request(admin, { action: 'revoke', id: old.id })).statusCode).toBe(409);
    const booking = await request(admin, undefined, 'portal-booking');
    expect(booking.statusCode).toBe(200);
    expect(booking.json()).toMatchObject({ reviews: [], lateCharge: true });
    expect(booking.json()).not.toHaveProperty('rules');
    expect((await request(admin, { version: null, rules: {} }, 'portal-booking')).statusCode).toBe(
      400,
    );
  } finally {
    await app.close();
  }
});

it('pairs notifications through a private bot Start and explicit confirmation in the originating portal session', async () => {
  const [a, b] = await seed();
  const token = portalToken(),
    sameLearnerOtherSession = portalToken(),
    other = portalToken();
  await portalStore.startSession(a.identity, token);
  await portalStore.startSession(a.identity, sameLearnerOtherSession);
  await portalStore.startSession(b.identity, other);
  const subject = randomUUID();
  await withPgClient((db) =>
    db.query('UPDATE student_portal_enrollments SET telegram_subject=$2 WHERE student_id=$1', [
      a.student,
      subject,
    ]),
  );
  vi.stubEnv('STUDENT_PORTAL_PILOT_EMAIL', a.identity.email);
  vi.stubEnv('STUDENT_PORTAL_PILOT_STUDENT_ID', a.student);
  vi.stubEnv('STUDENT_TELEGRAM_ENABLED', 'true');
  vi.stubEnv('STUDENT_TELEGRAM_CLIENT_ID', '123');
  vi.stubEnv('STUDENT_TELEGRAM_CLIENT_SECRET', 'fixture');
  vi.stubEnv('STUDENT_TELEGRAM_BOT_TOKEN', '123:fixture');
  vi.stubEnv('STUDENT_TELEGRAM_BOT_USERNAME', 'learner_test_bot');
  const secret = 'fixture-webhook-secret-0123456789abcdef';
  vi.stubEnv('STUDENT_TELEGRAM_WEBHOOK_SECRET', secret);
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal('fetch', send);
  const app = Fastify();
  await app.register(cookie);
  const host = 'learner.example.test';
  registerStudentPortal(
    app,
    { authorizationUrl: () => '', verify: async () => a.identity },
    host,
    async () => {},
  );
  const request = (
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    session = token,
    payload?: object,
    origin = 'https://' + host,
  ) =>
    app.inject({
      method,
      url: '/student/' + path,
      headers: { host, origin, cookie: '__Host-esl_student=' + session },
      payload,
    });
  const pair = 'auth/telegram/pairing';
  const start = (proof: string, headers: Record<string, string> = {}, chatType = 'private') =>
    app.inject({
      method: 'POST',
      url: '/student/telegram/webhook',
      headers: { host, 'x-telegram-bot-api-secret-token': secret, ...headers },
      payload: {
        message: {
          text: '/start ' + proof,
          from: { id: 423, first_name: 'Fixture', username: 'fixture_user', is_bot: false },
          chat: { id: 423, type: chatType },
        },
      },
    });
  const issue = async () => {
    const response = await request('POST', pair);
    expect(response.statusCode).toBe(200);
    const url = new URL(response.json().url);
    expect(url.origin + url.pathname).toBe('https://t.me/learner_test_bot');
    return url.searchParams.get('start')!;
  };
  const status = async () => (await request('GET', pair)).json();
  try {
    expect((await request('POST', pair, token, {}, 'https://not-the-portal.test')).statusCode).toBe(
      403,
    );
    expect((await request('POST', pair, other)).statusCode).toBe(409);
    expect(
      (await request('POST', 'auth/telegram/link', token, { mode: 'messages' })).statusCode,
    ).toBe(400);
    const replaced = await issue();
    const proof = await issue();
    expect((await start(proof, { 'x-telegram-bot-api-secret-token': 'wrong' })).statusCode).toBe(
      404,
    );
    expect((await start(proof, { host: 'teacher.example.test' })).statusCode).toBe(404);
    expect((await start(replaced)).statusCode).toBe(204);
    expect((await start(proof, {}, 'group')).statusCode).toBe(204);
    expect((await status()).state).toBe('pending');
    expect(send).not.toHaveBeenCalled();
    const results = await Promise.all([start(proof), start(proof)]);
    expect(results.map((r) => r.statusCode)).toEqual([204, 204]);
    expect(send).toHaveBeenCalledTimes(1);
    const candidate = await status();
    expect(candidate).toEqual({
      state: 'confirm',
      account: '@fixture_user',
      pairing: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect((await request('GET', 'account')).json()).toMatchObject({
      linked: true,
      messages: false,
      canMessage: true,
    });
    expect((await request('GET', pair, sameLearnerOtherSession)).json()).toEqual({ state: 'idle' });
    expect(
      (
        await request('POST', pair + '/confirm', sameLearnerOtherSession, {
          pairing: candidate.pairing,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await request('POST', pair + '/confirm', token, { pairing: candidate.pairing })).statusCode,
    ).toBe(204);
    expect(
      (await request('POST', pair + '/confirm', token, { pairing: candidate.pairing })).statusCode,
    ).toBe(409);
    expect((await request('GET', 'account')).json()).toMatchObject({
      linked: true,
      messages: true,
      payments: false,
      reminders: false,
      soonReminder: false,
      delivery: 'auto',
    });
    const choose = async (change: object, session = token) => {
      const response = await request('PUT', 'account', session, change);
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    expect((await request('PUT', 'account', token, {})).statusCode).toBe(400);
    expect(
      await choose({ payments: true, reminders: true, soonReminder: true, delivery: 'both' }),
    ).toMatchObject({ payments: true, reminders: true, soonReminder: true, delivery: 'both' });
    // A tab from before these choices existed leaves them alone.
    expect(await choose({ homework: true, schedule: true })).toMatchObject({
      payments: true,
      soonReminder: true,
      delivery: 'both',
    });
    // The phone loaded the old choices before the learner withdrew consent elsewhere.
    expect((await request('GET', 'account', sameLearnerOtherSession)).json()).toMatchObject({
      homework: true,
      schedule: true,
    });
    await choose({ homework: false });
    expect(await choose({ payments: false }, sameLearnerOtherSession)).toMatchObject({
      homework: false,
      schedule: true,
      payments: false,
      delivery: 'both',
    });
    await Promise.all([
      choose({ schedule: false }),
      choose({ payments: true }, sameLearnerOtherSession),
      choose({ reminders: false }),
    ]);
    expect((await request('GET', 'account')).json()).toMatchObject({
      homework: false,
      schedule: false,
      payments: true,
      reminders: false,
      soonReminder: false,
      delivery: 'both',
    });
    expect(await choose({ reminders: true })).toMatchObject({ soonReminder: false });
    expect(
      (await request('POST', 'auth/telegram/remove', token, { messagesOnly: true })).statusCode,
    ).toBe(204);
    expect((await request('GET', 'account')).json()).toMatchObject({
      payments: true,
      delivery: 'auto',
    });
    expect(
      (
        await request('PUT', 'account', token, {
          homework: true,
          schedule: false,
          delivery: 'both',
        })
      ).statusCode,
    ).toBe(409);
    const expires = await issue();
    await withPgClient((db) =>
      db.query(
        "UPDATE student_portal_telegram_pairings SET expires_at=now()-interval '1 minute' WHERE proof_hash=$1",
        [portalTokenHash(expires)],
      ),
    );
    await start(expires);
    expect((await status()).state).toBe('idle');
    const revoked = await issue();
    expect(
      (await request('POST', 'auth/telegram/remove', token, { messagesOnly: false })).statusCode,
    ).toBe(204);
    await start(revoked);
    expect((await request('GET', 'account')).json()).toMatchObject({
      linked: false,
      messages: false,
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await status()).state).toBe('idle');
  } finally {
    await app.close();
  }
});

it('lists unsettled learner requests for the managing tutor of that workspace only', async () => {
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
  const [a] = await seed();
  const [foreign] = await seed();
  const sql = (q: string, values: unknown[]) => withPgClient((db) => db.query(q, values));
  const member = async (workspace: string, role: string) => {
    const id = randomUUID();
    await sql("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'x')", [id, id + '@x.test']);
    await sql('INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,$3)', [
      workspace,
      id,
      role,
    ]);
    return id;
  };
  const owner = await member(a.workspace, 'owner');
  const helper = await member(a.workspace, 'member');
  for (const learner of [a, foreign])
    await sql(
      `INSERT INTO portal_booking_requests(enrollment_id,request_key,payload_hash,action,lesson_id,original_start,duration_minutes,resolved_at)
       SELECT e.id,gen_random_uuid(),'x','cancel',$2,now()+interval '3 hours',50,done
       FROM student_portal_enrollments e, unnest(ARRAY[NULL,now()]) done WHERE e.student_id=$1`,
      [learner.student, learner.upcoming],
    );
  const { requests } = await readLearnerRequests(a.workspace, owner);
  expect(requests).toEqual([
    expect.objectContaining({
      studentId: a.student,
      studentName: 'Anna',
      action: 'cancel',
      operationId: null,
    }),
  ]);
  expect(JSON.stringify(requests)).not.toContain(a.identity.email);
  await expect(readLearnerRequests(a.workspace, helper)).rejects.toMatchObject({ status: 403 });
  await expect(readLearnerRequests(foreign.workspace, owner)).rejects.toMatchObject({
    status: 403,
  });
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'false');
  expect(await readLearnerRequests(a.workspace, owner)).toEqual({ requests: [] });
});

it('dismisses only a refused request that never reached Google, once, and leaves the lesson alone', async () => {
  vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
  for (const [name, value] of Object.entries({
    GOOGLE_CALENDAR_ENABLED: 'true',
    GOOGLE_CALENDAR_CLIENT_ID: 'fixture',
    GOOGLE_CALENDAR_CLIENT_SECRET: 'fixture',
    GOOGLE_CALENDAR_REDIRECT_URI: 'http://127.0.0.1/api/google/calendar/callback',
    INTEGRATION_CREDENTIAL_ACTIVE_KEY_ID: 't',
    INTEGRATION_CREDENTIAL_KEYS: JSON.stringify({ t: Buffer.alloc(32, 7).toString('base64') }),
  }))
    vi.stubEnv(name, value);
  const [a] = await seed();
  const [foreign] = await seed();
  const sql = (q: string, values: unknown[]) => withPgClient((db) => db.query(q, values));
  const member = async (workspace: string, role: string) => {
    const id = randomUUID();
    await sql("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'x')", [id, id + '@x.test']);
    await sql('INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,$3)', [
      workspace,
      id,
      role,
    ]);
    return id;
  };
  const owner = await member(a.workspace, 'owner');
  const admin = await member(a.workspace, 'admin');
  const helper = await member(a.workspace, 'member');
  const stranger = await member(foreign.workspace, 'owner');
  const grant = randomUUID();
  const connection = randomUUID();
  await sql(
    `INSERT INTO google_oauth_grants(id,workspace_id,authorizing_user_id,issuer,subject,client_id,google_email,granted_scopes,refresh_credential)
     VALUES($1,$2,$3,'https://accounts.google.com',$1::uuid::text,'fixture','t@x.test','{}','{}')`,
    [grant, a.workspace, owner],
  );
  await sql(
    `INSERT INTO workspace_calendar_connections(id,workspace_id,grant_id,calendar_id,calendar_name,calendar_timezone,status)
     VALUES($1,$2,$3,$1::uuid::text,'Lessons','UTC','connected')`,
    [connection, a.workspace, grant],
  );
  const kinds = { book: 'create', move: 'move_lesson', cancel: 'cancel_lesson' } as const;
  const request = async (
    action: keyof typeof kinds,
    code: string,
    { state = 'needs_review', written = false, hours = 30, event = randomUUID() } = {},
  ) => {
    const operation = randomUUID();
    await sql(
      `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,student_id,initiating_user_id,
         authority_policy,kind,idempotency_key,request_hash,provider_event_id,state,error_code,write_attempted_at)
       SELECT $1,$2,c.id,c.generation,$3,$4,'initiator',$5,'portal:'||$1::uuid::text,'x',$6,$7,$8,CASE WHEN $9 THEN now() END
       FROM workspace_calendar_connections c WHERE c.id=$10`,
      [
        operation,
        a.workspace,
        a.student,
        owner,
        kinds[action],
        event,
        state,
        code,
        written,
        connection,
      ],
    );
    const { rows } = await sql(
      `INSERT INTO portal_booking_requests(enrollment_id,request_key,payload_hash,action,lesson_id,original_start,starts_at,duration_minutes,operation_id)
       SELECT e.id,gen_random_uuid(),'x',$2,CASE WHEN $2<>'book' THEN $3::uuid END,
         CASE WHEN $2<>'book' THEN now()+$4*interval '1 hour' END,
         CASE WHEN $2<>'cancel' THEN now()+$4*interval '1 hour' END,50,$5
       FROM student_portal_enrollments e WHERE e.student_id=$1 RETURNING id`,
      [a.student, action, a.upcoming, hours, operation],
    );
    return { id: rows[0].id as string, operation, event };
  };
  const snapshot = async () =>
    (
      await sql(
        `SELECT (SELECT jsonb_agg(l ORDER BY l.id) FROM student_lessons l WHERE student_id=$1) AS lessons,
           (SELECT jsonb_agg(c ORDER BY c.id) FROM student_credit_events c WHERE student_id=$1) AS credits,
           (SELECT count(*) FROM learner_notices) AS notices`,
        [a.student],
      )
    ).rows[0];
  const before = await snapshot();
  const listed = async (id: string, user = owner) =>
    (await readLearnerRequests(a.workspace, user)).requests.find((item) => item.id === id);
  const stateOf = async (operation: string) =>
    (await sql('SELECT state FROM calendar_operations WHERE id=$1', [operation])).rows[0].state;

  const taken = await request('book', 'slot_unavailable');
  expect(await listed(taken.id)).toMatchObject({ canDismiss: true, canRetry: true });
  expect(await listed(taken.id, admin)).toMatchObject({ canDismiss: true, canRetry: false });
  await expect(dismissLearnerRequest(a.workspace, helper, taken.id)).rejects.toMatchObject({
    status: 403,
  });
  await expect(dismissLearnerRequest(a.workspace, stranger, taken.id)).rejects.toMatchObject({
    status: 403,
  });
  await expect(dismissLearnerRequest(foreign.workspace, stranger, taken.id)).rejects.toMatchObject({
    status: 404,
  });
  expect(await stateOf(taken.operation)).toBe('needs_review');

  // A retry that holds the row first wins: the dismissal judges the state it left behind.
  let dismissal: Promise<unknown> | undefined;
  await calendarTransaction(async (db) => {
    await db.query("UPDATE calendar_operations SET state='pending' WHERE id=$1", [taken.operation]);
    dismissal = dismissLearnerRequest(a.workspace, owner, taken.id).catch((error) => error);
    await vi.waitFor(async () =>
      expect(
        (
          await sql(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%calendar_operations%FOR UPDATE%'",
            [],
          )
        ).rowCount,
      ).toBeGreaterThan(0),
    );
  });
  expect(await dismissal).toMatchObject({ code: 'request_changed' });
  expect(await stateOf(taken.operation)).toBe('pending');
  await sql("UPDATE calendar_operations SET state='needs_review' WHERE id=$1", [taken.operation]);

  const results = await Promise.allSettled(
    [owner, admin].map((user) => dismissLearnerRequest(a.workspace, user, taken.id)),
  );
  expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
  expect(await stateOf(taken.operation)).toBe('superseded');
  expect(await listed(taken.id)).toBeUndefined();
  await expect(retryCalendarOperation(a.workspace, owner, taken.operation)).rejects.toMatchObject({
    code: 'operation_not_retryable',
  });

  for (const [action, code, options] of [
    ['move', 'move_source_changed', {}],
    ['cancel', 'lesson_cancellation_changed', {}],
    ['book', 'settings_changed', {}],
    ['book', 'slot_unavailable', { hours: -30 }],
  ] as const) {
    const item = await request(action, code, options);
    expect(await listed(item.id)).toMatchObject({
      canDismiss: true,
      canRetry: code === 'lesson_cancellation_changed',
    });
    await dismissLearnerRequest(a.workspace, owner, item.id);
    expect(await stateOf(item.operation)).toBe('superseded');
  }

  // A later reconnect resumes connection_changed rows, so dismissal must not leave that code.
  const interrupted = await request('book', 'connection_changed');
  await dismissLearnerRequest(a.workspace, owner, interrupted.id);
  expect(
    (
      await sql('SELECT state,error_code FROM calendar_operations WHERE id=$1', [
        interrupted.operation,
      ])
    ).rows[0],
  ).toEqual({ state: 'superseded', error_code: 'request_dismissed' });

  const linked = await request('book', 'slot_unavailable');
  await sql(
    `INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker)
     VALUES(gen_random_uuid(),$1,$2,$3,$4,'one_off','x')`,
    [a.workspace, a.student, connection, linked.event],
  );
  for (const item of [
    linked,
    await request('book', 'slot_unavailable', { written: true }),
    await request('move', 'settings_changed', { written: true }),
    await request('cancel', 'lesson_cancellation_review'),
    ...(await Promise.all(
      ['pending', 'running', 'retry_wait', 'succeeded', 'superseded'].map((state) =>
        request('book', 'slot_unavailable', { state }),
      ),
    )),
  ]) {
    const state = await stateOf(item.operation);
    await expect(dismissLearnerRequest(a.workspace, owner, item.id)).rejects.toMatchObject({
      code: 'request_changed',
    });
    expect(await stateOf(item.operation)).toBe(state);
    expect((await listed(item.id))?.canDismiss ?? false).toBe(false);
  }
  expect(await snapshot()).toEqual(before);
  // The dispatcher is global, so leave it nothing of this workspace to pick up.
  await sql("UPDATE workspace_calendar_connections SET status='disconnected' WHERE id=$1", [
    connection,
  ]);
  vi.stubEnv('STUDENT_BOOKING_ENABLED', 'false');
  await expect(dismissLearnerRequest(a.workspace, owner, linked.id)).rejects.toMatchObject({
    status: 404,
  });
});
