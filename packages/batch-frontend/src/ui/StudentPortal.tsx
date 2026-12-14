import { useEffect, useState } from 'react';
import './StudentPortal.css';

type Lesson = { startsAt: string; timezone: string };
type Home = {
  upcoming: (Lesson & { title: string | null; durationMinutes: number })[];
  homework: (Lesson & { url: string })[];
};

function date(lesson: Lesson, includeTime: boolean) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    ...(includeTime ? { timeStyle: 'short' as const } : {}),
    timeZone: lesson.timezone,
  }).format(new Date(lesson.startsAt));
}

export function StudentPortal() {
  const [state, setState] = useState<Home | 'signed-out' | 'error' | 'loading'>('loading');
  const [logoutError, setLogoutError] = useState(false);
  const loginError = new URLSearchParams(window.location.search).get('login');

  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      try {
        const response = await fetch('/api/student/home', { signal: abort.signal });
        if (!abort.signal.aborted) {
          if (response.status === 401) setState('signed-out');
          else if (response.ok) setState((await response.json()) as Home);
          else setState('error');
        }
      } catch {
        if (!abort.signal.aborted) setState('error');
      }
    }
    void load();
    return () => abort.abort();
  }, []);

  async function logout() {
    setLogoutError(false);
    try {
      const response = await fetch('/api/student/logout', { method: 'POST' });
      if (!response.ok) throw new Error();
      window.location.replace('/portal');
    } catch {
      setLogoutError(true);
    }
  }

  return (
    <main className="student-portal">
      <header>
        <p>ESL Pipeline</p>
        <h1>My lessons</h1>
      </header>
      {state === 'loading' && <p role="status">Loading…</p>}
      {state === 'error' && <p role="alert">The student portal is unavailable right now.</p>}
      {state === 'signed-out' && (
        <section aria-label="Sign in">
          {loginError && (
            <p role="alert">
              {loginError === 'not-enrolled'
                ? 'This Google account is not linked to a student. Check with your teacher.'
                : 'Sign-in did not finish. Try again.'}
            </p>
          )}
          <a className="student-portal-button" href="/api/student/auth/google">
            Sign in with Google
          </a>
        </section>
      )}
      {typeof state === 'object' && (
        <>
          <button type="button" className="student-portal-button" onClick={() => void logout()}>
            Sign out
          </button>
          {logoutError && <p role="alert">Could not sign out. Try again.</p>}
          <section>
            <h2>Upcoming lessons</h2>
            {state.upcoming.length ? (
              <ul>
                {state.upcoming.map((lesson, i) => (
                  <li key={lesson.startsAt + i}>
                    <strong>{lesson.title ?? 'English lesson'}</strong>
                    <div>
                      <time dateTime={lesson.startsAt}>{date(lesson, true)}</time> ·{' '}
                      {lesson.timezone} · {lesson.durationMinutes} min
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p>No upcoming lessons yet.</p>
            )}
          </section>
          <section>
            <h2>Homework</h2>
            {state.homework.length ? (
              <ul>
                {state.homework.map((lesson) => (
                  <li key={lesson.url}>
                    <a href={lesson.url} rel="noreferrer">
                      Homework · {date(lesson, false)}
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p>No published homework yet.</p>
            )}
          </section>
        </>
      )}
    </main>
  );
}
