import { render, screen } from '@testing-library/react';
import { Save } from 'lucide-react';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';

import { ProductButton } from './ProductButton';

describe('ProductButton', () => {
  it('disables interaction and exposes busy state', () => {
    render(<ProductButton busy>Saving</ProductButton>);
    const button = screen.getByRole('button', { name: 'Saving' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it('hides a decorative icon from assistive technology', () => {
    render(<ProductButton icon={<Save data-testid="icon" />}>Save draft</ProductButton>);
    expect(screen.getByTestId('icon').closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('exposes the native button for focus and preserves explicit form types', () => {
    const ref = createRef<HTMLButtonElement>();
    render(
      <form>
        <ProductButton ref={ref} type="button">
          Keep editing
        </ProductButton>
        <ProductButton type="submit">Save</ProductButton>
      </form>,
    );

    const keepEditing = screen.getByRole('button', { name: 'Keep editing' });
    expect(ref.current).toBe(keepEditing);
    ref.current?.focus();
    expect(document.activeElement).toBe(keepEditing);
    expect(keepEditing.getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: 'Save' }).getAttribute('type')).toBe('submit');
  });
});
