import { createHash } from 'node:crypto';
import { createRemoteJWKSet, type JWTVerifyGetKey, errors as joseErrors, jwtVerify } from 'jose';
import { z } from 'zod';

const issuer = 'https://oauth.telegram.org';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks.json'), {
  timeoutDuration: 8000,
});
export type TelegramPurpose = 'login' | 'link' | 'messages';
export type TelegramVerifyFailure =
  | 'token_exchange'
  | 'token_response'
  | 'token_signature'
  | 'token_issuer'
  | 'token_audience'
  | 'token_age'
  | 'token_claims'
  | 'token_nonce'
  | 'profile_id_missing'
  | 'profile_id_type'
  | 'profile_id_range'
  | 'bot_scope_missing';
export class TelegramVerificationError extends Error {
  constructor(readonly stage: TelegramVerifyFailure) {
    super(stage);
  }
}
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
  }).catch((error: unknown) => {
    if (error instanceof joseErrors.JWTExpired) throw new TelegramVerificationError('token_age');
    if (error instanceof joseErrors.JWTClaimValidationFailed) {
      const stage =
        error.claim === 'aud'
          ? 'token_audience'
          : error.claim === 'iss'
            ? 'token_issuer'
            : error.claim === 'iat' || error.claim === 'exp'
              ? 'token_age'
              : 'token_claims';
      throw new TelegramVerificationError(stage);
    }
    throw new TelegramVerificationError('token_signature');
  });
  if (typeof payload.sub !== 'string' || !payload.sub)
    throw new TelegramVerificationError('token_claims');
  if (payload.aud !== clientId) throw new TelegramVerificationError('token_audience');
  if (!nonce || payload.nonce !== nonce) throw new TelegramVerificationError('token_nonce');
  // Bot API addressing is the signed, numeric profile id. Never coerce the OIDC subject.
  if (mode !== 'messages') return { subject: payload.sub, chatId: null };
  if (payload.id === undefined) throw new TelegramVerificationError('profile_id_missing');
  if (typeof payload.id !== 'number') throw new TelegramVerificationError('profile_id_type');
  if (!Number.isSafeInteger(payload.id) || payload.id <= 0)
    throw new TelegramVerificationError('profile_id_range');
  return { subject: payload.sub, chatId: String(payload.id) };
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
      }).catch(() => {
        throw new TelegramVerificationError('token_exchange');
      });
      if (!response.ok) throw new TelegramVerificationError('token_exchange');
      const responseBody = await response.json().catch(() => undefined);
      const parsed = z
        .object({ id_token: z.string().min(1), scope: z.string().optional() })
        .safeParse(responseBody);
      if (!parsed.success) throw new TelegramVerificationError('token_response');
      // OAuth token scope may be omitted when unchanged. An explicitly reduced scope never grants consent.
      if (
        mode === 'messages' &&
        parsed.data.scope !== undefined &&
        !parsed.data.scope.split(/\s+/).includes('telegram:bot_access')
      )
        throw new TelegramVerificationError('bot_scope_missing');
      return verifyTelegramToken(parsed.data.id_token, client, nonce, mode);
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
  if (!botAvailable() || !/^[1-9][0-9]+$/.test(chat)) return 'failed' as const;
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
  ).catch(() => null);
  if (!response || response.status >= 500 || response.status === 408) return 'unknown' as const;
  if (!response.ok) return 'failed' as const;
  const body: unknown = await response.json().catch(() => null);
  return z.object({ ok: z.literal(true) }).safeParse(body).success
    ? ('accepted' as const)
    : ('unknown' as const);
}
