import { useEffect, useRef, useState } from 'react';
import './PortalControls.css';

import { portalRequest } from './portalRequest';

export function StudentSignIn({ en, login = null }: { en: boolean; login?: string | null }) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const [options, setOptions] = useState<{ email: boolean; telegram: boolean } | null>(),
    [email, setEmail] = useState(''),
    [sent, setSent] = useState(false),
    [code, setCode] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    if (options !== undefined) return;
    const c = new AbortController();
    portalRequest<{ email: boolean; telegram: boolean }>('auth/options', 'GET', undefined, c.signal)
      .then(setOptions)
      .catch(() => {
        if (!c.signal.aborted) setOptions(null);
      });
    return () => c.abort();
  }, [options]);
  async function submit() {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      if (sent) {
        await portalRequest('auth/email/verify', 'POST', { email, code });
        window.location.replace('/portal');
      } else {
        await portalRequest('auth/email/request', 'POST', { email });
        setSent(true);
      }
    } catch (err) {
      setError(
        err instanceof Error && err.message === '429'
          ? t('Слишком много попыток. Подождите минуту.', 'Too many attempts. Wait one minute.')
          : sent && err instanceof Error && err.message === '401'
            ? t('Неверный или просроченный код.', 'Invalid or expired code.')
            : sent
              ? t(
                  'Не удалось проверить код. Попробуйте ещё раз.',
                  'Could not verify the code. Try again.',
                )
              : t(
                  'Не удалось запросить код. Попробуйте ещё раз.',
                  'Could not request a code. Try again.',
                ),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="sp-controls">
      <h1>{sent ? t('Введите код', 'Enter your code') : t('Мои уроки', 'My lessons')}</h1>
      {!sent && (
        <>
          {login !== null ? (
            <p role="alert">
              {login === 'failed'
                ? t(
                    'Вход не завершён. Попробуйте ещё раз.',
                    'Sign-in was not completed. Try again.',
                  )
                : t(
                    'Этот аккаунт не подошёл. Войдите с адресом, для которого преподаватель открыл доступ.',
                    'This account did not match. Sign in with the address your teacher approved.',
                  )}
            </p>
          ) : (
            <p>
              {t(
                'Войдите с аккаунтом, для которого преподаватель открыл доступ.',
                'Sign in with the account your teacher approved.',
              )}
            </p>
          )}
          <a className="sp-provider" href="/api/student/auth/google">
            {t('Войти через Google', 'Sign in with Google')}
          </a>
          {options?.telegram && (
            <a className="sp-provider" href="/api/student/auth/telegram">
              {t('Войти через Telegram', 'Sign in with Telegram')}
            </a>
          )}
          {options === undefined && (
            <span role="status">{t('Проверяем способы входа…', 'Checking sign-in options…')}</span>
          )}
          {options === null && (
            <>
              <p role="alert">
                {t(
                  'Не удалось загрузить другие способы входа.',
                  'Could not load other sign-in options.',
                )}
              </p>
              <button
                type="button"
                onClick={() => {
                  setOptions(undefined);
                }}
              >
                {t('Повторить', 'Retry')}
              </button>
            </>
          )}
          {options?.email && <div className="sp-or">{t('или по почте', 'or use email')}</div>}
        </>
      )}
      {options?.email && (
        <form
          className="sp-code"
          onSubmit={(ev) => {
            ev.preventDefault();
            void submit();
          }}
        >
          {!sent && login === 'not-enrolled' && (
            <small id="email-recovery">
              {t(
                'Для первого входа через Google нужен Gmail или аккаунт Google Workspace. Для другой почты запросите код.',
                'First-time Google sign-in requires Gmail or Google Workspace. For any other address, request an email code.',
              )}
            </small>
          )}
          {sent ? (
            <>
              <p id="code-instructions">
                {t(
                  `Если преподаватель открыл доступ для ${email.trim()}, код придёт на эту почту. Введите 8 цифр в течение 10 минут.`,
                  `If your teacher approved ${email.trim()}, a code is on its way. Enter the 8 digits within 10 minutes.`,
                )}
              </p>
              <small>
                {t(
                  'Письма нет? Проверьте адрес и папку «Спам». Новый код можно запросить через минуту.',
                  'No email? Check the address and your spam folder. You can request a new code after a minute.',
                )}
              </small>
              <label>
                {t('Код из письма', 'Email code')}
                <input
                  id="learner-code"
                  aria-describedby="code-instructions"
                  autoFocus
                  readOnly={pending}
                  autoComplete="one-time-code"
                  inputMode="numeric"
                  required
                  pattern="[0-9]{8}"
                  maxLength={8}
                  value={code}
                  onChange={(ev) => setCode(ev.target.value.replace(/[^0-9]/g, ''))}
                />
              </label>
            </>
          ) : (
            <label>
              {t('Электронная почта', 'Email address')}
              <input
                id="learner-email"
                aria-describedby={login === 'not-enrolled' ? 'email-recovery' : undefined}
                type="email"
                readOnly={pending}
                autoComplete="email"
                required
                value={email}
                onChange={(ev) => setEmail(ev.target.value)}
              />
            </label>
          )}
          {error && <p role="alert">{error}</p>}
          <button type="submit" className="sp-action" disabled={pending} aria-live="polite">
            {pending
              ? sent
                ? t('Проверяем…', 'Verifying…')
                : t('Запрашиваем код…', 'Requesting code…')
              : sent
                ? t('Войти', 'Sign in')
                : t('Получить код', 'Email me a code')}
          </button>
          {sent && (
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                setSent(false);
                setCode('');
                setError('');
              }}
            >
              {t('Сменить адрес или запросить новый код', 'Change email or request a new code')}
            </button>
          )}
        </form>
      )}
      <div className="sp-access-legal">
        <a href="https://eslpipeline.com/privacy/" target="_blank" rel="noopener noreferrer">
          {t('Политика конфиденциальности (на английском)', 'Privacy Policy')}
        </a>
        <a href="https://eslpipeline.com/terms/" target="_blank" rel="noopener noreferrer">
          {t('Условия использования (на английском)', 'Terms of Service')}
        </a>
      </div>
    </div>
  );
}

