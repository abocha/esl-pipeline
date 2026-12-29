import type { Policy } from './LearnerBookingSettings';

type Rules = Policy['rules'];
const minute = 60_000;
const day = 1440 * minute;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function clock(timeZone: string) {
  const date = new Intl.DateTimeFormat('sv-SE', { timeZone });
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone,
  });
  const wall = (ms: number) => Date.parse(`${date.format(ms)}T${time.format(ms)}:00Z`);
  return { date: date.format, wall };
}

// A civil date can be 23 or 25 hours long. Find its first instant at minute precision.
function dayStart(date: string, localDate: (ms: number) => string) {
  let low = Date.parse(date) - day;
  let high = low + 3 * day;
  while (high - low > minute) {
    const mid = low + Math.floor((high - low) / (2 * minute)) * minute;
    if (localDate(mid) < date) low = mid;
    else high = mid;
  }
  return high;
}

type BookingDay = {
  /** The teacher's local date. */
  date: string;
  source: string;
  starts: number[];
  reasons: string[];
};

/**
 * Lesson starts the rules allow on each teacher date, before any busy time: every :00 and :30 of
 * the teacher's clock that fits a full lesson. The offline sandbox books on this same grid, and
 * the booking service must match it (ESL-172).
 */
export function openStarts(
  rules: Pick<Rules, 'weekly' | 'overrides' | 'horizon' | 'notice'>,
  timezone: string,
  now: number,
  duration: number,
): BookingDay[] {
  const teacher = clock(timezone);
  const today = Date.parse(teacher.date(now));
  return Array.from({ length: rules.horizon }, (_, delta) => {
    const midnight = today + delta * day;
    const date = isoDay(midnight);
    const override = rules.overrides.find((row) => row.date === date);
    const weekday = new Date(midnight).getUTCDay();
    const ranges = override?.ranges ?? rules.weekly.filter((row) => row.weekday === weekday);
    const hours = ranges.map(({ start, end }) => `${start}–${end}`).join(', ');
    const reasons = new Set<string>();
    const starts = new Set<number>();

    // Resolve both endpoints with the offsets around this day. Skip gaps, repeated
    // wall times and ranges crossing a clock change, just like the booking service.
    const offsets = new Set<number>();
    for (let probe = midnight - day; probe <= midnight + 2 * day; probe += day / 4)
      offsets.add(teacher.wall(probe) - probe);
    function resolve(wall: number) {
      const matches = [...offsets].map((o) => wall - o).filter((ms) => teacher.wall(ms) === wall);
      return matches.length === 1 ? matches[0] : undefined;
    }
    for (const range of ranges) {
      const from = Date.parse(`${date}T${range.start}:00Z`);
      const to = Date.parse(`${date}T${range.end}:00Z`);
      const start = resolve(from);
      const end = resolve(to);
      if (start === undefined || end === undefined || end - start !== to - from) {
        reasons.add('Clock change. Move these hours away from the transition.');
        continue;
      }
      // Round the teacher's wall clock, not UTC (e.g. Kathmandu is UTC+05:45).
      // The validated range has one offset. Buffers only apply around actual reservations.
      const step = 30 * minute;
      const firstStart = start + (Math.ceil(from / step) * step - from);
      if (firstStart + duration * minute > end)
        reasons.add('Extend the hours to fit a full lesson starting on the hour or half hour.');
      for (let t = firstStart; t + duration * minute <= end; t += step) {
        if (t <= now) reasons.add('Past starts are hidden.');
        else if (t - now < rules.notice * 60 * minute)
          reasons.add(`New bookings need ${rules.notice} h notice.`);
        else starts.add(t);
      }
    }
    return {
      date,
      source: `${override ? 'Date override' : 'Weekly hours'} · ${hours || 'Closed'}`,
      starts: [...starts],
      reasons: [...reasons],
    };
  });
}

/** What the rules alone would offer, by learner date. Busy times and daily counts are unknown. */
export function bookingPreview(rules: Rules, timezone: string, zone: string, now: number) {
  const teacher = clock(timezone);
  const learner = clock(zone);
  const today = Date.parse(teacher.date(now));
  const open = openStarts(rules, timezone, now, rules.duration);
  const days = new Map(open.map((row) => [row.date, row]));
  const slots = [...new Set(open.flatMap(({ starts }) => starts))]
    .sort((a, b) => a - b)
    .map((start) => new Date(start).toISOString());
  const first = Date.parse(learner.date(now));
  // Keep the selected date inspectable when the teacher shortens the window.
  const maxHorizon = 60;
  const dates = Array.from({ length: maxHorizon + 7 }, (_, i) => isoDay(first + i * day));
  function explain(selected: string) {
    const start = dayStart(selected, learner.date);
    const end = dayStart(isoDay(Date.parse(selected) + day), learner.date);
    const rows = [];
    const last = Date.parse(teacher.date(end - 1));
    for (let ms = Date.parse(teacher.date(start)); ms <= last; ms += day) {
      const date = isoDay(ms);
      const detail = days.get(date);
      rows.push({
        date,
        source:
          detail?.source ??
          (ms < today ? 'Past date' : `Outside the ${rules.horizon}-day booking window`),
        reasons: detail?.reasons ?? [],
        otherDates: [...new Set(detail?.starts.map((start) => learner.date(start)))].filter(
          (day) => day !== selected,
        ),
      });
    }
    return rows;
  }
  /** Where the learner's calendar would open. */
  const opening = slots.length ? learner.date(Date.parse(slots[0]!)) : dates[0]!;
  return { slots, dates, opening, explain };
}
