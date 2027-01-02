import type {
  BusinessLessonDto,
  BusinessReminderDto,
  BusinessScheduleSurfaceResponse,
  BusinessStatsSurfaceResponse,
  StudentActivityItem,
  StudentLessonDto,
  StudentReminderRecommendationDto,
  StudentScheduleBillingSurfaceResponse,
  UpdateStudentLessonRequest,
} from '@esl-pipeline/contracts';
import {
  calendarSetupRequestSchema,
  sameStudentSettings,
  studentMatchRank,
  studentSearchKey,
  updateStudentSettingsSchema,
} from '@esl-pipeline/contracts';

import { createStudentMaterialsSandbox } from '../student-materials-sandbox';
import {
  bookingOverlaps,
  conflictsNeedReview,
  createSetup,
  inLessonCalendar,
  neverWritten,
  newLesson,
  operationDto,
  queueOperation,
  readSetup,
  studentName,
  teacherStudentName,
} from './calendar';
import {
  addDays,
  addEffect,
  creditEvent,
  eventUrl,
  googleCalendarName,
  googleCalendars,
  lessonEnds,
  listedCalendars,
  localDate,
  OFFLINE_WORKSPACE_ID,
  type OfflineLesson,
  type OfflineState,
  type OfflineStudent,
  TUTOR_GOOGLE_EMAIL,
} from './state';

export type OfflineReply = { status: number; data?: unknown };
export type OfflineRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  /** Parsed JSON. FormData uploads arrive in `raw`. */
  body: Record<string, unknown>;
  raw: unknown;
  headers: Record<string, string>;
};

const ok = (data: unknown): OfflineReply => ({ status: 200, data });
const refuse = (status: number, error: string, message: string): OfflineReply => ({
  status,
  data: { error, code: error, message },
});
const notFound = refuse(404, 'not_found', 'Not found in the offline sandbox.');
const optionalText = (value: unknown) => (typeof value === 'string' ? value : null);
const maxStoredFile = 400_000;
async function digest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function studentOption(student: OfflineStudent) {
  return {
    id: student.id,
    name: student.displayName ?? student.name,
    ...(student.displayName ? { originalName: student.name } : {}),
    ...(student.aliases?.length ? { aliases: student.aliases } : {}),
  };
}

function nameTaken(state: OfflineState, name: string, exceptId?: string) {
  const key = studentSearchKey(name);
  return state.students.some(
    (item) =>
      item.id !== exceptId &&
      (studentSearchKey(item.name) === key ||
        (item.displayName && studentSearchKey(item.displayName) === key)),
  );
}

export function studentDto(student: OfflineStudent) {
  return {
    id: student.id,
    student: student.name,
    displayName: student.displayName,
    aliases: student.aliases,
    email: student.email,
    dbId: null,
    pageParentId: null,
    colorPreset: 'blue',
    accentPreference: 'american',
    voices: {},
    manifestPreset: null,
    archivedAt: student.archivedAt,
    archivedBy: student.archivedAt ? 'sandbox-tutor' : null,
    archiveReason: null,
  };
}
function lessonDto(state: OfflineState, lesson: OfflineLesson): StudentLessonDto {
  const { eventId, transcript, followupHidden, ...dto } = lesson;
  return {
    ...dto,
    timezone: state.settings.timezone,
    calendarEventUrl: eventId ? eventUrl(eventId) : null,
  };
}
function creditSummary(state: OfflineState, studentId: string) {
  const events = state.credits.filter((item) => item.studentId === studentId && !item.voidedAt);
  const total = (type: string) =>
    events
      .filter((item) => item.eventType === type)
      .reduce((sum, item) => sum + item.quantityDelta, 0);
  const purchased = total('credit_added');
  const consumed = -total('credit_consumed');
  const adjustments = total('credit_adjusted');
  const remaining = purchased - consumed + adjustments;
  return {
    purchased,
    consumed,
    adjustments,
    remaining,
    lowBalanceThreshold: state.settings.topUpThreshold,
    isLow: remaining <= state.settings.topUpThreshold,
    isNegative: remaining < 0,
  };
}
function lessonWindows(state: OfflineState, studentId: string) {
  const { timezone } = state.settings;
  const today = localDate(Date.now(), timezone);
  const rows = state.lessons
    .filter((lesson) => lesson.studentId === studentId)
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  const date = (lesson: OfflineLesson) => localDate(Date.parse(lesson.startsAt), timezone);
  return {
    date: today,
    today: rows.filter((lesson) => date(lesson) === today),
    upcoming: rows.filter((lesson) => date(lesson) > today),
    recent: rows.filter((lesson) => date(lesson) < today).reverse(),
  };
}
const lessonSummary = (lesson: OfflineLesson) => ({
  lessonId: lesson.id,
  startsAt: lesson.startsAt,
  durationMinutes: lesson.durationMinutes,
  title: lesson.title,
});
function reminders(state: OfflineState, studentId: string): StudentReminderRecommendationDto[] {
  const name = studentName(state, studentId);
  const { remaining, isLow } = creditSummary(state, studentId);
  const credits = `${remaining} lesson credit${Math.abs(remaining) === 1 ? '' : 's'}`;
  const own = state.lessons.filter((lesson) => lesson.studentId === studentId);
  const topUp = `Hi ${name}, your lesson balance is ${remaining}. Would you like to discuss a top-up?`;
  const manual = { channel: 'manual', actionIntent: 'copy_text' } as const;
  const found: StudentReminderRecommendationDto[] = [];
  if (!own.some((item) => item.status === 'scheduled' && Date.parse(item.startsAt) > Date.now()))
    found.push({
      ...manual,
      type: 'no_next_lesson',
      severity: 'attention',
      title: 'Schedule the next lesson',
      message: 'No upcoming lesson is scheduled.',
      copyText: `Hi ${name}, let's schedule our next English lesson.`,
    });
  if (isLow)
    found.push({
      ...manual,
      type: 'low_balance',
      severity: remaining < 0 ? 'urgent' : 'attention',
      title: remaining < 0 ? 'Balance is negative' : 'Lesson credits are low',
      message: `${credits} remaining.`,
      copyText: topUp,
    });
  if (remaining <= 0)
    found.push({
      ...manual,
      type: 'payment_followup',
      severity: remaining < 0 ? 'urgent' : 'attention',
      title: 'Review lesson credit balance',
      message: `${credits} remaining.`,
      copyText: topUp,
    });
  for (const lesson of own
    .filter(
      (item) =>
        ['scheduled', 'completed'].includes(item.status) &&
        lessonEnds(item) <= Date.now() &&
        !['published', 'memory_ready', 'not_planned'].includes(item.homework.status) &&
        !item.followupHidden,
    )
    .sort((a, b) => b.startsAt.localeCompare(a.startsAt)))
    found.push({
      type: 'lesson_followup',
      channel: 'manual',
      actionIntent: 'complete_lesson_and_start_assignment',
      severity: 'attention',
      lessonId: lesson.id,
      lessonStatus: lesson.status,
      lessonConsumesCredit: lesson.consumesCredit,
      lessonSummary: lessonSummary(lesson),
      title: 'Finish lesson follow-up',
      message: 'The scheduled lesson time has passed and homework is not published yet.',
      copyText: `Complete ${name}'s lesson record and start the homework assignment.`,
    });
  return found;
}
function latestHidden(state: OfflineState, studentId?: string) {
  const hidden = state.latestHidden;
  if (!hidden || (studentId && hidden.studentId !== studentId)) return null;
  const lesson = state.lessons.find((item) => item.id === hidden.lessonId);
  return {
    type: 'lesson_followup' as const,
    lessonId: hidden.lessonId,
    hiddenAt: hidden.at,
    lessonSummary: lesson ? lessonSummary(lesson) : null,
  };
}

