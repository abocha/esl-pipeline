import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CalendarSetupRequestDto } from '@esl-pipeline/contracts';

import {
  calendarEventProjection,
  resolveCalendarWallTime,
} from '../src/application/calendar-scheduling.js';
import { calendarEventTiming } from '../src/application/calendar-sync.js';
import {
  GoogleCalendarClient,
  GoogleCalendarError,
} from '../src/infrastructure/google-calendar-client.js';

const access = vi.hoisted(() => vi.fn());
vi.mock('../src/domain/google-connection-repository.js', () => ({ getCalendarAccess: access }));
const event = {
  id: 'event123',
  start: { dateTime: '2030-01-07T11:00:00+07:00', timeZone: 'Asia/Bangkok' },
  end: { dateTime: '2030-01-07T12:00:00+07:00' },
};
beforeEach(() => {
  access.mockReset();
  access.mockResolvedValue({
    accessToken: 'test-access',
    calendarId: 'selected@example.test',
    workspaceId: 'workspace',
  });
});

describe('Google Calendar concrete adapter', () => {
  it('marks only an HTTP 400 answer to a write as proof that nothing was written', async () => {
    const failure = async (
      status: number,
      call: (client: GoogleCalendarClient) => Promise<unknown>,
    ) =>
      call(
        new GoogleCalendarClient(vi.fn().mockResolvedValue(new Response('{}', { status }))),
      ).catch((error: GoogleCalendarError) => error.writeRejected);
    const insert = (client: GoogleCalendarClient) => client.insert('connection', '3', event, false);
    expect(await failure(400, insert)).toBe(true);
    expect(await failure(408, insert)).toBe(false);
    expect(await failure(500, insert)).toBe(false);
    expect(await failure(400, (client) => client.get('connection', '3', event.id))).toBe(false);
  });
  it('conditionally deletes only the requested occurrence and asks Google to notify guests', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new GoogleCalendarClient(fetcher);
    await client.cancel('connection', '3', 'opaque/occurrence', '"version"');
    const [url, init] = fetcher.mock.calls[0]!;
    expect((url as URL).pathname).toBe(
      '/calendar/v3/calendars/selected%40example.test/events/opaque%2Foccurrence',
    );
    expect((url as URL).searchParams.get('sendUpdates')).toBe('all');
    expect(init).toMatchObject({ method: 'DELETE', headers: { 'If-Match': '"version"' } });
  });
  it('restricts calls to the selected calendar, rechecks access per request, and keeps sync queries compatible', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ items: [event], nextSyncToken: 'next' }), { status: 200 }),
      );
    const client = new GoogleCalendarClient(fetcher);
    await client.changes('connection', '3', { syncToken: 'cursor', pageToken: 'page' });
    const url = fetcher.mock.calls[0]![0] as URL;
    expect(decodeURIComponent(url.pathname)).toBe(
      '/calendar/v3/calendars/selected@example.test/events',
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      singleEvents: 'false',
      showDeleted: 'true',
      maxResults: '250',
      syncToken: 'cursor',
      pageToken: 'page',
    });
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify(event), { status: 200 }));
    await client.get('connection', '3', 'opaque/id');
    expect(access).toHaveBeenNthCalledWith(1, 'connection', 3);
    expect(access).toHaveBeenNthCalledWith(2, 'connection', 3);
    expect((fetcher.mock.calls[1]![0] as URL).pathname).toContain('opaque%2Fid');
  });
  it('reads only times from explicit conflict calendars and fails closed on an incomplete or downgraded page', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ accessRole: 'reader', items: [event] }))
      .mockResolvedValueOnce(Response.json({ accessRole: 'reader' }))
      .mockResolvedValueOnce(Response.json({ accessRole: 'freeBusyReader', items: [] }));
    const client = new GoogleCalendarClient(fetcher);
    const range = { timeMin: '2030-01-07T00:00:00Z', timeMax: '2030-01-08T00:00:00Z' };
    await expect(
      client.busyEvents('c', '1', range, 'conflict@example.test'),
    ).resolves.toMatchObject({ items: [event] });
    const [url, req] = fetcher.mock.calls[0]!;
    expect(decodeURIComponent((url as URL).pathname)).toBe(
      '/calendar/v3/calendars/conflict@example.test/events',
    );
    expect((url as URL).searchParams.get('singleEvents')).toBe('true');
    expect((url as URL).searchParams.get('fields')).toBe(
      'timeZone,accessRole,nextPageToken,items(id,status,start,end,transparency)',
    );
    expect(req).toMatchObject({ method: 'GET', body: undefined });
    await expect(client.busyEvents('c', '1', range, 'conflict@example.test')).rejects.toMatchObject(
      { code: 'invalid_provider_response' },
    );
    await expect(client.busyEvents('c', '1', range, 'conflict@example.test')).rejects.toMatchObject(
      { code: 'permission_denied' },
    );
  });
  it('requests recurringEventId only on the primary writable lesson calendar without private metadata', async () => {
    const recurringInstance = {
      ...event,
      id: 'series1_20300107T040000Z',
      recurringEventId: 'series1',
    };
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ accessRole: 'writer', items: [recurringInstance] }))
      .mockResolvedValueOnce(Response.json({ accessRole: 'reader', items: [] }));
    const client = new GoogleCalendarClient(fetcher);
    const range = { timeMin: '2030-01-07T00:00:00Z', timeMax: '2030-01-08T00:00:00Z' };
    await expect(client.busyEvents('c', '1', range)).resolves.toMatchObject({
      items: [recurringInstance],
    });
    const [url, req] = fetcher.mock.calls[0]!;
    expect(decodeURIComponent((url as URL).pathname)).toBe(
      '/calendar/v3/calendars/selected@example.test/events',
    );
    const fields = (url as URL).searchParams.get('fields');
    expect(fields).toBe(
      'timeZone,accessRole,nextPageToken,items(id,recurringEventId,status,start,end,transparency)',
    );
    expect(fields).not.toMatch(/summary|description|attendees|location|organizer|creator/);
    expect(req).toMatchObject({ method: 'GET', body: undefined });
    await expect(client.busyEvents('c', '1', range)).rejects.toMatchObject({
      code: 'permission_denied',
    });
  });
  it.each([
    [true, 'all'],
    [false, 'none'],
  ] as const)(
    'uses explicit invitation delivery=%s without replaying uncertain writes',
    async (invite, sendUpdates) => {
      const fetcher = vi.fn().mockRejectedValue(new Error('test timeout containing secret'));
      const client = new GoogleCalendarClient(fetcher);
      await expect(client.insert('connection', '1', event, invite)).rejects.toMatchObject({
        code: 'provider_unavailable',
        retryable: true,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect((fetcher.mock.calls[0]![0] as URL).searchParams.get('sendUpdates')).toBe(sendUpdates);
    },
  );
  it.each([
    [410, 'cursor_expired', false],
    [403, 'permission_denied', false],
    [429, 'rate_limited', true],
    [503, 'provider_unavailable', true],
  ] as const)(
    'classifies HTTP %s without returning provider descriptions',
    async (status, code, retryable) => {
      const client = new GoogleCalendarClient(
        vi.fn().mockResolvedValue(new Response('secret provider description', { status })),
      );
      const error = await client.changes('c', '1', {}).catch((error) => error);
      expect(error).toBeInstanceOf(GoogleCalendarError);
      expect(error).toMatchObject({ code, retryable, message: code });
    },
  );
  it('rejects malformed provider event/page payloads', async () => {
    const client = new GoogleCalendarClient(
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ items: [{ summary: 'missing identity' }] }), {
          status: 200,
        }),
      ),
    );
    await expect(client.changes('c', '1', {})).rejects.toMatchObject({
      code: 'invalid_provider_response',
    });
  });
  it.each([
    ['rateLimitExceeded', 'rate_limited', true],
    ['userRateLimitExceeded', 'rate_limited', true],
    ['forbidden', 'permission_denied', false],
    ['unknownFutureReason', 'permission_denied', false],
  ] as const)(
    'classifies structured 403 reason %s without retaining provider text',
    async (reason, code, retryable) => {
      const fetcher = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              message: 'secret provider description',
              errors: [{ reason, message: 'secret provider description' }],
            },
          }),
          { status: 403 },
        ),
      );
      const client = new GoogleCalendarClient(fetcher);
      const error = await client.changes('c', '1', {}).catch((error) => error);
      expect(error).toMatchObject({ code, retryable, message: code });
      expect(String(error)).not.toContain('secret provider description');
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );
  it('does not classify oversized 403 descriptions from unbounded provider content', async () => {
    const client = new GoogleCalendarClient(
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { message: 'x'.repeat(9000), errors: [{ reason: 'rateLimitExceeded' }] },
          }),
          { status: 403 },
        ),
      ),
    );
    await expect(client.changes('c', '1', {})).rejects.toMatchObject({
      code: 'permission_denied',
      retryable: false,
    });
  });
});
describe('Calendar creation and observation semantics', () => {
  it('rejects DST gaps and folds and preserves an unambiguous wall time', () => {
    expect(() => resolveCalendarWallTime('2030-03-10', '02:30', 'America/New_York')).toThrow(
      'nonexistent_local_time',
    );
    expect(() => resolveCalendarWallTime('2030-11-03', '01:30', 'America/New_York')).toThrow(
      'ambiguous_local_time',
    );
    expect(resolveCalendarWallTime('2030-01-07', '11:00', 'Asia/Bangkok').toISOString()).toBe(
      '2030-01-07T04:00:00.000Z',
    );
    expect(() => resolveCalendarWallTime('2030-02-30', '11:00', 'UTC')).toThrow(
      'invalid_local_time',
    );
  });
  it('projects only the allowed title/time/recipient fields with no Meet or private teaching material', () => {
    const request: CalendarSetupRequestDto = {
      title: 'English lesson',
      timezone: 'Asia/Bangkok',
      slots: [
        {
          kind: 'weekly',
          startDate: '2030-01-07',
          localTime: '11:00',
          weekday: 1,
          durationMinutes: 60,
        },
      ],
    };
    const projected = calendarEventProjection(
      request,
      request.slots[0]!,
      'abc123',
      'opaque-marker',
      'hash',
      'student@example.test',
    );
    expect(projected).toEqual({
      id: 'abc123',
      summary: 'English lesson',
      start: { dateTime: '2030-01-07T04:00:00.000Z', timeZone: 'Asia/Bangkok' },
      end: { dateTime: '2030-01-07T05:00:00.000Z', timeZone: 'Asia/Bangkok' },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO'],
      guestsCanInviteOthers: false,
      guestsCanModify: false,
      attendees: [{ email: 'student@example.test' }],
      extendedProperties: { private: { eslAssociation: 'opaque-marker', eslRequest: 'hash' } },
    });
    expect(
      calendarEventProjection(request, request.slots[0]!, 'abc123', 'marker', 'hash', null),
    ).not.toHaveProperty('attendees');
  });
  it('uses evidenced provider timezone context without inventing a region or changing instants', () => {
    const missingZone = {
      ...event,
      start: { dateTime: '2030-01-07T11:00:00+07:00' },
      end: { dateTime: '2030-01-07T12:00:00+07:00' },
    };
    expect(calendarEventTiming(missingZone)).toMatchObject({
      timezone: '+07:00',
      startsAt: new Date('2030-01-07T04:00:00Z'),
    });
    expect(calendarEventTiming(missingZone, 'Asia/Ho_Chi_Minh')).toMatchObject({
      timezone: 'Asia/Ho_Chi_Minh',
      startsAt: new Date('2030-01-07T04:00:00Z'),
    });
    expect(
      calendarEventTiming(
        { ...missingZone, start: { ...missingZone.start, timeZone: 'Asia/Bangkok' } },
        'Europe/London',
      )?.timezone,
    ).toBe('Asia/Bangkok');
    expect(resolveCalendarWallTime('2030-01-07', '11:00', 'Asia/Kathmandu').toISOString()).toBe(
      '2030-01-07T05:15:00.000Z',
    );
    // Vietnam teaching time stays fixed across London's DST change.
    expect(resolveCalendarWallTime('2030-03-24', '11:00', 'Asia/Ho_Chi_Minh').toISOString()).toBe(
      '2030-03-24T04:00:00.000Z',
    );
    expect(resolveCalendarWallTime('2030-03-31', '11:00', 'Asia/Ho_Chi_Minh').toISOString()).toBe(
      '2030-03-31T04:00:00.000Z',
    );
  });
  it('rejects all-day, missing-offset, zero and negative-duration lessons', () => {
    expect(
      calendarEventTiming({ id: 'a', start: { date: '2030-01-07' }, end: { date: '2030-01-08' } }),
    ).toBeNull();
    expect(
      calendarEventTiming({ ...event, start: { dateTime: '2030-01-07T11:00:00' } }),
    ).toBeNull();
    expect(calendarEventTiming({ ...event, end: event.start })).toBeNull();
    expect(
      calendarEventTiming({ ...event, end: { dateTime: '2030-01-07T10:00:00+07:00' } }),
    ).toBeNull();
    expect(calendarEventTiming(event)?.duration).toBe(60);
  });
});
