import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { getEnrollment, permitted } from '../domain/portal-access.js';
import { portalToken, portalTokenHash } from '../domain/student-portal-store.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';
import { sessionToken } from './student-account-routes.js';

const telegramId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const startMessage = z.object({
  message: z.object({
    text: z.string().max(100),
    from: z.object({
      id: telegramId,
      is_bot: z.literal(false),
      first_name: z.string().min(1).max(128),
      username: z
        .string()
        .regex(/^[A-Za-z0-9_]{1,32}$/)
        .optional(),
    }),
    chat: z.object({ id: telegramId, type: z.literal('private') }),
  }),
});

export function telegramPairingConfig() {
  if (!botAvailable()) return null;
  const username = process.env.STUDENT_TELEGRAM_BOT_USERNAME;
  const secret = process.env.STUDENT_TELEGRAM_WEBHOOK_SECRET;
  if (!username && !secret) return null;
  if (
    !username ||
    !/^[A-Za-z0-9_]{5,32}$/.test(username) ||
    !secret ||
    !/^[A-Za-z0-9_-]{32,256}$/.test(secret)
  )
    throw new Error('Invalid student Telegram pairing configuration');
  return { username, secret };
}

function authentic(header: string | string[] | undefined, secret: string) {
  if (typeof header !== 'string') return false;
  const left = Buffer.from(header);
  const right = Buffer.from(secret);
  return left.length === right.length && timingSafeEqual(left, right);
}

type PairingConfig = NonNullable<ReturnType<typeof telegramPairingConfig>>;

export function registerTelegramPairingWebhook(
  portal: FastifyInstance,
  config: PairingConfig,
  host: string,
  notify = sendStudentTelegram,
) {
  portal.post(
    '/telegram/webhook',
    {
      bodyLimit: 64 * 1024,
      onRequest: async (req, reply) => {
        if (
          req.hostname !== host ||
          !authentic(req.headers['x-telegram-bot-api-secret-token'], config.secret)
        )
          return reply.code(404).send();
      },
    },
    async (req, reply) => {
      const parsed = startMessage.safeParse(req.body);
      if (!parsed.success) return reply.code(204).send();
      const { chat, from, text } = parsed.data.message;
      const proof = /^\/start ([A-Za-z0-9_-]{43})$/.exec(text)?.[1];
      if (!proof || chat.id !== from.id) return reply.code(204).send();
      const name = from.username ? '@' + from.username : from.first_name;
      const id = String(chat.id);
      const claimed = await calendarTransaction(async (db) => {
        const hash = portalTokenHash(proof);
        // Match the lock order of begin, confirm and disconnect.
        const e = (
          await db.query<{ id: string; student_id: string; email: string }>(
            'SELECT e.id,e.student_id,e.email FROM student_portal_telegram_pairings p ' +
              'JOIN student_portal_enrollments e ON e.id=p.enrollment_id ' +
              'JOIN student_portal_sessions s ON s.token_hash=p.session_hash AND s.enrollment_id=e.id ' +
              'WHERE p.proof_hash=$1 AND p.expires_at>now() AND s.expires_at>now() ' +
              'AND e.revoked_at IS NULL AND e.verified_email=e.email ' +
              'AND e.telegram_subject IS NOT NULL AND NOT e.telegram_messages FOR UPDATE OF e',
            [hash],
          )
        ).rows[0];
        if (!e || !permitted(e.student_id, e.email)) return false;
        const changed = await db.query(
          'UPDATE student_portal_telegram_pairings SET chat_id=$2,display_name=$3 ' +
            'WHERE proof_hash=$1 AND chat_id IS NULL AND expires_at>now()',
          [hash, id, name],
        );
        return changed.rowCount === 1;
      });
      if (claimed) {
        // A retry cannot claim again; portal status still works if this response is lost.
        await notify(
          id,
          'Вернитесь в кабинет ESL Pipeline и подтвердите этот аккаунт. / Return to ESL Pipeline and confirm this account.',
        );
      }
      return reply.code(204).send();
    },
  );
}

export function registerTelegramPairing(portal: FastifyInstance, config: PairingConfig) {
  portal.post('/auth/telegram/pairing', async (req, reply) => {
    const token = sessionToken(req);
    const proof = portalToken();
    const started = await calendarTransaction(async (db) => {
      const e = await getEnrollment(db, token);
      if (!e?.verified || !e.telegram_subject || e.telegram_messages) return false;
      await db.query('DELETE FROM student_portal_telegram_pairings WHERE expires_at<=now()');
      await db.query(
        'INSERT INTO student_portal_telegram_pairings(enrollment_id,session_hash,proof_hash,expires_at) ' +
          "VALUES($1,$2,$3,now()+interval '10 minutes') " +
          'ON CONFLICT(enrollment_id) DO UPDATE SET session_hash=excluded.session_hash, ' +
          'proof_hash=excluded.proof_hash, expires_at=excluded.expires_at, chat_id=NULL, display_name=NULL',
        [e.id, portalTokenHash(token), portalTokenHash(proof)],
      );
      return true;
    });
    return started
      ? reply.send({ url: 'https://t.me/' + config.username + '?start=' + proof })
      : reply.code(409).send();
  });

  portal.get('/auth/telegram/pairing', async (req, reply) => {
    const token = sessionToken(req);
    return calendarTransaction(async (db) => {
      const e = await getEnrollment(db, token);
      if (!e) return reply.code(401).send();
      const row = (
        await db.query<{ display_name: string | null; proof_hash: string }>(
          'SELECT display_name,proof_hash FROM student_portal_telegram_pairings ' +
            'WHERE enrollment_id=$1 AND session_hash=$2 AND expires_at>now()',
          [e.id, portalTokenHash(token)],
        )
      ).rows[0];
      return row?.display_name
        ? { state: 'confirm', account: row.display_name, pairing: row.proof_hash }
        : { state: row ? 'pending' : 'idle' };
    });
  });

  portal.post('/auth/telegram/pairing/confirm', async (req, reply) => {
    const body = z
      .object({ pairing: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .safeParse(req.body);
    if (!body.success) return reply.code(400).send();
    const token = sessionToken(req);
    try {
      const enabled = await calendarTransaction(async (db) => {
        const e = await getEnrollment(db, token);
        if (!e?.verified || !e.telegram_subject || e.telegram_messages) return false;
        const row = (
          await db.query<{ chat_id: string }>(
            'DELETE FROM student_portal_telegram_pairings WHERE enrollment_id=$1 AND session_hash=$2 ' +
              'AND proof_hash=$3 AND expires_at>now() AND chat_id IS NOT NULL RETURNING chat_id',
            [e.id, portalTokenHash(token), body.data.pairing],
          )
        ).rows[0];
        if (!row) return false;
        await db.query(
          'UPDATE student_portal_enrollments SET telegram_chat_id=$2,telegram_messages=true WHERE id=$1',
          [e.id, row.chat_id],
        );
        return true;
      });
      return reply.code(enabled ? 204 : 409).send();
    } catch (error) {
      if ((error as { code?: string }).code === '23505') return reply.code(409).send();
      throw error;
    }
  });
}
