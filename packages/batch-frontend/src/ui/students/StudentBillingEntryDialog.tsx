import { useRef, useState } from 'react';

import {
  type AddStudentPackageRequest,
  isRepresentableStudentPayment,
  parseStudentPaymentAmount,
  type RecordStudentPaymentRequest,
  STUDENT_PAYMENT_AMOUNT_LIMIT,
  studentPaymentReferenceSchema,
} from '@esl-pipeline/contracts';

import { dateInputInTimezone } from '../../utils/scheduling-time';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';

type EntryMode = 'both' | 'payment' | 'credits';
type CalculationBasis = 'lessons' | 'payment';
const modes: { value: EntryMode; label: string }[] = [
  { value: 'both', label: 'Payment + credits' },
  { value: 'payment', label: 'Payment only' },
  { value: 'credits', label: 'Credits only' },
];
const maxLessons = 500;

export type StudentBillingEntry =
  | { kind: 'package'; body: AddStudentPackageRequest }
  | { kind: 'payment'; body: RecordStudentPaymentRequest };

function emptyDraft(currency: string) {
  return {
    lessons: '',
    rate: '',
    amount: '',
    currency,
    receivedAt: null as string | null,
    method: '',
    receiptReference: '',
    note: '',
  };
}

function parseBusinessAmount(value: string): number | null {
  const decimal = value.trim();
  return /^(?:\d+(?:[.,]\d{0,2})?|[.,]\d{1,2})$/.test(decimal)
    ? parseStudentPaymentAmount(decimal)
    : null;
}

