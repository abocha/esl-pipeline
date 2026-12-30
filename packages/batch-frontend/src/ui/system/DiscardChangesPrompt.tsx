import { useEffect, useRef } from 'react';

import { ProductButton } from './ProductButton';
import './DiscardChangesPrompt.css';

const FIELDS = 'input:not(:disabled), select:not(:disabled), textarea:not(:disabled)';

/**
 * Asks inside the open form, and puts the tutor back in a field when they keep editing.
 * `onKeepEditing` runs last, so a caller can choose a different field.
 */
export function DiscardChangesPrompt({
  label,
  question = 'Discard unsaved changes?',
  keepLabel = 'Keep editing',
  discardLabel = 'Discard changes',
  onKeepEditing,
  onDiscard,
}: {
  label: string;
  question?: string;
  keepLabel?: string;
  discardLabel?: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  const promptRef = useRef<HTMLDivElement>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<Element | null>(null);
  useEffect(() => {
    openerRef.current ??= document.activeElement;
    keepEditingRef.current?.focus();
  }, []);

  const keepEditing = () => {
    const opener = openerRef.current;
    const field =
      opener?.isConnected && opener.matches(FIELDS)
        ? opener
        : (promptRef.current?.closest('dialog')?.querySelector(FIELDS) ?? opener);
    if (field instanceof HTMLElement) {
      // A collapsed section would refuse focus and hide the edits being kept.
      for (let section = field.closest('details'); section; ) {
        section.open = true;
        section = section.parentElement?.closest('details') ?? null;
      }
      field.focus();
    }
    onKeepEditing();
  };

  return (
    <div
      ref={promptRef}
      className="discard-changes-prompt"
      role="group"
      aria-label={label}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // Answers the question instead of asking the dialog to close again.
        event.preventDefault();
        // A held key must not flick between the form and the question.
        if (!event.repeat) keepEditing();
      }}
    >
      <strong>{question}</strong>
      <div className="discard-changes-prompt__actions">
        <ProductButton ref={keepEditingRef} type="button" variant="secondary" onClick={keepEditing}>
          {keepLabel}
        </ProductButton>
        <ProductButton type="button" variant="danger" onClick={onDiscard}>
          {discardLabel}
        </ProductButton>
      </div>
    </div>
  );
}
