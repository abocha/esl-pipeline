import type { Home } from '../../ui/studentPortalData';
import {
  bookingHorizon,
  conflictsNeedReview,
  freeSlots,
  inLessonCalendar,
  queueOperation,
  withinNotice,
} from './calendar';
import { sampleFile } from './sample-files';
import {
  addEffect,
  localDate,
  type OfflineBookingRequest,
  type OfflineEnrollment,
  type OfflineLesson,
  type OfflineState,
} from './state';

export type LearnerReply = { status: number; data?: unknown; file?: Blob };

const hour = 3_600_000;
const ok = (data: unknown): LearnerReply => ({ status: 200, data });
const refuse = (status: number, error: string): LearnerReply => ({ status, data: { error } });

export function currentEnrollment(state: OfflineState): OfflineEnrollment | null {
  if (!state.session || state.session.expiresAt <= Date.now()) return null;
  return state.enrollments.find((item) => item.id === state.session!.enrollmentId) ?? null;
}
export function signIn(state: OfflineState, enrollment: OfflineEnrollment) {
  enrollment.verified = true;
  state.session = { enrollmentId: enrollment.id, expiresAt: Date.now() + 8 * hour };
}

function home(state: OfflineState, studentId: string): Home {
  return {
    lessons: state.lessons
      .filter((lesson) => lesson.studentId === studentId)
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt))
      .map(({ id, startsAt, durationMinutes, status, homework }) => ({
        id,
        startsAt,
        durationMinutes,
        status,
        homework: homework.htmlUrl ? [homework.htmlUrl] : [],
      })),
    materials: state.materials[studentId] ?? [],
    balance: state.credits
      .filter((item) => item.studentId === studentId && !item.voidedAt)
      .reduce((sum, item) => sum + item.quantityDelta, 0),
    payments: state.payments
      .filter((item) => item.studentId === studentId && !item.voidedAt)
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      .map(({ receivedAt, amountMinor, currency }) => ({
        date: receivedAt,
        amountMinor,
        currency,
      })),
  };
}

const requestState = (state: OfflineState, request: OfflineBookingRequest) =>
  request.operationId
    ? (state.calendar.operations.find((item) => item.id === request.operationId)?.state ??
      'succeeded')
    : request.resolved
      ? 'resolved'
      : 'review';

