import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { StudentCreditAdjustmentDialog } from './StudentCreditAdjustmentDialog';

it('asks before dropping a typed adjustment, and never submits it while asking', async () => {
  const user = userEvent.setup();
  const onClose = vi.fn();
  const onSave = vi.fn(async () => {});
  render(
    <StudentCreditAdjustmentDialog
      open
      balance={5}
      saving={false}
      error={null}
      onClose={onClose}
      onDiscardAttempt={vi.fn()}
      onSave={onSave}
    />,
  );
  await user.type(screen.getByRole('spinbutton', { name: 'Credits' }), '2');
  await user.type(screen.getByLabelText('Reason'), 'Makeup lesson');
  await user.keyboard('{Escape}');
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep editing' }));
  await user.type(screen.getByRole('spinbutton', { name: 'Credits' }), '{Enter}');
  expect(onSave).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(document.activeElement).toBe(screen.getByLabelText('Reason'));
  expect(screen.getByLabelText<HTMLTextAreaElement>('Reason').value).toBe('Makeup lesson');

  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  await user.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(onSave).not.toHaveBeenCalled();
});

it('closes an untouched adjustment without asking', async () => {
  const onClose = vi.fn();
  render(
    <StudentCreditAdjustmentDialog
      open
      balance={5}
      saving={false}
      error={null}
      onClose={onClose}
      onDiscardAttempt={vi.fn()}
      onSave={vi.fn()}
    />,
  );
  await userEvent.setup().click(screen.getByRole('button', { name: 'Close dialog' }));
  expect(onClose).toHaveBeenCalledOnce();
});
