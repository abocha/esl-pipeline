import { isAxiosError } from 'axios';

import type {
  CalendarLearnerBookingConflictDto,
  CalendarLearnerBookingConflictResponseDto,
  CalendarSchedulingStatusDto,
} from '@esl-pipeline/contracts';

const CONFLICT_TOKEN_RE = /^[a-f0-9]{64}$/;

export function parseLearnerBookingConflict(
  error: unknown,
): CalendarLearnerBookingConflictResponseDto | null {
  if (!isAxiosError(error) || error.response?.status !== 409) return null;
  const data = error.response.data as
    | Partial<CalendarLearnerBookingConflictResponseDto>
    | undefined;
  if (
    !data ||
    data.error !== 'learner_booking_conflict' ||
    typeof data.confirmationToken !== 'string' ||
    !CONFLICT_TOKEN_RE.test(data.confirmationToken) ||
    !Array.isArray(data.conflicts) ||
    data.conflicts.length === 0
  ) {
    return null;
  }
  const conflicts: CalendarLearnerBookingConflictDto[] = [];
  for (const item of data.conflicts) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof item.slotIndex !== 'number' ||
      typeof item.slotStartsAt !== 'string' ||
      typeof item.slotEndsAt !== 'string' ||
      (item.bookingKind !== 'confirmed' && item.bookingKind !== 'in_flight') ||
      typeof item.bookingStartsAt !== 'string' ||
      typeof item.bookingEndsAt !== 'string' ||
      typeof item.studentName !== 'string'
    ) {
      return null;
    }
    conflicts.push(item);
  }
  return {
    error: 'learner_booking_conflict',
    confirmationToken: data.confirmationToken,
    conflicts,
  };
}

import type { Policy } from './LearnerBookingSettings';

export function hasBookingHours(rules: Policy['rules'], today: string) {
  return (
    rules.weekly.length > 0 ||
    rules.overrides.some((row) => row.date >= today && row.ranges.length > 0)
  );
}

export const calendarErrorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Calendar action failed. Try again.';

export const attentionCopy = (code: string) => {
  switch (code) {
    case 'lesson_attention_required':
      return 'The teaching calendar has lesson issues. Details are unavailable.';
    case 'association_required':
      return 'ESL Pipeline could not match the Google event to the lesson.';
    case 'association_provenance_conflict':
    case 'identity_conflict':
      return 'The Google event conflicts with an existing lesson link.';
    case 'unsupported_event':
      return 'ESL Pipeline could not use this event’s start or end time. Check that it is a timed event in Google Calendar.';
    case 'provider_event_missing':
      return 'ESL Pipeline could not find the linked event in Google Calendar.';
    case 'protected_lesson_changed':
      return 'Sync found a difference and kept the existing record to protect teaching history.';
    case 'protected_lesson_deleted':
      return 'The Google event was canceled or removed. Sync kept the existing lesson record.';
    case 'protected_series_changed':
      return 'Google Calendar changed the series. Sync kept lessons with protected records.';
    case 'invitation_declined':
      return 'The lesson invitation was declined in Google Calendar.';
    case 'lesson_cancellation_changed':
    case 'stale_version':
      return 'The Google event changed before it could be canceled. Check the latest lesson time and try again.';
    case 'lesson_cancellation_review':
      return 'Google canceled the event. Review the ESL lesson record.';
    case 'event_write_forbidden':
      return 'Google did not allow ESL to cancel this event. Check the event in Google Calendar.';
    case 'write_rejected':
      return 'Google rejected this request, so nothing was saved. Check the details and create it again.';
    case 'sync_stale':
      return 'Calendar sync is behind. Use Sync now to request an update.';
  }
  if (
    [
      'google_reauthorization_required',
      'calendar_reconnect_required',
      'permission_changed',
      'membership_lost',
    ].includes(code)
  )
    return 'Calendar access has changed. Reconnect Google or ask a workspace owner to review the connection.';
  return 'This Calendar change needs review. Your teaching history and billing remain available.';
};

/** One short line for the connection, whichever page shows it. */
export function calendarStateLabel(status: CalendarSchedulingStatusDto): string {
  const minutes = Math.floor((Date.now() - Date.parse(status.lastSyncedAt ?? '')) / 60_000);
  const age = minutes === 0 ? 'just now' : minutes > 0 && minutes < 60 ? `${minutes}m ago` : null;
  return {
    disconnected: 'Disconnected',
    reconnect_required: 'Reconnect required',
    syncing: 'Syncing',
    synced: age ? `Up to date · ${age}` : 'Up to date',
    needs_attention: 'Needs attention',
  }[status.state];
}

export const calendarSyncRunning = (status: CalendarSchedulingStatusDto | null) =>
  status?.state === 'syncing' &&
  status.operations.some(
    ({ kind, state }) => kind === 'sync' && ['pending', 'running', 'retry_wait'].includes(state),
  );

/** What a tutor has to look at: differences still open, those already past, failed cancellations. */
export function calendarAttention(status: CalendarSchedulingStatusDto | null) {
  const items = status?.issues?.items ?? [];
  const open = items.filter((issue) => !issue.historical);
  const cancellations =
    status?.operations.filter((op) => op.kind === 'cancel_lesson' && op.state === 'needs_review') ??
    [];
  return {
    open,
    past: items.filter((issue) => issue.historical),
    cancellations,
    notice:
      status?.errorCode && (status.errorCode !== 'lesson_attention_required' || !open.length)
        ? attentionCopy(status.errorCode)
        : status?.state === 'needs_attention' && !open.length && !cancellations.length
          ? 'A change did not reach Google Calendar. Check learner requests in Your day, or the lesson setup you submitted.'
          : null,
  };
}

export function calendarLessonPath(lessonId: string, studentId: string, studioV2: boolean) {
  return `/students/${encodeURIComponent(studentId)}/${studioV2 ? 'schedule' : 'schedule-billing'}#lesson-${encodeURIComponent(lessonId)}`;
}

export const calendarPermissionScope =
  'Google grants access to events across your calendars. ESL Pipeline writes only to the lesson calendar. Other calendars you select block busy times.';

/** This many calendars are shown at once; more of them get a list of limited height. */
export const shortCalendarList = 4;
