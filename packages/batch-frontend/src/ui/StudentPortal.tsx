import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import './StudentPortal.css';

type Lesson = {
  id: string;
  startsAt: string;
  durationMinutes: number;
  status: 'scheduled' | 'completed' | 'canceled' | 'no_show';
  homework: string[];
};
type Home = {
  lessons: Lesson[];
  balance: number;
  payments: { date: string; amountMinor: number; currency: string }[];
};

function Transcript({ id, en }: { id: string; en: boolean }) {
  const [text, setText] = useState<string | null>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      const response = await fetch('/api/student/lessons/' + id + '/transcript', {
        signal: abort.signal,
        cache: 'no-store',
      });
      if (response.status === 401 || response.status === 404) {
        window.location.replace('/portal');
        return;
      }
      if (!response.ok) throw Error();
      const data = (await response.json()) as { text: string | null };
      if (!abort.signal.aborted) setText(data.text);
    }
    load().catch(() => {
      if (!abort.signal.aborted) setError(true);
    });
    return () => abort.abort();
  }, [id]);
  if (error)
    return (
      <p role="alert">
        {en ? 'Could not load the transcript.' : 'Не удалось загрузить расшифровку.'}
      </p>
    );
  return (
    <section>
      <h2>{en ? 'Transcript' : 'Расшифровка'}</h2>
      {text === undefined ? (
        <p role="status">{en ? 'Loading…' : 'Загрузка…'}</p>
      ) : text === null ? (
        <p>{en ? 'No transcript available.' : 'Расшифровка недоступна.'}</p>
      ) : (
        <p className="sp-text">{text}</p>
      )}
    </section>
  );
}

