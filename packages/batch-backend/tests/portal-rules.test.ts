import { generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';

import {
  calendarBusy,
  compiler,
  defaultBookingIncrementMinutes,
  defaultRules,
  expandPlannedCreateOccurrences,
  lessonSlots,
  overlapsWithBuffer,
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
    new Date(at + 1800000).toISOString(),
    new Date(at + 3600000).toISOString(),
  ]);
  expect(
    lessonSlots(rules, 'Asia/Ho_Chi_Minh', now, [{ start: at - 60000, end: at - 1000 }], []),
  ).toEqual([new Date(at + 1800000).toISOString(), new Date(at + 3600000).toISOString()]);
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

it('anchors booking slots to local civil :00/:30 in 30-minute increments independent of duration and buffer', () => {
  expect(defaultBookingIncrementMinutes).toBe(30);
  const tz = 'Asia/Ho_Chi_Minh';
  const clock = compiler(tz);
  const localTimes = (slots: string[], zone = tz) => {
    const fmt = compiler(zone);
    return slots.map((iso) => `${fmt.date(Date.parse(iso))} ${fmt.time(Date.parse(iso))}`);
  };
  // Wednesday 2030-01-09 00:00+07:00 (2030-01-08T17:00:00Z) gives >12h notice to 16:30+.
  const wedRules = {
    ...defaultRules,
    duration: 50,
    buffer: 10,
    limit: 8,
    horizon: 1,
    notice: 12,
    weekly: [{ weekday: 3, start: '16:10', end: '21:00' }],
  };
  const now = Date.parse('2030-01-08T17:00:00Z');
  expect(localTimes(lessonSlots(wedRules, tz, now, [], []))).toEqual([
    '2030-01-09 16:30',
    '2030-01-09 17:00',
    '2030-01-09 17:30',
    '2030-01-09 18:00',
    '2030-01-09 18:30',
    '2030-01-09 19:00',
    '2030-01-09 19:30',
    '2030-01-09 20:00',
  ]);

  // Existing 17:10-18:00 busy event with 10m buffer excludes 16:30..18:00 and permits 18:30..20:00.
  const booked1710 = {
    start: Date.parse('2030-01-09T10:10:00Z'),
    end: Date.parse('2030-01-09T11:00:00Z'),
  };
  expect(localTimes(lessonSlots(wedRules, tz, now, [booked1710], []))).toEqual([
    '2030-01-09 18:30',
    '2030-01-09 19:00',
    '2030-01-09 19:30',
    '2030-01-09 20:00',
  ]);

  // Earlier 16:00 start allows 16:00-16:50 (20m gap >= 10m buffer before 17:10).
  expect(
    localTimes(
      lessonSlots(
        { ...wedRules, weekly: [{ weekday: 3, start: '16:00', end: '21:00' }] },
        tz,
        now,
        [booked1710],
        [],
      ),
    ),
  ).toEqual([
    '2030-01-09 16:00',
    '2030-01-09 18:30',
    '2030-01-09 19:00',
    '2030-01-09 19:30',
    '2030-01-09 20:00',
  ]);

  // Exact 10m buffer around a 17:00-17:50 booking permits 16:00 and 18:00; 1ms tighter blocks 18:00.
  const booked1700 = {
    start: Date.parse('2030-01-09T10:00:00Z'),
    end: Date.parse('2030-01-09T10:50:00Z'),
  };
  expect(
    localTimes(
      lessonSlots(
        { ...wedRules, weekly: [{ weekday: 3, start: '16:00', end: '19:00' }] },
        tz,
        now,
        [booked1700],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 16:00', '2030-01-09 18:00']);
  expect(
    overlapsWithBuffer(
      Date.parse('2030-01-09T11:00:00Z'),
      Date.parse('2030-01-09T11:50:00Z'),
      10 * 60000,
      { start: booked1700.start, end: booked1700.end + 1 },
    ),
  ).toBe(true);

  // Duration and buffer never change the 30-minute grid; lesson must fully fit in the window.
  expect(
    localTimes(
      lessonSlots(
        {
          ...wedRules,
          duration: 25,
          buffer: 5,
          weekly: [{ weekday: 3, start: '16:10', end: '17:30' }],
        },
        tz,
        now,
        [],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 16:30', '2030-01-09 17:00']);
  expect(
    localTimes(
      lessonSlots(
        {
          ...wedRules,
          duration: 90,
          buffer: 15,
          weekly: [{ weekday: 3, start: '16:10', end: '19:00' }],
        },
        tz,
        now,
        [],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 16:30', '2030-01-09 17:00', '2030-01-09 17:30']);
  expect(
    lessonSlots(
      { ...wedRules, weekly: [{ weekday: 3, start: '16:10', end: '17:19' }] },
      tz,
      now,
      [],
      [],
    ),
  ).toEqual([]);
  expect(
    localTimes(
      lessonSlots(
        { ...wedRules, weekly: [{ weekday: 3, start: '16:10', end: '17:20' }] },
        tz,
        now,
        [],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 16:30']);
  // Move with an existing 60m lesson uses the lesson's own duration on the same 30m grid.
  expect(
    localTimes(
      lessonSlots(
        { ...wedRules, weekly: [{ weekday: 3, start: '16:10', end: '18:00' }] },
        tz,
        now,
        [],
        [],
        60,
      ),
    ),
  ).toEqual(['2030-01-09 16:30', '2030-01-09 17:00']);

  // Inclusive notice boundary and horizon boundary.
  const exactNoticeNow = Date.parse('2030-01-09T09:30:00Z') - 12 * 3600000;
  expect(clock.time(Date.parse(lessonSlots(wedRules, tz, exactNoticeNow, [], [])[0]!))).toBe(
    '16:30',
  );
  expect(clock.time(Date.parse(lessonSlots(wedRules, tz, exactNoticeNow + 1, [], [])[0]!))).toBe(
    '17:00',
  );
  expect(
    localTimes(
      lessonSlots(
        {
          ...wedRules,
          notice: 0,
          horizon: 2,
          weekly: [
            { weekday: 3, start: '16:10', end: '17:30' },
            { weekday: 4, start: '16:10', end: '17:30' },
            { weekday: 5, start: '16:10', end: '17:30' },
          ],
        },
        tz,
        now,
        [],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 16:30', '2030-01-10 16:30']);

  // Date override replaces weekly hours with its own civil :00/:30 anchored windows.
  expect(
    localTimes(
      lessonSlots(
        {
          ...wedRules,
          overrides: [{ date: '2030-01-09', ranges: [{ start: '14:15', end: '16:30' }] }],
        },
        tz,
        now,
        [],
        [],
      ),
    ),
  ).toEqual(['2030-01-09 14:30', '2030-01-09 15:00', '2030-01-09 15:30']);
});

it('anchors civil :00/:30 slots correctly across non-hour UTC offsets and DST transitions', () => {
  const localTimes = (slots: string[], timezone: string) => {
    const fmt = compiler(timezone);
    return slots.map((iso) => `${fmt.date(Date.parse(iso))} ${fmt.time(Date.parse(iso))}`);
  };
  const baseRules = {
    ...defaultRules,
    duration: 50,
    buffer: 10,
    horizon: 1,
    notice: 0,
    weekly: [{ weekday: 3, start: '16:10', end: '18:00' }],
  };

  // Non-hour UTC offsets (+05:30, +05:45, -03:30, +13:45) anchor to LOCAL :00/:30, not UTC.
  const kathmandu = lessonSlots(
    baseRules,
    'Asia/Kathmandu',
    Date.parse('2030-01-09T00:00:00Z'),
    [],
    [],
  );
  expect(kathmandu).toEqual(['2030-01-09T10:45:00.000Z', '2030-01-09T11:15:00.000Z']);
  expect(localTimes(kathmandu, 'Asia/Kathmandu')).toEqual(['2030-01-09 16:30', '2030-01-09 17:00']);
  for (const [zone, probeNow, expected] of [
    [
      'Asia/Kolkata',
      '2030-01-09T00:00:00Z',
      ['2030-01-09T11:00:00.000Z', '2030-01-09T11:30:00.000Z'],
    ],
    [
      'America/St_Johns',
      '2030-01-09T04:00:00Z',
      ['2030-01-09T20:00:00.000Z', '2030-01-09T20:30:00.000Z'],
    ],
    [
      'Pacific/Chatham',
      '2030-01-09T00:00:00Z',
      ['2030-01-09T02:45:00.000Z', '2030-01-09T03:15:00.000Z'],
    ],
  ] as const) {
    const slots = lessonSlots(baseRules, zone, Date.parse(probeNow), [], []);
    expect(slots).toEqual([...expected]);
    expect(localTimes(slots, zone)).toEqual(['2030-01-09 16:30', '2030-01-09 17:00']);
  }

  // Spring-forward day (America/New_York 2026-03-08): skip crossing/gap windows, keep clean windows.
  const springNow = Date.parse('2026-03-08T05:00:00Z'); // 00:00 EST
  expect(
    lessonSlots(
      {
        ...baseRules,
        weekly: [
          { weekday: 0, start: '01:00', end: '04:00' },
          { weekday: 0, start: '02:10', end: '05:00' },
        ],
      },
      'America/New_York',
      springNow,
      [],
      [],
    ),
  ).toEqual([]);
  const springClean = lessonSlots(
    {
      ...baseRules,
      weekly: [
        { weekday: 0, start: '00:10', end: '01:50' },
        { weekday: 0, start: '03:10', end: '05:00' },
      ],
    },
    'America/New_York',
    springNow,
    [],
    [],
  );
  expect(springClean).toEqual([
    '2026-03-08T05:30:00.000Z',
    '2026-03-08T06:00:00.000Z',
    '2026-03-08T07:30:00.000Z',
    '2026-03-08T08:00:00.000Z',
  ]);
  expect(localTimes(springClean, 'America/New_York')).toEqual([
    '2026-03-08 00:30',
    '2026-03-08 01:00',
    '2026-03-08 03:30',
    '2026-03-08 04:00',
  ]);

  // Fall-back day (America/New_York 2026-11-01): skip crossing/fold windows, keep clean windows.
  const fallMidnight = Date.parse('2026-11-01T04:00:00Z'); // 00:00 EDT
  expect(
    lessonSlots(
      {
        ...baseRules,
        weekly: [
          { weekday: 0, start: '00:30', end: '03:00' },
          { weekday: 0, start: '01:10', end: '03:00' },
        ],
      },
      'America/New_York',
      fallMidnight,
      [],
      [],
    ),
  ).toEqual([]);
  const fallBeforeAndAfter = lessonSlots(
    {
      ...baseRules,
      horizon: 2,
      weekly: [
        { weekday: 0, start: '00:00', end: '00:55' },
        { weekday: 0, start: '02:10', end: '04:00' },
      ],
    },
    'America/New_York',
    Date.parse('2026-11-01T03:59:00Z'), // 2026-10-31 23:59 EDT
    [],
    [],
  );
  expect(fallBeforeAndAfter).toEqual([
    '2026-11-01T04:00:00.000Z',
    '2026-11-01T07:30:00.000Z',
    '2026-11-01T08:00:00.000Z',
  ]);
  expect(localTimes(fallBeforeAndAfter, 'America/New_York')).toEqual([
    '2026-11-01 00:00',
    '2026-11-01 02:30',
    '2026-11-01 03:00',
  ]);

  // 30-minute DST shift (Australia/Lord_Howe 2026-04-05 fall-back 02:00->01:30).
  const lordHoweNow = Date.parse('2026-04-04T13:00:00Z'); // 2026-04-05 00:00+11:00
  expect(
    lessonSlots(
      { ...baseRules, weekly: [{ weekday: 0, start: '01:00', end: '03:00' }] },
      'Australia/Lord_Howe',
      lordHoweNow,
      [],
      [],
    ),
  ).toEqual([]);
  const lordHoweAfter = lessonSlots(
    { ...baseRules, weekly: [{ weekday: 0, start: '09:10', end: '11:00' }] },
    'Australia/Lord_Howe',
    lordHoweNow,
    [],
    [],
  );
  expect(localTimes(lordHoweAfter, 'Australia/Lord_Howe')).toEqual([
    '2026-04-05 09:30',
    '2026-04-05 10:00',
  ]);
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

it('widens all-day busy boundaries conservatively across midnight DST gaps and folds, and fails closed on invalid inputs', async () => {
  type Provider = import('../src/infrastructure/google-calendar-client.js').CalendarProvider;
  const makeProvider = (
    primaryItems: unknown[],
    primaryZone: string | undefined,
    extraItems: unknown[] = [],
    extraZone?: string,
  ): Provider =>
    ({
      busyEvents: async (_c: string, _g: string, _q: unknown, extra?: string) =>
        extra
          ? { timeZone: extraZone, items: extraItems }
          : { timeZone: primaryZone, items: primaryItems },
    }) as Provider;

  // Midnight spring-forward gap in America/Havana (2026-03-08 00:00 -> 01:00) and America/Santiago (2026-09-06).
  const springBusy = await calendarBusy(
    makeProvider(
      [
        {
          id: 'havana-on-gap',
          start: { date: '2026-03-08' },
          end: { date: '2026-03-09' },
        },
        {
          id: 'havana-ending-at-gap',
          start: { date: '2026-03-07' },
          end: { date: '2026-03-08' },
        },
      ],
      'America/Havana',
      [
        {
          id: 'santiago-on-gap',
          start: { date: '2026-09-06' },
          end: { date: '2026-09-07' },
        },
      ],
      'America/Santiago',
    ),
    'c',
    '1',
    'America/Havana',
    Date.parse('2026-03-07T00:00:00Z'),
    3,
    ['extra'],
  );
  expect(springBusy).toEqual([
    {
      start: Date.parse('2026-03-08T04:00:00Z'),
      end: Date.parse('2026-03-09T04:00:00Z'),
      event: 'havana-on-gap',
    },
    {
      start: Date.parse('2026-03-07T05:00:00Z'),
      end: Date.parse('2026-03-08T05:00:00Z'),
      event: 'havana-ending-at-gap',
    },
    {
      start: Date.parse('2026-09-06T03:00:00Z'),
      end: Date.parse('2026-09-07T03:00:00Z'),
    },
  ]);

  // Midnight fall-back fold in America/Havana (2026-11-01 00:00 happens at 04:00Z and 05:00Z).
  const fallBusy = await calendarBusy(
    makeProvider(
      [
        {
          id: 'havana-on-fold',
          start: { date: '2026-11-01' },
          end: { date: '2026-11-02' },
        },
        {
          id: 'havana-ending-at-fold',
          start: { date: '2026-10-31' },
          end: { date: '2026-11-01' },
        },
      ],
      'America/Havana',
    ),
    'c',
    '1',
    'America/Havana',
    Date.parse('2026-10-31T00:00:00Z'),
    3,
  );
  expect(fallBusy).toEqual([
    {
      start: Date.parse('2026-11-01T04:00:00Z'),
      end: Date.parse('2026-11-02T05:00:00Z'),
      event: 'havana-on-fold',
    },
    {
      start: Date.parse('2026-10-31T04:00:00Z'),
      end: Date.parse('2026-11-01T05:00:00Z'),
      event: 'havana-ending-at-fold',
    },
  ]);

  // Zero-day all-day event on a midnight DST fold, invalid calendar date, and invalid timezone
  // must fail closed as calendar_busy_unknown (never silently treated as free).
  for (const [items, zone] of [
    [
      [{ id: 'zero', start: { date: '2026-11-01' }, end: { date: '2026-11-01' } }],
      'America/Havana',
    ],
    [[{ id: 'bad-date', start: { date: '2026-02-30' }, end: { date: '2026-03-01' } }], 'UTC'],
    [
      [{ id: 'bad-zone', start: { date: '2026-03-08' }, end: { date: '2026-03-09' } }],
      'Invalid/Zone',
    ],
  ] as const) {
    await expect(
      calendarBusy(
        makeProvider([...items], zone),
        'c',
        '1',
        'UTC',
        Date.parse('2026-03-07T00:00:00Z'),
        3,
      ),
    ).rejects.toMatchObject({ code: 'calendar_busy_unknown', status: 503 });
  }
});

it('keeps recurringEventId only for primary lesson calendar events, never for conflict calendars', async () => {
  const provider = {
    busyEvents: async (_c: string, _g: string, _q: unknown, extra?: string) => ({
      items: [
        {
          id: extra ? 'conflict-occ' : 'lesson-occ',
          recurringEventId: extra ? 'conflict-series' : 'lesson-series',
          start: { dateTime: '2030-01-07T04:00:00Z' },
          end: { dateTime: '2030-01-07T05:00:00Z' },
        },
      ],
    }),
  } as import('../src/infrastructure/google-calendar-client.js').CalendarProvider;
  const busy = await calendarBusy(
    provider,
    'c',
    '1',
    'UTC',
    Date.parse('2030-01-07T00:00:00Z'),
    2,
    ['extra'],
  );
  expect(busy).toEqual([
    {
      start: Date.parse('2030-01-07T04:00:00Z'),
      end: Date.parse('2030-01-07T05:00:00Z'),
      event: 'lesson-occ',
      recurringEventId: 'lesson-series',
    },
    {
      start: Date.parse('2030-01-07T04:00:00Z'),
      end: Date.parse('2030-01-07T05:00:00Z'),
    },
  ]);
});

it('expands planned one-off and weekly creates across UNTIL, DST transitions and folds', () => {
  expect(
    expandPlannedCreateOccurrences(
      {
        start: { dateTime: '2030-01-07T04:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
        end: { dateTime: '2030-01-07T05:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
      },
      Date.parse('2030-01-06T00:00:00Z'),
      Date.parse('2030-01-08T00:00:00Z'),
    ),
  ).toEqual([
    { start: Date.parse('2030-01-07T04:00:00Z'), end: Date.parse('2030-01-07T05:00:00Z') },
  ]);

  // Weekly series covering T and T+7 with UNTIL before T+14.
  expect(
    expandPlannedCreateOccurrences(
      {
        start: { dateTime: '2030-01-07T04:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
        end: { dateTime: '2030-01-07T05:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20300114T165900Z'],
      },
      Date.parse('2030-01-06T00:00:00Z'),
      Date.parse('2030-01-28T00:00:00Z'),
    ),
  ).toEqual([
    { start: Date.parse('2030-01-07T04:00:00Z'), end: Date.parse('2030-01-07T05:00:00Z') },
    { start: Date.parse('2030-01-14T04:00:00Z'), end: Date.parse('2030-01-14T05:00:00Z') },
  ]);

  // Spring-forward preserves local 09:00 wall time (14:00Z EST -> 13:00Z EDT).
  expect(
    expandPlannedCreateOccurrences(
      {
        start: { dateTime: '2026-03-02T14:00:00.000Z', timeZone: 'America/New_York' },
        end: { dateTime: '2026-03-02T14:50:00.000Z', timeZone: 'America/New_York' },
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
      },
      Date.parse('2026-03-01T00:00:00Z'),
      Date.parse('2026-03-15T00:00:00Z'),
    ),
  ).toEqual([
    { start: Date.parse('2026-03-02T14:00:00Z'), end: Date.parse('2026-03-02T14:50:00Z') },
    { start: Date.parse('2026-03-09T13:00:00Z'), end: Date.parse('2026-03-09T13:50:00Z') },
  ]);

  // Fall-back fold blocks both ambiguous instants while flagging the second so daily caps count once.
  expect(
    expandPlannedCreateOccurrences(
      {
        start: { dateTime: '2026-10-25T05:30:00.000Z', timeZone: 'America/New_York' },
        end: { dateTime: '2026-10-25T06:20:00.000Z', timeZone: 'America/New_York' },
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=SU'],
      },
      Date.parse('2026-10-31T00:00:00Z'),
      Date.parse('2026-11-02T00:00:00Z'),
    ),
  ).toEqual([
    { start: Date.parse('2026-11-01T05:30:00Z'), end: Date.parse('2026-11-01T06:20:00Z') },
    {
      start: Date.parse('2026-11-01T06:30:00Z'),
      end: Date.parse('2026-11-01T07:20:00Z'),
      folded: true,
    },
  ]);

  // Fast-forwards past long-running DTSTART without hitting iteration guard.
  expect(
    expandPlannedCreateOccurrences(
      {
        start: { dateTime: '2020-01-06T04:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
        end: { dateTime: '2020-01-06T05:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
        recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
      },
      Date.parse('2030-01-06T00:00:00Z'),
      Date.parse('2030-01-14T00:00:00Z'),
    ),
  ).toEqual([
    { start: Date.parse('2030-01-07T04:00:00Z'), end: Date.parse('2030-01-07T05:00:00Z') },
  ]);
});
