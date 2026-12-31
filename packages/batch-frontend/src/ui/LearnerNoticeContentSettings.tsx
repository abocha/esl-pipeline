import { useEffect, useState } from 'react';

import type {
  LearnerNoticePreferences,
  LearnerNoticePreferencesPatch,
} from '@esl-pipeline/contracts';

import { TimeZoneSelect } from './TimeZoneSelect';

const endpoint = '/api/student/account/notice-content';

export function LearnerNoticeContentSettings({ en }: { en: boolean }) {
  const [saved, setSaved] = useState<LearnerNoticePreferences>();
  const [patch, setPatch] = useState<LearnerNoticePreferencesPatch>({});
  const [status, setStatus] = useState<'loading' | 'idle' | 'saving' | 'saved' | 'error'>(
    'loading',
  );
  const [attempt, setAttempt] = useState(0);
  const copy = (ru: string, english: string) => (en ? english : ru);

  useEffect(() => {
    const abort = new AbortController();
    fetch(endpoint, { cache: 'no-store', signal: abort.signal })
      .then(async (response) => {
        if (!response.ok) throw Error();
        const settings = (await response.json()) as LearnerNoticePreferences;
        if (abort.signal.aborted) return;
        setSaved(settings);
        setStatus('idle');
      })
      .catch(() => {
        if (!abort.signal.aborted) setStatus('error');
      });
    return () => abort.abort();
  }, [attempt]);

  function change<K extends keyof LearnerNoticePreferencesPatch>(
    key: K,
    value: LearnerNoticePreferencesPatch[K],
  ) {
    setPatch((previous) => ({ ...previous, [key]: value === saved?.[key] ? undefined : value }));
    setStatus('idle');
  }

  async function save() {
    setStatus('saving');
    try {
      const response = await fetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) throw Error();
      setSaved((await response.json()) as LearnerNoticePreferences);
      setPatch({});
      setStatus('saved');
    } catch {
      setStatus('error');
    }
  }

  return (
    <section aria-labelledby="notice-content-heading">
      <h2 id="notice-content-heading">{copy('Содержание уведомлений', 'Notification content')}</h2>
      <small>
        {copy(
          'Язык и часовой пояс сообщений сохраняются в аккаунте.',
          'Message language and time zone are saved to your account.',
        )}
      </small>
      {saved ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <fieldset className="sp-preferences sp-notice-preferences" disabled={status === 'saving'}>
            <label>
              {copy('Язык уведомлений', 'Notification language')}
              <select
                value={patch.language ?? saved.language}
                onChange={(event) => change('language', event.target.value === 'en' ? 'en' : 'ru')}
              >
                <option value="ru">Русский</option>
                <option value="en">English</option>
              </select>
            </label>
            <label>
              {copy('Часовой пояс уведомлений', 'Notification time zone')}
              <TimeZoneSelect
                en={en}
                value={(patch.timeZone === undefined ? saved.timeZone : patch.timeZone) ?? ''}
                onChange={(value) => change('timeZone', value || null)}
                emptyLabel={copy('Не выбран (время в UTC)', 'Unspecified (show UTC)')}
              />
            </label>
            {(saved.detailsAvailable || saved.detailed) && (
              <>
                <label>
                  {copy('Подробные уведомления', 'Detailed notifications')}
                  <input
                    type="checkbox"
                    checked={patch.detailed ?? saved.detailed}
                    aria-describedby="notice-content-disclosure"
                    onChange={(event) => change('detailed', event.target.checked)}
                  />
                </label>
                <small id="notice-content-disclosure">
                  {copy(
                    'Разрешаю отправлять через выбранные каналы (Telegram или email через Resend) расписание с датами, временем и длительностью уроков, даты уроков и ссылки в уведомлениях о заданиях, суммы оплат с валютой и остаток занятий.',
                    'Allow my selected channels (Telegram or email via Resend) to receive lesson dates, times and durations in schedule notices, lesson dates and portal links in homework notices, and payment amounts, currencies and lesson balances.',
                  )}
                </small>
              </>
            )}
            <button
              type="submit"
              disabled={!Object.values(patch).some((value) => value !== undefined)}
            >
              {status === 'saving' ? copy('Сохраняем…', 'Saving…') : copy('Сохранить', 'Save')}
            </button>
          </fieldset>
        </form>
      ) : status === 'loading' ? (
        <p role="status">{copy('Загружаем…', 'Loading…')}</p>
      ) : null}
      {status === 'saved' && <p role="status">{copy('Настройки сохранены.', 'Settings saved.')}</p>}
      {status === 'error' && (
        <p role="alert">
          {saved
            ? copy('Не удалось сохранить настройки.', 'Could not save settings.')
            : copy('Не удалось загрузить настройки.', 'Could not load settings.')}
          {!saved && (
            <button
              className="sp-retry"
              onClick={() => {
                setStatus('loading');
                setAttempt((value) => value + 1);
              }}
            >
              {copy('Повторить', 'Retry')}
            </button>
          )}
        </p>
      )}
    </section>
  );
}
