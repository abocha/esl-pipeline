import { describe, expect, it } from 'vitest';

import { projectLessonCreditCoverage } from '../src/application/project-lesson-credit-coverage.js';

const window = {
  from: new Date('2026-12-11T00:00:00Z'),
  toExclusive: new Date('2026-12-14T00:00:00Z'),
};

const first = {
  id: 'first',
  startsAt: '2026-12-11T00:00:00Z',
  status: 'scheduled' as const,
  plannedCharge: true,
};
const second = { ...first, id: 'second', startsAt: '2026-12-12T04:00:00Z' };
const third = { ...second, id: 'third', startsAt: '2026-12-11T23:00:00-05:00' };

describe('projectLessonCreditCoverage', () => {
  it('allocates two credits in start-time and ID order across three eligible lessons', () => {
    const lessons = [
      third,
      { ...first, id: 'past', startsAt: '2026-12-10T23:59:59Z' },
      second,
      { ...first, id: 'canceled', status: 'canceled' as const },
      { ...first, id: 'free', plannedCharge: false },
      { ...first, id: 'legacy', plannedCharge: null },
      { ...first, id: 'window-end', startsAt: '2026-12-14T00:00:00Z' },
      first,
    ];

    expect(projectLessonCreditCoverage(2, lessons, window)).toEqual({
      existingDeficitCredits: 0,
      coveredLessons: 2,
      uncoveredLessons: 1,
      unknownChargeLessons: 1,
      firstUncoveredLesson: { id: third.id, startsAt: third.startsAt },
    });
  });

  it.each([
    { balance: 0, deficit: 0 },
    { balance: -2, deficit: 2 },
  ])('keeps the starting deficit separate at balance $balance', ({ balance, deficit }) => {
    expect(projectLessonCreditCoverage(balance, [first], window)).toEqual({
      existingDeficitCredits: deficit,
      coveredLessons: 0,
      uncoveredLessons: 1,
      unknownChargeLessons: 0,
      firstUncoveredLesson: { id: first.id, startsAt: first.startsAt },
    });
  });

  it('returns no first uncovered lesson when all lessons are covered', () => {
    expect(projectLessonCreditCoverage(2, [first, second], window)).toEqual({
      existingDeficitCredits: 0,
      coveredLessons: 2,
      uncoveredLessons: 0,
      unknownChargeLessons: 0,
      firstUncoveredLesson: null,
    });
  });
});