export function scheduleBilling(
  state: OfflineState,
  studentId: string,
): StudentScheduleBillingSurfaceResponse {
  const student = state.students.find((item) => item.id === studentId)!;
  const windows = lessonWindows(state, studentId);
  const dto = (lesson: OfflineLesson) => lessonDto(state, lesson);
  const next = state.lessons
    .filter(
      (item) =>
        item.studentId === studentId &&
        item.status === 'scheduled' &&
        Date.parse(item.startsAt) > Date.now(),
    )
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0];
  return {
    studentId,
    workspaceId: OFFLINE_WORKSPACE_ID,
    lessonPlan: {
      studentId,
      workspaceId: OFFLINE_WORKSPACE_ID,
      timezone: state.settings.timezone,
      defaultDurationMinutes: student.defaultDurationMinutes,
      schedulingNotes: student.schedulingNotes,
      updatedAt: student.planUpdatedAt,
    },
    nextLesson: next ? dto(next) : null,
    lessons: [...windows.recent, ...windows.today, ...windows.upcoming]
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt))
      .slice(0, 30)
      .map(dto),
    lessonWindows: {
      timezone: state.settings.timezone,
      date: windows.date,
      today: windows.today.map(dto),
      recent: {
        items: windows.recent.slice(0, 10).map(dto),
        nextCursor: windows.recent.length > 10 ? 'recent:10' : null,
      },
      upcoming: {
        items: windows.upcoming.slice(0, 3).map(dto),
        nextCursor: windows.upcoming.length > 3 ? 'upcoming:3' : null,
      },
    },
    creditSummary: creditSummary(state, studentId),
    creditEvents: state.credits
      .filter((item) => item.studentId === studentId && !item.voidedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50),
    payments: state.payments
      .filter((item) => item.studentId === studentId)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, 20),
    reminders: reminders(state, studentId),
    latestHiddenReminder: latestHidden(state, studentId),
    hiddenLessonFollowupIds: state.lessons
      .filter((item) => item.studentId === studentId && item.followupHidden)
      .map((item) => item.id),
  };
}

/** Port of the backend's lesson patch rules, including its conflict answers. */
function updateLesson(
  state: OfflineState,
  lesson: OfflineLesson,
  body: UpdateStudentLessonRequest,
): OfflineReply {
  if (
    (body.expectedStatus !== undefined && body.expectedStatus !== lesson.status) ||
    (body.expectedPlannedCharge !== undefined &&
      body.expectedPlannedCharge !== lesson.plannedCharge)
  )
    return refuse(409, 'lesson_conflict', 'Lesson changed. Refresh and review its charge.');
  if (body.plannedCharge !== undefined && lesson.status !== 'scheduled')
    return refuse(
      409,
      'lesson_conflict',
      'Lesson is already recorded. Refresh before editing its charge.',
    );
  const status = body.status ?? lesson.status;
  const completing = status === 'completed' && lesson.status !== 'completed';
  if (completing && Date.parse(lesson.startsAt) > Date.now())
    return refuse(400, 'invalid_request', 'Complete a lesson once it has started.');
  if (body.skipHomeworkFollowup && (!completing || lessonEnds(lesson) > Date.now()))
    return refuse(
      400,
      'invalid_request',
      'Review the charge before completing an ended lesson without homework.',
    );
  const wasScheduled = lesson.status === 'scheduled';
  if (body.plannedCharge !== undefined) lesson.plannedCharge = body.plannedCharge;
  else if (wasScheduled && body.status === undefined && body.consumesCredit !== undefined)
    lesson.plannedCharge = body.consumesCredit;
  lesson.consumesCredit =
    status === 'no_show'
      ? false
      : completing && wasScheduled
        ? (lesson.plannedCharge ?? true)
        : status === 'scheduled'
          ? false
          : (body.consumesCredit ?? lesson.consumesCredit);
  lesson.status = status;
  if (body.notes !== undefined) lesson.notes = body.notes;
  lesson.updatedAt = new Date().toISOString();
  const charged = state.credits.find((item) => item.sourceLessonId === lesson.id && !item.voidedAt);
  if (lesson.consumesCredit && !charged) {
    const event = creditEvent(
      crypto.randomUUID(),
      lesson.studentId,
      -1,
      lesson.updatedAt,
      lesson.id,
    );
    state.credits.push(event);
    lesson.creditEventId = event.id;
  } else if (!lesson.consumesCredit && charged) {
    charged.voidedAt = lesson.updatedAt;
    lesson.creditEventId = null;
  }
  if (body.skipHomeworkFollowup) hideFollowup(state, lesson);
  return ok(scheduleBilling(state, lesson.studentId));
}
/** As in the backend, opening homework for an ended lesson completes and charges it. */
export function completeForHomework(state: OfflineState, lessonId: string | null) {
  const lesson = state.lessons.find((item) => item.id === lessonId);
  if (lesson?.status === 'scheduled' && lessonEnds(lesson) <= Date.now())
    updateLesson(state, lesson, { status: 'completed' });
}
function hideFollowup(state: OfflineState, lesson: OfflineLesson) {
  lesson.followupHidden = true;
  state.latestHidden = {
    studentId: lesson.studentId,
    lessonId: lesson.id,
    at: new Date().toISOString(),
  };
}

