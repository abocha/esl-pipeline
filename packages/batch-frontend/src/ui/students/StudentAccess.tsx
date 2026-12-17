import { useEffect, useState } from 'react';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import './StudentAccess.css';

type Access = {
  enrollment: { id: string; email: string; verified: boolean; booking: boolean } | null;
  bookingAvailable: boolean;
};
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
  reviews: { id: string; action: string; startsAt: string | null; originalStart: string }[];
};

export function StudentAccess({ studentId }: { studentId: string }) {
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-access');
  const [access, set] = useState<Access>(),
    [email, setEmail] = useState(''),
    [confirm, setConfirm] = useState(false),
    [error, fail] = useState(''),
    [busy, working] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .get<Access>(path, { signal: controller.signal })
      .then((r) => {
        if (!controller.signal.aborted && typeof r.data?.bookingAvailable === 'boolean')
          set(r.data);
      })
      .catch((e) => {
        if (
          !controller.signal.aborted &&
          e?.response?.status !== 404 &&
          e?.response?.status !== 403
        )
          fail('Portal access could not be loaded.');
      });
    return () => controller.abort();
  }, [path]);
  async function save(body: object) {
    working(true);
    fail('');
    try {
      set((await apiClient.post<Access>(path, body)).data);
      setConfirm(false);
      setEmail('');
    } catch {
      fail('Access has not been confirmed. Refresh the page before trying again.');
    } finally {
      working(false);
    }
  }
  if (!access) return error ? <p role="alert">{error}</p> : null;
  const e = access.enrollment;
  return (
    <div className="sa-access">
      <details>
        <summary>
          Learner portal{' '}
          <span>
            {e ? (e.verified ? 'Active · verified' : 'Active · not yet verified') : 'No access'}
          </span>
        </summary>
        <div className="sa-body">
          {e ? (
            <>
              <div className="sa-row">
                <strong>{e.email}</strong>
                {confirm ? (
                  <>
                    <span>End all sessions and stop notifications?</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void save({ action: 'revoke', id: e.id })}
                    >
                      Yes, revoke access
                    </button>
                    <button type="button" onClick={() => setConfirm(false)}>
                      Keep access
                    </button>
                  </>
                ) : (
                  <button type="button" disabled={busy} onClick={() => setConfirm(true)}>
                    Revoke access
                  </button>
                )}
              </div>
              <small>Previously shared worksheet links stay available.</small>
              {access.bookingAvailable && (
                <label>
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={e.booking}
                    onChange={(ev) =>
                      void save({ action: 'booking', id: e.id, enabled: ev.target.checked })
                    }
                  />{' '}
                  Allow this learner to book and change lessons
                </label>
              )}
            </>
          ) : (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                if (confirm) void save({ action: 'grant', email });
                else setConfirm(true);
              }}
            >
              <label>
                Approved sign-in email
                <input
                  required
                  autoComplete="off"
                  type="email"
                  maxLength={254}
                  value={email}
                  onChange={(ev) => {
                    setEmail(ev.target.value);
                    setConfirm(false);
                  }}
                />
              </label>
              {confirm && (
                <p>
                  This address will have access to the learner’s past lessons, transcripts,
                  materials and payments. No invitation will be sent.
                </p>
              )}
              <button type="submit" disabled={busy}>
                {confirm ? 'Confirm access' : 'Review access'}
              </button>
            </form>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
      </details>
      {access.bookingAvailable && (
        <BookingPolicy
          path={buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-booking')}
        />
      )}
    </div>
  );
}

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const fields = [
  ['duration', 'Lesson length, min', 15, 180],
  ['buffer', 'Gap between lessons, min', 0, 120],
  ['limit', 'Daily limit', 1, 32],
  ['horizon', 'Days ahead', 1, 60],
  ['notice', 'Booking notice, hours', 0, 168],
  ['move', 'Move cutoff, hours', 0, 168],
  ['cancel', 'Cancel cutoff, hours', 0, 168],
] as const;
const hours = { start: '09:00', end: '17:00' };
function TimeRange({
  value,
  onChange,
  remove,
}: {
  value: Range;
  onChange: (v: Range) => void;
  remove: () => void;
}) {
  return (
    <>
      <input
        aria-label="Start"
        type="time"
        required
        value={value.start}
        onChange={(e) => onChange({ ...value, start: e.target.value })}
      />
      <span>to</span>
      <input
        aria-label="End"
        type="time"
        required
        value={value.end}
        onChange={(e) => onChange({ ...value, end: e.target.value })}
      />
      <button type="button" onClick={remove}>
        Remove
      </button>
    </>
  );
}
function BookingPolicy({ path }: { path: string }) {
  const [data, set] = useState<Policy>(),
    [status, info] = useState(''),
    [working, busy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .get<Policy>(path, { signal: controller.signal })
      .then((r) => {
        if (!controller.signal.aborted) set(r.data);
      })
      .catch(() => {
        if (!controller.signal.aborted) info('Booking settings unavailable.');
      });
    return () => controller.abort();
  }, [path]);
  if (!data) return <small>{status}</small>;
  const { rules: r, version, timezone, reviews } = data;
  function change(patch: Partial<Rules>) {
    set((old) => old && { ...old, rules: { ...old.rules, ...patch } });
    info('');
  }
  async function save(body: object) {
    busy(true);
    try {
      const response = (await apiClient.post<Policy>(path, body)).data;
      if ('handled' in body) set((old) => old && { ...old, reviews: response.reviews });
      else set(response);
      info('Saved.');
    } catch {
      info('Not saved. Check the time ranges and dates, or reload if the settings changed.');
    } finally {
      busy(false);
    }
  }
  const fmt = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: timezone,
  });
  return (
    <>
      {reviews.map((item) => (
        <div className="sa-review" key={item.id}>
          <strong>
            Late {item.action === 'move' ? 'move request' : 'cancellation request'} ·{' '}
            {fmt.format(new Date(item.originalStart))}
          </strong>
          <p>
            {item.startsAt
              ? 'Requested time: ' + fmt.format(new Date(item.startsAt))
              : r.lateCharge
                ? 'Recommendation: charge one lesson.'
                : 'Recommendation: waive the charge.'}{' '}
            Nothing has been moved or charged.
          </p>
          <small>Agree the change and update Schedule or Billing separately.</small>
          <button type="button" disabled={working} onClick={() => void save({ handled: item.id })}>
            Mark handled
          </button>
        </div>
      ))}
      <details>
        <summary>
          Booking hours <span>All learners · {timezone}</span>
        </summary>
        <form
          className="sa-body"
          onSubmit={(e) => {
            e.preventDefault();
            void save({ rules: r, version });
          }}
        >
          <strong>Weekly hours</strong>
          {r.weekly.map((slot, i) => (
            <div className="sa-row" key={i}>
              <select
                aria-label="Weekday"
                value={slot.weekday}
                onChange={(e) =>
                  change({
                    weekly: r.weekly.map((s, k) =>
                      i === k ? { ...s, weekday: Number(e.target.value) } : s,
                    ),
                  })
                }
              >
                {days.map((day, d) => (
                  <option value={d} key={day}>
                    {day}
                  </option>
                ))}
              </select>
              <TimeRange
                value={slot}
                onChange={(v) =>
                  change({ weekly: r.weekly.map((s, k) => (i === k ? { ...s, ...v } : s)) })
                }
                remove={() => change({ weekly: r.weekly.filter((_, k) => k !== i) })}
              />
            </div>
          ))}
          <button
            type="button"
            onClick={() => change({ weekly: [...r.weekly, { ...hours, weekday: 1 }] })}
          >
            Add hours
          </button>
          <strong>Date overrides</strong>
          {r.overrides.map((o, i) => {
            const replace = (ranges: Range[]) =>
              change({ overrides: r.overrides.map((v, k) => (i === k ? { ...v, ranges } : v)) });
            return (
              <div key={i}>
                <div className="sa-row">
                  <input
                    aria-label="Override date"
                    type="date"
                    required
                    value={o.date}
                    onChange={(e) =>
                      change({
                        overrides: r.overrides.map((v, k) =>
                          i === k ? { ...v, date: e.target.value } : v,
                        ),
                      })
                    }
                  />
                  {!o.ranges.length && <span>Day off</span>}
                  <button type="button" onClick={() => replace([...o.ranges, hours])}>
                    Add hours
                  </button>
                  <button
                    type="button"
                    onClick={() => change({ overrides: r.overrides.filter((_, k) => i !== k) })}
                  >
                    Use weekly hours
                  </button>
                </div>
                {o.ranges.map((range, j) => (
                  <div className="sa-row" key={j}>
                    <TimeRange
                      value={range}
                      onChange={(v) => replace(o.ranges.map((s, k) => (k === j ? v : s)))}
                      remove={() => replace(o.ranges.filter((_, k) => k !== j))}
                    />
                  </div>
                ))}
              </div>
            );
          })}
          <button
            type="button"
            onClick={() => change({ overrides: [...r.overrides, { date: '', ranges: [] }] })}
          >
            Add override
          </button>
          <div className="sa-fields">
            {fields.map(([id, title, min, max]) => (
              <label key={id}>
                {title}
                <input
                  type="number"
                  required
                  min={min}
                  max={max}
                  value={Number.isNaN(r[id]) ? '' : r[id]}
                  onChange={(e) => change({ [id]: e.target.valueAsNumber })}
                />
              </label>
            ))}
          </div>
          <label>
            <input
              type="checkbox"
              checked={r.lateCharge}
              onChange={(e) => change({ lateCharge: e.target.checked })}
            />{' '}
            Recommend a full lesson charge for late cancellations
          </label>
          <label>
            <input
              type="checkbox"
              checked={r.noShowCharge}
              onChange={(e) => change({ noShowCharge: e.target.checked })}
            />{' '}
            Recommend a full lesson charge for no-shows
          </label>
          <small>
            Recommendations never deduct credit. Saving changes availability for everyone who can
            book.
          </small>
          <button type="submit" disabled={working}>
            Save workspace rules
          </button>
        </form>
      </details>
      {status && <span role="status">{status}</span>}
    </>
  );
}
