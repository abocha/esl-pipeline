import { useEffect, useState } from 'react';

import { isFrontendSandboxEnabled } from '../../dev/frontend-sandbox';
import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { copyTextToClipboard } from '../../utils/clipboard';
import { dateInputInTimezone } from '../../utils/scheduling-time';
import { hasBookingHours } from '../calendar/calendar-status';
import type { Policy } from '../calendar/LearnerBookingSettings';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import './StudentAccess.css';

type Access = {
  enrollment: { id: string; email: string; verified: boolean; booking: boolean } | null;
  bookingAvailable: boolean;
};
type Reviews = {
  lateCharge: boolean;
  timezone: string;
  reviews: { id: string; action: string; startsAt: string | null; originalStart: string }[];
};
export function StudentAccess({
  studentId,
  workspaceId,
  archived,
}: {
  studentId: string;
  workspaceId?: string;
  archived?: boolean;
}) {
  const studio = useStudioV2();
  const [open, setOpen] = useState(false);
  const portal = isFrontendSandboxEnabled()
    ? new URL('/portal', window.location.origin).href
    : 'https://learner.eslpipeline.com/portal';
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-access');
  const [access, set] = useState<Access>(),
    [email, setEmail] = useState(''),
    [confirm, setConfirm] = useState(false),
    [accessAttested, setAccessAttested] = useState(false),
    [error, fail] = useState(''),
    [busy, working] = useState(false),
    [copied, setCopied] = useState(false);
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
      setAccessAttested(false);
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      fail(
        status === 400
          ? 'Check the sign-in email and access declaration, then try again.'
          : status === 409 && 'action' in body && body.action === 'grant'
            ? "Access was not opened. One address opens one learner's portal, and this one may already be in use. Enter another address, or refresh the page to check."
            : 'Access has not been confirmed. Refresh the page before trying again.',
      );
    } finally {
      working(false);
    }
  }
  if (!access) return error ? <p role="alert">{error}</p> : null;
  const e = access.enrollment;
  return (
    <div className="sa-access">
      <details onToggle={(event) => setOpen(event.currentTarget.open)}>
        <summary>
          Learner portal{' '}
          <span>
            {e ? (e.verified ? 'Active · verified' : 'Active · not yet verified') : 'No access'}
            {e &&
              access.bookingAvailable &&
              (e.booking ? ' · Booking permission on' : ' · Booking permission off')}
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
              {confirm ? (
                <small>Previously shared worksheet links stay available.</small>
              ) : (
                <>
                  <small>
                    No invitation is sent. Ask the learner to sign in with the email above at:
                  </small>
                  <div className="sa-row">
                    <strong className="sa-address">{portal}</strong>
                    <button
                      type="button"
                      onClick={() => void copyTextToClipboard(portal).then(setCopied)}
                    >
                      {copied ? 'Copied' : 'Copy link'}
                    </button>
                  </div>
                </>
              )}
              {confirm ? null : access.bookingAvailable ? (
                <>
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
                  <small>
                    {archived ? (
                      'Restore this student before they can book.'
                    ) : open && e.booking && workspaceId ? (
                      <BookingSetup key={workspaceId} workspaceId={workspaceId} />
                    ) : (
                      'Booking requires a connected lesson calendar and saved hours.'
                    )}{' '}
                    <a href={studio ? '/business/calendar' : '/business/schedule'}>
                      {studio ? 'Calendar & booking' : 'My Schedule'}
                    </a>
                  </small>
                </>
              ) : (
                <small>Learner booking is unavailable for this workspace.</small>
              )}
            </>
          ) : (
            <form
              onSubmit={(ev) => {
                ev.preventDefault();
                if (!confirm) setConfirm(true);
                else if (accessAttested) void save({ action: 'grant', email, accessAttested });
              }}
            >
              <label>
                Approved sign-in email
                <input
                  required
                  disabled={busy}
                  autoComplete="off"
                  type="email"
                  maxLength={254}
                  value={email}
                  onChange={(ev) => {
                    setEmail(ev.target.value);
                    setConfirm(false);
                    setAccessAttested(false);
                  }}
                />
              </label>
              {confirm && (
                <>
                  <p>
                    This address will have access to the learner’s past lessons, transcripts,
                    materials and payments. No invitation will be sent.
                  </p>
                  <label className="sa-attestation">
                    <input
                      type="checkbox"
                      required
                      disabled={busy}
                      checked={accessAttested}
                      onChange={(ev) => setAccessAttested(ev.target.checked)}
                    />
                    I confirm that the learner is an adult or that their parent or guardian has
                    given permission for portal access.
                  </label>
                </>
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
        <BookingReviews
          path={buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-booking')}
        />
      )}
    </div>
  );
}

function BookingSetup({ workspaceId }: { workspaceId: string }) {
  const [message, setMessage] = useState('Checking booking settings…');
  useEffect(() => {
    const controller = new AbortController();
    const path = buildApiProxyPath(
      `/workspaces/${encodeURIComponent(workspaceId)}/calendar/learner-booking`,
    );
    apiClient
      .get<Policy>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (controller.signal.aborted) return;
        if (!data.connectionId) setMessage('Connect Google and select a lesson calendar.');
        else if (data.conflictSelectionNeedsReview && data.conflictIds.length)
          setMessage('Review the calendars that block booking and save again.');
        else if (!data.version)
          setMessage('Add weekly hours or open a specific date and save booking settings.');
        else if (!hasBookingHours(data.rules, dateInputInTimezone(new Date(), data.timezone)))
          setMessage('No open hours. Add weekly hours or open a specific date.');
        else setMessage('Lesson calendar connected and hours saved.');
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage('Could not check booking settings.');
      });
    return () => controller.abort();
  }, [workspaceId]);
  return <span role="status">{message}</span>;
}

function BookingReviews({ path }: { path: string }) {
  const [data, set] = useState<Reviews>();
  const [error, fail] = useState('');
  const [saving, busy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    apiClient
      .get<Reviews>(path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted && data?.reviews) set(data);
      })
      .catch((e) => {
        if (!controller.signal.aborted && ![404, 403].includes(e?.response?.status))
          fail('Could not load requests for this learner.');
      });
    return () => controller.abort();
  }, [path]);
  if (!data) return error ? <p role="alert">{error}</p> : null;
  const fmt = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: data.timezone,
  });
  async function handled(id: string) {
    busy(true);
    fail('');
    try {
      set((await apiClient.post<Reviews>(path, { handled: id })).data);
    } catch {
      fail('Could not confirm this request was marked handled. Refresh before retrying.');
    } finally {
      busy(false);
    }
  }
  return (
    <>
      {data.reviews.map((item) => (
        <section className="sa-review" key={item.id}>
          <strong>
            Late {item.action === 'move' ? 'move request' : 'cancellation request'} ·{' '}
            {fmt.format(new Date(item.originalStart))} ({data.timezone})
          </strong>
          <p>
            {item.startsAt
              ? 'Requested time: ' + fmt.format(new Date(item.startsAt)) + '.'
              : data.lateCharge
                ? 'Recommendation: charge one lesson.'
                : 'Recommendation: waive the charge.'}{' '}
            The request hasn’t changed the lesson or balance.
          </p>
          <small>
            Update Schedule or Billing separately. Marking this handled only clears the request.
          </small>
          <button type="button" disabled={saving} onClick={() => void handled(item.id)}>
            Mark handled
          </button>
        </section>
      ))}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
