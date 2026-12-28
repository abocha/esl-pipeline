import { useEffect, useState } from 'react';
import { useRevalidator } from 'react-router-dom';

import type { Home } from './studentPortalData';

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
    | 'changed'
    | 'expired';
};

// Only the submitted operation outlives Schedule. Never persist it or reuse a
// calendar, unsubmitted selection or account response after an access check.
export function useBookingAttempt(home: Pick<Home, 'lessons'> | 'signed-out' | 'error') {
  const [attempt, setAttempt] = useState<Attempt>();
  const { revalidate } = useRevalidator();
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
    setAttempt(undefined);
  }
  // Only the surviving operation can invalidate the current route. A late
  // response from a previous learner must not reset somebody else's work.
  useEffect(() => {
    if (attempt?.lessonId && (attempt.status === 'received' || attempt.status === 'review')) {
      void revalidate();
    }
  }, [attempt, revalidate]);
  return {
    attempt,
    setAttempt,
    lessonId: typeof home === 'object' ? home.lessons.at(-1)?.id : undefined,
  };
}
