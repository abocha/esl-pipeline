import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { LearnerBookingSettings } from './LearnerBookingSettings';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../utils/api-client', () => ({
  default: api,
  buildApiProxyPath: (path: string) => '/api' + path,
}));

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.useRealTimers());

it('previews edits without submitting the form, loading calendars or changing the saved zone', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-29T03:00:00Z'));
  const user = userEvent.setup();
  const onEditsChange = vi.fn();
  api.get.mockResolvedValue({
    data: {
      version: 'first',
      timezone: 'UTC',
      conflictIds: [],
      connectionId: 'selected',
      conflictSelectionNeedsReview: false,
      rules: {
        weekly: Array.from({ length: 7 }, (_, weekday) => ({
          weekday,
          start: '09:00',
          end: '10:00',
        })),
        overrides: [],
        duration: 50,
        buffer: 10,
        horizon: 7,
        limit: 3,
        notice: 0,
        move: 12,
        cancel: 12,
        lateCharge: false,
        noShowCharge: false,
      },
    },
  });
  render(
    <LearnerBookingSettings
      workspaceId="w"
      lessonCalendar="Lessons"
      onEditsChange={onEditsChange}
    />,
  );
  await user.click(await screen.findByText('Preview learner booking'));
  const zone = await screen.findByLabelText<HTMLSelectElement>('Learner time zone');
  fireEvent.change(zone, { target: { value: 'Asia/Bangkok' } });
  await user.click(screen.getByRole('button', { name: 'Thursday 31 December' }));
  expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['16:00']);
  expect(onEditsChange).toHaveBeenLastCalledWith('none');
  const duration = screen.getByLabelText(/Lesson length/);
  fireEvent.change(duration, { target: { value: '' } });
  expect(screen.queryByRole('listitem')).toBeNull();
  fireEvent.change(duration, { target: { value: '20' } });
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.getByLabelText<HTMLSelectElement>('Learner time zone').value).toBe('Asia/Bangkok');
  // Days without starts still open, to explain why.
  await user.click(screen.getByRole('button', { name: 'Next month' }));
  await user.click(screen.getByRole('button', { name: 'Wednesday 20 January, no starts' }));
  expect(screen.getAllByText(/Outside the 7-day booking window/)).not.toHaveLength(0);
  expect(onEditsChange).toHaveBeenLastCalledWith('unsaved');
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(api.post).not.toHaveBeenCalled();
});

