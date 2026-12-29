import { z } from 'zod';

import { getCalendarAccess } from '../domain/google-connection-repository.js';

const eventTimeSchema = z.object({
  dateTime: z.string().optional(),
  date: z.string().optional(),
  timeZone: z.string().optional(),
});
export const googleCalendarEventSchema = z.object({
  id: z.string().min(1),
  etag: z.string().optional(),
  updated: z.string().datetime({ offset: true }).optional(),
  status: z.string().optional(),
  transparency: z.string().optional(),
  summary: z.string().optional(),
  htmlLink: z.string().optional(),
  recurringEventId: z.string().optional(),
  originalStartTime: eventTimeSchema.optional(),
  start: eventTimeSchema.optional(),
  end: eventTimeSchema.optional(),
  recurrence: z.array(z.string()).optional(),
  attendeesOmitted: z.boolean().optional(),
  attendees: z
    .array(z.object({ email: z.string().optional(), responseStatus: z.string().optional() }))
    .optional(),
  extendedProperties: z.object({ private: z.record(z.string(), z.string()).optional() }).optional(),
});
export type GoogleCalendarEvent = z.infer<typeof googleCalendarEventSchema>;
export interface GoogleCalendarPage {
  items: GoogleCalendarEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
  timeZone?: string;
  accessRole?: string;
}
export class GoogleCalendarError extends Error {
  constructor(
    public code:
      | 'not_found'
      | 'conflict'
      | 'stale_version'
      | 'event_deleted'
      | 'event_write_forbidden'
      | 'cursor_expired'
      | 'permission_denied'
      | 'unauthorized'
      | 'rate_limited'
      | 'provider_unavailable'
      | 'invalid_provider_response'
      | 'invalid_request',
    public retryable = false,
    /** Google answered this write with HTTP 400: it validated the request and changed nothing. */
    public writeRejected = false,
  ) {
    super(code);
  }
}
export interface CalendarProvider {
  get(
    connectionId: string,
    generation: string,
    eventId: string,
  ): Promise<GoogleCalendarEvent | null>;
  insert(
    connectionId: string,
    generation: string,
    event: Record<string, unknown>,
    invite: boolean,
  ): Promise<GoogleCalendarEvent>;
  cancel(connectionId: string, generation: string, eventId: string, version: string): Promise<void>;
  changes(
    connectionId: string,
    generation: string,
    query: { syncToken?: string; pageToken?: string },
  ): Promise<GoogleCalendarPage>;
  busyEvents?(
    c: string,
    g: string,
    q: { timeMin: string; timeMax: string; pageToken?: string },
    readOnlyCalendar?: string,
  ): Promise<GoogleCalendarPage>;
  move?(
    c: string,
    g: string,
    id: string,
    version: string,
    body: Record<string, unknown>,
  ): Promise<GoogleCalendarEvent>;
  listEvents(
    connectionId: string,
    generation: string,
    query: { timeMin: string; timeMax: string; pageToken?: string },
  ): Promise<GoogleCalendarPage>;
  instances(
    connectionId: string,
    generation: string,
    eventId: string,
    query: { timeMin: string; timeMax: string; pageToken?: string },
  ): Promise<GoogleCalendarPage>;
}
const quotaReasons = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);
async function isCalendarQuotaResponse(response: Response): Promise<boolean> {
  if (response.status !== 403 || !response.body) return false;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > 8192) {
        await reader.cancel();
        return false;
      }
      chunks.push(chunk.value);
    }
    const parsed = z
      .object({
        error: z.object({ errors: z.array(z.object({ reason: z.string().max(64) })).max(20) }),
      })
      .safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    return (
      parsed.success && parsed.data.error.errors.some((error) => quotaReasons.has(error.reason))
    );
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}
/** Concrete selected-calendar client. Each request has fresh authority; writes never auto-retry. */
export class GoogleCalendarClient implements CalendarProvider {
  constructor(private fetcher: typeof fetch = fetch) {}
  private async request(
    connectionId: string,
    generation: string,
    path: string,
    query: Record<string, string>,
    body?: Record<string, unknown>,
    deleteVersion?: string,
    readOnlyCalendar?: string,
  ): Promise<unknown> {
    if (readOnlyCalendar && (body || deleteVersion || path !== 'events'))
      throw new GoogleCalendarError('invalid_request');
    const access = await getCalendarAccess(connectionId, Number(generation));
    const url = new URL(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(readOnlyCalendar ?? access.calendarId)}/${path}`,
    );
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: deleteVersion ? (body ? 'PATCH' : 'DELETE') : body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${access.accessToken}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(deleteVersion ? { 'If-Match': deleteVersion } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
        redirect: 'error',
      });
    } catch {
      throw new GoogleCalendarError('provider_unavailable', true);
    }
    if (!response.ok) {
      const quotaLimited = response.status === 429 || (await isCalendarQuotaResponse(response));
      const code =
        response.status === 404
          ? 'not_found'
          : response.status === 409
            ? 'conflict'
            : response.status === 412
              ? 'stale_version'
              : response.status === 410
                ? /^events\/[^/]+$/.test(path)
                  ? 'event_deleted'
                  : 'cursor_expired'
                : response.status === 401
                  ? 'unauthorized'
                  : quotaLimited
                    ? 'rate_limited'
                    : response.status === 403
                      ? deleteVersion
                        ? 'event_write_forbidden'
                        : 'permission_denied'
                      : response.status === 429
                        ? 'rate_limited'
                        : response.status >= 500
                          ? 'provider_unavailable'
                          : 'invalid_request';
      throw new GoogleCalendarError(
        code,
        quotaLimited || response.status >= 500,
        body !== undefined && response.status === 400,
      );
    }
    if (deleteVersion && !body) return;
    try {
      return await response.json();
    } catch {
      throw new GoogleCalendarError('invalid_provider_response');
    }
  }
  async get(c: string, g: string, id: string) {
    try {
      return googleCalendarEventSchema.parse(
        await this.request(c, g, `events/${encodeURIComponent(id)}`, {}),
      );
    } catch (error) {
      if (error instanceof GoogleCalendarError && error.code === 'not_found') return null;
      if (error instanceof GoogleCalendarError && error.code === 'event_deleted')
        return { id, status: 'cancelled' };
      if (error instanceof z.ZodError) throw new GoogleCalendarError('invalid_provider_response');
      throw error;
    }
  }
  async cancel(c: string, g: string, id: string, version: string) {
    try {
      await this.request(
        c,
        g,
        `events/${encodeURIComponent(id)}`,
        { sendUpdates: 'all' },
        undefined,
        version,
      );
    } catch (error) {
      if (!(error instanceof GoogleCalendarError) || error.code !== 'event_deleted') throw error;
    }
  }
  async insert(c: string, g: string, event: Record<string, unknown>, invite: boolean) {
    try {
      return googleCalendarEventSchema.parse(
        await this.request(c, g, 'events', { sendUpdates: invite ? 'all' : 'none' }, event),
      );
    } catch (error) {
      if (error instanceof z.ZodError) throw new GoogleCalendarError('invalid_provider_response');
      throw error;
    }
  }
  private async page(
    c: string,
    g: string,
    path: string,
    query: Record<string, string>,
    readOnlyCalendar?: string,
    strictBusyPage = false,
  ): Promise<GoogleCalendarPage> {
    const value = await this.request(c, g, path, query, undefined, undefined, readOnlyCalendar);
    const parsed = z
      .object({
        items: z.array(googleCalendarEventSchema).default([]),
        nextPageToken: z.string().optional(),
        nextSyncToken: z.string().optional(),
        timeZone: z.string().optional(),
        accessRole: z.string().optional(),
      })
      .safeParse(value);
    if (!parsed.success) throw new GoogleCalendarError('invalid_provider_response');
    if (strictBusyPage) {
      const roles = readOnlyCalendar
        ? ['owner', 'writer', 'writerWithoutPrivateAccess', 'reader']
        : ['owner', 'writer'];
      if (!parsed.data.accessRole || !roles.includes(parsed.data.accessRole))
        throw new GoogleCalendarError('permission_denied');
      if (!Array.isArray((value as { items?: unknown }).items))
        throw new GoogleCalendarError('invalid_provider_response');
    }
    return parsed.data;
  }
  changes(c: string, g: string, q: { syncToken?: string; pageToken?: string }) {
    return this.page(c, g, 'events', {
      singleEvents: 'false',
      showDeleted: 'true',
      maxResults: '250',
      ...q,
    });
  }
  busyEvents(
    c: string,
    g: string,
    q: { timeMin: string; timeMax: string; pageToken?: string },
    readOnlyCalendar?: string,
  ) {
    const { pageToken, ...range } = q;
    // Request recurringEventId only on the primary writable lesson calendar so teacher-approved
    // recurring series overlaps match expanded instances without widening conflict calendar reads.
    const itemFields = readOnlyCalendar
      ? 'id,status,start,end,transparency'
      : 'id,recurringEventId,status,start,end,transparency';
    return this.page(
      c,
      g,
      'events',
      {
        singleEvents: 'true',
        showDeleted: 'false',
        maxResults: '250',
        fields: `timeZone,accessRole,nextPageToken,items(${itemFields})`,
        ...range,
        ...(pageToken ? { pageToken } : {}),
      },
      readOnlyCalendar,
      true,
    );
  }
  async move(c: string, g: string, id: string, version: string, body: Record<string, unknown>) {
    return googleCalendarEventSchema.parse(
      await this.request(
        c,
        g,
        'events/' + encodeURIComponent(id),
        { sendUpdates: 'all' },
        body,
        version,
      ),
    );
  }
  listEvents(c: string, g: string, q: { timeMin: string; timeMax: string; pageToken?: string }) {
    return this.page(c, g, 'events', { singleEvents: 'false', maxResults: '250', ...q });
  }
  instances(
    c: string,
    g: string,
    id: string,
    q: { timeMin: string; timeMax: string; pageToken?: string },
  ) {
    return this.page(c, g, `events/${encodeURIComponent(id)}/instances`, {
      showDeleted: 'true',
      maxResults: '250',
      ...q,
    });
  }
}
