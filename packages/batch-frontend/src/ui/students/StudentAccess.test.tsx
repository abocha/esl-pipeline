import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { StudentAccess } from './StudentAccess';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../utils/api-client', () => ({
  default: api,
  buildApiProxyPath: (s: string) => '/api' + s,
}));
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
  expect(api.post).toHaveBeenCalledWith('/api/students/a/portal-access', {
    action: 'grant',
    email: 'anna@example.test',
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
