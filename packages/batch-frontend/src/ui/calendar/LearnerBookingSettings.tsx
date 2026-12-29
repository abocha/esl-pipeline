import { Lock, Plus, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import { timezoneName } from '../../utils/timezones';
import { focusOnMount } from '../system/focusOnMount';
import { ProductButton } from '../system/ProductButton';
import { BookingPreview } from './BookingPreview';
import { hasBookingHours, shortCalendarList } from './calendar-status';
import './LearnerBookingSettings.css';

type Range = { start: string; end: string };
type Rules = {
  weekly: (Range & { weekday: number })[];
  overrides: { date: string; ranges: Range[] }[];
  duration: number;
  buffer: number;
  notice: number;
  move: number;
  cancel: number;
  horizon: number;
  limit: number;
  lateCharge: boolean;
  noShowCharge: boolean;
};
export type Policy = {
  rules: Rules;
  version: string | null;
  timezone: string;
  conflictIds: string[];
  conflictSelectionNeedsReview: boolean;
  connectionId: string | null;
};
export type BookingEdits = 'none' | 'unsaved' | 'saving';
type Calendar = { id: string; summary: string; timeZone: string };
type DateRow = { key: string; date: string; kind: 'closed' | 'custom'; ranges: Range[] };

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const maxCalendars = 8;
const weekFromMonday = [1, 2, 3, 4, 5, 6, 0];
const usualHours = { start: '09:00', end: '17:00' };
const limits = [
  ['duration', 'Lesson length', 'min', 15, 180],
  ['buffer', 'Gap between lessons', 'min', 0, 120],
  ['limit', 'Lessons per day, at most', '', 1, 32],
  ['horizon', 'Bookable ahead', 'days', 1, 60],
  ['notice', 'Notice for a new booking', 'hours', 0, 168],
  ['move', 'Free to move until', 'hours before', 0, 168],
  ['cancel', 'Free to cancel until', 'hours before', 0, 168],
] as const;

function dateRows(rules: Rules): DateRow[] {
  return [...rules.overrides]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => ({ ...row, key: row.date, kind: row.ranges.length ? 'custom' : 'closed' }));
}
/** The choices a save would send, so reordering hours is not an edit. */
function savedChoices({ rules, conflictIds }: Policy, dates: DateRow[]) {
  return {
    conflictIds,
    rules: {
      ...rules,
      overrides: dates.map((d) => ({
        date: d.date,
        ranges: d.kind === 'closed' ? [] : d.ranges,
      })),
    },
  };
}
function choicesSnapshot(policy: Policy, dates: DateRow[]) {
  const { conflictIds, rules } = savedChoices(policy, dates);
  const sorted = <T,>(values: T[]) => values.map((value) => JSON.stringify(value)).sort();
  return JSON.stringify([
    sorted(conflictIds),
    sorted(rules.weekly.map(({ weekday, start, end }) => [weekday, start, end])),
    sorted(rules.overrides.map((d) => [d.date, sorted(d.ranges.map((r) => [r.start, r.end]))])),
    limits.map(([id]) => rules[id]),
    rules.lateCharge,
    rules.noShowCharge,
  ]);
}

const clock = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
});
const clockTime = (value: string) => clock.format(new Date(`1970-01-01T${value}:00Z`));
function describe(windows: Range[]) {
  return [...windows]
    .sort((a, b) => a.start.localeCompare(b.start))
    .map(({ start, end }) => `${clockTime(start)} – ${clockTime(end)}`)
    .join(', ');
}
const endsTooEarly = ({ start, end }: Range) => Boolean(start && end && start >= end);

/** More hours on the same day follow the ones already there. */
function nextRange(ranges: Range[], usual: Range[]): Range {
  const last = ranges
    .map(({ end }) => end)
    .sort()
    .at(-1);
  if (!last) return { ...(usual[0] ?? usualHours) };
  const hour = Number(last.slice(0, 2)) + 1;
  if (hour > 22) return { start: '', end: '' };
  const at = (value: number) => `${String(value).padStart(2, '0')}:${last.slice(3)}`;
  return { start: at(hour), end: at(hour) < usualHours.end ? usualHours.end : at(hour + 1) };
}

