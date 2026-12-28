import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { LearnerBookingSettings } from './LearnerBookingSettings';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../utils/api-client', () => ({
  default: api,
  buildApiProxyPath: (path: string) => '/api' + path,
}));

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
  await user.click(await screen.findByText('Learner booking'));
  expect(screen.getByText(/Applies to all learners who can book/)).toBeTruthy();
  expect(screen.getByText('Asia/Ho_Chi_Minh')).toBeTruthy();
  expect(screen.getByText(/Regular Tuesday:/).textContent).toContain('09:00–17:00');
  expect(screen.getByText('Same as regular hours.')).toBeTruthy();
  const mode = screen.getByLabelText('Hours for this date');
  await user.selectOptions(mode, 'closed');
  expect(screen.getByText(/For this date:/).textContent).toContain('Closed all day');
  await user.click(screen.getByRole('button', { name: 'Choose additional calendars' }));
  await user.click(await screen.findByRole('checkbox', { name: /Travel/ }));
  await user.click(screen.getByRole('button', { name: 'Save booking settings' }));
  await screen.findByText('Booking settings saved.');
  expect(policy.conflictIds).toEqual(['read-a']);
  expect(policy.rules.overrides).toEqual([{ date: '2030-01-08', ranges: [] }]);

  // Read the saved payload back, not the pre-save component state.
  view.unmount();
  const reopened = render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  await user.click(await screen.findByText('Learner booking'));
  const savedMode = screen.getByLabelText<HTMLSelectElement>('Hours for this date');
  expect(savedMode.value).toBe('closed');
  await user.selectOptions(savedMode, 'custom');
  await user.click(screen.getByRole('button', { name: 'Remove custom hours 1' }));
  expect(screen.getByText('Add hours or choose Closed all day.')).toBeTruthy();
  const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save booking settings' });
  expect(save.disabled).toBe(true);
  const add = screen.getByRole('button', { name: 'Add custom hours' });
  await user.click(add);
  fireEvent.change(screen.getByLabelText('Custom end 1'), { target: { value: '12:00' } });
  await user.click(add);
  fireEvent.change(screen.getByLabelText('Custom start 2'), { target: { value: '13:00' } });
  await user.click(screen.getByRole('button', { name: 'Save booking settings' }));
  await screen.findByText('Booking settings saved.');
  reopened.unmount();

  const partial = render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  await user.click(await screen.findByText('Learner booking'));
  expect(screen.getByText(/For this date:/).textContent).toContain('09:00–12:00, 13:00–17:00');
  await user.selectOptions(screen.getByLabelText('Hours for this date'), 'regular');
  expect(screen.getByText(/For this date:/).textContent).toContain('09:00–17:00');
  await user.click(screen.getByRole('button', { name: 'Save booking settings' }));
  await waitFor(() => expect(policy.rules.overrides).toEqual([]));
  expect(policy.conflictIds).toEqual(['read-a']);
  partial.unmount();
  render(<LearnerBookingSettings workspaceId="w" lessonCalendar="Lessons" />);
  await user.click(await screen.findByText('Learner booking'));
  expect(screen.queryByLabelText('Hours for this date')).toBeNull();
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
  await user.click(await screen.findByText('Learner booking'));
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
