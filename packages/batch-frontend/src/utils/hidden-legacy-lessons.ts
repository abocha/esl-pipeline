import type { StudentLessonDto } from '@esl-pipeline/contracts';

const storageKey = (studentId: string) => `student-schedule:hidden-legacy-lessons:${studentId}`;

export function isLegacyScheduledLesson(lesson: StudentLessonDto): boolean {
  return lesson.schedulingSource === 'unmanaged' && lesson.status === 'scheduled';
}

export function readHiddenLegacyLessonIds(studentId: string): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey(studentId)) ?? '[]');
    return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function saveHiddenLegacyLessonIds(studentId: string, lessonIds: string[]): void {
  try {
    localStorage.setItem(storageKey(studentId), JSON.stringify(lessonIds));
  } catch {
    // The current Schedule view can still hide and restore lessons when storage is blocked.
  }
}
