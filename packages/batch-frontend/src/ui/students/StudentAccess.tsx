import { useEffect, useState } from 'react';

import apiClient, { buildApiProxyPath } from '../../utils/api-client';
import { copyTextToClipboard } from '../../utils/clipboard';
import './StudentAccess.css';

const portalAddress = 'https://learner.eslpipeline.com/portal';

type Access = {
  enrollment: { id: string; email: string; verified: boolean; booking: boolean } | null;
  bookingAvailable: boolean;
};
type Reviews = {
  lateCharge: boolean;
  timezone: string;
  reviews: { id: string; action: string; startsAt: string | null; originalStart: string }[];
};
export function StudentAccess({ studentId }: { studentId: string }) {
  const path = buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-access');
  const [access, set] = useState<Access>(),
    [email, setEmail] = useState(''),
    [confirm, setConfirm] = useState(false),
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
    } catch (e) {
      fail(
        'action' in body &&
          body.action === 'grant' &&
          (e as { response?: { status?: number } })?.response?.status === 409
          ? 'Access was not opened. One address opens one learner’s portal, and this one may already be in use. Enter another address, or refresh the page to check.'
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
              <p>No invitation is sent. Ask your learner to sign in with this address at:</p>
              <div className="sa-row">
                <strong>{portalAddress}</strong>
                <button
                  type="button"
                  onClick={() => void copyTextToClipboard(portalAddress).then(setCopied)}
                >
                  {copied ? 'Copied' : 'Copy link'}
                </button>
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
        <BookingReviews
          path={buildApiProxyPath('/students/' + encodeURIComponent(studentId) + '/portal-booking')}
        />
      )}
    </div>
  );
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
            {fmt.format(new Date(item.originalStart))}
          </strong>
          <p>
            {item.startsAt
              ? 'Requested time: ' + fmt.format(new Date(item.startsAt))
              : data.lateCharge
                ? 'Recommendation: charge one lesson.'
                : 'Recommendation: waive the charge.'}{' '}
            Nothing has been moved or charged.
          </p>
          <small>Agree the change and update Schedule or Billing separately.</small>
          <button type="button" disabled={saving} onClick={() => void handled(item.id)}>
            Mark handled
          </button>
        </section>
      ))}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
