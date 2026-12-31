import { createHash } from 'node:crypto';
import type { FastifyInstance, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';

import { readPortalTranscript } from '../application/confirmed-lesson-transcript.js';
import { calendarTransaction } from '../domain/calendar-repository.js';
import { getEnrollment, rollout } from '../domain/portal-access.js';
import { fileTypes } from '../domain/student-materials.js';
import { portalStore, portalToken, readMaterialFile } from '../domain/student-portal-store.js';
import { StudentGoogleSignIn } from '../infrastructure/student-google-sign-in.js';
import { telegramProvider } from '../infrastructure/student-telegram.js';
import { registerPortalBooking } from './portal-booking-routes.js';
import {
  cookieOptions,
  randomToken,
  registerStudentAccount,
  sessionCookie,
  sessionToken,
} from './student-account-routes.js';
import { registerStudentNoticePreferences } from './student-notice-preferences.js';
import { portalLimits } from './student-portal-rate.js';
import {
  registerTelegramPairing,
  registerTelegramPairingWebhook,
  telegramPairingConfig,
} from './student-telegram-pairing.js';
import { registerTelegram } from './student-telegram-routes.js';

const attemptCookie = '__Host-esl_student_google';

const callbackQuery = z.object({ state: randomToken, code: z.string().min(1).max(4096) });
const callbackPath = '/api/student/auth/google/callback';

export function registerStudentPortal(
  app: FastifyInstance,
  oauth: Pick<StudentGoogleSignIn, 'authorizationUrl' | 'verify'>,
  host: string,
  rateLimit: preHandlerHookHandler,
  db: typeof portalStore = portalStore,
) {
  const pairing = telegramPairingConfig();
  if (pairing) {
    app.register(
      async (webhook) => {
        webhook.setErrorHandler((_error, _req, reply) => reply.code(500).send());
        registerTelegramPairingWebhook(webhook, pairing, host);
      },
      { prefix: '/student' },
    );
  }
  app.register(
    async (portal) => {
      portal.setErrorHandler((_error, _request, reply) => {
        return reply.code(500).send({ error: 'student_portal_unavailable' });
      });
      portal.addHook('onRequest', async (request, reply) => {
        reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
        if (request.hostname !== host) return reply.code(404).send();
        if (
          !['GET', 'HEAD'].includes(request.method) &&
          request.headers.origin !== 'https://' + host
        )
          return reply.code(403).send();
      });

      portal.addHook('preHandler', rateLimit);
      const pilot = rollout();
      if (pilot)
        portal.addHook('preHandler', async (req, reply) => {
          const token = sessionToken(req);
          if (
            token &&
            !req.url.startsWith('/student/auth/') &&
            req.routeOptions.url !== '/student/logout' &&
            !(await calendarTransaction((db) => getEnrollment(db, token)))
          )
            return reply.clearCookie(sessionCookie, cookieOptions).code(401).send();
        });
      const telegram = telegramProvider(host);
      if (telegram) registerTelegram(portal, telegram, !!pairing);
      if (pairing) registerTelegramPairing(portal, pairing);
      registerStudentAccount(portal, !!telegram, undefined, !!pairing);
      registerStudentNoticePreferences(portal);
      registerPortalBooking(portal);
      portal.get('/auth/google', async (_request, reply) => {
        const attempt = {
          state: portalToken(),
          browser: portalToken(),
          verifier: portalToken(),
          nonce: portalToken(),
        };
        await db.beginAttempt(attempt);
        const challenge = createHash('sha256').update(attempt.verifier).digest('base64url');
        return reply
          .setCookie(attemptCookie, attempt.browser, { ...cookieOptions, maxAge: 600 })
          .redirect(oauth.authorizationUrl(attempt.state, attempt.nonce, challenge));
      });

      portal.get('/auth/google/callback', async (request, reply) => {
        const query = callbackQuery.safeParse(request.query);
        const browser = randomToken.safeParse(request.cookies[attemptCookie]);
        if (!query.success || !browser.success) return reply.redirect('/portal?login=failed');

        const attempt = await db.consumeAttempt(query.data.state, browser.data);
        if (!attempt) return reply.redirect('/portal?login=failed');
        reply.clearCookie(attemptCookie, cookieOptions);

        let identity: Awaited<ReturnType<StudentGoogleSignIn['verify']>>;
        try {
          identity = await oauth.verify(query.data.code, attempt.verifier, attempt.nonce);
        } catch {
          return reply.redirect('/portal?login=failed');
        }
        const token = portalToken();
        if (
          (pilot &&
            (!identity.googleControlsMailbox || identity.email.toLowerCase() !== pilot.email)) ||
          !(await db.startSession(identity, token, pilot?.student))
        )
          return reply.redirect('/portal?login=not-enrolled');
        return reply
          .setCookie(sessionCookie, token, { ...cookieOptions, maxAge: 8 * 3600 })
          .redirect('/portal');
      });

      portal.get('/home', async (request, reply) => {
        const token = randomToken.safeParse(request.cookies[sessionCookie]);
        const home = token.success ? await db.readHome(token.data) : null;
        return home ? reply.send(home) : reply.code(401).send({ error: 'sign_in_required' });
      });

      portal.get('/materials/:id/file', async (request, reply) => {
        const token = randomToken.safeParse(request.cookies[sessionCookie]);
        if (!token.success) return reply.code(401).send({ error: 'sign_in_required' });
        const params = z.object({ id: z.guid() }).safeParse(request.params);
        const file = params.success ? await readMaterialFile(token.data, params.data.id) : null;
        if (!file) return reply.code(404).send({ error: 'not_found' });
        const play =
          file.format === 'mp3' &&
          z.object({ play: z.literal('1') }).safeParse(request.query).success;
        if (play) {
          const range = request.headers.range;
          const size = file.content.length;
          reply.header('Accept-Ranges', 'bytes');
          if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            const start = match?.[1] ? Number(match[1]) : Math.max(0, size - Number(match?.[2]));
            const end = match?.[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
            if (
              !match ||
              (!match[1] && !match[2]) ||
              !Number.isSafeInteger(start) ||
              !Number.isSafeInteger(end) ||
              start > end ||
              !size
            )
              return reply
                .header('Content-Range', 'bytes */' + size)
                .code(416)
                .send();
            reply.header('Content-Range', 'bytes ' + start + '-' + end + '/' + size).code(206);
            file.content = file.content.subarray(start, end + 1);
          }
        }
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .header('Content-Security-Policy', "default-src 'none'; sandbox")
          .header('Cross-Origin-Resource-Policy', 'same-origin')
          .header(
            'Content-Disposition',
            `${play ? 'inline' : 'attachment'}; filename="material-${params.data?.id}.${file.format}"`,
          )
          .type(fileTypes[file.format])
          .send(file.content);
      });

      portal.get('/lessons/:lessonId/transcript', async (request, reply) => {
        const token = randomToken.safeParse(request.cookies[sessionCookie]);
        if (!token.success) return reply.code(401).send({ error: 'sign_in_required' });
        const params = z.object({ lessonId: z.guid() }).safeParse(request.params);
        const result = params.success
          ? await readPortalTranscript(token.data, params.data.lessonId)
          : null;
        return result ? reply.send(result) : reply.code(404).send({ error: 'not_found' });
      });

      portal.post(
        '/logout',
        {
          onRequest: async (request, reply) => {
            if (request.headers.origin !== `https://${host}`) return reply.code(403).send();
            // A proxy may forward an empty fetch POST as a chunked stream without a
            // media type. Logout consumes only the cookie, never a request body.
            request.headers['content-type'] ??= 'text/plain';
          },
        },
        async (request, reply) => {
          const token = randomToken.safeParse(request.cookies[sessionCookie]);
          if (token.success) await db.endSession(token.data);
          return reply.clearCookie(sessionCookie, cookieOptions).code(204).send();
        },
      );
    },
    { prefix: '/student' },
  );
}

export function registerConfiguredStudentPortal(
  app: FastifyInstance,
  rateLimit?: preHandlerHookHandler,
  db: typeof portalStore = portalStore,
) {
  if (process.env.STUDENT_PORTAL_ENABLED !== 'true') return;
  const clientId = process.env.STUDENT_GOOGLE_CLIENT_ID;
  const clientSecret = process.env.STUDENT_GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.STUDENT_GOOGLE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri)
    throw new Error('Student portal Google credentials are missing');
  const target = new URL(redirectUri);
  if (
    (process.env.NODE_ENV === 'production' && target.hostname !== 'learner.eslpipeline.com') ||
    target.protocol !== 'https:' ||
    target.pathname !== callbackPath ||
    target.search ||
    target.hash ||
    target.username ||
    target.password ||
    target.port
  )
    throw new Error('Student portal requires its canonical HTTPS callback URL');
  registerStudentPortal(
    app,
    new StudentGoogleSignIn({ clientId, clientSecret, redirectUri }),
    target.hostname,
    rateLimit ?? portalLimits(),
    db,
  );
}
