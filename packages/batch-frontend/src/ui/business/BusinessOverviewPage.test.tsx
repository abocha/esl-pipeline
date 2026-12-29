import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { BusinessOverviewPage } from './BusinessOverviewPage';

const api = vi.hoisted(() => ({
  getBusinessStatsSurface: vi.fn(),
  getBusinessScheduleSurface: vi.fn(),
}));
vi.mock('../../utils/api', () => api);
vi.mock('../../context/WorkspaceTimezoneContext', () => ({
  useWorkspaceSettings: () => ({ reconcileTimezone }),
  useWorkspaceTimezone: () => 'Asia/Bangkok',
}));
const reconcileTimezone = async () => undefined;

const stats = {
  month: '2026-12',
  settings: { timezone: 'Asia/Bangkok' },
  currency: 'USD',
  collectedMinor: 48000,
  completedLessons: 12,
  taughtMinutes: 650,
  scheduledLessons: 4,
  scheduledMinutes: 200,
  noShowLessons: 1,
  canceledLessons: 2,
  forecastFrom: '2026-12-29',
  forecastTo: '2027-01-28',
  excludedCurrencies: [{ currency: 'EUR', amountMinor: 5000, paymentCount: 1 }],
  pipeline: [
    { studentId: 'mina', studentName: 'Mina', remainingCredits: 1, upcomingChargeableLessons: 3 },
  ],
};
const reminder = (studentId: string, studentName: string, type: string, copyText: string) => ({
  studentId,
  studentName,
  remainingCredits: studentId === 'mina' ? 1 : 6,
  type,
  copyText,
});
const schedule = {
  reminders: [
    reminder('mina', 'Mina', 'low_balance', 'Hi Mina, 1 credit left.'),
    reminder('jon', 'Jon', 'no_next_lesson', 'Hi Jon, when is our next lesson?'),
    reminder('sam', 'Sam', 'lesson_followup', 'Finish the follow-up.'),
  ],
  recentPayments: [
    {
      studentId: 'mina',
      studentName: 'Mina',
      amountMinor: 16000,
      currency: 'USD',
      receivedAt: '2026-12-20',
    },
  ],
};

describe('Business overview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getBusinessStatsSurface.mockResolvedValue(stats);
    api.getBusinessScheduleSurface.mockResolvedValue(schedule);
  });
  const mount = () =>
    render(
      <MemoryRouter>
        <BusinessOverviewPage />
      </MemoryRouter>,
    );

  it('lists each student to contact once and leaves lesson follow-ups to Your day', async () => {
    mount();
    const contact = within(await screen.findByRole('region', { name: 'Students to contact' }));
    expect(contact.getAllByRole('listitem')).toHaveLength(2);
    expect(contact.getByRole('link', { name: 'Mina' }).getAttribute('href')).toBe(
      '/students/mina/billing',
    );
    expect(contact.getByText('1 credit left · 3 upcoming')).toBeTruthy();
    expect(contact.getByText('Hi Mina, 1 credit left.')).toBeTruthy();
    expect(contact.getByRole('link', { name: 'Jon' }).getAttribute('href')).toBe(
      '/students/jon/schedule',
    );
    expect(contact.getByText('6 credits left · No next lesson')).toBeTruthy();
    expect(contact.queryByText('Sam')).toBeNull();
    expect(screen.getByText(/Not counted:.*1 payment/)).toBeTruthy();
    expect(screen.getByText('1 no-show · 2 canceled')).toBeTruthy();
  });

  it('keeps the loaded month readable when another month fails, then recovers', async () => {
    mount();
    fireEvent.change(await screen.findByLabelText('Month'), { target: { value: '2026-11' } });
    await waitFor(() =>
      expect(api.getBusinessStatsSurface).toHaveBeenLastCalledWith({ month: '2026-11' }),
    );
    api.getBusinessStatsSurface.mockRejectedValueOnce(new Error('Unavailable.'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Still showing December 2026');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });
});
