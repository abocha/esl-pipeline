import { z } from 'zod';

import { CalendarError } from '../domain/calendar-repository.js';
import type {
  CalendarProvider,
  GoogleCalendarEvent,
} from '../infrastructure/google-calendar-client.js';
import { resolveCalendarWallTime } from './calendar-scheduling.js';

const minute = 60000;
const hour = 60 * minute;
const day = 24 * hour;
const time = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const interval = z.object({ start: time, end: time }).strict();
const valid = (slot: { start: string; end: string }) => slot.start < slot.end;
const cutoff = z.number().int().min(0).max(168);
export const ruleSchema = z
  .object({
    weekly: z
      .array(interval.extend({ weekday: z.number().int().min(0).max(6) }).refine(valid))
      .max(28),
    overrides: z
      .array(
        z.object({ date: z.iso.date(), ranges: z.array(interval.refine(valid)).max(8) }).strict(),
      )
      .max(90),
    duration: z.number().int().min(15).max(180),
    buffer: z.number().int().min(0).max(120),
    limit: z.number().int().min(1).max(32),
    horizon: z.number().int().min(1).max(60),
    notice: cutoff,
    move: cutoff,
    cancel: cutoff,
    lateCharge: z.boolean(),
    noShowCharge: z.boolean(),
  })
  .strict()
  .refine((r) => new Set(r.overrides.map((o) => o.date)).size === r.overrides.length);
export type Rules = z.infer<typeof ruleSchema>;
export const defaultRules: Rules = {
  weekly: [],
  overrides: [],
  duration: 50,
  buffer: 10,
  limit: 8,
  horizon: 21,
  notice: 12,
  move: 12,
  cancel: 12,
  lateCharge: true,
  noShowCharge: true,
};
export type Busy = { start: number; end: number; event?: string };
export const withinNotice = (start: number, now: number, hours: number) =>
  start > now && start - now >= hours * hour;
export function compiler(timezone: string) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone });
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return { date: (t: number) => date.format(t), time: (t: number) => time.format(t) };
}
export function lessonSlots(
  rules: Rules,
  timezone: string,
  now: number,
  busy: Busy[],
  lessonStarts: number[],
  duration = rules.duration,
) {
  const clock = compiler(timezone);
  const midnight = Date.parse(clock.date(now) + 'T00:00:00Z');
  const booked = new Map<string, number>();
  for (const start of lessonStarts) {
    const date = clock.date(start);
    booked.set(date, 1 + (booked.get(date) ?? 0));
  }
  const found = new Set<string>();
  const buffer = rules.buffer * minute;
  for (let delta = 0; delta < rules.horizon; delta++) {
    const d = new Date(midnight + delta * day),
      date = d.toISOString().slice(0, 10);
    if ((booked.get(date) ?? 0) >= rules.limit) continue;
    const ranges =
      rules.overrides.find((o) => o.date === date)?.ranges ??
      rules.weekly.filter((w) => w.weekday === d.getUTCDay());
    for (const range of ranges) {
      let start: number, end: number;
      try {
        start = resolveCalendarWallTime(date, range.start, timezone).getTime();
        end = resolveCalendarWallTime(date, range.end, timezone).getTime();
      } catch (error) {
        if (
          error instanceof CalendarError &&
          ['ambiguous_local_time', 'nonexistent_local_time'].includes(error.code)
        )
          continue;
        throw error;
      }
      // A transition inside a window can otherwise offer the same wall time twice.
      if (
        end - start !==
        Date.parse(date + 'T' + range.end + ':00Z') - Date.parse(date + 'T' + range.start + ':00Z')
      )
        continue;
      for (let t = start; t + duration * minute <= end; t += (duration + rules.buffer) * minute) {
        if (!withinNotice(t, now, rules.notice)) continue;
        if (busy.some((b) => b.start < t + duration * minute + buffer && b.end > t - buffer))
          continue;
        found.add(new Date(t).toISOString());
      }
    }
  }
  return [...found].sort();
}

const busyDate = z.iso.date();
export const providerInstant = z.iso.datetime({ offset: true });
function eventBoundary(value: GoogleCalendarEvent['start'], timezone: string) {
  if (
    value?.date !== undefined &&
    value.dateTime === undefined &&
    busyDate.safeParse(value.date).success
  )
    return resolveCalendarWallTime(value.date, '00:00', timezone).getTime();
  if (
    value?.dateTime !== undefined &&
    value.date === undefined &&
    providerInstant.safeParse(value.dateTime).success
  )
    return Date.parse(value.dateTime);
  throw new CalendarError('calendar_busy_unknown', 503);
}

// Read fully expanded events, including private and all-day events. A partial list is not availability.
export async function calendarBusy(
  provider: CalendarProvider,
  c: string,
  g: string,
  timezone: string,
  now: number,
  horizon: number,
  extras: readonly string[] = [],
) {
  const read = provider.busyEvents?.bind(provider);
  if (!read) throw new CalendarError('calendar_busy_unknown', 503);
  async function scan(calendar?: string) {
    const busy: Busy[] = [];
    const seen = new Set<string>();
    let pageToken: string | undefined;
    for (let page = 0; page < 10; page++) {
      const range = {
        timeMin: new Date(now - day).toISOString(),
        timeMax: new Date(now + (horizon + 1) * day).toISOString(),
        pageToken,
      };
      const result = calendar ? await read!(c, g, range, calendar) : await read!(c, g, range);
      for (const item of result.items) {
        if (item.status === 'cancelled' || item.transparency === 'transparent') continue;
        const zone = result.timeZone ?? (calendar ? undefined : timezone);
        if (
          (item.start?.date !== undefined) !== (item.end?.date !== undefined) ||
          (item.start?.date && !zone)
        )
          throw new CalendarError('calendar_busy_unknown', 503);
        const start = eventBoundary(item.start, zone ?? 'UTC'),
          end = eventBoundary(item.end, zone ?? 'UTC');
        if (!(end > start)) throw new CalendarError('calendar_busy_unknown', 503);
        // Only the original occurrence on the lesson calendar can be excluded during a move.
        busy.push(calendar ? { start, end } : { start, end, event: item.id });
      }
      if (result.nextPageToken === undefined) return busy;
      if (!result.nextPageToken.trim() || seen.has(result.nextPageToken)) break;
      seen.add(result.nextPageToken);
      pageToken = result.nextPageToken;
    }
    throw new CalendarError('calendar_busy_unknown', 503);
  }
  // Obtain/refresh the credential through the primary source before parallel read-only checks.
  const main = await scan();
  try {
    const more = await Promise.all(extras.map((id) => scan(id)));
    return main.concat(...more);
  } catch {
    // An inaccessible conflict source is not a revoked *lesson* connection.
    throw new CalendarError('calendar_busy_unknown', 503);
  }
}
