import type { StudentLessonDto } from '@esl-pipeline/contracts';

type CreditCoverageLesson = Pick<StudentLessonDto, 'id' | 'startsAt' | 'status' | 'plannedCharge'>;

interface CreditCoverage {
  existingDeficitCredits: number;
  coveredLessons: number;
  uncoveredLessons: number;
  unknownChargeLessons: number;
  firstUncoveredLesson: { id: string; startsAt: string } | null;
}

// Project one student's lesson units in a half-open window using canonical schedule timestamps.
export function projectLessonCreditCoverage(
  remainingCredits: number,
  lessons: readonly CreditCoverageLesson[],
  window: { from: Date; toExclusive: Date },
): CreditCoverage {
  const from = window.from.getTime();
  const toExclusive = window.toExclusive.getTime();
  const scheduled = lessons
    .filter((lesson) => lesson.status === 'scheduled')
    .map((lesson) => ({ lesson, startsAtMs: Date.parse(lesson.startsAt) }))
    .filter(({ startsAtMs }) => startsAtMs >= from && startsAtMs < toExclusive);
  const chargeable = scheduled
    .filter(({ lesson }) => lesson.plannedCharge === true)
    .sort((left, right) => {
      const byStart = left.startsAtMs - right.startsAtMs;
      if (byStart !== 0) return byStart;
      if (left.lesson.id === right.lesson.id) return 0;
      return left.lesson.id < right.lesson.id ? -1 : 1;
    });

  const coveredLessons = Math.min(Math.max(0, remainingCredits), chargeable.length);
  const firstUncovered = chargeable[coveredLessons]?.lesson;
  return {
    existingDeficitCredits: Math.max(0, -remainingCredits),
    coveredLessons,
    uncoveredLessons: chargeable.length - coveredLessons,
    unknownChargeLessons: scheduled.filter(({ lesson }) => lesson.plannedCharge === null).length,
    firstUncoveredLesson: firstUncovered
      ? { id: firstUncovered.id, startsAt: firstUncovered.startsAt }
      : null,
  };
}
