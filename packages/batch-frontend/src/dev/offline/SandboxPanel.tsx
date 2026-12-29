import { FlaskConical, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { studentName } from './calendar';
import { signIn } from './learner-api';
import {
  day,
  lessonEnds,
  loadOffline,
  OFFLINE_STORAGE_KEY,
  type OfflineFaults,
  type OfflineSeed,
  type OfflineState,
  resetOffline,
  withOffline,
} from './state';
import './sandbox.css';

function useOfflineState(): OfflineState {
  const [state, setState] = useState(loadOffline);
  useEffect(() => {
    const read = () => setState(loadOffline());
    const other = (event: StorageEvent) => {
      if (event.key === OFFLINE_STORAGE_KEY) read();
    };
    window.addEventListener('offline-sandbox-change', read);
    window.addEventListener('storage', other);
    return () => {
      window.removeEventListener('offline-sandbox-change', read);
      window.removeEventListener('storage', other);
    };
  }, []);
  return state;
}

const channels = { google: 'Google', email: 'Email', publish: 'Published', blocked: 'Stopped' };

/** Controls for everything around the product: role, time, Google, lost replies and reset. */
export function SandboxPanel() {
  const state = useOfflineState();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const portal = window.location.pathname.startsWith('/portal');
  // A learner's session ends after 8 hours, as in the product, so a time skip can sign them out.
  const learner =
    portal && state.session && state.session.expiresAt > Date.now()
      ? state.session.enrollmentId
      : null;
  const latest = state.effects[0];
  // Name what has just happened outside the app, without opening the panel over the screen.
  const [notice, setNotice] = useState<string | null>(null);
  const [seen, setSeen] = useState(latest?.id);
  if (latest && latest.id !== seen) {
    setSeen(latest.id);
    setNotice(`${channels[latest.channel]}: ${latest.summary}`);
  }
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const time = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: state.settings.timezone,
  });
  const nextEnd = state.lessons
    .filter((item) => item.status === 'scheduled')
    .map(lessonEnds)
    .filter((end) => end > Date.now())
    .sort((a, b) => a - b)[0];
  const skip = async (duration: number) => {
    await withOffline((next) => {
      next.clockOffset += duration;
    });
    window.location.reload();
  };
  const setFaults = (faults: Partial<OfflineFaults>) =>
    withOffline((next) => {
      Object.assign(next.faults, faults);
    });
  const openPortal = async (enrollmentId: string) => {
    await withOffline((next) => {
      signIn(
        next,
        next.enrollments.find((item) => item.id === enrollmentId)!,
      );
    });
    window.location.assign('/portal');
  };
  const reset = (seed: OfflineSeed) => {
    resetOffline(seed);
    window.location.assign(seed === 'new' ? '/students' : '/day');
  };

  return (
    <aside className="offline-panel" aria-label="Offline sandbox">
      {open ? (
        <div className="offline-sheet">
          <header>
            <strong>Offline sandbox</strong>
            <button type="button" aria-label="Close sandbox panel" onClick={() => setOpen(false)}>
              <X size={18} aria-hidden="true" />
            </button>
          </header>
          <section>
            <h2>Open as</h2>
            <div className="offline-actions">
              <button
                type="button"
                aria-pressed={!portal}
                onClick={() => window.location.assign('/day')}
              >
                Tutor
              </button>
              {state.enrollments.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-pressed={learner === item.id}
                  onClick={() => void openPortal(item.id)}
                >
                  {studentName(state, item.studentId)}, learner
                </button>
              ))}
              <button
                type="button"
                aria-pressed={portal && !learner}
                onClick={() =>
                  void withOffline((next) => {
                    next.session = null;
                  }).then(() => window.location.assign('/portal'))
                }
              >
                Learner sign-in
              </button>
            </div>
          </section>
          <section>
            <h2>Time · {time.format(new Date())}</h2>
            <div className="offline-actions">
              <button type="button" onClick={() => void skip(day / 2)}>
                +12 hours
              </button>
              <button type="button" onClick={() => void skip(day)}>
                +1 day
              </button>
              <button type="button" onClick={() => void skip(7 * day)}>
                +1 week
              </button>
              <button
                type="button"
                disabled={!nextEnd}
                onClick={() => void skip(nextEnd! - Date.now() + 60_000)}
              >
                To the end of the next lesson
              </button>
            </div>
          </section>
          <section>
            <h2>Problems to rehearse</h2>
            <label>
              Google Calendar
              <select
                value={state.faults.google}
                onChange={(event) =>
                  void setFaults({ google: event.target.value as OfflineFaults['google'] })
                }
              >
                <option value="ok">Works</option>
                <option value="down">Does not answer</option>
                <option value="refuse">Refuses changes</option>
              </select>
            </label>
            <label>
              Calendars in the account
              <select
                value={state.faults.calendars ?? 'few'}
                onChange={(event) =>
                  void setFaults({ calendars: event.target.value as OfflineFaults['calendars'] })
                }
              >
                <option value="one">1</option>
                <option value="few">3</option>
                <option value="many">14</option>
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                checked={state.faults.bookingDisabled ?? false}
                onChange={(event) => void setFaults({ bookingDisabled: event.target.checked })}
              />
              Disable learner booking (reload to see changes)
            </label>
            <label>
              <input
                type="checkbox"
                checked={state.faults.loseNextReply}
                onChange={(event) => void setFaults({ loseNextReply: event.target.checked })}
              />
              Lose the reply to the next change
            </label>
            <label>
              <input
                type="checkbox"
                checked={Boolean(state.faults.takeNextSlot)}
                onChange={(event) => void setFaults({ takeNextSlot: event.target.checked })}
              />
              Next time a learner picks is taken in Google first
            </label>
            <label>
              <input
                type="checkbox"
                checked={state.faults.slow}
                onChange={(event) => void setFaults({ slow: event.target.checked })}
              />
              Slow connection
            </label>
            <label>
              First lesson
              <select
                value={state.faults.analysis}
                onChange={(event) =>
                  void setFaults({ analysis: event.target.value as OfflineFaults['analysis'] })
                }
              >
                <option value="ok">Fills profile (simulated)</option>
                <option value="nothing_new">Nothing for typed profile</option>
                <option value="fail">Analysis fails</option>
                <option value="never">Analysis never answers</option>
              </select>
            </label>
          </section>
          <section>
            <h2>Files</h2>
            <label>
              <input
                type="checkbox"
                checked={state.faults.sampleFiles}
                onChange={(event) => void setFaults({ sampleFiles: event.target.checked })}
              />
              Use a sample file instead of choosing one
            </label>
          </section>
          <section>
            <h2>What would have left the app</h2>
            {state.effects.length ? (
              <ol className="offline-effects">
                {state.effects.slice(0, 20).map((item) => (
                  <li key={item.id}>
                    <small>{channels[item.channel]}</small> {item.summary}
                    {item.detail && <span>{item.detail}</span>}
                  </li>
                ))}
              </ol>
            ) : (
              <p>Nothing yet.</p>
            )}
            <a href="/sandbox/google-calendar" target="_blank" rel="noreferrer">
              Open simulated Google Calendar
            </a>
          </section>
          <section>
            <h2>Start again</h2>
            {confirming ? (
              <div className="offline-actions">
                <button type="button" onClick={() => reset('working')}>
                  With two learners
                </button>
                <button type="button" onClick={() => reset('new')}>
                  As a new tutor
                </button>
                <button type="button" onClick={() => setConfirming(false)}>
                  Keep this data
                </button>
              </div>
            ) : (
              <button type="button" onClick={() => setConfirming(true)}>
                Reset…
              </button>
            )}
          </section>
        </div>
      ) : (
        <>
          {notice && (
            <p className="offline-notice" role="status">
              {notice}
            </p>
          )}
          <button
            type="button"
            className="offline-toggle"
            aria-label="Sandbox"
            title="Sandbox: role, time, problems, reset"
            onClick={() => setOpen(true)}
          >
            <FlaskConical size={20} aria-hidden="true" />
          </button>
        </>
      )}
    </aside>
  );
}