export function StudentPortal() {
  const { lessonId } = useParams();
  const [state, setState] = useState<Home | 'loading' | 'signed-out' | 'error'>('loading');
  const [en, setEn] = useState(() => localStorage.getItem('portal-language') === 'en');
  const [day, setDay] = useState('');
  const [logoutError, setLogoutError] = useState(false);
  const locale = en ? 'en-GB' : 'ru-RU';
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = Intl.supportedValuesOf('timeZone');
  const [zone, setZone] = useState(() => {
    const saved = localStorage.getItem('portal-zone');
    return saved && zones.includes(saved) ? saved : '';
  });
  const timeZone = zone || device;
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone });
  const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone });
  const label = (l: Lesson) => date.format(new Date(l.startsAt));
  const copy = (ru: string, english: string) => (en ? english : ru);
  const statuses = {
    scheduled: copy('По расписанию', 'Scheduled'),
    completed: copy('Проведён', 'Completed'),
    canceled: copy('Отменён', 'Cancelled'),
    no_show: copy('Пропущен', 'Missed'),
  };
  const tabs = {
    home: copy('Главная', 'Home'),
    schedule: copy('Расписание', 'Schedule'),
    history: copy('История', 'History'),
    homework: copy('Домашние задания', 'Homework'),
    payments: copy('Оплаты', 'Payments'),
  };
  const query = new URLSearchParams(window.location.search);
  const tab = query.get('tab') || 'home';
  const view = Object.hasOwn(tabs, tab) ? (tab as keyof typeof tabs) : 'home';
  const title = tabs[view];
  useEffect(() => {
    document.title = title + ' · ESL Pipeline';
    document.documentElement.lang = en ? 'en' : 'ru';
  }, [en, title]);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      const response = await fetch('/api/student/home', {
        signal: abort.signal,
        cache: 'no-store',
      });
      if (response.status === 401) {
        setState('signed-out');
        return;
      }
      if (!response.ok) throw Error();
      const home = (await response.json()) as Home;
      if (!abort.signal.aborted) setState(home);
    }
    load().catch(() => {
      if (!abort.signal.aborted) setState('error');
    });
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener('pageshow', restore);
    return () => {
      abort.abort();
      window.removeEventListener('pageshow', restore);
    };
  }, []);
  async function logout() {
    try {
      const response = await fetch('/api/student/logout', { method: 'POST' });
      if (!response.ok) throw Error();
      window.location.replace('/portal');
    } catch {
      setLogoutError(true);
    }
  }
  function sheets(l: Lesson) {
    return l.homework.map((url, i) => (
      <a key={url} href={url} className="sp-sheet" target="_blank" rel="noreferrer">
        {copy('Открыть задание', 'Open worksheet')}
        {l.homework.length > 1 ? ' ' + (i + 1) : ''} ↗
      </a>
    ));
  }
  function list(items: Lesson[], showSheets = false) {
    if (!items.length) return <p>{copy('Нет записей', 'No entries')}</p>;
    return (
      <ul>
        {items.map((l) => (
          <li key={l.id}>
            <div>
              <a className="sp-lesson" href={'/portal/lessons/' + l.id}>
                <time dateTime={l.startsAt}>{label(l)}</time>
              </a>
              <small>
                {statuses[l.status]} · {l.durationMinutes} {copy('мин', 'min')}
              </small>
            </div>
            {showSheets ? (
              sheets(l)
            ) : l.homework.length > 0 ? (
              <span className="sp-tag">{copy('Есть задание', 'Homework')}</span>
            ) : null}
          </li>
        ))}
      </ul>
    );
  }
  function content(home: Home) {
    const now = Date.now();
    const past = home.lessons.filter((l) => Date.parse(l.startsAt) <= now);
    const future = home.lessons.filter((l) => Date.parse(l.startsAt) > now).reverse();
    const next = future.find((l) => l.status === 'scheduled');
    const homework = home.lessons.filter((l) => l.homework.length > 0);
    if (lessonId) {
      const l = home.lessons.find((item) => item.id === lessonId);
      if (!l) return <p role="alert">{copy('Урок недоступен.', 'Lesson unavailable.')}</p>;
      return (
        <>
          <h1>{label(l)}</h1>
          <p>
            {statuses[l.status]} · {l.durationMinutes} {copy('мин', 'min')} · {timeZone}
          </p>
          {l.homework.length > 0 && (
            <section>
              <h2>{tabs.homework}</h2>
              {sheets(l)}
            </section>
          )}
          {past.includes(l) && <Transcript key={l.id} id={l.id} en={en} />}
        </>
      );
    }
    switch (view) {
      case 'home':
        return (
          <>
            <section className="sp-next">
              <h1>{copy('Следующий урок', 'Next lesson')}</h1>
              {next ? (
                <>
                  <a className="sp-date" href={'/portal/lessons/' + next.id}>
                    {label(next)}
                  </a>
                  <p>
                    {next.durationMinutes} {copy('мин', 'min')} · {timeZone}
                  </p>
                </>
              ) : (
                <p>{copy('Пока нет запланированных уроков.', 'No upcoming lessons.')}</p>
              )}
            </section>
            <section>
              <h2>{copy('Последнее задание', 'Latest homework')}</h2>
              {list(homework.slice(0, 1), true)}
            </section>
            <section>
              <h2>{copy('Недавние уроки', 'Recent lessons')}</h2>
              {list(past.slice(0, 3))}
            </section>
          </>
        );
      case 'history':
        return (
          <>
            <h1>{tabs.history}</h1>
            <label>
              {copy('Дата урока', 'Lesson date')}{' '}
              <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
            </label>
            {list(past.filter((l) => !day || dayKey.format(new Date(l.startsAt)) === day))}
          </>
        );
      case 'schedule':
        return (
          <>
            <h1>{tabs.schedule}</h1>
            {list(future)}
          </>
        );
      case 'homework':
        return (
          <>
            <h1>{tabs.homework}</h1>
            {list(homework, true)}
          </>
        );
      case 'payments':
        return (
          <>
            <h1>{tabs.payments}</h1>
            <p className="sp-balance">
              {copy('Остаток занятий', 'Lesson balance')} <strong>{home.balance}</strong>
            </p>
            <section>
              <h2>{copy('История оплат', 'Payment history')}</h2>
              {home.payments.length ? (
                <ul>
                  {home.payments.map((p, i) => (
                    <li key={p.date + i}>
                      <time dateTime={p.date}>
                        {new Intl.DateTimeFormat(locale, {
                          dateStyle: 'long',
                          timeZone: 'UTC',
                        }).format(new Date(p.date))}
                      </time>
                      <strong>
                        {new Intl.NumberFormat(locale, {
                          style: 'currency',
                          currency: p.currency,
                          currencyDisplay: 'code',
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2,
                        }).format(p.amountMinor / 100)}
                      </strong>
                    </li>
                  ))}
                </ul>
              ) : (
                <p>{copy('Оплат пока нет.', 'No recorded payments.')}</p>
              )}
            </section>
          </>
        );
    }
  }
  return (
    <main className="student-portal">
      <header>
        <a href="/portal">ESL Pipeline</a>
        <button
          onClick={() => {
            localStorage.setItem('portal-language', en ? 'ru' : 'en');
            setEn(!en);
          }}
        >
          {en ? 'Русский' : 'English'}
        </button>
        {typeof state === 'object' && <button onClick={logout}>{copy('Выйти', 'Sign out')}</button>}
      </header>
      {logoutError && (
        <p role="alert">
          {copy('Не удалось выйти. Попробуйте снова.', 'Could not sign out. Try again.')}
        </p>
      )}
      {state === 'loading' && <p role="status">{copy('Загрузка…', 'Loading…')}</p>}
      {state === 'error' && (
        <p role="alert">
          {copy(
            'Не удалось открыть кабинет. Обновите страницу.',
            'Could not load your lessons. Refresh the page.',
          )}
        </p>
      )}
      {state === 'signed-out' && (
        <section className="sp-login">
          <h1>{copy('Мои уроки', 'My lessons')}</h1>
          {query.has('login') && (
            <p role="alert">
              {copy(
                'Не удалось войти. Проверьте, что преподаватель открыл доступ для этого аккаунта.',
                'Sign-in failed. Check that your teacher approved this account.',
              )}
            </p>
          )}
          <a className="sp-sheet" href="/api/student/auth/google">
            {copy('Войти через Google', 'Sign in with Google')}
          </a>
        </section>
      )}
      {typeof state === 'object' && (
        <>
          <nav>
            {Object.entries(tabs).map(([id, title]) => (
              <a
                key={id}
                href={'/portal?tab=' + id}
                aria-current={!lessonId && view === id ? 'page' : undefined}
              >
                {title}
              </a>
            ))}
          </nav>
          {content(state)}
          <footer>
            <label>
              {copy('Часовой пояс', 'Time zone')}{' '}
              <select
                value={zone}
                onChange={(e) => {
                  setZone(e.target.value);
                  localStorage.setItem('portal-zone', e.target.value);
                }}
              >
                <option value="">
                  {copy('Автоматически', 'Automatic')} · {device}
                </option>
                {zones.map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </select>
            </label>
          </footer>
        </>
      )}
    </main>
  );
}
