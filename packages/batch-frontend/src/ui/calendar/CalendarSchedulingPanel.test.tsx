import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useWorkspaceTimezone,
  WorkspaceTimezoneProvider,
} from '../../context/WorkspaceTimezoneContext';
import { StudioV2Provider } from '../studio-v2/StudioV2Context';
import { CalendarSchedulingPanel } from './CalendarSchedulingPanel';

const api = vi.hoisted(() => ({
  getBusinessSettings: vi.fn(),
  getCalendarConnection: vi.fn(),
  getCalendarSchedulingStatus: vi.fn(),
  getCalendarSetup: vi.fn(),
  createCalendarSetup: vi.fn(),
  retryCalendarOperation: vi.fn(),
  beginCalendarConnect: vi.fn(),
  getLessonCalendars: vi.fn(),
  selectLessonCalendar: vi.fn(),
  disconnectLessonCalendar: vi.fn(),
  requestCalendarSync: vi.fn(),
  keepCalendarLessonRecord: vi.fn(),
  getCalendarUnlinkedEvents: vi.fn(),
  bindCalendarEvent: vi.fn(),
  updateStudentProfile: vi.fn(),
  reviewCalendarOperation: vi.fn(),
  adoptCalendarOperation: vi.fn(),
}));
vi.mock('../../utils/api', () => api);
vi.mock('./LearnerBookingSettings', () => ({
  LearnerBookingSettings: ({ onEditsChange }: { onEditsChange?: (edits: string) => void }) => (
    <>
      <p>Learner booking settings</p>
      <input aria-label="Booking hours" />
      <button type="button" onClick={() => onEditsChange?.('unsaved')}>
        Edit booking
      </button>
      <button type="button" onClick={() => onEditsChange?.('saving')}>
        Save booking
      </button>
    </>
  ),
}));
const refreshLedger = vi.fn().mockResolvedValue(undefined);
const child = (id: string, slotIndex: number, state = 'succeeded') => ({
  id,
  parentId: 'setup-1',
  kind: 'create',
  state,
  errorCode: state === 'needs_review' ? 'membership_lost' : null,
  slotIndex,
  eventUrl:
    state === 'succeeded' ? 'https://calendar.google.com/calendar/event?eid=synthetic' : null,
});
const props = {
  workspaceId: 'workspace-1',
  studentId: 'student-1',
  studentName: 'Alex',
  timezone: 'Asia/Bangkok',
  defaultDurationMinutes: 50,
  onLedgerRefresh: refreshLedger,
};

const studio = (panel: ReactNode) => (
  <MemoryRouter>
    <StudioV2Provider enabled>{panel}</StudioV2Provider>
  </MemoryRouter>
);
const renderStudio = (panel: ReactNode) => render(studio(panel));

