import { useEffect, useRef } from 'react';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { getStudentLesson } from '../../utils/api';

const POLL_MS = 5000;

/** Sharing finishes on the server, so an open lesson list has to ask when the homework is ready. */
export function usePublishingLessons(
  lessons: StudentLessonDto[],
  onChange: (lesson: StudentLessonDto) => void,
) {
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  // An interrupted Share waits for the tutor, not for the server.
  const publishing = [
    ...new Set(
      lessons
        .filter(
          ({ homework }) => homework.status === 'publishing' && !homework.reservedShareSessionId,
        )
        .map(({ studentId, id }) => `${studentId}/${id}`),
    ),
  ].join(' ');

  useEffect(() => {
    if (!publishing) return;
    let active = true;
    let pending = false;
    const poll = async () => {
      if (pending || document.hidden) return;
      pending = true;
      const results = await Promise.allSettled(
        publishing.split(' ').map((key) => {
          const [studentId = '', lessonId = ''] = key.split('/');
          return getStudentLesson(studentId, lessonId);
        }),
      );
      pending = false;
      if (!active) return;
      for (const result of results)
        if (result.status === 'fulfilled' && result.value.homework.status !== 'publishing')
          latest.current(result.value);
    };
    const timer = window.setInterval(() => void poll(), POLL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [publishing]);
}

/** Only the homework is taken, and only while the list still shows it as publishing. */
export function withPublishedHomework<T extends StudentLessonDto>(
  lessons: T[],
  updated: StudentLessonDto,
): T[] {
  return lessons.map((lesson) =>
    lesson.id === updated.id && lesson.homework.status === 'publishing'
      ? { ...lesson, homework: updated.homework }
      : lesson,
  );
}
