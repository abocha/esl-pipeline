import type { ReactNode, Ref } from 'react';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { formatTutorTime } from '../../utils/tutor-time';
import { LessonSummary } from './LessonSummary';

/** A lesson in a list: the summary opens the lesson, the trailing slot holds its next step. */
export function LessonRow({
  lesson,
  timezone,
  studentName,
  timeOnly,
  detail,
  onOpen,
  rowRef,
  children,
}: {
  lesson: StudentLessonDto;
  timezone: string | null;
  studentName?: string;
  timeOnly?: boolean;
  detail?: ReactNode;
  onOpen: () => void;
  rowRef?: Ref<HTMLElement>;
  children?: ReactNode;
}) {
  const when = formatTutorTime(lesson.startsAt, timezone);
  return (
    <article
      id={`lesson-${lesson.id}`}
      ref={rowRef}
      tabIndex={-1}
      className="lesson-row"
      aria-label={[studentName ?? lesson.title?.trim(), when].filter(Boolean).join(', ')}
    >
      <button
        type="button"
        className="lesson-row__open"
        aria-label={`Open lesson: ${[studentName, lesson.title?.trim(), when].filter(Boolean).join(', ')}`}
        onClick={onOpen}
      >
        <LessonSummary
          lesson={lesson}
          timezone={timezone}
          studentName={studentName}
          timeOnly={timeOnly}
          detail={detail}
        />
      </button>
      {children ? <div className="lesson-row__next">{children}</div> : null}
    </article>
  );
}
