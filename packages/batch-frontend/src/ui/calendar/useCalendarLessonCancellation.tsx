import { useCallback, useState } from 'react';

import type { CalendarOperationDto, CalendarSchedulingStatusDto } from '@esl-pipeline/contracts';

import { cancelCalendarLesson } from '../../utils/api';
import { StudioV2Dialog } from '../studio-v2/StudioV2Dialog';

interface LessonActionTarget {
  workspaceId: string;
  studentId: string;
  id: string;
  startsAt: string;
  displayTime: string;
}

export function isUpcomingScheduledLesson(lesson: { status: string; startsAt: string }) {
  return lesson.status === 'scheduled' && Date.parse(lesson.startsAt) > Date.now();
}

export function useCalendarLessonCancellation() {
  const [status, setStatus] = useState<CalendarSchedulingStatusDto | null>(null);
  const [canCancel, setCanCancel] = useState(false);
  const [local, setLocal] = useState<CalendarOperationDto[]>([]);
  const [target, setTarget] = useState<LessonActionTarget | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onCalendarStatus = useCallback(
    (next: CalendarSchedulingStatusDto, canSchedule: boolean) => {
      setStatus(next);
      setCanCancel(canSchedule);
      setLocal((current) =>
        canSchedule
          ? current.filter((item) => !next.operations.some((op) => op.id === item.id))
          : [],
      );
    },
    [],
  );
  const operationState = (lessonId: string) => {
    const state =
      local.find((op) => op.lessonId === lessonId)?.state ??
      status?.operations.find((op) => op.kind === 'cancel_lesson' && op.lessonId === lessonId)
        ?.state;
    return state === 'needs_review'
      ? 'needs_review'
      : state === 'pending' || state === 'running' || state === 'retry_wait'
        ? 'pending'
        : null;
  };
  const statusIndicator = (lessonId: string) => {
    const state = operationState(lessonId);
    if (state === 'pending') return <span role="status">Updating Google Calendar…</span>;
    return state === 'needs_review' ? <span>Cancellation needs review</span> : null;
  };

  const open = (lesson: LessonActionTarget) => {
    setError(null);
    setTarget(lesson);
  };
  const confirm = async (lesson: LessonActionTarget) => {
    setSaving(true);
    setError(null);
    try {
      const operation = await cancelCalendarLesson(
        lesson.workspaceId,
        lesson.studentId,
        lesson.id,
        lesson.startsAt,
      );
      setLocal((current) => [operation, ...current.filter((item) => item.lessonId !== lesson.id)]);
      setTarget(null);
    } catch {
      setError(
        'Could not request cancellation. Check the lesson in Google Calendar and try again.',
      );
    } finally {
      setSaving(false);
    }
  };

  const dialog = target && (
    <StudioV2Dialog
      title="Cancel this lesson?"
      onClose={() => setTarget(null)}
      closeDisabled={saving}
    >
      <div className="calendar-scheduling-panel calendar-v2-drawer">
        <p>{target.displayTime}</p>
        <p>This cancels the lesson in ESL and Google Calendar. Google will notify any guests.</p>
        {error && <p role="alert">{error}</p>}
        <div className="calendar-actions">
          <button
            type="button"
            className="product-button product-button--secondary"
            disabled={saving}
            onClick={() => setTarget(null)}
          >
            Keep lesson
          </button>
          <button
            type="button"
            className="product-button product-button--danger"
            disabled={saving}
            onClick={() => void confirm(target)}
          >
            {saving ? 'Requesting cancellation…' : 'Cancel lesson'}
          </button>
        </div>
      </div>
    </StudioV2Dialog>
  );

  return { canCancel, onCalendarStatus, operationState, statusIndicator, open, dialog };
}