it('distinguishes regular, closed, and custom times and persists only deliberate Calendar selections', async () => {
  const user = userEvent.setup();
  const base = '/api/workspaces/w/calendar/learner-booking';
  const rules = {
    weekly: [{ weekday: 2, start: '09:00', end: '17:00' }],
    overrides: [{ date: '2030-01-08', ranges: [{ start: '09:00', end: '17:00' }] }],
    duration: 50,
    buffer: 0,
    limit: 3,
    horizon: 21,
    notice: 12,
    move: 12,
    cancel: 12,
    lateCharge: true,
    noShowCharge: true,
  };
  let policy = {
    rules,
    version: 'first',
    connectionId: 'selected',
    conflictIds: [] as string[],
    timezone: 'Asia/Ho_Chi_Minh',
    conflictSelectionNeedsReview: false,
  };
  api.get.mockImplementation(async (path: string) =>
    path.endsWith('/calendars')
      ? {
          data: {
            calendars: [
              { id: 'read-a', summary: 'Travel', timeZone: 'UTC' },
              { id: 'read-b', summary: 'Personal', timeZone: 'UTC' },
            ],
          },
        }
      : { data: policy },
  );
  api.post.mockImplementation(async (path, change) => {
    expect(path).toBe(base);
    expect(change.version).toBe(policy.version);
    policy = { ...policy, ...change, version: 'updated' };
    return { data: policy };
  });
  const view = render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  // Without a selection there is nothing to name, so Google is asked only on request.
  const other = await screen.findByRole('button', { name: 'Choose other calendars' });
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/Ho Chi Minh City/)).toBeTruthy();
  expect(screen.getByText('Usually 9:00 AM – 5:00 PM')).toBeTruthy();
  const save = () =>
    screen.getByRole<HTMLButtonElement>('button', { name: 'Save booking settings' });
  expect(save().disabled).toBe(true);
  await user.selectOptions(screen.getByLabelText('Hours on this date'), 'closed');
  await user.click(other);
  await user.click(await screen.findByRole('checkbox', { name: /Travel/ }));
  await user.click(save());
  await screen.findByText('Booking settings saved.');
  expect(policy.conflictIds).toEqual(['read-a']);
  expect(policy.rules.overrides).toEqual([{ date: '2030-01-08', ranges: [] }]);

  // Read the saved payload back, not the pre-save component state.
  view.unmount();
  const reopened = render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  const savedMode = await screen.findByLabelText<HTMLSelectElement>('Hours on this date');
  expect(savedMode.value).toBe('closed');
  expect((await screen.findByRole<HTMLInputElement>('checkbox', { name: /Travel/ })).checked).toBe(
    true,
  );
  await user.selectOptions(savedMode, 'custom');
  await user.click(screen.getByRole('button', { name: 'Remove 2030-01-08 hours 1' }));
  expect(screen.getByText('Add hours, or choose Closed.')).toBeTruthy();
  expect(save().disabled).toBe(true);
  const add = screen.getByRole('button', { name: 'Add 2030-01-08 hours' });
  await user.click(add);
  const end = screen.getByLabelText('2030-01-08 end 1');
  fireEvent.change(end, { target: { value: '08:00' } });
  expect(screen.getByText('Must end after it starts.')).toBeTruthy();
  expect(save().disabled).toBe(true);
  fireEvent.change(end, { target: { value: '12:00' } });
  // More hours start after the ones already entered instead of overlapping them.
  await user.click(add);
  await user.click(save());
  await screen.findByText('Booking settings saved.');
  expect(policy.rules.overrides).toEqual([
    {
      date: '2030-01-08',
      ranges: [
        { start: '09:00', end: '12:00' },
        { start: '13:00', end: '17:00' },
      ],
    },
  ]);
  reopened.unmount();

  render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  await user.click(await screen.findByRole('button', { name: 'Remove 2030-01-08' }));
  await user.click(save());
  await waitFor(() => expect(policy.rules.overrides).toEqual([]));
  expect(policy.conflictIds).toEqual(['read-a']);
  expect(screen.queryByLabelText('Hours on this date')).toBeNull();
});

