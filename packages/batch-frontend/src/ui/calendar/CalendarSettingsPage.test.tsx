import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AssignmentNavigationGuardContext,
  type NavigationGuard,
} from '../shell/assignment-navigation-guard';
import { CalendarSettingsPage } from './CalendarSettingsPage';

const api = vi.hoisted(() => ({
  beginCalendarConnect: vi.fn(),
  disconnectLessonCalendar: vi.fn(),
  getCalendarConnection: vi.fn(),
  getCalendarSchedulingStatus: vi.fn(),
  getLessonCalendars: vi.fn(),
  keepCalendarLessonRecord: vi.fn(),
  requestCalendarSync: vi.fn(),
  selectLessonCalendar: vi.fn(),
}));
vi.mock('../../utils/api', () => api);
vi.mock('../../context/WorkspaceTimezoneContext', () => ({
  useWorkspaceSettings: () => ({ settings: { workspaceId: 'workspace-1' } }),
  useWorkspaceTimezone: () => 'Asia/Bangkok',
}));
vi.mock('./LearnerBookingSettings', () => ({
  LearnerBookingSettings: ({
    onEditsChange,
    leavePrompt,
  }: {
    onEditsChange: (edits: string) => void;
    leavePrompt: React.ReactNode;
  }) => (
    <>
      <input aria-label="Booking hours" onChange={() => onEditsChange('unsaved')} />
      {leavePrompt}
    </>
  ),
}));

const connection = {
  id: 'connection-1',
  calendarId: 'lessons',
  calendarName: 'Lessons',
  calendarTimezone: 'Asia/Bangkok',
  googleEmail: 'tutor@example.test',
  generation: 1,
  status: 'connected',
};
const connected = {
  enabled: true,
  canManage: true,
  canSchedule: true,
  unavailableReason: null,
  grant: { id: 'grant-1', googleEmail: 'tutor@example.test' },
  connection,
};
const healthy = { state: 'synced', operations: [], lastSyncedAt: null, errorCode: null };
const calendars = [
  { id: 'lessons', summary: 'Lessons', timeZone: 'Asia/Bangkok', accessRole: 'owner' },
  { id: 'shared', summary: 'Shared lessons', timeZone: 'Europe/London', accessRole: 'writer' },
];

let guard: NavigationGuard | null = null;
const mount = () =>
  render(
    <MemoryRouter initialEntries={['/business/calendar']}>
      <AssignmentNavigationGuardContext.Provider value={(next) => (guard = next)}>
        <CalendarSettingsPage />
      </AssignmentNavigationGuardContext.Provider>
    </MemoryRouter>,
  );

