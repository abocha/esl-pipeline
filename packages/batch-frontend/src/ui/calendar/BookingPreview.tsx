import { Eye } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { buildTimezoneOptions, detectDeviceTimezone, timezoneName } from '../../utils/timezones';
import { BookingCalendar } from '../BookingCalendar';
import { bookingPreview } from './booking-preview';
import type { Policy } from './LearnerBookingSettings';
import './BookingPreview.css';

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'UTC',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const dateLabel = (date: string) => dateFormat.format(Date.parse(date));
const learnerDate = (zone: string, slot: string) =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: zone }).format(Date.parse(slot));

type EstimateProps = Pick<Policy, 'rules' | 'timezone'> & { problem: string | null };

function Estimate({ rules, timezone, problem }: EstimateProps) {
  const [now, setNow] = useState(Date.now);
  const [zone, setZone] = useState(timezone);
  const [selected, setSelected] = useState<string>();
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const zones = useMemo(() => buildTimezoneOptions(timezone, detectDeviceTimezone()), [timezone]);
  const preview = useMemo(
    () => (problem ? null : bookingPreview(rules, timezone, zone, now)),
    [problem, rules, timezone, zone, now],
  );
  if (!preview) {
    return (
      <p role="status" className="booking-problem">
        {problem}
      </p>
    );
  }
  const date = selected && preview.dates.includes(selected) ? selected : preview.opening;
  const next = preview.slots.find((slot) => learnerDate(zone, slot) > date);
  const nextDate = next && learnerDate(zone, next);
  return (
    <div className="booking-preview__body">
      <BookingCalendar
        en
        zone={zone}
        slots={preview.slots}
        inspect={{
          dates: preview.dates,
          date,
          onDate: setSelected,
          empty: (
            <p>
              No starts on this date.{' '}
              {nextDate && (
                <button
                  type="button"
                  className="product-button product-button--quiet"
                  onClick={() => setSelected(nextDate)}
                >
                  Next opening · {dateLabel(nextDate)}
                </button>
              )}
            </p>
          ),
        }}
        zoneControl={
          <label>
            Learner time zone
            <select value={zone} onChange={(event) => setZone(event.target.value)}>
              {zones.map(({ value, label }) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        }
      />
      <section className="booking-preview__why" aria-label="Troubleshoot availability">
        <strong>Troubleshoot · {timezoneName(timezone)}</strong>
        {preview.explain(date).map(({ date: day, source, reasons, otherDates }) => (
          <p key={day}>
            {dateLabel(day)} · {source}. {reasons.join(' ')}
            {otherDates.length > 0 && (
              <> Some starts fall on {otherDates.map(dateLabel).join(', ')} in learner time.</>
            )}
          </p>
        ))}
        <p className="booking-muted">
          {rules.duration} min lessons start on the hour or half hour in your time zone.
          {rules.buffer > 0 && ` The ${rules.buffer} min gap applies around booked lessons.`}
        </p>
      </section>
    </div>
  );
}

export function BookingPreview({
  rules,
  timezone,
  draft,
  problem,
}: EstimateProps & { draft: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="booking-preview" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <Eye size={18} aria-hidden="true" /> Preview learner booking
      </summary>
      {open && (
        <>
          <p className="booking-muted">
            Estimate from {draft ? 'unsaved settings' : 'saved rules'}. Calendar conflicts, daily
            lesson counts and learner access aren’t checked. No time is reserved.
          </p>
          <Estimate rules={rules} timezone={timezone} problem={problem} />
        </>
      )}
    </details>
  );
}