it('says when learners cannot book yet and what still blocks a save', async () => {
  const user = userEvent.setup();
  api.get.mockResolvedValue({
    data: {
      rules: {
        weekly: [{ weekday: 1, start: '10:00', end: '16:00' }],
        overrides: [],
        duration: 50,
        buffer: 10,
        limit: 8,
        horizon: 21,
        notice: 12,
        move: 12,
        cancel: 12,
        lateCharge: true,
        noShowCharge: true,
      },
      version: null,
      connectionId: 'selected',
      conflictIds: [],
      timezone: 'UTC',
      conflictSelectionNeedsReview: false,
    },
  });
  render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  expect(
    await screen.findByText('Learners cannot book until you save these settings.'),
  ).toBeTruthy();
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save booking settings' });
  expect(save.disabled).toBe(false);
  // A day being opened starts from the previous open day.
  await user.click(screen.getByRole('button', { name: 'Add Tuesday hours' }));
  expect(screen.getByLabelText<HTMLInputElement>('Tuesday end 1').value).toBe('16:00');
  await user.click(screen.getByRole('button', { name: 'Add a date' }));
  expect(document.activeElement).toBe(screen.getByLabelText('Date'));
  expect(save.disabled).toBe(true);
  expect(screen.getByText('Choose a date to save.')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(screen.queryByLabelText('Date')).toBeNull();
  expect(screen.getByText('Learners cannot book until you save these settings.')).toBeTruthy();
});

it('reports edits only while the choices differ from what was loaded or saved', async () => {
  const user = userEvent.setup();
  const policy = {
    rules: {
      weekly: [
        { weekday: 1, start: '09:00', end: '17:00' },
        { weekday: 2, start: '09:00', end: '17:00' },
      ],
      overrides: [],
      duration: 50,
      buffer: 0,
      limit: 3,
      horizon: 21,
      notice: 12,
      move: 12,
      cancel: 12,
      lateCharge: true,
      noShowCharge: true,
    },
    version: 'first',
    connectionId: 'selected',
    conflictIds: [],
    timezone: 'UTC',
    conflictSelectionNeedsReview: false,
  };
  api.get.mockResolvedValue({ data: policy });
  let finish = (_response: unknown) => {};
  api.post.mockImplementation(
    (_path, change) =>
      new Promise((resolve) => {
        finish = () => resolve({ data: { ...policy, ...change, version: 'second' } });
      }),
  );
  const onEditsChange = vi.fn();
  const view = render(
    <LearnerBookingSettings
      workspaceId="w"
      lessonCalendar="Lessons"
      onEditsChange={onEditsChange}
    />,
  );
  await screen.findByText('Weekly hours');
  expect(onEditsChange).toHaveBeenLastCalledWith('none');
  const start = screen.getByLabelText('Monday start 1');
  fireEvent.change(start, { target: { value: '08:00' } });
  expect(onEditsChange).toHaveBeenLastCalledWith('unsaved');
  // Editing reorders the weekly rows; restoring the value is still not an edit.
  fireEvent.change(screen.getByLabelText('Monday start 1'), { target: { value: '09:00' } });
  expect(onEditsChange).toHaveBeenLastCalledWith('none');
  fireEvent.change(screen.getByLabelText('Monday start 1'), { target: { value: '08:00' } });
  await user.click(screen.getByRole('button', { name: 'Save booking settings' }));
  expect(onEditsChange).toHaveBeenLastCalledWith('saving');
  finish(undefined);
  await screen.findByText('Booking settings saved.');
  expect(onEditsChange).toHaveBeenLastCalledWith('none');
  fireEvent.change(screen.getByLabelText('Monday start 1'), { target: { value: '07:00' } });
  view.unmount();
  expect(onEditsChange).toHaveBeenLastCalledWith('none');
});

it('keeps a long calendar list short without hiding or moving what is selected', async () => {
  const user = userEvent.setup();
  const calendars = Array.from({ length: 13 }, (_, i) => ({
    id: `c${i + 1}`,
    summary: `Calendar ${i + 1}`,
    timeZone: 'UTC',
  }));
  const policy = {
    rules: {
      weekly: [],
      overrides: [],
      duration: 50,
      buffer: 0,
      limit: 3,
      horizon: 21,
      notice: 12,
      move: 12,
      cancel: 12,
      lateCharge: true,
      noShowCharge: true,
    },
    version: 'first',
    connectionId: 'selected',
    conflictIds: ['c12'],
    timezone: 'UTC',
    conflictSelectionNeedsReview: false,
  };
  api.get.mockImplementation(async (path: string) => ({
    data: path.endsWith('/calendars') ? { calendars } : policy,
  }));
  api.post.mockImplementation(async (_path, change) => ({
    data: { ...policy, ...change, version: 'second' },
  }));
  render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  const names = () =>
    screen.getAllByRole<HTMLInputElement>('checkbox', { name: /^Calendar/ }).map((box) => {
      const name = box.labels?.[0]?.textContent;
      return box.checked ? `${name} selected` : name;
    });
  const more = await screen.findByRole('button', { name: 'Show 12 more calendars' });
  expect(names()).toEqual(['Calendar 12 selected']);

  // From the keyboard, the first newly shown calendar is next.
  more.focus();
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(screen.getByRole('checkbox', { name: 'Calendar 1' }));
  await user.keyboard(' ');
  await user.click(screen.getByRole('checkbox', { name: 'Calendar 12' }));
  expect(names().slice(0, 3)).toEqual(['Calendar 12', 'Calendar 1 selected', 'Calendar 2']);
  for (const n of [2, 3, 4, 5, 6, 7, 8])
    await user.click(screen.getByRole('checkbox', { name: `Calendar ${n}` }));
  expect(screen.getByText('8 selected, the most allowed')).toBeTruthy();
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Calendar 9' }).disabled).toBe(
    true,
  );
  await user.click(screen.getByRole('button', { name: 'Save booking settings' }));
  await screen.findByText('Booking settings saved.');
  expect(api.post.mock.lastCall?.[1].conflictIds).toEqual(
    [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `c${n}`),
  );

  await user.click(screen.getByRole('button', { name: 'Show only selected' }));
  expect(names()).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Calendar ${n} selected`));
});
