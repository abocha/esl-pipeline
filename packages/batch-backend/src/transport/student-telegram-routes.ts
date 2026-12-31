import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { createSession, getEnrollment, permitted } from '../domain/portal-access.js';
import { portalToken, portalTokenHash } from '../domain/student-portal-store.js';
import { logger } from '../infrastructure/logger.js';
import {
  botAvailable,
  type TelegramPurpose,
  TelegramVerificationError,
  type TelegramVerifyFailure,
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

export function registerTelegram(portal: FastifyInstance, provider: Provider, pairing = false) {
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
    if (!body.success || (body.data.mode === 'messages' && (pairing || !botAvailable())))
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
        `UPDATE student_portal_enrollments SET telegram_messages=false,telegram_chat_id=NULL,notice_delivery='auto',
       telegram_subject=CASE WHEN $2 THEN telegram_subject END WHERE id=$1`,
        [e.id, body.data.messagesOnly],
      );
      await db.query(
        `DELETE FROM student_portal_telegram_attempts WHERE session_hash IN
       (SELECT token_hash FROM student_portal_sessions WHERE enrollment_id=$1)`,
        [e.id],
      );
      await db.query('DELETE FROM student_portal_telegram_pairings WHERE enrollment_id=$1', [e.id]);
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
      .union([
        z.object({
          state: randomToken,
          code: z.string().min(1).max(4096),
          error: z.undefined().optional(),
        }),
        z.object({
          state: randomToken,
          error: z.string().min(1).max(128),
          code: z.undefined().optional(),
        }),
      ])
      .safeParse(req.query);
    const browser = randomToken.safeParse(req.cookies[cookie]);
    let mode: TelegramPurpose | 'unknown' = 'unknown';
    type Stage =
      | TelegramVerifyFailure
      | 'callback_query'
      | 'callback_cookie'
      | 'attempt_store'
      | 'attempt_missing'
      | 'session_mismatch'
      | 'declined'
      | 'verification'
      | 'attempt_invalidated'
      | 'binding_unavailable'
      | 'mailbox_unverified'
      | 'subject_mismatch'
      | 'bot_unavailable'
      | 'persist'
      | 'saved';
    const observe = (stage: Stage) =>
      logger.info('Learner Telegram callback', { event: 'learner_telegram_callback', mode, stage });
    const failure = (stage: Stage) => {
      observe(stage);
      return reply.redirect(
        mode === 'login' || mode === 'unknown'
          ? '/portal?login=failed'
          : settings + '&error=telegram',
      );
    };
    if (!query.success) return failure('callback_query');
    if (!browser.success) return failure('callback_cookie');
    const state = portalTokenHash(query.data.state);
    let attempt: Attempt | undefined;
    try {
      attempt = await calendarTransaction(
        async (db) =>
          (
            await db.query<Attempt>(
              `UPDATE student_portal_telegram_attempts SET claimed_at=now()
        WHERE state_hash=$1 AND browser_hash=$2 AND expires_at>now() AND claimed_at IS NULL
        RETURNING verifier,nonce,mode,session_hash`,
              [state, portalTokenHash(browser.data)],
            )
          ).rows[0],
      );
    } catch {
      return failure('attempt_store');
    }
    if (!attempt) return failure('attempt_missing');
    const claimed = attempt;
    mode = claimed.mode;
    reply.clearCookie(cookie, cookieOptions);
    const token = sessionToken(req);
    if (mode !== 'login' && (!token || claimed.session_hash !== portalTokenHash(token)))
      return failure('session_mismatch');
    if (!query.data.code) {
      observe('declined');
      return reply.redirect(mode === 'login' ? '/portal' : settings);
    }

    let identity: Awaited<ReturnType<Provider['verify']>>;
    try {
      identity = await provider.verify(query.data.code, claimed.verifier, claimed.nonce, mode);
    } catch (error) {
      return failure(error instanceof TelegramVerificationError ? error.stage : 'verification');
    }

    const session = portalToken();
    try {
      const result = await calendarTransaction(async (db): Promise<Stage> => {
        // Lock enrollment before consuming an attempt, in the same order used by disconnect/revoke.
        // A settings change while the provider was in flight can remove this claimed attempt.
        if (claimed.mode === 'login') {
          const found = (
            await db.query<{ id: string; student_id: string; email: string }>(
              'SELECT id,student_id,email FROM student_portal_enrollments WHERE telegram_subject=$1 AND revoked_at IS NULL FOR UPDATE',
              [identity.subject],
            )
          ).rows[0];
          if (!found || !permitted(found.student_id, found.email)) return 'binding_unavailable';
          const finished = await db.query(
            'DELETE FROM student_portal_telegram_attempts WHERE state_hash=$1 AND claimed_at IS NOT NULL AND expires_at>now()',
            [state],
          );
          if (!finished.rowCount) return 'attempt_invalidated';
          await createSession(db, found.id, session);
          return 'saved';
        }
        const e = await getEnrollment(db, token);
        if (!e) return 'binding_unavailable';
        if (!e.verified) return 'mailbox_unverified';
        if (e.telegram_subject && e.telegram_subject !== identity.subject)
          return 'subject_mismatch';
        if (claimed.mode === 'messages') {
          if (e.telegram_subject !== identity.subject) return 'subject_mismatch';
          if (pairing || !botAvailable()) return 'bot_unavailable';
          if (!identity.chatId) return 'profile_id_missing';
        }
        const finished = await db.query(
          'DELETE FROM student_portal_telegram_attempts WHERE state_hash=$1 AND claimed_at IS NOT NULL AND expires_at>now()',
          [state],
        );
        if (!finished.rowCount) return 'attempt_invalidated';
        if (claimed.mode === 'messages') {
          await db.query(
            'UPDATE student_portal_enrollments SET telegram_chat_id=$1,telegram_messages=true WHERE id=$2',
            [identity.chatId, e.id],
          );
        } else {
          await db.query('UPDATE student_portal_enrollments SET telegram_subject=$1 WHERE id=$2', [
            identity.subject,
            e.id,
          ]);
        }
        return 'saved';
      });
      if (result !== 'saved') return failure(result);
      observe('saved');
      return mode === 'login'
        ? reply
            .setCookie(sessionCookie, session, { ...cookieOptions, maxAge: 28800 })
            .redirect('/portal')
        : reply.redirect(settings);
    } catch {
      return failure('persist');
    }
  });
}