function TimeRanges({
  ranges,
  label,
  max,
  usual,
  empty,
  onChange,
}: {
  ranges: Range[];
  label: string;
  max: number;
  usual: Range[];
  empty: string;
  onChange: (ranges: Range[]) => void;
}) {
  const edit = (index: number, patch: Partial<Range>) =>
    onChange(ranges.map((range, i) => (i === index ? { ...range, ...patch } : range)));
  return (
    <div className="booking-ranges">
      {ranges.length ? null : <span className="booking-muted">{empty}</span>}
      {ranges.map((range, i) => (
        <div className="booking-range" key={i}>
          <input
            aria-label={`${label} start ${i + 1}`}
            type="time"
            required
            value={range.start}
            onChange={(e) => edit(i, { start: e.target.value })}
          />
          <span aria-hidden="true">–</span>
          <input
            aria-label={`${label} end ${i + 1}`}
            type="time"
            required
            aria-invalid={endsTooEarly(range) || undefined}
            value={range.end}
            onChange={(e) => edit(i, { end: e.target.value })}
          />
          <button
            type="button"
            className="booking-icon"
            aria-label={`Remove ${label} hours ${i + 1}`}
            title="Remove these hours"
            onClick={() => onChange(ranges.filter((_, j) => i !== j))}
          >
            <X size={16} aria-hidden="true" />
          </button>
          {endsTooEarly(range) ? (
            <span className="booking-problem">Must end after it starts.</span>
          ) : null}
        </div>
      ))}
      <button
        type="button"
        className="booking-icon booking-ranges__add"
        disabled={ranges.length >= max}
        onClick={() => onChange([...ranges, nextRange(ranges, usual)])}
        aria-label={`Add ${label} hours`}
        title={ranges.length ? 'Add more hours' : 'Add hours'}
      >
        <Plus size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * The selected calendars stay in view and the rest open in a list of limited height. Rows keep
 * their place while they are ticked and unticked; the order is taken again on the next opening.
 */
function CalendarChoices({
  calendars,
  selected,
  startOpen,
  onChange,
}: {
  calendars: Calendar[];
  selected: string[];
  startOpen: boolean;
  onChange: (ids: string[]) => void;
}) {
  const long = calendars.length > shortCalendarList;
  const [open, setOpen] = useState(startOpen);
  const [first, setFirst] = useState(selected);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const leading = calendars.filter(({ id }) => first.includes(id));
  const others = calendars.filter(({ id }) => !first.includes(id));
  const shown = long ? (open ? [...leading, ...others] : leading) : calendars;
  const full = selected.length >= maxCalendars;
  const toggle = (byKeyboard: boolean) => {
    if (open) setFirst(selected);
    flushSync(() => setOpen(!open));
    // The new rows come before the button, so the keyboard continues at the first of them.
    if (!open && byKeyboard) list.current?.querySelectorAll('input')[leading.length]?.focus();
  };
  return (
    <>
      {shown.length ? (
        <div
          ref={list}
          id={listId}
          className={`calendar-list${shown.length > shortCalendarList ? ' calendar-list--long' : ''}`}
        >
          {shown.map(({ id, summary }) => {
            const checked = selected.includes(id);
            return (
              <label className="booking-check" key={id}>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && full}
                  onChange={() =>
                    onChange(checked ? selected.filter((x) => x !== id) : [...selected, id])
                  }
                />
                <span>{summary}</span>
              </label>
            );
          })}
        </div>
      ) : null}
      {long ? (
        <div className="calendar-list__more">
          {open || others.length ? (
            <button
              type="button"
              className="product-button product-button--quiet booking-add"
              aria-expanded={open}
              aria-controls={listId}
              onClick={(event) => toggle(event.detail === 0)}
            >
              {open ? 'Show only selected' : `Show ${others.length} more calendars`}
            </button>
          ) : null}
          <span className="booking-muted" role="status">
            {full ? `${selected.length} selected, the most allowed` : `${selected.length} selected`}
          </span>
        </div>
      ) : null}
    </>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="booking-section" aria-label={title}>
      <h3>{title}</h3>
      {hint ? <p className="booking-muted">{hint}</p> : null}
      {children}
    </section>
  );
}

export function LearnerBookingSettings({
  workspaceId,
  lessonCalendar,
  onEditsChange,
  checkCalendarsOnOpen = true,
  timezoneAction,
  leavePrompt,
}: {
  workspaceId: string;
  lessonCalendar: string;
  onEditsChange?: (edits: BookingEdits) => void;
  /** Names of already selected calendars come from Google; a collapsed panel should not ask. */
  checkCalendarsOnOpen?: boolean;
  timezoneAction?: ReactNode;
  /** Replaces the save row while the page asks about leaving with unsaved edits. */
  leavePrompt?: ReactNode;
}) {
  const path = buildApiProxyPath(
    `/workspaces/${encodeURIComponent(workspaceId)}/calendar/learner-booking`,
  );
  const [loaded, setLoaded] = useState<Policy>();
  const [policy, setPolicy] = useState<Policy>();
  const [dates, setDates] = useState<DateRow[]>([]);
  const [choices, setChoices] = useState<Calendar[]>();
  const [saving, setSaving] = useState(false);
  const [loadingChoices, setLoadingChoices] = useState(false);
  const [choicesFailed, setChoicesFailed] = useState(false);
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState(false);
  const [discards, setDiscards] = useState(0);
  const accept = useCallback((next: Policy) => {
    setLoaded(next);
    setPolicy(next);
    setDates(dateRows(next.rules));
  }, []);
  const loadChoices = useCallback(async () => {
    setLoadingChoices(true);
    setChoicesFailed(false);
    try {
      const { data } = await apiClient.get<{ calendars: Calendar[] }>(`${path}/calendars`);
      setChoices(data.calendars);
    } catch {
      setChoicesFailed(true);
    } finally {
      setLoadingChoices(false);
    }
  }, [path]);
  useEffect(() => {
    const ctrl = new AbortController();
    apiClient
      .get<Policy>(path, { signal: ctrl.signal })
      .then(({ data }) => {
        if (ctrl.signal.aborted || !data?.rules) return;
        accept(data);
        if (checkCalendarsOnOpen && data.connectionId && data.conflictIds.length)
          void loadChoices();
      })
      .catch((error) => {
        if (ctrl.signal.aborted || error?.response?.status === 403) return;
        setProblem(
          error?.response?.status === 404
            ? 'Learner booking is unavailable for this workspace.'
            : 'Could not load learner booking settings. Reload the page to try again.',
        );
      });
    return () => ctrl.abort();
  }, [path, accept, loadChoices, checkCalendarsOnOpen]);
  const edits: BookingEdits = saving
    ? 'saving'
    : policy &&
        loaded &&
        choicesSnapshot(policy, dates) !== choicesSnapshot(loaded, dateRows(loaded.rules))
      ? 'unsaved'
      : 'none';
  const reportEdits = useRef(onEditsChange);
  reportEdits.current = onEditsChange;
  useEffect(() => reportEdits.current?.(edits), [edits]);
  useEffect(() => () => reportEdits.current?.('none'), []);
  useEffect(() => {
    if (edits === 'none') return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edits]);
  if (!policy || !loaded) return problem ? <p role="alert">{problem}</p> : null;

  const { rules, timezone, version, conflictIds, connectionId } = policy;
  const reviewing = policy.conflictSelectionNeedsReview && conflictIds.length > 0;
  const chosenDates = dates.filter((d) => d.date).map((d) => d.date);
  const duplicateDate = new Set(chosenDates).size < chosenDates.length;
  const valid =
    !duplicateDate &&
    (!reviewing || !!choices) &&
    !rules.weekly.some(endsTooEarly) &&
    dates.every(
      (d) =>
        Boolean(d.date) &&
        (d.kind === 'closed' || (d.ranges.length > 0 && !d.ranges.some(endsTooEarly))),
    );
  const obstacle = valid
    ? null
    : dates.some((d) => !d.date)
      ? 'Choose a date to save.'
      : reviewing && !choices
        ? 'Show the selected calendars to save.'
        : 'Check the hours and dates marked in red to save.';
  const worthSaving = edits === 'unsaved' || reviewing || version === null;
  const previewRules = savedChoices(policy, dates).rules;
  const invalidLimit = limits.find(
    ([id, , , min, max]) => !Number.isInteger(rules[id]) || rules[id] < min || rules[id] > max,
  );
  const incomplete = ({ start, end }: Range) => !start || !end || start >= end;
  const previewProblem = duplicateDate
    ? 'Use one row per date to preview.'
    : invalidLimit
      ? `Check “${invalidLimit[1]}” to preview.`
      : rules.weekly.some(incomplete) ||
          dates.some((d) => !d.date || (d.kind === 'custom' && !d.ranges.length)) ||
          previewRules.overrides.some((d) => d.ranges.some(incomplete))
        ? 'Complete the dates and hours to preview.'
        : null;
  function change(next: Partial<Rules>) {
    setPolicy((old) => (old ? { ...old, rules: { ...old.rules, ...next } } : old));
    setSaved(false);
  }
  function replaceDate(key: string, next: Partial<DateRow>) {
    setDates((old) => old.map((d) => (d.key === key ? { ...d, ...next } : d)));
    setSaved(false);
  }
  function choose(ids: string[]) {
    setPolicy((old) => (old ? { ...old, conflictIds: ids } : old));
    setSaved(false);
  }
  async function save() {
    setProblem('');
    setSaving(true);
    setSaved(false);
    try {
      const response = await apiClient.post<Policy>(path, {
        version,
        connectionId,
        ...savedChoices(policy!, dates),
      });
      accept(response.data);
      setSaved(true);
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      setProblem(
        status === 409
          ? 'Nothing saved. The settings changed elsewhere, or a selected calendar can no longer be read. Reload the page to see the current ones.'
          : status === 400
            ? 'Nothing saved. Check the dates, hours and limits.'
            : 'Could not confirm the save. Reload the page to see what is saved before trying again.',
      );
    } finally {
      setSaving(false);
    }
  }
  const usualOn = (weekday: number): Range[] =>
    rules.weekly.flatMap((w) => (w.weekday === weekday ? [{ start: w.start, end: w.end }] : []));
  // The nearest earlier open day is the likeliest pattern for a day being opened.
  const patternFor = (weekday: number) => {
    const before = weekFromMonday.slice(0, weekFromMonday.indexOf(weekday)).reverse();
    const open = before.map(usualOn).find((ranges) => ranges.length) ?? rules.weekly;
    return open.map(({ start, end }) => ({ start, end }));
  };
  const today = dateInputInTimezone(new Date(), timezone);
  // Only a date saved in the past is out of the way; one being typed stays where it is.
  const isPast = (row: DateRow) => row.key === row.date && row.date < today;
  const pastDates = dates.filter(isPast);
  const known = new Set(choices?.map((c) => c.id));
  const missing = choices ? conflictIds.filter((id) => !known.has(id)) : [];
  const dateRow = (r: DateRow) => {
    const usual = r.date ? usualOn(new Date(`${r.date}T00:00:00Z`).getUTCDay()) : [];
    return (
      <div className="booking-date" key={r.key}>
        <div className="booking-date__choice">
          <input
            ref={r.date ? undefined : focusOnMount}
            aria-label="Date"
            type="date"
            required
            value={r.date}
            onChange={(e) => replaceDate(r.key, { date: e.target.value })}
          />
          <select
            aria-label="Hours on this date"
            value={r.kind}
            onChange={(e) => {
              const kind = e.target.value as DateRow['kind'];
              replaceDate(r.key, {
                kind,
                ranges:
                  kind === 'custom' && !r.ranges.length
                    ? usual.length
                      ? usual.map(({ start, end }) => ({ start, end }))
                      : [{ ...usualHours }]
                    : r.ranges,
              });
            }}
          >
            <option value="closed">Closed</option>
            <option value="custom">Different hours</option>
          </select>
          {r.date ? (
            <span className="booking-muted">
              {usual.length ? `Usually ${describe(usual)}` : 'Usually closed'}
            </span>
          ) : null}
          <button
            type="button"
            className="booking-icon"
            aria-label={`Remove ${r.date || 'this date'}`}
            title="Remove and use weekly hours"
            onClick={() => {
              setDates((old) => old.filter((d) => d.key !== r.key));
              setSaved(false);
            }}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {r.kind === 'custom' ? (
          <TimeRanges
            label={r.date || 'New date'}
            ranges={r.ranges}
            max={8}
            usual={usual}
            empty="Add hours, or choose Closed."
            onChange={(ranges) => replaceDate(r.key, { ranges })}
          />
        ) : null}
      </div>
    );
  };
  return (
    <form
      className="booking-settings"
      aria-label="Learner booking"
      onSubmit={(e) => {
        e.preventDefault();
        if (!saving && valid && worthSaving) void save();
      }}
    >
      <p className="booking-muted">
        Allow each learner to book in Students → Overview → Learner portal. Times are in{' '}
        {timezoneName(timezone)}. {timezoneAction}
      </p>
      {version !== null && !saved && edits === 'none' && !hasBookingHours(loaded.rules, today) && (
        <p className="booking-notice">
          No open hours. Add weekly hours or open a specific date to offer lessons.
        </p>
      )}
      {reviewing ? (
        <p className="booking-notice" role="alert">
          The lesson calendar changed. Check the calendars below and save, so learners can book
          again.
        </p>
      ) : null}
      <BookingPreview
        rules={previewRules}
        timezone={timezone}
        draft={edits !== 'none' || version === null}
        problem={previewProblem}
      />
      <fieldset className="booking-settings__grid" disabled={saving}>
        <legend className="booking-visually-hidden">Hours, calendars and rules</legend>
        <Section title="Weekly hours">
          {weekFromMonday.map((weekday) => {
            const ranges = usualOn(weekday);
            return (
              <div className="booking-day" key={weekday}>
                <strong>{days[weekday]}</strong>
                <TimeRanges
                  ranges={ranges}
                  label={days[weekday]!}
                  max={28 - rules.weekly.length + ranges.length}
                  usual={patternFor(weekday)}
                  empty="Closed"
                  onChange={(next) =>
                    change({
                      weekly: [
                        ...rules.weekly.filter((w) => w.weekday !== weekday),
                        ...next.map(({ start, end }) => ({ weekday, start, end })),
                      ],
                    })
                  }
                />
              </div>
            );
          })}
        </Section>
        <div className="booking-settings__column">
          <Section title="Days off and other hours" hint="Replace the weekly hours on that date.">
            {dates.filter((row) => !isPast(row)).map(dateRow)}
            {duplicateDate ? (
              <p className="booking-problem" role="alert">
                Use one row per date.
              </p>
            ) : null}
            <button
              type="button"
              className="product-button product-button--quiet booking-add"
              disabled={dates.length >= 90}
              onClick={() => {
                setDates((old) => [
                  ...old,
                  { key: crypto.randomUUID(), date: '', kind: 'closed', ranges: [] },
                ]);
                setSaved(false);
              }}
            >
              <Plus size={16} aria-hidden="true" /> Add a date
            </button>
            {pastDates.length ? (
              <details className="booking-past">
                <summary>Past dates ({pastDates.length})</summary>
                {pastDates.map(dateRow)}
              </details>
            ) : null}
          </Section>
          <Section
            title="Calendars that block booking"
            hint="Busy times there are not offered. ESL Pipeline only writes to the lesson calendar."
          >
            <div className="booking-check booking-check--fixed">
              <Lock size={18} aria-hidden="true" />
              <span>
                {lessonCalendar} <small>Lesson calendar, always blocks</small>
              </span>
            </div>
            {choices?.length ? (
              <CalendarChoices
                key={discards}
                calendars={choices}
                selected={conflictIds}
                startOpen={reviewing || !conflictIds.length}
                onChange={choose}
              />
            ) : null}
            {missing.map((id, i) => (
              <div className="booking-check" key={id}>
                <span className="booking-problem">Unavailable calendar {i + 1}</span>
                <button
                  type="button"
                  className="booking-icon"
                  aria-label={`Remove unavailable calendar ${i + 1}`}
                  onClick={() => choose(conflictIds.filter((x) => x !== id))}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            ))}
            {choices?.length === 0 ? (
              <p className="booking-muted">This Google account has no other calendars.</p>
            ) : null}
            {choicesFailed ? (
              <p className="booking-problem" role="alert">
                Could not read your other Google calendars. Your selection has not changed.
              </p>
            ) : null}
            {choices ? null : (
              <button
                type="button"
                className="product-button product-button--quiet booking-add"
                disabled={loadingChoices || !connectionId}
                onClick={() => void loadChoices()}
              >
                {loadingChoices
                  ? 'Reading your calendars…'
                  : choicesFailed
                    ? 'Try again'
                    : conflictIds.length
                      ? `Show the other ${conflictIds.length} selected`
                      : 'Choose other calendars'}
              </button>
            )}
          </Section>
        </div>
        <Section title="Booking rules">
          <div className="booking-rules">
            {limits.map(([id, label, unit, min, max]) => (
              <label key={id}>
                {label}
                <span className="booking-number">
                  <input
                    type="number"
                    required
                    min={min}
                    max={max}
                    value={Number.isNaN(rules[id]) ? '' : rules[id]}
                    onChange={(e) => change({ [id]: e.target.valueAsNumber })}
                  />
                  {unit}
                </span>
              </label>
            ))}
          </div>
          <p className="booking-muted">
            Later moves and cancellations need your agreement. A charge is only suggested to you,
            never made automatically.
          </p>
          <div className="booking-charges">
            <label className="booking-check">
              <input
                type="checkbox"
                checked={rules.lateCharge}
                onChange={(e) => change({ lateCharge: e.target.checked })}
              />
              <span>Suggest charging a late cancellation</span>
            </label>
            <label className="booking-check">
              <input
                type="checkbox"
                checked={rules.noShowCharge}
                onChange={(e) => change({ noShowCharge: e.target.checked })}
              />
              <span>Suggest charging a no-show</span>
            </label>
          </div>
        </Section>
      </fieldset>
      <footer className="booking-save">
        {leavePrompt ?? (
          <>
            <p
              className={problem ? 'booking-problem' : 'booking-muted'}
              role={problem ? 'alert' : 'status'}
            >
              {problem ||
                (saved ? (
                  <>
                    <span>Booking settings saved.</span>
                    {!hasBookingHours(loaded.rules, today) && ' No open hours for learners.'}
                  </>
                ) : edits === 'unsaved' ? (
                  (obstacle ?? 'Unsaved changes')
                ) : version === null ? (
                  'Learners cannot book until you save these settings.'
                ) : (
                  ''
                ))}
            </p>
            {edits === 'unsaved' ? (
              <ProductButton
                type="button"
                variant="quiet"
                onClick={() => {
                  accept(loaded);
                  setDiscards((count) => count + 1);
                  setProblem('');
                }}
              >
                Discard changes
              </ProductButton>
            ) : null}
            <ProductButton type="submit" disabled={!valid || !worthSaving || saving}>
              {saving ? 'Saving…' : 'Save booking settings'}
            </ProductButton>
          </>
        )}
      </footer>
    </form>
  );
}
