import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { requestCalendarLessonCancellation } from '../src/application/calendar-cancellation.js';
import { dispatchCalendarWork } from '../src/application/calendar-dispatcher.js';
import { createCalendarSetup } from '../src/application/calendar-scheduling.js';
import { defaultRules } from '../src/application/portal-availability.js';
import { bookingView, submitBooking } from '../src/application/portal-booking.js';
import {
  dispatchTeacherNotice,
  enqueueTeacherNoticeForOperation,
  getTeacherNotificationPreferences,
  TeacherNotificationError,
  updateTeacherNotificationPreferences,
} from '../src/application/teacher-notices.js';
import { calendarTransaction } from '../src/domain/calendar-repository.js';
import type { NoticeEmail } from '../src/domain/learner-notice-content.js';
import { portalStore, portalToken } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import type {
  CalendarProvider,
  GoogleCalendarEvent,
  GoogleCalendarPage,
} from '../src/infrastructure/google-calendar-client.js';

const connectionString = process.env.BATCH_BACKEND_TEST_PG?.trim();
const describePg = connectionString ? describe : describe.skip;

const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
];

const q = (sql: string, params: unknown[] = []) => withPgClient((db) => db.query(sql, params));

function createFakeCalendarProvider() {
  const events = new Map<string, GoogleCalendarEvent>();
  let versionCounter = 1;

  const insert = vi.fn(
    async (_c: string, _g: string, event: Record<string, unknown>, _invite: boolean) => {
      const created = {
        ...event,
        status: 'confirmed',
        etag: `v${versionCounter++}`,
        updated: new Date().toISOString(),
        htmlLink: 'https://calendar.google.com/calendar/event?eid=synthetic',
      } as GoogleCalendarEvent;
      events.set(created.id, created);
      return created;
    },
  );
  const get = vi.fn(async (_c: string, _g: string, id: string) => events.get(id) ?? null);
  const move = vi.fn(
    async (_c: string, _g: string, id: string, _version: string, body: Record<string, unknown>) => {
      const current = events.get(id)!;
      const moved = {
        ...current,
        ...body,
        id,
        status: 'confirmed',
        etag: `v${versionCounter++}`,
        updated: new Date().toISOString(),
      } as GoogleCalendarEvent;
      events.set(id, moved);
      return moved;
    },
  );
  const cancel = vi.fn(async (_c: string, _g: string, id: string, _version: string) => {
    events.set(id, { id, status: 'cancelled' });
  });
  const changes = vi.fn(async () => ({ items: [], nextSyncToken: 'sync-1' }) as GoogleCalendarPage);
  const instances = vi.fn(async () => ({ items: [] }) as GoogleCalendarPage);
  const busyEvents = vi.fn(async () => ({ items: [] }) as GoogleCalendarPage);

  return {
    provider: {
      get,
      insert,
      move,
      cancel,
      changes,
      busyEvents,
      listEvents: vi.fn(async () => ({ items: [] })),
      instances,
    } satisfies CalendarProvider,
    events,
  };
}

