import { generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';

import {
  calendarBusy,
  defaultRules,
  lessonSlots,
  withinNotice,
} from '../src/application/portal-availability.js';
import { verifyTelegramToken } from '../src/infrastructure/student-telegram.js';
import { portalBucket } from '../src/transport/student-portal-rate.js';

it('separates login, code, booking and material limits', () => {
  expect(
    new Set(
      ['auth/google', 'auth/email/request', 'booking', 'materials/:id/file'].map((p) =>
        portalBucket('/student/' + p),
      ),
    ).size,
  ).toBe(4);
});
it('honours inclusive deadlines, buffers, daily limits, local-day exceptions and DST folds', () => {
  const now = Date.parse('2030-01-07T00:00:00Z'),
    at = now + 12 * 3600000;
  expect(withinNotice(at, now, 12)).toBe(true);
  expect(withinNotice(at, now + 1, 12)).toBe(false);
  const rules = {
    ...defaultRules,
    horizon: 1,
    limit: 2,
    weekly: [{ weekday: 1, start: '19:00', end: '21:00' }],
  };
  expect(lessonSlots(rules, 'Asia/Ho_Chi_Minh', now, [], [])).toEqual([
    new Date(at).toISOString(),
    new Date(at + 3600000).toISOString(),
  ]);
  expect(
    lessonSlots(rules, 'Asia/Ho_Chi_Minh', now, [{ start: at - 60000, end: at - 1000 }], []),
  ).toHaveLength(1);
  expect(lessonSlots(rules, 'Asia/Ho_Chi_Minh', now, [], [at - 1000000, at - 2000000])).toEqual([]);
  expect(
    lessonSlots(
      { ...rules, overrides: [{ date: '2030-01-07', ranges: [] }] },
      'Asia/Ho_Chi_Minh',
      now,
      [],
      [],
    ),
  ).toEqual([]);
  expect(
    lessonSlots(
      { ...rules, notice: 0, weekly: [{ weekday: 0, start: '00:30', end: '03:00' }] },
      'America/New_York',
      Date.parse('2026-11-01T04:00:00Z'),
      [],
      [],
    ),
  ).toEqual([]);
});
it('requires a signed Telegram subject, issuer, audience and browser nonce; does not take chat ID from sub', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const token = await new SignJWT({ sub: 'subject', id: 12345, nonce: 'verified' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .setAudience('777')
    .setIssuer('https://oauth.telegram.org')
    .sign(privateKey);
  const resolve = async () => publicKey;
  await expect(verifyTelegramToken(token, '777', 'verified', 'messages', resolve)).resolves.toEqual(
    { subject: 'subject', chatId: '12345' },
  );
  await expect(verifyTelegramToken(token, '777', 'verified', 'login', resolve)).resolves.toEqual({
    subject: 'subject',
    chatId: null,
  });
  await expect(
    verifyTelegramToken(token, '888', 'verified', 'login', resolve),
  ).rejects.toMatchObject({ stage: 'token_audience' });
  await expect(verifyTelegramToken(token, '777', 'wrong', 'login', resolve)).rejects.toMatchObject({
    stage: 'token_nonce',
  });
});

it('does not guess chat addresses when Telegram profile proof is absent or malformed', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256');
  const signed = (id?: unknown) =>
    new SignJWT({ sub: '123456789', nonce: 'n', ...(id === undefined ? {} : { id }) })
      .setIssuer('https://oauth.telegram.org')
      .setAudience('777')
      .setIssuedAt()
      .setExpirationTime('5m')
      .setProtectedHeader({ alg: 'RS256' })
      .sign(privateKey);
  const resolve = async () => publicKey;
  await expect(
    verifyTelegramToken(await signed(), '777', 'n', 'messages', resolve),
  ).rejects.toMatchObject({ stage: 'profile_id_missing' });
  await expect(
    verifyTelegramToken(await signed('12345'), '777', 'n', 'messages', resolve),
  ).rejects.toMatchObject({ stage: 'profile_id_type' });
});

it('treats an all-day event in the extra calendar’s timezone as busy, not as a primary event', async () => {
  const provider = {
    busyEvents: async (_c: string, _g: string, _q: unknown, extra?: string) =>
      extra
        ? {
            timeZone: 'America/New_York',
            items: [
              {
                id: 'external-all-day',
                start: { date: '2030-01-07' },
                end: { date: '2030-01-08' },
              },
            ],
          }
        : { items: [] },
  } as import('../src/infrastructure/google-calendar-client.js').CalendarProvider;
  const busy = await calendarBusy(
    provider,
    'c',
    '1',
    'Asia/Ho_Chi_Minh',
    Date.parse('2030-01-07T00:00:00Z'),
    2,
    ['extra'],
  );
  expect(busy).toEqual([
    { start: Date.parse('2030-01-07T05:00:00Z'), end: Date.parse('2030-01-08T05:00:00Z') },
  ]);
});
