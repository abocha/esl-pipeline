import { BookOpen, TextQuote } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { getStudentLesson } from '../../utils/api';
import {
  lessonChargeLabel,
  lessonHasEnded,
  lessonHomeworkActionLabel,
  type useLessonChargeReview,
} from './LessonChargeReview';

// Active sessions and jobs are selected independently. A publishing job can belong to
// a shared session even when another unfinished session exists for the same lesson.
export function assignmentLink({ homework }: StudentLessonDto) {
  const { status, assignmentSessionId, transcriptResultSessionId, jobId } = homework;
  if (status === 'not_planned' && transcriptResultSessionId)
    return {
      to: `/?sessionId=${encodeURIComponent(transcriptResultSessionId)}`,
      label: 'View transcript',
    };
  if ((status === 'session_in_progress' || status === 'draft_in_progress') && assignmentSessionId)
    return {
      to: `/?sessionId=${encodeURIComponent(assignmentSessionId)}`,
      label: 'Continue assignment',
    };
  if (status === 'publishing' && jobId) {
    // An interrupted Share is replayed by the editor using its reserved job ID.
    if (homework.reservedShareSessionId)
      return {
        to: `/?sessionId=${encodeURIComponent(homework.reservedShareSessionId)}`,
        label: 'Resume publishing',
      };
    return { to: `/?jobId=${encodeURIComponent(jobId)}`, label: 'View publishing status' };
  }
  if (status === 'publication_failed' && jobId)
    return { to: `/?jobId=${encodeURIComponent(jobId)}`, label: 'Review failed publication' };
  if ((status === 'published' || status === 'memory_ready') && jobId)
    return { to: `/?jobId=${encodeURIComponent(jobId)}`, label: 'View assignment' };
  return null;
}

function canStart(lesson: StudentLessonDto) {
  return (
    lesson.homework.status === 'not_started' &&
    (lesson.status === 'scheduled' || lesson.status === 'completed')
  );
}

type Props = {
  disabled: boolean;
  run: (lessonId: string, action: () => Promise<void>) => void;
  reviewCharge: ReturnType<typeof useLessonChargeReview>['requestChargeReview'];
  legacy?: boolean;
  className?: string;
} & (
  | { lesson: StudentLessonDto; followup?: never }
  | {
      lesson?: StudentLessonDto;
      followup: { studentId: string; lessonId: string; description: string };
    }
);

export function LessonHomeworkAction({
  lesson,
  followup,
  disabled,
  run,
  reviewCharge,
  legacy,
  className,
}: Props) {
  const navigate = useNavigate();
  const [failure, setFailure] = useState(false);
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const accessibleName = (label: string) =>
    followup ? `${label} for ${followup.description}` : undefined;
  const icon = !followup && !legacy && <BookOpen size={16} aria-hidden="true" />;
  if (lesson?.homework.htmlUrl) {
    return (
      <a
        href={lesson.homework.htmlUrl}
        target="_blank"
        rel="noreferrer"
        className={className}
        aria-label={accessibleName('Open homework')}
      >
        {icon}Open homework
      </a>
    );
  }
  const link = lesson && assignmentLink(lesson);
  if (link) {
    return (
      <Link to={link.to} className={className} aria-label={accessibleName(link.label)}>
        {lesson.homework.status === 'not_planned'
          ? !legacy && <TextQuote size={16} aria-hidden="true" />
          : icon}
        {link.label}
      </Link>
    );
  }
  if (lesson && !canStart(lesson)) {
    if (!followup && lesson.homework.status === 'not_started') return null;
    // Deliberately no homework: there is no link to miss.
    if (!followup && !legacy && lesson.homework.status === 'not_planned') return null;
    return (
      <span>
        Assignment link unavailable. <Link to="/">View assignments</Link>
      </span>
    );
  }
  const lessonId = followup ? followup.lessonId : lesson.id;
  const studentId = followup ? followup.studentId : lesson.studentId;
  const ended = lesson && lessonHasEnded(lesson);
  if (legacy && !followup && lesson.status === 'scheduled' && !ended) return null;
  const label = !lesson
    ? 'Open follow-up'
    : legacy
      ? 'Add homework'
      : lessonHomeworkActionLabel(lesson.status, Boolean(ended));

  const open = async () => {
    setFailure(false);
    // Reminders lack homework identity. Also recheck before offering to save a
    // legacy charge, since another tab may have started work on this lesson.
    let current = lesson;
    if (followup || (lesson.status === 'scheduled' && ended && lesson.plannedCharge == null)) {
      try {
        current = await getStudentLesson(studentId, lessonId);
      } catch {
        if (active.current) setFailure(true);
        return;
      }
      if (!active.current) return;
      if (current.id !== lessonId || current.studentId !== studentId) {
        setFailure(true);
        return;
      }
    }
    if (!current) return;
    if (canStart(current) && current.status === 'scheduled' && lessonHasEnded(current)) {
      const reviewed = await reviewCharge(current.studentId, current);
      if (!reviewed || !active.current) return;
      if (reviewed.id !== lessonId || reviewed.studentId !== studentId) {
        setFailure(true);
        return;
      }
      current = reviewed;
    }
    const target = assignmentLink(current);
    if (target) navigate(target.to);
    else if (canStart(current))
      navigate(
        `/?studentId=${encodeURIComponent(current.studentId)}&lessonId=${encodeURIComponent(current.id)}`,
      );
    else setFailure(true);
  };
  return (
    <>
      <button
        type="button"
        className={className}
        disabled={disabled}
        aria-label={accessibleName(label)}
        title={
          lesson?.status === 'scheduled' && ended
            ? lesson.plannedCharge == null
              ? 'Review lesson charge'
              : lessonChargeLabel(lesson)
            : undefined
        }
        onClick={() => run(lessonId, open)}
      >
        {icon}
        {label}
      </button>
      {failure && (
        <span role="alert">
          Could not open this lesson. Try again. <Link to="/">View assignments</Link>
        </span>
      )}
    </>
  );
}
