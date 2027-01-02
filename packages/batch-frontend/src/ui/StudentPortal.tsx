import {
  ArrowLeft,
  BookOpen,
  CalendarDays,
  ChartNoAxesColumn,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  House,
  LogOut,
  Settings,
  Wallet,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  Link,
  ScrollRestoration,
  useBlocker,
  useLoaderData,
  useLocation,
  useNavigate,
  useNavigation,
  useParams,
  useRevalidator,
  useSearchParams,
} from 'react-router-dom';

import { LearnerNoticeContentSettings } from './LearnerNoticeContentSettings';
import { PortalBooking } from './PortalBooking';
import { StudentAccount, StudentSignIn } from './PortalControls';
import { LessonMaterials, PortalMaterials } from './PortalMaterials';
import type { Home, Lesson, loadStudentPortal } from './studentPortalData';
import { TimeZoneSelect } from './TimeZoneSelect';
import { deviceZone } from './timeZone';
import { useBookingAttempt } from './useBookingAttempt';
import './StudentPortal.css';

function Transcript({ id, en }: { id: string; en: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  return (
    <section className="sp-transcript">
      <h2>
        <button
          aria-expanded={expanded}
          aria-controls="sp-transcript-text"
          onClick={() => setExpanded(!expanded)}
        >
          {en
            ? expanded
              ? 'Hide transcript'
              : 'Show transcript'
            : expanded
              ? 'Скрыть расшифровку'
              : 'Показать расшифровку'}
          <ChevronDown size={20} aria-hidden="true" />
        </button>
      </h2>
      <div id="sp-transcript-text" hidden={!expanded}>
        <TranscriptText
          key={attempt}
          id={id}
          en={en}
          expanded={expanded}
          retry={() => setAttempt(attempt + 1)}
        />
      </div>
    </section>
  );
}

// Start only on an authorized lesson. Keep the result in this mounted lesson,
// without rendering a potentially long transcript until the learner opens it.
function TranscriptText({
  id,
  en,
  expanded,
  retry,
}: {
  id: string;
  en: boolean;
  expanded: boolean;
  retry: () => void;
}) {
  const [text, setText] = useState<string | null>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    async function load() {
      const response = await fetch('/api/student/lessons/' + id + '/transcript', {
        signal: abort.signal,
        cache: 'no-store',
      });
      if (abort.signal.aborted) return;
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
  if (!expanded) return null;
  if (error)
    return (
      <div role="alert">
        {en ? 'Could not load the transcript.' : 'Не удалось загрузить расшифровку.'}
        <button className="sp-retry" onClick={retry}>
          {en ? 'Retry' : 'Повторить'}
        </button>
      </div>
    );
  if (text === undefined)
    return <p role="status">{en ? 'Loading transcript…' : 'Загружаем расшифровку…'}</p>;
  if (text === null) return <p>{en ? 'No transcript available.' : 'Расшифровка недоступна.'}</p>;
  return <p className="sp-text">{text}</p>;
}

const sectionIcons = {
  home: House,
  lessons: BookOpen,
  schedule: CalendarDays,
  materials: FolderOpen,
  payments: Wallet,
  progress: ChartNoAxesColumn,
  settings: Settings,
};
type Section = keyof typeof sectionIcons;
type SaveState = 'saving' | 'failed' | 'saved';
const secondarySections: Section[] = ['materials', 'payments', 'progress'];

const afterSignIn = 'portal-after-login';
/**
 * The screens notifications link to, rebuilt from checked parts so that nothing else is ever
 * followed after sign-in. The server still decides what a learner may see there.
 */
function linkedScreen(pathname: string, search: string) {
  const tab = new URLSearchParams(search).get('tab');
  const lesson = /^\/portal\/lessons\/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(
    pathname,
  );
  if (lesson) return `/portal/lessons/${lesson[1]}${tab === 'homework' ? '?tab=homework' : ''}`;
  return pathname === '/portal' &&
    tab &&
    ['schedule', 'payments', 'settings', 'homework'].includes(tab)
    ? '/portal?tab=' + tab
    : null;
}

// Keep bookmarks from the first pilot, including the homework-only view.
function portalSection(tab: string | null): Section {
  if (tab === 'history' || tab === 'homework') return 'lessons';
  return tab && Object.hasOwn(sectionIcons, tab) ? (tab as Section) : 'home';
}

function PortalNavigation({
  active,
  labels,
  en,
}: {
  active: Section;
  labels: Record<Section, string>;
  en: boolean;
}) {
  const { location } = useNavigation();
  const pending =
    location?.pathname === '/portal'
      ? portalSection(new URLSearchParams(location.search).get('tab'))
      : undefined;
  function link(id: Section) {
    const Icon = sectionIcons[id];
    return (
      <Link
        key={id}
        onClick={(event) => event.currentTarget.closest<HTMLElement>('[popover]')?.hidePopover?.()}
        to={id === 'home' ? '/portal' : '/portal?tab=' + id}
        data-pending={pending === id || undefined}
        aria-current={active === id ? 'page' : undefined}
      >
        <Icon size={20} aria-hidden="true" />
        {labels[id]}
      </Link>
    );
  }
  return (
    <nav aria-label={en ? 'Learner portal' : 'Кабинет ученика'}>
      {link('home')}
      {link('lessons')}
      {link('schedule')}
      <div className="sp-wide-links">{secondarySections.map(link)}</div>
      <button
        className="sp-more"
        popoverTarget="sp-more-links"
        data-active={secondarySections.includes(active)}
        data-pending={(pending && secondarySections.includes(pending)) || undefined}
      >
        <Ellipsis size={20} aria-hidden="true" />
        {en ? 'More' : 'Ещё'}
      </button>
      <div id="sp-more-links" popover="auto">
        {secondarySections.map(link)}
      </div>
      {link('settings')}
    </nav>
  );
}

export function StudentPortal() {
  const contentRef = useRef<HTMLDivElement>(null);
  const [reserved, setReserved] = useState(0);
  const [rechecking, setRechecking] = useState(false);
  const { lessonId } = useParams();
  const state = useLoaderData<typeof loadStudentPortal>();
  const booking = useBookingAttempt(state);
  // Every access check starts the booking screen afresh, so no calendar outlives a learner switch.
  const [load, setLoad] = useState({ state, count: 0 });
  if (load.state !== state) {
    setLoad({ state, count: load.count + 1 });
    setRechecking(false);
  }
  const location = useLocation();
  const navigation = useNavigation();
  const { revalidate, state: validation } = useRevalidator();
  const [en, setEn] = useState(() => localStorage.getItem('portal-language') === 'en');
  const [offline, setOffline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine === false : false,
  );
  const [logoutState, setLogoutState] = useState<'idle' | 'pending' | 'error'>('idle');
  const [noticeSave, setNoticeSave] = useState<SaveState>('saved');
  const [contentSave, setContentSave] = useState<SaveState>('saved');
  const [interrupted, setInterrupted] = useState(false);
  const saving = noticeSave === 'saving' || contentSave === 'saving';
  const saveFailed = noticeSave === 'failed' || contentSave === 'failed';
  const blocker = useBlocker(saving);
  useEffect(() => {
    if (blocker.state !== 'blocked' || saving) return;
    if (saveFailed || interrupted) blocker.reset();
    else blocker.proceed();
  }, [blocker, saving, saveFailed, interrupted]);
  useEffect(() => {
    if (!saving) return;
    setInterrupted(false);
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saving]);
  const busy =
    navigation.state === 'loading' || validation === 'loading' || logoutState === 'pending';
  // On returning to the tab, hide the screen until access is confirmed. A reload that follows the
  // learner's own request keeps it in place.
  const hidden = rechecking && validation === 'loading';
  const pendingPath = navigation.location?.pathname;
  const locale = en ? 'en-GB' : 'ru-RU';
  const [zones] = useState(() => Intl.supportedValuesOf('timeZone'));
  const [zone, setZone] = useState(() => {
    const saved = localStorage.getItem('portal-zone');
    return saved && zones.includes(saved) ? saved : '';
  });
  const timeZone = zone || deviceZone();
  function changeZone(next: string) {
    setZone(next);
    localStorage.setItem('portal-zone', next);
  }
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short', timeZone });
  const dayKey = new Intl.DateTimeFormat('sv-SE', { timeZone });
  const label = (l: Lesson) => date.format(new Date(l.startsAt));
  const copy = (ru: string, english: string) => (en ? english : ru);
  // A lesson stays scheduled until the tutor closes it, which can be days after it took place.
  function statusOf(l: Lesson) {
    const start = Date.parse(l.startsAt);
    if (l.status !== 'scheduled' || start > Date.now()) return statuses[l.status];
    return start + l.durationMinutes * 60_000 > Date.now()
      ? copy('Идёт сейчас', 'In progress')
      : copy('Прошёл', 'Ended');
  }
  const statuses = {
    scheduled: copy('По расписанию', 'Scheduled'),
    completed: copy('Проведён', 'Completed'),
    canceled: copy('Отменён', 'Cancelled'),
    no_show: copy('Пропущен', 'Missed'),
  };
  const tabs = {
    home: copy('Главная', 'Home'),
    lessons: copy('Уроки', 'Lessons'),
    schedule: copy('Расписание', 'Schedule'),
    materials: copy('Материалы', 'Materials'),
    payments: copy('Оплаты', 'Payments'),
    progress: copy('Прогресс', 'Progress'),
    settings: copy('Настройки', 'Settings'),
  };
  const [query, setQuery] = useSearchParams();
  const navigate = useNavigate();
  const day = query.get('day') ?? '';
  const tab = query.get('tab') || 'home';
  const view = portalSection(tab);
  useEffect(() => {
    if (view !== 'settings') setInterrupted(false);
  }, [view]);
  useEffect(() => {
    // Every way of signing in comes back to plain /portal, so keep the link that was opened.
    if (state === 'signed-out') {
      const opened = linkedScreen(location.pathname, location.search);
      if (opened) sessionStorage.setItem(afterSignIn, opened);
      return;
    }
    if (typeof state !== 'object') return;
    const wanted = sessionStorage.getItem(afterSignIn);
    if (!wanted) return;
    sessionStorage.removeItem(afterSignIn);
    // A link opened by someone already signed in wins over an older one.
    if (location.pathname !== '/portal' || location.search) return;
    const [path = '', search = ''] = wanted.split('?');
    const target = linkedScreen(path, search);
    if (target) navigate(target, { replace: true });
  }, [state, location.pathname, location.search, navigate]);
  const onlyHomework = tab === 'homework';
  function filterLessons(date: string, withHomework: boolean) {
    setQuery(
      { tab: withHomework ? 'homework' : 'lessons', ...(date && { day: date }) },
      { replace: true, preventScrollReset: true },
    );
  }
  const lessonFilters =
    view === 'lessons'
      ? '?' +
        new URLSearchParams({ tab: onlyHomework ? 'homework' : 'lessons', ...(day && { day }) })
      : '';
  const currentLesson =
    typeof state === 'object' && lessonId
      ? state.lessons.find((l) => l.id === lessonId)
      : undefined;
  const active: Section = lessonId
    ? !lessonFilters && currentLesson && Date.parse(currentLesson.startsAt) > Date.now()
      ? 'schedule'
      : 'lessons'
    : view;
  const title = lessonId ? copy('Урок', 'Lesson') : tabs[view];
  const soon = copy('Скоро', 'Coming soon');
  function changeLanguage(english: boolean) {
    localStorage.setItem('portal-language', english ? 'en' : 'ru');
    setEn(english);
  }
  useEffect(() => {
    document.title = title + ' · ESL Pipeline';
    document.documentElement.lang = en ? 'en' : 'ru';
  }, [en, title]);
  useEffect(() => {
    const handleOffline = () => setOffline(true);
    const handleOnline = () => {
      setOffline(false);
      if (state === 'error') void revalidate();
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [state, revalidate]);
  useEffect(() => {
    // Recheck a restored tab, including sign-out or a profile change in another tab.
    const check = () => {
      if (document.visibilityState === 'visible') {
        if (noticeSave !== 'saved' || contentSave !== 'saved') {
          setInterrupted(true);
          setNoticeSave('failed');
          setContentSave('saved');
        }
        setReserved(contentRef.current?.offsetHeight ?? 0);
        setRechecking(true);
        void revalidate();
      }
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', restore);
    return () => {
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', restore);
    };
  }, [revalidate, noticeSave, contentSave]);
  async function logout() {
    setLogoutState('pending');
    try {
      const response = await fetch('/api/student/logout', { method: 'POST' });
      if (!response.ok) throw Error();
      window.location.replace('/portal');
    } catch {
      setLogoutState('error');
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
  function list(items: Lesson[]) {
    if (!items.length)
      return (
        <p className="sp-empty">
          {day
            ? copy(
                'В этот день уроков по выбранному фильтру нет.',
                'No matching lessons on this date.',
              )
            : onlyHomework
              ? copy('Опубликованных заданий пока нет.', 'No published homework yet.')
              : copy('Уроков пока нет.', 'No lessons yet.')}
        </p>
      );
    return (
      <ul>
        {items.map((l) => (
          <li key={l.id}>
            <div>
              <Link
                className="sp-lesson"
                data-pending={pendingPath === `/portal/lessons/${l.id}` || undefined}
                to={`/portal/lessons/${l.id}${lessonFilters}`}
              >
                <time dateTime={l.startsAt}>{label(l)}</time>
              </Link>
              <small>
                {statusOf(l)} · {l.durationMinutes} {copy('мин', 'min')}
              </small>
            </div>
            {sheets(l)}
          </li>
        ))}
      </ul>
    );
  }
  function content(home: Home) {
    const now = Date.now();
    const upcoming = () => home.lessons.filter((l) => Date.parse(l.startsAt) > now).reverse();
    if (lessonId) {
      const l = currentLesson;
      if (!l) return <p role="alert">{copy('Урок недоступен.', 'Lesson unavailable.')}</p>;
      return (
        <>
          <Link
            className="sp-back"
            to={lessonFilters ? '/portal' + lessonFilters : '/portal?tab=' + active}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            {tabs[active]}
          </Link>
          <h1>{label(l)}</h1>
          <p>
            {statusOf(l)} · {l.durationMinutes} {copy('мин', 'min')} · {timeZone}
          </p>
          {l.homework.length > 0 && (
            <section>
              <h2>{copy('Домашнее задание', 'Homework')}</h2>
              {sheets(l)}
            </section>
          )}
          <LessonMaterials
            timeZone={timeZone}
            items={home.materials ?? []}
            en={en}
            lessonId={l.id}
          />
          {Date.parse(l.startsAt) <= now && <Transcript key={l.id} id={l.id} en={en} />}
        </>
      );
    }
    switch (view) {
      case 'home': {
        const past = home.lessons.filter((l) => Date.parse(l.startsAt) <= now);
        const next = upcoming().find((l) => l.status === 'scheduled');
        const latest = home.lessons.find((l) => l.homework.length > 0);
        const recent = past.filter((l) => l !== latest).slice(0, 3);
        return (
          <>
            <section className="sp-next">
              <div className="sp-section-heading">
                <h1>{copy('Следующий урок', 'Next lesson')}</h1>
                <Link to="/portal?tab=schedule">
                  {tabs.schedule}
                  <ChevronRight size={16} aria-hidden="true" />
                </Link>
              </div>
              {next ? (
                <>
                  <Link
                    className="sp-date"
                    data-pending={pendingPath === `/portal/lessons/${next.id}` || undefined}
                    to={'/portal/lessons/' + next.id}
                  >
                    {label(next)}
                  </Link>
                  <p>
                    {next.durationMinutes} {copy('мин', 'min')} · {timeZone}
                  </p>
                </>
              ) : (
                <p>{copy('Пока нет запланированных уроков.', 'No upcoming lessons.')}</p>
              )}
            </section>
            {latest && (
              <section>
                <div className="sp-section-heading">
                  <h2>{copy('Последнее задание', 'Latest homework')}</h2>
                  <Link to="/portal?tab=homework">
                    {copy('Все задания', 'All homework')}{' '}
                    <ChevronRight size={16} aria-hidden="true" />
                  </Link>
                </div>
                {list([latest])}
              </section>
            )}
            {recent.length > 0 && (
              <section>
                <div className="sp-section-heading">
                  <h2>{copy('Недавние уроки', 'Recent lessons')}</h2>
                  <Link to="/portal?tab=lessons">
                    {copy('Все уроки', 'All lessons')} <ChevronRight size={16} aria-hidden="true" />
                  </Link>
                </div>
                {list(recent)}
              </section>
            )}
          </>
        );
      }
      case 'lessons': {
        const lessons = onlyHomework
          ? home.lessons.filter((l) => l.homework.length > 0)
          : home.lessons.filter((l) => Date.parse(l.startsAt) <= now || l.homework.length > 0);
        return (
          <>
            <h1>{copy('Уроки и домашние задания', 'Lessons and homework')}</h1>
            <section>
              <div className="sp-filters">
                <label>
                  {copy('Дата урока', 'Lesson date')}
                  <input
                    type="date"
                    value={day}
                    onChange={(e) => filterLessons(e.target.value, onlyHomework)}
                  />
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={onlyHomework}
                    onChange={(e) => filterLessons(day, e.target.checked)}
                  />
                  {copy('Только с заданием', 'With homework only')}
                </label>
              </div>
              {day && (
                <button className="sp-clear" onClick={() => filterLessons('', onlyHomework)}>
                  {copy('Сбросить дату', 'Clear date')}
                </button>
              )}
              {list(lessons.filter((l) => !day || dayKey.format(new Date(l.startsAt)) === day))}
            </section>
          </>
        );
      }
      case 'schedule':
        return (
          <>
            <h1>{tabs.schedule}</h1>
            <PortalBooking
              key={`${location.key} ${load.count}`}
              booking={booking}
              en={en}
              zone={timeZone}
              zoneChoice={zone}
              onZone={changeZone}
              status={statusOf}
              sheets={sheets}
            />
          </>
        );
      case 'materials':
        return <PortalMaterials timeZone={timeZone} home={home} en={en} label={label} />;
      case 'progress':
        return (
          <>
            <h1>{tabs.progress}</h1>
            <section className="sp-planned">
              <h2>{soon}</h2>
            </section>
          </>
        );
      case 'settings':
        return (
          <>
            <h1>{tabs.settings}</h1>
            <section className="sp-preferences">
              <label>
                {copy('Язык интерфейса', 'Portal language')}
                <select
                  value={en ? 'en' : 'ru'}
                  onChange={(e) => changeLanguage(e.target.value === 'en')}
                >
                  <option value="ru">Русский</option>
                  <option value="en">English</option>
                </select>
              </label>
              <label>
                {copy('Часовой пояс в кабинете', 'Portal time zone')}
                <TimeZoneSelect en={en} value={zone} onChange={changeZone} />
              </label>
              <small>
                {copy(
                  'Эти настройки сохраняются в этом браузере.',
                  'These preferences are saved in this browser.',
                )}
              </small>
            </section>
            {interrupted && (
              <p role="alert">
                {copy(
                  'Сохранение прервано. Проверьте настройки уведомлений.',
                  'Saving was interrupted. Check your notification settings.',
                )}
              </p>
            )}
            <StudentAccount
              key={`${location.key} ${load.count}`}
              en={en}
              leaving={busy || blocker.state === 'proceeding'}
              onSaveState={setNoticeSave}
            />
            <LearnerNoticeContentSettings
              key={`content ${location.key} ${load.count}`}
              en={en}
              leaving={busy || blocker.state === 'proceeding'}
              onSaveState={setContentSave}
            />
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
      <ScrollRestoration />
      <header>
        <Link to="/portal">ESL Pipeline</Link>
        {typeof state === 'object' ? (
          <button onClick={logout} disabled={logoutState === 'pending' || saving}>
            <LogOut size={17} aria-hidden="true" />
            {logoutState === 'pending'
              ? copy('Выходим…', 'Signing out…')
              : copy('Выйти', 'Sign out')}
          </button>
        ) : (
          <button onClick={() => changeLanguage(!en)}>{en ? 'Русский' : 'English'}</button>
        )}
      </header>
      {offline && state !== 'error' && (
        <p className="sp-offline" role="status">
          {copy('Нет подключения к интернету.', 'No internet connection.')}
        </p>
      )}
      {logoutState === 'error' && (
        <p role="alert">
          {copy('Не удалось выйти. Попробуйте снова.', 'Could not sign out. Try again.')}
        </p>
      )}
      {busy && (
        <div className="sp-loading" role="status" aria-label={copy('Загрузка…', 'Loading…')} />
      )}
      {state === 'error' && (
        <p role="alert">
          {offline
            ? copy(
                'Нет подключения к интернету. Проверьте сеть и повторите.',
                'No internet connection. Check your network and try again.',
              )
            : copy('Не удалось открыть кабинет.', 'Could not load your lessons.')}
          <button className="sp-retry" disabled={busy} onClick={() => void revalidate()}>
            {copy('Повторить', 'Retry')}
          </button>
        </p>
      )}
      {state === 'signed-out' && (
        <section className="sp-login">
          <StudentSignIn en={en} login={query.get('login')} />
        </section>
      )}
      {typeof state === 'object' && (
        <div className="sp-layout">
          <PortalNavigation active={active} labels={tabs} en={en} />
          <div
            ref={contentRef}
            style={hidden ? { minHeight: reserved } : undefined}
            key={lessonId ?? view}
            className="sp-content"
            aria-busy={busy}
          >
            {hidden ? <p role="status">{copy('Загрузка…', 'Loading…')}</p> : content(state)}
          </div>
        </div>
      )}
    </main>
  );
}