function billing(
  state: OfflineState,
  studentId: string,
  kind: string,
  body: Record<string, unknown>,
): OfflineReply {
  const requestId = typeof body.requestId === 'string' ? `${studentId}:${body.requestId}` : null;
  if (requestId && state.billingRequests.includes(requestId))
    return ok(scheduleBilling(state, studentId));
  const createdAt = new Date().toISOString();
  const base = { studentId, workspaceId: OFFLINE_WORKSPACE_ID, voidedAt: null, createdAt };
  if (kind === 'adjustments') {
    const quantityDelta = Number(body.quantityDelta);
    if (!Number.isInteger(quantityDelta) || !quantityDelta || Math.abs(quantityDelta) > 500)
      return refuse(400, 'invalid_request', 'Enter an adjustment of 1 to 500 credits.');
    state.credits.push({
      ...base,
      id: crypto.randomUUID(),
      eventType: 'credit_adjusted',
      quantityDelta,
      sourceLessonId: null,
      sourcePaymentId: null,
      note: optionalText(body.note),
    });
    if (requestId) state.billingRequests.push(requestId);
    return ok(scheduleBilling(state, studentId));
  }
  const lessons = Number(body.lessons);
  if (kind === 'packages' && (!Number.isInteger(lessons) || lessons < 1 || lessons > 500))
    return refuse(400, 'invalid_request', 'Enter 1 to 500 lessons.');
  const payment = (kind === 'payments' ? body : body.payment) as Record<string, unknown> | null;
  let paymentId: string | null = null;
  if (payment) {
    const amountMinor = Number(payment.amountMinor);
    if (!Number.isInteger(amountMinor) || amountMinor < 1 || typeof payment.currency !== 'string')
      return refuse(400, 'invalid_request', 'Enter a payment amount and currency.');
    paymentId = crypto.randomUUID();
    state.payments.push({
      ...base,
      id: paymentId,
      amountMinor,
      currency: payment.currency,
      method: optionalText(payment.method),
      receivedAt:
        optionalText(payment.receivedAt) ?? localDate(Date.now(), state.settings.timezone),
      externalUrl: null,
      note: optionalText(payment.note),
    });
    const learner = state.enrollments.find((item) => item.studentId === studentId);
    if (learner?.payments && learner.verified)
      addEffect(state, 'email', `To ${learner.email}: “Преподаватель записал оплату”`);
  }
  if (kind === 'packages')
    state.credits.push({
      ...base,
      id: crypto.randomUUID(),
      eventType: 'credit_added',
      quantityDelta: lessons,
      sourceLessonId: null,
      sourcePaymentId: paymentId,
      note: optionalText(body.note),
    });
  if (requestId) state.billingRequests.push(requestId);
  return ok(scheduleBilling(state, studentId));
}

const billingPath = (studentId: string) =>
  `/students/${encodeURIComponent(studentId)}/schedule-billing`;

