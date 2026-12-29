import './support/bootstrap-pg-test-env.js';
import { randomInt, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

import { deleteExpiredPairings } from '../src/domain/portal-access.js';
import { portalStore, portalToken } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { closeRedisClient, createRedisClient } from '../src/infrastructure/redis.js';
import { portalLimits } from '../src/transport/student-portal-rate.js';
import { registerStudentPortal } from '../src/transport/student-portal-routes.js';
import { seedPortalPair } from './support/student-portal-fixture.js';

const host = 'learner.example.test';
const secret = 'fixture-webhook-secret-0123456789abcdef';
const pairing = 'auth/telegram/pairing';
let app: ReturnType<typeof Fastify>;

beforeEach(async () => {
  for (const [name, value] of Object.entries({
    STUDENT_TELEGRAM_ENABLED: 'true',
    STUDENT_TELEGRAM_CLIENT_ID: '123',
    STUDENT_TELEGRAM_CLIENT_SECRET: 'fixture',
    STUDENT_TELEGRAM_BOT_TOKEN: '123:fixture',
    STUDENT_TELEGRAM_BOT_USERNAME: 'learner_test_bot',
    STUDENT_TELEGRAM_WEBHOOK_SECRET: secret,
    STUDENT_EMAIL_CODE_ENABLED: 'true',
    RESEND_API_KEY: 'fixture',
  }))
    vi.stubEnv(name, value);
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true })),
  );
  // The limiter passes this clock to Redis, so a minute of polling needs no real wait.
  vi.useFakeTimers({ toFake: ['Date'] });
  const redis = createRedisClient();
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
  app = Fastify();
  await app.register(cookie);
  registerStudentPortal(
    app,
    {
      authorizationUrl: () => 'https://accounts.example.test/',
      verify: async () => Promise.reject(new Error('unused')),
    },
    host,
    portalLimits(),
  );
});
afterEach(async () => {
  await app.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await closeRedisClient();
  await closePgPool();
});

