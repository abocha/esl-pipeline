import { Plus } from 'lucide-react';
import { type ReactNode, useRef } from 'react';

import type { CalendarSlotDto } from '@esl-pipeline/contracts';

import { timezoneName } from '../../utils/timezones';
import { DAYS, weekdayOf } from './lesson-facts';
import './Lessons.css';

/** A weekly slot repeats on the weekday of its first lesson, so the two can never disagree. */
function withDate(slot: CalendarSlotDto, startDate: string): CalendarSlotDto {
  return {
    ...slot,
    startDate,
    ...(slot.kind === 'weekly' && startDate ? { weekday: weekdayOf(startDate) } : {}),
  };
}
const withKind = (slot: CalendarSlotDto, kind: CalendarSlotDto['kind']): CalendarSlotDto => ({
  ...slot,
  kind,
  weekday: kind === 'weekly' ? weekdayOf(slot.startDate) : undefined,
  endDate: undefined,
});

/** A lesson that is not in the ledger yet, in the same date and time tile as a saved one. */
export function PlannedLesson({
  slot,
  studentName,
  title,
  state,
}: {
  slot: CalendarSlotDto;
  studentName?: string;
  title: string;
  state?: ReactNode;
}) {
  const wall = new Date(`${slot.startDate}T${slot.localTime}:00Z`);
  const valid = !Number.isNaN(wall.getTime());
  const format = (options: Intl.DateTimeFormatOptions) =>
    valid ? new Intl.DateTimeFormat('en-US', { ...options, timeZone: 'UTC' }).format(wall) : '—';
  return (
    <span className="lesson-summary">
      <span className="lesson-tile">
        <span>{format({ weekday: 'short', month: 'short', day: 'numeric' })}</span>
        <strong>{format({ hour: 'numeric', minute: '2-digit' })}</strong>
      </span>
      <span className="lesson-summary__text">
        <strong>{studentName ?? title}</strong>
        <span>
          {[
            studentName ? title : null,
            `${slot.durationMinutes} min`,
            slot.kind === 'weekly' && valid
              ? `Every ${DAYS[slot.weekday ?? 0]}${slot.endDate ? ` until ${slot.endDate}` : ''}`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
        {state}
      </span>
    </span>
  );
}

export function LessonScheduleForm({
  slots,
  newSlot,
  timezone,
  title,
  recipient,
  emailUnsaved,
  sendInvitation,
  busy,
  onSlotsChange,
  onTitleChange,
  onRecipientChange,
  onSendInvitationChange,
  onSaveEmail,
  onSubmit,
}: {
  slots: CalendarSlotDto[];
  newSlot: () => CalendarSlotDto;
  timezone: string;
  title: string;
  recipient: string;
  emailUnsaved: boolean;
  sendInvitation: boolean;
  busy: boolean;
  onSlotsChange: (slots: CalendarSlotDto[]) => void;
  onTitleChange: (title: string) => void;
  onRecipientChange: (email: string) => void;
  onSendInvitationChange: (send: boolean) => void;
  onSaveEmail: () => void;
  onSubmit: () => void;
}) {
  const emailRef = useRef<HTMLInputElement>(null);
  const update = (index: number, change: (slot: CalendarSlotDto) => CalendarSlotDto) =>
    onSlotsChange(slots.map((slot, i) => (i === index ? change(slot) : slot)));
  return (
    <form
      className="lesson-form"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <section className="lesson-form__section" aria-label="When">
        <header>
          <h3>When</h3>
          <span>{timezoneName(timezone)} time</span>
        </header>
        {slots.map((slot, index) => (
          <fieldset
            className="lesson-form__slot"
            key={index}
            disabled={busy}
            aria-label={`Lesson row ${index + 1}`}
          >
            <div className="lesson-form__repeat">
              <div className="lesson-form__segments">
                {(['one_off', 'weekly'] as const).map((kind) => (
                  <label key={kind}>
                    <input
                      type="radio"
                      name={`lesson-repeat-${index}`}
                      checked={slot.kind === kind}
                      onChange={() => update(index, (current) => withKind(current, kind))}
                    />
                    {kind === 'weekly' ? 'Every week' : 'One lesson'}
                  </label>
                ))}
              </div>
              {slots.length > 1 ? (
                <button
                  type="button"
                  className="product-button product-button--quiet"
                  aria-label={`Remove row ${index + 1}`}
                  onClick={() => onSlotsChange(slots.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
              ) : null}
            </div>
            <label>
              {slot.kind === 'weekly' ? 'First lesson' : 'Date'}
              <input
                required
                type="date"
                value={slot.startDate}
                onChange={(event) =>
                  update(index, (current) => withDate(current, event.target.value))
                }
              />
            </label>
            <label>
              Time
              <input
                required
                type="time"
                value={slot.localTime}
                onChange={(event) =>
                  update(index, (current) => ({ ...current, localTime: event.target.value }))
                }
              />
            </label>
            <label>
              Minutes
              <input
                required
                type="number"
                min="1"
                max="1440"
                value={slot.durationMinutes}
                onChange={(event) =>
                  update(index, (current) => ({
                    ...current,
                    durationMinutes: Number(event.target.value),
                  }))
                }
              />
            </label>
            {slot.kind === 'weekly' ? (
              <label className="lesson-form__until">
                Last date (optional)
                <input
                  type="date"
                  min={slot.startDate}
                  value={slot.endDate ?? ''}
                  onChange={(event) =>
                    update(index, (current) => ({
                      ...current,
                      endDate: event.target.value || undefined,
                    }))
                  }
                />
              </label>
            ) : null}
          </fieldset>
        ))}
        <button
          type="button"
          className="product-button product-button--quiet lesson-form__add"
          disabled={busy || slots.length >= 20}
          onClick={() => onSlotsChange([...slots, newSlot()])}
        >
          <Plus size={16} aria-hidden="true" />
          Add another time
        </button>
      </section>
      <section className="lesson-form__section" aria-label="Invitation">
        <h3>Invitation</h3>
        <label>
          Invitation title
          <input
            required
            maxLength={200}
            disabled={busy}
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
          />
        </label>
        <div className="lesson-form__email">
          <label>
            Student email (optional)
            <input
              ref={emailRef}
              type="email"
              maxLength={320}
              disabled={busy}
              value={recipient}
              onChange={(event) => onRecipientChange(event.target.value)}
            />
          </label>
          {emailUnsaved ? (
            <button
              type="button"
              className="product-button product-button--secondary"
              disabled={busy}
              onClick={() => emailRef.current?.reportValidity() && onSaveEmail()}
            >
              Save email
            </button>
          ) : null}
        </div>
        {emailUnsaved ? <p>Save the email before scheduling.</p> : null}
        <label className="lesson-panel__check">
          <input
            type="checkbox"
            checked={Boolean(recipient) && sendInvitation}
            disabled={busy || !recipient}
            onChange={(event) => onSendInvitationChange(event.target.checked)}
          />
          {recipient ? `Send invitation to ${recipient}` : 'Send invitation'}
        </label>
      </section>
      <footer className="lesson-form__submit">
        <button
          type="submit"
          className="product-button product-button--primary"
          disabled={busy || emailUnsaved}
        >
          {busy ? 'Scheduling…' : slots.length > 1 ? 'Schedule lessons' : 'Schedule lesson'}
        </button>
      </footer>
    </form>
  );
}
