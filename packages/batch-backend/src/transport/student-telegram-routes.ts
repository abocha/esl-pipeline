import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { createSession, getEnrollment, permitted } from '../domain/portal-access.js';
import { portalToken, portalTokenHash } from '../domain/student-portal-store.js';
import {
  botAvailable,
  type TelegramPurpose,
  telegramProvider,
} from '../infrastructure/student-telegram.js';
import {
  cookieOptions,
  randomToken,
  sessionCookie,
  sessionToken,
} from './student-account-routes.js';

const cookie = '__Host-esl_student_telegram';
const settings = '/portal?tab=settings';
type Attempt = {
  session_hash: string | null;
  nonce: string;
  verifier: string;
  mode: TelegramPurpose;
};
type Provider = NonNullable<ReturnType<typeof telegramProvider>>;

export function registerTelegram(portal: FastifyInstance, provider: Provider) {
  async function begin(mode: TelegramPurpose, req: FastifyRequest) {
    const nonce = portalToken(),
      verifier = portalToken(),
      state = portalToken(),
      browser = portalToken();
    const token = mode === 'login' ? null : sessionToken(req);
    const saved = await calendarTransaction(async (db) => {
      if (token !== null && (!token || !(await getEnrollment(db, token)))) return false;
      await db.query('DELETE FROM student_portal_telegram_attempts WHERE expires_at<=now()');
      await db.query(
        `INSERT INTO student_portal_telegram_attempts(state_hash,browser_hash,verifier,nonce,session_hash,mode,expires_at)
     VALUES($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')`,
        [
          portalTokenHash(state),
          portalTokenHash(browser),
          verifier,
          nonce,
          token ? portalTokenHash(token) : null,
          mode,
        ],
      );
      return true;
    });
    return saved ? { browser, url: provider.url(state, nonce, verifier, mode) } : null;
  }
  portal.get('/auth/telegram', async (req, reply) => {
    const start = await begin('login', req);
    if (!start) return reply.code(401).send();
    return reply
      .setCookie(cookie, start.browser, { ...cookieOptions, maxAge: 600 })
      .redirect(start.url);
  });
  portal.post('/auth/telegram/link', async (req, reply) => {
    const body = z
      .object({ mode: z.enum(['link', 'messages']) })
      .strict()
      .safeParse(req.body);
    if (!body.success || (body.data.mode === 'messages' && !botAvailable()))
      return reply.code(400).send();
    const start = await begin(body.data.mode, req);
    if (!start) return reply.code(401).send();
    return reply
      .setCookie(cookie, start.browser, { ...cookieOptions, maxAge: 600 })
      .send({ url: start.url });
  });
  portal.post('/auth/telegram/remove', async (req, reply) => {
    const body = z.object({ messagesOnly: z.boolean() }).strict().safeParse(req.body);
    if (!body.success) return reply.code(400).send();
    const result = await calendarTransaction(async (db) => {
      const token = sessionToken(req);
      const e = await getEnrollment(db, token);
      if (!e) return false;
      await db.query(
        `UPDATE student_portal_enrollments SET telegram_messages=false,telegram_chat_id=NULL,
       telegram_subject=CASE WHEN $2 THEN telegram_subject END WHERE id=$1`,
        [e.id, body.data.messagesOnly],
      );
      await db.query(
        `DELETE FROM student_portal_telegram_attempts WHERE session_hash IN
       (SELECT token_hash FROM student_portal_sessions WHERE enrollment_id=$1)`,
        [e.id],
      );
      if (!body.data.messagesOnly)
        await db.query(
          'DELETE FROM student_portal_sessions WHERE enrollment_id=$1 AND token_hash<>$2',
          [e.id, portalTokenHash(token)],
        );
      return true;
    });
    return reply.code(result ? 204 : 401).send();
  });
  portal.get('/auth/telegram/callback', async (req, reply) => {
    const query = z
      .object({ state: randomToken, code: z.string().min(1).max(4096) })
      .safeParse(req.query);
    const browser = randomToken.safeParse(req.cookies[cookie]);
    const failed = '/portal?login=failed';
    if (!query.success || !browser.success) return reply.redirect(failed);
    const attempt = await calendarTransaction(
      async (db) =>
        (
          await db.query<Attempt>(
            `DELETE FROM student_portal_telegram_attempts
      WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() RETURNING verifier,nonce,mode,session_hash`,
            [portalTokenHash(query.data.state), portalTokenHash(browser.data)],
          )
        ).rows[0],
    );
    if (!attempt) return reply.redirect(failed);
    reply.clearCookie(cookie, cookieOptions);
    const token = sessionToken(req);
    if (attempt.mode !== 'login' && attempt.session_hash !== portalTokenHash(token))
      return reply.redirect(settings + '&error=telegram');
    try {
      const identity = await provider.verify(
        query.data.code,
        attempt.verifier,
        attempt.nonce,
        attempt.mode,
      );
      const session = portalToken();
      const ok = await calendarTransaction(async (db) => {
        if (attempt.mode === 'login') {
          const found = (
            await db.query<{ id: string; student_id: string; email: string }>(
              'SELECT id,student_id,email FROM student_portal_enrollments WHERE telegram_subject=$1 AND revoked_at IS NULL FOR UPDATE',
              [identity.subject],
            )
          ).rows[0];
          if (!found || !permitted(found.student_id, found.email)) return false;
          await createSession(db, found.id, session);
          return true;
        }
        const e = await getEnrollment(db, token);
        if (!e || !e.verified || (e.telegram_subject && e.telegram_subject !== identity.subject))
          return false;
        if (attempt.mode === 'messages') {
          if (!botAvailable() || !identity.chatId || e.telegram_subject !== identity.subject)
            return false;
          await db.query(
            'UPDATE student_portal_enrollments SET telegram_chat_id=$1,telegram_messages=true WHERE id=$2',
            [identity.chatId, e.id],
          );
        } else
          await db.query('UPDATE student_portal_enrollments SET telegram_subject=$1 WHERE id=$2', [
            identity.subject,
            e.id,
          ]);
        return true;
      });
      if (!ok) throw Error('Not linked');
      if (attempt.mode === 'login')
        return reply
          .setCookie(sessionCookie, session, { ...cookieOptions, maxAge: 28800 })
          .redirect('/portal');
      return reply.redirect(settings);
    } catch {
      return reply.redirect(attempt.mode === 'login' ? failed : settings + '&error=telegram');
    }
  });
}
