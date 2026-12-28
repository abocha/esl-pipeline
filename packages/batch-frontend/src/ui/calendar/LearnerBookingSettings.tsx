import { useEffect, useRef, useState } from 'react';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { dateInputInTimezone } from '../../utils/scheduling-time';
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
type Policy = {
  rules: Rules;
  version: string | null;
  timezone: string;
  conflictIds: string[];
  conflictSelectionNeedsReview: boolean;
  connectionId: string | null;
};
export type BookingEdits = 'none' | 'unsaved' | 'saving';
type Calendar = { id: string; summary: string; timeZone: string };
type DateRow = {
  key: string;
  date: string;
  kind: 'regular' | 'closed' | 'custom';
  ranges: Range[];
};
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const initialHours = { start: '09:00', end: '17:00' };
const limits = [
  ['duration', 'Lesson length (min)', 15, 180],
  ['buffer', 'Gap between lessons (min)', 0, 120],
  ['limit', 'Lessons per day', 1, 32],
  ['horizon', 'Days open for booking', 1, 60],
  ['notice', 'Booking notice (h)', 0, 168],
  ['move', 'Move cutoff (h)', 0, 168],
  ['cancel', 'Cancel cutoff (h)', 0, 168],
] as const;

function dateRows(rules: Rules): DateRow[] {
  return [...rules.overrides]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => ({
      ...row,
      key: row.date,
      kind: row.ranges.length ? 'custom' : 'closed',
    }));
}
/** The choices a save would send, so opening hours or reordering them is not an edit. */
function savedChoices({ rules, conflictIds }: Policy, dates: DateRow[]) {
  return {
    conflictIds,
    rules: {
      ...rules,
      overrides: dates
        .filter((d) => d.kind !== 'regular')
        .map((d) => ({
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
function describe(windows: Range[]) {
  return windows.length
    ? [...windows]
        .sort((a, b) => a.start.localeCompare(b.start))
        .map(({ start, end }) => `${start}–${end}`)
        .join(', ')
    : 'Closed all day';
}

function TimeRanges({
  ranges,
  label,
  max,
  onChange,
}: {
  ranges: Range[];
  label: string;
  max: number;
  onChange: (ranges: Range[]) => void;
}) {
  return (
    <div className="learner-ranges">
      {ranges.map((range, i) => (
        <div className="learner-time" key={i}>
          <input
            aria-label={`${label} start ${i + 1}`}
            type="time"
            required
            value={range.start}
            onChange={(e) =>
              onChange(ranges.map((r, j) => (j === i ? { ...r, start: e.target.value } : r)))
            }
          />
          <span aria-hidden="true">to</span>
          <input
            aria-label={`${label} end ${i + 1}`}
            type="time"
            required
            value={range.end}
            onChange={(e) =>
              onChange(ranges.map((r, j) => (j === i ? { ...r, end: e.target.value } : r)))
            }
          />
          <button
            type="button"
            className="calendar-button"
            aria-label={`Remove ${label.toLowerCase()} hours ${i + 1}`}
            onClick={() => onChange(ranges.filter((_, j) => i !== j))}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="calendar-button"
        disabled={ranges.length >= max}
        onClick={() => onChange([...ranges, initialHours])}
        aria-label={`Add ${label.toLowerCase()} hours`}
      >
        Add hours
      </button>
    </div>
  );
}

export function LearnerBookingSettings({
  workspaceId,
  lessonCalendar,
  onEditsChange,
}: {
  workspaceId: string;
  lessonCalendar: string;
  onEditsChange?: (edits: BookingEdits) => void;
}) {
  const path = buildApiProxyPath(
    `/workspaces/${encodeURIComponent(workspaceId)}/calendar/learner-booking`,
  );
  const [policy, setPolicy] = useState<Policy>();
  const [dates, setDates] = useState<DateRow[]>([]);
  const [choices, setChoices] = useState<Calendar[]>();
  const [saving, setSaving] = useState(false);
  const [loadingChoices, setLoadingChoices] = useState(false);
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState(false);
  const [loadedChoices, setLoadedChoices] = useState('');
  useEffect(() => {
    const ctrl = new AbortController();
    apiClient
      .get<Policy>(path, { signal: ctrl.signal })
      .then(({ data }) => {
        if (ctrl.signal.aborted || !data?.rules) return;
        setPolicy(data);
        setDates(dateRows(data.rules));
        setLoadedChoices(choicesSnapshot(data, dateRows(data.rules)));
      })
      .catch((error) => {
        if (!ctrl.signal.aborted && ![403, 404].includes(error?.response?.status))
          setProblem('Could not load learner booking settings. Reopen Calendar settings to retry.');
      });
    return () => ctrl.abort();
  }, [path]);
  const edits: BookingEdits = saving
    ? 'saving'
    : policy && choicesSnapshot(policy, dates) !== loadedChoices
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
  if (!policy) return problem ? <p role="alert">{problem}</p> : null;

  const { rules, timezone, version, conflictIds, connectionId } = policy;
  const reviewing = policy.conflictSelectionNeedsReview && conflictIds.length > 0;
  const duplicateDate =
    new Set(dates.filter((d) => d.date).map((d) => d.date)).size <
    dates.filter((d) => d.date).length;
  const canSave =
    !duplicateDate &&
    (!reviewing || !!choices) &&
    dates.every((d) => Boolean(d.date) && (d.kind !== 'custom' || d.ranges.length > 0));
  function change(next: Partial<Rules>) {
    setPolicy((old) => (old ? { ...old, rules: { ...old.rules, ...next } } : old));
    setSaved(false);
  }
  function replace(key: string, next: Partial<DateRow>) {
    setDates((old) => old.map((d) => (d.key === key ? { ...d, ...next } : d)));
    setSaved(false);
  }
  function choose(ids: string[]) {
    setPolicy((old) => (old ? { ...old, conflictIds: ids } : old));
    setSaved(false);
  }
  async function loadChoices() {
    setLoadingChoices(true);
    setProblem('');
    try {
      setChoices(
        (await apiClient.get<{ calendars: Calendar[] }>(path + '/calendars')).data.calendars,
      );
    } catch {
      setProblem('Could not check readable Google calendars. Your selections have not changed.');
    } finally {
      setLoadingChoices(false);
    }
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
      setPolicy(response.data);
      setDates(dateRows(response.data.rules));
      setLoadedChoices(choicesSnapshot(response.data, dateRows(response.data.rules)));
      setSaved(true);
    } catch (error) {
      const status = (error as { response?: { status?: number } })?.response?.status;
      setProblem(
        status === 409
          ? 'Nothing saved. Reopen settings if they changed, or check that the selected calendars can still be read.'
          : status === 400
            ? 'Nothing saved. Check dates and make sure every opening time is before its closing time.'
            : 'Could not confirm the save. Reopen Calendar settings to verify before trying again.',
      );
    } finally {
      setSaving(false);
    }
  }
  const known = new Set(choices?.map((c) => c.id));
  const missing = choices ? conflictIds.filter((id) => !known.has(id)) : [];
  return (
    <details className="learner-booking-settings">
      <summary>
        Learner booking <span>Workspace settings</span>
      </summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!saving && canSave) void save();
        }}
      >
        <div className="learner-booking-toolbar">
          <p>
            Applies to all learners who can book. <strong>{timezone}</strong>
          </p>
          <button
            type="submit"
            className="calendar-button calendar-button-primary"
            disabled={!canSave || saving}
          >
            {saving ? 'Saving…' : 'Save booking settings'}
          </button>
        </div>
        {saved && <p role="status">Booking settings saved.</p>}
        {problem && <p role="alert">{problem}</p>}
        <fieldset disabled={saving}>
          <legend>Where to check for conflicts</legend>
          <p>
            <strong>{lessonCalendar}</strong> receives lessons and always blocks busy times.
          </p>
          <p>
            Additional calendars only block busy times. ESL never adds or changes anything there.
          </p>
          {reviewing && (
            <p role="alert">
              The lesson calendar changed. Check these selections and save them again before
              learners can book.
            </p>
          )}
          <button
            type="button"
            className="calendar-button"
            disabled={loadingChoices || !connectionId}
            onClick={() => void loadChoices()}
          >
            {loadingChoices
              ? 'Checking calendars…'
              : choices
                ? 'Refresh calendar choices'
                : 'Choose additional calendars'}
          </button>
          {!choices && conflictIds.length > 0 && (
            <p>{conflictIds.length} additional calendars selected.</p>
          )}
          {choices?.length === 0 && <p>No other readable calendars are available.</p>}
          {choices?.map((c) => (
            <label className="learner-calendar-option" key={c.id}>
              <input
                type="checkbox"
                checked={conflictIds.includes(c.id)}
                disabled={!conflictIds.includes(c.id) && conflictIds.length >= 8}
                onChange={(e) =>
                  choose(
                    e.target.checked
                      ? [...conflictIds, c.id]
                      : conflictIds.filter((id) => c.id !== id),
                  )
                }
              />
              <span>
                {c.summary} <small>{c.timeZone}</small>
              </span>
            </label>
          ))}
          {missing.map((id, i) => (
            <div className="learner-time" key={id}>
              <span>Unavailable calendar {i + 1}</span>
              <button
                type="button"
                className="calendar-button"
                onClick={() => choose(conflictIds.filter((x) => x !== id))}
              >
                Remove
              </button>
            </div>
          ))}
        </fieldset>
        <fieldset disabled={saving}>
          <legend>Regular hours</legend>
          {[1, 2, 3, 4, 5, 6, 0].map((weekday) => {
            const ranges = rules.weekly.filter((w) => w.weekday === weekday);
            return (
              <div className="learner-weekday" key={weekday}>
                <strong>{days[weekday]}</strong>
                <TimeRanges
                  ranges={ranges}
                  label={days[weekday]!}
                  max={28 - rules.weekly.length + ranges.length}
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
        </fieldset>
        <fieldset disabled={saving}>
          <legend>Hours for a specific date · {timezone}</legend>
          <p>
            Custom hours replace regular hours for that date. Enter only the times{' '}
            <strong>open for booking</strong>. For a lunch break, add hours before and after it.
          </p>
          {duplicateDate && <p role="alert">Use one row per date.</p>}
          {dates.map((r) => {
            const day = new Date(r.date + 'T00:00:00Z').getUTCDay();
            const regular = rules.weekly.filter((w) => w.weekday === day);
            const planned = r.kind === 'closed' ? [] : r.kind === 'custom' ? r.ranges : regular;
            const missingHours = r.kind === 'custom' && !r.ranges.length;
            return (
              <div className="learner-date" key={r.key}>
                <div className="learner-date-controls">
                  <label>
                    Date
                    <input
                      type="date"
                      required
                      value={r.date}
                      onChange={(e) => replace(r.key, { date: e.target.value })}
                    />
                  </label>
                  <label>
                    Hours for this date
                    <select
                      value={r.kind}
                      onChange={(e) => {
                        const kind = e.target.value as DateRow['kind'];
                        replace(r.key, {
                          kind,
                          ranges:
                            kind === 'custom' && !r.ranges.length
                              ? regular.length
                                ? regular.map(({ start, end }) => ({ start, end }))
                                : [initialHours]
                              : r.ranges,
                        });
                      }}
                    >
                      <option value="regular">Use regular hours</option>
                      <option value="closed">Closed all day</option>
                      <option value="custom">Custom hours for this date</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="calendar-button"
                    onClick={() => {
                      setDates((old) => old.filter((d) => d.key !== r.key));
                      setSaved(false);
                    }}
                  >
                    Remove date
                  </button>
                </div>
                {r.kind === 'custom' && (
                  <TimeRanges
                    label="Custom"
                    ranges={r.ranges}
                    max={8}
                    onChange={(ranges) => replace(r.key, { ranges })}
                  />
                )}
                {r.date && (
                  <div className="learner-day-comparison" aria-live="polite">
                    <span>
                      Regular {days[day]}: <strong>{describe(regular)}</strong>
                    </span>
                    {missingHours ? (
                      <strong>Add hours or choose Closed all day.</strong>
                    ) : (
                      <span>
                        For this date: <strong>{describe(planned)}</strong>
                      </span>
                    )}
                    {!missingHours && describe(regular) === describe(planned) && (
                      <small>Same as regular hours.</small>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          <button
            type="button"
            className="calendar-button"
            disabled={dates.length >= 90}
            onClick={() => {
              const date = dateInputInTimezone(new Date(), timezone);
              setDates((old) => [
                ...old,
                {
                  key: crypto.randomUUID(),
                  date: old.some((row) => row.date === date) ? '' : date,
                  kind: 'regular',
                  ranges: [],
                },
              ]);
              setSaved(false);
            }}
          >
            Add a date
          </button>
        </fieldset>
        <details className="learner-booking-limits">
          <summary>Booking limits and late changes</summary>
          <fieldset disabled={saving}>
            <legend className="learner-visually-hidden">Booking limits</legend>
            <div className="learner-limits-grid">
              {limits.map(([id, label, min, max]) => (
                <label key={id}>
                  {label}
                  <input
                    type="number"
                    required
                    min={min}
                    max={max}
                    value={Number.isNaN(rules[id]) ? '' : rules[id]}
                    onChange={(e) => change({ [id]: e.target.valueAsNumber })}
                  />
                </label>
              ))}
            </div>
            <label>
              <input
                type="checkbox"
                checked={rules.lateCharge}
                onChange={(e) => change({ lateCharge: e.target.checked })}
              />{' '}
              Recommend a full lesson charge for late cancellations
            </label>
            <label>
              <input
                type="checkbox"
                checked={rules.noShowCharge}
                onChange={(e) => change({ noShowCharge: e.target.checked })}
              />{' '}
              Recommend a full lesson charge for no-shows
            </label>
            <p>Recommendations never deduct credit.</p>
          </fieldset>
        </details>
      </form>
    </details>
  );
}
