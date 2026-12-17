import { createHash } from 'node:crypto';
import { createRemoteJWKSet, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';

const issuer = 'https://oauth.telegram.org';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), {
  timeoutDuration: 8000,
});
export type TelegramPurpose = 'login' | 'link' | 'messages';
export interface TelegramIdentity {
  subject: string;
  chatId: string | null;
}

export async function verifyTelegramToken(
  jwt: string,
  clientId: string,
  nonce: string,
  mode: TelegramPurpose,
  resolve: JWTVerifyGetKey = keys,
): Promise<TelegramIdentity> {
  const { payload } = await jwtVerify(jwt, resolve, {
    issuer,
    audience: clientId,
    algorithms: ['RS256', 'ES256'],
    requiredClaims: ['sub', 'exp', 'iat'],
    maxTokenAge: '10m',
    clockTolerance: 5,
  });
  if (!payload.sub || payload.aud !== clientId || payload.nonce !== nonce || !nonce)
    throw Error('Identity not verified');
  // The OIDC subject is not the Telegram chat ID. Only profile.id can be used for messages.
  const chatId =
    mode === 'messages' ? String(z.number().int().positive().safe().parse(payload.id)) : null;
  return { subject: payload.sub, chatId };
}

export function telegramProvider(host: string) {
  if (process.env.STUDENT_TELEGRAM_ENABLED !== 'true') return null;
  const client = process.env.STUDENT_TELEGRAM_CLIENT_ID;
  const secret = process.env.STUDENT_TELEGRAM_CLIENT_SECRET;
  if (!client || !/^[1-9][0-9]+$/.test(client) || !secret)
    throw Error('Dedicated Telegram login client required');
  const redirect = 'https://' + host + '/api/student/auth/telegram/callback';
  return {
    url(state: string, nonce: string, verifier: string, mode: TelegramPurpose) {
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: client,
        redirect_uri: redirect,
        scope: mode === 'messages' ? 'openid profile telegram:bot_access' : 'openid',
        state,
        nonce,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      return issuer + '/auth?' + params;
    },
    async verify(code: string, verifier: string, nonce: string, mode: TelegramPurpose) {
      const response = await fetch(issuer + '/token', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        redirect: 'error',
        headers: {
          Authorization: 'Basic ' + Buffer.from(client + ':' + secret).toString('base64'),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirect,
          code_verifier: verifier,
        }),
      });
      if (!response.ok) throw Error('Identity not verified');
      const { id_token } = z.object({ id_token: z.string() }).parse(await response.json());
      return verifyTelegramToken(id_token, client, nonce, mode);
    },
  };
}

export function botAvailable() {
  const client = process.env.STUDENT_TELEGRAM_CLIENT_ID;
  return Boolean(
    process.env.STUDENT_TELEGRAM_ENABLED === 'true' &&
      client &&
      process.env.STUDENT_TELEGRAM_BOT_TOKEN?.startsWith(client + ':'),
  );
}
export async function sendStudentTelegram(chat: string, message: string) {
  if (!botAvailable() || !/^[1-9][0-9]+$/.test(chat)) return false;
  const response = await fetch(
    'https://api.telegram.org/bot' + process.env.STUDENT_TELEGRAM_BOT_TOKEN + '/sendMessage',
    {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chat,
        text: message,
        link_preview_options: { is_disabled: true },
      }),
    },
  );
  if (!response.ok) return false;
  return z.object({ ok: z.literal(true) }).safeParse(await response.json()).success;
}
