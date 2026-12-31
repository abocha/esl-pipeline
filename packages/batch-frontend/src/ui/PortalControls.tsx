import { useEffect, useState } from 'react';
import './PortalControls.css';

import { portalRequest } from './portalRequest';

export function StudentSignIn({ en }: { en: boolean }) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const [options, setOptions] = useState<{ email: boolean; telegram: boolean }>(),
    [email, setEmail] = useState(''),
    [sent, setSent] = useState(false),
    [code, setCode] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState('');
  useEffect(() => {
    const c = new AbortController();
    portalRequest<{ email: boolean; telegram: boolean }>('auth/options', 'GET', undefined, c.signal)
      .then(setOptions)
      .catch(() => {});
    return () => c.abort();
  }, []);
  async function submit() {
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
          : sent
            ? t('Неверный или просроченный код.', 'Invalid or expired code.')
            : t('Не удалось запросить код.', 'Could not request a code.'),
      );
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="sp-controls">
      <a className="sp-sheet" href="/api/student/auth/google">
        {t('Войти через Google', 'Sign in with Google')}
      </a>
      {options?.telegram && (
        <a href="/api/student/auth/telegram">
          {t('Войти через Telegram', 'Sign in with Telegram')}
        </a>
      )}
      {options?.email && (
        <form
          className="sp-code"
          onSubmit={(ev) => {
            ev.preventDefault();
            void submit();
          }}
        >
          {!sent && new URLSearchParams(location.search).get('login') === 'not-enrolled' && (
            <small>
              {t(
                'Через Google можно войти с Gmail или рабочим аккаунтом Google. Для другой почты получите код.',
                'Google sign-in works for Gmail and Google work accounts. For any other address, get a code.',
              )}
            </small>
          )}
          {sent ? (
            <>
              <p>
                {t(
                  `Если преподаватель открыл доступ для ${email.trim()}, код придёт на эту почту. Введите его здесь в течение 10 минут.`,
                  `If your teacher approved ${email.trim()}, a code is on its way. Enter it here within 10 minutes.`,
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
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(ev) => setEmail(ev.target.value)}
              />
            </label>
          )}
          <button type="submit" className="sp-action" disabled={pending}>
            {sent ? t('Войти', 'Sign in') : t('Получить код', 'Email me a code')}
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
              {t('Запросить новый код', 'Request another code')}
            </button>
          )}
          {error && <p role="alert">{error}</p>}
        </form>
      )}
      <a href="https://eslpipeline.com/privacy/" target="_blank" rel="noopener noreferrer">
        {t('Политика конфиденциальности (на английском)', 'Privacy Policy')}
      </a>
      <a href="https://eslpipeline.com/terms/" target="_blank" rel="noopener noreferrer">
        {t('Условия использования (на английском)', 'Terms of Service')}
      </a>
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
type Pairing =
  { state: 'idle' | 'pending' } | { state: 'confirm'; account: string; pairing: string };

export function StudentAccount({ en }: { en: boolean }) {
  const t = (ru: string, eng: string) => (en ? eng : ru);
  const [account, setAccount] = useState<Account>(),
    [pending, setPending] = useState(false),
    [error, fail] = useState(new URLSearchParams(location.search).has('error')),
    [pairing, setPairing] = useState<Pairing>({ state: 'idle' }),
    [botUrl, setBotUrl] = useState('');
  const canPair = !!(account?.linked && account.canMessage && !account.messages);
  const waitingForBot = pairing.state === 'pending';
  useEffect(() => {
    const c = new AbortController();
    portalRequest<Account>('account', 'GET', undefined, c.signal)
      .then(setAccount)
      .catch(() => {
        if (!c.signal.aborted) fail(true);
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
  async function update(
    mode: 'link' | 'messages' | 'confirm' | 'unlink' | 'mute' | Partial<Account>,
  ) {
    if (!account || pending) return;
    setPending(true);
    fail(false);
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
      } else if (mode === 'unlink' || mode === 'mute') {
        await portalRequest('auth/telegram/remove', 'POST', { messagesOnly: mode === 'mute' });
        setPairing({ state: 'idle' });
        setBotUrl('');
        setAccount(await portalRequest<Account>('account'));
      } else {
        setAccount(
          await portalRequest<Account>('account', 'PUT', {
            homework: account.homework,
            schedule: account.schedule,
            ...mode,
          }),
        );
      }
    } catch {
      fail(true);
    } finally {
      setPending(false);
    }
  }
  // Settings stay focusable while saving, so the keyboard does not lose its place.
  const topic = (name: Topic, label: string) => (
    <label className={name === 'soonReminder' ? 'sp-nested' : undefined}>
      <input
        type="checkbox"
        checked={account?.[name] ?? false}
        disabled={!account?.verified}
        onChange={(ev) => void update({ [name]: ev.target.checked })}
      />
      <span>{label}</span>
    </label>
  );
  return (
    <section className="sp-controls" aria-busy={pending}>
      <h2>{t('Вход и уведомления', 'Sign-in and notifications')}</h2>
      {error && (
        <p role="alert">
          {t(
            'Не получилось сохранить изменения. Обновите страницу.',
            'Could not update settings. Refresh this page.',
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
                className="sp-action"
                disabled={pending || (!account.verified && !account.linked)}
                onClick={() => void update(account.linked ? 'unlink' : 'link')}
              >
                {account.linked
                  ? t('Отвязать Telegram', 'Disconnect Telegram')
                  : t('Подключить вход через Telegram', 'Connect Telegram sign-in')}
              </button>
              {account.messages && (
                <button disabled={pending} onClick={() => void update('mute')}>
                  {t('Не писать в Telegram', 'Stop bot messages')}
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
                    {account.schedule && account.delivery !== 'both' && (
                      <small>
                        {t(
                          'Если вас пригласили на урок в Google Календаре, об изменениях обычно пишет Google. Мы это не дублируем.',
                          'If you are invited to a lesson in Google Calendar, Google usually tells you about changes, so we do not repeat them.',
                        )}
                      </small>
                    )}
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
                        onChange={() => void update({ delivery })}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </fieldset>
              ) : (
                <small>
                  {account.messages
                    ? t('Уведомления приходят в Telegram.', 'Notifications go to Telegram.')
                    : t(
                        'Уведомления приходят на подтверждённую почту.',
                        'Notifications go to your verified email.',
                      )}
                </small>
              )}
            </>
          ) : (
            <small>{t('Уведомления отключены.', 'Notifications are turned off.')}</small>
          )}
        </>
      )}
    </section>
  );
}
