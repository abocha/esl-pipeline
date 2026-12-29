import { useEffect, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';

import { LearnerHandout } from '@esl-pipeline/learner-handout';
import '@esl-pipeline/learner-handout/handout.css';
import '@esl-pipeline/learner-handout/handout-interactions.js';

import { publishedPage } from './assignment-bridge';
import { studentName, tellGuest } from './calendar';
import { signIn } from './learner-api';
import { uploadSample } from './sample-files';
import {
  addEffect,
  googleCalendarName,
  loadOffline,
  localDate,
  type OfflineEvent,
  type OfflineState,
  TUTOR_GOOGLE_EMAIL,
  withOffline,
  zonedInstant,
} from './state';
import './sandbox.css';

const localPath = (value: string | null, fallback: string) =>
  value?.startsWith('/') && !value.startsWith('//') ? value : fallback;
const go = (path: string) => window.location.assign(path);

/** Local stand-ins for the pages the product opens on other sites. */
export function SandboxPages() {
  const { pathname } = useLocation();
  const worksheet = /^\/sandbox\/worksheet\/([^/]+)$/.exec(pathname)?.[1];
  if (worksheet) return <Worksheet jobId={decodeURIComponent(worksheet)} />;
  if (pathname === '/sandbox/google-consent') return <CalendarConsent />;
  if (pathname === '/sandbox/google-calendar') return <GoogleCalendar />;
  if (pathname === '/sandbox/google-sign-in' || pathname === '/api/student/auth/google')
    return <LearnerGoogleSignIn />;
  return (
    <main className="offline-page">
      <h1>No such sandbox page</h1>
      <a href="/">Open the tutor app</a>
    </main>
  );
}

function CalendarConsent() {
  const [params] = useSearchParams();
  const back = localPath(params.get('returnTo'), '/calendar/connection-result');
  async function allow() {
    await withOffline((state) => {
      state.calendar.googleEmail = TUTOR_GOOGLE_EMAIL;
      addEffect(state, 'google', 'Calendar access allowed');
    });
    go(back);
  }
  return (
    <main className="offline-page">
      <small>Simulated Google</small>
      <h1>ESL Pipeline wants to use your calendar</h1>
      <p>{TUTOR_GOOGLE_EMAIL}</p>
      <ul>
        <li>See, create and change events</li>
        <li>See the list of your calendars</li>
      </ul>
      <div className="offline-actions">
        <button type="button" onClick={() => go(back)}>
          Cancel
        </button>
        <button type="button" className="offline-main" onClick={() => void allow()}>
          Allow
        </button>
      </div>
    </main>
  );
}

function LearnerGoogleSignIn() {
  const [state] = useState(loadOffline);
  async function choose(id: string | null) {
    const enrolled = await withOffline((current) => {
      const enrollment = current.enrollments.find((item) => item.id === id);
      if (enrollment) signIn(current, enrollment);
      return Boolean(enrollment);
    });
    go(enrolled ? '/portal' : '/portal?login=not-enrolled');
  }
  return (
    <main className="offline-page">
      <small>Simulated Google</small>
      <h1>Choose an account for the learner portal</h1>
      <div className="offline-list">
        {state.enrollments.map((item) => (
          <button type="button" key={item.id} onClick={() => void choose(item.id)}>
            <strong>{item.email}</strong>
            <span>{studentName(state, item.studentId)}</span>
          </button>
        ))}
        <button type="button" onClick={() => void choose(null)}>
          <strong>someone.else@example.test</strong>
          <span>No portal access</span>
        </button>
      </div>
      <a href="/portal">Cancel</a>
    </main>
  );
}

function GoogleCalendar() {
  const [params] = useSearchParams();
  const selected = params.get('event');
  const [state, setState] = useState(loadOffline);
  const change = async (edit: (next: OfflineState) => void) => {
    await withOffline(edit);
    setState(loadOffline());
  };
  const time = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: state.settings.timezone,
  });
  const events = state.calendar.events
    .filter((item) => item.id === selected || Date.parse(item.startsAt) > Date.now())
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  return (
    <main className="offline-page offline-page-wide">
      <small>Simulated Google</small>
      <h1>Google Calendar</h1>
      <p>
        Times are in {state.settings.timezone}. Edits here reach the app on its next sync: use Sync
        now, or wait about a minute.
      </p>
      <ul className="offline-events">
        {events.map((event) => (
          <li key={event.id} aria-current={event.id === selected || undefined}>
            <div>
              <strong>{event.title}</strong>
              <span>
                {time.format(new Date(event.startsAt))} · {event.durationMinutes} min ·{' '}
                {googleCalendarName(event.calendarId)}
                {event.cancelled ? ' · Deleted' : ''}
              </span>
            </div>
            {!event.cancelled && Date.parse(event.startsAt) > Date.now() && (
              <div className="offline-actions">
                <MoveEvent
                  key={event.startsAt}
                  event={event}
                  timezone={state.settings.timezone}
                  onMove={(startsAt) =>
                    void change((next) => {
                      const item = next.calendar.events.find((row) => row.id === event.id)!;
                      item.startsAt = startsAt;
                      if (item.guest) tellGuest(next, item);
                    })
                  }
                />
                <button
                  type="button"
                  onClick={() =>
                    void change((next) => {
                      const item = next.calendar.events.find((row) => row.id === event.id)!;
                      item.cancelled = true;
                      if (item.guest) tellGuest(next, item);
                    })
                  }
                >
                  Delete
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </main>
  );
}

/** Any start the tutor agreed with the learner, in the calendar's own time zone. */
function MoveEvent({
  event,
  timezone,
  onMove,
}: {
  event: OfflineEvent;
  timezone: string;
  onMove: (startsAt: string) => void;
}) {
  const start = Date.parse(event.startsAt);
  const time = new Intl.DateTimeFormat('en-GB', { timeStyle: 'short', timeZone: timezone });
  const [value, setValue] = useState(`${localDate(start, timezone)}T${time.format(start)}`);
  const [date = '', clock = ''] = value.split('T');
  const next = date && clock ? zonedInstant(date, clock.slice(0, 5), timezone) : Number.NaN;
  return (
    <>
      <input
        type="datetime-local"
        aria-label={`New start of ${event.title}`}
        value={value}
        onChange={(change) => setValue(change.target.value)}
      />
      <button
        type="button"
        disabled={!(next > Date.now()) || next === start}
        onClick={() => onMove(new Date(next).toISOString())}
      >
        Move
      </button>
    </>
  );
}

function Worksheet({ jobId }: { jobId: string }) {
  const [state] = useState(loadOffline);
  const job = state.jobs[jobId];
  const page = useRef<HTMLDivElement>(null);
  // Three notes stand in for the recorded text. The handout takes only http(s) media
  // addresses, so the generated sound goes into its player after it has rendered.
  useEffect(() => {
    const player = page.current?.querySelector('audio');
    if (!player) return;
    const sound = URL.createObjectURL(uploadSample('audio'));
    player.src = sound;
    return () => URL.revokeObjectURL(sound);
  }, []);
  if (job?.state !== 'succeeded')
    return (
      <main className="offline-page">
        <h1>Student page unavailable</h1>
        <p>This homework is not published in this browser.</p>
      </main>
    );
  const assignment = publishedPage(state, job);
  return (
    <div ref={page}>
      <LearnerHandout assignment={assignment} media={{ studyTextAudioUrl: '/sandbox/study.wav' }} />
    </div>
  );
}
