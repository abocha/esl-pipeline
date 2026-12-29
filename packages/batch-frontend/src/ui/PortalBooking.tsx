import { CalendarCheck, CircleAlert, Clock, Hourglass, LoaderCircle } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useRevalidator } from 'react-router-dom';

import { BookingCalendar } from './BookingCalendar';
import { portalRequest } from './portalRequest';
import type { Home, Lesson } from './studentPortalData';
import { TimeZoneSelect } from './TimeZoneSelect';
import { zoneOffset } from './timeZone';
import {
  type Attempt,
  answeredStatus,
  appliedLesson,
  type BookingRequest,
  later,
  type useBookingAttempt,
  watchLessons,
} from './useBookingAttempt';

type Entry = { id: string; startsAt: string; duration: number };
type Pending = {
  id: string;
  action?: BookingRequest['action'];
  state: string;
  originalStart: string | null;
  startsAt: string | null;
};
type View = {
  slots: string[];
  availability?: 'known' | 'unavailable';
  lessons: Entry[];
  duration: number;
  notice: number;
  move: number;
  cancel: number;
  lateCharge: boolean;
  noShowCharge: boolean;
  pending: Pending[];
};
const rowsAtFirst = 3;
const same = (a?: string | null, b?: string | null) =>
  Boolean(a && b) && Date.parse(a!) === Date.parse(b!);
const inProgress = (p: Pending) => p.state !== 'review' && p.state !== 'needs_review';

