import { useRef, useState } from 'react';

import type { AdjustStudentCreditsRequest } from '@esl-pipeline/contracts';

import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';

export function StudentCreditAdjustmentDialog({
  open,
  balance,
  saving,
  error,
  onClose,
  onDiscardAttempt,
  onSave,
}: {
  open: boolean;
  balance: number;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onDiscardAttempt: () => Promise<unknown>;
  onSave: (adjustment: AdjustStudentCreditsRequest) => Promise<void>;
}) {
  const [direction, setDirection] = useState(1);
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const submitting = useRef(false);
  // One identity from the first save until success or discard, so a retry is never a second change.
  const [requestId, setRequestId] = useState<string | null>(null);
  if (!open) return null;
  const amount = Number(quantity);
  const validAmount = Number.isInteger(amount) && amount >= 1 && amount <= 500;
  const canSave = validAmount && note.trim().length > 0;
  const newBalance = balance + amount * direction;

  const requestClose = () => {
    if (requestId || direction !== 1 || quantity !== '' || note !== '') setConfirmDiscard(true);
    else onClose();
  };

  const discard = async () => {
    if (!requestId) return onClose();
    if (saving || submitting.current) return;
    submitting.current = true;
    try {
      // A save without a reply may have changed the balance, so read it before closing.
      await onDiscardAttempt();
    } finally {
      submitting.current = false;
    }
  };

  return (
    <StudioV2Dialog title="Adjust lesson credits" onClose={requestClose} closeDisabled={saving}>
      <form
        className="student-schedule-billing-form studio-v2-dialog__body"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!canSave || saving || confirmDiscard || submitting.current) return;
          submitting.current = true;
          const id = requestId ?? crypto.randomUUID();
          setRequestId(id);
          try {
            await onSave({ requestId: id, quantityDelta: amount * direction, note: note.trim() });
          } finally {
            submitting.current = false;
          }
        }}
      >
        <label>
          Change
          <select
            value={direction}
            disabled={saving}
            onChange={(event) => setDirection(Number(event.target.value))}
          >
            <option value={1}>Add credits</option>
            <option value={-1}>Remove credits</option>
          </select>
        </label>
        <label>
          Credits
          <input
            type="number"
            min={1}
            max={500}
            required
            disabled={saving}
            value={quantity}
            onChange={(event) => setQuantity(event.target.value)}
          />
        </label>
        <label className="student-schedule-billing-wide">
          Reason
          <textarea
            required
            maxLength={2000}
            disabled={saving}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <p className="student-billing-entry__calculation student-schedule-billing-wide">
          <span>
            Current balance <strong>{balance}</strong>
          </span>
          {validAmount && (
            <span>
              After adjustment <strong>{newBalance}</strong>
            </span>
          )}
        </p>
        {error && (
          <p className="student-schedule-billing-error" role="alert">
            {error}
          </p>
        )}
        {requestId && !saving && (
          <p className="student-schedule-billing-wide">
            Saving again will not apply this adjustment twice.
          </p>
        )}
        {confirmDiscard ? (
          <div className="student-schedule-billing-wide">
            <DiscardChangesPrompt
              label="Unsaved credit adjustment"
              question={requestId ? 'Discard draft? A save that went through stays.' : undefined}
              discardLabel={requestId ? 'Discard and refresh balance' : undefined}
              onKeepEditing={() => setConfirmDiscard(false)}
              onDiscard={() => void discard()}
            />
          </div>
        ) : (
          <div className="studio-v2-dialog__actions">
            <button
              type="button"
              className="product-button product-button--quiet"
              disabled={saving}
              onClick={requestClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="product-button product-button--primary"
              disabled={!canSave || saving}
            >
              {saving ? 'Saving…' : 'Save adjustment'}
            </button>
          </div>
        )}
      </form>
    </StudioV2Dialog>
  );
}
