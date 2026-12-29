import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';

import { StudentAccess } from './StudentAccess';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../utils/api-client', () => ({
  default: api,
  buildApiProxyPath: (s: string) => '/api' + s,
}));
beforeEach(() => vi.resetAllMocks());

it('requires a reviewed address and an explicit revoke of the current grant', async () => {
  const user = userEvent.setup();
  const empty = { data: { enrollment: null, bookingAvailable: false } };
  api.get.mockResolvedValue(empty);
  api.post
    .mockResolvedValueOnce({
      data: {
        enrollment: { id: 'enrollment', email: 'anna@example.test', verified: false },
        bookingAvailable: false,
      },
    })
    .mockResolvedValueOnce(empty);
  render(<StudentAccess studentId="a" />);
  await user.click(await screen.findByText(/Learner portal/));
  await user.type(screen.getByLabelText('Approved sign-in email'), 'anna@example.test');
  await user.click(screen.getByText('Review access'));
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByText('Confirm access'));
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByRole('checkbox', { name: /I confirm that the learner/ }));
  await user.type(screen.getByLabelText('Approved sign-in email'), 'x');
  await user.click(screen.getByText('Review access'));
  await user.click(screen.getByText('Confirm access'));
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByRole('checkbox', { name: /I confirm that the learner/ }));
  await user.click(screen.getByText('Confirm access'));
  expect(api.post).toHaveBeenCalledWith('/api/students/a/portal-access', {
    action: 'grant',
    email: 'anna@example.testx',
    accessAttested: true,
  });
  await user.click(await screen.findByText('Revoke access'));
  expect(api.post).toHaveBeenCalledTimes(1);
  await user.click(screen.getByText('Yes, revoke access'));
  expect(api.post).toHaveBeenLastCalledWith('/api/students/a/portal-access', {
    action: 'revoke',
    id: 'enrollment',
  });
  await screen.findByText('No access');
});

it('checks workspace setup only after explicit booking permission without saving rules', async () => {
  const user = userEvent.setup();
  const enrollment = { id: 'grant', email: 'anna@example.test', verified: true, booking: false };
  const policy = '/api/workspaces/w/calendar/learner-booking';
  api.get.mockImplementation(async (path: string) => {
    if (path === policy) return { data: { connectionId: null } };
    if (path.endsWith('/portal-booking')) return { data: { reviews: [], timezone: 'UTC' } };
    return { data: { enrollment, bookingAvailable: true } };
  });
  api.post.mockResolvedValue({
    data: { enrollment: { ...enrollment, booking: true }, bookingAvailable: true },
  });
  render(<StudentAccess studentId="a" workspaceId="w" />);
  await user.click(await screen.findByText(/Learner portal/));
  expect(api.get).not.toHaveBeenCalledWith(policy, expect.anything());
  await user.click(screen.getByRole('checkbox'));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith(policy, expect.anything()));
  expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/students/a/portal-access', {
    action: 'booking',
    id: 'grant',
    enabled: true,
  });
});
