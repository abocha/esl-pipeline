import { CalendarDays, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';

import type {
  CalendarConnectionStatusDto,
  CalendarIssueDto,
  CalendarSchedulingStatusDto,
  CalendarSelectionDto,
} from '@esl-pipeline/contracts';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import {
  beginCalendarConnect,
  disconnectLessonCalendar,
  getCalendarConnection,
  getCalendarSchedulingStatus,
  getLessonCalendars,
  keepCalendarLessonRecord,
  requestCalendarSync,
  selectLessonCalendar,
} from '../../utils/api';
import { normalizeTimezone, timezoneName } from '../../utils/timezones';
import { formatTutorTime } from '../../utils/tutor-time';
import { useAssignmentNavigationGuard } from '../shell/assignment-navigation-guard';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { CalendarIssueList } from './CalendarIssueList';
import { CalendarPrivacyNotice } from './CalendarPrivacyNotice';
import {
  attentionCopy,
  calendarAttention,
  calendarErrorMessage,
  calendarLessonPath,
  calendarPermissionScope,
  calendarStateLabel,
  calendarSyncRunning,
  shortCalendarList,
} from './calendar-status';
import { type BookingEdits, LearnerBookingSettings } from './LearnerBookingSettings';
import './CalendarSettingsPage.css';

/** The one place for the workspace's Google connection and its learner booking rules. */
export function CalendarSettingsPage() {
  const workspaceId = useWorkspaceSettings().settings?.workspaceId ?? '';
  const timezone = useWorkspaceTimezone() ?? 'UTC';
  const [connection, setConnection] = useState<CalendarConnectionStatusDto | null>(null);
  const [status, setStatus] = useState<CalendarSchedulingStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [requestingSync, setRequestingSync] = useState(false);
  const [calendars, setCalendars] = useState<CalendarSelectionDto[] | null>(null);
  const [selected, setSelected] = useState('');
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const refresh = useCallback(async () => {
    const [nextConnection, nextStatus] = await Promise.all([
      getCalendarConnection(workspaceId),
      getCalendarSchedulingStatus(workspaceId),
    ]);
    setConnection(nextConnection);
    setStatus(nextStatus);
  }, [workspaceId]);
  useEffect(() => {
    let active = true;
    let failed = false;
    const poll = async () => {
      try {
        await refresh();
        if (active && failed) setError(null);
        failed = false;
      } catch (cause) {
        failed = true;
        if (active) setError(calendarErrorMessage(cause));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 5000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [refresh]);
  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
        await refresh();
      } catch (cause) {
        setError(calendarErrorMessage(cause));
      } finally {
        setBusy(false);
      }
    },
    [refresh],
  );

  // Links, history navigation, logout and actions that reset the form all ask the same question.
  const editsRef = useRef<BookingEdits>('none');
  const [leave, setLeave] = useState<((allowed: boolean) => void) | null>(null);
  const [discards, setDiscards] = useState(0);
  const pathname = useLocation().pathname;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const confirmLeave = useCallback(async (nextPathname?: string) => {
    if (nextPathname === pathnameRef.current || editsRef.current === 'none') return true;
    if (editsRef.current === 'saving') return false;
    return new Promise<boolean>((resolve) => {
      setLeave((pending: ((allowed: boolean) => void) | null) => {
        pending?.(false);
        return resolve;
      });
    });
  }, []);
  useAssignmentNavigationGuard(confirmLeave);
  const answerLeave = (allowed: boolean) => {
    leave?.(allowed);
    setLeave(null);
    if (allowed) setDiscards((count) => count + 1);
  };
  const reportEdits = useCallback((edits: BookingEdits) => {
    editsRef.current = edits;
  }, []);

  const currentCalendarId = connection?.connection?.calendarId;
  const loadCalendars = useCallback(
    () =>
      run(async () => {
        const result = await getLessonCalendars(workspaceId);
        if (!result.calendars.length)
          throw new Error('No writable calendars found for this Google account.');
        setCalendars(result.calendars);
        const known =
          result.calendars.find(({ id }) => id === currentCalendarId) ??
          (result.calendars.length === 1 ? result.calendars[0] : undefined);
        setSelected(known?.id ?? '');
        setConfirmReplacement(false);
      }),
    [run, workspaceId, currentCalendarId],
  );
  const connect = () =>
    run(async () => {
      const result = await beginCalendarConnect(workspaceId);
      window.location.assign(result.authorizationUrl);
    });
  const syncNow = async () => {
    setRequestingSync(true);
    await run(() => requestCalendarSync(workspaceId));
    setRequestingSync(false);
  };

  const unavailable = connection?.enabled === false;
  const current = connection?.connection ?? null;
  const connected = !unavailable && current?.status === 'connected';
  const canManage = Boolean(connection?.enabled && connection.canManage);
  const choosing = !connected && canManage && Boolean(connection?.grant);
  // Signing in to Google leaves one thing to do here, so its choices are already open.
  const offeredGrant = useRef<string | null>(null);
  useEffect(() => {
    const grant = choosing ? (connection?.grant?.id ?? null) : null;
    if (!grant || offeredGrant.current === grant) return;
    offeredGrant.current = grant;
    void loadCalendars();
  }, [choosing, connection?.grant?.id, loadCalendars]);

  // Lessons keep the calendar they were made in, so only another calendar needs a confirmation.
  const sameCalendar =
    current !== null &&
    selected === current.calendarId &&
    connection?.grant?.googleEmail === current.googleEmail;
  const replacing = current !== null && Boolean(selected) && !sameCalendar;
  const choicesRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!calendars || busy) return;
    const choices = choicesRef.current;
    const first = choices?.querySelector<HTMLInputElement>('input:checked');
    (first ?? choices?.querySelector('input'))?.focus();
  }, [calendars, busy]);

  const attention = calendarAttention(status);
  const syncing = requestingSync || calendarSyncRunning(status);
  const stateLabel = unavailable
    ? 'Unavailable'
    : status && !error
      ? calendarStateLabel(status)
      : 'Needs attention';
  const syncedLongAgo =
    status?.state === 'synced' &&
    status.lastSyncedAt &&
    Date.now() - Date.parse(status.lastSyncedAt) >= 3_600_000
      ? ` · ${formatTutorTime(status.lastSyncedAt, timezone)}`
      : '';
  const issueList = (items: CalendarIssueDto[]) => (
    <CalendarIssueList
      items={items}
      timezone={timezone}
      studioV2
      busy={busy}
      canKeep={Boolean(connection?.canSchedule)}
      onKeep={(id, version) => void run(() => keepCalendarLessonRecord(workspaceId, id, version))}
    />
  );
  const otherTimezone =
    current && normalizeTimezone(current.calendarTimezone) !== normalizeTimezone(timezone)
      ? ` · Calendar time zone: ${timezoneName(current.calendarTimezone)}`
      : '';

  const picker = calendars ? (
    <form
      className="calendar-choice"
      onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await selectLessonCalendar(workspaceId, selected, confirmReplacement);
          setCalendars(null);
        });
      }}
    >
      <fieldset ref={choicesRef} disabled={busy}>
        <legend className={connected ? undefined : 'booking-visually-hidden'}>
          Lesson calendar
        </legend>
        <div
          className={`calendar-list${calendars.length > shortCalendarList ? ' calendar-list--long' : ''}`}
        >
          {calendars.map((calendar) => (
            <label className="booking-check" key={calendar.id}>
              <input
                type="radio"
                name="lesson-calendar"
                value={calendar.id}
                checked={selected === calendar.id}
                onChange={() => setSelected(calendar.id)}
                required
              />
              <span>
                {calendar.summary}{' '}
                <small>
                  {connected && calendar.id === current.calendarId ? 'Current · ' : ''}
                  {timezoneName(calendar.timeZone)}
                </small>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {connected && calendars.every(({ id }) => id === current.calendarId) ? (
        <p className="booking-muted">
          This Google account has no other calendar that ESL Pipeline can write to.
        </p>
      ) : null}
      {replacing ? (
        <label className="booking-check">
          <input
            type="checkbox"
            checked={confirmReplacement}
            onChange={(event) => setConfirmReplacement(event.target.checked)}
          />
          <span>
            New lessons go to this calendar. Existing lessons and pending changes stay where they
            are.
          </span>
        </label>
      ) : null}
      <div className="calendar-choice__actions">
        <ProductButton
          type="submit"
          disabled={
            busy || !selected || (connected && sameCalendar) || (replacing && !confirmReplacement)
          }
        >
          Use this calendar
        </ProductButton>
        {connected ? (
          <ProductButton type="button" variant="quiet" onClick={() => setCalendars(null)}>
            Cancel
          </ProductButton>
        ) : (
          <ProductButton
            type="button"
            variant="quiet"
            disabled={busy}
            onClick={() => void connect()}
          >
            Use another Google account
          </ProductButton>
        )}
      </div>
    </form>
  ) : null;

  return (
    <section className="business-dashboard-surface calendar-settings">
      <section aria-labelledby="calendar-settings-google">
        <h2 id="calendar-settings-google">Google Calendar</h2>
        {!connection && !error ? (
          <LoadingPlaceholder label="Checking calendar connection" count={1} />
        ) : (
          <div className="calendar-source">
            <span className="calendar-source__icon">
              <CalendarDays size={20} aria-hidden="true" />
            </span>
            <div className="calendar-source__text">
              <strong>
                {connected
                  ? current.calendarName
                  : choosing
                    ? 'Choose the calendar for your lessons'
                    : 'No lesson calendar'}
              </strong>
              <span>
                {connected || choosing
                  ? `${connected ? current.googleEmail : connection?.grant?.googleEmail}${otherTimezone}`
                  : unavailable
                    ? connection.unavailableReason === 'google_calendar_disabled'
                      ? 'Google Calendar is turned off in this environment.'
                      : 'Google Calendar setup is incomplete.'
                    : canManage
                      ? 'Connect one to schedule lessons and let learners book.'
                      : connection
                        ? 'Ask a workspace owner to connect Google Calendar.'
                        : ''}
              </span>
            </div>
            {connected || error || status?.state === 'reconnect_required' ? (
              <span className="calendar-source__state" data-state={status?.state} role="status">
                {stateLabel}
                {syncedLongAgo}
              </span>
            ) : null}
            <div className="calendar-source__actions">
              {connected && connection?.canSchedule ? (
                <ProductButton
                  type="button"
                  variant="secondary"
                  icon={<RefreshCw />}
                  className="calendar-source__sync"
                  disabled={busy || syncing}
                  onClick={() => void syncNow()}
                >
                  {syncing ? 'Syncing…' : 'Sync now'}
                </ProductButton>
              ) : null}
              {connected && canManage && connection?.grant ? (
                <ProductButton
                  type="button"
                  variant="quiet"
                  disabled={busy}
                  aria-expanded={Boolean(calendars)}
                  onClick={() => {
                    if (calendars) return setCalendars(null);
                    void confirmLeave().then((allowed) => {
                      if (allowed) void loadCalendars();
                    });
                  }}
                >
                  Change calendar
                </ProductButton>
              ) : null}
              {!connected && canManage && !choosing ? (
                <ProductButton type="button" disabled={busy} onClick={() => void connect()}>
                  {status?.state === 'reconnect_required' ? 'Reconnect Google' : 'Connect Google'}
                </ProductButton>
              ) : null}
              {choosing && !calendars ? (
                <ProductButton type="button" disabled={busy} onClick={() => void loadCalendars()}>
                  {busy ? 'Reading your calendars…' : 'Show my calendars'}
                </ProductButton>
              ) : null}
            </div>
          </div>
        )}
        {picker}
        {!connected && canManage ? (
          <p className="booking-muted calendar-settings__scope">{calendarPermissionScope}</p>
        ) : null}
        {error ? (
          <div className="booking-notice booking-notice--error" role="alert">
            <p>{error}</p>
            <ProductButton
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => void run(async () => undefined)}
            >
              Try again
            </ProductButton>
          </div>
        ) : null}
        {attention.notice ? <p className="booking-notice">{attention.notice}</p> : null}
        {attention.open.length || attention.cancellations.length ? (
          <section className="booking-notice" aria-label="Teaching calendar issues">
            <strong>Needs your decision</strong>
            {attention.open.length ? issueList(attention.open) : null}
            {attention.cancellations.length ? (
              <ul className="calendar-issue-list">
                {attention.cancellations.map((op) => (
                  <li key={op.id}>
                    <strong>Cancellation needs review</strong>
                    <p>{attentionCopy(op.errorCode ?? '')}</p>
                    {op.lessonId && op.studentId ? (
                      <Link to={calendarLessonPath(op.lessonId, op.studentId, true)}>
                        Open lesson
                      </Link>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}
        {attention.past.length ? (
          <details className="calendar-settings__more">
            <summary>Past issues ({attention.past.length})</summary>
            {issueList(attention.past)}
          </details>
        ) : null}
        {status?.issues?.hasMore ? (
          <p className="booking-muted">Showing the first {status.issues.items.length} issues.</p>
        ) : null}
        {connection?.enabled ? (
          <details className="calendar-settings__more">
            <summary>
              {connected && canManage ? 'Access and disconnecting' : 'Access and privacy'}
            </summary>
            {connected && canManage ? <p>{calendarPermissionScope}</p> : null}
            <CalendarPrivacyNotice />
            {connected && canManage ? (
              <div className="calendar-choice__actions">
                <ProductButton
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => void connect()}
                >
                  Reconnect Google
                </ProductButton>
                <ProductButton
                  type="button"
                  variant="quiet"
                  className="calendar-settings__danger"
                  disabled={busy}
                  onClick={() => {
                    void confirmLeave().then((allowed) => allowed && setDisconnecting(true));
                  }}
                >
                  Disconnect Google
                </ProductButton>
              </div>
            ) : null}
          </details>
        ) : null}
      </section>
      {connected && canManage ? (
        <section aria-labelledby="calendar-settings-booking">
          <h2 id="calendar-settings-booking">Learner booking</h2>
          <LearnerBookingSettings
            key={`${workspaceId}:${current.id}:${current.generation}:${discards}`}
            workspaceId={workspaceId}
            lessonCalendar={current.calendarName}
            onEditsChange={reportEdits}
            timezoneAction={<Link to="/business/settings">Change</Link>}
            leavePrompt={
              leave ? (
                <DiscardChangesPrompt
                  label="Unsaved booking settings"
                  onKeepEditing={() => answerLeave(false)}
                  onDiscard={() => answerLeave(true)}
                />
              ) : null
            }
          />
        </section>
      ) : null}
      {disconnecting ? (
        <StudioV2Dialog
          title="Disconnect Google Calendar?"
          closeDisabled={busy}
          onClose={() => setDisconnecting(false)}
        >
          <div className="studio-v2-dialog__body">
            <p>
              Scheduling, sync and learner booking stop. Lessons, history and billing stay here, and
              events stay in Google.
            </p>
            <div className="studio-v2-dialog__actions">
              <ProductButton
                type="button"
                variant="secondary"
                disabled={busy}
                onClick={() => setDisconnecting(false)}
              >
                Keep connected
              </ProductButton>
              <ProductButton
                type="button"
                variant="danger"
                disabled={busy}
                onClick={() => {
                  void run(() => disconnectLessonCalendar(workspaceId)).then(() => {
                    setDisconnecting(false);
                    setCalendars(null);
                  });
                }}
              >
                Disconnect
              </ProductButton>
            </div>
          </div>
        </StudioV2Dialog>
      ) : null}
    </section>
  );
}
