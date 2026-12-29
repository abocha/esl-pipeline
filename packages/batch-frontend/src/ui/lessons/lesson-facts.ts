import type { CalendarSlotDto, StudentLessonDto } from '@esl-pipeline/contracts';

import { lessonHasEnded } from '../students/LessonChargeReview';

export type LessonFacts = Pick<StudentLessonDto, 'startsAt' | 'durationMinutes'> &
  Partial<Pick<StudentLessonDto, 'status' | 'title'>>;

/** The tutor-facing state of a lesson. "Ended" still needs an outcome from the tutor. */
export function lessonStateLabel(lesson: LessonFacts): string {
  switch (lesson.status) {
    case 'completed':
      return 'Completed';
    case 'no_show':
      return 'No-show';
    case 'canceled':
      return 'Canceled';
    case 'scheduled':
      if (lessonHasEnded(lesson)) return 'Ended';
      return Date.parse(lesson.startsAt) <= Date.now() ? 'In progress' : 'Scheduled';
    default:
      return '';
  }
}

const homeworkStates: Record<StudentLessonDto['homework']['status'], string> = {
  not_started: 'Not started',
  not_planned: 'No homework planned',
  session_in_progress: 'In progress',
  draft_in_progress: 'Draft in progress',
  publishing: 'Publishing',
  publication_failed: 'Publishing failed',
  published: 'Shared',
  memory_ready: 'Shared',
};

export const homeworkStateLabel = (lesson: Pick<StudentLessonDto, 'homework'>) =>
  homeworkStates[lesson.homework.status];

export const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();

/** The first date a weekly series actually meets, which may follow its start date. */
export const firstOccurrence = (slot: CalendarSlotDto) => {
  if (slot.kind !== 'weekly') return slot.startDate;
  const date = new Date(`${slot.startDate}T00:00:00Z`);
  date.setUTCDate(
    date.getUTCDate() + (((slot.weekday ?? date.getUTCDay()) - date.getUTCDay() + 7) % 7),
  );
  return date.toISOString().slice(0, 10);
};
