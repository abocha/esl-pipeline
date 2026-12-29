import type {
  CalendarOperationDto,
  CalendarSetupDto,
  CalendarSetupRequestDto,
  CalendarSlotDto,
} from '@esl-pipeline/contracts';

import {
  addDays,
  addEffect,
  type BookingRules,
  day,
  emptyHomework,
  eventUrl,
  localDate,
  OFFLINE_WORKSPACE_ID,
  type OfflineEvent,
  type OfflineLesson,
  type OfflineOperation,
  type OfflineState,
  zonedInstant,
} from './state';

const minute = 60_000;
/** How long the pretend Calendar worker takes, so pending states are visible. */
const workerDelay = 1500;
const projectionDays = 56;
const open = ['pending', 'running', 'retry_wait'];

export const studentName = (state: OfflineState, id: string) =>
  state.students.find((student) => student.id === id)?.name ?? 'Unknown learner';

function when(state: OfflineState, startsAt: string) {
  const { timezone } = state.settings;
  const time = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(new Date(startsAt));
  return `${time} ${timezone}`;
}

export function queueOperation(
  state: OfflineState,
  kind: CalendarOperationDto['kind'],
  work: OfflineOperation['work'],
  more: Partial<CalendarOperationDto> = {},
): OfflineOperation {
  const operation: OfflineOperation = {
    id: crypto.randomUUID(),
    parentId: null,
    kind,
    state: 'pending',
    errorCode: null,
    slotIndex: null,
    eventUrl: null,
    ...more,
    dueAt: Date.now() + workerDelay,
    work,
  };
  state.calendar.operations.unshift(operation);
  state.calendar.operations.length = Math.min(state.calendar.operations.length, 80);
  return operation;
}
export function operationDto({
  dueAt,
  work,
  attempted,
  ...dto
}: OfflineOperation): CalendarOperationDto {
  return dto;
}

export function createSetup(
  state: OfflineState,
  studentId: string,
  request: CalendarSetupRequestDto,
  key: string,
): CalendarSetupDto {
  const known = state.calendar.setupKeys[key];
  if (known) return readSetup(state, known)!;
  const student = state.students.find((item) => item.id === studentId);
  const guest = request.sendInvitation ? (student?.email ?? null) : null;
  const parent = queueOperation(state, 'setup', { type: 'setup' }, { studentId });
  for (const slotIndex of request.slots.keys())
    queueOperation(
      state,
      'create',
      { type: 'create', request, slotIndex, guest },
      { parentId: parent.id, slotIndex, studentId },
    );
  state.calendar.setupKeys[key] = parent.id;
  return readSetup(state, parent.id)!;
}
export function readSetup(state: OfflineState, id: string): CalendarSetupDto | null {
  const operations = state.calendar.operations
    .filter((item) => item.id === id || item.parentId === id)
    .sort((a, b) => (a.slotIndex ?? -1) - (b.slotIndex ?? -1));
  return operations.length ? { id, operations: operations.map(operationDto) } : null;
}

function occurrences(slot: CalendarSlotDto, timezone: string): string[] {
  const start = (date: string) =>
    new Date(zonedInstant(date, slot.localTime, timezone)).toISOString();
  if (slot.kind === 'one_off') return [start(slot.startDate)];
  const last = addDays(localDate(Date.now(), timezone), projectionDays);
  const until = slot.endDate && slot.endDate < last ? slot.endDate : last;
  const found: string[] = [];
  for (let date = slot.startDate; date <= until; date = addDays(date, 1))
    if (new Date(`${date}T00:00:00Z`).getUTCDay() === slot.weekday) found.push(start(date));
  return found;
}

export function newLesson(
  studentId: string,
  event: OfflineEvent,
  title: string | null,
): OfflineLesson {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    studentId,
    workspaceId: OFFLINE_WORKSPACE_ID,
    startsAt: event.startsAt,
    durationMinutes: event.durationMinutes,
    status: 'scheduled',
    consumesCredit: false,
    plannedCharge: true,
    title,
    notes: null,
    creditEventId: null,
    historicalScheduleOrigin: {},
    schedulingSource: 'calendar',
    homework: { ...emptyHomework },
    createdAt: now,
    updatedAt: now,
    eventId: event.id,
    transcript: null,
    followupHidden: false,
  };
}