function businessSchedule(
  state: OfflineState,
  query: URLSearchParams,
): BusinessScheduleSurfaceResponse {
  const { timezone } = state.settings;
  const today = localDate(Date.now(), timezone);
  const from = query.get('from') || today;
  const to = query.get('to') || addDays(from, 7);
  const active = state.students.filter((student) => !student.archivedAt);
  const lessons: BusinessLessonDto[] = state.lessons
    .filter((lesson) => active.some((student) => student.id === lesson.studentId))
    .filter((lesson) => {
      const date = localDate(Date.parse(lesson.startsAt), timezone);
      return date >= from && date <= to;
    })
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
    .map((lesson) => ({
      ...lessonDto(state, lesson),
      studentName: teacherStudentName(state, lesson.studentId),
      studentScheduleBillingPath: billingPath(lesson.studentId),
    }));
  const identity = (studentId: string) => ({
    studentId,
    studentName: teacherStudentName(state, studentId),
    studentScheduleBillingPath: billingPath(studentId),
  });
  const all: BusinessReminderDto[] = active.flatMap((student) =>
    reminders(state, student.id)
      // As in the backend, Your day has one balance reminder for a learner, not two.
      .filter((item, _, own) =>
        item.type === 'low_balance' ? !own.some(({ type }) => type === 'payment_followup') : true,
      )
      .map((item) => ({
        ...item,
        ...identity(student.id),
        remainingCredits: creditSummary(state, student.id).remaining,
      })),
  );
  const hidden = latestHidden(state);
  return {
    workspaceId: OFFLINE_WORKSPACE_ID,
    from,
    to,
    generatedAt: new Date().toISOString(),
    settings: state.settings,
    today: lessons.filter((item) => localDate(Date.parse(item.startsAt), timezone) === today),
    lessons,
    reminders: all,
    latestHiddenReminder: hidden ? { ...hidden, ...identity(state.latestHidden!.studentId) } : null,
    creditAlerts: creditAlerts(state),
    recentPayments: [...state.payments]
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .slice(0, 5)
      .map((item) => ({
        ...identity(item.studentId),
        amountMinor: item.amountMinor,
        currency: item.currency,
        receivedAt: item.receivedAt,
        method: item.method,
      })),
  };
}
function creditAlerts(state: OfflineState) {
  return state.students
    .filter((student) => !student.archivedAt)
    .flatMap((student) => {
      const { remaining, isLow } = creditSummary(state, student.id);
      return isLow
        ? [
            {
              studentId: student.id,
              studentName: student.displayName ?? student.name,
              studentScheduleBillingPath: billingPath(student.id),
              remainingCredits: remaining,
              lowBalanceThreshold: state.settings.topUpThreshold,
              severity: remaining <= 0 ? ('urgent' as const) : ('attention' as const),
              upcomingChargeableLessons: state.lessons.filter(
                (lesson) =>
                  lesson.studentId === student.id &&
                  lesson.status === 'scheduled' &&
                  lesson.plannedCharge !== false &&
                  Date.parse(lesson.startsAt) > Date.now(),
              ).length,
            },
          ]
        : [];
    });
}
function businessStats(state: OfflineState, query: URLSearchParams): BusinessStatsSurfaceResponse {
  const { timezone, defaultLessonRateMinor: rate, defaultCurrency } = state.settings;
  const today = localDate(Date.now(), timezone);
  const month = query.get('month') || today.slice(0, 7);
  const inMonth = state.lessons.filter((lesson) =>
    localDate(Date.parse(lesson.startsAt), timezone).startsWith(month),
  );
  const count = (status: string) => inMonth.filter((lesson) => lesson.status === status);
  const forecastTo = addDays(today, state.settings.forecastHorizonDays);
  // As in the backend, "booked ahead" starts now, so a lesson that began earlier today is not in it.
  const now = Date.now();
  const archived = new Set(state.students.filter((item) => item.archivedAt).map(({ id }) => id));
  const scheduled = state.lessons.filter((lesson) => {
    const start = Date.parse(lesson.startsAt);
    return (
      lesson.status === 'scheduled' &&
      !archived.has(lesson.studentId) &&
      start >= now &&
      start < now + state.settings.forecastHorizonDays * 86_400_000
    );
  });
  const minutes = (items: OfflineLesson[]) =>
    items.reduce((sum, lesson) => sum + lesson.durationMinutes, 0);
  const chargeable = scheduled.filter((lesson) => lesson.plannedCharge !== false).length * rate;
  const completed = count('completed');
  const pipeline = creditAlerts(state).map(({ lowBalanceThreshold, ...item }) => item);
  return {
    workspaceId: OFFLINE_WORKSPACE_ID,
    month,
    generatedAt: new Date().toISOString(),
    settings: state.settings,
    currency: defaultCurrency,
    collectedMinor: state.payments
      .filter((item) => item.currency === defaultCurrency && item.receivedAt.startsWith(month))
      .reduce((sum, item) => sum + item.amountMinor, 0),
    earnedMinor: completed.filter((lesson) => lesson.consumesCredit).length * rate,
    scheduledGrossMinor: chargeable,
    forecastMinor: chargeable,
    riskAdjustmentMinor: 0,
    completedLessons: completed.length,
    taughtMinutes: minutes(completed),
    scheduledLessons: scheduled.length,
    scheduledMinutes: minutes(scheduled),
    noShowLessons: count('no_show').length,
    canceledLessons: count('canceled').length,
    forecastFrom: today,
    forecastTo,
    excludedCurrencies: [],
    pipeline,
    risks: [],
  };
}

export function activity(state: OfflineState, studentId: string, query: URLSearchParams) {
  const { timezone } = state.settings;
  const owner = `/students/${encodeURIComponent(studentId)}`;
  const time = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: timezone,
  });
  const item = (
    id: string,
    type: string,
    category: StudentActivityItem['category'],
    occurredAt: string,
    subject: string,
    more: Partial<StudentActivityItem> = {},
  ): StudentActivityItem => ({
    id,
    type,
    category,
    occurredAt,
    subject,
    evidence: 'recorded',
    details: [],
    links: [{ label: 'Open lesson', href: `${owner}/schedule` }],
    ...more,
  });
  const items: StudentActivityItem[] = [];
  for (const lesson of state.lessons.filter((row) => row.studentId === studentId)) {
    const name = lesson.title ?? 'English lesson';
    const label = time.format(new Date(lesson.startsAt));
    items.push(
      item(
        `${lesson.id}-created`,
        'lesson_created',
        'lessons',
        lesson.createdAt,
        `Lesson scheduled · ${name}`,
        {
          summary: `${label} · ${lesson.durationMinutes} min`,
        },
      ),
    );
    if (lesson.status !== 'scheduled')
      items.push(
        item(
          `${lesson.id}-${lesson.status}`,
          `lesson_${lesson.status}`,
          'lessons',
          lesson.updatedAt,
          `Lesson ${lesson.status === 'no_show' ? 'missed' : lesson.status} · ${name}`,
          {
            summary: label,
            ...(lesson.consumesCredit ? { effects: [{ label: 'Credits', value: '−1' }] } : {}),
          },
        ),
      );
    if (lesson.homework.htmlUrl)
      items.push(
        item(
          `${lesson.id}-homework`,
          'homework_published',
          'lessons',
          lesson.homework.updatedAt ?? lesson.updatedAt,
          `Homework published · ${name}`,
          { links: [{ label: 'Open lesson', href: `${owner}/schedule` }] },
        ),
      );
  }
  for (const payment of state.payments.filter((row) => row.studentId === studentId))
    items.push(
      item(
        payment.id,
        'payment_recorded',
        'billing',
        payment.createdAt,
        `Payment recorded · ${payment.currency} ${(payment.amountMinor / 100).toFixed(2)}`,
        {
          effectiveAt: payment.receivedAt,
          links: [{ label: 'View payment', href: `${owner}/billing` }],
        },
      ),
    );
  for (const credit of state.credits.filter(
    (row) => row.studentId === studentId && row.eventType !== 'credit_consumed',
  ))
    items.push(
      item(
        credit.id,
        credit.eventType === 'credit_added' ? 'credits_added' : 'credits_adjusted',
        'billing',
        credit.createdAt,
        credit.eventType === 'credit_added' ? 'Lesson credits added' : 'Lesson credits adjusted',
        {
          summary: `${credit.quantityDelta > 0 ? '+' : ''}${credit.quantityDelta} credits`,
          links: [{ label: 'View ledger', href: `${owner}/billing` }],
        },
      ),
    );
  const category = query.get('category') ?? 'all';
  const from = query.get('from');
  const to = query.get('to');
  const matching = items
    .filter((row) => {
      const date = localDate(Date.parse(row.occurredAt), timezone);
      return (
        (category === 'all' ||
          row.category === category ||
          (category === 'billing' && !!row.effects)) &&
        (!from || date >= from) &&
        (!to || date <= to)
      );
    })
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const offset = Number(query.get('cursor') ?? 0);
  const end = offset + Number(query.get('limit') ?? 30);
  return {
    items: matching.slice(offset, end),
    nextCursor: end < matching.length ? String(end) : null,
    timezone,
    coverage: { recordingStartedAt: null, notice: 'Fictional history from the offline sandbox.' },
  };
}

