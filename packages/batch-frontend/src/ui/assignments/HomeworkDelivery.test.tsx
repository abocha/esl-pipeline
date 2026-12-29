import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';

import { HomeworkDelivery } from './HomeworkDelivery';

afterEach(() => vi.restoreAllMocks());

it('cancels sharing, which cannot be undone, only after the tutor confirms', () => {
  const confirm = vi.spyOn(globalThis, 'confirm').mockReturnValue(false);
  const onCancel = vi.fn();
  render(
    <MemoryRouter>
      <HomeworkDelivery
        title="Preparing homework"
        cancelEnabled
        cancelWarning="This assignment cannot be shared again."
        onCancel={onCancel}
      />
    </MemoryRouter>,
  );
  const cancel = screen.getByRole('button', { name: 'Cancel sharing' });
  fireEvent.click(cancel);
  expect(confirm).toHaveBeenCalledWith('This assignment cannot be shared again.');
  expect(onCancel).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  fireEvent.click(cancel);
  expect(onCancel).toHaveBeenCalledOnce();
});