const notices = {
  book: 'Урок добавлен в расписание',
  move: 'Урок перенесён',
  cancel: 'Урок отменён',
};
/**
 * The product emails a learner only about their own portal request, once Google has it, and links
 * to the schedule without naming the time. Other changes reach an event's guest through Google.
 */
function notify(state: OfflineState, operation: OfflineOperation, event: OfflineEvent) {
  const request = state.requests.find((item) => item.operationId === operation.id);
  const enrollment = state.enrollments.find((item) => item.studentId === request?.studentId);
  if (request && enrollment?.schedule && enrollment.verified)
    addEffect(state, 'email', `To ${enrollment.email}: “${notices[request.action]}”`);
  if (event.guest && operation.work.type !== 'create') tellGuest(state, event);
}
/** Google's own message to a guest after the event changes. */
export function tellGuest(state: OfflineState, event: OfflineEvent) {
  const what = event.cancelled ? 'cancellation' : 'update';
  addEffect(state, 'email', `Google Calendar ${what} to ${event.guest}`);
}

/** Google writes first, then the product's own ledger follows. */
function perform(state: OfflineState, operation: OfflineOperation) {
  const { work } = operation;
  const { events } = state.calendar;
  if (work.type === 'create') {
    const slot = work.request.slots[work.slotIndex]!;
    const starts = occurrences(slot, work.request.timezone);
    for (const startsAt of starts) {
      const event: OfflineEvent = {
        id: crypto.randomUUID(),
        calendarId: state.calendar.calendarId!,
        title: work.request.title,
        startsAt,
        durationMinutes: slot.durationMinutes,
        recurring: slot.kind === 'weekly',
        guest: work.guest,
        cancelled: false,
      };
      events.push(event);
      operation.eventUrl ??= eventUrl(event.id);
      // The product's Calendar sync only admits events that have not started yet. An event made for
      // a past date therefore stays in Google and never becomes a lesson.
      if (Date.parse(startsAt) >= Date.now()) {
        const lesson = newLesson(operation.studentId!, event, work.request.title);
        state.lessons.push(lesson);
        const request = state.requests.find((item) => item.operationId === operation.id);
        if (request) request.bookedLessonId = lesson.id;
      }
    }
    const first = starts[0];
    addEffect(
      state,
      'google',
      `Event created: ${work.request.title}`,
      first
        ? `${when(state, first)}${starts.length > 1 ? ` and ${starts.length - 1} more, weekly` : ''}`
        : 'No date in this range',
    );
    if (work.guest) addEffect(state, 'email', `Google Calendar invitation to ${work.guest}`);
    if (first) notify(state, operation, events.at(-1)!);
    return;
  }
  if (work.type === 'cancel' || work.type === 'move') {
    const lesson = state.lessons.find((item) => item.id === work.lessonId);
    const event = events.find((item) => item.id === lesson?.eventId);
    if (!lesson || !event) return;
    lesson.updatedAt = new Date().toISOString();
    if (work.type === 'cancel') {
      event.cancelled = true;
      lesson.status = 'canceled';
      lesson.consumesCredit = false;
      addEffect(state, 'google', `Event canceled: ${event.title}`, when(state, event.startsAt));
      notify(state, operation, event);
      return;
    }
    const before = event.startsAt;
    event.startsAt = work.startsAt;
    lesson.startsAt = work.startsAt;
    addEffect(
      state,
      'google',
      `Event moved: ${event.title}`,
      `${when(state, before)} → ${when(state, work.startsAt)}`,
    );
    notify(state, operation, event);
    return;
  }
  if (work.type === 'sync') syncFromGoogle(state);
}

/** Lessons stay in the calendar they were made in, and the app only works with the current one. */
export const inLessonCalendar = (state: OfflineState, lesson: OfflineLesson) =>
  state.calendar.events.find((item) => item.id === lesson.eventId)?.calendarId ===
  state.calendar.calendarId;

/** The extra calendars were chosen for another lesson calendar, so learner booking waits. */
export const conflictsNeedReview = ({ booking, calendar }: OfflineState) =>
  booking.conflictIds.length > 0 && booking.conflictConnectionId !== calendar.connectionId;

/** Copies edits made in Google itself to upcoming lessons. */
function syncFromGoogle(state: OfflineState) {
  state.calendar.lastSyncedAt = new Date().toISOString();
  for (const lesson of state.lessons) {
    const event = state.calendar.events.find((item) => item.id === lesson.eventId);
    if (
      event?.calendarId !== state.calendar.calendarId ||
      lesson.status !== 'scheduled' ||
      Date.parse(lesson.startsAt) <= Date.now()
    )
      continue;
    if (event.cancelled) lesson.status = 'canceled';
    lesson.startsAt = event.startsAt;
    lesson.durationMinutes = event.durationMinutes;
  }
}