/** Upcoming lessons with their changes, and the calendar for a new or moved lesson. */
export function PortalBooking({
  zone,
  zoneChoice = '',
  onZone = () => {},
  en,
  booking,
  status,
  sheets,
}: {
  zone: string;
  /** The saved time zone. Empty follows the device. */
  zoneChoice?: string;
  onZone?: (zone: string) => void;
  en: boolean;
  booking: ReturnType<typeof useBookingAttempt>;
  status?: (lesson: Lesson) => string;
  sheets?: (lesson: Lesson) => ReactNode;
}) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const { revalidate } = useRevalidator();
  const [data, set] = useState<View>(),
    [query, setQuery] = useState({ move: '' }),
    [slot, choose] = useState(''),
    [busy, working] = useState(true),
    [error, fail] = useState(false),
    [selected, setSelected] = useState<Entry>(),
    [allRows, showAllRows] = useState(false),
    [key, remember] = useState('');
  const { attempt: submitted, setAttempt, lessonId, offered, setOffered } = booking;
  const ids = useId();
  const flight = useRef(false);
  const panelNode = useRef<HTMLDivElement>(null);
  const attempt = submitted?.lessonId || submitted?.request.key === key ? submitted : undefined;
  const sending = submitted?.status === 'sending';
  useEffect(() => {
    if (attempt?.status === 'expired') window.location.replace('/portal');
  }, [attempt]);
  // A first booking may have no owned lesson. After remount never expose
  // such a request. Reuse its key only for an explicit, freshly reviewed
  // booking of that same slot (the server scopes keys by enrollment).
  // A rejected check is no proof either way (a slow first request may still
  // commit), so keep its key for the same reviewed slot after Refresh.
  const lost =
    submitted?.status === 'uncertain' ||
    submitted?.status === 'unknown' ||
    submitted?.status === 'dismissed'
      ? submitted.request
      : undefined;
  const uncertain = attempt?.status === 'uncertain' ? attempt.request : undefined;
  // On a first booking keep the receipt here until the learner asks to book again.
  const busyAction =
    sending ||
    !!uncertain ||
    attempt?.status === 'expired' ||
    attempt?.status === 'unknown' ||
    (!!attempt &&
      !attempt.lessonId &&
      !['dismissed', 'delayed', 'changed', 'refused', 'closed'].includes(attempt.status));
  // An unanswered request stays until its check resolves. After a rejected
  // check, Refresh acknowledges the unknown result and unlocks Schedule.
  const clearReceipt = () => {
    if (submitted?.status === 'unknown') setAttempt({ ...submitted, status: 'dismissed' });
    else if (submitted && !lost) setAttempt(undefined);
  };
  const { move } = query;
  const language = en ? 'en-GB' : 'ru-RU';
  const moment = new Intl.DateTimeFormat(language, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: zone,
  });
  const label = (s: string) => moment.format(new Date(s));
  const offset = (s: string) => zoneOffset(zone, new Date(s));
  const minutes = (n: number) => `${n} ${t('мин', 'min')}`;
  useEffect(() => {
    const { move: requested } = query;
    const c = new AbortController();
    working(true);
    fail(false);
    choose('');
    portalRequest<View>(
      'booking' + (requested ? '?move=' + encodeURIComponent(requested) : ''),
      'GET',
      undefined,
      c.signal,
    )
      .then((view) => {
        if (c.signal.aborted) return;
        set(view);
        setOffered(true);
      })
      .catch((err) => {
        if (c.signal.aborted) return;
        if (err.message === '401') {
          window.location.replace('/portal');
          return;
        }
        if (err.message !== '404') fail(true);
        // The lesson can no longer be moved. Show what is on the schedule now.
        else if (requested) setQuery({ move: '' });
        else {
          set(undefined);
          setOffered(false);
        }
      })
      .finally(() => {
        if (!c.signal.aborted) working(false);
      });
    return () => c.abort();
  }, [query, setOffered]);
  // The answer to a request changes the lessons and times below. Read them again.
  // A refused first try stored nothing, so fresh times are all the learner needs.
  const settled =
    attempt && ['confirmed', 'delayed', 'changed', 'refused', 'closed'].includes(attempt.status)
      ? attempt.status
      : undefined;
  const settledBefore = useRef(settled);
  useEffect(() => {
    if (settled && settled !== settledBefore.current) {
      setSelected(undefined);
      setQuery((current) => ({ move: settled === 'changed' ? current.move : '' }));
    }
    settledBefore.current = settled;
  }, [settled]);
  const refresh = () => {
    clearReceipt();
    setSelected(undefined);
    remember('');
    // The portal starts this component afresh once access is rechecked, and that reads the calendar.
    // Until then offer no times that it would take back.
    working(true);
    void revalidate();
  };
  // A request from before a reload has no receipt here. Watch the schedule for it once, but never
  // redraw the screen under an open choice.
  const watched = useRef(false);
  const choosing = Boolean(move || slot || selected);
  const { lessons } = booking;
  useEffect(() => {
    if (submitted || choosing || watched.current) return;
    const requests = (data?.pending ?? []).filter(inProgress).map((p) => ({
      action: p.startsAt ? ('book' as const) : ('cancel' as const),
      startsAt: p.startsAt ?? undefined,
      lessonId: lessons.find((l) => same(l.startsAt, p.originalStart))?.id,
    }));
    const open = requests.filter((request) => !appliedLesson(lessons, request));
    if (!open.length) return;
    return watchLessons(
      later,
      (next) => open.some((request) => appliedLesson(next, request)),
      (result) => {
        watched.current = true;
        if (result === 'timeout') setQuery({ move: '' });
        else void revalidate();
      },
    );
  }, [submitted, choosing, data, lessons, revalidate]);

  const source = move ? data?.lessons.find((l) => l.id === move) : selected;
  const cutoff = move ? data?.move : data?.cancel;
  const late = Boolean(
    source && cutoff !== undefined && Date.parse(source.startsAt) - Date.now() < cutoff * 3600000,
  );
  // The rules change at the cutoff itself, so an open choice must not keep promising a free change.
  const cutoffAt =
    source && cutoff !== undefined && !late
      ? Date.parse(source.startsAt) - cutoff * 3600000
      : undefined;
  const [, passCutoff] = useState(0);
  useEffect(() => {
    const wait = cutoffAt === undefined ? 0 : cutoffAt - Date.now() + 1;
    if (wait <= 0 || wait > 2_147_483_647) return;
    const timer = window.setTimeout(() => passCutoff(Date.now()), wait);
    return () => window.clearTimeout(timer);
  }, [cutoffAt]);
  async function submit() {
    if (flight.current || sending || (!key && !uncertain)) return;
    const retry =
      uncertain ??
      (!source && !move && lost?.action === 'book' && lost.startsAt === slot ? lost : undefined);
    const request: BookingRequest = retry ?? {
      key,
      action: move ? 'move' : source ? 'cancel' : 'book',
      ...(source ? { lessonId: source.id, expectedStartsAt: source.startsAt } : {}),
      ...(!source || move ? { startsAt: slot } : {}),
    };
    flight.current = true;
    remember(request.key);
    setAttempt({ request, lessonId, status: 'sending' });
    fail(false);
    const finish = (status: Attempt['status'], answer?: Pick<Attempt, 'requestId' | 'reread'>) => {
      setAttempt((current) =>
        current?.request === request ? { ...current, ...answer, status } : current,
      );
    };
    try {
      const result = await portalRequest<{ id?: string; state: string }>(
        'booking',
        'POST',
        request,
      );
      let status = answeredStatus(result.state);
      if (status === 'confirmed') {
        // Done some time ago, so the lesson may have changed again. Only the schedule can confirm it.
        const now = await portalRequest<Home>('home').catch(() => undefined);
        if (!now) status = 'received';
        else if (!appliedLesson(now.lessons, request)) status = 'closed';
      }
      finish(status, { requestId: result.id, reread: status === 'confirmed' });
      setSelected(undefined);
      choose('');
    } catch (err) {
      if (err instanceof Error && err.message === '401') {
        finish('expired');
        return;
      }
      const code = err instanceof Error ? err.message : '';
      // Booking switched off refuses a first try, but says nothing about a request sent earlier.
      const rejected = code === '409' || (code === '404' && !retry);
      finish(rejected ? (retry ? 'unknown' : 'changed') : 'uncertain');
    } finally {
      flight.current = false;
    }
  }
  // A phone keeps the menu over the page's end. Bring the next step above it.
  const intoView = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  // Moving starts in the lesson's row and continues in the calendar below.
  const takeFocus = useCallback((node: HTMLElement | null) => {
    node?.focus?.({ preventScroll: true });
    node?.scrollIntoView?.({ block: 'start' });
  }, []);
  const isAttempt = (p: Pending) =>
    attempt?.requestId
      ? p.id === attempt.requestId
      : attempt?.request.startsAt
        ? same(p.startsAt, attempt.request.startsAt)
        : same(p.originalStart, attempt?.request.expectedStartsAt);
  // Say each request once. The receipt speaks for it until the server refuses it. Newest is first.
  const refused = data?.pending.find(isAttempt)?.state === 'needs_review';
  const receipt =
    attempt &&
    (['review', 'received', 'confirmed'].includes(attempt.status) ||
      (attempt.status === 'delayed' && !refused))
      ? attempt.request
      : undefined;
  // A time that has passed needs no answer any more.
  const pending = (data?.pending ?? []).filter(
    (p) =>
      Date.parse(p.startsAt ?? p.originalStart ?? '') > Date.now() &&
      !((receipt || attempt?.status === 'refused') && isAttempt(p)),
  );
  function pendingText({ action, state, startsAt, originalStart }: Pending) {
    const at = label((startsAt ?? originalStart)!);
    const change =
      action === 'cancel' || !startsAt
        ? t(`Отмена: ${at}`, `Cancellation of ${at}`)
        : action === 'move' || originalStart
          ? t(`Перенос: ${at}`, `Move to ${at}`)
          : t(`Запись: ${at}`, `Booking for ${at}`);
    if (state === 'review')
      return t(
        `${change}. Ждёт решения преподавателя, урок пока остаётся в расписании.`,
        `${change}: waiting for your teacher. The lesson stays scheduled for now.`,
      );
    if (state !== 'needs_review')
      return t(`${change}. Подтверждаем в календаре…`, `${change}: confirming in the calendar…`);
    return startsAt && !originalStart
      ? t(
          `${change}. Не подтверждена. Выберите другое время или напишите преподавателю.`,
          `${change}: not confirmed. Choose another time or message your teacher.`,
        )
      : t(
          `${change}. Не подтверждено, напишите преподавателю.`,
          `${change}: not confirmed. Message your teacher.`,
        );
  }
  const pendingNote = (p: Pending) => (
    <p
      key={p.id}
      role="status"
      className={p.state === 'needs_review' ? 'sp-unconfirmed' : undefined}
    >
      {pendingText(p)}
    </p>
  );
  const refreshButton = (
    <button type="button" disabled={busy || sending} onClick={refresh}>
      {t('Обновить', 'Refresh')}
    </button>
  );

  // One place tells the story of a request, from sending to its result.
  function requestPanel({ action, startsAt, expectedStartsAt }: BookingRequest) {
    const state = attempt!.status;
    const at = label((startsAt ?? expectedStartsAt)!);
    const waits = state === 'sending' || state === 'received' || state === 'delayed';
    const Icon = waits
      ? LoaderCircle
      : state === 'confirmed'
        ? CalendarCheck
        : state === 'review'
          ? Hourglass
          : CircleAlert;
    const accepted =
      action === 'cancel'
        ? t('Отменяем урок', 'Cancelling the lesson')
        : action === 'move'
          ? t('Переносим урок', 'Moving the lesson')
          : t('Запрос принят', 'Request received');
    const [title, detail] = (
      {
        sending: [t('Отправляем запрос…', 'Sending request…')],
        received: [
          accepted,
          t(
            'Подтверждаем в календаре, обычно это несколько секунд.',
            'Confirming in the calendar, usually within a few seconds.',
          ),
        ],
        delayed: [
          accepted,
          t(
            'Календарь отвечает дольше обычного. Если изменение не появится в расписании, напишите преподавателю.',
            'The calendar is slower than usual. If the change does not appear in your schedule, message your teacher.',
          ),
        ],
        review: [
          t('Запрос передан преподавателю', 'Request sent for review'),
          t(
            'До согласования урок остаётся в расписании. Если урок скоро, напишите преподавателю.',
            'The original lesson stays scheduled. If it starts soon, message your teacher too.',
          ),
        ],
        confirmed: [
          action === 'cancel'
            ? t('Урок отменён', 'Lesson cancelled')
            : action === 'move'
              ? t('Урок перенесён', 'Lesson moved')
              : t('Вы записаны', 'You are booked'),
        ],
        uncertain: [
          t('Не удалось узнать результат', 'Result uncertain'),
          t(
            'Проверьте тот же запрос, чтобы не создать новую запись. Если он не дошёл, проверка отправит его снова. Если и это не поможет, напишите преподавателю.',
            'Check the same request so you don’t create a new booking. If it was not received, checking sends it again. If the result stays unclear, message your teacher.',
          ),
        ],
      } as Partial<Record<Attempt['status'], [string, string?]>>
    )[state]!;
    return (
      <div
        className="sp-request"
        data-state={waits ? 'waiting' : state}
        role={uncertain ? 'alert' : 'status'}
        ref={panelNode}
      >
        <Icon size={26} aria-hidden="true" />
        <div>
          <h3>{title}</h3>
          <p>
            {action === 'move' &&
              (state === 'confirmed' ? (
                <s>{label(expectedStartsAt!)}</s>
              ) : (
                <span className="sp-from">{label(expectedStartsAt!)} →</span>
              ))}
            <strong>{at}</strong> <span>{offset((startsAt ?? expectedStartsAt)!)}</span>
          </p>
          {detail && <small>{detail}</small>}
          {/* Without the calendar the check has to wait. Refresh keeps the request and its key. */}
          {uncertain && !busy && (error || !data) && refreshButton}
          {uncertain && data && !error && !busy && (
            <button
              type="button"
              className="sp-action"
              disabled={sending}
              onClick={() => void submit()}
            >
              {t('Проверить тот же запрос', 'Check the same request')}
            </button>
          )}
          {action !== 'cancel' && ['confirmed', 'review', 'delayed'].includes(state) && (
            <button type="button" disabled={busy} onClick={refresh}>
              {t('Записаться ещё', 'Book another lesson')}
            </button>
          )}
        </div>
      </div>
    );
  }
  const told =
    attempt && (receipt || attempt.status === 'sending' || uncertain) ? attempt : undefined;
  const panel = told && requestPanel(told.request);
  // After the router's own scroll reset, which follows every reload of the schedule.
  const toldStatus = told?.status;
  useEffect(() => {
    if (toldStatus) intoView(panelNode.current);
  }, [toldStatus, intoView]);
  const refusal = attempt &&
    ['unknown', 'changed', 'refused', 'closed'].includes(attempt.status) && (
      <div role="alert" className="sp-refusal">
        <p>
          {attempt.status === 'unknown'
            ? t(
                'Проверка не подтвердила запрос, поэтому его результат неизвестен. Обновите расписание и проверьте уроки и запросы, прежде чем отправлять новый.',
                'The check could not confirm this request, so its result is unknown. Refresh and review your lessons and requests before sending a new one.',
              )
            : attempt.status === 'refused'
              ? t(
                  'Календарь не подтвердил этот запрос. Напишите преподавателю.',
                  'The calendar did not confirm this request. Message your teacher.',
                )
              : attempt.status === 'closed'
                ? t(
                    'Этот запрос уже закрыт. Ниже актуальное расписание. Если что-то не так, напишите преподавателю.',
                    'This request is already closed. Your current schedule is shown here. If something looks wrong, message your teacher.',
                  )
                : attempt.request.action === 'cancel'
                  ? t(
                      'Урок не отменён: он или правила изменились. Проверьте расписание и попробуйте снова.',
                      'The lesson was not cancelled because it or the rules changed. Check your schedule and try again.',
                    )
                  : !data && !busy && !error
                    ? t(
                        'Запись сейчас закрыта, запрос не принят. Напишите преподавателю.',
                        'Booking is closed right now, so nothing was changed. Message your teacher.',
                      )
                    : t(
                        'Это время уже недоступно, запрос не принят. Ниже актуальное расписание.',
                        'That time is no longer available, so nothing was changed. Current times are below.',
                      )}
        </p>
        {attempt.status === 'unknown' && refreshButton}
      </div>
    );
  // A cancellation is told in its lesson's row, everything else in the booking card.
  const cancelled = attempt?.request.action === 'cancel' ? attempt.request.lessonId : undefined;
  const cardPanel = cancelled ? undefined : panel;
  // The times change once the lesson is gone, so do not offer a choice that is about to be reset.
  const freeing = cancelled && (sending || attempt?.status === 'received');

  // The calendar answer is newer than the page, so its time wins and its lessons are never missing.
  const rows: Lesson[] = [
    ...booking.lessons
      .filter((l) => Date.parse(l.startsAt) > Date.now())
      .map((l) => ({
        ...l,
        startsAt: data?.lessons.find((own) => own.id === l.id)?.startsAt ?? l.startsAt,
      })),
    ...(data?.lessons ?? [])
      .filter((own) => !booking.lessons.some((l) => l.id === own.id))
      .map(
        ({ id, startsAt, duration }): Lesson => ({
          id,
          startsAt,
          durationMinutes: duration,
          status: 'scheduled',
          homework: [],
        }),
      ),
  ].sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  const change = (lesson: Lesson) =>
    pending.find((p) => p.originalStart && same(p.originalStart, lesson.startsAt));
  const loose = pending.filter((p) => !rows.some((lesson) => change(lesson) === p));
  // Lessons kept outside the connected calendar have no buttons here.
  const fixed = data
    ? rows.filter(
        (l) =>
          l.status === 'scheduled' &&
          !data.lessons.some((own) => own.id === l.id) &&
          !data.pending.some((p) => same(p.originalStart, l.startsAt)),
      )
    : [];
  function lessonRow(lesson: Lesson) {
    const own = error ? undefined : data?.lessons.find((l) => l.id === lesson.id);
    const waiting = change(lesson);
    const cancelling = !busyAction && selected?.id === lesson.id;
    const describedBy = `${ids}-${lesson.id}`;
    return (
      <li key={lesson.id}>
        <div>
          <Link className="sp-lesson" id={describedBy} to={`/portal/lessons/${lesson.id}`}>
            <time dateTime={lesson.startsAt}>{label(lesson.startsAt)}</time>
          </Link>
          <small>
            {lesson.status !== 'scheduled' && status && `${status(lesson)} · `}
            {minutes(lesson.durationMinutes)}
          </small>
        </div>
        {sheets?.(lesson)}
        {own && (
          <div className="sp-row-actions">
            <button
              type="button"
              aria-describedby={describedBy}
              disabled={busyAction || busy || data?.availability === 'unavailable'}
              aria-pressed={move === lesson.id}
              onClick={() => {
                setSelected(undefined);
                clearReceipt();
                remember('');
                setQuery({ move: lesson.id });
              }}
            >
              {t('Перенести', 'Move')}
            </button>
            <button
              type="button"
              aria-describedby={describedBy}
              disabled={busyAction || busy}
              aria-expanded={cancelling}
              onClick={() => {
                if (move) setQuery({ move: '' });
                choose('');
                clearReceipt();
                setSelected(cancelling ? undefined : own);
                remember(cancelling ? '' : crypto.randomUUID());
              }}
            >
              {t('Отменить', 'Cancel')}
            </button>
          </div>
        )}
        {/* Hold the place of the buttons while the calendar is read again. */}
        {!own && !data && offered && lesson.status === 'scheduled' && (
          <div className="sp-row-actions sp-row-wait" />
        )}
        {waiting && pendingNote(waiting)}
        {cancelled === lesson.id && (panel ?? refusal)}
        {cancelling && (
          <div className="sp-row-confirm" ref={intoView}>
            <p>
              {late
                ? lateText
                : t(
                    `Отменить этот урок? Бесплатно, до начала больше ${cutoff} ч.`,
                    `Cancel this lesson? It is free more than ${cutoff} h ahead.`,
                  )}
              {late &&
                data?.lateCharge &&
                ' ' +
                  t(
                    'За позднюю отмену преподаватель может списать один урок.',
                    'Your teacher may charge one lesson for a late cancellation.',
                  )}
            </p>
            <div className="sp-row-actions">
              <button
                type="button"
                className="sp-action"
                disabled={!key || error}
                onClick={() => void submit()}
              >
                {late
                  ? t('Попросить согласовать', 'Ask for approval')
                  : t('Подтвердить отмену', 'Confirm cancellation')}
              </button>
              <button type="button" onClick={() => setSelected(undefined)}>
                {t('Оставить урок', 'Keep lesson')}
              </button>
            </div>
          </div>
        )}
      </li>
    );
  }
  const lateText = t(
    `До урока меньше ${cutoff} ч, поэтому решает преподаватель. Отдельного уведомления он не получит, так что напишите ему тоже.`,
    `The lesson starts in less than ${cutoff} h, so your teacher decides. They get no separate notification, so message them too.`,
  );
  const slots = data?.slots.filter((s) => s !== source?.startsAt) ?? [];
  // Cancelled lessons stay visible in their place, but do not crowd out the ones that will happen.
  const following = rows.filter((l) => l.status === 'scheduled')[rowsAtFirst];
  const shownRows = allRows || !following ? rows : rows.slice(0, rows.indexOf(following));

  const zoneControl = (
    <label className="sp-zone">
      {t('Часовой пояс', 'Time zone')}
      <TimeZoneSelect en={en} value={zoneChoice} onChange={onZone} />
    </label>
  );
  // Lesson times always come with their time zone, even when there is no calendar to hold it.
  const noCalendar =
    !busy && !cardPanel && (error || data?.availability === 'unavailable' || !slots.length);

  function picker(view: View) {
    if (view.availability === 'unavailable')
      return (
        <div role="alert" className="sp-refusal">
          <p>
            {t(
              'Не удалось подтвердить свободные часы. Отменить существующий урок всё ещё можно.',
              'Availability could not be confirmed. You can still cancel an existing lesson.',
            )}
          </p>
          {refreshButton}
        </div>
      );
    if (!slots.length)
      return (
        <div>
          <p>{t('Свободных мест пока нет.', 'No slots available right now.')}</p>
          <small>
            {t(
              'Загляните позже или напишите преподавателю.',
              'Check back later or message your teacher.',
            )}
          </small>
        </div>
      );
    return (
      <>
        <BookingCalendar
          key={move}
          en={en}
          zone={zone}
          slots={slots}
          slot={slot}
          disabled={busyAction}
          onSlot={(next) => {
            choose(next);
            setSelected(undefined);
            if (next) clearReceipt();
            remember(next ? crypto.randomUUID() : '');
          }}
          zoneControl={zoneControl}
        />
        {slot && (
          <div className="sp-confirm" ref={intoView} key={slot}>
            <p>
              {move && source && <span className="sp-from">{label(source.startsAt)} →</span>}
              <strong>{label(slot)}</strong>{' '}
              <span>
                {minutes(view.duration)} · {offset(slot)}
              </span>
            </p>
            <button
              type="button"
              className="sp-action"
              disabled={busyAction || error || !key}
              onClick={() => void submit()}
            >
              {move
                ? late
                  ? t('Попросить согласовать', 'Ask for approval')
                  : t('Подтвердить перенос', 'Confirm move')
                : t('Записаться', 'Book this time')}
            </button>
          </div>
        )}
      </>
    );
  }
  function rules(view: View) {
    const charged = [
      view.lateCharge && t('позднюю отмену', 'late cancellation'),
      view.noShowCharge && t('неявку', 'a no-show'),
    ].filter(Boolean);
    return (
      <details className="sp-rules">
        <summary>{t('Правила записи и отмены', 'Booking and cancellation rules')}</summary>
        <ul>
          <li>
            {t(
              `Записаться можно не позднее чем за ${view.notice} ч.`,
              `Book at least ${view.notice} h ahead.`,
            )}
          </li>
          <li>
            {t(
              `Бесплатная отмена не позднее чем за ${view.cancel} ч, перенос за ${view.move} ч.`,
              `Free cancellation at least ${view.cancel} h ahead, reschedule at least ${view.move} h ahead.`,
            )}
          </li>
          <li>
            {t(
              'Позже изменения нужно согласовать. Списаний без решения преподавателя нет.',
              'Later changes need agreement. There is no automatic charge.',
            )}
          </li>
          {charged.length > 0 && (
            <li>
              {t(
                'Преподаватель может списать один урок за ',
                'Your teacher may charge one lesson for ',
              )}
              {charged.join(t(' или ', ' or '))}.
            </li>
          )}
        </ul>
      </details>
    );
  }
  return (
    <>
      <section className="sp-controls sp-upcoming">
        {rows.length ? (
          <ul>{shownRows.map(lessonRow)}</ul>
        ) : (
          <p className="sp-empty">{t('Нет предстоящих уроков.', 'No upcoming lessons.')}</p>
        )}
        {rows.length > shownRows.length && (
          <button type="button" className="sp-quiet" onClick={() => showAllRows(true)}>
            {t(`Показать все (${rows.length})`, `Show all (${rows.length})`)}
          </button>
        )}
        {cancelled && !shownRows.some((l) => l.id === cancelled) && (panel ?? refusal)}
        {noCalendar && rows.length > 0 && zoneControl}
        {fixed.length > 0 && (
          <small>
            {data!.lessons.length > 0
              ? t(
                  'Остальные уроки переносит и отменяет преподаватель.',
                  'Your teacher moves and cancels the other lessons.',
                )
              : t(
                  'Эти уроки переносит и отменяет преподаватель.',
                  'Your teacher moves and cancels these lessons.',
                )}
          </small>
        )}
      </section>
      {(data || error || offered || cardPanel || (refusal && !cancelled)) && (
        <section className="sp-controls sp-booking" aria-busy={busy || sending}>
          <div className="sp-booking-head" key={move}>
            <h2 tabIndex={-1} ref={move ? takeFocus : undefined}>
              {move ? t('Перенос урока', 'Move a lesson') : t('Запись на урок', 'Book a lesson')}
            </h2>
            {data && !cardPanel && (
              <span>
                <Clock size={16} aria-hidden="true" />
                {minutes(data.duration)}
              </span>
            )}
          </div>
          {source && move && !cardPanel && (
            <div className="sp-moving">
              <span>
                {t('Сейчас', 'Now')}: <strong>{label(source.startsAt)}</strong>
              </span>
              <button
                type="button"
                className="sp-quiet"
                onClick={() => {
                  remember('');
                  setQuery({ move: '' });
                }}
                disabled={busyAction}
              >
                {t('Не переносить', 'Keep this time')}
              </button>
              {late && <small>{lateText}</small>}
            </div>
          )}
          {!cancelled && refusal}
          {cardPanel}
          {loose.filter((p) => !(cardPanel || move) || p.state !== 'needs_review').map(pendingNote)}
          {cardPanel ? null : error ? (
            <div role="alert" className="sp-refusal">
              <p>
                {t(
                  'Календарь недоступен. Свободное время пока не подтверждено.',
                  'Calendar unavailable. Availability is not confirmed.',
                )}
              </p>
              {refreshButton}
            </div>
          ) : !data && !busy && refusal ? null : busy || !data || freeing ? (
            <p className="sp-checking" role="status">
              <LoaderCircle size={20} aria-hidden="true" />
              {freeing
                ? t('Обновим время после отмены…', 'Updating times after the cancellation…')
                : t('Проверяем календарь…', 'Checking calendar…')}
            </p>
          ) : (
            picker(data)
          )}
          {data && !cardPanel && rules(data)}
        </section>
      )}
    </>
  );
}