function calendarRoute(
  state: OfflineState,
  action: string,
  { method, body, query }: OfflineRequest,
): OfflineReply {
  const { calendar } = state;
  const reading = method === 'get';
  const down = refuse(
    503,
    'provider_unavailable',
    'Google Calendar is not answering. Try again in a few minutes.',
  );
  const connected = Boolean(calendar.connectionId);
  const chosen = googleCalendars.find((item) => item.id === calendar.calendarId);
  if (reading && action === 'connection')
    return ok({
      enabled: true,
      canManage: true,
      canSchedule: true,
      unavailableReason: null,
      // A disconnected calendar is still named, so choosing it again needs no confirmation.
      connection: chosen
        ? {
            id: chosen.connectionId,
            workspaceId: OFFLINE_WORKSPACE_ID,
            calendarId: chosen.id,
            calendarName: chosen.summary,
            calendarTimezone: state.settings.timezone,
            googleEmail: TUTOR_GOOGLE_EMAIL,
            generation: calendar.generation,
            status: connected ? 'connected' : 'disconnected',
            lastSyncedAt: calendar.lastSyncedAt,
            errorCode: null,
          }
        : null,
      grant: calendar.googleEmail
        ? { id: '0ff11e00-0000-4000-8009-000000000001', googleEmail: calendar.googleEmail }
        : null,
    });
  if (reading && action === 'scheduling-status') {
    const waiting = calendar.operations.some((item) =>
      ['pending', 'running', 'retry_wait'].includes(item.state),
    );
    // As in the backend, a refused cancellation stops counting once its lesson is no longer ahead.
    const relevant = calendar.operations.filter((item) => {
      if (item.work.type !== 'cancel' || item.state !== 'needs_review') return true;
      const { lessonId } = item.work;
      const lesson = state.lessons.find((row) => row.id === lessonId);
      return lesson?.status === 'scheduled' && Date.parse(lesson.startsAt) > Date.now();
    });
    const review = relevant.some((item) => item.state === 'needs_review' && item.kind !== 'setup');
    return ok({
      state: !connected
        ? 'disconnected'
        : review
          ? 'needs_attention'
          : waiting
            ? 'syncing'
            : 'synced',
      connectionId: chosen?.connectionId ?? null,
      calendarName: googleCalendarName(calendar.calendarId),
      googleEmail: chosen ? TUTOR_GOOGLE_EMAIL : null,
      lastSyncedAt: calendar.lastSyncedAt,
      lastAppliedAt: calendar.lastAppliedAt,
      errorCode: null,
      operations: relevant.slice(0, 20).map((item) => ({
        ...operationDto(item),
        ...(item.work.type === 'cancel' || item.work.type === 'move'
          ? { lessonId: item.work.lessonId }
          : {}),
      })),
      issues: { items: [], hasMore: false },
    });
  }
  if (state.faults.bookingDisabled && action.startsWith('learner-booking')) return notFound;
  if (reading && action === 'learner-requests')
    return ok({
      requests: state.requests
        .map((item) => ({
          item,
          operation: calendar.operations.find((row) => row.id === item.operationId),
        }))
        .filter(
          ({ item, operation }) =>
            !item.resolved &&
            (!item.operationId ||
              (operation?.state === 'needs_review' &&
                (item.action !== 'cancel' || Date.parse(item.originalStart!) > Date.now()))),
        )
        .map(({ item, operation }) => ({
          id: item.id,
          studentId: item.studentId,
          studentName: teacherStudentName(state, item.studentId),
          action: item.action,
          originalStart: item.originalStart,
          startsAt: item.startsAt,
          operationId: item.operationId,
          errorCode: operation?.errorCode ?? null,
          upcoming: Date.parse((item.startsAt ?? item.originalStart)!) > Date.now(),
          canDismiss: neverWritten(operation),
          canRetry: Boolean(
            operation?.attempted ||
              (operation && Date.parse((item.startsAt ?? item.originalStart)!) > Date.now()),
          ),
        })),
    });
  if (action === 'learner-booking') {
    if (method === 'post') {
      if (
        (body.version ?? null) !== state.booking.version ||
        body.connectionId !== calendar.connectionId
      )
        return refuse(409, 'settings_changed', 'Settings changed.');
      const rules = body.rules as OfflineState['booking']['rules'];
      const ranges = [...rules.weekly, ...rules.overrides.flatMap((item) => item.ranges)];
      if (ranges.some((range) => range.start >= range.end))
        return refuse(400, 'invalid_request', 'Check the hours.');
      state.booking = {
        version: crypto.randomUUID(),
        conflictIds: body.conflictIds as string[],
        conflictConnectionId: calendar.connectionId,
        rules,
      };
    }
    const { version, conflictIds, rules } = state.booking;
    return ok({
      version,
      conflictIds,
      rules,
      timezone: state.settings.timezone,
      conflictSelectionNeedsReview: conflictsNeedReview(state),
      connectionId: calendar.connectionId,
    });
  }
  if (method === 'post' && action === 'connect')
    return ok({ authorizationUrl: '/sandbox/google-consent' });
  if (method === 'post' && action === 'disconnect') {
    calendar.connectionId = null;
    calendar.googleEmail = null;
    calendar.generation += 1;
    return ok({});
  }
  const setupId = /^setups\/(.+)$/.exec(action)?.[1];
  if (reading && setupId) {
    const setup = readSetup(state, setupId);
    return setup ? ok(setup) : notFound;
  }
  if (state.faults.google === 'down') return down;
  if (reading && action === 'calendars' && calendar.googleEmail)
    return ok({
      calendars: listedCalendars(state)
        .filter((item) => item.connectionId)
        .map(({ id, summary }) => ({
          id,
          summary,
          timeZone: state.settings.timezone,
          accessRole: 'owner',
        })),
    });
  if (reading && action === 'learner-booking/calendars')
    return ok({
      calendars: listedCalendars(state)
        .filter((item) => item.id !== calendar.calendarId)
        .map(({ id, summary }) => ({ id, summary, timeZone: state.settings.timezone })),
    });
  if (method === 'post' && action === 'select' && calendar.googleEmail) {
    const next = googleCalendars.find((item) => item.connectionId && item.id === body.calendarId);
    if (!next) return refuse(400, 'google_calendar_not_writable', 'Choose another calendar.');
    if (chosen && chosen !== next && body.confirmReplacement !== true)
      return refuse(
        409,
        'calendar_replacement_confirmation_required',
        'Confirm that new lessons go to another calendar.',
      );
    calendar.calendarId = next.id;
    calendar.connectionId = next.connectionId;
    calendar.generation += 1;
    calendar.lastSyncedAt = new Date().toISOString();
    return ok({});
  }
  if (!connected) return refuse(409, 'calendar_unavailable', 'Connect Google Calendar first.');
  if (method === 'post' && action === 'sync') {
    queueOperation(state, 'sync', { type: 'sync' });
    return ok({});
  }
  if (reading && action === 'unlinked-events') {
    const linked = new Set(state.lessons.map((lesson) => lesson.eventId));
    const events = calendar.events
      .filter(
        (event) =>
          event.calendarId === calendar.calendarId && !event.cancelled && !linked.has(event.id),
      )
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    const offset = Number(query.get('pageToken') ?? 0);
    return ok({
      events: events.slice(offset, offset + 10).map((event) => ({
        id: event.id,
        title: event.title,
        startsAt: event.startsAt,
        recurring: event.recurring,
        eventUrl: eventUrl(event.id),
      })),
      nextPageToken: offset + 10 < events.length ? String(offset + 10) : null,
    });
  }
  if (method === 'post' && action === 'bindings') {
    const event = calendar.events.find((item) => item.id === body.eventId && !item.cancelled);
    if (!event || !state.students.some((item) => item.id === body.studentId)) return notFound;
    // Linking one exact event is the only way a past event becomes a lesson.
    state.lessons.push(newLesson(String(body.studentId), event, event.title));
    calendar.lastAppliedAt = new Date().toISOString();
    return ok({});
  }
  const dismissed = /^learner-requests\/([^/]+)\/dismiss$/.exec(action)?.[1];
  if (method === 'post' && dismissed) {
    const item = state.requests.find((row) => row.id === dismissed);
    if (!item) return refuse(404, 'request_not_found', 'No such request.');
    const refused = calendar.operations.find((row) => row.id === item.operationId);
    if (item.resolved || !refused || !neverWritten(refused))
      return refuse(409, 'request_changed', 'Request changed.');
    refused.state = 'superseded';
    item.resolved = true;
    return ok({ ok: true });
  }
  const operationRoute = /^operations\/([^/]+)\/(retry|review|adopt)$/.exec(action);
  const operation = calendar.operations.find((item) => item.id === operationRoute?.[1]);
  if (operation && operationRoute) {
    if (operationRoute[2] === 'review' && operation.work.type === 'create') {
      const { request, slotIndex, guest } = operation.work;
      const slot = request.slots[slotIndex]!;
      const startsAt = `${slot.startDate}T${slot.localTime}:00`;
      return ok({
        id: operation.id,
        requestHash: operation.id,
        title: request.title,
        startsAt: new Date(`${startsAt}Z`).toISOString(),
        endsAt: new Date(Date.parse(`${startsAt}Z`) + slot.durationMinutes * 60_000).toISOString(),
        timezone: request.timezone,
        recurrence: slot.kind === 'weekly' ? ['Weekly'] : [],
        invitationRecipient: guest,
      });
    }
    if (['succeeded', 'superseded'].includes(operation.state))
      return refuse(409, 'operation_not_retryable', 'This change is already closed.');
    operation.state = 'pending';
    operation.errorCode = null;
    operation.dueAt = Date.now() + 1500;
    return ok({});
  }
  return notFound;
}