function timeTaken(state: OfflineState, operation: OfflineOperation): boolean {
  const request = state.requests.find((item) => item.operationId === operation.id);
  if (!request?.startsAt) return false;
  const start = Date.parse(request.startsAt);
  const gap = state.booking.rules.buffer * minute;
  const end = start + request.durationMinutes * minute;
  const own = state.lessons.find((item) => item.id === request.lessonId)?.eventId;
  const calendars = [state.calendar.calendarId, ...state.booking.conflictIds];
  return (
    start <= Date.now() ||
    state.calendar.events.some((event) => {
      const from = Date.parse(event.startsAt);
      return (
        !event.cancelled &&
        event.id !== own &&
        calendars.includes(event.calendarId) &&
        from < end + gap &&
        from + event.durationMinutes * minute > start - gap
      );
    })
  );
}

/** A refused learner request that never reached Google. Only these may be dismissed. */
export const neverWritten = (operation: OfflineOperation | undefined) =>
  operation?.state === 'needs_review' &&
  operation.errorCode === 'slot_unavailable' &&
  !operation.attempted;

export type BookingOverlap = {
  slotIndex: number;
  slotStartsAt: string;
  slotEndsAt: string;
  bookingKind: 'confirmed' | 'in_flight';
  bookingStartsAt: string;
  bookingEndsAt: string;
  studentName: string;
};
/** Times learners hold through the portal, saved or on their way, that new lessons would overlap. */
export function bookingOverlaps(
  state: OfflineState,
  request: CalendarSetupRequestDto,
): BookingOverlap[] {
  const ends = (startsAt: string, minutes: number) =>
    new Date(Date.parse(startsAt) + minutes * minute).toISOString();
  const held = new Map<string, Pick<BookingOverlap, 'bookingKind' | 'studentName'> & Span>();
  for (const item of state.requests) {
    const operation = state.calendar.operations.find((row) => row.id === item.operationId);
    const name = studentName(state, item.studentId);
    // Google may already have a change that was sent, so its time stays taken until that is known.
    const waiting =
      operation &&
      (open.includes(operation.state) ||
        (operation.state === 'needs_review' && operation.attempted));
    if (waiting && item.startsAt)
      held.set(item.id, {
        bookingKind: 'in_flight',
        studentName: name,
        from: item.startsAt,
        to: ends(item.startsAt, item.durationMinutes),
      });
    const moved = item.action === 'move' && operation?.state === 'succeeded' ? item.lessonId : null;
    const lesson = state.lessons.find((row) => row.id === (item.bookedLessonId ?? moved));
    if (lesson?.status === 'scheduled')
      held.set(lesson.id, {
        bookingKind: 'confirmed',
        studentName: name,
        from: lesson.startsAt,
        to: ends(lesson.startsAt, lesson.durationMinutes),
      });
  }
  return request.slots
    .flatMap((slot, slotIndex) =>
      occurrences(slot, request.timezone).flatMap((slotStartsAt) => {
        const slotEndsAt = ends(slotStartsAt, slot.durationMinutes);
        return [...held.values()]
          .filter(
            ({ from, to }) => Date.parse(to) > Date.now() && from < slotEndsAt && to > slotStartsAt,
          )
          .map(({ from, to, bookingKind, studentName }) => ({
            slotIndex,
            slotStartsAt,
            slotEndsAt,
            bookingKind,
            bookingStartsAt: from,
            bookingEndsAt: to,
            studentName,
          }));
      }),
    )
    .sort(
      (a, b) =>
        a.slotIndex - b.slotIndex ||
        a.slotStartsAt.localeCompare(b.slotStartsAt) ||
        a.bookingStartsAt.localeCompare(b.bookingStartsAt) ||
        a.studentName.localeCompare(b.studentName),
    );
}
type Span = { from: string; to: string };