export function StudentBillingEntryDialog({
  open,
  initialCurrency,
  timezone,
  paymentReferenceRequired = false,
  saving,
  error,
  onClose,
  onDiscardAttempt,
  onSave,
}: {
  open: boolean;
  initialCurrency: string;
  timezone: string;
  paymentReferenceRequired?: boolean;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onDiscardAttempt: () => Promise<boolean>;
  onSave: (entry: StudentBillingEntry) => Promise<boolean>;
}) {
  const [mode, setMode] = useState<EntryMode>('both');
  const [basis, setBasis] = useState<CalculationBasis>('lessons');
  const [draft, setDraft] = useState(() => emptyDraft(initialCurrency));
  const submitting = useRef(false);
  const requestId = useRef<string | null>(null);
  const [hasAttempt, setHasAttempt] = useState(false);
  const lessonInput = useRef<HTMLInputElement>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  if (!open) return null;

  const recordsPayment = mode !== 'credits';
  const addsCredits = mode !== 'payment';
  const lessonCount = Number(draft.lessons);
  const validLessons =
    Number.isInteger(lessonCount) && lessonCount >= 1 && lessonCount <= maxLessons;
  const parseAmount = paymentReferenceRequired ? parseStudentPaymentAmount : parseBusinessAmount;
  const amount = parseAmount(draft.amount);
  const rate = parseAmount(draft.rate);
  const currency = draft.currency.trim().toUpperCase();
  const receivedAt = draft.receivedAt ?? dateInputInTimezone(new Date(), timezone);
  const validCurrency = /^[A-Z]{3}$/.test(currency);
  const reference = paymentReferenceRequired ? draft.receiptReference.trim() : '';
  const validAmount =
    amount !== null &&
    (!paymentReferenceRequired || isRepresentableStudentPayment(amount, currency));
  const validReference =
    !paymentReferenceRequired || studentPaymentReferenceSchema.safeParse(reference).success;
  const money = (minor: number) => `${currency} ${(minor / 100).toFixed(2)}`;
  const canSave =
    (!recordsPayment || (validAmount && validReference && validCurrency && Boolean(receivedAt))) &&
    (!addsCredits || validLessons);

  let calculation: { message: string; apply?: () => void; label?: string } | null = null;
  if (mode === 'both' && rate !== null && validCurrency) {
    if (amount !== null && (basis === 'payment' || !validLessons)) {
      const count = amount / rate;
      if (Number.isInteger(count) && count <= maxLessons) {
        calculation = {
          message: `${money(amount)} ÷ ${money(rate)} = ${count} ${count === 1 ? 'lesson' : 'lessons'}`,
        };
        if (count !== lessonCount) {
          calculation.label = 'Use lesson count';
          calculation.apply = () => {
            setDraft((current) => ({ ...current, lessons: String(count) }));
            lessonInput.current?.focus();
          };
        }
      } else {
        calculation = {
          message: Number.isInteger(count)
            ? 'A single entry can add up to 500 lessons.'
            : 'This amount does not buy a whole number of lessons at this rate. Enter the credits to add.',
        };
      }
    } else if (validLessons) {
      const total = lessonCount * rate;
      calculation = { message: `${lessonCount} × ${money(rate)} = ${money(total)}` };
      if (total <= STUDENT_PAYMENT_AMOUNT_LIMIT && total !== amount) {
        calculation.label = 'Use amount';
        calculation.apply = () => {
          setDraft((current) => ({ ...current, amount: (total / 100).toFixed(2) }));
          amountInput.current?.focus();
        };
      }
    }
  }

  const clearDraft = (currency: string) => {
    requestId.current = null;
    setHasAttempt(false);
    setDraft(emptyDraft(currency));
    setMode('both');
    setBasis('lessons');
  };

  const discardAttempt = async () => {
    if (saving || submitting.current) return;
    submitting.current = true;
    try {
      if (await onDiscardAttempt()) clearDraft(initialCurrency);
    } finally {
      submitting.current = false;
    }
  };

  const submit = async () => {
    if (!canSave || saving || submitting.current) return;
    const note = draft.note.trim() || null;
    const payment =
      recordsPayment && amount !== null
        ? {
            amountMinor: amount,
            currency,
            receivedAt,
            method: draft.method.trim() || null,
            ...(reference ? { receiptReference: reference } : {}),
            note,
          }
        : null;
    submitting.current = true;
    try {
      const id = (requestId.current ??= crypto.randomUUID());
      setHasAttempt(true);
      if (payment && draft.receivedAt === null) {
        setDraft((current) => ({ ...current, receivedAt: payment.receivedAt }));
      }
      const saved = addsCredits
        ? await onSave({
            kind: 'package',
            body: { requestId: id, lessons: lessonCount, note, payment },
          })
        : payment !== null &&
          (await onSave({ kind: 'payment', body: { ...payment, requestId: id } }));
      if (saved) clearDraft(payment?.currency ?? initialCurrency);
    } finally {
      submitting.current = false;
    }
  };

  return (
    <StudioV2Dialog title="Add billing entry" onClose={onClose} closeDisabled={saving}>
      <form
        className="student-schedule-billing-form student-billing-entry studio-v2-dialog__body"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <fieldset
          className="student-billing-entry__modes student-schedule-billing-wide"
          disabled={saving}
        >
          <legend>Entry type</legend>
          {modes.map(({ value, label }) => (
            <label key={value}>
              <input
                type="radio"
                name="entry-mode"
                checked={mode === value}
                onChange={() => setMode(value)}
              />
              {label}
            </label>
          ))}
        </fieldset>
        {addsCredits && (
          <label>
            Lessons
            <input
              ref={lessonInput}
              type="number"
              min="1"
              max={maxLessons}
              required
              disabled={saving}
              value={draft.lessons}
              onChange={(event) => {
                setBasis('lessons');
                setDraft({ ...draft, lessons: event.target.value });
              }}
            />
          </label>
        )}
        {mode === 'both' && (
          <label>
            Rate per lesson (optional)
            <input
              inputMode="decimal"
              disabled={saving}
              value={draft.rate}
              onChange={(event) => setDraft({ ...draft, rate: event.target.value })}
            />
          </label>
        )}
        {recordsPayment && (
          <>
            <label>
              Amount received
              <input
                ref={amountInput}
                inputMode="decimal"
                required
                disabled={saving}
                value={draft.amount}
                aria-invalid={Boolean(draft.amount && !validAmount)}
                onChange={(event) => {
                  setBasis('payment');
                  setDraft({ ...draft, amount: event.target.value });
                }}
              />
              {draft.amount && !validAmount && (
                <small>
                  {paymentReferenceRequired
                    ? 'Enter an exact amount for this currency with up to two decimal places.'
                    : 'Enter a positive amount with up to two decimal places.'}
                </small>
              )}
            </label>
            <label>
              Currency
              <input
                maxLength={3}
                required
                pattern="[A-Za-z]{3}"
                disabled={saving}
                value={draft.currency}
                onChange={(event) =>
                  setDraft({ ...draft, currency: event.target.value.toUpperCase() })
                }
              />
            </label>
          </>
        )}
        {calculation && (
          <div className="student-billing-entry__calculation student-schedule-billing-wide">
            <span>{calculation.message}</span>
            {calculation.apply && (
              <button
                type="button"
                className="student-billing-entry__apply"
                disabled={saving}
                onClick={calculation.apply}
              >
                {calculation.label}
              </button>
            )}
          </div>
        )}
        {recordsPayment && (
          <>
            <label>
              Payment date
              <input
                type="date"
                required
                disabled={saving}
                value={receivedAt}
                onChange={(event) => setDraft({ ...draft, receivedAt: event.target.value })}
              />
            </label>
            {paymentReferenceRequired && (
              <label>
                Receipt reference
                <input
                  maxLength={80}
                  disabled={saving}
                  required
                  value={draft.receiptReference}
                  aria-invalid={Boolean(reference && !validReference)}
                  onChange={(event) => setDraft({ ...draft, receiptReference: event.target.value })}
                />
                <small>Use the same reference if this payment was entered through Tutor.</small>
              </label>
            )}
            <label>
              Method (optional)
              <input
                maxLength={100}
                disabled={saving}
                value={draft.method}
                onChange={(event) => setDraft({ ...draft, method: event.target.value })}
              />
            </label>
          </>
        )}
        <label className="student-schedule-billing-wide">
          Note (optional)
          <textarea
            rows={2}
            maxLength={2000}
            disabled={saving}
            value={draft.note}
            onChange={(event) => setDraft({ ...draft, note: event.target.value })}
          />
        </label>
        {error && (
          <p className="student-schedule-billing-error" role="alert">
            {error}
          </p>
        )}
        <div className="student-billing-entry__footer student-schedule-billing-wide">
          <p className="student-billing-entry__summary">
            {recordsPayment && amount !== null && validAmount && validCurrency && (
              <span>{money(amount)} received</span>
            )}
            {addsCredits && validLessons && (
              <span>
                +{lessonCount} lesson {lessonCount === 1 ? 'credit' : 'credits'}
              </span>
            )}
          </p>
          <div className="studio-v2-dialog__actions">
            {hasAttempt && (
              <button
                type="button"
                className="product-button product-button--quiet"
                disabled={saving}
                onClick={() => void discardAttempt()}
              >
                Discard draft &amp; refresh billing
              </button>
            )}
            <button
              type="button"
              className="product-button product-button--quiet"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="product-button product-button--primary"
              disabled={!canSave || saving}
            >
              {saving ? 'Saving…' : 'Save entry'}
            </button>
          </div>
        </div>
      </form>
    </StudioV2Dialog>
  );
}
