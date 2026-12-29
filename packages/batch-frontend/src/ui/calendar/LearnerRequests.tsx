import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';

import { retryCalendarOperation } from '../../utils/api';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { formatTutorTime } from '../../utils/tutor-time';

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
  const heading = ({ action, operationId, originalStart, startsAt }: LearnerRequest) => {
    if (!operationId)
      return action === 'move'
        ? `Asks to move ${time(originalStart)} to ${time(startsAt)}`
        : `Asks to cancel ${time(originalStart)}`;
    if (action === 'book') return `Booking for ${time(startsAt)} did not go through`;
    return action === 'move'
      ? `Move from ${time(originalStart)} to ${time(startsAt)} did not go through`
      : `Cancellation of ${time(originalStart)} did not go through`;
  };
  const reason = ({ operationId, errorCode }: LearnerRequest) => {
    if (!operationId)
      return 'Inside your notice period, so nothing has changed yet. Agree it with the learner, then update the lesson.';
    if (errorCode === 'slot_unavailable')
      return 'The time was taken before the calendar was updated. Ask the learner to choose another one.';
    if (errorCode === 'settings_changed' || errorCode === 'booking_access_changed')
      return 'Booking settings changed at the same moment. Ask the learner to try again.';
    return 'Google Calendar did not accept it. Check the calendar, then try again.';
  };
  return (
    <section className="learner-requests" aria-labelledby="learner-requests-title">
      <h2 id="learner-requests-title">Learner requests</h2>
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
            ) : ['settings_changed', 'booking_access_changed'].includes(
                item.errorCode ?? '',
              ) ? null : (
              <button
                type="button"
                className="product-button product-button--secondary"
                disabled={busy}
                onClick={() =>
                  void settle(() => retryCalendarOperation(workspaceId, item.operationId!))
                }
              >
                Try again
              </button>
            )}
          </li>
        ))}
      </ul>
      {failed && <p role="alert">Could not save this. Refresh the page and check the request.</p>}
    </section>
  );
}