/** Future lessons the learner may still change: no change in progress and none awaiting the tutor. */
function changeable(state: OfflineState, studentId: string): OfflineLesson[] {
  const busy = new Set<string>();
  for (const { state: status, work } of state.calendar.operations)
    if (
      (work.type === 'cancel' || work.type === 'move') &&
      ['pending', 'running', 'retry_wait'].includes(status)
    )
      busy.add(work.lessonId);
  for (const request of state.requests)
    if (request.lessonId && !request.operationId && !request.resolved) busy.add(request.lessonId);
  return state.lessons
    .filter(
      (lesson) =>
        lesson.studentId === studentId &&
        lesson.status === 'scheduled' &&
        lesson.schedulingSource === 'calendar' &&
        inLessonCalendar(state, lesson) &&
        Date.parse(lesson.startsAt) > Date.now() &&
        !busy.has(lesson.id),
    )
    .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

function bookingView(state: OfflineState, studentId: string, move: string | null): LearnerReply {
  const lessons = changeable(state, studentId);
  const source = lessons.find((lesson) => lesson.id === move);
  if (move && !source) return refuse(404, 'lesson_unavailable');
  const { rules } = state.booking;
  const known = state.faults.google !== 'down' && !conflictsNeedReview(state);
  return ok({
    slots: known ? freeSlots(state, source) : [],
    availability: known ? 'known' : 'unavailable',
    lessons: lessons.map((lesson) => ({
      id: lesson.id,
      startsAt: lesson.startsAt,
      duration: lesson.durationMinutes,
    })),
    duration: source?.durationMinutes ?? rules.duration,
    notice: rules.notice,
    move: rules.move,
    cancel: rules.cancel,
    lateCharge: rules.lateCharge,
    noShowCharge: rules.noShowCharge,
    pending: state.requests
      .filter((request) => request.studentId === studentId && !request.resolved)
      .map((request) => ({ request, status: requestState(state, request) }))
      .filter(({ status }) => status !== 'succeeded' && status !== 'superseded')
      .map(({ request, status }) => ({
        id: request.id,
        action: request.action,
        state: status,
        originalStart: request.originalStart,
        startsAt: request.startsAt,
      })),
  });
}

/** Port of the backend's booking admission: one key is one request, late changes need the tutor. */
function submitBooking(
  state: OfflineState,
  enrollment: OfflineEnrollment,
  body: Record<string, unknown>,
): LearnerReply {
  const { studentId } = enrollment;
  const key = String(body.key ?? '');
  const payload = JSON.stringify(body);
  const prior = state.requests.find((item) => item.studentId === studentId && item.key === key);
  if (prior)
    return prior.payload === payload
      ? { status: 202, data: { id: prior.id, state: requestState(state, prior) } }
      : refuse(409, 'idempotency_conflict');
  const action = body.action;
  if (!key || (action !== 'book' && action !== 'move' && action !== 'cancel'))
    return refuse(400, 'invalid_request');
  const now = Date.now();
  const { rules } = state.booking;
  const startsAt = action === 'cancel' ? null : String(body.startsAt);
  const source =
    action === 'book'
      ? undefined
      : changeable(state, studentId).find((lesson) => lesson.id === body.lessonId);
  if (action !== 'book' && source?.startsAt !== body.expectedStartsAt)
    return refuse(409, 'lesson_changed');
  const late = action !== 'book' && !withinNotice(Date.parse(source!.startsAt), now, rules[action]);
  const unknown = state.faults.google === 'down' || conflictsNeedReview(state);
  if (unknown && action !== 'cancel' && !late) return refuse(503, 'calendar_busy_unknown');
  if (startsAt) {
    const allowed = late
      ? Date.parse(startsAt) > now && Date.parse(startsAt) <= bookingHorizon(state)
      : freeSlots(state, source).includes(startsAt);
    if (!allowed) return refuse(409, 'slot_unavailable');
  }
  const durationMinutes = source?.durationMinutes ?? rules.duration;
  let operationId: string | null = null;
  if (!late) {
    const { timezone } = state.settings;
    operationId = (
      action === 'cancel'
        ? queueOperation(
            state,
            'cancel_lesson',
            { type: 'cancel', lessonId: source!.id },
            { studentId },
          )
        : action === 'move'
          ? queueOperation(
              state,
              'move_lesson',
              { type: 'move', lessonId: source!.id, startsAt: startsAt! },
              { studentId },
            )
          : queueOperation(
              state,
              'create',
              {
                type: 'create',
                slotIndex: 0,
                guest: null,
                request: {
                  title: 'English lesson',
                  timezone,
                  slots: [
                    {
                      kind: 'one_off',
                      startDate: localDate(Date.parse(startsAt!), timezone),
                      localTime: new Intl.DateTimeFormat('en-GB', {
                        timeZone: timezone,
                        hour: '2-digit',
                        minute: '2-digit',
                        hourCycle: 'h23',
                      }).format(new Date(startsAt!)),
                      durationMinutes,
                    },
                  ],
                },
              },
              { studentId, slotIndex: 0 },
            )
    ).id;
  }
  const request: OfflineBookingRequest = {
    id: crypto.randomUUID(),
    key,
    payload,
    studentId,
    action,
    lessonId: source?.id ?? null,
    originalStart: source?.startsAt ?? null,
    startsAt,
    durationMinutes,
    operationId,
    resolved: false,
  };
  state.requests.unshift(request);
  if (state.faults.takeNextSlot && operationId && startsAt) {
    state.faults.takeNextSlot = false;
    state.calendar.events.push({
      id: crypto.randomUUID(),
      calendarId: state.calendar.calendarId!,
      title: 'Taken in Google first',
      startsAt,
      durationMinutes,
      recurring: false,
      guest: null,
      cancelled: false,
    });
    addEffect(state, 'google', 'Someone else took the time a learner asked for');
  }
  return { status: 202, data: { id: request.id, state: late ? 'review' : 'pending' } };
}

/** The learner portal's `/api/student/*` routes. */
export function answerLearner(
  state: OfflineState,
  method: string,
  path: string,
  query: URLSearchParams,
  body: Record<string, unknown>,
): LearnerReply {
  const reading = method === 'GET';
  if (reading && path === '/auth/options') return ok({ email: true, telegram: false });
  if (path === '/auth/email/request') {
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    const enrollment = state.enrollments.find((item) => item.email === email);
    const code = enrollment
      ? String(crypto.getRandomValues(new Uint32Array(1))[0]! % 100_000_000).padStart(8, '0')
      : null;
    state.signInCode = { email, code, expiresAt: Date.now() + 10 * 60_000, failures: 0 };
    // The portal must not reveal whether an address is approved. Only the sandbox panel can tell.
    if (code) addEffect(state, 'email', `To ${email}: sign-in code ${code}`);
    else addEffect(state, 'email', `No email sent: ${email} has no portal access`);
    return { status: 202, data: { ok: true } };
  }
  if (path === '/auth/email/verify') {
    const attempt = state.signInCode;
    const enrollment = state.enrollments.find((item) => item.email === attempt?.email);
    if (
      !attempt?.code ||
      !enrollment ||
      attempt.email !== String(body.email).trim().toLowerCase() ||
      attempt.expiresAt < Date.now() ||
      attempt.failures >= 5 ||
      attempt.code !== body.code
    ) {
      if (attempt) attempt.failures += 1;
      return refuse(401, 'invalid_or_expired');
    }
    state.signInCode = null;
    signIn(state, enrollment);
    return { status: 204 };
  }
  if (path === '/logout') {
    state.session = null;
    return { status: 204 };
  }
  const enrollment = currentEnrollment(state);
  if (!enrollment) return refuse(401, 'sign_in_required');
  const { studentId } = enrollment;
  if (reading && path === '/home') return ok(home(state, studentId));
  if (path === '/booking') {
    if (
      state.faults.bookingDisabled ||
      !enrollment.booking ||
      !state.booking.version ||
      !state.calendar.connectionId ||
      !state.students.some((student) => student.id === studentId && !student.archivedAt)
    )
      return refuse(404, 'not_available');
    return reading
      ? bookingView(state, studentId, query.get('move'))
      : submitBooking(state, enrollment, body);
  }
  if (path === '/account') {
    if (method === 'PUT') {
      enrollment.homework = body.homework === true;
      enrollment.schedule = body.schedule === true;
      if (typeof body.payments === 'boolean') enrollment.payments = body.payments;
      if (typeof body.reminders === 'boolean') enrollment.reminders = body.reminders;
      if (typeof body.soonReminder === 'boolean') enrollment.soonReminder = body.soonReminder;
      enrollment.soonReminder &&= enrollment.reminders;
    }
    return ok({
      verified: enrollment.verified,
      homework: enrollment.homework,
      schedule: enrollment.schedule,
      payments: enrollment.payments ?? false,
      reminders: enrollment.reminders ?? false,
      soonReminder: enrollment.soonReminder ?? false,
      delivery: 'auto',
      telegram: false,
      linked: false,
      messages: false,
      canMessage: false,
      homeworkAvailable: true,
      scheduleAvailable: true,
      paymentsAvailable: true,
      remindersAvailable: true,
    });
  }
  const lessonId = /^\/lessons\/([^/]+)\/transcript$/.exec(path)?.[1];
  if (reading && lessonId) {
    const lesson = state.lessons.find(
      (item) => item.id === lessonId && item.studentId === studentId,
    );
    return lesson ? ok({ text: lesson.transcript }) : refuse(404, 'not_found');
  }
  const materialId = /^\/materials\/([^/]+)\/file$/.exec(path)?.[1];
  const material = state.materials[studentId]?.find((item) => item.id === materialId);
  if (reading && material && material.format !== 'link')
    return { status: 200, file: sampleFile(material, state.files[material.id]) };
  return refuse(404, 'not_found');
}