type Account = {
  verified: boolean;
  linked: boolean;
  telegram: boolean;
  messages: boolean;
  canMessage: boolean;
  homework: boolean;
  schedule: boolean;
  payments: boolean;
  reminders: boolean;
  soonReminder: boolean;
  delivery: 'auto' | 'email' | 'both';
  homeworkAvailable: boolean;
  scheduleAvailable: boolean;
  paymentsAvailable: boolean;
  remindersAvailable: boolean;
};
type Topic = 'homework' | 'schedule' | 'payments' | 'reminders' | 'soonReminder';
type Choice = Partial<Pick<Account, Topic | 'delivery'>>;
type Pairing =
  { state: 'idle' | 'pending' } | { state: 'confirm'; account: string; pairing: string };

export function StudentAccount({
  en,
  leaving = false,
  onSaveState,
}: {
  en: boolean;
  leaving?: boolean;
  onSaveState?: (state: 'saving' | 'failed' | 'saved') => void;
}) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const [saved, setAccount] = useState<Account>(),
    [queue, setQueue] = useState<Choice[]>([]),
    [saveError, setSaveError] = useState<'topics' | 'delivery'>(),
    [telegramPending, setTelegramPending] = useState(false),
    [error, fail] = useState<'load' | 'telegram' | 'action' | null>(() =>
      new URLSearchParams(location.search).get('error') === 'telegram' ? 'telegram' : null,
    ),
    [pairing, setPairing] = useState<Pairing>({ state: 'idle' }),
    [botUrl, setBotUrl] = useState('');
  const nextChoice = queue[0];
  const alertRef = useRef<HTMLParagraphElement>(null);
  const pending = leaving || telegramPending || !!nextChoice;
  // Keep later taps visible over each server response. Turning reminders off clears both.
  const account = saved && { ...saved };
  if (account) {
    for (const change of queue) {
      Object.assign(account, change);
      if (!account.reminders) account.soonReminder = false;
    }
  }
  const canPair = !!(account?.linked && account.canMessage && !account.messages);
  const waitingForBot = pairing.state === 'pending';
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get('error') === 'telegram') {
      url.searchParams.delete('error');
      history.replaceState(history.state, '', url);
    }
    const c = new AbortController();
    portalRequest<Account>('account', 'GET', undefined, c.signal)
      .then(setAccount)
      .catch(() => {
        if (!c.signal.aborted) fail('load');
      });
    return () => c.abort();
  }, []);
  useEffect(() => {
    if (!canPair) return;
    const c = new AbortController();
    const refresh = () => {
      void portalRequest<Pairing>('auth/telegram/pairing', 'GET', undefined, c.signal)
        .then((next) => {
          if (c.signal.aborted) return;
          setPairing(next);
          if (next.state === 'idle') setBotUrl('');
        })
        .catch(() => {});
    };
    refresh();
    const interval = waitingForBot ? window.setInterval(refresh, 3000) : undefined;
    return () => {
      c.abort();
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [canPair, waitingForBot]);
  function choose(change: Choice) {
    if (!nextChoice) setSaveError(undefined);
    setQueue((choices) => [...choices, change]);
  }
  useEffect(() => {
    onSaveState?.(nextChoice ? 'saving' : saveError ? 'failed' : 'saved');
  }, [nextChoice, saveError, onSaveState]);
  useEffect(() => () => onSaveState?.('saved'), [onSaveState]);
  useEffect(() => {
    if (saveError) alertRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [saveError]);
  // Appending a choice never restarts the PUT in flight.
  useEffect(() => {
    // A hidden portal rechecks the session and remounts Settings on return.
    if (!nextChoice || document.hidden) return;
    const c = new AbortController();
    // AbortSignal.any/timeout are newer than the portal's supported browser targets.
    let disposed = false;
    const timeout = window.setTimeout(() => c.abort(), 15000);
    void portalRequest<Account>('account', 'PUT', nextChoice, c.signal)
      .then((account) => {
        if (!disposed) setAccount(account);
      })
      .catch((err: unknown) => {
        if (disposed) return;
        if (err instanceof Error && err.message === '401') setQueue([]);
        setSaveError(nextChoice.delivery ? 'delivery' : 'topics');
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (!disposed) setQueue((choices) => choices.slice(1));
      });
    return () => {
      disposed = true;
      window.clearTimeout(timeout);
      c.abort();
    };
  }, [nextChoice]);
  async function update(mode: 'link' | 'messages' | 'confirm' | 'unlink' | 'mute') {
    if (!account || pending) return;
    if (
      mode === 'unlink' &&
      !window.confirm(
        t(
          'Отвязать Telegram? Вход через Telegram и бот отключатся. Для уведомлений останется только почта. На других устройствах нужно будет войти снова.',
          'Disconnect Telegram? This disables Telegram sign-in and the bot, leaving only email for notifications. You’ll need to sign in again on other devices.',
        ),
      )
    )
      return;
    setTelegramPending(true);
    fail(null);
    try {
      if (mode === 'messages') {
        const { url } = await portalRequest<{ url: string }>('auth/telegram/pairing', 'POST', {});
        setBotUrl(url);
        setPairing({ state: 'pending' });
      } else if (mode === 'confirm') {
        if (pairing.state !== 'confirm') return;
        await portalRequest('auth/telegram/pairing/confirm', 'POST', { pairing: pairing.pairing });
        setAccount(await portalRequest<Account>('account'));
        setPairing({ state: 'idle' });
        setBotUrl('');
      } else if (mode === 'link') {
        const { url } = await portalRequest<{ url: string }>('auth/telegram/link', 'POST', {
          mode,
        });
        window.location.assign(url);
      } else {
        await portalRequest('auth/telegram/remove', 'POST', { messagesOnly: mode === 'mute' });
        setPairing({ state: 'idle' });
        setBotUrl('');
        setAccount(await portalRequest<Account>('account'));
      }
    } catch {
      fail('action');
    } finally {
      setTelegramPending(false);
    }
  }
  // Settings stay focusable while saving, so the keyboard does not lose its place.
  const topic = (name: Topic, label: string) => (
    <label className={name === 'soonReminder' ? 'sp-nested' : undefined}>
      <input
        type="checkbox"
        checked={account?.[name] ?? false}
        disabled={!account?.verified || telegramPending || leaving}
        onChange={(ev) => choose({ [name]: ev.target.checked })}
      />
      <span>{label}</span>
    </label>
  );
  const saveAlert = (
    <p role="alert" ref={alertRef}>
      {t(
        'Не все изменения удалось сохранить. Обновите страницу и проверьте настройки.',
        'Some changes may not have been saved. Refresh the page and check your settings.',
      )}
    </p>
  );
  return (
    <section className="sp-controls" aria-busy={pending}>
      <h2>{t('Вход и уведомления', 'Sign-in and notifications')}</h2>
      {error && (
        <p role="alert">
          {error === 'telegram'
            ? t(
                'Не удалось подключить вход через Telegram. Попробуйте ещё раз.',
                'Could not connect Telegram sign-in. Try again.',
              )
            : error === 'load'
              ? t(
                  'Не удалось загрузить настройки. Обновите страницу.',
                  'Could not load settings. Refresh this page.',
                )
              : t(
                  'Не удалось обновить настройки Telegram. Обновите страницу.',
                  'Could not update Telegram settings. Refresh this page.',
                )}
        </p>
      )}
      {account && (
        <>
          {!account.verified && (
            <p>
              {t(
                'Подтвердите почту, войдя по коду.',
                'Verify your email by signing in with a code.',
              )}
            </p>
          )}
          {account.telegram && (
            <div className="sp-choice">
              <button
                className={account.linked ? 'sp-quiet' : 'sp-action'}
                disabled={pending || (!account.verified && !account.linked)}
                onClick={() => void update(account.linked ? 'unlink' : 'link')}
              >
                {account.linked
                  ? t('Отвязать Telegram', 'Disconnect Telegram')
                  : t('Подключить вход через Telegram', 'Connect Telegram sign-in')}
              </button>
              {!account.linked && account.canMessage && (
                <small>
                  {t(
                    'После этого можно будет подключить уведомления в Telegram.',
                    'You can then connect the bot for Telegram notifications.',
                  )}
                </small>
              )}
              {account.messages && (
                <button disabled={pending} onClick={() => void update('mute')}>
                  {t('Отключить бота', 'Disconnect bot')}
                </button>
              )}
              {canPair && (
                <>
                  {pairing.state === 'confirm' && (
                    <div role="status">
                      <p>
                        {t('Отправлять уведомления сюда?', 'Send notifications to this account?')}{' '}
                        <bdi>{pairing.account}</bdi>
                      </p>
                      <button disabled={pending} onClick={() => void update('confirm')}>
                        {t('Подтвердить Telegram', 'Confirm Telegram')}
                      </button>
                    </div>
                  )}
                  {pairing.state === 'pending' && (
                    <>
                      {botUrl && (
                        <a href={botUrl} target="_blank" rel="noopener noreferrer">
                          {t('Открыть бота', 'Open bot')}
                        </a>
                      )}
                      <small role="status">
                        {!botUrl &&
                          t(
                            'Ждём ответа от бота. Если ссылка потерялась, создайте новую. ',
                            'Waiting for the bot. If you lost the link, create a new one. ',
                          )}
                        {t(
                          'Нажмите «Старт» в Telegram и вернитесь сюда.',
                          'Tap Start in Telegram, then return here.',
                        )}
                      </small>
                    </>
                  )}
                  <button disabled={pending} onClick={() => void update('messages')}>
                    {pairing.state === 'idle'
                      ? t('Подключить уведомления Telegram', 'Connect Telegram notifications')
                      : t('Создать новую ссылку', 'Create a new link')}
                  </button>
                </>
              )}
            </div>
          )}
          {account.homeworkAvailable ||
          account.scheduleAvailable ||
          account.paymentsAvailable ||
          account.remindersAvailable ? (
            <>
              <fieldset>
                <legend>{t('О чём сообщать', 'What to send')}</legend>
                {account.homeworkAvailable &&
                  topic('homework', t('Новая домашняя работа', 'New homework'))}
                {account.scheduleAvailable && (
                  <>
                    {topic('schedule', t('Изменения в расписании', 'Schedule changes'))}
                    <small>
                      {t(
                        'Если вас пригласили на урок в Google Календаре, Google может сообщать об изменениях независимо от этих настроек.',
                        'If you’re invited to a lesson in Google Calendar, Google may send updates regardless of these settings.',
                      )}
                      {account.delivery !== 'both' &&
                        t(' Мы их не дублируем.', ' We don’t duplicate those updates.')}
                    </small>
                  </>
                )}
                {account.paymentsAvailable &&
                  topic('payments', t('Преподаватель записал оплату', 'Payment recorded'))}
                {account.remindersAvailable && (
                  <>
                    {topic(
                      'reminders',
                      t('Напоминание за сутки до урока', 'Reminder a day before a lesson'),
                    )}
                    {account.reminders &&
                      topic('soonReminder', t('И ещё одно за час', 'And another an hour before'))}
                  </>
                )}
                {(saveError === 'topics' ||
                  (saveError === 'delivery' && !(account.messages && account.verified))) &&
                  saveAlert}
              </fieldset>
              {account.messages && account.verified ? (
                <fieldset>
                  <legend>{t('Куда присылать', 'Where to send')}</legend>
                  {(
                    [
                      ['auto', 'Telegram'],
                      ['email', t('Почта', 'Email')],
                      [
                        'both',
                        t(
                          'Telegram и почта — каждое уведомление дважды',
                          'Telegram and email — every notification twice',
                        ),
                      ],
                    ] as const
                  ).map(([delivery, label]) => (
                    <label key={delivery}>
                      <input
                        type="radio"
                        name="delivery"
                        checked={account.delivery === delivery}
                        disabled={telegramPending || leaving}
                        onChange={() => choose({ delivery })}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                  {saveError === 'delivery' && saveAlert}
                </fieldset>
              ) : account.verified ? (
                <small>
                  {t(
                    'Выбранные уведомления будут приходить на подтверждённую почту.',
                    'Selected notifications will go to your verified email.',
                  )}
                </small>
              ) : null}
              {nextChoice && <small>{t('Сохраняем…', 'Saving…')}</small>}
            </>
          ) : (
            <small>{t('Уведомления отключены.', 'Notifications are turned off.')}</small>
          )}
        </>
      )}
    </section>
  );
}
