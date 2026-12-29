import type { ReactNode } from 'react';

import { formatTutorTime } from '../../utils/tutor-time';
import { type LessonFacts, lessonStateLabel } from './lesson-facts';
import './Lessons.css';

/** One lesson, drawn the same way wherever a tutor meets it. */
export function LessonSummary({
  lesson,
  timezone,
  studentName,
  timeOnly = false,
  detail,
}: {
  lesson: LessonFacts;
  timezone: string | null;
  studentName?: string | null;
  /** For rows already grouped under their day. */
  timeOnly?: boolean;
  detail?: ReactNode;
}) {
  const title = lesson.title?.trim();
  const facts = [
    studentName ? title : null,
    lesson.durationMinutes ? `${lesson.durationMinutes} min` : null,
    lessonStateLabel(lesson),
  ].filter(Boolean);
  return (
    <span className="lesson-summary">
      <time className="lesson-tile" dateTime={lesson.startsAt}>
        {timeOnly ? null : (
          <span>
            {formatTutorTime(lesson.startsAt, timezone, {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
            })}
          </span>
        )}
        <strong>
          {formatTutorTime(lesson.startsAt, timezone, { hour: 'numeric', minute: '2-digit' })}
        </strong>
      </time>
      <span className="lesson-summary__text">
        <strong>{studentName || title || 'Lesson'}</strong>
        <span>{facts.join(' · ')}</span>
        {detail}
      </span>
    </span>
  );
}
