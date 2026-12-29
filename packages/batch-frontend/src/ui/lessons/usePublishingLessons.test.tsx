import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import type { StudentLessonDto } from '@esl-pipeline/contracts';

import { getStudentLesson } from '../../utils/api';
import { usePublishingLessons, withPublishedHomework } from './usePublishingLessons';

vi.mock('../../utils/api', () => ({ getStudentLesson: vi.fn() }));

const lesson = (title: string, status: string, reservedShareSessionId?: string) =>
  ({
    id: 'lesson-1',
    studentId: 'student-1',
    title,
    homework: { status, reservedShareSessionId },
  }) as unknown as StudentLessonDto;

const render = (initial: StudentLessonDto) =>
  renderHook(() => {
    const [lessons, setLessons] = useState([initial]);
    usePublishingLessons(lessons, (updated) =>
      setLessons((current) => withPublishedHomework(current, updated)),
    );
    return lessons;
  });

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(getStudentLesson).mockReset();
});

it('takes only the homework once it is shared, then stops asking', async () => {
  vi.useFakeTimers();
  vi.mocked(getStudentLesson)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(lesson('Server title', 'publishing'))
    .mockResolvedValue(lesson('Server title', 'published'));
  const { result } = render(lesson('Shown title', 'publishing'));

  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(result.current[0]?.homework.status).toBe('publishing');
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(result.current[0]).toMatchObject({
    title: 'Shown title',
    homework: { status: 'published' },
  });
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(getStudentLesson).toHaveBeenCalledTimes(3);
});

it('does not ask about an interrupted Share, which waits for the tutor', async () => {
  vi.useFakeTimers();
  render(lesson('Lesson', 'publishing', 'session-1'));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(getStudentLesson).not.toHaveBeenCalled();
});
