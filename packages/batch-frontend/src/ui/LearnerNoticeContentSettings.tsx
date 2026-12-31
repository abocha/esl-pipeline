import { useCallback, useEffect, useRef, useState } from 'react';

import type {
  LearnerNoticePreferences,
  LearnerNoticePreferencesPatch,
} from '@esl-pipeline/contracts';

import { portalRequest } from './portalRequest';
import { TimeZoneSelect } from './TimeZoneSelect';

type Patch = LearnerNoticePreferencesPatch;

// Reads and saves run one at a time and outlive the card, so a remounted one never shows the
// value from before a save that is still on its way.
let queued: Promise<unknown> = Promise.resolve();

function request(change?: Patch) {
  const next = queued.then(async () => {
    // A hidden portal rechecks who is signed in on return. Only a withdrawal may go out before that.
    if (change?.detailed && document.hidden) throw Error();
    const abort = new AbortController();
    // AbortSignal.timeout is newer than the portal's supported browser targets.
    const timeout = window.setTimeout(() => abort.abort(), 15000);
    try {
      return await portalRequest<LearnerNoticePreferences>(
        'account/notice-content',
        change ? 'PUT' : 'GET',
        change,
        abort.signal,
      );
    } finally {
      window.clearTimeout(timeout);
    }
  });
  queued = next.catch(() => {});
  return next;
}

const without = (from: Patch, keys: Patch) =>
  Object.fromEntries(Object.entries(from).filter(([key]) => !(key in keys))) as Patch;

export function LearnerNoticeContentSettings({
  en,
  leaving = false,
  onSaveState,
}: {
  en: boolean;
  leaving?: boolean;
  onSaveState?: (state: 'saving' | 'failed' | 'saved') => void;
}) {
  const [saved, setSaved] = useState<LearnerNoticePreferences>();
  const [queue, setQueue] = useState<Patch[]>([]);
  const [failed, setFailed] = useState<Patch>({});
  const [confirmed, setConfirmed] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const copy = (ru: string, english: string) => (en ? english : ru);
  const pending = queue.length > 0;
  const unsaved = Object.keys(failed).length > 0;
  const alertRef = useRef<HTMLParagraphElement>(null);
  // Later taps stay visible over each server response.
  const shown =
    saved &&
    queue.reduce<LearnerNoticePreferences>((all, change) => Object.assign(all, change), {
      ...saved,
    });

  const read = useCallback(() => {
    setLoadFailed(false);
    void request().then(
      (settings) => {
        setSaved(settings);
        // A save whose answer was lost may still have reached the account.
        setFailed((previous) =>
          Object.fromEntries(
            Object.entries(previous).filter(
              ([key, value]) => settings[key as keyof Patch] !== value,
            ),
          ),
        );
      },
      () => setLoadFailed(true),
    );
  }, []);
  useEffect(read, [read]);
  useEffect(() => {
    onSaveState?.(pending ? 'saving' : unsaved ? 'failed' : 'saved');
  }, [pending, unsaved, onSaveState]);
  useEffect(() => () => onSaveState?.('saved'), [onSaveState]);

  useEffect(() => {
    if (!pending && unsaved) alertRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [pending, unsaved]);

  function choose(change: Patch) {
    setConfirmed(false);
    setFailed((previous) => without(previous, change));
    setQueue((changes) => [...changes, change]);
    void request(change)
      .then(
        (settings) => {
          setSaved(settings);
          setFailed((previous) => without(previous, change));
          setConfirmed(true);
        },
        () => {
          setFailed((previous) => ({ ...previous, ...change }));
          read();
        },
      )
      .finally(() => setQueue((changes) => changes.slice(1)));
  }

  return (
    <section aria-labelledby="notice-content-heading" aria-busy={pending}>
      <h2 id="notice-content-heading">{copy('Содержание уведомлений', 'Notification content')}</h2>
      <small>
        {copy(
          'Язык и часовой пояс сообщений сохраняются в аккаунте.',
          'Message language and time zone are saved to your account.',
        )}
      </small>
      {shown ? (
        <fieldset className="sp-preferences sp-notice-preferences" disabled={leaving}>
          <label>
            {copy('Язык уведомлений', 'Notification language')}
            <select
              value={shown.language}
              onChange={(event) => choose({ language: event.target.value === 'en' ? 'en' : 'ru' })}
            >
              <option value="ru">Русский</option>
              <option value="en">English</option>
            </select>
          </label>
          <label>
            {copy('Часовой пояс уведомлений', 'Notification time zone')}
            <TimeZoneSelect
              en={en}
              value={shown.timeZone ?? ''}
              onChange={(value) => choose({ timeZone: value || null })}
              emptyLabel={copy('Не выбран (время в UTC)', 'Unspecified (show UTC)')}
            />
          </label>
          {(shown.detailsAvailable || saved?.detailed) && (
            <>
              <label>
                {copy('Подробные уведомления', 'Detailed notifications')}
                <input
                  type="checkbox"
                  checked={shown.detailed}
                  aria-describedby="notice-content-disclosure"
                  onChange={(event) => choose({ detailed: event.target.checked })}
                />
              </label>
              <small id="notice-content-disclosure">
                {copy(
                  'Разрешаю отправлять через выбранные каналы (Telegram или email через Resend) даты, время и длительность уроков, названия и иконки заданий с датами уроков и ссылками на кабинет, суммы и валюты оплат и остаток занятий. Всё это может быть видно на заблокированном экране.',
                  'Allow my selected channels (Telegram or email via Resend) to receive lesson dates, times and durations, homework titles and icons with lesson dates and portal links, and payment amounts, currencies and lesson balances. These may show on your lock screen.',
                )}
              </small>
            </>
          )}
        </fieldset>
      ) : (
        !loadFailed && <p role="status">{copy('Загружаем…', 'Loading…')}</p>
      )}
      {pending && <p role="status">{copy('Сохраняем…', 'Saving…')}</p>}
      {!pending && !unsaved && confirmed && (
        <p role="status">{copy('Настройки сохранены.', 'Settings saved.')}</p>
      )}
      {!pending && unsaved && (
        <p role="alert" className="sp-notice-alert" ref={alertRef}>
          {failed.detailed === false
            ? copy(
                'Не удалось отключить подробные уведомления. Возможно, они всё ещё включены.',
                'Could not turn off detailed notifications. They may still be on.',
              )
            : failed.detailed
              ? copy(
                  'Не удалось включить подробные уведомления.',
                  'Could not turn on detailed notifications.',
                )
              : copy('Не удалось сохранить настройки.', 'Could not save settings.')}
          <button type="button" className="sp-retry" onClick={() => choose(failed)}>
            {copy('Повторить', 'Retry')}
          </button>
        </p>
      )}
      {!shown && loadFailed && (
        <p role="alert">
          {copy('Не удалось загрузить настройки.', 'Could not load settings.')}
          <button type="button" className="sp-retry" onClick={read}>
            {copy('Повторить', 'Retry')}
          </button>
        </p>
      )}
    </section>
  );
}
