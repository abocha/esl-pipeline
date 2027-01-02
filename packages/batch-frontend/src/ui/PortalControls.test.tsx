import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { PortalBooking } from './PortalBooking';
import { StudentAccount, StudentSignIn } from './PortalControls';
import { useBookingAttempt } from './useBookingAttempt';

const bookingRoute = {
  path: '/',
  Component: () => {
    const booking = useBookingAttempt({ lessons: [] });
    return <PortalBooking booking={booking} en zone="Asia/Ho_Chi_Minh" />;
  },
};
afterEach(() => vi.unstubAllGlobals());
it('recovers provider options after a failure without enabling unapproved methods', async () => {
  const user = userEvent.setup();
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(new Response('', { status: 503 }))
      .mockResolvedValueOnce(Response.json({ telegram: true, email: false })),
  );
  render(<StudentSignIn en />);
  const retry = await screen.findByRole('button', { name: 'Retry' });
  expect(screen.queryByRole('link', { name: /Telegram/ })).toBeNull();
  await user.click(retry);
  expect((await screen.findByRole('link', { name: /Telegram/ })).getAttribute('href')).toBe(
    '/api/student/auth/telegram',
  );
  expect(screen.queryByLabelText('Email address')).toBeNull();
});
it('keeps a neutral response after a code request and handles an expired code', async () => {
  const user = userEvent.setup();
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ email: true, telegram: false }))
    .mockResolvedValueOnce(Response.json({ ok: true }, { status: 202 }))
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  vi.stubGlobal('fetch', fetcher);
  render(<StudentSignIn en />);
  expect(screen.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href')).toBe(
    'https://eslpipeline.com/privacy/',
  );
  await user.type(await screen.findByLabelText('Email address'), 'anna@example.test');
  await user.click(screen.getByRole('button', { name: 'Email me a code' }));
  await screen.findByText(/If your teacher approved/);
  expect(screen.queryByText(/Telegram/)).toBeNull();
  await user.type(screen.getByLabelText('Email code'), '01234567');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  expect((await screen.findByRole('alert')).textContent).toContain('expired');
  expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({
    email: 'anna@example.test',
    code: '01234567',
  });
});
it('does not equate linking Telegram with notification permission', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json({
        verified: true,
        linked: true,
        telegram: true,
        messages: false,
        canMessage: true,
        homeworkAvailable: true,
        homework: false,
      }),
    ),
  );
  render(<StudentAccount en />);
  await screen.findByRole('button', { name: 'Connect Telegram notifications' });
  expect(screen.getByText(/verified email/)).toBeTruthy();
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
});
it('shows the local time, asks for approval inside the cancellation window and never claims a confirmed cancellation', async () => {
  const user = userEvent.setup();
  const startsAt = new Date(Date.now() + 3600000).toISOString();
  const view = {
    slots: [],
    lessons: [{ id: 'lesson', startsAt, duration: 50 }],
    duration: 50,
    notice: 12,
    move: 12,
    cancel: 12,
    lateCharge: true,
    noShowCharge: true,
    pending: [],
  };
  const fetcher = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json(init.method === 'POST' ? { state: 'review' } : view),
  );
  vi.stubGlobal('fetch', fetcher);
  render(<RouterProvider router={createMemoryRouter([bookingRoute])} />);
  await user.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(screen.queryByText('Confirm cancellation')).toBeNull();
  expect(screen.getByText(/no automatic charge/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Ask for approval' }));
  await waitFor(() =>
    expect(screen.getByRole('status').textContent).toContain('original lesson stays scheduled'),
  );
  const sent = fetcher.mock.calls.find(([, init]) => init.method === 'POST')![1];
  expect(JSON.parse(String(sent.body))).toEqual({
    key: expect.any(String),
    action: 'cancel',
    lessonId: 'lesson',
    expectedStartsAt: startsAt,
  });
});

it('shows a Start link and enables Telegram only after the browser confirms the named account', async () => {
  const user = userEvent.setup();
  const pairing = 'a'.repeat(64);
  let issued = false,
    enabled = false;
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/account')) {
      return Response.json({
        verified: true,
        linked: true,
        telegram: true,
        messages: enabled,
        canMessage: true,
        homework: false,
        schedule: false,
        delivery: 'auto',
        homeworkAvailable: true,
        scheduleAvailable: false,
      });
    }
    if (url.endsWith('/pairing/confirm') && init.method === 'POST') {
      enabled = true;
      return new Response(null, { status: 204 });
    }
    if (init.method === 'POST') {
      issued = true;
      return Response.json({ url: 'https://t.me/learner_test_bot?start=fixture' });
    }
    return Response.json(
      issued ? { state: 'confirm', account: '@fixture_user', pairing } : { state: 'idle' },
    );
  });
  vi.stubGlobal('fetch', fetcher);
  render(<StudentAccount en />);
  await user.click(await screen.findByRole('button', { name: 'Connect Telegram notifications' }));
  expect(await screen.findByText('@fixture_user')).toBeTruthy();
  expect(screen.getByText(/go to your verified email/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Confirm Telegram' }));
  const place = await screen.findByRole('radio', { name: 'Telegram' });
  expect((place as HTMLInputElement).checked).toBe(true);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith('/telegram/link'))).toBe(false);
  expect(fetcher.mock.calls.find(([url]) => url.endsWith('/pairing/confirm'))?.[1].body).toBe(
    JSON.stringify({ pairing }),
  );
});