describe('Google Calendar scheduling panel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    api.getCalendarConnection.mockResolvedValue({
      enabled: true,
      canManage: true,
      canSchedule: true,
      unavailableReason: null,
      grant: { id: 'grant-1', googleEmail: 'tutor@example.test' },
      connection: {
        id: 'connection-1',
        workspaceId: 'workspace-1',
        calendarId: 'calendar-1',
        calendarName: 'Lessons',
        calendarTimezone: 'Asia/Bangkok',
        googleEmail: 'tutor@example.test',
        generation: 1,
        status: 'connected',
        lastSyncedAt: null,
        errorCode: null,
      },
    });
    api.getCalendarSchedulingStatus.mockResolvedValue({
      state: 'synced',
      connectionId: 'connection-1',
      calendarName: 'Lessons',
      googleEmail: 'tutor@example.test',
      lastSyncedAt: null,
      errorCode: null,
      operations: [],
    });
    const setup = {
      id: 'setup-1',
      operations: [child('monday', 0), child('friday', 1, 'needs_review')],
    };
    api.createCalendarSetup.mockResolvedValue(setup);
    api.getCalendarSetup.mockResolvedValue(setup);
  });

  it('keeps the sync action busy until Calendar reports success separately', async () => {
    vi.useFakeTimers();
    try {
      const previous = new Date(Date.now() - 600_000).toISOString();
      const calendarStatus = { connectionId: 'connection-1', errorCode: null };
      api.getCalendarSchedulingStatus.mockResolvedValue({
        ...calendarStatus,
        state: 'synced',
        lastSyncedAt: previous,
        operations: [],
      });
      let acceptSync!: () => void;
      api.requestCalendarSync.mockImplementationOnce(
        () => new Promise<void>((resolve) => (acceptSync = resolve)),
      );
      const page = render(<CalendarSchedulingPanel {...props} />);
      await act(async () => {});

      fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
      expect(screen.getByRole('button', { name: 'Syncing…' })).toHaveProperty('disabled', true);
      expect(screen.getByRole('status').textContent).toBe('Up to date · 10m ago');

      api.getCalendarSchedulingStatus.mockResolvedValue({
        ...calendarStatus,
        state: 'syncing',
        lastSyncedAt: previous,
        operations: [{ id: 'manual-sync', kind: 'sync', state: 'pending' }],
      });
      await act(async () => acceptSync());
      expect(screen.getByRole('button', { name: 'Syncing…' })).toHaveProperty('disabled', true);
      expect(screen.getByRole('status').textContent).toBe('Syncing');

      const completedAt = new Date().toISOString();
      api.getCalendarSchedulingStatus.mockImplementation(async () => ({
        ...calendarStatus,
        state: 'synced',
        lastSyncedAt: completedAt,
        operations: [],
      }));
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByRole('button', { name: 'Sync now' })).toHaveProperty('disabled', false);
      expect(screen.getByRole('status').textContent).toBe('Up to date · just now');
      await act(async () => vi.advanceTimersByTimeAsync(115_000));
      expect(screen.getByRole('status').textContent).toBe('Up to date · 2m ago');

      api.getCalendarSchedulingStatus.mockResolvedValue({
        ...calendarStatus,
        state: 'synced',
        lastSyncedAt: '2020-01-01T00:00:00.000Z',
        operations: [],
      });
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(screen.getByRole('status').textContent).toBe('Up to date');
      expect(api.requestCalendarSync).toHaveBeenCalledOnce();
      page.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps the v2 scheduling draft across drawer dismissals and the event picker', async () => {
    api.getCalendarUnlinkedEvents.mockResolvedValue({ events: [], nextPageToken: null });
    renderStudio(
      <CalendarSchedulingPanel {...props} studentName="Александр" invitationName="Alex" />,
    );
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByRole('button', { name: 'Schedule lesson for Александр' }));
    expect((screen.getByLabelText('Invitation title') as HTMLInputElement).value).toBe(
      'English lesson — Alex',
    );
    fireEvent.change(screen.getByLabelText('Invitation title'), {
      target: { value: 'Friday practice' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Link existing event' }));
    expect(screen.queryByLabelText('Invitation title')).toBeNull();
    expect(await screen.findByText('No unlinked Google events.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Schedule lesson' }));
    expect((screen.getByLabelText('Invitation title') as HTMLInputElement).value).toBe(
      'Friday practice',
    );
    fireEvent.click(screen.getByRole('button', { name: /Close/ }));
    expect(screen.queryByLabelText('Invitation title')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Schedule lesson for Александр' }));
    expect((screen.getByLabelText('Invitation title') as HTMLInputElement).value).toBe(
      'Friday practice',
    );
    expect(api.createCalendarSetup).not.toHaveBeenCalled();
  });
  it('shows the connection above all students only when it needs the tutor', async () => {
    const { studentId, studentName, ...allStudents } = props;
    const healthy = renderStudio(<CalendarSchedulingPanel {...allStudents} />);
    await waitFor(() => expect(api.getCalendarSchedulingStatus).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText('Teaching calendar')).toBeNull();
    // Picking a student for a new lesson must not move the page behind the drawer.
    healthy.rerender(
      studio(
        <CalendarSchedulingPanel
          {...props}
          scheduling={{ studentField: 'Change student', onClose: vi.fn() }}
        />,
      ),
    );
    expect(await screen.findByLabelText('Invitation title')).toBeTruthy();
    expect(screen.queryByText('Teaching calendar')).toBeNull();
    healthy.unmount();
    api.getCalendarSchedulingStatus.mockResolvedValue({
      state: 'reconnect_required',
      operations: [],
    });
    renderStudio(<CalendarSchedulingPanel {...allStudents} />);
    expect(await screen.findByText('Reconnect required')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Review calendar issues' }).getAttribute('href')).toBe(
      '/business/calendar',
    );
  });

  it('holds an issue link until booking edits are kept or discarded', async () => {
    api.getCalendarSchedulingStatus.mockResolvedValue({
      state: 'needs_attention',
      errorCode: 'lesson_attention_required',
      operations: [],
      issues: {
        items: [
          {
            id: 'lesson-2',
            studentId: 'student-2',
            studentName: 'Jordan',
            kind: 'lesson',
            startsAt: '2026-11-02T08:00:00Z',
            errorCode: 'invitation_declined',
            eventUrl: null,
          },
        ],
        hasMore: false,
      },
    });
    const Location = () => <output>{useLocation().pathname}</output>;
    render(
      <MemoryRouter initialEntries={['/start']}>
        <Location />
        <CalendarSchedulingPanel {...props} />
      </MemoryRouter>,
    );
    const link = await screen.findByRole('link', { name: 'Open lesson' });
    fireEvent.change(screen.getByLabelText('Booking hours'), { target: { value: '08:15' } });
    fireEvent.click(screen.getByText('Edit booking'));
    link.focus();
    fireEvent.click(link);
    expect(screen.getByText('/start')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText<HTMLInputElement>('Booking hours').value).toBe('08:15');
    expect(document.activeElement).toBe(link);

    fireEvent.click(link);
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByText('/students/student-2/schedule-billing')).toBeTruthy();
    // The legacy panel stays mounted, so discarding has to reset the settings itself.
    expect(screen.queryByDisplayValue('08:15')).toBeNull();
  });

  it('opens the v2 event picker directly and links only the chosen event', async () => {
    api.getCalendarUnlinkedEvents.mockResolvedValue({
      events: [
        { id: 'event-a', title: 'Conversation practice', startsAt: '2030-01-08T03:00:00Z' },
        { id: 'event-b', title: 'Weekly English lesson', startsAt: '2030-01-09T03:00:00Z' },
      ],
      nextPageToken: null,
    });
    api.bindCalendarEvent.mockResolvedValue(undefined);
    renderStudio(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByRole('button', { name: 'Schedule lesson for Alex' }));
    expect(api.getCalendarUnlinkedEvents).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Link existing event' }));
    expect(screen.queryByLabelText('Invitation title')).toBeNull();
    const event = await screen.findByRole('button', { name: 'Link Weekly English lesson to Alex' });
    expect(api.bindCalendarEvent).not.toHaveBeenCalled();
    fireEvent.click(event);
    expect(await screen.findByText('Linked “Weekly English lesson” to Alex.')).toBeTruthy();
    expect(api.bindCalendarEvent).toHaveBeenCalledWith('workspace-1', 'student-1', 'event-b');
    expect(screen.getByRole('button', { name: 'Link Conversation practice to Alex' })).toBeTruthy();
  });
  it('sends a tutor without a calendar to the page that connects one', async () => {
    api.getCalendarConnection.mockResolvedValue({
      enabled: true,
      canManage: true,
      canSchedule: true,
      connection: null,
      grant: null,
    });
    api.getCalendarSchedulingStatus.mockResolvedValue({ state: 'disconnected', operations: [] });
    renderStudio(<CalendarSchedulingPanel {...props} routeHash="#teaching-calendar" />);
    const drawer = within(screen.getByRole('dialog', { name: 'Teaching calendar' }));
    const setUp = await drawer.findByRole('link', { name: 'Set up Google Calendar' });
    expect(setUp.getAttribute('href')).toBe('/business/calendar');
    expect(drawer.queryByLabelText('Invitation title')).toBeNull();
    expect(drawer.queryByRole('button', { name: 'Link existing event' })).toBeNull();
  });
  it('opens the v2 drawer for the teaching calendar deep link', async () => {
    window.history.replaceState(null, '', '#teaching-calendar');
    try {
      renderStudio(<CalendarSchedulingPanel {...props} />);
      expect(screen.getByRole('dialog', { name: 'Teaching calendar' })).toBeTruthy();
      expect(await screen.findByLabelText('Invitation title')).toBeTruthy();
    } finally {
      window.history.replaceState(null, '', window.location.pathname);
    }
  });
  it('does not open a hidden drawer for attention or a deep link', async () => {
    api.getCalendarSchedulingStatus.mockResolvedValue({
      state: 'reconnect_required',
      operations: [],
    });
    const view = renderStudio(
      <CalendarSchedulingPanel
        {...props}
        presentationActive={false}
        routeHash="#teaching-calendar"
      />,
    );
    await screen.findByText('Reconnect required');
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(studio(<CalendarSchedulingPanel {...props} presentationActive routeHash="" />));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('does not retain an inactive deep link after its hash is removed', async () => {
    const view = renderStudio(
      <CalendarSchedulingPanel
        {...props}
        presentationActive={false}
        routeHash="#teaching-calendar"
      />,
    );
    await screen.findByText('Up to date');
    view.rerender(studio(<CalendarSchedulingPanel {...props} presentationActive routeHash="" />));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('offers no retry or adoption for a request Google rejected', async () => {
    const setup = {
      id: 'setup-1',
      operations: [{ ...child('friday', 0, 'needs_review'), errorCode: 'write_rejected' }],
    };
    api.createCalendarSetup.mockResolvedValue(setup);
    api.getCalendarSetup.mockResolvedValue(setup);
    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await screen.findByText(/Google rejected this request, so nothing was saved/);
    expect(screen.queryByRole('button', { name: /Retry row|Review row/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Start another setup' })).toHaveProperty(
      'disabled',
      false,
    );
  });
  it('creates Monday and Friday independently with email invitations on by default and opt-out available', async () => {
    render(<CalendarSchedulingPanel {...props} email="student@example.test" />);
    await screen.findByText('Up to date');
    expect(
      (screen.getByRole('checkbox', { name: /Send invitation/ }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add weekly row' }));
    const rows = screen.getAllByRole('group', { name: /Lesson row/ });
    expect(rows).toHaveLength(2);
    expect((within(rows[0]!).getByLabelText('Weekday') as HTMLSelectElement).value).toBe('1');
    expect((within(rows[0]!).getByLabelText('Local time') as HTMLInputElement).value).toBe('11:00');
    expect((within(rows[1]!).getByLabelText('Weekday') as HTMLSelectElement).value).toBe('5');
    expect((within(rows[1]!).getByLabelText('Local time') as HTMLInputElement).value).toBe('09:00');
    fireEvent.click(screen.getByRole('checkbox', { name: /Send invitation/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledOnce());
    expect(api.createCalendarSetup.mock.calls[0]?.slice(0, 3)).toEqual([
      'workspace-1',
      'student-1',
      expect.objectContaining({
        timezone: 'Asia/Bangkok',
        sendInvitation: false,
        slots: [
          expect.objectContaining({
            kind: 'weekly',
            weekday: 1,
            localTime: '11:00',
            durationMinutes: 50,
          }),
          expect.objectContaining({
            kind: 'weekly',
            weekday: 5,
            localTime: '09:00',
            durationMinutes: 50,
          }),
        ],
      }),
    ]);
    await screen.findByText(/Lesson row 2: Needs review/);
    expect(screen.getByRole('link', { name: 'Open in Google' }).getAttribute('href')).toContain(
      'calendar.google.com',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry row 2' }));
    await waitFor(() =>
      expect(api.retryCalendarOperation).toHaveBeenCalledWith('workspace-1', 'friday'),
    );
    expect(api.createCalendarSetup).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Retry row 1' })).toBeNull();
  });
  it('preserves the immutable request and idempotency key across an uncertain response and reload', async () => {
    api.createCalendarSetup.mockRejectedValueOnce(new Error('Response lost'));
    const first = render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    const invitation = screen.getByRole('checkbox', {
      name: /Send invitation/,
    }) as HTMLInputElement;
    expect(invitation.checked).toBe(false);
    expect(invitation.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Invitation title'), {
      target: { value: 'Captured Tuesday lesson' },
    });
    fireEvent.change(screen.getByLabelText('Weekday'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Local time'), { target: { value: '14:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await screen.findByText('Response lost');
    const submitted = api.createCalendarSetup.mock.calls[0];
    first.unmount();
    render(
      <CalendarSchedulingPanel
        {...props}
        timezone="Europe/London"
        defaultDurationMinutes={90}
        email="later@example.test"
      />,
    );
    await screen.findByText('Up to date');
    expect(screen.getByText('Captured Tuesday lesson')).toBeTruthy();
    expect(screen.getByText('Tuesday · 14:30')).toBeTruthy();
    expect(screen.getByText(/50 min · From/)).toBeTruthy();
    expect(screen.getByText('Time zone: Bangkok (Asia) · No invitation requested')).toBeTruthy();
    expect(screen.queryByLabelText('Invitation title')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Create in Google' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry submitted setup' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledTimes(2));
    expect(api.createCalendarSetup.mock.calls[1]).toEqual(submitted);
  });
  it('requires review of a changed draft clock without changing fields or frozen retry payloads', async () => {
    api.createCalendarSetup.mockRejectedValueOnce(new Error('Response lost'));
    const view = render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.change(screen.getByLabelText('Invitation title'), {
      target: { value: 'Review draft wall times' },
    });
    fireEvent.change(screen.getByLabelText('Local time'), { target: { value: '14:30' } });
    const enteredDate = (screen.getByLabelText('Start date') as HTMLInputElement).value;
    view.rerender(<CalendarSchedulingPanel {...props} timezone="Europe/London" />);
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await screen.findByText(
      'Tutor timezone changed. Review the lesson times and create the setup again.',
    );
    expect(api.createCalendarSetup).not.toHaveBeenCalled();
    expect(localStorage.getItem('calendar-setup:workspace-1:student-1')).toBeNull();
    expect((screen.getByLabelText('Invitation title') as HTMLInputElement).value).toBe(
      'Review draft wall times',
    );
    expect((screen.getByLabelText('Local time') as HTMLInputElement).value).toBe('14:30');
    expect((screen.getByLabelText('Start date') as HTMLInputElement).value).toBe(enteredDate);
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await screen.findByText('Response lost');
    const captured = api.createCalendarSetup.mock.calls[0]!;
    expect(captured[2]).toMatchObject({
      timezone: 'Europe/London',
      title: 'Review draft wall times',
      slots: [expect.objectContaining({ localTime: '14:30', startDate: enteredDate })],
    });
    view.rerender(<CalendarSchedulingPanel {...props} timezone="America/New_York" />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry submitted setup' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledTimes(2));
    expect(api.createCalendarSetup.mock.calls[1]).toEqual(captured);
  });
  it('does not require draft review for an equivalent timezone alias', async () => {
    const view = render(<CalendarSchedulingPanel {...props} timezone="Asia/Saigon" />);
    await screen.findByText('Up to date');
    view.rerender(<CalendarSchedulingPanel {...props} timezone="Asia/Ho_Chi_Minh" />);
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledOnce());
    expect(api.createCalendarSetup.mock.calls[0]?.[2]).toMatchObject({
      timezone: 'Asia/Ho_Chi_Minh',
    });
  });
  it('reopens only a definitively rejected stale setup with a refreshed clock and a new request key', async () => {
    api.getBusinessSettings
      .mockResolvedValueOnce({ workspaceId: 'workspace-1', timezone: 'Asia/Bangkok' })
      .mockResolvedValue({ workspaceId: 'workspace-1', timezone: 'Europe/London' });
    api.createCalendarSetup.mockRejectedValueOnce(
      Object.assign(new Error('stale timezone'), {
        isAxiosError: true,
        response: { status: 409, data: { error: 'workspace_timezone_changed' } },
      }),
    );
    function Panel() {
      const timezone = useWorkspaceTimezone();
      return <CalendarSchedulingPanel {...props} timezone={timezone!} />;
    }
    render(
      <WorkspaceTimezoneProvider onLogout={vi.fn()}>
        <Panel />
      </WorkspaceTimezoneProvider>,
    );
    await screen.findByText('Up to date');
    fireEvent.change(screen.getByLabelText('Invitation title'), {
      target: { value: 'Review these local times' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await screen.findByText(
      'Tutor timezone changed. Review the lesson times and create the setup again.',
    );
    expect(localStorage.getItem('calendar-setup:workspace-1:student-1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry submitted setup' })).toBeNull();
    expect((screen.getByLabelText('Invitation title') as HTMLInputElement).value).toBe(
      'Review these local times',
    );
    expect(screen.getByText('London (Europe)')).toBeTruthy();
    const rejected = api.createCalendarSetup.mock.calls[0]!;
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledTimes(2));
    const fresh = api.createCalendarSetup.mock.calls[1]!;
    expect(fresh[2]).toMatchObject({
      timezone: 'Europe/London',
      title: 'Review these local times',
    });
    expect(fresh[3]).not.toBe(rejected[3]);
  });
  it('keeps attention visible and connection management behind a keyboard accessible disclosure', async () => {
    api.getCalendarSchedulingStatus.mockResolvedValue({
      state: 'needs_attention',
      connectionId: 'connection-1',
      calendarName: 'Lessons',
      googleEmail: 'tutor@example.test',
      lastSyncedAt: null,
      errorCode: 'lesson_attention_required',
      operations: [],
    });
    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Needs attention');
    expect(screen.getByText(/The teaching calendar has lesson issues/)).toBeTruthy();
    expect(screen.queryByText('lesson_attention_required')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync now' })).toBeTruthy();
    const summary = screen.getByText('Connection settings');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByRole('button', { name: 'Disconnect Google' })).toBeTruthy();
    expect(api.disconnectLessonCalendar).not.toHaveBeenCalled();
  });
  it('requires review of captured recipient and time before explicit operation adoption', async () => {
    api.reviewCalendarOperation.mockResolvedValue({
      id: 'friday',
      requestHash: 'fixed-hash',
      title: 'Captured lesson',
      startsAt: '2026-10-23T09:00:00+07:00',
      endsAt: '2026-10-23T10:00:00+07:00',
      timezone: 'Asia/Bangkok',
      recurrence: ['RRULE:FREQ=WEEKLY'],
      invitationRecipient: 'captured@example.test',
    });
    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review row 2 for adoption' }));
    await screen.findByText('Invitation recipient: captured@example.test');
    expect(screen.getByText('Oct 23, 2026, 9:00 AM – Oct 23, 2026, 10:00 AM')).toBeTruthy();
    expect(api.adoptCalendarOperation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and adopt operation' }));
    await waitFor(() =>
      expect(api.adoptCalendarOperation).toHaveBeenCalledWith(
        'workspace-1',
        'friday',
        'fixed-hash',
      ),
    );
  });
  it('disables scheduling for a viewer and keeps Calendar failure separate from other teaching tools', async () => {
    api.getCalendarConnection.mockResolvedValue({
      enabled: false,
      canManage: false,
      canSchedule: false,
      unavailableReason: 'google_calendar_disabled',
      connection: null,
      grant: null,
    });
    api.getCalendarSchedulingStatus.mockRejectedValue(new Error('Calendar unavailable'));
    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Calendar unavailable');
    expect(
      (screen.getByRole('button', { name: 'Create in Google' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.queryByRole('button', { name: 'Connect Google' })).toBeNull();
    expect(
      screen.getByText(/Teaching history, homework and billing remain available/),
    ).toBeTruthy();
  });
  it('loads later discovery pages on demand, deduplicates events and associates the exact later event', async () => {
    const first = {
      id: 'first-event',
      title: 'First synthetic event',
      startsAt: '2030-01-07T04:00:00Z',
      recurring: false,
      eventUrl: null,
    };
    const later = { ...first, id: 'later-exact-id', title: 'Later synthetic event' };
    api.getCalendarUnlinkedEvents
      .mockResolvedValueOnce({ events: [first], nextPageToken: 'protected-cursor' })
      .mockResolvedValueOnce({ events: [first, later], nextPageToken: null });
    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByText('Associate an existing Google event'));
    fireEvent.click(screen.getByRole('button', { name: 'Load unlinked events' }));
    await screen.findByText('First synthetic event · Jan 7, 2030, 11:00 AM');
    expect(api.getCalendarUnlinkedEvents).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: 'Load more events' }));
    await screen.findByText(/Later synthetic event/);
    expect(api.getCalendarUnlinkedEvents).toHaveBeenLastCalledWith(
      'workspace-1',
      'protected-cursor',
    );
    expect(screen.getAllByText(/First synthetic event/)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Load more events' })).toBeNull();
    const row = screen.getByText(/Later synthetic event/).parentElement!;
    fireEvent.click(within(row).getByRole('button', { name: 'Associate with Alex' }));
    await waitFor(() =>
      expect(api.bindCalendarEvent).toHaveBeenCalledWith(
        'workspace-1',
        'student-1',
        'later-exact-id',
      ),
    );
  });
  it('warns on learner booking conflict, requires explicit confirmation, refreshes on new conflicts, and clears on edit', async () => {
    const token1 = 'a'.repeat(64);
    const token2 = 'b'.repeat(64);
    const conflictError = (
      confirmationToken: string,
      conflicts: Array<{
        slotIndex: number;
        slotStartsAt: string;
        slotEndsAt: string;
        bookingKind: 'confirmed' | 'in_flight';
        bookingStartsAt: string;
        bookingEndsAt: string;
        studentName: string;
      }>,
    ) =>
      Object.assign(new Error('learner_booking_conflict'), {
        isAxiosError: true,
        response: {
          status: 409,
          data: { error: 'learner_booking_conflict', confirmationToken, conflicts },
        },
      });
    const firstConflict = {
      slotIndex: 0,
      slotStartsAt: '2030-01-07T04:00:00.000Z',
      slotEndsAt: '2030-01-07T05:00:00.000Z',
      bookingKind: 'confirmed' as const,
      bookingStartsAt: '2030-01-07T04:00:00.000Z',
      bookingEndsAt: '2030-01-07T04:50:00.000Z',
      studentName: 'Alice',
    };
    const secondConflict = {
      slotIndex: 0,
      slotStartsAt: '2030-01-14T04:00:00.000Z',
      slotEndsAt: '2030-01-14T05:00:00.000Z',
      bookingKind: 'in_flight' as const,
      bookingStartsAt: '2030-01-14T04:00:00.000Z',
      bookingEndsAt: '2030-01-14T04:50:00.000Z',
      studentName: 'Bob',
    };
    api.createCalendarSetup
      .mockRejectedValueOnce(conflictError(token1, [firstConflict]))
      .mockRejectedValueOnce(conflictError(token2, [firstConflict, secondConflict]));

    render(<CalendarSchedulingPanel {...props} />);
    await screen.findByText('Up to date');
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));

    const region = await screen.findByRole('region', { name: 'Learner booking conflict' });
    expect(within(region).getByText('Overlaps a learner booking')).toBeTruthy();
    expect(within(region).getByText('Alice')).toBeTruthy();
    expect(within(region).getByText(/Confirmed booking/)).toBeTruthy();
    expect(localStorage.getItem('calendar-setup:workspace-1:student-1')).toBeNull();
    expect(api.createCalendarSetup.mock.calls[0]?.[2]).not.toHaveProperty('overlapConfirmation');

    // Confirming with token1 when a new conflict appeared updates the warning with token2.
    fireEvent.click(within(region).getByRole('button', { name: 'Schedule anyway' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledTimes(2));
    expect(api.createCalendarSetup.mock.calls[1]?.[2]).toMatchObject({
      overlapConfirmation: token1,
    });
    expect(api.createCalendarSetup.mock.calls[1]?.[3]).not.toBe(
      api.createCalendarSetup.mock.calls[0]?.[3],
    );
    expect(await screen.findByText('Overlaps 2 learner bookings')).toBeTruthy();
    expect(screen.getByText('Bob')).toBeTruthy();
    expect(screen.getByText(/Booking in progress/)).toBeTruthy();

    // Editing the form clears the warning so a stale token cannot be submitted accidentally.
    fireEvent.change(screen.getByLabelText('Invitation title'), {
      target: { value: 'Adjusted lesson' },
    });
    expect(screen.queryByRole('region', { name: 'Learner booking conflict' })).toBeNull();

    // Re-trigger conflict, then confirm with fresh token2 to succeed.
    api.createCalendarSetup.mockRejectedValueOnce(
      conflictError(token2, [firstConflict, secondConflict]),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create in Google' }));
    const updatedRegion = await screen.findByRole('region', { name: 'Learner booking conflict' });
    expect(api.createCalendarSetup.mock.calls[2]?.[2]).not.toHaveProperty('overlapConfirmation');
    fireEvent.click(within(updatedRegion).getByRole('button', { name: 'Schedule anyway' }));
    await waitFor(() => expect(api.createCalendarSetup).toHaveBeenCalledTimes(4));
    expect(api.createCalendarSetup.mock.calls[3]?.[2]).toMatchObject({
      overlapConfirmation: token2,
    });
    expect(screen.queryByRole('region', { name: 'Learner booking conflict' })).toBeNull();
  });
});