const toBase64 = async (file: File) => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text);
};

async function materials(
  state: OfflineState,
  studentId: string,
  request: OfflineRequest,
): Promise<OfflineReply> {
  state.materials[studentId] ??= [];
  const list = state.materials[studentId];
  const known = new Set(list.map((item) => item.id));
  // Reuse the established Materials rules; only the storage behind them is different here.
  const handle = createStudentMaterialsSandbox({
    library: {
      materials: list,
      lessons: state.lessons
        .filter((lesson) => lesson.studentId === studentId)
        .sort((a, b) => b.startsAt.localeCompare(a.startsAt))
        .map(({ id, startsAt, status }) => ({ id, startsAt, status })),
    },
    newId: () => crypto.randomUUID(),
  });
  const reply = await handle(request.method, request.path, request.raw);
  const added = list.find((item) => !known.has(item.id));
  const file = request.raw instanceof FormData ? request.raw.get('file') : null;
  if (added && file instanceof File && file.size <= maxStoredFile)
    state.files[added.id] = { type: file.type, base64: await toBase64(file) };
  return reply ?? notFound;
}

function portalAccess(
  state: OfflineState,
  studentId: string,
  { method, body }: OfflineRequest,
): OfflineReply {
  const current = () => state.enrollments.find((item) => item.studentId === studentId);
  if (method === 'post') {
    const enrollment = current();
    if (body.action === 'grant') {
      if (body.accessAttested !== true)
        return refuse(400, 'access_attestation_required', 'Confirm the access declaration.');
      const email = String(body.email ?? '')
        .trim()
        .toLowerCase();
      if (enrollment || !email || state.enrollments.some((item) => item.email === email))
        return refuse(409, 'access_not_changed', 'Access not changed.');
      state.enrollments.push({
        id: crypto.randomUUID(),
        studentId,
        email,
        verified: false,
        booking: false,
        homework: false,
        schedule: false,
      });
    } else if (!enrollment || enrollment.id !== body.id) {
      return refuse(409, 'access_not_changed', 'Access not changed.');
    } else if (body.action === 'revoke') {
      state.enrollments = state.enrollments.filter((item) => item !== enrollment);
      if (state.session?.enrollmentId === enrollment.id) state.session = null;
      if (state.signInCode?.email === enrollment.email) state.signInCode = null;
    } else if (state.faults.bookingDisabled) {
      return refuse(409, 'access_not_changed', 'Access not changed.');
    } else enrollment.booking = body.enabled === true;
  }
  const enrollment = current();
  return ok({
    enrollment: enrollment
      ? {
          id: enrollment.id,
          email: enrollment.email,
          verified: enrollment.verified,
          booking: enrollment.booking,
        }
      : null,
    bookingAvailable: !state.faults.bookingDisabled,
  });
}