async function seedTeacherNotifyFixture() {
  const workspaceA = randomUUID();
  const workspaceB = randomUUID();
  const ownerA = randomUUID();
  const memberA = randomUUID();
  const viewerA = randomUUID();
  const ownerB = randomUUID();
  const studentA = randomUUID();
  const connectionA = randomUUID();
  const grantA = randomUUID();
  const ownerAEmail = `owner-a-${ownerA}@example.test`;
  const memberAEmail = `member-a-${memberA}@example.test`;
  const viewerAEmail = `viewer-a-${viewerA}@example.test`;
  const ownerBEmail = `owner-b-${ownerB}@example.test`;
  const learnerEmail = `learner-${studentA}@example.test`;
  const learnerToken = portalToken();

  await calendarTransaction(async (db) => {
    await db.query(
      `INSERT INTO users (id, email, password_hash)
       VALUES ($1,$2,'disabled'), ($3,$4,'disabled'), ($5,$6,'disabled'), ($7,$8,'disabled')`,
      [ownerA, ownerAEmail, memberA, memberAEmail, viewerA, viewerAEmail, ownerB, ownerBEmail],
    );
    await db.query(
      "INSERT INTO workspaces (id, name) VALUES ($1, 'Teacher Notify A'), ($2, 'Teacher Notify B')",
      [workspaceA, workspaceB],
    );
    await db.query(
      "INSERT INTO workspace_business_settings (workspace_id, timezone) VALUES ($1, 'Asia/Bangkok'), ($2, 'UTC')",
      [workspaceA, workspaceB],
    );
    await db.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role)
       VALUES ($1,$2,'owner'), ($1,$3,'member'), ($1,$4,'viewer'), ($5,$6,'owner')`,
      [workspaceA, ownerA, memberA, viewerA, workspaceB, ownerB],
    );
    await db.query(
      `INSERT INTO students (id, workspace_id, student, display_name, email)
       VALUES ($1, $2, 'alice_raw', 'Alice Learner', $3)`,
      [studentA, workspaceA, learnerEmail],
    );
    await db.query(
      `INSERT INTO student_portal_enrollments (student_id, workspace_id, email, booking_enabled)
       VALUES ($1, $2, $3, true)`,
      [studentA, workspaceA, learnerEmail],
    );
    await db.query(
      `INSERT INTO google_oauth_grants
         (id, workspace_id, authorizing_user_id, issuer, subject, client_id, google_email, granted_scopes, refresh_credential)
       VALUES ($1, $2, $3, 'https://accounts.google.com', $4, 'calendar-test-client', $5, $6, 'encrypted-test-only')`,
      [grantA, workspaceA, ownerA, randomUUID(), ownerAEmail, SCOPES],
    );
    await db.query(
      `INSERT INTO workspace_calendar_connections
         (id, workspace_id, grant_id, calendar_id, calendar_name, calendar_timezone, status, next_sync_at)
       VALUES ($1, $2, $3, $4, 'Synthetic calendar', 'Asia/Bangkok', 'connected', now() + interval '1 day')`,
      [connectionA, workspaceA, grantA, `cal-${connectionA}@group.calendar.google.com`],
    );
    await db.query(
      'INSERT INTO portal_booking_rules (workspace_id, approved_by, rules) VALUES ($1, $2, $3)',
      [
        workspaceA,
        ownerA,
        {
          ...defaultRules,
          horizon: 7,
          notice: 1,
          move: 24,
          cancel: 24,
          buffer: 0,
          limit: 10,
          weekly: Array.from({ length: 7 }, (_, weekday) => ({
            weekday,
            start: '00:00',
            end: '23:00',
          })),
        },
      ],
    );
  });

  const signedIn = await portalStore.startSession(
    { subject: `sub-${studentA}`, email: learnerEmail, googleControlsMailbox: true },
    learnerToken,
  );
  expect(signedIn).toBe(true);

  return {
    workspaceA,
    workspaceB,
    ownerA,
    ownerAEmail,
    memberA,
    viewerA,
    ownerB,
    studentA,
    learnerEmail,
    learnerToken,
    connectionA,
  };
}

describePg('teacher notifications (PostgreSQL)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  afterAll(closePgPool);

  it('enforces permissions, isolates workspaces, emits one notice per learner book/move/cancel/late-request, ignores teacher self-actions, and handles retry + suppression', async () => {
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.stubEnv('TEACHER_BOOKING_NOTICES_ENABLED', 'true');
    for (const [name, value] of Object.entries({
      GOOGLE_CALENDAR_ENABLED: 'true',
      GOOGLE_CALENDAR_CLIENT_ID: 'calendar-test-client',
      GOOGLE_CALENDAR_CLIENT_SECRET: 'fixture',
      GOOGLE_CALENDAR_REDIRECT_URI: 'http://127.0.0.1/api/google/calendar/callback',
      INTEGRATION_CREDENTIAL_ACTIVE_KEY_ID: 't',
      INTEGRATION_CREDENTIAL_KEYS: JSON.stringify({ t: Buffer.alloc(32, 7).toString('base64') }),
    }))
      vi.stubEnv(name, value);
    vi.stubEnv('RESEND_API_KEY', 'synthetic-test-key');
    // Guard against any real network delivery.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Unexpected real network call during teacher-notices postgres test');
      }),
    );

    const f = await seedTeacherNotifyFixture();
    const { provider } = createFakeCalendarProvider();

    // 1. Role enforcement: viewer cannot read or write notification preferences
    await expect(getTeacherNotificationPreferences(f.workspaceA, f.viewerA)).rejects.toBeInstanceOf(
      TeacherNotificationError,
    );
    await expect(
      updateTeacherNotificationPreferences(f.workspaceA, f.viewerA, { bookingEnabled: true }),
    ).rejects.toMatchObject({ code: 'teacher_notification_forbidden', status: 403 });

    // Owner A opts in; Owner B (different workspace) also opts in; Member A stays opted out.
    const initialA = await getTeacherNotificationPreferences(f.workspaceA, f.ownerA);
    expect(initialA).toMatchObject({
      channel: 'email',
      recipientEmail: f.ownerAEmail,
      bookingEnabled: false,
      rescheduleEnabled: false,
      cancellationEnabled: false,
      deliveryAvailable: true,
    });
    await updateTeacherNotificationPreferences(f.workspaceA, f.ownerA, {
      bookingEnabled: true,
      rescheduleEnabled: true,
      cancellationEnabled: true,
      language: 'en',
    });
    await updateTeacherNotificationPreferences(f.workspaceB, f.ownerB, {
      bookingEnabled: true,
      rescheduleEnabled: true,
      cancellationEnabled: true,
    });

    const captured: Array<{ key: string; to: string; content: NoticeEmail }> = [];
    const sendEmail = vi.fn(
      async (_apiKey: string, key: string, to: string, content: NoticeEmail) => {
        captured.push({ key, to, content });
        return 'accepted' as const;
      },
    );
    const drain = async () => {
      let count = 0;
      while (await dispatchTeacherNotice('synthetic-test-key', sendEmail)) count += 1;
      return count;
    };

    // 2. Confirmed learner booking -> exactly 1 notice for ownerA only
    const view1 = await bookingView(f.learnerToken, undefined, provider);
    const farSlots = view1.slots.filter((s) => Date.parse(s) > Date.now() + 36 * 3600 * 1000);
    expect(farSlots.length).toBeGreaterThanOrEqual(3);
    const slot1 = farSlots[0]!;
    const slot2 = farSlots.find((s) => Date.parse(s) >= Date.parse(slot1) + 2 * 3600 * 1000)!;

    const bookReq = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: slot1 },
      provider,
    );
    expect(bookReq.state).toBe('pending');
    await dispatchCalendarWork(provider, 8);

    // Same-operation re-enqueue must be a no-op via UNIQUE (request_id, user_id, channel)
    const bookOpId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id = $1', [bookReq.id])
    ).rows[0]!.operation_id as string;
    const dupInserted = await calendarTransaction((db) =>
      enqueueTeacherNoticeForOperation(db, bookOpId, 'booked'),
    );
    expect(dupInserted).toBe(0);

    expect(await drain()).toBe(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.to).toBe(f.ownerAEmail);
    expect(captured[0]!.key).toMatch(/^teacher-notice\//);
    expect(captured[0]!.content.subject).toBe('New lesson booked: Alice Learner');
    expect(captured[0]!.content.text).toContain(`/students/${f.studentA}/schedule-billing`);
    expect(captured[0]!.content.text).not.toContain(f.learnerEmail);

    // 3. Confirmed learner reschedule -> old->new times in captured email
    const view2 = await bookingView(f.learnerToken, undefined, provider);
    const bookedLesson = view2.lessons.find((l) => l.startsAt === slot1)!;
    expect(bookedLesson).toBeTruthy();

    const moveReq = await submitBooking(
      f.learnerToken,
      {
        action: 'move',
        key: randomUUID(),
        lessonId: bookedLesson.id,
        expectedStartsAt: slot1,
        startsAt: slot2,
      },
      provider,
    );
    expect(moveReq.state).toBe('pending');
    await dispatchCalendarWork(provider, 8);

    expect(await drain()).toBe(1);
    expect(captured).toHaveLength(2);
    expect(captured[1]!.to).toBe(f.ownerAEmail);
    expect(captured[1]!.content.subject).toBe('Lesson rescheduled: Alice Learner');
    expect(captured[1]!.content.text).toContain('Previous time:');
    expect(captured[1]!.content.text).toContain('New time:');

    // 4. Confirmed learner cancellation -> 1 canceled email
    const cancelReq = await submitBooking(
      f.learnerToken,
      {
        action: 'cancel',
        key: randomUUID(),
        lessonId: bookedLesson.id,
        expectedStartsAt: slot2,
      },
      provider,
    );
    expect(cancelReq.state).toBe('pending');
    await dispatchCalendarWork(provider, 8);

    expect(await drain()).toBe(1);
    expect(captured).toHaveLength(3);
    expect(captured[2]!.to).toBe(f.ownerAEmail);
    expect(captured[2]!.content.subject).toBe('Lesson canceled: Alice Learner');

    // 5. Late learner cancellation request (within 24h cutoff) -> review state + cancel_requested notice
    const soonSlot = view1.slots.find(
      (s) =>
        Date.parse(s) > Date.now() + 2 * 3600 * 1000 &&
        Date.parse(s) < Date.now() + 20 * 3600 * 1000,
    );
    expect(soonSlot).toBeTruthy();
    const soonBook = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: soonSlot! },
      provider,
    );
    expect(soonBook.state).toBe('pending');
    await dispatchCalendarWork(provider, 8);
    expect(await drain()).toBe(1); // consume the booking notice

    const soonLesson = (await bookingView(f.learnerToken, undefined, provider)).lessons.find(
      (l) => l.startsAt === soonSlot,
    )!;
    const lateCancel = await submitBooking(
      f.learnerToken,
      {
        action: 'cancel',
        key: randomUUID(),
        lessonId: soonLesson.id,
        expectedStartsAt: soonSlot!,
      },
      provider,
    );
    expect(lateCancel.state).toBe('review');
    expect(await drain()).toBe(1);
    const lateNotice = captured.at(-1)!;
    expect(lateNotice.to).toBe(f.ownerAEmail);
    expect(lateNotice.content.subject).toBe('Late cancellation request: Alice Learner');
    expect(lateNotice.content.text).toContain('/business/calendar');

    // 6. Teacher-initiated create + cancel -> ZERO teacher notices (no echo)
    const countBeforeTeacher = (
      await q('SELECT count(*)::int AS c FROM teacher_notices WHERE workspace_id = $1', [
        f.workspaceA,
      ])
    ).rows[0]!.c as number;
    const teacherDate = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    await createCalendarSetup(f.workspaceA, f.studentA, f.ownerA, `teacher:${randomUUID()}`, {
      title: 'English lesson',
      timezone: 'Asia/Bangkok',
      sendInvitation: false,
      slots: [{ kind: 'one_off', startDate: teacherDate, localTime: '10:00', durationMinutes: 60 }],
    });
    await dispatchCalendarWork(provider, 8);
    const teacherLesson = (
      await q(
        `SELECT l.id, l.starts_at FROM student_lessons l
         WHERE l.workspace_id = $1 AND l.student_id = $2 AND l.status = 'scheduled'
         ORDER BY l.starts_at DESC LIMIT 1`,
        [f.workspaceA, f.studentA],
      )
    ).rows[0] as { id: string; starts_at: Date };
    await requestCalendarLessonCancellation(
      f.workspaceA,
      f.studentA,
      teacherLesson.id,
      f.ownerA,
      teacherLesson.starts_at.toISOString(),
    );
    await dispatchCalendarWork(provider, 8);
    const countAfterTeacher = (
      await q('SELECT count(*)::int AS c FROM teacher_notices WHERE workspace_id = $1', [
        f.workspaceA,
      ])
    ).rows[0]!.c as number;
    expect(countAfterTeacher).toBe(countBeforeTeacher);

    // 7. Retry preserves frozen payload under identical Idempotency-Key
    const retrySlot = farSlots[farSlots.length - 1]!;
    const retryBook = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: retrySlot },
      provider,
    );
    await dispatchCalendarWork(provider, 8);
    const retrySend = vi
      .fn()
      .mockResolvedValueOnce('retry' as const)
      .mockResolvedValueOnce('accepted' as const);
    expect(await dispatchTeacherNotice('synthetic-test-key', retrySend)).toBe(true);
    await q("UPDATE students SET display_name = 'Renamed After First Attempt' WHERE id = $1", [
      f.studentA,
    ]);
    await q(
      "UPDATE teacher_notices SET due_at = now() - interval '1 second' WHERE request_id = $1",
      [retryBook.id],
    );
    expect(await dispatchTeacherNotice('synthetic-test-key', retrySend)).toBe(true);
    expect(retrySend).toHaveBeenCalledTimes(2);
    expect(retrySend.mock.calls[0]![1]).toBe(retrySend.mock.calls[1]![1]);
    expect(retrySend.mock.calls[0]![3]).toEqual(retrySend.mock.calls[1]![3]);

    // 8. Suppression on opt-out, inactive user, and email change after enqueue
    const allSuppressionSlots = (
      await bookingView(f.learnerToken, undefined, provider)
    ).slots.filter((s) => Date.parse(s) > Date.now() + 48 * 3600 * 1000);
    const suppressionSlots: string[] = [];
    for (const s of allSuppressionSlots) {
      if (
        !suppressionSlots.length ||
        Date.parse(s) >= Date.parse(suppressionSlots.at(-1)!) + 2 * 3600 * 1000
      ) {
        suppressionSlots.push(s);
      }
      if (suppressionSlots.length === 3) break;
    }
    expect(suppressionSlots.length).toBeGreaterThanOrEqual(3);

    const suppressedSend = vi.fn();
    // 8a. Opt-out before dispatch
    const optOutBook = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: suppressionSlots[0]! },
      provider,
    );
    await dispatchCalendarWork(provider, 8);
    await updateTeacherNotificationPreferences(f.workspaceA, f.ownerA, { bookingEnabled: false });
    expect(await dispatchTeacherNotice('synthetic-test-key', suppressedSend)).toBe(true);
    expect(suppressedSend).not.toHaveBeenCalled();
    expect(
      (await q('SELECT status FROM teacher_notices WHERE request_id = $1', [optOutBook.id]))
        .rows[0]!.status,
    ).toBe('suppressed');

    // Enable a separate recipient, not the Google grant authorizer: deactivating the authorizer intentionally fences the calendar.
    await updateTeacherNotificationPreferences(f.workspaceA, f.memberA, { bookingEnabled: true });
    const inactiveBook = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: suppressionSlots[1]! },
      provider,
    );
    await dispatchCalendarWork(provider, 8);
    await q('UPDATE users SET is_active = false WHERE id = $1', [f.memberA]);
    expect(await dispatchTeacherNotice('synthetic-test-key', suppressedSend)).toBe(true);
    expect(suppressedSend).not.toHaveBeenCalled();
    expect(
      (await q('SELECT status FROM teacher_notices WHERE request_id = $1', [inactiveBook.id]))
        .rows[0]!.status,
    ).toBe('suppressed');

    // Reactivate for 8c (email change after enqueue -> recipient_hash mismatch)
    await q('UPDATE users SET is_active = true WHERE id = $1', [f.memberA]);
    const emailChangeBook = await submitBooking(
      f.learnerToken,
      { action: 'book', key: randomUUID(), startsAt: suppressionSlots[2]! },
      provider,
    );
    await dispatchCalendarWork(provider, 8);
    await q('UPDATE users SET email = $2 WHERE id = $1', [
      f.memberA,
      `changed-${f.memberA}@example.test`,
    ]);
    expect(await dispatchTeacherNotice('synthetic-test-key', suppressedSend)).toBe(true);
    expect(suppressedSend).not.toHaveBeenCalled();
    expect(
      (await q('SELECT status FROM teacher_notices WHERE request_id = $1', [emailChangeBook.id]))
        .rows[0]!.status,
    ).toBe('suppressed');

    // Confirm zero rows were ever created across workspaces or for the viewer; the member received only the two opted-in suppressed notices.
    const leaked = await q(
      'SELECT id FROM teacher_notices WHERE workspace_id = $1 OR user_id IN ($2, $3)',
      [f.workspaceB, f.ownerB, f.viewerA],
    );
    expect(leaked.rowCount).toBe(0);
    expect(
      (
        await q('SELECT status FROM teacher_notices WHERE user_id = $1 ORDER BY created_at', [
          f.memberA,
        ])
      ).rows,
    ).toEqual([{ status: 'suppressed' }, { status: 'suppressed' }]);
  });
});
