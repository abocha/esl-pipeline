import { ArrowUpRight } from 'lucide-react';
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import type { StudentLessonUpdate } from '../../utils/api';
import { formatTutorTime } from '../../utils/tutor-time';
import {
  isUpcomingScheduledLesson,
  type useCalendarLessonCancellation,
} from '../calendar/useCalendarLessonCancellation';
import { lessonChargeLabel, lessonHasEnded } from '../students/LessonChargeReview';
import { assignmentLink } from '../students/LessonHomeworkAction';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';
import { DiscardChangesPrompt } from '../system/DiscardChangesPrompt';
import { LessonMaterials } from './LessonMaterials';
import { LessonSummary } from './LessonSummary';
import { homeworkStateLabel } from './lesson-facts';

/** Everything a tutor can do with one lesson, opened from any list that shows it. */
export function LessonPanel({
  lesson,
  studentName,
  timezone,
  busy,
  error,
  homeworkAction,
  chargeReview,
  cancellation,
  scheduleLink,
  extraAction,
  onComplete,
  onNoShow,
  onSave,
  onClose,
}: {
  lesson: StudentLessonDto;
  studentName: string;
  timezone: string | null;
  busy: boolean;
  error?: string | null;
  homeworkAction: ReactNode;
  /** The inline charge question; it must live inside the modal to be reachable. */
  chargeReview: ReactNode;
  cancellation: ReturnType<typeof useCalendarLessonCancellation>;
  /** Present when the panel is opened outside the student's own schedule. */
  scheduleLink?: string;
  extraAction?: ReactNode;
  onComplete: (withoutHomework: boolean) => void;
  onNoShow: () => void;
  /** Resolves to an error message, or null once saved. */
  onSave: (update: StudentLessonUpdate) => Promise<string | null>;
  onClose: () => void;
}) {
  const assignment = assignmentLink(lesson);
  const [editing, setEditing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<false | 'edit' | 'close'>(false);
  const editRef = useRef<HTMLButtonElement>(null);
  const returnToEdit = useRef(false);
  useEffect(() => {
    // Saving disables Edit until the write settles; focus it once it can take focus.
    if (editing || busy || !returnToEdit.current) return;
    returnToEdit.current = false;
    editRef.current?.focus();
  }, [editing, busy]);
  const scheduled = lesson.status === 'scheduled';
  const started = Date.parse(lesson.startsAt) <= Date.now();
  const offersHomework =
    scheduled || lesson.status === 'completed' || lesson.homework.status !== 'not_started';
  const stopEditing = () => {
    returnToEdit.current = true;
    setEditing(false);
    setDirty(false);
    setConfirmDiscard(false);
  };
  const guardLeave = (event: MouseEvent) => {
    if (!dirty) return;
    event.preventDefault();
    setConfirmDiscard('close');
  };
  // Only a completed lesson spends a credit, whatever a canceled one or a no-show has stored.
  const chargeText = scheduled
    ? lesson.plannedCharge == null
      ? 'Charge not set'
      : `Charge: ${lessonChargeLabel(lesson)}`
    : lesson.status === 'completed' && lesson.consumesCredit
      ? `Charged: ${lessonChargeLabel(lesson)}`
      : 'Not charged';
  return (
    <StudioV2Dialog
      title="Lesson"
      drawer
      closeDisabled={busy}
      onClose={() => {
        if (dirty) setConfirmDiscard('close');
        else onClose();
      }}
    >
      <div className="lesson-panel">
        <div className="lesson-panel__summary">
          <LessonSummary
            lesson={lesson}
            timezone={timezone}
            studentName={studentName}
            detail={cancellation.statusIndicator(lesson.id)}
          />
          {scheduleLink ? (
            <Link to={scheduleLink} onClick={guardLeave}>
              Student schedule
            </Link>
          ) : null}
        </div>
        {error ? (
          <p className="lesson-panel__error" role="alert">
            {error}
          </p>
        ) : null}
        {chargeReview}
        {offersHomework ? (
          <section className="lesson-panel__section" aria-label="Homework">
            <header>
              <h3>Homework</h3>
              <span>{homeworkStateLabel(lesson)}</span>
            </header>
            <div className="lesson-panel__actions lesson-panel__actions--lead">
              {homeworkAction}
              {lesson.homework.htmlUrl && assignment ? (
                <Link
                  className="product-button product-button--secondary"
                  to={assignment.to}
                  onClick={guardLeave}
                >
                  Open in Assignments
                </Link>
              ) : null}
            </div>
          </section>
        ) : null}
        {scheduled ? (
          <section className="lesson-panel__section" aria-label="Outcome">
            <header>
              <h3>Outcome</h3>
              {started ? null : <span>Available once the lesson starts</span>}
            </header>
            <div className="lesson-panel__actions">
              <button
                type="button"
                className="product-button product-button--secondary"
                disabled={busy || !started}
                onClick={() => onComplete(false)}
              >
                Complete
              </button>
              {lessonHasEnded(lesson) ? (
                <button
                  type="button"
                  className="product-button product-button--secondary"
                  disabled={busy}
                  onClick={() => onComplete(true)}
                >
                  Complete without homework
                </button>
              ) : null}
              <button
                type="button"
                className="product-button product-button--quiet"
                disabled={busy || !started}
                title="No charge"
                onClick={onNoShow}
              >
                No-show
              </button>
            </div>
          </section>
        ) : null}
        <LessonMaterials lesson={lesson} onLeave={guardLeave} />
        <section className="lesson-panel__section" aria-label="Notes and charge">
          <header>
            <h3>Notes and charge</h3>
            <span>{chargeText}</span>
          </header>
          {editing ? (
            <LessonNotesForm
              lesson={lesson}
              busy={busy}
              confirmDiscard={confirmDiscard !== false}
              onDirtyChange={setDirty}
              onKeepEditing={() => setConfirmDiscard(false)}
              onCancel={() => (dirty ? setConfirmDiscard('edit') : stopEditing())}
              onDiscard={() => {
                stopEditing();
                if (confirmDiscard === 'close') onClose();
              }}
              onSave={async (update) => {
                const failure = await onSave(update);
                if (failure === null) stopEditing();
                return failure;
              }}
            />
          ) : (
            <>
              {lesson.notes?.trim() ? (
                <p className="lesson-panel__notes">{lesson.notes.trim()}</p>
              ) : null}
              <div className="lesson-panel__actions">
                <button
                  ref={editRef}
                  type="button"
                  className="product-button product-button--secondary"
                  disabled={busy}
                  onClick={() => setEditing(true)}
                >
                  Edit
                </button>
              </div>
            </>
          )}
        </section>
        <section className="lesson-panel__section" aria-label="Calendar">
          <header>
            <h3>Calendar</h3>
            <span>
              {lesson.schedulingSource === 'calendar'
                ? 'Google Calendar'
                : 'Historical / unmanaged'}
            </span>
          </header>
          <div className="lesson-panel__actions">
            {lesson.calendarEventUrl ? (
              <a
                className="product-button product-button--secondary"
                href={lesson.calendarEventUrl}
                target="_blank"
                rel="noreferrer"
              >
                {isUpcomingScheduledLesson(lesson) ? 'Reschedule in Google' : 'Open in Google'}
                <ArrowUpRight size={16} aria-hidden="true" />
              </a>
            ) : null}
            {isUpcomingScheduledLesson(lesson) &&
            lesson.schedulingSource === 'calendar' &&
            lesson.workspaceId &&
            cancellation.canCancel ? (
              <button
                type="button"
                className="product-button product-button--quiet lesson-panel__danger"
                disabled={busy || cancellation.operationState(lesson.id) === 'pending'}
                onClick={() =>
                  cancellation.open({
                    workspaceId: lesson.workspaceId!,
                    studentId: lesson.studentId,
                    id: lesson.id,
                    startsAt: lesson.startsAt,
                    displayTime: formatTutorTime(lesson.startsAt, timezone),
                  })
                }
              >
                Cancel lesson
              </button>
            ) : null}
            {extraAction}
          </div>
        </section>
      </div>
    </StudioV2Dialog>
  );
}

function LessonNotesForm({
  lesson,
  busy,
  confirmDiscard,
  onDirtyChange,
  onKeepEditing,
  onCancel,
  onDiscard,
  onSave,
}: {
  lesson: StudentLessonDto;
  busy: boolean;
  confirmDiscard: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onKeepEditing: () => void;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: (update: StudentLessonUpdate) => Promise<string | null>;
}) {
  const scheduled = lesson.status === 'scheduled';
  const savedCharge = scheduled ? lesson.plannedCharge : lesson.consumesCredit;
  const [notes, setNotes] = useState(lesson.notes ?? '');
  const [charge, setCharge] = useState(savedCharge);
  const [error, setError] = useState<string | null>(null);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => notesRef.current?.focus(), []);
  const dirty = notes !== (lesson.notes ?? '') || charge !== savedCharge;
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);
  return (
    <form
      className="lesson-panel__form"
      onSubmit={async (event) => {
        event.preventDefault();
        if (busy || confirmDiscard) return;
        setError(null);
        // An unknown planned charge stays unknown until the tutor chooses one.
        setError(
          await onSave({
            notes: notes || null,
            ...(scheduled
              ? {
                  ...(charge === null ? {} : { plannedCharge: charge }),
                  expectedStatus: 'scheduled' as const,
                  expectedPlannedCharge: lesson.plannedCharge,
                }
              : { consumesCredit: charge ?? lesson.consumesCredit }),
          }),
        );
      }}
    >
      <label>
        Notes
        <textarea
          ref={notesRef}
          disabled={busy}
          value={notes}
          onChange={(event) => setNotes(event.target.value)}
        />
      </label>
      {scheduled && lesson.plannedCharge === null ? (
        <label>
          Lesson charge
          <select
            disabled={busy}
            value={charge === null ? '' : String(charge)}
            onChange={(event) =>
              setCharge(event.target.value === '' ? null : event.target.value === 'true')
            }
          >
            <option value="">Not set</option>
            <option value="true">1 lesson credit</option>
            <option value="false">No charge</option>
          </select>
        </label>
      ) : scheduled || lesson.status === 'completed' ? (
        <label className="lesson-panel__check">
          <input
            type="checkbox"
            disabled={busy}
            checked={charge === true}
            onChange={(event) => setCharge(event.target.checked)}
          />
          Chargeable lesson
        </label>
      ) : null}
      {error ? (
        <p className="lesson-panel__error" role="alert">
          {error}
        </p>
      ) : null}
      {confirmDiscard ? (
        <DiscardChangesPrompt
          label="Unsaved lesson changes"
          onKeepEditing={() => {
            onKeepEditing();
            notesRef.current?.focus();
          }}
          onDiscard={onDiscard}
        />
      ) : (
        <div className="lesson-panel__actions">
          <button type="submit" className="product-button product-button--primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            className="product-button product-button--quiet"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      )}
    </form>
  );
}
