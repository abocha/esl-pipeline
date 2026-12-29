import { useEffect, useState } from 'react';
import { useRevalidator } from 'react-router-dom';

import { portalRequest } from './portalRequest';
import type { Home, Lesson } from './studentPortalData';

export type BookingRequest = {
  key: string;
  action: 'book' | 'move' | 'cancel';
  lessonId?: string;
  expectedStartsAt?: string;
  startsAt?: string;
};
export type Attempt = {
  request: BookingRequest;
  lessonId?: string;
  /** The server's id for the stored request. */
  requestId?: string;
  /** The schedule on screen is older than this answer. */
  reread?: boolean;
  status:
    | 'sending'
    | 'uncertain'
    | 'unknown'
    | 'dismissed'
    | 'review'
    | 'received'
    | 'confirmed'
    | 'delayed'
    | 'changed'
    | 'refused'
    | 'closed'
    | 'expired';
};

/** A repeated key answers with the state its request has by now, not always with a new receipt. */
export function answeredStatus(state: string): Attempt['status'] {
  if (state === 'review') return 'review';
  if (state === 'succeeded') return 'confirmed';
  if (state === 'needs_review') return 'refused';
  if (state === 'superseded' || state === 'resolved') return 'closed';
  return 'received';
}

// The Calendar worker applies an accepted request seconds later. The lesson itself changes only
// after Google accepted it, so the schedule is the confirmation.
export function appliedLesson(
  lessons: Lesson[],
  { action, lessonId, startsAt }: Omit<BookingRequest, 'key'>,
) {
  return lessons.find((l) =>
    action === 'cancel'
      ? l.id === lessonId && l.status === 'canceled'
      : l.status === 'scheduled' &&
        Date.parse(l.startsAt) === Date.parse(startsAt ?? '') &&
        (action === 'book' || l.id === lessonId),
  );
}
const second = 1000;
const soon = [3, 3, 3, 3, 3];
/** Covers the worker's first retry, about half a minute after a failed try. Then the checks end. */
export const later = [5, 10, 15, 20, 30, 40];

/** Reads the schedule quietly, a fixed number of times. This asks nothing of Google. */
export function watchLessons(
  pauses: number[],
  done: (lessons: Lesson[]) => boolean,
  finish: (result: 'applied' | 'signed-out' | 'timeout') => void,
) {
  const abort = new AbortController();
  let turn = 0;
  let timer = window.setTimeout(look, pauses[0]! * second);
  async function look() {
    const next = await portalRequest<Home>('home', 'GET', undefined, abort.signal).catch(
      (error: unknown) => (error instanceof Error && error.message === '401' ? null : undefined),
    );
    if (abort.signal.aborted) return;
    turn += 1;
    if (next === null) finish('signed-out');
    else if (next && done(next.lessons)) finish('applied');
    else if (turn < pauses.length) timer = window.setTimeout(look, pauses[turn]! * second);
    else finish('timeout');
  }
  return () => {
    abort.abort();
    window.clearTimeout(timer);
  };
}

// Only the submitted operation outlives Schedule. Never persist it or reuse a
// calendar, unsubmitted selection or account response after an access check.
export function useBookingAttempt(home: Pick<Home, 'lessons'> | 'signed-out' | 'error') {
  const [attempt, setAttempt] = useState<Attempt>();
  const { revalidate } = useRevalidator();
  const accepted =
    attempt?.status === 'received' || attempt?.status === 'delayed' ? attempt : undefined;
  const answered = accepted ?? (attempt?.status === 'confirmed' ? attempt : undefined);
  const applied =
    answered && typeof home === 'object'
      ? appliedLesson(home.lessons, answered.request)
      : undefined;
  // The home DTO has no identity field. An owned lesson is specific to one
  // learner. Drop the operation if it disappears, including on profile switch.
  if (
    attempt &&
    (home === 'signed-out' ||
      (typeof home === 'object' &&
        (attempt.lessonId
          ? !home.lessons.some((l) => l.id === attempt.lessonId)
          : home.lessons.length > 0)))
  ) {
    // The learner's first booking is the one lesson that may appear here.
    setAttempt(
      applied && !attempt.lessonId
        ? { ...attempt, lessonId: applied.id, status: 'confirmed', reread: false }
        : undefined,
    );
  } else if (accepted && applied) {
    setAttempt({ ...accepted, status: 'confirmed' });
  }
  // Only the surviving operation can invalidate the current route. A late
  // response from a previous learner must not reset somebody else's work.
  useEffect(() => {
    if (
      attempt?.reread ||
      (attempt?.lessonId && ['received', 'review', 'closed'].includes(attempt.status))
    ) {
      void revalidate();
    }
  }, [attempt, revalidate]);
  // Look quietly, then reload the screen once. A slow calendar is still checked for two minutes.
  useEffect(() => {
    if (!accepted) return;
    const slow = accepted.status === 'delayed';
    return watchLessons(
      slow ? later : soon,
      (lessons) => Boolean(appliedLesson(lessons, accepted.request)),
      (result) => {
        if (result === 'timeout' && !slow)
          setAttempt((current) =>
            current === accepted ? { ...accepted, status: 'delayed' } : current,
          );
        void revalidate();
      },
    );
  }, [accepted, revalidate]);
  // Only says that a booking card was on this screen, so a recheck can hold its place.
  const [offered, setOffered] = useState(false);
  return {
    attempt,
    setAttempt,
    offered,
    setOffered,
    lessons: typeof home === 'object' ? home.lessons : [],
    lessonId: typeof home === 'object' ? home.lessons.at(-1)?.id : undefined,
  };
}