const connected = {
  verified: true,
  linked: true,
  telegram: true,
  messages: true,
  canMessage: true,
  homework: true,
  schedule: false,
  payments: false,
  reminders: false,
  soonReminder: false,
  delivery: 'auto',
  homeworkAvailable: true,
  scheduleAvailable: true,
  paymentsAvailable: true,
  remindersAvailable: true,
};
it('shows rapid choices immediately and saves them in order without resending stale consent', async () => {
  const user = userEvent.setup();
  let account = { ...connected };
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const saved: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'PUT') {
        const change = JSON.parse(String(init.body));
        saved.push(change);
        if (saved.length === 1) await slow;
        account = { ...account, ...change };
      }
      return Response.json(account);
    }),
  );
  const view = render(<StudentAccount en />);
  const both = await screen.findByRole('radio', { name: /Telegram and email/ });
  expect((both as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByRole('checkbox', { name: /hour before/ })).toBeNull();
  // Another device revoked consent after this screen loaded.
  account.homework = false;
  await user.click(screen.getByLabelText('Payment recorded'));
  await user.click(screen.getByRole('checkbox', { name: /day before/ }));
  await user.click(screen.getByRole('checkbox', { name: /hour before/ }));
  await user.click(both);
  expect(document.activeElement).toBe(both);
  expect((both as HTMLInputElement).checked).toBe(true);
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(4);
  expect(saved).toEqual([{ payments: true }]);
  release();
  await waitFor(() => expect(saved).toHaveLength(4));
  expect(saved).toEqual([
    { payments: true },
    { reminders: true },
    { soonReminder: true },
    { delivery: 'both' },
  ]);
  expect(document.activeElement).toBe(both);
  expect((screen.getByLabelText('New homework') as HTMLInputElement).checked).toBe(false);
  view.unmount();
  render(<StudentAccount en />);
  await screen.findByRole('radio', { name: /Telegram and email/, checked: true });
  expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(3);
});

it('saves a notification choice without the newer AbortSignal static methods', async () => {
  const user = userEvent.setup();
  const any = Object.getOwnPropertyDescriptor(AbortSignal, 'any');
  const timeout = Object.getOwnPropertyDescriptor(AbortSignal, 'timeout');
  Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined });
  Object.defineProperty(AbortSignal, 'timeout', { configurable: true, value: undefined });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(connected))
    .mockResolvedValueOnce(Response.json({ ...connected, payments: true }));
  vi.stubGlobal('fetch', fetcher);
  try {
    render(<StudentAccount en />);
    await user.click(await screen.findByLabelText('Payment recorded'));
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Saving…')).toBeNull());
    expect(screen.getByRole('checkbox', { name: 'Payment recorded', checked: true })).toBeTruthy();
    expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({ payments: true });
  } finally {
    if (any) Object.defineProperty(AbortSignal, 'any', any);
    else Reflect.deleteProperty(AbortSignal, 'any');
    if (timeout) Object.defineProperty(AbortSignal, 'timeout', timeout);
    else Reflect.deleteProperty(AbortSignal, 'timeout');
  }
});

it('rolls back a failed channel change, keeps the next edit and reports the failure beside the channels', async () => {
  const user = userEvent.setup();
  let rejectSave!: () => void;
  const failure = new Promise<Response>((_resolve, reject) => {
    rejectSave = () => reject(new Error('offline'));
  });
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(connected))
    .mockReturnValueOnce(failure)
    .mockResolvedValueOnce(Response.json({ ...connected, schedule: true }));
  vi.stubGlobal('fetch', fetcher);
  render(<StudentAccount en />);
  const places = within(await screen.findByRole('group', { name: 'Where to send' }));
  await user.click(places.getByLabelText('Email'));
  await user.click(screen.getByLabelText('Schedule changes'));
  expect(places.getByRole('radio', { checked: true })).toBe(places.getByLabelText('Email'));
  rejectSave();
  await places.findByRole('alert');
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  expect(JSON.parse(fetcher.mock.calls[2]![1].body)).toEqual({ schedule: true });
  expect(places.getByRole('radio', { checked: true })).toBe(places.getByLabelText('Telegram'));
  expect(screen.getByRole('checkbox', { name: 'Schedule changes', checked: true })).toBeTruthy();
  expect(places.getByRole('alert')).toBeTruthy();
});

it('requires confirmation before removing Telegram sign-in and consumes the callback error once', async () => {
  const user = userEvent.setup();
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal('confirm', confirm);
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(Response.json(connected))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ ...connected, linked: false, messages: false }))
    .mockResolvedValueOnce(Response.json({ ...connected, linked: false, messages: false }));
  vi.stubGlobal('fetch', fetcher);
  const original = location.href;
  history.replaceState(null, '', '/portal?tab=settings&error=telegram#account');
  try {
    const view = render(<StudentAccount en={false} />);
    const disconnect = await screen.findByRole('button', { name: 'Отвязать Telegram' });
    expect(screen.getByRole('alert').textContent).toContain('Telegram');
    expect(location.search + location.hash).toBe('?tab=settings#account');
    await user.click(disconnect);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await user.click(disconnect);
    await screen.findByRole('button', { name: 'Подключить вход через Telegram' });
    expect(fetcher.mock.calls[1]![0]).toBe('/api/student/auth/telegram/remove');
    expect(JSON.parse(fetcher.mock.calls[1]![1].body)).toEqual({ messagesOnly: false });
    view.unmount();
    render(<StudentAccount en={false} />);
    await screen.findByRole('button', { name: 'Подключить вход через Telegram' });
    expect(screen.queryByRole('alert')).toBeNull();
  } finally {
    history.replaceState(null, '', original);
  }
});
