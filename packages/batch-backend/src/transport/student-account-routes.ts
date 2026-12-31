import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { getEnrollment, issueCode, verifyCode } from '../domain/portal-access.js';
import { portalToken, portalTokenHash } from '../domain/student-portal-store.js';

export const cookieOptions = {
  secure: true,
  httpOnly: true,
  path: '/' as const,
  sameSite: 'lax' as const,
};
export const sessionCookie = '__Host-esl_student';
export const randomToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export function sessionToken(request: FastifyRequest) {
  return randomToken.safeParse(request.cookies[sessionCookie]).data ?? '';
}
const browserCookie = '__Host-esl_portal_code';

export async function sendSignInCode(email: string, code: string, key: string) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
    headers: {
      Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
      'Content-Type': 'application/json',
      'Idempotency-Key': 'portal-code/' + key,
    },
    body: JSON.stringify({
      from: 'notifications@eslpipeline.com',
      to: [email],
      subject: 'Код входа в ESL Pipeline',
      text:
        code +
        ' — код для входа в кабинет ученика. Действует 10 минут в том браузере, где вы запросили вход. Никому его не сообщайте. Если вы не запрашивали код, ничего делать не нужно.',
    }),
  });
  await response.body?.cancel();
  if (!response.ok) throw Error('Code delivery unavailable');
}

export function registerStudentAccount(
  portal: FastifyInstance,
  telegram: boolean,
  send = sendSignInCode,
  pairing = false,
) {
  const email =
    process.env.STUDENT_EMAIL_CODE_ENABLED === 'true' && !!process.env.RESEND_API_KEY?.trim();
  portal.get('/auth/options', async () => ({ email, telegram }));
  if (email) {
    portal.post('/auth/email/request', async (request, reply) => {
      const body = z
        .object({ email: z.string().trim().toLowerCase().pipe(z.email().max(254)) })
        .strict()
        .safeParse(request.body);
      if (!body.success) return reply.code(400).send();
      // A second request during cooldown must not discard the browser binding of the first code.
      const browser = randomToken.safeParse(request.cookies[browserCookie]).data ?? portalToken();
      const code = await issueCode(
        body.data.email,
        portalTokenHash(`${browser}:${body.data.email}`),
      );
      // Identical response and cookie for unknown addresses. Never log the code or provider response.
      if (code)
        void send(body.data.email, code, portalToken()).catch(() =>
          portal.log.warn('Code delivery unavailable'),
        );
      return reply
        .setCookie(browserCookie, browser, { ...cookieOptions, maxAge: 600 })
        .code(202)
        .send({ ok: true });
    });
    portal.post('/auth/email/verify', async (request, reply) => {
      const browser = randomToken.safeParse(request.cookies[browserCookie]);
      const body = z
        .object({
          email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
          code: z.string().regex(/^[0-9]{8}$/),
        })
        .strict()
        .safeParse(request.body);
      const token = portalToken();
      if (
        !browser.success ||
        !body.success ||
        !(await verifyCode(
          portalTokenHash(`${browser.data}:${body.data.email}`),
          body.data.code,
          token,
        ))
      )
        return reply.code(401).send({ error: 'invalid_or_expired' });
      return reply
        .clearCookie(browserCookie, cookieOptions)
        .setCookie(sessionCookie, token, { ...cookieOptions, maxAge: 28800 })
        .code(204)
        .send();
    });
  }
  // Older clients send homework and schedule together. New clients send just the edited choice.
  const changes = z
    .object({
      homework: z.boolean().optional(),
      schedule: z.boolean().optional(),
      payments: z.boolean().optional(),
      reminders: z.boolean().optional(),
      soonReminder: z.boolean().optional(),
      delivery: z.enum(['auto', 'email', 'both']).optional(),
    })
    .strict()
    .refine((fields) => Object.keys(fields).length > 0);
  portal.route({
    method: ['GET', 'PUT'],
    url: '/account',
    handler: async (req, reply) => {
      const body = req.method === 'PUT' ? changes.safeParse(req.body) : null;
      if (body && !body.success) return reply.code(400).send();
      const result = await calendarTransaction(async (db) => {
        const e = await getEnrollment(db, sessionToken(req));
        if (!e) return null;
        if (body) {
          const { delivery = e.notice_delivery } = body.data;
          if (!e.verified && !e.telegram_messages) return false;
          // There is a place to choose only while both are connected.
          if (delivery !== 'auto' && !(e.verified && e.telegram_messages)) return false;
          // getEnrollment holds the row lock until commit, including across different sessions.
          e.homework_email_enabled = body.data.homework ?? e.homework_email_enabled;
          e.schedule_notifications = body.data.schedule ?? e.schedule_notifications;
          e.payment_notifications = body.data.payments ?? e.payment_notifications;
          e.lesson_reminders = body.data.reminders ?? e.lesson_reminders;
          e.soon_reminder = e.lesson_reminders && (body.data.soonReminder ?? e.soon_reminder);
          e.notice_delivery = delivery;
          await db.query(
            `UPDATE student_portal_enrollments SET homework_email_enabled=$2,schedule_notifications=$3,
               payment_notifications=$4,lesson_reminders=$5,soon_reminder=$6,notice_delivery=$7
             WHERE id=$1`,
            [
              e.id,
              e.homework_email_enabled,
              e.schedule_notifications,
              e.payment_notifications,
              e.lesson_reminders,
              e.soon_reminder,
              e.notice_delivery,
            ],
          );
        }
        return {
          verified: e.verified,
          homework: e.homework_email_enabled,
          schedule: e.schedule_notifications,
          payments: e.payment_notifications,
          reminders: e.lesson_reminders,
          soonReminder: e.soon_reminder,
          delivery: e.notice_delivery,
          telegram,
          linked: !!e.telegram_subject,
          messages: e.telegram_messages,
          canMessage: pairing,
          homeworkAvailable: process.env.STUDENT_HOMEWORK_EMAIL_ENABLED === 'true',
          scheduleAvailable: process.env.STUDENT_BOOKING_NOTICES_ENABLED === 'true',
          paymentsAvailable: process.env.STUDENT_PAYMENT_NOTICES_ENABLED === 'true',
          remindersAvailable: process.env.STUDENT_LESSON_REMINDERS_ENABLED === 'true',
        };
      });
      return result ? reply.send(result) : reply.code(result === false ? 409 : 401).send();
    },
  });
}