// Each test uses its own address, so reruns do not inherit an earlier window.
const address = () => `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
const visitor =
  (peer: string, session?: string) => (method: 'GET' | 'POST', path: string, payload?: object) =>
    app.inject({
      method,
      url: '/student/' + path,
      headers: {
        host,
        origin: 'https://' + host,
        'x-esl-peer': peer,
        ...(session ? { cookie: '__Host-esl_student=' + session } : {}),
      },
      payload,
    });
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function seedLearners(peer: string) {
  const directory = await mkdtemp(join(tmpdir(), 'pairing-'));
  const pair = await seedPortalPair(directory).finally(() =>
    rm(directory, { recursive: true, force: true }),
  );
  return Promise.all(
    pair.map(async ({ identity, student }) => {
      const token = portalToken();
      await portalStore.startSession(identity, token);
      await withPgClient((db) =>
        db.query('UPDATE student_portal_enrollments SET telegram_subject=$2 WHERE student_id=$1', [
          student,
          randomUUID(),
        ]),
      );
      return { student, request: visitor(peer, token), chat: randomInt(1, 2 ** 40), proof: '' };
    }),
  );
}
type Learner = Awaited<ReturnType<typeof seedLearners>>[number];
async function issueLink(learner: Learner) {
  const issued = await learner.request('POST', pairing);
  expect(issued.statusCode).toBe(200);
  learner.proof = new URL(issued.json().url).searchParams.get('start')!;
}
async function startBot({ chat, proof }: Learner) {
  const started = await app.inject({
    method: 'POST',
    url: '/student/telegram/webhook',
    headers: { host, 'x-telegram-bot-api-secret-token': secret },
    payload: {
      message: {
        text: '/start ' + proof,
        from: { id: chat, first_name: 'Fixture', is_bot: false },
        chat: { id: chat, type: 'private' },
      },
    },
  });
  expect(started.statusCode).toBe(204);
}
async function confirmBot({ request }: Learner) {
  const candidate = (await request('GET', pairing)).json();
  expect(candidate.state).toBe('confirm');
  expect(
    (await request('POST', pairing + '/confirm', { pairing: candidate.pairing })).statusCode,
  ).toBe(204);
  expect((await request('GET', 'account')).json().messages).toBe(true);
}

it('lets two learners on one address wait for the bot while a third signs in', async () => {
  const peer = address();
  const learners = await seedLearners(peer);
  const guest = visitor(peer);
  for (const learner of learners) {
    // Opening the page, signing in and reaching Settings all count before pairing begins.
    for (const path of ['auth/options', 'auth/google'])
      expect((await guest('GET', path)).statusCode).toBeLessThan(400);
    expect((await learner.request('GET', 'home')).statusCode).toBe(200);
    expect((await learner.request('GET', 'account')).statusCode).toBe(200);
    await issueLink(learner);
  }

  // Two minutes at the portal's three-second interval, 40 checks a minute from this address.
  const signIns: number[] = [];
  for (let second = 0; second < 120; second += 3) {
    pass(3000);
    for (const learner of learners) {
      const status = await learner.request('GET', pairing);
      expect([second, status.statusCode]).toEqual([second, 200]);
      expect(status.json()).toEqual({ state: 'pending' });
    }
    if (second % 30 === 0) signIns.push((await guest('GET', 'auth/google')).statusCode);
  }
  expect(signIns).toEqual([302, 302, 302, 302]);

  for (const learner of learners) {
    await startBot(learner);
    await confirmBot(learner);
  }
});

it('keeps sign-in, link issue, confirmation and code limits, and bounds the status check', async () => {
  const allowed = async (
    path: string,
    {
      method = 'POST',
      payload = {},
      every = 0,
      tries = 100,
    }: {
      method?: 'GET' | 'POST';
      payload?: object;
      every?: number;
      tries?: number;
    } = {},
    request = visitor(address()),
  ) => {
    let count = 0;
    for (let i = 0; i < tries; i++) {
      if ((await request(method, path, method === 'POST' ? payload : undefined)).statusCode !== 429)
        count++;
      pass(every);
    }
    return count;
  };
  // Ten at once, or thirty spread over a minute.
  expect(await allowed('auth/google', { method: 'GET', tries: 20 })).toBe(10);
  expect(await allowed('auth/google', { method: 'GET', every: 590 })).toBe(30);
  expect(await allowed(pairing, { every: 590 })).toBe(30);
  expect(await allowed(pairing + '/confirm', { every: 590 })).toBe(30);
  const guess = { email: 'learner@example.test', code: '00000000' };
  expect(await allowed('auth/email/verify', { payload: guess, tries: 20 })).toBe(5);
  expect(await allowed('auth/email/verify', { payload: guess, every: 590 })).toBe(12);

  // Status checks neither spend the sign-in allowance nor lend to it, and are still capped.
  const shared = visitor(address());
  expect(await allowed(pairing, { method: 'GET', tries: 100 }, shared)).toBe(80);
  expect(await allowed('auth/google', { method: 'GET', tries: 20 }, shared)).toBe(10);
  expect((await shared('GET', 'home')).statusCode).toBe(401);
});

it('tells a limited visitor in whole seconds when the next request will be accepted', async () => {
  const guest = visitor(address());
  const signIn = () => guest('GET', 'auth/google');
  const limited = async () => {
    const response = await signIn();
    expect(response.statusCode).toBe(429);
    return response.headers['retry-after'];
  };
  for (let i = 0; i < 10; i++) expect((await signIn()).statusCode).toBe(302);
  expect(await limited()).toBe('5');
  pass(1500);
  expect(await limited()).toBe('4');
  pass(4000);
  expect((await signIn()).statusCode).toBe(302);

  // The minute limit: 30 requests over 29 seconds leave 31 until the first one expires.
  const steady = visitor(address());
  for (let i = 0; i < 30; i++) {
    if (i) pass(1000);
    expect((await steady('GET', 'auth/google')).statusCode).toBe(302);
  }
  const blocked = await steady('GET', 'auth/google');
  expect([blocked.statusCode, blocked.headers['retry-after']]).toEqual([429, '31']);
  pass(30000);
  expect((await steady('GET', 'auth/google')).statusCode).toBe(429);
  pass(1000);
  expect((await steady('GET', 'auth/google')).statusCode).toBe(302);
});

it('removes an unconfirmed Telegram account after its link expires and keeps live and confirmed ones', async () => {
  const [abandoned, waiting] = await seedLearners(address());
  const [confirmed] = await seedLearners(address());
  if (!abandoned || !waiting || !confirmed) throw new Error('Fixture learners were not seeded');
  for (const learner of [abandoned, waiting, confirmed]) {
    await issueLink(learner);
    await startBot(learner);
  }
  await confirmBot(confirmed);
  const stored = async ({ student }: Learner) =>
    (
      await withPgClient((db) =>
        db.query(
          `SELECT p.chat_id AS pending,e.telegram_chat_id AS confirmed
           FROM student_portal_enrollments e LEFT JOIN student_portal_telegram_pairings p
             ON p.enrollment_id=e.id WHERE e.student_id=$1`,
          [student],
        ),
      )
    ).rows[0];
  await withPgClient((db) =>
    db.query(
      `UPDATE student_portal_telegram_pairings p SET expires_at=now()
       FROM student_portal_enrollments e WHERE e.id=p.enrollment_id AND e.student_id=$1`,
      [abandoned.student],
    ),
  );
  expect((await stored(abandoned)).pending).toBe(String(abandoned.chat));
  await deleteExpiredPairings();
  expect(await stored(abandoned)).toEqual({ pending: null, confirmed: null });
  expect((await stored(waiting)).pending).toBe(String(waiting.chat));
  expect(await stored(confirmed)).toEqual({ pending: null, confirmed: String(confirmed.chat) });

  await confirmBot(waiting);
  await issueLink(abandoned);
  await startBot(abandoned);
  await confirmBot(abandoned);
});
