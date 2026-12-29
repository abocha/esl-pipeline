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
const rruleWeekdays = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const;

function wallParts(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}

function resolveOccurrenceStarts(date: string, wallTime: string, timezone: string): number[] {
  try {
    return [resolveCalendarWallTime(date, wallTime, timezone).getTime()];
  } catch (error) {
    if (
      !(error instanceof CalendarError) ||
      !['ambiguous_local_time', 'nonexistent_local_time'].includes(error.code)
    )
      return [];
    const wall = `${date}T${wallTime}`;
    const naive = Date.parse(`${wall}:00Z`);
    if (!Number.isFinite(naive)) return [];
    const offsets = new Set<number>();
    for (let h = -24; h <= 24; h += 6) {
      const probe = naive + h * hour;
      offsets.add(Date.parse(`${wallParts(new Date(probe), timezone)}:00Z`) - probe);
    }
    if (error.code === 'ambiguous_local_time') {
      return [...offsets]
        .map((offset) => naive - offset)
        .filter((candidate) => wallParts(new Date(candidate), timezone) === wall)
        .sort((a, b) => a - b);
    }
    // On a spring-forward gap, block both adjacent-offset projections fail-safely.
    return [...new Set([...offsets].map((offset) => naive - offset))].sort((a, b) => a - b);
  }
}

function parseRruleUntil(value: string): number | undefined {
  const utc = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (utc) {
    return Date.UTC(
      Number(utc[1]),
      Number(utc[2]) - 1,
      Number(utc[3]),
      Number(utc[4]),
      Number(utc[5]),
      Number(utc[6]),
    );
  }
  const dateOnly = value.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnly) {
    return Date.UTC(
      Number(dateOnly[1]),
      Number(dateOnly[2]) - 1,
      Number(dateOnly[3]),
      23,
      59,
      59,
      999,
    );
  }
  return undefined;
}

export type PlannedCreateEvent = {
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  recurrence?: string[];
};

export type PlannedOccurrence = Busy & { folded?: true };

/** Expand a queued or unprojected create-operation payload within [windowStartMs, windowEndMs). */
export function expandPlannedCreateOccurrences(
  event: PlannedCreateEvent | null | undefined,
  windowStartMs: number,
  windowEndMs: number,
): PlannedOccurrence[] {
  const startRaw = event?.start?.dateTime;
  const endRaw = event?.end?.dateTime;
  if (!startRaw || !endRaw) return [];
  const firstStartMs = Date.parse(startRaw);
  const firstEndMs = Date.parse(endRaw);
  const durationMs = firstEndMs - firstStartMs;
  if (!Number.isFinite(firstStartMs) || !Number.isFinite(firstEndMs) || durationMs <= 0) return [];

  const rruleLine = Array.isArray(event.recurrence)
    ? event.recurrence.find((line) => typeof line === 'string' && line.startsWith('RRULE:'))
    : undefined;
  if (!rruleLine) {
    return firstEndMs > windowStartMs && firstStartMs < windowEndMs
      ? [{ start: firstStartMs, end: firstEndMs }]
      : [];
  }

  const params = new Map<string, string>();
  for (const part of rruleLine.slice(6).split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) params.set(part.slice(0, eq).toUpperCase(), part.slice(eq + 1));
  }
  if (params.get('FREQ') !== 'WEEKLY') {
    return firstEndMs > windowStartMs && firstStartMs < windowEndMs
      ? [{ start: firstStartMs, end: firstEndMs }]
      : [];
  }

  const intervalRaw = params.get('INTERVAL');
  const interval = intervalRaw ? Number.parseInt(intervalRaw, 10) : 1;
  if (!Number.isInteger(interval) || interval < 1) return [];
  const countRaw = params.get('COUNT');
  const count = countRaw ? Number.parseInt(countRaw, 10) : undefined;
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) return [];
  const untilRaw = params.get('UNTIL');
  const untilMs = untilRaw ? parseRruleUntil(untilRaw) : undefined;
  const byDayRaw = params.get('BYDAY');
  const byDaySet = byDayRaw
    ? new Set(
        byDayRaw
          .split(',')
          .map((token) => rruleWeekdays.indexOf(token.trim() as (typeof rruleWeekdays)[number]))
          .filter((idx) => idx >= 0),
      )
    : null;

  const eventTimezone = event.start?.timeZone || 'UTC';
  let clock: ReturnType<typeof compiler>;
  try {
    clock = compiler(eventTimezone);
    clock.date(firstStartMs);
  } catch {
    return firstEndMs > windowStartMs && firstStartMs < windowEndMs
      ? [{ start: firstStartMs, end: firstEndMs }]
      : [];
  }

  const firstDateStr = clock.date(firstStartMs);
  const wallTime = clock.time(firstStartMs);
  const firstDateUtc = Date.parse(`${firstDateStr}T00:00:00Z`);
  const firstWeekday = new Date(firstDateUtc).getUTCDay();
  const weekdays =
    byDaySet && byDaySet.size > 0
      ? [...byDaySet].sort((a, b) => ((a - firstWeekday + 7) % 7) - ((b - firstWeekday + 7) % 7))
      : [firstWeekday];

  const occurrences: PlannedOccurrence[] = [];
  const weekStepDays = 7 * interval;
  // When COUNT is unset we can fast-forward directly near the window start.
  const startWeek =
    count === undefined
      ? Math.max(
          0,
          Math.floor((windowStartMs - durationMs - day - firstDateUtc) / (weekStepDays * day)),
        )
      : 0;
  let emitted = 0;

  for (let week = startWeek, guard = 0; guard < 400; week++, guard++) {
    const weekBaseUtc = firstDateUtc + week * weekStepDays * day;
    if (weekBaseUtc - day > windowEndMs) break;
    if (untilMs !== undefined && weekBaseUtc - day > untilMs) break;

    for (const weekday of weekdays) {
      const offsetDays = (weekday - firstWeekday + 7) % 7;
      const dateUtc = weekBaseUtc + offsetDays * day;
      const dateStr = new Date(dateUtc).toISOString().slice(0, 10);
      const starts =
        week === 0 && offsetDays === 0
          ? [firstStartMs]
          : resolveOccurrenceStarts(dateStr, wallTime, eventTimezone);
      const validStarts = starts.filter(
        (occStart) => occStart >= firstStartMs && (untilMs === undefined || occStart <= untilMs),
      );
      if (!validStarts.length) {
        if (untilMs !== undefined && starts.some((occStart) => occStart > untilMs)) {
          return occurrences;
        }
        continue;
      }
      if (count !== undefined && emitted >= count) return occurrences;
      emitted++;
      for (let i = 0; i < validStarts.length; i++) {
        const occStart = validStarts[i]!;
        const occEnd = occStart + durationMs;
        if (occEnd > windowStartMs && occStart < windowEndMs) {
          occurrences.push(
            i === 0
              ? { start: occStart, end: occEnd }
              : { start: occStart, end: occEnd, folded: true },
          );
        }
      }
    }
  }
  return occurrences;
}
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
export type Busy = { start: number; end: number; event?: string; recurringEventId?: string };
export const defaultBookingIncrementMinutes = 30;
export const withinNotice = (start: number, now: number, hours: number) =>
  start > now && start - now >= hours * hour;
