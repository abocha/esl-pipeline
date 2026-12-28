import { useEffect, useRef } from 'react';

import { ProductButton } from '../system/ProductButton';

/** Replaces a dialog's actions while the tutor decides whether to lose unsaved changes. */
export function DiscardChangesPrompt({
  label,
  onKeepEditing,
  onDiscard,
}: {
  label: string;
  onKeepEditing: () => void;
  onDiscard: () => void;
}) {
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  useEffect(() => keepEditingRef.current?.focus(), []);
  return (
    <div className="studio-v2-discard" role="group" aria-label={label}>
      <strong>Discard unsaved changes?</strong>
      <div className="studio-v2-dialog__actions">
        <ProductButton
          ref={keepEditingRef}
          type="button"
          variant="secondary"
          onClick={onKeepEditing}
        >
          Keep editing
        </ProductButton>
        <ProductButton type="button" variant="danger" onClick={onDiscard}>
          Discard changes
        </ProductButton>
      </div>
    </div>
  );
}