function bookingReviews(
  state: OfflineState,
  studentId: string,
  { method, body }: OfflineRequest,
): OfflineReply {
  const waiting = state.requests.filter(
    (item) => item.studentId === studentId && !item.operationId && !item.resolved,
  );
  if (method === 'post') {
    const item = waiting.find((row) => row.id === body.handled);
    if (!item) return refuse(409, 'not_changed', 'Request already handled.');
    item.resolved = true;
  }
  return ok({
    lateCharge: state.booking.rules.lateCharge,
    timezone: state.settings.timezone,
    reviews: waiting
      .filter((item) => !item.resolved)
      .map(({ id, action, startsAt, originalStart }) => ({ id, action, startsAt, originalStart })),
  });
}

/** Answers a tutor request, or `undefined` when the older sandbox adapter owns that route. */
export async function answerTutor(
  state: OfflineState,
  request: OfflineRequest,
): Promise<OfflineReply | undefined> {
  const { method, path, query, body } = request;
  const reading = method === 'get';
  const listed = state.students.filter((item) => !item.archivedAt);
  if (path === '/business/settings') {
    if (method === 'put')
      Object.assign(state.settings, body, { updatedAt: new Date().toISOString() });
    return ok(state.settings);
  }
  if (reading && path === '/business/schedule') return ok(businessSchedule(state, query));
  if (reading && path === '/business/stats') return ok(businessStats(state, query));
  if (reading && path === '/config/students')
    return ok({ students: listed.map(studentOption).sort((a, b) => a.name.localeCompare(b.name)) });
  if (method === 'post' && path === '/students') {
    // The backend derives a student's id from the name, so an archived name is taken too.
    if (nameTaken(state, String(body.student ?? '')))
      return refuse(409, 'student_exists', 'Student profile already exists');
    // A new student is stored by the older adapter, which also keeps the starter profile.
  }
  if (reading && path === '/students') {
    const text = studentSearchKey(query.get('q') ?? '');
    const limit = Number(query.get('limit') ?? 200);
    const offset = Number(query.get('offset') ?? 0);
    const direction = query.get('order') === 'desc' ? -1 : 1;
    const status = query.get('status') ?? 'active';
    const items = state.students
      .filter((item) => status === 'all' || (status === 'archived') === Boolean(item.archivedAt))
      .filter(
        (item) =>
          Number.isFinite(studentMatchRank(studentOption(item), text)) ||
          item.id.toLowerCase().includes(text),
      )
      .sort((a, b) => direction * (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name))
      .map(studentDto);
    return ok({
      items: items.slice(offset, offset + limit),
      total: items.length,
      limit,
      offset,
      order: direction === 1 ? 'asc' : 'desc',
    });
  }
  const setup = /^\/workspaces\/[^/]+\/students\/([^/]+)\/calendar\/setups$/.exec(path);
  if (method === 'post' && setup) {
    if (!state.calendar.connectionId)
      return refuse(409, 'calendar_unavailable', 'Connect Google Calendar first.');
    const parsed = calendarSetupRequestSchema.safeParse(body);
    if (!parsed.success) return refuse(400, 'invalid_request', 'Check the lesson times.');
    const { overlapConfirmation, ...input } = parsed.data;
    if (parsed.data.timezone !== state.settings.timezone)
      return refuse(409, 'workspace_timezone_changed', 'Tutor timezone changed.');
    const key = request.headers['idempotency-key'] ?? crypto.randomUUID();
    const studentId = decodeURIComponent(setup[1]!);
    // A repeated key is the same request, already accepted.
    const conflicts = state.calendar.setupKeys[key] ? [] : bookingOverlaps(state, input);
    if (conflicts.length) {
      // Covers the exact lesson and the exact overlaps, so a change to either asks again.
      const confirmationToken = await digest({ studentId, request: input, conflicts });
      if (overlapConfirmation !== confirmationToken)
        return {
          status: 409,
          data: { error: 'learner_booking_conflict', confirmationToken, conflicts },
        };
    }
    return ok(createSetup(state, studentId, input, key));
  }
  const cancel =
    /^\/workspaces\/[^/]+\/students\/([^/]+)\/calendar\/lessons\/([^/]+)\/cancel$/.exec(path);
  if (method === 'post' && cancel) {
    const lesson = state.lessons.find((item) => item.id === cancel[2]);
    if (!lesson || lesson.status !== 'scheduled') return refuse(409, 'lesson_changed', 'Changed.');
    if (!state.calendar.connectionId)
      return refuse(409, 'calendar_required', 'Connect Google Calendar first.');
    // As in the backend, a lesson left in an earlier calendar is not found in the current one.
    if (!inLessonCalendar(state, lesson)) return notFound;
    for (const item of state.calendar.operations)
      if (
        item.state === 'needs_review' &&
        item.work.type === 'cancel' &&
        item.work.lessonId === lesson.id
      )
        item.state = 'superseded';
    return ok({
      ...operationDto(
        queueOperation(
          state,
          'cancel_lesson',
          { type: 'cancel', lessonId: lesson.id },
          { studentId: lesson.studentId },
        ),
      ),
      lessonId: lesson.id,
    });
  }
  const calendar = /^\/workspaces\/[^/]+\/calendar\/(.+)$/.exec(path);
  if (calendar) return calendarRoute(state, calendar[1]!, request);

  const route = /^\/students\/([^/]+)(.*)$/.exec(path);
  if (!route) return undefined;
  const studentId = decodeURIComponent(route[1]!);
  const rest = route[2]!;
  const student = state.students.find((item) => item.id === studentId);
  if (!student) return notFound;
  if (method === 'put' && rest === '/settings') {
    if (student.archivedAt) return notFound;
    const parsed = updateStudentSettingsSchema.safeParse(body);
    if (!parsed.success)
      return refuse(400, 'validation_failed', 'Check the display name and aliases.');
    const { displayName, aliases, expected } = parsed.data;
    const current = {
      displayName: student.displayName ?? student.name,
      aliases: student.aliases ?? [],
    };
    if (!sameStudentSettings(current, expected))
      return refuse(
        409,
        'student_settings_stale',
        'Student settings changed. Reload before saving.',
      );
    if (displayName !== current.displayName && nameTaken(state, displayName, student.id))
      return refuse(409, 'student_exists', 'That display name is already in use.');
    student.displayName = displayName === student.name ? undefined : displayName;
    student.aliases = aliases;
    return { status: 204 };
  }
  if (rest === '') {
    if (method === 'put') {
      if (typeof body.student === 'string') student.name = body.student.trim();
      if ('email' in body) student.email = optionalText(body.email)?.trim() || null;
    } else if (!reading) return undefined;
    return ok(studentDto(student));
  }
  if (method === 'post' && (rest === '/archive' || rest === '/restore')) {
    student.archivedAt = rest === '/archive' ? new Date().toISOString() : null;
    return ok(studentDto(student));
  }
  if (rest === '/portal-access') return portalAccess(state, studentId, request);
  if (rest === '/portal-booking')
    return state.faults.bookingDisabled ? notFound : bookingReviews(state, studentId, request);
  if (/^\/materials(\/|$)/.test(rest)) return materials(state, studentId, request);
  if (reading && rest === '/activity') return ok(activity(state, studentId, query));
  if (reading && rest === '/surfaces/schedule-billing')
    return ok(scheduleBilling(state, studentId));
  if (method === 'put' && rest === '/operations/lesson-plan') {
    if (typeof body.defaultDurationMinutes === 'number')
      student.defaultDurationMinutes = body.defaultDurationMinutes;
    if (body.schedulingNotes !== undefined)
      student.schedulingNotes = optionalText(body.schedulingNotes);
    student.planUpdatedAt = new Date().toISOString();
    return ok(scheduleBilling(state, studentId));
  }
  const money = /^\/(packages|payments|credits\/adjustments)$/.exec(rest)?.[1];
  if (method === 'post' && money) return billing(state, studentId, money.split('/').at(-1)!, body);
  if (reading && rest === '/lessons') {
    const window = query.get('window') === 'recent' ? 'recent' : 'upcoming';
    const offset = Number(query.get('cursor')?.split(':')[1] ?? 0);
    const rows = lessonWindows(state, studentId)[window];
    return ok({
      items: rows.slice(offset, offset + 10).map((lesson) => lessonDto(state, lesson)),
      nextCursor: offset + 10 < rows.length ? `${window}:${offset + 10}` : null,
    });
  }
  const lessonId = /^\/lessons\/([^/]+)$/.exec(rest)?.[1];
  if (lessonId) {
    const lesson = state.lessons.find(
      (item) => item.id === lessonId && item.studentId === studentId,
    );
    if (!lesson) return notFound;
    if (reading) return ok(lessonDto(state, lesson));
    if (method === 'patch') return updateLesson(state, lesson, body);
  }
  const hide = /^\/operations\/reminders\/lesson-followup\/([^/]+)\/hide$/.exec(rest)?.[1];
  if (method === 'put' && hide) {
    const lesson = state.lessons.find((item) => item.id === hide);
    if (!lesson) return notFound;
    hideFollowup(state, lesson);
    return ok(scheduleBilling(state, studentId));
  }
  if (method === 'put' && rest === '/operations/reminders/latest-hidden/undo') {
    const lesson = state.lessons.find((item) => item.id === state.latestHidden?.lessonId);
    if (lesson) lesson.followupHidden = false;
    state.latestHidden = null;
    return ok(scheduleBilling(state, studentId));
  }
  return undefined;
}
