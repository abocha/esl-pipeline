import { render, screen, waitFor } from '@testing-library/react';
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

it('sends only the changed choice next to the two older ones and shows what the server saved', async () => {
  const user = userEvent.setup();
  let account = {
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
  const saved: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'PUT') {
        const change = JSON.parse(String(init.body));
        saved.push(change);
        account = { ...account, ...change };
      }
      return Response.json(account);
    }),
  );
  render(<StudentAccount en />);
  const both = await screen.findByRole('radio', { name: /Telegram and email/ });
  expect((both as HTMLInputElement).checked).toBe(false);
  expect(screen.queryByRole('checkbox', { name: /hour before/ })).toBeNull();
  await user.click(both);
  await waitFor(() => expect((both as HTMLInputElement).checked).toBe(true));
  await user.click(screen.getByRole('checkbox', { name: /day before/ }));
  await user.click(await screen.findByRole('checkbox', { name: /hour before/ }));
  await waitFor(() => expect(saved).toHaveLength(3));
  const older = { homework: true, schedule: false };
  expect(saved).toEqual([
    { ...older, delivery: 'both' },
    { ...older, reminders: true },
    { ...older, soonReminder: true },
  ]);
});
