import { ChevronLeft, ChevronRight, Eye } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';

import { buildTimezoneOptions, detectDeviceTimezone, timezoneName } from '../../utils/timezones';
import { bookingPreview } from './booking-preview';
import type { Policy } from './LearnerBookingSettings';
import './BookingPreview.css';

type Preview = ReturnType<typeof bookingPreview>;
const dateFormat = new Intl.DateTimeFormat(undefined, {
  timeZone: 'UTC',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  year: 'numeric',
});
const dateLabel = (date: string) => dateFormat.format(Date.parse(date));

// Temporary ESL-171 adapter. Only date navigation and read-only starts belong here.
function PreviewPicker({
  preview,
  date,
  zone,
  onDate,
}: {
  preview: Preview;
  date: string;
  zone: string;
  onDate: (date: string) => void;
}) {
  const { dates, byDate } = preview;
  const index = dates.indexOf(date);
  const times = byDate.get(date) ?? [];
  const next = dates.find((day) => day > date && byDate.has(day));
  const offset = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    timeZoneName: 'shortOffset',
  });
  const offsets = new Set(
    times.map(
      (iso) =>
        offset.formatToParts(Date.parse(iso)).find((part) => part.type === 'timeZoneName')?.value,
    ),
  );
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone: zone,
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: offsets.size > 1 ? 'shortOffset' : undefined,
  });
  return (
    <div className="booking-preview__picker">
      <div className="booking-preview__dates">
        <button
          type="button"
          className="booking-icon"
          aria-label="Previous preview day"
          disabled={index <= 0}
          onClick={() => onDate(dates[index - 1]!)}
        >
          <ChevronLeft size={18} aria-hidden="true" />
        </button>
        <select aria-label="Preview date" value={date} onChange={(e) => onDate(e.target.value)}>
          {dates.map((day) => (
            <option key={day} value={day}>
              {dateLabel(day)} · {byDate.get(day)?.length ?? 0}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="booking-icon"
          aria-label="Next preview day"
          disabled={index === dates.length - 1}
          onClick={() => onDate(dates[index + 1]!)}
        >
          <ChevronRight size={18} aria-hidden="true" />
        </button>
      </div>
      <div aria-live="polite">
        {times.length ? (
          <>
            <p className="booking-muted">
              {times.length} {times.length === 1 ? 'start' : 'starts'}
              {offsets.size === 1 && ` · ${[...offsets][0]}`}
            </p>
            <ul aria-label="Estimated lesson starts">
              {times.map((iso) => (
                <li key={iso}>
                  <time dateTime={iso}>{time.format(Date.parse(iso))}</time>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>
            No starts on this date.{' '}
            {next && (
              <button
                type="button"
                className="product-button product-button--quiet"
                onClick={() => onDate(next)}
              >
                Next opening · {dateLabel(next)}
              </button>
            )}
          </p>
        )}
      </div>
    </div>
  );
}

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
  const date = selected && preview.dates.includes(selected) ? selected : preview.dates[0]!;
  return (
    <div className="booking-preview__body">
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
      <PreviewPicker preview={preview} date={date} zone={zone} onDate={setSelected} />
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