/** Runs the pretend Calendar worker up to the present moment. */
export function settleCalendar(state: OfflineState) {
  const now = Date.now();
  const { connectionId, lastSyncedAt } = state.calendar;
  // The real service also polls Google about once a minute.
  if (
    connectionId &&
    state.faults.google !== 'down' &&
    now - Date.parse(lastSyncedAt ?? '') > minute
  )
    syncFromGoogle(state);
  for (const operation of [...state.calendar.operations].reverse()) {
    // Changes still waiting at a disconnect go on once the calendar is connected again.
    if (
      !connectionId ||
      !open.includes(operation.state) ||
      operation.dueAt > now ||
      operation.kind === 'setup'
    )
      continue;
    if (state.faults.google === 'down') {
      operation.state = 'retry_wait';
      continue;
    }
    // The backend reads Google once more before a learner's change. A refusal here sends nothing.
    if (timeTaken(state, operation)) {
      operation.state = 'needs_review';
      operation.errorCode = 'slot_unavailable';
      continue;
    }
    if (operation.kind !== 'sync') operation.attempted = true;
    if (state.faults.google === 'refuse' && operation.kind !== 'sync') {
      operation.state = 'needs_review';
      operation.errorCode = 'event_write_forbidden';
      continue;
    }
    perform(state, operation);
    operation.state = 'succeeded';
    operation.errorCode = null;
    state.calendar.lastAppliedAt = new Date().toISOString();
  }
  for (const parent of state.calendar.operations) {
    if (parent.kind !== 'setup') continue;
    const children = state.calendar.operations.filter((item) => item.parentId === parent.id);
    parent.state = children.some((item) => item.state === 'needs_review')
      ? 'needs_review'
      : children.every((item) => item.state === 'succeeded')
        ? 'succeeded'
        : 'pending';
  }
}

export const withinNotice = (start: number, now: number, hours: number) =>
  start > now && start - now >= hours * 60 * minute;

/** Same rules as the backend's portal availability: hours, gaps, notice, horizon and day limit. */
export function freeSlots(
  state: OfflineState,
  source?: OfflineLesson,
  rules: BookingRules = state.booking.rules,
): string[] {
  const { timezone } = state.settings;
  const now = Date.now();
  const duration = (source?.durationMinutes ?? rules.duration) * minute;
  const gap = rules.buffer * minute;
  const lessons = state.lessons.filter(
    (lesson) => lesson.status !== 'canceled' && lesson.id !== source?.id,
  );
  const pending = state.requests.filter((request) => {
    const operation = state.calendar.operations.find((item) => item.id === request.operationId);
    return request.startsAt && operation && open.includes(operation.state);
  });
  const calendars = [state.calendar.calendarId, ...state.booking.conflictIds];
  const busy = [
    ...state.calendar.events
      .filter(
        (event) =>
          !event.cancelled && calendars.includes(event.calendarId) && event.id !== source?.eventId,
      )
      .map((event) => ({ startsAt: event.startsAt, minutes: event.durationMinutes })),
    ...lessons.map((lesson) => ({ startsAt: lesson.startsAt, minutes: lesson.durationMinutes })),
    ...pending.map((item) => ({ startsAt: item.startsAt!, minutes: item.durationMinutes })),
  ].map(({ startsAt, minutes }) => ({
    start: Date.parse(startsAt),
    end: Date.parse(startsAt) + minutes * minute,
  }));
  const perDay = new Map<string, number>();
  for (const item of [...lessons, ...pending]) {
    const date = localDate(Date.parse(item.startsAt!), timezone);
    perDay.set(date, (perDay.get(date) ?? 0) + 1);
  }
  const found = new Set<string>();
  const today = localDate(now, timezone);
  for (let offset = 0; offset < rules.horizon; offset++) {
    const date = addDays(today, offset);
    if ((perDay.get(date) ?? 0) >= rules.limit) continue;
    const weekday = new Date(Date.parse(`${date}T00:00:00Z`)).getUTCDay();
    const ranges =
      rules.overrides.find((item) => item.date === date)?.ranges ??
      rules.weekly.filter((item) => item.weekday === weekday);
    for (const range of ranges) {
      const end = zonedInstant(date, range.end, timezone);
      for (
        let start = zonedInstant(date, range.start, timezone);
        start + duration <= end;
        start += duration + gap
      ) {
        if (!withinNotice(start, now, rules.notice)) continue;
        if (busy.some((item) => item.start < start + duration + gap && item.end > start - gap))
          continue;
        found.add(new Date(start).toISOString());
      }
    }
  }
  return [...found].sort();
}
export const bookingHorizon = (state: OfflineState) =>
  Date.now() + state.booking.rules.horizon * day;
