import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';

import { StudentDialog } from '../students/StudentDialog';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from './DiscardChangesPrompt';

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

it('keeps editing when Escape answers the discard question, but not while the key is held', () => {
  const discard = vi.fn();
  function Form() {
    const [asking, setAsking] = useState(false);
    return (
      <StudioV2Dialog title="Edit" onClose={() => setAsking(true)}>
        <input aria-label="Name" />
        {asking && (
          <DiscardChangesPrompt
            label="Unsaved"
            onKeepEditing={() => setAsking(false)}
            onDiscard={discard}
          />
        )}
      </StudioV2Dialog>
    );
  }
  render(<Form />);
  const name = screen.getByLabelText('Name');
  name.focus();
  fireEvent.keyDown(name, { key: 'Escape' });
  const keep = screen.getByRole('button', { name: 'Keep editing' });
  expect(document.activeElement).toBe(keep);
  expect(fireEvent.keyDown(keep, { key: 'Escape', repeat: true })).toBe(false);
  expect(screen.getByRole('group', { name: 'Unsaved' })).toBeTruthy();
  expect(fireEvent.keyDown(keep, { key: 'Escape' })).toBe(false);
  expect(screen.queryByRole('group', { name: 'Unsaved' })).toBeNull();
  expect(document.activeElement).toBe(name);
  expect(discard).not.toHaveBeenCalled();
});

it('stays open when a file picker inside it is cancelled', () => {
  const onClose = vi.fn();
  render(
    <StudioV2Dialog title="Edit" onClose={onClose}>
      <input type="file" aria-label="File" />
    </StudioV2Dialog>,
  );
  // Browsers bubble the picker's own cancel event up to the dialog.
  fireEvent(screen.getByLabelText('File'), new Event('cancel', { bubbles: true }));
  expect(onClose).not.toHaveBeenCalled();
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
