import { RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  type BusinessScheduleSurface,
  type BusinessStatsSurface,
  getBusinessScheduleSurface,
  getBusinessStatsSurface,
} from '../../utils/api';
import { copyTextToClipboard } from '../../utils/clipboard';
import { normalizeTimezone } from '../../utils/timezones';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { formatDate, formatDateRange, formatHours, formatMoney } from './business-format';
import './BusinessOverviewPage.css';

type Reminder = BusinessScheduleSurface['reminders'][number];
interface StudentToContact {
  id: string;
  name: string;
  remainingCredits: number;
  upcomingLessons: number | null;
  noNextLesson: boolean;
  lowCredits: boolean;
  drafts: Reminder[];
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Credit watch and reminders name the same students; one row holds everything known about each. */
function studentsToContact(
  pipeline: BusinessStatsSurface['pipeline'],
  reminders: Reminder[],
): StudentToContact[] {
  const students = new Map<string, StudentToContact>();
  const row = (item: { studentId: string; studentName: string; remainingCredits: number }) => {
    const known = students.get(item.studentId) ?? {
      id: item.studentId,
      name: item.studentName,
      remainingCredits: item.remainingCredits,
      upcomingLessons: null,
      noNextLesson: false,
      lowCredits: false,
      drafts: [],
    };
    students.set(item.studentId, known);
    return known;
  };
  for (const item of pipeline) {
    const student = row(item);
    student.lowCredits = true;
    student.upcomingLessons = item.upcomingChargeableLessons;
  }
  for (const reminder of reminders) {
    if (reminder.type === 'lesson_followup') continue;
    const student = row(reminder);
    if (reminder.type === 'no_next_lesson') student.noNextLesson = true;
    else student.lowCredits = true;
    if (reminder.copyText) student.drafts.push(reminder);
  }
  return [...students.values()];
}

function MessageDraft({ draft, studentName }: { draft: Reminder; studentName: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <div className="overview-draft">
      <p id={`draft-${draft.studentId}-${draft.type}`}>{draft.copyText}</p>
      <ProductButton
        type="button"
        variant="secondary"
        aria-label={`Copy message for ${studentName}`}
        aria-describedby={`draft-${draft.studentId}-${draft.type}`}
        onClick={() => void copyTextToClipboard(draft.copyText).then(setCopied)}
      >
        {copied ? 'Copied' : 'Copy'}
      </ProductButton>
      {copied === false ? <span role="alert">Could not copy. Select the text instead.</span> : null}
    </div>
  );
}

/** Money and planning across all students. Lessons themselves are worked on in Your day. */
export function BusinessOverviewPage() {
  const timezone = useWorkspaceTimezone();
  const { reconcileTimezone } = useWorkspaceSettings();
  const [monthOverride, setMonthOverride] = useState<string | undefined>();
  const [stats, setStats] = useState<BusinessStatsSurface | null>(null);
  const [schedule, setSchedule] = useState<BusinessScheduleSurface | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latestRequest = useRef(0);
  const load = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoading(true);
    setError(null);
    try {
      const [nextStats, nextSchedule] = await Promise.all([
        getBusinessStatsSurface(monthOverride === undefined ? {} : { month: monthOverride }),
        getBusinessScheduleSurface({}),
      ]);
      if (latestRequest.current !== request) return;
      await reconcileTimezone(nextStats.settings.timezone);
      if (latestRequest.current !== request) return;
      setStats(nextStats);
      setSchedule(nextSchedule);
    } catch (cause: unknown) {
      if (latestRequest.current !== request) return;
      setError(cause instanceof Error ? cause.message : 'Business overview failed.');
    } finally {
      if (latestRequest.current === request) setLoading(false);
    }
  }, [monthOverride, reconcileTimezone]);
  useEffect(() => {
    void load();
    return () => {
      latestRequest.current += 1;
    };
  }, [load]);

  const current =
    stats && schedule && (!timezone || normalizeTimezone(stats.settings.timezone) === timezone);
  if (!current) {
    return (
      <section className="business-dashboard-surface">
        {error ? (
          <div className="business-empty" role="alert">
            <p>{error}</p>
            <ProductButton type="button" variant="secondary" onClick={() => void load()}>
              Retry
            </ProductButton>
          </div>
        ) : (
          <LoadingPlaceholder label="Loading business overview" />
        )}
      </section>
    );
  }
  const month = monthOverride ?? stats.month;
  const loadedMonth = new Intl.DateTimeFormat('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${stats.month}-01T00:00:00Z`));
  const contacts = studentsToContact(stats.pipeline, schedule.reminders);
  const studentPath = (id: string, tab: 'billing' | 'schedule') =>
    `/students/${encodeURIComponent(id)}/${tab}`;
  return (
    <section className="business-dashboard-surface" aria-busy={loading}>
      <section aria-labelledby="overview-month">
        <div className="overview-month">
          <h2 id="overview-month" className="overview-hidden">
            {loadedMonth}
          </h2>
          <form
            className="business-period-picker business-month-picker"
            aria-label="Overview month"
            onSubmit={(event) => {
              event.preventDefault();
              void load();
            }}
          >
            <input
              aria-label="Month"
              name="month"
              type="month"
              value={month}
              onChange={(event) => setMonthOverride(event.target.value || undefined)}
            />
            <button
              type="submit"
              className="business-picker-action"
              aria-label="Refresh"
              title="Refresh"
              disabled={loading}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </form>
          {!error && month !== stats.month ? (
            <p className="business-muted" role="status">
              Showing {loadedMonth}.
            </p>
          ) : null}
        </div>
        {error ? (
          <p className="business-dashboard-error" role="alert">
            {error} Still showing {loadedMonth}.
          </p>
        ) : null}
        <dl className="business-monthly-facts overview-facts">
          <div>
            <dt>Recorded payments</dt>
            <dd>{formatMoney(stats.collectedMinor, stats.currency)}</dd>
            <small>Includes archived students</small>
            {stats.excludedCurrencies.map((item) => (
              <small key={item.currency} className="overview-facts__excluded">
                Not counted: {formatMoney(item.amountMinor, item.currency)} (
                {plural(item.paymentCount, 'payment')})
              </small>
            ))}
          </div>
          <div>
            <dt>Lessons taught</dt>
            <dd>{stats.completedLessons}</dd>
            <small>
              {plural(stats.noShowLessons, 'no-show')} · {stats.canceledLessons} canceled
            </small>
          </div>
          <div>
            <dt>Teaching time</dt>
            <dd>{formatHours(stats.taughtMinutes)}</dd>
          </div>
          <div className="overview-facts__ahead">
            <dt>Booked ahead</dt>
            <dd>{plural(stats.scheduledLessons, 'lesson')}</dd>
            <small>
              {formatDateRange(stats.forecastFrom, stats.forecastTo)} ·{' '}
              {formatHours(stats.scheduledMinutes)}
            </small>
          </div>
        </dl>
      </section>
      <div className="overview-lists">
        <section aria-labelledby="overview-contact">
          <header className="business-section-heading">
            <h2 id="overview-contact">Students to contact</h2>
          </header>
          {contacts.length ? (
            <p className="business-muted">
              Low on credits or without a next lesson. Credits are lessons, not money owed.
            </p>
          ) : (
            <p className="business-muted">No one is low on credits or without a next lesson.</p>
          )}
          <ul className="overview-rows">
            {contacts.map((student) => (
              <li key={student.id}>
                <div className="overview-row">
                  <Link to={studentPath(student.id, student.lowCredits ? 'billing' : 'schedule')}>
                    {student.name}
                  </Link>
                  <span>
                    {student.remainingCredits < 0
                      ? `Balance ${student.remainingCredits} credits`
                      : `${plural(student.remainingCredits, 'credit')} left`}
                    {student.noNextLesson
                      ? ' · No next lesson'
                      : student.upcomingLessons
                        ? ` · ${student.upcomingLessons} upcoming`
                        : ''}
                  </span>
                </div>
                {student.drafts.length ? (
                  <details className="overview-message">
                    <summary aria-label={`Message for ${student.name}`}>Message</summary>
                    {student.drafts.map((draft) => (
                      <MessageDraft key={draft.type} draft={draft} studentName={student.name} />
                    ))}
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="overview-payments">
          <header className="business-section-heading">
            <h2 id="overview-payments">Recent payments</h2>
          </header>
          {schedule.recentPayments.length ? null : (
            <p className="business-muted">No payments recorded yet.</p>
          )}
          <ul className="overview-rows">
            {schedule.recentPayments.map((payment, index) => (
              <li key={`${payment.studentId}-${payment.receivedAt}-${index}`}>
                <div className="overview-row overview-row--payment">
                  <Link to={studentPath(payment.studentId, 'billing')}>{payment.studentName}</Link>
                  <span>{formatDate(payment.receivedAt)}</span>
                  <b>{formatMoney(payment.amountMinor, payment.currency)}</b>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </section>
  );
}
