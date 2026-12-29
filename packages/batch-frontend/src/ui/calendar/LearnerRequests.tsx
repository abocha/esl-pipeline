import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { retryCalendarOperation } from '../../utils/api';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { formatTutorTime } from '../../utils/tutor-time';
import { attentionCopy } from './calendar-status';

import './LearnerRequests.css';

type LearnerRequest = {
  id: string;
  studentId: string;
  studentName: string;
  action: 'book' | 'move' | 'cancel';
  originalStart: string | null;
  startsAt: string | null;
  /** Null for a late change, which waits for the tutor and never reached the calendar. */
  operationId: string | null;
  errorCode: string | null;
  upcoming: boolean;
  /** The server proved that nothing was sent to Google. */
  canDismiss: boolean;
  canRetry: boolean;
};

/** Portal requests that wait for the tutor. Nothing else tells them: no email is sent. */
export function LearnerRequests({
  workspaceId,
  timezone,
  studentId,
}: {
  workspaceId: string;
  timezone: string;
  studentId?: string;
}) {
  const [requests, setRequests] = useState<LearnerRequest[]>([]);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      const { data } = await apiClient.get<{ requests?: LearnerRequest[] }>(
        buildApiProxyPath(
          `/workspaces/${encodeURIComponent(workspaceId)}/calendar/learner-requests`,
        ),
        { signal },
      );
      if (!signal?.aborted) setRequests(data?.requests ?? []);
    },
    [workspaceId],
  );
  useEffect(() => {
    const controller = new AbortController();
    // The schedule stays usable without this list, and members who cannot manage booking get none.
    load(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [load]);
  async function settle(action: () => Promise<unknown>) {
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    }
    try {
      // Another tab may have settled it first, so show what is true now either way.
      await load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const shown = studentId ? requests.filter((item) => item.studentId === studentId) : requests;
  if (!shown.length) return null;
  const time = (value: string | null) =>
    formatTutorTime(value, timezone, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  const heading = ({
    action,
    operationId,
    originalStart,
    startsAt,
    canDismiss,
  }: LearnerRequest) => {
    const outcome = canDismiss ? 'did not go through' : 'is not confirmed';
    if (!operationId)
      return action === 'move'
        ? `Asks to move ${time(originalStart)} to ${time(startsAt)}`
        : `Asks to cancel ${time(originalStart)}`;
    if (action === 'book') return `Booking for ${time(startsAt)} ${outcome}`;
    return action === 'move'
      ? `Move from ${time(originalStart)} to ${time(startsAt)} ${outcome}`
      : `Cancellation of ${time(originalStart)} ${outcome}`;
  };
  const reason = (item: LearnerRequest) => {
    if (!item.operationId)
      return 'Inside your notice period, so nothing has changed yet. Agree it with the learner, then update the lesson.';
    if (item.errorCode === 'lesson_cancellation_review') return attentionCopy(item.errorCode);
    if (!item.canDismiss)
      return `Google Calendar may already have this change. Look there first${
        item.canRetry
          ? ', then check again.'
          : '. Whoever saved the booking rules can check it again here.'
      }`;
    const why = !item.upcoming
      ? 'That time has passed.'
      : item.errorCode === 'slot_unavailable'
        ? 'That time is no longer free.'
        : item.errorCode === 'settings_changed' || item.errorCode === 'booking_access_changed'
          ? 'Booking settings or access changed at the same moment.'
          : item.errorCode === 'write_rejected'
            ? 'Google rejected the request.'
            : 'The calendar could not be updated.';
    const result =
      item.action === 'book' ? 'Nothing was booked.' : 'The request did not change the lesson.';
    return `${why} ${result}`;
  };
  return (
    <section className="learner-requests" aria-labelledby="learner-requests-title">
      <h2 id="learner-requests-title">Learner requests</h2>
      {shown.some((item) => item.canDismiss) && (
        <p>Dismiss only closes a request. The learner gets no message, so tell them yourself.</p>
      )}
      <ul>
        {shown.map((item) => (
          <li key={item.id}>
            <div>
              {studentId ? null : (
                <Link to={`/students/${encodeURIComponent(item.studentId)}/schedule`}>
                  {item.studentName}
                </Link>
              )}
              <strong>{heading(item)}</strong>
              <p>{reason(item)}</p>
            </div>
            {item.operationId === null ? (
              <button
                type="button"
                className="product-button product-button--secondary"
                disabled={busy}
                onClick={() =>
                  void settle(() =>
                    apiClient.post(
                      buildApiProxyPath(
                        `/students/${encodeURIComponent(item.studentId)}/portal-booking`,
                      ),
                      { handled: item.id },
                    ),
                  )
                }
              >
                Mark handled
              </button>
            ) : (
              <div className="learner-request-actions">
                {item.canRetry && (
                  <button
                    type="button"
                    className="product-button product-button--secondary"
                    disabled={busy}
                    onClick={() =>
                      void settle(() => retryCalendarOperation(workspaceId, item.operationId!))
                    }
                  >
                    {item.canDismiss ? 'Try again' : 'Check again'}
                  </button>
                )}
                {item.canDismiss && (
                  <button
                    type="button"
                    className="product-button product-button--secondary"
                    disabled={busy}
                    onClick={() =>
                      void settle(() =>
                        apiClient.post(
                          buildApiProxyPath(
                            `/workspaces/${encodeURIComponent(workspaceId)}/calendar/learner-requests/${encodeURIComponent(item.id)}/dismiss`,
                          ),
                        ),
                      )
                    }
                  >
                    Dismiss
                  </button>
                )}
              </div>
            )}
          </li>
        ))}
      </ul>
      {failed && (
        <p role="alert">
          This was not saved. The request may have changed, so check the list before you try again.
        </p>
      )}
    </section>
  );
}
