import { useCallback, useEffect, useRef, useState } from 'react';
import { useRevalidator } from 'react-router-dom';

import { portalRequest } from './portalRequest';
import type { Attempt, BookingRequest, useBookingAttempt } from './useBookingAttempt';

type Entry = { id: string; startsAt: string; duration: number };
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
  pending: {
    id: string;
    action?: BookingRequest['action'];
    state: string;
    originalStart: string | null;
    startsAt: string | null;
  }[];
};
export function PortalBooking({
  zone,
  en,
  booking,
}: {
  zone: string;
  en: boolean;
  booking: ReturnType<typeof useBookingAttempt>;
}) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const { revalidate } = useRevalidator();
  const [data, set] = useState<View>(),
    [query, setQuery] = useState({ move: '' }),
    [slot, choose] = useState(''),
    [day, chooseDay] = useState(''),
    [busy, working] = useState(false),
    [error, fail] = useState(''),
    [selected, setSelected] = useState<Entry>(),
    [key, remember] = useState('');
  const { attempt: submitted, setAttempt, lessonId } = booking;
  const flight = useRef(false);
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
  // On a first booking keep the receipt here until explicit Refresh.
  const busyAction =
    sending ||
    !!uncertain ||
    attempt?.status === 'changed' ||
    attempt?.status === 'expired' ||
    attempt?.status === 'unknown' ||
    (!!attempt &&
      !attempt.lessonId &&
      attempt.status !== 'dismissed' &&
      attempt.status !== 'delayed');
  // An unanswered request stays until its check resolves. After a rejected
  // check, Refresh acknowledges the unknown result and unlocks Schedule.
  const clearReceipt = () => {
    if (submitted?.status === 'unknown') setAttempt({ ...submitted, status: 'dismissed' });
    else if (submitted && !lost) setAttempt(undefined);
  };
  const { move } = query;
  const select = (move: string) => setQuery({ move });
  const date = new Intl.DateTimeFormat(en ? 'en-GB' : 'ru-RU', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: zone,
  });
  const localDay = new Intl.DateTimeFormat(en ? 'en-GB' : 'ru-RU', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: zone,
  });
  const time = new Intl.DateTimeFormat(en ? 'en-GB' : 'ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: zone,
    hourCycle: 'h23',
  });
  const label = (s: string) => date.format(new Date(s));
  const dateLabel = (s: string) => localDay.format(new Date(s));
  useEffect(() => {
    const { move: requested } = query;
    const c = new AbortController();
    working(true);
    fail('');
    choose('');
    chooseDay('');
    portalRequest<View>(
      'booking' + (requested ? '?move=' + encodeURIComponent(requested) : ''),
      'GET',
      undefined,
      c.signal,
    )
      .then((view) => {
        if (!c.signal.aborted) set(view);
      })
      .catch((err) => {
        if (c.signal.aborted) return;
        if (err.message === '401') {
          window.location.replace('/portal');
          return;
        }
        if (err.message === '404' && !requested) set(undefined);
        else fail('calendar');
      })
      .finally(() => {
        if (!c.signal.aborted) working(false);
      });
    return () => c.abort();
  }, [query]);
  // The answer to a request changes the lessons and times below. Read them again.
  const settled =
    attempt?.status === 'confirmed' || attempt?.status === 'delayed' ? attempt.status : undefined;
  const settledBefore = useRef(settled);
  useEffect(() => {
    if (settled && settled !== settledBefore.current) setQuery({ move: '' });
    settledBefore.current = settled;
  }, [settled]);
  const refresh = () => {
    clearReceipt();
    select('');
    setSelected(undefined);
    choose('');
    remember('');
    void revalidate();
  };
  const source = move ? data?.lessons.find((l) => l.id === move) : selected;
  const cutoff = move ? data?.move : data?.cancel;
  const late = Boolean(
    source && cutoff !== undefined && Date.parse(source.startsAt) - Date.now() < cutoff * 3600000,
  );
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
    fail('');
    const finish = (status: Attempt['status']) => {
      setAttempt((current) => (current?.request === request ? { ...current, status } : current));
    };
    try {
      const result = await portalRequest<{ state: string }>('booking', 'POST', request);
      finish(result.state === 'review' ? 'review' : 'received');
      setSelected(undefined);
      choose('');
    } catch (err) {
      if (err instanceof Error && err.message === '401') {
        finish('expired');
        return;
      }
      const rejected = err instanceof Error && err.message === '409';
      finish(rejected ? (retry ? 'unknown' : 'changed') : 'uncertain');
    } finally {
      flight.current = false;
    }
  }
  // A phone keeps the menu over the page's end. Bring the next step above it.
  const intoView = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const same = (a?: string | null, b?: string | null) =>
    Boolean(a && b) && Date.parse(a!) === Date.parse(b!);
  const isAttempt = (p: View['pending'][number]) =>
    attempt?.request.startsAt
      ? same(p.startsAt, attempt.request.startsAt)
      : same(p.originalStart, attempt?.request.expectedStartsAt);
  // Say each request once. The receipt speaks for it until the server knows more.
  const receipt =
    attempt &&
    (['review', 'received', 'confirmed'].includes(attempt.status) ||
      (attempt.status === 'delayed' && !data?.pending.some(isAttempt)))
      ? attempt.request
      : undefined;
  // A time that has passed needs no answer any more.
  const pending = (data?.pending ?? []).filter(
    (p) =>
      Date.parse(p.startsAt ?? p.originalStart ?? '') > Date.now() && !(receipt && isAttempt(p)),
  );
  function pendingText({ action, state, startsAt, originalStart }: View['pending'][number]) {
    const at = label((startsAt ?? originalStart)!);
    const change =
      action === 'cancel' || !startsAt
        ? t(`Отмена урока ${at}`, `Cancellation of ${at}`)
        : action === 'move' || originalStart
          ? t(`Перенос на ${at}`, `Move to ${at}`)
          : t(`Запись на ${at}`, `Booking for ${at}`);
    if (state === 'review')
      return t(
        `${change}: ждёт решения преподавателя. Урок пока остаётся в расписании.`,
        `${change}: waiting for your teacher. The lesson stays scheduled for now.`,
      );
    if (state !== 'needs_review')
      return t(`${change}: проверяем в календаре.`, `${change}: checking the calendar.`);
    return startsAt && !originalStart
      ? t(
          `${change}: не подтверждена. Выберите другое время или напишите преподавателю.`,
          `${change}: not confirmed. Choose another time or message your teacher.`,
        )
      : t(
          `${change}: нет подтверждения. Напишите преподавателю.`,
          `${change}: not confirmed. Message your teacher.`,
        );
  }
  // Lessons kept outside the connected calendar, or already being changed, have no buttons here.
  const fixed = booking.lessons.filter(
    (l) =>
      l.status === 'scheduled' &&
      Date.parse(l.startsAt) > Date.now() &&
      !data?.lessons.some((own) => own.id === l.id) &&
      !data?.pending.some((p) => same(p.originalStart, l.startsAt)),
  );
  const slots = data?.slots?.filter((s) => s !== source?.startsAt) ?? [];
  const days = [...new Set(slots.map(dateLabel))];
  const shown = days.includes(day) ? day : days[0];
  if (!data && !error) return null;
  return (
    <section className="sp-controls sp-booking" aria-busy={busy || sending}>
      <div className="sp-choice">
        <h2>{t('Запись на урок', 'Book a lesson')}</h2>
        <button disabled={sending || busy} onClick={refresh}>
          {t('Обновить', 'Refresh')}
        </button>
      </div>
      {receipt && (
        <p role="status">
          {attempt?.status === 'review'
            ? t(
                'Запрос передан преподавателю. До согласования урок остаётся в расписании. Если урок скоро, напишите преподавателю.',
                'Request sent for review. The original lesson stays scheduled. If it starts soon, message your teacher too.',
              )
            : attempt?.status === 'confirmed'
              ? receipt.action === 'cancel'
                ? t(
                    `Урок отменён: ${label(receipt.expectedStartsAt!)}.`,
                    `Lesson cancelled: ${label(receipt.expectedStartsAt!)}.`,
                  )
                : receipt.action === 'move'
                  ? t(
                      `Урок перенесён на ${label(receipt.startsAt!)}.`,
                      `Lesson moved to ${label(receipt.startsAt!)}.`,
                    )
                  : t(
                      `Вы записаны на ${label(receipt.startsAt!)}.`,
                      `You are booked for ${label(receipt.startsAt!)}.`,
                    )
              : attempt?.status === 'delayed'
                ? t(
                    'Запрос принят, но календарь его ещё не подтвердил. Обновите расписание чуть позже.',
                    'Request received, but the calendar has not confirmed it yet. Refresh the schedule a little later.',
                  )
                : t(
                    'Запрос принят. Подтверждаем в календаре, обычно это несколько секунд.',
                    'Request received. Confirming in the calendar, usually within a few seconds.',
                  )}
        </p>
      )}
      {sending && <p role="status">{t('Отправляем запрос…', 'Sending request…')}</p>}
      {attempt?.status === 'unknown' && (
        <p role="alert">
          {t(
            'Проверка не подтвердила запрос, поэтому его результат неизвестен. Обновите расписание и проверьте уроки и запросы, прежде чем отправлять новый.',
            'The check could not confirm this request, so its result is unknown. Refresh and review your lessons and requests before sending a new one.',
          )}
        </p>
      )}
      {(error || attempt?.status === 'changed' || uncertain) && (
        <p role="alert">
          {error === 'calendar'
            ? t(
                'Календарь недоступен. Свободное время пока не подтверждено.',
                'Calendar unavailable. Availability is not confirmed.',
              )
            : attempt?.status === 'changed'
              ? t(
                  'Время или правила изменились. Обновите расписание.',
                  'Availability or rules changed. Refresh the schedule.',
                )
              : t(
                  'Не удалось проверить результат. Проверьте тот же запрос, чтобы не создать новую запись.',
                  'Result uncertain. Check the same request so you don’t create a new booking.',
                )}
        </p>
      )}
      {uncertain && data && !busy && (
        <>
          <strong>
            {uncertain.action === 'move'
              ? t('Перенос', 'Moving')
              : uncertain.action === 'cancel'
                ? t('Отмена', 'Cancelling')
                : t('Запись', 'Booking')}
            {' · '}
            {[uncertain.expectedStartsAt, uncertain.startsAt]
              .flatMap((s) => (s ? [label(s)] : []))
              .join(' → ')}{' '}
            · {zone}
          </strong>
          <small>
            {t(
              'Если запрос не дошёл, проверка отправит его снова. Если результат по-прежнему неясен, свяжитесь с преподавателем.',
              'Checking sends this request again if it was not received. If the result stays unclear, contact your teacher.',
            )}
          </small>
          <button
            type="button"
            className="sp-action"
            disabled={sending || !!error}
            onClick={() => void submit()}
          >
            {t('Проверить тот же запрос', 'Check the same request')}
          </button>
        </>
      )}
      {busy ? (
        <small>{t('Проверяем календарь…', 'Checking calendar…')}</small>
      ) : (
        data?.lessons &&
        error !== 'calendar' && (
          <>
            {data.availability === 'unavailable' && (
              <p role="alert">
                {t(
                  'Не удалось подтвердить свободные часы. Отменить существующий урок всё ещё можно.',
                  'Availability could not be confirmed. You can still cancel an existing lesson.',
                )}
              </p>
            )}
            {pending.map((p) => (
              <p
                key={p.id}
                role="status"
                className={p.state === 'needs_review' ? 'sp-unconfirmed' : undefined}
              >
                {pendingText(p)}
              </p>
            ))}
            {data.lessons.length > 0 && (
              <div>
                <h3>{t('Изменить урок', 'Change a lesson')}</h3>
                {data.lessons.map((l) => (
                  <div className="sp-choice sp-change" key={l.id}>
                    <strong>{label(l.startsAt)}</strong>
                    <button
                      disabled={busyAction || data.availability === 'unavailable'}
                      aria-pressed={move === l.id}
                      onClick={() => {
                        setSelected(undefined);
                        select(l.id);
                        choose('');
                        clearReceipt();
                        remember('');
                      }}
                    >
                      {t('Перенести', 'Move')}
                    </button>
                    <button
                      disabled={busyAction}
                      aria-pressed={selected?.id === l.id}
                      onClick={() => {
                        if (move) select('');
                        setSelected(l);
                        choose('');
                        clearReceipt();
                        remember(crypto.randomUUID());
                      }}
                    >
                      {t('Отменить', 'Cancel')}
                    </button>
                  </div>
                ))}
              </div>
            )}
            {fixed.length > 0 && (
              <small>
                {data.lessons.length > 0
                  ? t(
                      'Остальные уроки переносит и отменяет преподаватель.',
                      'Your teacher moves and cancels the other lessons.',
                    )
                  : t(
                      'Уроки из расписания переносит и отменяет преподаватель.',
                      'Your teacher moves and cancels the lessons on your schedule.',
                    )}
              </small>
            )}
            {source && (
              <div className="sp-choice">
                <strong>
                  {move ? t('Перенос', 'Moving') : t('Отмена', 'Cancelling')} ·{' '}
                  {label(source.startsAt)}
                </strong>
                <button onClick={refresh} disabled={busyAction}>
                  {t('Назад', 'Back')}
                </button>
              </div>
            )}
            <small>
              {t('Бесплатная отмена не позднее чем за', 'Free cancellation at least')} {data.cancel}{' '}
              {t('ч, перенос за', 'h ahead, reschedule at least')} {data.move} {t('ч.', 'h ahead.')}{' '}
              {t(
                'Позже изменения нужно согласовать. Списаний без решения преподавателя нет.',
                'Later changes need agreement. There is no automatic charge.',
              )}
            </small>
            {(data.lateCharge || data.noShowCharge) && (
              <small>
                {t(
                  'Преподаватель может списать один урок за ',
                  'Your teacher may charge one lesson for ',
                )}
                {[
                  data.lateCharge && t('позднюю отмену', 'late cancellation'),
                  data.noShowCharge && t('неявку', 'a no-show'),
                ]
                  .filter(Boolean)
                  .join(t(' или ', ' or '))}
                .
              </small>
            )}
            {!selected && (
              <>
                <small>
                  {zone} · {data.duration} {t('мин', 'min')} ·{' '}
                  {t('Запись минимум за', 'Book at least')} {data.notice} {t('ч', 'h ahead')}
                </small>
                {shown ? (
                  <>
                    <div className="sp-days">
                      {days.map((d) => (
                        <button
                          aria-pressed={shown === d}
                          disabled={busyAction}
                          key={d}
                          onClick={() => {
                            chooseDay(d);
                            choose('');
                            remember('');
                          }}
                        >
                          {d}
                        </button>
                      ))}
                    </div>
                    <div className="sp-choice sp-times" ref={move ? intoView : undefined}>
                      {slots
                        .filter((s) => dateLabel(s) === shown)
                        .map((s) => (
                          <button
                            key={s}
                            aria-pressed={slot === s}
                            disabled={busyAction}
                            onClick={() => {
                              choose(s);
                              clearReceipt();
                              remember(crypto.randomUUID());
                            }}
                          >
                            {time.format(new Date(s))}
                          </button>
                        ))}
                    </div>
                  </>
                ) : data.availability !== 'unavailable' ? (
                  <p>{t('Свободных мест пока нет.', 'No slots available right now.')}</p>
                ) : null}
              </>
            )}
            {!uncertain && (slot || selected) && late && (
              <small>
                {t(
                  `До урока меньше ${cutoff} ч, поэтому решает преподаватель. Отдельного уведомления он не получит, так что напишите ему тоже.`,
                  `The lesson starts in less than ${cutoff} h, so your teacher decides. They get no separate notification, so message them too.`,
                )}
              </small>
            )}
            {!uncertain && (slot || selected) && (
              <div className="sp-choice sp-confirm" ref={intoView} key={slot || selected?.id}>
                {slot && <strong>{label(slot)}</strong>}
                <button
                  className="sp-action"
                  disabled={busyAction || !!error || !key}
                  onClick={() => void submit()}
                >
                  {late
                    ? t('Попросить согласовать', 'Ask for approval')
                    : move
                      ? t('Подтвердить перенос', 'Confirm move')
                      : selected
                        ? t('Подтвердить отмену', 'Confirm cancellation')
                        : t('Записаться', 'Book this time')}
                </button>
              </div>
            )}
          </>
        )
      )}
    </section>
  );
}
