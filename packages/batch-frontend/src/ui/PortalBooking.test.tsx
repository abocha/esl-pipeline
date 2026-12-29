import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { BookingCalendar } from './BookingCalendar';
import { PortalBooking } from './PortalBooking';
import { useBookingAttempt } from './useBookingAttempt';

const bookingRoute = {
  path: '/',
  Component: () => {
    const booking = useBookingAttempt({ lessons: [] });
    return <PortalBooking booking={booking} en zone="Asia/Ho_Chi_Minh" />;
  },
};
const view = {
  availability: 'known',
  slots: [],
  lessons: [{ id: 'fixture', startsAt: '2030-01-08T12:00:00Z', duration: 50 }],
  pending: [],
  duration: 50,
  notice: 12,
  move: 12,
  cancel: 12,
  lateCharge: false,
  noShowCharge: false,
};
function open() {
  return render(<RouterProvider router={createMemoryRouter([bookingRoute])} />);
}
afterEach(() => vi.unstubAllGlobals());
it('does not flash booking while capability is unknown, or after a disabled response', async () => {
  let resolve = (_result: Response) => {};
  const response = new Promise<Response>((done) => {
    resolve = done;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(() => response),
  );
  open();
  expect(screen.queryByRole('heading', { name: 'Book a lesson' })).toBeNull();
  await act(async () => resolve(new Response('', { status: 404 })));
  expect(screen.queryByRole('heading', { name: 'Book a lesson' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
it('tells the learner when availability was not read, but leaves cancellation and safe retry available', async () => {
  let commits = 0;
  const fetcher = vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      if (++commits === 1) throw Error('lost response');
      return Response.json({ state: 'succeeded' });
    }
    return Response.json({ ...view, availability: 'unavailable' });
  });
  vi.stubGlobal('fetch', fetcher);
  open();
  expect(await screen.findByText(/Availability could not be confirmed/)).toBeTruthy();
  expect(screen.queryByText(/No slots available/)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Move' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm cancellation' }));
  const recheck = await screen.findByRole('button', { name: 'Check the same request' });
  expect(screen.getByText(/Result uncertain/)).toBeTruthy();
  fireEvent.click(recheck);
  await waitFor(() => expect(commits).toBe(2));
  const writes = fetcher.mock.calls
    .filter((c) => c[1]?.method === 'POST')
    .map((c) => JSON.parse(String(c[1]!.body)));
  expect(writes[0]).toEqual(writes[1]);
});

it('keeps Saturday in its column when the next month starts on a closed Friday', () => {
  render(
    <BookingCalendar en zone="UTC" slots={['2026-12-30T09:00:00Z', '2027-01-02T09:00:00Z']} />,
  );
  const saturday = screen.getByRole('button', { name: 'Saturday 2 January' });
  expect(saturday.style.gridColumnStart).toBe('6');
});

it('tells apart the two equal clock times of the night the clocks go back', () => {
  render(
    <BookingCalendar
      en
      zone="America/New_York"
      slots={['2030-11-03T05:30:00.000Z', '2030-11-03T06:30:00.000Z']}
      onSlot={() => {}}
    />,
  );
  expect(screen.getByRole('button', { name: '01:30 GMT-4' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '01:30 GMT-5' })).toBeTruthy();
});
it.each([
  ['needs_review', 'scheduled', /did not confirm this request/],
  ['superseded', 'scheduled', /already closed/],
  ['resolved', 'scheduled', /already closed/],
  ['succeeded', 'canceled', /Lesson cancelled/],
  // Done, and then changed again before the check.
  ['succeeded', 'scheduled', /already closed/],
])(
  'does not call a checked request pending when it is %s and the lesson is %s',
  async (state, lesson, text) => {
    let writes = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        if (path.endsWith('/home'))
          return Response.json({ lessons: [{ id: 'fixture', status: lesson }] });
        if (init?.method !== 'POST') return Response.json(view);
        if (++writes === 1) throw Error('lost response');
        return Response.json({ id: 'stored', state }, { status: 202 });
      }),
    );
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm cancellation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check the same request' }));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText(/Cancelling the lesson/)).toBeNull();
  },
);
