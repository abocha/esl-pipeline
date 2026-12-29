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
    | 'expired';
};

// The Calendar worker applies an accepted request seconds later. The lesson itself changes only
// after Google accepted it, so the schedule is the confirmation.
function appliedLesson(lessons: Lesson[], { action, lessonId, startsAt }: BookingRequest) {
  return lessons.find((l) =>
    action === 'cancel'
      ? l.id === lessonId && l.status === 'canceled'
      : l.status === 'scheduled' &&
        Date.parse(l.startsAt) === Date.parse(startsAt ?? '') &&
        (action === 'book' || l.id === lessonId),
  );
}
const checkEvery = 3000;
const checks = 5;

// Only the submitted operation outlives Schedule. Never persist it or reuse a
// calendar, unsubmitted selection or account response after an access check.
export function useBookingAttempt(home: Pick<Home, 'lessons'> | 'signed-out' | 'error') {
  const [attempt, setAttempt] = useState<Attempt>();
  const { revalidate } = useRevalidator();
  const accepted =
    attempt?.status === 'received' || attempt?.status === 'delayed' ? attempt : undefined;
  const applied =
    accepted && typeof home === 'object'
      ? appliedLesson(home.lessons, accepted.request)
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
        ? { ...attempt, lessonId: applied.id, status: 'confirmed' }
        : undefined,
    );
  } else if (attempt && applied) {
    setAttempt({ ...attempt, status: 'confirmed' });
  }
  // Only the surviving operation can invalidate the current route. A late
  // response from a previous learner must not reset somebody else's work.
  useEffect(() => {
    if (attempt?.lessonId && (attempt.status === 'received' || attempt.status === 'review')) {
      void revalidate();
    }
  }, [attempt, revalidate]);
  // Look quietly, then reload the screen once. Reading the schedule asks nothing of Google.
  const waiting = attempt?.status === 'received' ? attempt : undefined;
  useEffect(() => {
    if (!waiting) return;
    const abort = new AbortController();
    let left = checks;
    let timer = window.setTimeout(look, checkEvery);
    async function look() {
      left -= 1;
      const next = await portalRequest<Home>('home', 'GET', undefined, abort.signal).catch(
        (error: unknown) => (error instanceof Error && error.message === '401' ? null : undefined),
      );
      if (abort.signal.aborted) return;
      const found = next && appliedLesson(next.lessons, waiting!.request);
      if (next !== null && !found && left > 0) {
        timer = window.setTimeout(look, checkEvery);
        return;
      }
      if (next !== null && !found)
        setAttempt((current) =>
          current === waiting ? { ...waiting!, status: 'delayed' } : current,
        );
      void revalidate();
    }
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [waiting, revalidate]);
  return {
    attempt,
    setAttempt,
    lessons: typeof home === 'object' ? home.lessons : [],
    lessonId: typeof home === 'object' ? home.lessons.at(-1)?.id : undefined,
  };
}
