import { ChevronLeft, ChevronRight } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import './BookingCalendar.css';

const locale = (en: boolean) => (en ? 'en-GB' : 'ru-RU');
const utc = (key: string) => new Date(`${key}T00:00:00Z`);
const shiftMonth = (month: string, by: number) => {
  const first = utc(`${month}-01`);
  first.setUTCMonth(first.getUTCMonth() + by);
  return first.toISOString().slice(0, 7);
};
const nearest = (node: HTMLElement | null) => node?.scrollIntoView?.({ block: 'nearest' });

/**
 * Month, times and time zone for a list of free starts. It only presents the slots it is given:
 * the caller owns loading, rules and the request, so a teacher preview can reuse it.
 */
export function BookingCalendar({
  en,
  zone,
  slots,
  slot,
  disabled = false,
  zoneControl,
  onSlot,
}: {
  en: boolean;
  zone: string;
  /** UTC starts in ascending order. */
  slots: string[];
  slot: string;
  disabled?: boolean;
  zoneControl?: ReactNode;
  /** An empty string clears the choice, when another day is opened. */
  onSlot: (slot: string) => void;
}) {
  const [picked, pickDay] = useState('');
  const [leafed, leafTo] = useState('');
  const format = (options: Intl.DateTimeFormatOptions, timeZone = 'UTC') =>
    new Intl.DateTimeFormat(locale(en), { ...options, timeZone });
  const key = new Intl.DateTimeFormat('sv-SE', { timeZone: zone });
  const time = format({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, zone);
  const days = new Map<string, string[]>();
  for (const start of slots) {
    const day = key.format(new Date(start));
    days.set(day, [...(days.get(day) ?? []), start]);
  }
  const available = [...days.keys()];
  // The chosen time decides the day, so it stays chosen when the time zone moves it to another date.
  const day = slot ? key.format(new Date(slot)) : days.has(picked) ? picked : (available[0] ?? '');
  const today = key.format(new Date());
  const first = today.slice(0, 7);
  const last = (available.at(-1) ?? today).slice(0, 7);
  const month = leafed >= first && leafed <= last ? leafed : (day || today).slice(0, 7);
  const lead = (utc(`${month}-01`).getUTCDay() + 6) % 7;
  const length =
    (Date.parse(`${shiftMonth(month, 1)}-01`) - Date.parse(`${month}-01`)) / 86_400_000;
  // The last week runs on into the next month, so late in a month the coming days are in view.
  const cells = Math.ceil((lead + length) / 7) * 7 - lead;
  const weekday = format({ weekday: 'short' });
  const fullDay = format({ weekday: 'long', day: 'numeric', month: 'long' });
  const monthName = format({ month: 'long' }).format(utc(`${month}-01`));

  function leaf(by: number, label: string, icon: ReactNode) {
    const next = shiftMonth(month, by);
    return (
      <button
        type="button"
        className="bc-leaf"
        aria-label={label}
        disabled={next < first || next > last}
        onClick={() => leafTo(next)}
      >
        {icon}
      </button>
    );
  }
  return (
    <div className="booking-calendar">
      <div className="bc-month">
        <div className="bc-head">
          <h3 aria-live="polite">
            {monthName} {month.slice(0, 4)}
          </h3>
          {leaf(-1, en ? 'Previous month' : 'Предыдущий месяц', <ChevronLeft aria-hidden="true" />)}
          {leaf(1, en ? 'Next month' : 'Следующий месяц', <ChevronRight aria-hidden="true" />)}
        </div>
        <div className="bc-grid">
          {/* 1 January 2024 was a Monday. */}
          {Array.from({ length: 7 }, (_, index) => {
            const name = weekday.format(utc(`2024-01-0${index + 1}`));
            return (
              <span key={name} className="bc-weekday" aria-hidden="true">
                {name}
              </span>
            );
          })}
          {Array.from({ length: cells }, (_, index) => {
            const next = index >= length;
            const number = next ? index - length + 1 : index + 1;
            const date = `${next ? shiftMonth(month, 1) : month}-${String(number).padStart(2, '0')}`;
            const place = index ? undefined : { gridColumnStart: lead + 1 };
            const now = date === today ? 'date' : undefined;
            return days.has(date) ? (
              <button
                type="button"
                key={date}
                className="bc-day"
                style={place}
                data-next={next || undefined}
                disabled={disabled}
                aria-current={now}
                aria-pressed={date === day}
                aria-label={fullDay.format(utc(date))}
                onClick={() => {
                  pickDay(date);
                  leafTo('');
                  if (date !== day) onSlot('');
                }}
              >
                {number}
              </button>
            ) : next ? null : (
              <span key={date} className="bc-day" style={place} aria-hidden="true" data-today={now}>
                {number}
              </span>
            );
          })}
        </div>
        {zoneControl}
      </div>
      {day && (
        // A phone keeps the times under the month. Bring them up when a day is opened.
        <div className="bc-times" key={day} ref={picked ? nearest : undefined}>
          <h3>{fullDay.format(utc(day))}</h3>
          <div className="bc-list">
            {days.get(day)?.map((start) => (
              <button
                type="button"
                key={start}
                aria-pressed={start === slot}
                disabled={disabled}
                onClick={() => onSlot(start)}
              >
                {time.format(new Date(start))}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
