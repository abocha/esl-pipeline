import type {
  BusinessLessonDto,
  CalendarOperationDto,
  CalendarSetupRequestDto,
  CalendarSlotDto,
  StudentLessonHomeworkDto,
} from '@esl-pipeline/contracts';

// One fictional teaching week shared by the agenda, student schedule and assignment entry.
// Everything is in memory; reload restores it.
const TIMEZONE_OFFSET_MS = 7 * 3_600_000; // Asia/Bangkok, the sandbox workspace clock.
const DAY_MS = 86_400_000;
const students = {
  'student-alex': 'Alex',
  'student-cora': 'Cora Preview',
} as const;

const uuid = (index: number) => `5a4d0000-0000-4000-8000-${String(index).padStart(12, '0')}`;
export const LESSON_WORKFLOW_RESUME_SESSION = 'session-cora';

const homework = (patch: Partial<StudentLessonHomeworkDto> = {}): StudentLessonHomeworkDto => ({
  status: 'not_started',
  assignmentSessionId: null,
  promptPackageId: null,
  draftId: null,
  jobId: null,
  homeworkMemoryEntryId: null,
  transcriptResultSessionId: null,
  htmlUrl: null,
  updatedAt: null,
  ...patch,
});

export function createLessonWorkflowSandbox() {
  const now = Date.now();
  const midnight = Math.floor((now + TIMEZONE_OFFSET_MS) / DAY_MS) * DAY_MS - TIMEZONE_OFFSET_MS;
  let nextId = 1;
  const lesson = (
    studentId: string,
    startsAt: number,
    patch: Partial<BusinessLessonDto> = {},
  ): BusinessLessonDto => ({
    id: uuid(nextId++),
    studentId,
    studentName: students[studentId as keyof typeof students] ?? 'Student',
    studentScheduleBillingPath: `/students/${studentId}/schedule-billing`,
    workspaceId: 'workspace-sandbox',
    startsAt: new Date(startsAt).toISOString(),
    timezone: 'Asia/Bangkok',
    durationMinutes: 50,
    status: 'scheduled',
    // The backend stores a credit only once the lesson is completed.
    consumesCredit: patch.status === 'completed',
    plannedCharge: true,
    title: null,
    notes: null,
    creditEventId: null,
    historicalScheduleOrigin: {},
    schedulingSource: 'calendar',
    calendarEventUrl: 'https://calendar.google.com/',
    homework: homework(),
    createdAt: new Date(now - DAY_MS).toISOString(),
    updatedAt: new Date(now - DAY_MS).toISOString(),
    ...patch,
  });
  const at = (day: number, hour: number) => midnight + day * DAY_MS + hour * 3_600_000;
  // At any hour the walkthrough needs one lesson that has ended but is not completed.
  const halfHour = 1_800_000;
  const justEnded = Math.min(at(0, 11), Math.floor((now - 3 * halfHour) / halfHour) * halfHour);
  const lessons = [
    lesson('student-alex', at(-7, 11), {
      status: 'completed',
      title: 'Workplace updates',
      homework: homework({ status: 'published' }),
    }),
    lesson('student-alex', at(-4, 11), { status: 'completed', title: 'Phone calls' }),
    lesson('student-cora', at(-2, 15), {
      status: 'completed',
      title: 'Client follow-ups',
      homework: homework({
        status: 'session_in_progress',
        assignmentSessionId: LESSON_WORKFLOW_RESUME_SESSION,
      }),
    }),
    lesson('student-alex', justEnded, { title: 'Travel plans' }),
    lesson('student-cora', at(0, 18), { title: 'Asking for clarification' }),
    lesson('student-alex', at(1, 11)),
    lesson('student-cora', at(3, 15)),
  ];

  const sessions = new Map<string, Record<string, unknown>>();

  const schedule = (studentId: string, request: CalendarSetupRequestDto, studentName?: string) => {
    for (const slot of request.slots) {
      for (const startsAt of occurrences(slot)) {
        lessons.push(
          lesson(studentId, startsAt, {
            title: request.title,
            durationMinutes: slot.durationMinutes,
            ...(studentName ? { studentName } : {}),
          }),
        );
      }
    }
    lessons.sort((left, right) => left.startsAt.localeCompare(right.startsAt));
  };

  const windows = (studentId: string) => {
    const mine = lessons.filter((item) => item.studentId === studentId);
    const day = (item: BusinessLessonDto) => Date.parse(item.startsAt) - midnight;
    return {
      timezone: 'Asia/Bangkok',
      date: new Date(midnight + TIMEZONE_OFFSET_MS).toISOString().slice(0, 10),
      today: mine.filter((item) => day(item) >= 0 && day(item) < DAY_MS),
      recent: { items: mine.filter((item) => day(item) < 0).reverse(), nextCursor: null },
      upcoming: { items: mine.filter((item) => day(item) >= DAY_MS), nextCursor: null },
    };
  };

  const nextLesson = (studentId: string) =>
    lessons.find(
      (item) =>
        item.studentId === studentId &&
        item.status === 'scheduled' &&
        Date.parse(item.startsAt) >= Date.now(),
    ) ?? null;

  const find = (lessonId: string) => lessons.find((item) => item.id === lessonId);

  const update = (lessonId: string, body: Record<string, unknown>) => {
    const item = find(lessonId);
    if (!item) return;
    if (typeof body.notes === 'string' || body.notes === null) item.notes = body.notes;
    if (typeof body.plannedCharge === 'boolean') item.plannedCharge = body.plannedCharge;
    if (body.status === 'completed' || body.status === 'no_show') {
      item.status = body.status;
      item.consumesCredit = body.status === 'completed' && item.plannedCharge !== false;
      if (body.skipHomeworkFollowup) item.homework = homework({ status: 'not_planned' });
    } else if (typeof body.consumesCredit === 'boolean') {
      item.consumesCredit = body.consumesCredit;
    }
    item.updatedAt = new Date().toISOString();
  };

  const cancellations: CalendarOperationDto[] = [];
  let lastAppliedAt: string | null = null;
  const cancel = (lessonId: string): CalendarOperationDto => {
    const operation: CalendarOperationDto = {
      id: `cancel-${lessonId}`,
      parentId: null,
      kind: 'cancel_lesson',
      state: 'pending',
      errorCode: null,
      slotIndex: null,
      eventUrl: null,
      lessonId,
    };
    cancellations.push(operation);
    return { ...operation };
  };
  /** Like the backend, a request is applied later and announced by the next status check. */
  const calendarOperations = () => {
    for (const operation of cancellations) {
      if (operation.state !== 'pending') continue;
      operation.state = 'succeeded';
      lastAppliedAt = new Date().toISOString();
      const item = find(operation.lessonId!);
      if (item) item.status = 'canceled';
    }
    return { operations: cancellations.map((operation) => ({ ...operation })), lastAppliedAt };
  };

  /** Sharing cancelled before a page existed leaves the lesson free for new homework. */
  const freeHomework = (lessonId: string) => {
    const item = find(lessonId);
    if (item) item.homework = homework();
  };

  /** Starting homework from an ended lesson completes it, as the backend does. */
  const startHomework = (lessonId: string, session: Record<string, unknown>) => {
    sessions.set(String(session.id), session);
    const item = find(lessonId);
    if (!item) return;
    const ended = Date.parse(item.startsAt) + item.durationMinutes * 60_000 <= Date.now();
    if (item.status === 'scheduled' && ended) update(lessonId, { status: 'completed' });
    item.homework = homework({
      status: 'session_in_progress',
      assignmentSessionId: String(session.id),
    });
  };

  return {
    lessons,
    sessions,
    schedule,
    windows,
    nextLesson,
    find,
    update,
    cancel,
    calendarOperations,
    startHomework,
    freeHomework,
  };
}

function occurrences(slot: CalendarSlotDto): number[] {
  const start = Date.parse(`${slot.startDate}T${slot.localTime}:00Z`) - TIMEZONE_OFFSET_MS;
  if (slot.kind === 'one_off') return [start];
  const weekday = new Date(`${slot.startDate}T00:00:00Z`).getUTCDay();
  const first = start + (((slot.weekday ?? weekday) - weekday + 7) % 7) * DAY_MS;
  const end = slot.endDate ? Date.parse(`${slot.endDate}T23:59:59Z`) - TIMEZONE_OFFSET_MS : null;
  return Array.from({ length: 4 }, (_, index) => first + index * 7 * DAY_MS).filter(
    (value) => end === null || value <= end,
  );
}