export const overlapsWithBuffer = (
  start: number,
  end: number,
  bufferMs: number,
  busy: Pick<Busy, 'start' | 'end'>,
) => busy.start < end + bufferMs && busy.end > start - bufferMs;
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
function wallMinutes(value: string) {
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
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
  const durationMs = duration * minute;
  const step = defaultBookingIncrementMinutes;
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
      const startMin = wallMinutes(range.start);
      const endMin = wallMinutes(range.end);
      // A transition inside a window can otherwise offer the same wall time twice.
      if (end - start !== (endMin - startMin) * minute) continue;
      // Anchor candidate starts to local civil :00/:30 independent of lesson duration and buffer.
      const firstSlotMin = Math.ceil(startMin / step) * step;
      for (let slotMin = firstSlotMin; slotMin + duration <= endMin; slotMin += step) {
        const t = start + (slotMin - startMin) * minute;
        if (!withinNotice(t, now, rules.notice)) continue;
        if (busy.some((b) => overlapsWithBuffer(t, t + durationMs, buffer, b))) continue;
        found.add(new Date(t).toISOString());
      }
    }
  }
  return [...found].sort();
}

const busyDate = z.iso.date();
export const providerInstant = z.iso.datetime({ offset: true });
function eventBoundary(
  value: GoogleCalendarEvent['start'],
  timezone: string,
  edge: 'start' | 'end',
) {
  if (
    value?.date !== undefined &&
    value.dateTime === undefined &&
    busyDate.safeParse(value.date).success
  ) {
    // Around a midnight DST gap or fold, widen [start, end) fail-safely so an all-day busy event
    // never drops availability to unknown or leaves a busy hour open.
    const candidates = resolveOccurrenceStarts(value.date, '00:00', timezone);
    const boundary = edge === 'start' ? candidates[0] : candidates.at(-1);
    if (boundary !== undefined && Number.isFinite(boundary)) return boundary;
    throw new CalendarError('calendar_busy_unknown', 503);
  }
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
          (item.start?.date && (!zone || !(item.end!.date! > item.start.date)))
        )
          throw new CalendarError('calendar_busy_unknown', 503);
        const start = eventBoundary(item.start, zone ?? 'UTC', 'start'),
          end = eventBoundary(item.end, zone ?? 'UTC', 'end');
        if (!(end > start)) throw new CalendarError('calendar_busy_unknown', 503);
        // Only the original occurrence on the lesson calendar can be excluded during a move.
        busy.push(
          calendar
            ? { start, end }
            : {
                start,
                end,
                event: item.id,
                ...(item.recurringEventId ? { recurringEventId: item.recurringEventId } : {}),
              },
        );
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