describe('Calendar & booking page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getCalendarConnection.mockResolvedValue(connected);
    api.getCalendarSchedulingStatus.mockResolvedValue(healthy);
    api.getLessonCalendars.mockResolvedValue({ calendars });
  });

  it('offers the calendars of a newly connected account and saves only the chosen one', async () => {
    const user = userEvent.setup();
    const disconnected = { ...connected, connection: null, grant: null };
    api.getCalendarConnection.mockResolvedValue(disconnected);
    api.getCalendarSchedulingStatus.mockResolvedValue({ ...healthy, state: 'disconnected' });
    const beforeOAuth = mount();
    expect(await screen.findByRole('button', { name: 'Connect Google' })).toBeTruthy();
    expect(screen.getByText(/Google grants access to events across your calendars/)).toBeTruthy();
    expect(api.getLessonCalendars).not.toHaveBeenCalled();
    beforeOAuth.unmount();

    // Google returns the tutor to this page with a grant and no calendar yet.
    api.getCalendarConnection.mockResolvedValue({ ...disconnected, grant: connected.grant });
    mount();
    const picker = within(await screen.findByRole('group', { name: 'Lesson calendar' }));
    const first = picker.getByRole('radio', { name: /^Lessons/ });
    await waitFor(() => expect(document.activeElement).toBe(first));
    const use = screen.getByRole<HTMLButtonElement>('button', { name: 'Use this calendar' });
    expect(use.disabled).toBe(true);
    await user.click(picker.getByRole('radio', { name: /Shared lessons.*London/ }));
    expect(api.selectLessonCalendar).not.toHaveBeenCalled();
    await user.click(use);
    await waitFor(() =>
      expect(api.selectLessonCalendar).toHaveBeenCalledWith('workspace-1', 'shared', false),
    );
  });

  it('replaces a connected calendar only after the consequence is confirmed', async () => {
    const user = userEvent.setup();
    mount();
    await user.click(await screen.findByRole('button', { name: 'Change calendar' }));
    const currentChoice = await screen.findByRole<HTMLInputElement>('radio', { name: /Current/ });
    expect(currentChoice.checked).toBe(true);
    const use = screen.getByRole<HTMLButtonElement>('button', { name: 'Use this calendar' });
    expect(use.disabled).toBe(true);
    expect(screen.queryByRole('checkbox', { name: /Existing lessons/ })).toBeNull();
    await user.click(screen.getByRole('radio', { name: /Shared lessons/ }));
    expect(use.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Existing lessons/ }));
    await user.click(use);
    await waitFor(() =>
      expect(api.selectLessonCalendar).toHaveBeenCalledWith('workspace-1', 'shared', true),
    );
  });

  it('disconnects only from the confirmation', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Google' }));
    const dialog = within(
      await screen.findByRole('dialog', { name: 'Disconnect Google Calendar?' }),
    );
    expect(api.disconnectLessonCalendar).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.disconnectLessonCalendar).toHaveBeenCalledWith('workspace-1'));
  });

  it('explains an unavailable calendar without controls that cannot work', async () => {
    api.getCalendarConnection.mockResolvedValue({
      ...connected,
      enabled: false,
      unavailableReason: 'google_calendar_disabled',
      connection: null,
      grant: null,
    });
    mount();
    expect(
      await screen.findByText('Google Calendar is turned off in this environment.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows open issues first and keeps the reviewed version of a past one', async () => {
    const past = {
      id: 'lesson-2',
      studentId: 'student-2',
      studentName: 'Jordan',
      kind: 'lesson',
      startsAt: '2026-11-02T08:00:00Z',
      errorCode: 'protected_lesson_changed',
      historical: true,
      reviewVersion: 'reviewed-version',
      details: { durationMinutes: 45 },
      lesson: { durationMinutes: 60, status: 'completed', consumesCredit: true },
    };
    const open = {
      id: 'lesson-3',
      studentName: 'Mina',
      kind: 'lesson',
      startsAt: '2026-11-03T08:00:00Z',
      errorCode: 'invitation_declined',
      eventUrl: 'https://calendar.google.com/calendar/event?eid=declined',
    };
    api.getCalendarSchedulingStatus.mockResolvedValue({
      ...healthy,
      state: 'needs_attention',
      errorCode: 'lesson_attention_required',
      issues: { items: [open, past], hasMore: false },
    });
    api.keepCalendarLessonRecord.mockImplementation(async () => {
      api.getCalendarSchedulingStatus.mockResolvedValue(healthy);
    });
    mount();
    const issues = within(await screen.findByRole('region', { name: 'Teaching calendar issues' }));
    expect(issues.getByText('Mina')).toBeTruthy();
    expect(issues.getByText('The lesson invitation was declined in Google Calendar.')).toBeTruthy();
    expect(issues.queryByText('Jordan')).toBeNull();
    fireEvent.click(screen.getByText('Past issues (1)'));
    expect(screen.getByText('ESL 60 min · Google 45 min')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open lesson' }).getAttribute('href')).toBe(
      '/students/student-2/schedule#lesson-lesson-2',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Keep ESL record' }));
    await waitFor(() => expect(screen.queryByText('Past issues (1)')).toBeNull());
    expect(api.keepCalendarLessonRecord).toHaveBeenCalledWith(
      'workspace-1',
      'lesson-2',
      'reviewed-version',
    );
  });

  it('asks before leaving or resetting unsaved booking hours', async () => {
    mount();
    const hours = await screen.findByLabelText<HTMLInputElement>('Booking hours');
    expect(await guard!('/day')).toBe(true);
    fireEvent.change(hours, { target: { value: '08:15' } });
    expect(await guard!('/business/calendar')).toBe(true);

    let leaving = guard!('/day');
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(await leaving).toBe(false);
    expect(hours.value).toBe('08:15');

    fireEvent.click(screen.getByRole('button', { name: 'Change calendar' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
    await act(async () => {});
    expect(api.getLessonCalendars).not.toHaveBeenCalled();

    leaving = guard!('/day');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(await leaving).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Booking hours').value).toBe('');
  });
});
