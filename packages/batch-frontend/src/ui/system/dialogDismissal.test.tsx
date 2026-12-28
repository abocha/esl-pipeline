import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { StudentDialog } from '../students/StudentDialog';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';

it.each([false, true])(
  'owns Escape so a refused close cannot fall through to the browser (busy: %s)',
  (busy) => {
    const onClose = vi.fn();
    render(
      <StudioV2Dialog title="Edit" onClose={onClose} closeDisabled={busy}>
        <input aria-label="Name" />
      </StudioV2Dialog>,
    );
    // fireEvent returns false when the default action was prevented.
    expect(fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' })).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(busy ? 0 : 1);
  },
);

it('dismisses only the inner dialog when Escape is pressed in a nested one', () => {
  const outer = vi.fn();
  const inner = vi.fn();
  render(
    <StudioV2Dialog title="Outer" onClose={outer}>
      <StudentDialog open titleId="inner" onCancel={inner}>
        <h2 id="inner">Inner</h2>
        <input aria-label="Name" />
      </StudentDialog>
    </StudioV2Dialog>,
  );
  fireEvent.keyDown(screen.getByLabelText('Name'), { key: 'Escape' });
  expect(inner).toHaveBeenCalledOnce();
  expect(outer).not.toHaveBeenCalled();
});

it('reopens a dialog the browser closed without the app agreeing', () => {
  render(
    <StudioV2Dialog title="Edit" onClose={() => {}}>
      <input aria-label="Name" />
    </StudioV2Dialog>,
  );
  const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: 'Edit' });
  dialog.close();
  fireEvent(dialog, new Event('close'));
  expect(dialog.open).toBe(true);
});
