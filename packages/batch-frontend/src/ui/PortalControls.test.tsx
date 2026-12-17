import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { PortalBooking } from './PortalBooking';
import { StudentAccount, StudentSignIn } from './PortalControls';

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
  await screen.findByRole('button', { name: 'Allow bot messages' });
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
  render(
    <RouterProvider
      router={createMemoryRouter([
        { path: '/', element: <PortalBooking zone="Asia/Ho_Chi_Minh" en /> },
      ])}
    />,
  );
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
