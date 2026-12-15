import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { portalStore } from '../src/domain/student-portal-store.js';
import { registerStudentPortal } from '../src/transport/student-portal-routes.js';

const host = 'app.example.test';
type Attempt = Parameters<typeof portalStore.beginAttempt>[0];
const clients: ReturnType<typeof Fastify>[] = [];

async function fixture() {
  const app = Fastify();
  clients.push(app);
  await app.register(cookie);
  let pending: Attempt | undefined;
  const db = {
    beginAttempt: vi.fn(async (attempt: Attempt) => {
      pending = attempt;
    }),
    consumeAttempt: vi.fn(async (state: string, browser: string) => {
      if (!pending || state !== pending.state || browser !== pending.browser) return null;
      const { verifier, nonce } = pending;
      pending = undefined;
      return { verifier, nonce };
    }),
    startSession: vi.fn(async () => true),
    endSession: vi.fn(async () => {}),
    readHome: vi.fn(async () => ({ lessons: [], materials: [], balance: 0, payments: [] })),
  } satisfies typeof portalStore;
  const oauth = {
    authorizationUrl: vi.fn((state: string) => `https://accounts.google.com/?state=${state}`),
    verify: vi.fn(async () => ({
      subject: 'student-google-sub',
      email: 'student@gmail.com',
      googleControlsMailbox: true,
    })),
  };
  registerStudentPortal(app, oauth, host, async () => {}, db);
  const visit = (path: string, headers: Record<string, string> = {}) =>
    app.inject({ url: path, headers: { host, ...headers } });
  async function signIn() {
    const start = await visit('/student/auth/google');
    const state = new URL(start.headers.location ?? '').searchParams.get('state');
    const browser = String(start.headers['set-cookie']).split(';')[0];
    if (!browser) throw new Error('OAuth browser cookie missing');
    return { path: `/student/auth/google/callback?state=${state}&code=stub-code`, browser };
  }
  return { app, visit, signIn, db, oauth };
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe('student portal HTTP boundary', () => {
  it('requires a portal cookie, not a teacher cookie, and never accepts a learner ID from the browser', async () => {
    const { visit, signIn, db } = await fixture();
    const anonymous = await visit('/student/home?studentId=another', {
      cookie: 'esl_refresh=teacher',
    });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.headers['cache-control']).toContain('no-store');
    expect(db.readHome).not.toHaveBeenCalled();
    const { path, browser } = await signIn();
    const callback = await visit(path, { cookie: browser });
    expect(callback.headers.location).toBe('/portal');
    const session = callback.cookies.find((value) => value.name === '__Host-esl_student');
    expect(session).toMatchObject({ httpOnly: true, path: '/', secure: true });
    expect(
      (
        await visit('/student/home?studentId=another', {
          cookie: `__Host-esl_student=${session?.value}`,
        })
      ).statusCode,
    ).toBe(200);
    expect(db.readHome).toHaveBeenCalledWith(session?.value);
  });

  it('rejects a different browser and a replay without calling Google twice', async () => {
    const { visit, signIn, oauth } = await fixture();
    const { path, browser } = await signIn();
    expect(
      (await visit(path, { cookie: '__Host-esl_student_google=' + 'x'.repeat(43) })).headers
        .location,
    ).toContain('login=failed');
    expect(oauth.verify).not.toHaveBeenCalled();
    expect((await visit(path, { cookie: browser })).headers.location).toBe('/portal');
    expect((await visit(path, { cookie: browser })).headers.location).toContain('login=failed');
    expect(oauth.verify).toHaveBeenCalledTimes(1);
  });

  it('does not issue a session for a verified but uninvited identity', async () => {
    const { visit, signIn, db } = await fixture();
    db.startSession.mockResolvedValue(false);
    const { path, browser } = await signIn();
    const result = await visit(path, { cookie: browser });
    expect(result.headers.location).toContain('not-enrolled');
    expect(result.cookies.some((value) => value.name === '__Host-esl_student')).toBe(false);
  });

  it('rejects another host and requires canonical origin for logout', async () => {
    const { app, visit, db } = await fixture();
    expect((await visit('/student/home', { host: 'old.example.test' })).statusCode).toBe(404);
    const token = 'x'.repeat(43);
    const logout = (origin: string) =>
      app.inject({
        method: 'POST',
        url: '/student/logout',
        headers: {
          host,
          origin,
          'transfer-encoding': 'chunked',
          cookie: `__Host-esl_student=${token}`,
        },
      });
    expect((await logout('https://other.example.test')).statusCode).toBe(403);
    expect(db.endSession).not.toHaveBeenCalled();
    expect((await logout(`https://${host}`)).statusCode).toBe(204);
    expect(db.endSession).toHaveBeenCalledWith(token);
  });
});
