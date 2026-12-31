import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CalendarSetupRequestDto } from '@esl-pipeline/contracts';
import { serializeAssignmentV1 } from '@esl-pipeline/contracts';

import {
  bindCalendarEvent,
  listUnlinkedCalendarEvents,
} from '../src/application/calendar-association.js';
import { requestCalendarLessonCancellation } from '../src/application/calendar-cancellation.js';
import {
  dispatchCalendarWork,
  processCalendarCreate,
} from '../src/application/calendar-dispatcher.js';
import {
  adoptCalendarOperation,
  createCalendarSetup,
  getCalendarSchedulingStatus,
  getCalendarSetup,
  keepCalendarLessonRecord,
  retryCalendarOperation,
  reviewCalendarOperation,
} from '../src/application/calendar-scheduling.js';
import {
  processCalendarRefresh,
  processCalendarSync,
  projectCalendarObservation,
} from '../src/application/calendar-sync.js';
import { defaultRules } from '../src/application/portal-availability.js';
import { bookingView, submitBooking } from '../src/application/portal-booking.js';
import { readPortalPolicy, savePortalPolicy } from '../src/application/portal-booking-settings.js';
import { dispatchLearnerNotice } from '../src/application/portal-notices.js';
import { dismissLearnerRequest, readLearnerRequests } from '../src/application/portal-requests.js';
import { getStudentActivity } from '../src/application/student-activity.js';
import {
  getStudentLesson,
  getStudentScheduleBillingSurface,
  recordStudentPayment,
  updateStudentLesson,
} from '../src/application/student-schedule-billing.js';
import { getBusinessScheduleSurface } from '../src/application/teacher-business-dashboard.js';
import { confirmStudentAssignmentSession } from '../src/domain/assignment-session-repository.js';
import {
  type CalendarOperation,
  calendarTransaction,
  hashCalendarRequest,
  lockCalendarOperation,
} from '../src/domain/calendar-repository.js';
import { portalStore, portalToken } from '../src/domain/student-portal-store.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import {
  type CalendarProvider,
  GoogleCalendarError,
  type GoogleCalendarEvent,
  type GoogleCalendarPage,
} from '../src/infrastructure/google-calendar-client.js';
import { FilesystemTranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { assignmentFixture, promptPackageFixture } from './assignment-v1.test-harness.js';

const connectionString = process.env.BATCH_BACKEND_TEST_PG?.trim();
const describePg = connectionString ? describe : describe.skip;
const request: CalendarSetupRequestDto = {
  title: 'English lesson',
  timezone: 'Asia/Bangkok',
  slots: [
    {
      kind: 'weekly',
      weekday: 1,
      startDate: '2030-01-07',
      localTime: '11:00',
      durationMinutes: 60,
    },
    {
      kind: 'weekly',
      weekday: 5,
      startDate: '2030-01-07',
      localTime: '09:00',
      durationMinutes: 45,
    },
  ],
};
const scopes = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
];
let owner: string,
  member: string,
  workspace: string,
  student: string,
  connection: string,
  grant: string;
const workspaces: string[] = [];
const q = async (sql: string, params: unknown[] = []) =>
  withPgClient((client) => client.query(sql, params));
function confirmed(
  body: Record<string, unknown>,
  extra: Partial<GoogleCalendarEvent> = {},
): GoogleCalendarEvent {
  return {
    ...body,
    status: 'confirmed',
    etag: 'v1',
    updated: '2029-01-01T00:00:00Z',
    htmlLink: 'https://calendar.google.com/calendar/event?eid=test',
    ...extra,
  } as GoogleCalendarEvent;
}
function providerFixture() {
  const events = new Map<string, GoogleCalendarEvent>();
  const insert = vi.fn(
    async (_c: string, _g: string, event: Record<string, unknown>, _invite: boolean) => {
      const created = confirmed(event);
      events.set(created.id, created);
      return created;
    },
  );
  const get = vi.fn(async (_c: string, _g: string, id: string) => events.get(id) ?? null);
  const cancel = vi.fn(async (_c: string, _g: string, id: string, _version: string) => {
    events.set(id, { id, status: 'cancelled' });
  });
  const changes = vi.fn(async () => ({ items: [], nextSyncToken: 'sync-1' }) as GoogleCalendarPage);
  const instances = vi.fn(async () => ({ items: [] }) as GoogleCalendarPage);
  return {
    provider: {
      get,
      insert,
      cancel,
      changes,
      listEvents: vi.fn(async () => ({ items: [] })),
      instances,
    } satisfies CalendarProvider,
    events,
    insert,
    get,
    cancel,
    changes,
    instances,
  };
}
async function fixture() {
  owner = randomUUID();
  member = randomUUID();
  workspace = randomUUID();
  student = randomUUID();
  connection = randomUUID();
  grant = randomUUID();
  workspaces.push(workspace);
  await calendarTransaction(async (client) => {
    await client.query(
      "INSERT INTO users(id,email,password_hash) VALUES($1,$2,'hash'),($3,$4,'hash')",
      [owner, `${owner}@example.test`, member, `${member}@example.test`],
    );
    await client.query("INSERT INTO workspaces(id,name) VALUES($1,'Calendar runtime test')", [
      workspace,
    ]);
    await client.query(
      "INSERT INTO workspace_business_settings(workspace_id,timezone) VALUES($1,'Asia/Bangkok')",
      [workspace],
    );
    await client.query(
      "INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",
      [workspace, owner, member],
    );
    await client.query(
      "INSERT INTO students(id,student,workspace_id,email) VALUES($1,'Synthetic learner',$2,'controlled@example.test')",
      [student, workspace],
    );
    await client.query(
      `INSERT INTO google_oauth_grants(id,workspace_id,authorizing_user_id,issuer,subject,client_id,google_email,granted_scopes,refresh_credential) VALUES($1,$2,$3,'https://accounts.google.com',$4,'calendar-test-client','tutor@example.test',$5,'encrypted-test-only')`,
      [grant, workspace, owner, randomUUID(), scopes],
    );
    await client.query(
      `INSERT INTO workspace_calendar_connections(id,workspace_id,grant_id,calendar_id,calendar_name,calendar_timezone,status,next_sync_at) VALUES($1,$2,$3,$4,'Synthetic calendar','Asia/Bangkok','connected',now()+interval '1 day')`,
      [connection, workspace, grant, `runtime-test-${connection}@example.test`],
    );
  });
}
async function opFor(id: string): Promise<CalendarOperation> {
  return (await q('SELECT * FROM calendar_operations WHERE id=$1', [id])).rows[0];
}
async function claim(id: string): Promise<CalendarOperation> {
  return (
    await q(
      "UPDATE calendar_operations SET state='running',lease_token=$2,lease_expires_at=now()+interval '60 seconds',attempts=attempts+1 WHERE id=$1 RETURNING *",
      [id, randomUUID()],
    )
  ).rows[0];
}
async function bindingFixture(kind: 'series' | 'one_off' = 'series') {
  const id = randomUUID();
  await q(
    `INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker,next_projection_at) VALUES($1,$2,$3,$4,'master',$5,$6,now()+interval '1 day')`,
    [id, workspace, student, connection, kind, randomUUID()],
  );
  return (await q('SELECT * FROM calendar_schedule_bindings WHERE id=$1', [id])).rows[0];
}
async function operationFixture(kind: 'sync' | 'refresh', payload: Record<string, unknown> = {}) {
  const id = randomUUID();
  await q(
    `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,authority_policy,kind,idempotency_key,request_hash,request_payload) VALUES($1,$2,$3,1,'workspace_service',$4,$5,$5,$6)`,
    [id, workspace, connection, kind, randomUUID(), JSON.stringify(payload)],
  );
  return claim(id);
}
function occurrence(
  id = 'instance',
  extra: Partial<GoogleCalendarEvent> = {},
): GoogleCalendarEvent {
  return {
    id,
    recurringEventId: 'master',
    originalStartTime: { dateTime: '2030-01-07T04:00:00Z' },
    start: { dateTime: '2030-01-07T04:00:00Z', timeZone: 'Asia/Bangkok' },
    end: { dateTime: '2030-01-07T05:00:00Z', timeZone: 'Asia/Bangkok' },
    status: 'confirmed',
    etag: 'v1',
    updated: '2029-01-01T00:00:00Z',
    ...extra,
  };
}
async function project(
  binding: Awaited<ReturnType<typeof bindingFixture>>,
  event: GoogleCalendarEvent,
) {
  return calendarTransaction(async (client) => {
    await client.query("SELECT set_config('app.calendar_sync','on',true)");
    await projectCalendarObservation(client, binding, event, new Date('2029-01-01T00:00:00Z'));
  });
}

const notices = async () =>
  (
    await q(
      `SELECT n.kind FROM learner_notices n JOIN student_portal_enrollments e ON e.id=n.enrollment_id
       WHERE e.workspace_id=$1 ORDER BY n.created_at,n.kind`,
      [workspace],
    )
  ).rows.map((row) => row.kind as string);
const settleNotices = () =>
  q(
    `UPDATE learner_notices n SET due_at=now() FROM student_portal_enrollments e
     WHERE n.enrollment_id=e.id AND n.status='pending' AND e.workspace_id=$1`,
    [workspace],
  );

describePg('Calendar durable runtime with PostgreSQL and a controlled provider', () => {
  beforeEach(async () => {
    process.env.GOOGLE_CALENDAR_ENABLED = 'true';
    process.env.GOOGLE_CALENDAR_CLIENT_ID = 'calendar-test-client';
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET = 'calendar-test-secret';
    process.env.GOOGLE_CALENDAR_REDIRECT_URI = 'http://127.0.0.1/api/google/calendar/callback';
    process.env.INTEGRATION_CREDENTIAL_ACTIVE_KEY_ID = 'test';
    process.env.INTEGRATION_CREDENTIAL_KEYS = JSON.stringify({
      test: Buffer.alloc(32, 7).toString('base64'),
    });
    await fixture();
  });
  afterEach(async () => {
    // The dispatcher is global, so no pending synthetic notice may leak into the next case.
    await q(
      `UPDATE learner_notices n SET status='suppressed' FROM student_portal_enrollments e
       WHERE n.enrollment_id=e.id AND n.status='pending' AND e.workspace_id=$1`,
      [workspace],
    );
    await q(
      "UPDATE workspace_calendar_connections SET status='disconnected' WHERE workspace_id=ANY($1::uuid[])",
      [workspaces],
    );
  });
  afterAll(async () => {
    await closePgPool();
  });

  describe('learner schedule notices', () => {
    const email = 'enrolled@example.test';
    const optIn = (delivery = 'auto') =>
      q(
        `INSERT INTO student_portal_enrollments
           (student_id,workspace_id,email,verified_email,code_verified_at,schedule_notifications,notice_delivery)
         VALUES($1,$2,$3,$3,now(),true,$4)`,
        [student, workspace, student + email, delivery],
      );
    const at = (id: string, day: string, extra: Partial<GoogleCalendarEvent> = {}) =>
      occurrence(id, {
        originalStartTime: { dateTime: day + 'T04:00:00Z' },
        start: { dateTime: day + 'T04:00:00Z', timeZone: 'Asia/Bangkok' },
        end: { dateTime: day + 'T05:00:00Z', timeZone: 'Asia/Bangkok' },
        ...extra,
      });
    const oneOff = (day: string, extra: Partial<GoogleCalendarEvent> = {}) =>
      at('master', day, { recurringEventId: undefined, originalStartTime: undefined, ...extra });
    beforeEach(() => {
      vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
      vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
      // Notices about a teacher's own changes do not need learner booking.
      vi.stubEnv('STUDENT_BOOKING_ENABLED', 'false');
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });

    it('announces a new weekly series once and stays quiet for extension and identity swaps', async () => {
      await optIn();
      const f = providerFixture(),
        binding = await bindingFixture();
      f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
      const weeks = [at('w1', '2030-01-07'), at('w2', '2030-01-14'), at('w3', '2030-01-21')];
      const refresh = async (items: GoogleCalendarEvent[]) => {
        // The fixture lives in 2030, beyond the real projection window.
        await q(
          "UPDATE calendar_schedule_bindings SET projected_until='2030-01-23T00:00:00Z' WHERE id=$1 AND projected_until IS NOT NULL",
          [binding.id],
        );
        f.instances.mockResolvedValue({ items });
        for (const item of items) f.events.set(item.id, item);
        await processCalendarRefresh(
          await operationFixture('refresh', { bindingId: binding.id }),
          f.provider,
        );
      };
      await refresh(weeks);
      expect(await notices()).toEqual(['schedule']);

      // The next day adds a lesson at the far end of an already announced series.
      await refresh([...weeks, at('w4', '2030-01-28')]);
      expect(await notices()).toEqual(['schedule']);

      // Google can replace an occurrence without changing what the learner sees.
      f.events.set('w2', { id: 'w2', status: 'cancelled' });
      const swapped = at('w2-new', '2030-01-14', {
        originalStartTime: { dateTime: '2030-01-14T03:00:00Z' },
      });
      await refresh([weeks[0]!, swapped, weeks[2]!, at('w4', '2030-01-28')]);
      expect(await notices()).toEqual(['schedule']);

      // One occurrence dragged in Google is one move.
      await refresh([
        weeks[0]!,
        swapped,
        at('w3', '2030-01-22', {
          originalStartTime: weeks[2]!.originalStartTime,
          etag: 'v2',
          updated: '2029-01-02T00:00:00Z',
        }),
        at('w4', '2030-01-28'),
      ]);
      expect(await notices()).toEqual(['schedule', 'moved']);

      // Several changes at once join the general message that is still waiting to go out.
      await refresh([swapped, at('w5', '2030-01-10'), at('w6', '2030-01-11')]);
      expect(await notices()).toEqual(['schedule', 'moved']);
    });

    it('reports moves from the last time the learner was told', async () => {
      vi.stubEnv('STUDENT_DETAILED_NOTICES_ENABLED', 'true');
      await optIn();
      await q(
        'UPDATE student_portal_enrollments SET detailed_notice_grant=gen_random_uuid() WHERE student_id=$1',
        [student],
      );
      const f = providerFixture(),
        binding = await bindingFixture('one_off');
      let version = 0;
      const show = async (day: string) => {
        version += 1;
        f.events.set(
          'master',
          oneOff(day, { etag: 'v' + version, updated: `2029-01-0${version}T00:00:00Z` }),
        );
        await processCalendarRefresh(
          await operationFixture('refresh', { bindingId: binding.id }),
          f.provider,
        );
      };
      const mail = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
      vi.stubGlobal('fetch', mail);
      const message = (index: number) =>
        JSON.parse(String(mail.mock.calls[index]![1]?.body)) as { subject: string; text: string };
      const deliver = async () => {
        await settleNotices();
        while (await dispatchLearnerNotice('fake'));
      };

      // The booking is dropped while the lesson is away, so coming back is not silent.
      await show('2030-01-07');
      await show('2030-01-08');
      await q("UPDATE learner_notices SET due_at=now() WHERE kind='booked' AND status='pending'");
      while (await dispatchLearnerNotice('fake'));
      await show('2030-01-07');
      await deliver();
      expect(mail).toHaveBeenCalledTimes(1);
      expect(message(0).text).not.toContain('января');

      await show('2030-01-09');
      await show('2030-01-10');
      await deliver();
      expect(mail).toHaveBeenCalledTimes(2);
      expect(message(1).text).toMatch(/Было: .*7 января/);
      expect(message(1).text).toContain('10 января');
      expect(message(1).text).not.toContain('9 января');

      // There and back before anything went out.
      await show('2030-01-11');
      await show('2030-01-10');
      await deliver();
      expect(mail).toHaveBeenCalledTimes(2);

      // An attempted notice is left alone, and the next move starts from it.
      mail.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await show('2030-01-14');
      await deliver();
      await show('2030-01-15');
      expect(
        (
          await q(
            "SELECT status FROM learner_notices WHERE first_attempt_at IS NOT NULL AND status='pending'",
          )
        ).rowCount,
      ).toBe(1);
      await deliver();
      expect(mail).toHaveBeenCalledTimes(4);
      expect(message(3).text).toMatch(/Было: .*14 января/);
    });

    it('sends only the last time of a lesson moved twice and tells about a teacher cancellation', async () => {
      await optIn();
      const f = providerFixture(),
        binding = await bindingFixture('one_off');
      const show = async (event: GoogleCalendarEvent) => {
        f.events.set('master', event);
        await processCalendarRefresh(
          await operationFixture('refresh', { bindingId: binding.id }),
          f.provider,
        );
      };
      const mail = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
      vi.stubGlobal('fetch', mail);
      const subjects = () =>
        mail.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).subject);
      const deliver = async () => {
        await settleNotices();
        while (await dispatchLearnerNotice('fake'));
      };
      await show(oneOff('2030-01-07'));
      await show(oneOff('2030-01-08', { etag: 'v2', updated: '2029-01-02T00:00:00Z' }));
      await show(oneOff('2030-01-09', { etag: 'v3', updated: '2029-01-03T00:00:00Z' }));
      // A title edit is not a schedule change.
      await show(
        oneOff('2030-01-09', { etag: 'v4', summary: 'Edited', updated: '2029-01-04T00:00:00Z' }),
      );
      expect(await notices()).toEqual(['booked', 'moved', 'moved']);
      expect(await dispatchLearnerNotice('fake')).toBe(false);
      await deliver();
      expect(subjects()).toEqual(['Урок перенесён']);

      const lesson = (
        await q('SELECT id,starts_at FROM student_lessons WHERE student_id=$1', [student])
      ).rows[0];
      await requestCalendarLessonCancellation(
        workspace,
        student,
        lesson.id,
        owner,
        lesson.starts_at.toISOString(),
      );
      await q(
        "UPDATE calendar_operations SET state='succeeded' WHERE workspace_id=$1 AND kind='refresh'",
        [workspace],
      );
      await dispatchCalendarWork(f.provider, 1);
      await deliver();
      expect(subjects()).toEqual(['Урок перенесён', 'Урок отменён']);
      // Verify notice content, not transport metadata or incidental CSS hex digits.
      const { subject, text, html } = JSON.parse(String(mail.mock.calls[1]![1]?.body));
      expect([subject, text, html].join('\n')).not.toMatch(/\b2030\b|Edited/);
    });

    it('leaves changes to Google only for the exact invited learner who kept one place', async () => {
      const binding = await bindingFixture('one_off');
      const f = providerFixture();
      const show = async (day: string, version: number, guest?: string, unread = false) => {
        f.events.set(
          'master',
          oneOff(day, {
            etag: 'v' + version,
            updated: `2029-01-0${version}T00:00:00Z`,
            ...(guest && { attendees: [{ email: guest }] }),
            ...(unread && { attendeesOmitted: true }),
          }),
        );
        await processCalendarRefresh(
          await operationFixture('refresh', { bindingId: binding.id }),
          f.provider,
        );
      };
      await optIn();
      await show('2030-01-07', 1, 'parent@example.test');
      expect(await notices()).toEqual(['booked']);
      await show('2030-01-08', 2, (student + email).toUpperCase());
      expect(await notices()).toEqual(['booked']);
      // The invitation is remembered when Google reports a bare deletion.
      f.events.set('master', { id: 'master', status: 'cancelled' });
      await processCalendarRefresh(
        await operationFixture('refresh', { bindingId: binding.id }),
        f.provider,
      );
      expect(await notices()).toEqual(['booked']);
      await q("UPDATE student_portal_enrollments SET notice_delivery='both' WHERE student_id=$1", [
        student,
      ]);
      await show('2030-01-09', 3, student + email);
      expect(await notices()).toEqual(['booked', 'booked']);
      // An earlier invitation says nothing once Google withholds the guest list.
      await q("UPDATE student_portal_enrollments SET notice_delivery='auto' WHERE student_id=$1", [
        student,
      ]);
      await show('2030-01-10', 4, student + email);
      expect(await notices()).toEqual(['booked', 'booked']);
      await show('2030-01-11', 5, undefined, true);
      expect(await notices()).toEqual(['booked', 'booked', 'moved']);
    });
  });

  for (const scenario of ['cancelled', 'past', 'resized', 'impossible-date']) {
    it(`holds a ${scenario} booking for review after recovery`, async ({ onTestFinished }) => {
      onTestFinished(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      });
      vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
      vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
      vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
      const token = portalToken();
      const email = student + '@example.test';
      await q(
        'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled,schedule_notifications) VALUES($1,$2,$3,true,true)',
        [student, workspace, email],
      );
      const identity = { subject: student, email, googleControlsMailbox: true };
      await portalStore.startSession(identity, token);
      await q('INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3)', [
        workspace,
        owner,
        {
          ...defaultRules,
          horizon: 4,
          weekly: Array.from({ length: 7 }, (_, weekday) => ({
            weekday,
            start: '09:00',
            end: '17:00',
          })),
        },
      ]);
      if (scenario === 'impossible-date') {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime('2030-03-01T00:00:00Z');
      }
      const f = providerFixture();
      const provider = { ...f.provider, busyEvents: async () => ({ items: [] }) };
      const startsAt = (await bookingView(token, undefined, provider)).slots[0]!;
      const action = { action: 'book' as const, key: randomUUID(), startsAt };
      const request = await submitBooking(token, action, provider);
      f.insert.mockImplementationOnce(async (_c, _g, event) => {
        const recovered = confirmed(event, {
          status: scenario === 'cancelled' ? 'cancelled' : 'confirmed',
          etag: 'v2',
        });
        if (scenario === 'resized') {
          const dateTime = new Date(Date.parse(startsAt) + 30 * 60000).toISOString();
          recovered.end = { dateTime };
        }
        if (scenario === 'impossible-date') {
          const dateTime = '2030-02-30T02:00:00Z';
          expect(startsAt).toBe('2030-03-02T02:00:00.000Z');
          expect(Date.parse(dateTime)).toBe(Date.parse(startsAt));
          recovered.start = { dateTime };
        }
        f.events.set(recovered.id, recovered);
        throw new GoogleCalendarError('provider_unavailable', true);
      });
      await dispatchCalendarWork(provider, 1);
      if (scenario === 'past') {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.parse(startsAt) + 60000);
      }
      await q('UPDATE calendar_operations SET due_at=now() WHERE workspace_id=$1', [workspace]);
      await dispatchCalendarWork(provider, 1);
      expect(f.get).toHaveBeenCalledTimes(1);
      expect(f.insert).toHaveBeenCalledTimes(1);
      expect((await submitBooking(token, action, provider)).state).toBe('needs_review');
      const lessons = await q('SELECT id FROM student_lessons WHERE workspace_id=$1', [workspace]);
      expect(lessons.rowCount).toBe(0);
      const bindings = await q('SELECT id FROM calendar_schedule_bindings WHERE workspace_id=$1', [
        workspace,
      ]);
      expect(bindings.rowCount).toBe(0);
      expect(await notices()).toEqual([]);
      if (scenario !== 'impossible-date') return;

      // The same recovery confirms once the provider reports real boundaries.
      const [event] = f.events.values();
      f.events.set(event!.id, {
        ...event!,
        start: { dateTime: '2030-03-02T09:00:00+07:00' },
        end: { dateTime: '2030-03-02T09:50:00+07:00' },
      });
      const operation = await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [
        request.id,
      ]);
      await retryCalendarOperation(workspace, owner, operation.rows[0].operation_id);
      await dispatchCalendarWork(provider, 1);
      expect(f.insert).toHaveBeenCalledTimes(1);
      expect((await submitBooking(token, action, provider)).state).toBe('succeeded');
      expect(await notices()).toEqual(['booked']);
    });
  }

  it('serializes concurrent claims, survives a lost move response, and leaves late changes and credits to the teacher', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
    const other = randomUUID();
    await q("INSERT INTO students(id,student,workspace_id) VALUES($1,'Another learner',$2)", [
      other,
      workspace,
    ]);
    const login = async (id: string) => {
      const token = portalToken(),
        email = id + '@example.test';
      await q(
        'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled,schedule_notifications) VALUES($1,$2,$3,true,true)',
        [id, workspace, email],
      );
      await portalStore.startSession({ subject: id, email, googleControlsMailbox: true }, token);
      return token;
    };
    const tokens = [await login(student), await login(other)];
    const rules = {
      ...defaultRules,
      horizon: 4,
      weekly: Array.from({ length: 7 }, (_, weekday) => ({
        weekday,
        start: '09:00',
        end: '17:00',
      })),
    };
    await q('INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3)', [
      workspace,
      owner,
      rules,
    ]);
    const f = providerFixture();
    const move = vi.fn(
      async (
        _c: string,
        _g: string,
        id: string,
        version: string,
        patch: Record<string, unknown>,
      ) => {
        expect(version).toBe('v1');
        f.events.set(id, confirmed({ ...f.events.get(id), ...patch }, { etag: 'v2' }));
        throw new GoogleCalendarError('provider_unavailable', true);
      },
    );
    const provider = {
      ...f.provider,
      busyEvents: async () => ({ items: [...f.events.values()] }),
      move,
    };
    const view = await bookingView(tokens[0]!, undefined, provider);
    const startsAt = view.slots[0]!;
    expect(startsAt).toBeTruthy();
    const action = { action: 'book' as const, key: randomUUID(), startsAt };
    const race = await Promise.allSettled(tokens.map((t) => submitBooking(t, action, provider)));
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winner = race.findIndex((r) => r.status === 'fulfilled'),
      token = tokens[winner]!,
      loser = tokens[1 - winner]!;
    const repeat = await submitBooking(token, action, provider);
    expect(repeat.state).toBe('pending');
    await dispatchCalendarWork(provider, 4);
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect((await submitBooking(token, action, provider)).state).toBe('succeeded');
    const after = await bookingView(token, undefined, provider);
    expect(after.lessons).toHaveLength(1);
    const lesson = after.lessons[0]!;
    await expect(bookingView(loser, lesson.id, provider)).rejects.toThrow('lesson_unavailable');
    expect((await bookingView(loser, undefined, provider)).slots).not.toContain(startsAt);
    const to = after.slots[0]!;
    const reschedule = {
      action: 'move' as const,
      key: randomUUID(),
      lessonId: lesson.id,
      expectedStartsAt: lesson.startsAt,
      startsAt: to,
    };
    await submitBooking(token, reschedule, provider);
    await dispatchCalendarWork(provider, 4);
    await q(
      "UPDATE calendar_operations SET due_at=now() WHERE workspace_id=$1 AND kind='move_lesson'",
      [workspace],
    );
    await dispatchCalendarWork(provider, 4);
    expect(move).toHaveBeenCalledTimes(1);
    expect((await bookingView(token, undefined, provider)).lessons[0]?.startsAt).toBe(to);
    expect(await notices()).toEqual(['booked', 'moved']);
    await settleNotices();
    const mail = vi.fn<typeof fetch>().mockImplementation(async () => new Response('{}'));
    vi.stubGlobal('fetch', mail);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });

    await Promise.all([dispatchLearnerNotice('fake'), dispatchLearnerNotice('fake')]);
    await dispatchLearnerNotice('fake');
    // The first time was left before its notice went out, so only the current one is sent.
    expect(mail.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).subject)).toEqual([
      'Урок перенесён',
    ]);
    await q('UPDATE portal_booking_rules SET rules=$1 WHERE workspace_id=$2', [
      { ...rules, cancel: 168 },
      workspace,
    ]);
    const cancel = {
      action: 'cancel' as const,
      key: randomUUID(),
      lessonId: lesson.id,
      expectedStartsAt: to,
    };
    await expect(submitBooking(loser, cancel, provider)).rejects.toThrow('lesson_changed');
    expect((await submitBooking(token, cancel, provider)).state).toBe('review');
    expect(f.cancel).not.toHaveBeenCalled();
    expect(
      (await q('SELECT status,consumes_credit FROM student_lessons WHERE id=$1', [lesson.id]))
        .rows[0],
    ).toEqual({ status: 'scheduled', consumes_credit: false });
    expect(
      (await q('SELECT * FROM student_credit_events WHERE source_lesson_id=$1', [lesson.id]))
        .rowCount,
    ).toBe(0);
    await q(
      'UPDATE portal_booking_requests SET resolved_at=now() WHERE lesson_id=$1 AND operation_id IS NULL',
      [lesson.id],
    );
    await q('UPDATE portal_booking_rules SET rules=$1 WHERE workspace_id=$2', [rules, workspace]);
    await submitBooking(token, { ...cancel, key: randomUUID() }, provider);
    await dispatchCalendarWork(provider, 4);
    expect(f.cancel).toHaveBeenCalledTimes(1);
    expect(
      (await q('SELECT status,consumes_credit FROM student_lessons WHERE id=$1', [lesson.id]))
        .rows[0],
    ).toEqual({ status: 'canceled', consumes_credit: false });
  });

  it('uses two read-only calendars for availability and rechecks them before writing only to the lesson calendar', async ({
    onTestFinished,
  }) => {
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const token = portalToken(),
      email = student + '@example.test';
    await q(
      'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled) VALUES($1,$2,$3,true)',
      [student, workspace, email],
    );
    expect(
      await portalStore.startSession(
        { subject: student, email, googleControlsMailbox: true },
        token,
      ),
    ).toBe(true);
    const rules = {
      ...defaultRules,
      buffer: 0,
      notice: 0,
      move: 0,
      cancel: 0,
      horizon: 4,
      weekly: Array.from({ length: 7 }, (_, weekday) => ({
        weekday,
        start: '09:00',
        end: '17:00',
      })),
    };
    const choose = (id: string) => ({ id, summary: id, timeZone: 'Asia/Bangkok' });
    const first = 'read-a@example.test',
      second = 'read-b@example.test';
    const list = vi.fn(async () => [choose(first), choose(second)]);
    await expect(readPortalPolicy(workspace, member)).rejects.toThrow(
      'calendar_permission_changed',
    );
    await expect(
      savePortalPolicy(
        workspace,
        owner,
        { connectionId: connection, version: null, rules, conflictIds: ['other'] },
        list,
      ),
    ).rejects.toThrow('conflict_calendar_unavailable');
    const initial = await savePortalPolicy(
      workspace,
      owner,
      { connectionId: connection, version: null, rules, conflictIds: [] },
      list,
    );
    const f = providerFixture();
    const sources = new Map<string, GoogleCalendarPage>();
    let missing: string | undefined;
    const busyEvents = vi.fn(
      async (connectionId: string, _g: string, range: { pageToken?: string }, extra?: string) => {
        expect(connectionId).toBe(connection);
        if (extra === undefined) return { items: [...f.events.values()] };
        const page = extra + (range.pageToken ?? '');
        if (page === missing) throw new GoogleCalendarError('permission_denied');
        return sources.get(page) ?? { items: [] };
      },
    );
    const provider = { ...f.provider, busyEvents, move: vi.fn() };
    const base = await bookingView(token, undefined, provider);
    expect(base.slots.length).toBeGreaterThan(4);
    expect(busyEvents.mock.calls.every((c) => c[3] === undefined)).toBe(true);
    const distinct: string[] = [];
    for (const candidate of base.slots) {
      const previous = distinct.at(-1);
      if (!previous || Date.parse(candidate) - Date.parse(previous) >= rules.duration * 60000)
        distinct.push(candidate);
      if (distinct.length === 4) break;
    }
    expect(distinct).toHaveLength(4);
    const [slotA, slotB, transparent, booked] = distinct as [string, string, string, string];
    const policy = await savePortalPolicy(
      workspace,
      owner,
      { connectionId: connection, version: initial.version, rules, conflictIds: [first, second] },
      list,
    );
    expect(policy.conflictIds).toEqual([first, second]);
    await expect(
      savePortalPolicy(
        workspace,
        owner,
        { connectionId: connection, version: initial.version, rules, conflictIds: [] },
        list,
      ),
    ).rejects.toThrow('settings_changed');
    const segment = (start: string, id: string): GoogleCalendarEvent => ({
      id,
      start: { dateTime: start },
      end: { dateTime: new Date(Date.parse(start) + rules.duration * 60000).toISOString() },
    });
    for (const page of [
      { items: [], nextPageToken: '' },
      { items: [], nextPageToken: ' ' },
      { items: [], nextPageToken: 'loop' },
      {
        items: [
          {
            id: 'mixed',
            start: { date: '2030-01-01', dateTime: slotA },
            end: { date: '2030-01-02' },
          },
        ],
        timeZone: 'UTC',
      },
      {
        items: [
          {
            id: 'invalid',
            start: { dateTime: '2030-02-30T10:00:00Z' },
            end: { dateTime: '2030-03-03T10:00:00Z' },
          },
        ],
      },
    ]) {
      sources.set(second, page);
      sources.set(second + 'loop', page);
      expect(await bookingView(token, undefined, provider)).toMatchObject({
        availability: 'unavailable',
        slots: [],
      });
      await expect(
        submitBooking(token, { action: 'book', startsAt: slotA, key: randomUUID() }, provider),
      ).rejects.toThrow('calendar_busy_unknown');
    }
    const date = slotA.slice(0, 10);
    const next = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
    sources.set(second, {
      timeZone: 'UTC',
      items: [{ id: 'private-id', summary: 'private-title', start: { date }, end: { date: next } }],
    });
    const blocked = await bookingView(token, undefined, provider);
    expect(blocked.availability).toBe('known');
    expect(blocked.slots).not.toContain(slotA);
    expect(JSON.stringify(blocked)).not.toMatch(/private-id|private-title|read-[ab]@/);
    sources.set(first, { items: [segment(slotA, 'busy')] });
    sources.set(second, {
      items: [{ ...segment(transparent, 'transparent'), transparency: 'transparent' }],
      nextPageToken: 'more',
    });
    sources.set(second + 'more', {
      items: [{ ...segment(slotB, 'recurring'), recurringEventId: 'weekly' }],
    });
    const view = await bookingView(token, undefined, provider);
    expect(view.slots).not.toContain(slotA);
    expect(view.slots).not.toContain(slotB);
    expect(view.slots).toContain(transparent);
    expect(view).not.toHaveProperty('conflictIds');
    await expect(
      submitBooking(token, { action: 'book', startsAt: slotB, key: randomUUID() }, provider),
    ).rejects.toThrow('slot_unavailable');
    await submitBooking(token, { action: 'book', startsAt: booked, key: randomUUID() }, provider);
    await dispatchCalendarWork(provider, 4);
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(f.insert.mock.calls[0]![0]).toBe(connection);
    const [source] = (await bookingView(token, undefined, provider)).lessons;
    if (!source) throw Error('No projected lesson');
    expect((await bookingView(token, source.id, provider)).slots).toContain(booked);
    const id = [...f.events.keys()][0]!;
    sources.set(first, { items: [segment(booked, id)] }); // coincident ID on a different calendar
    expect((await bookingView(token, source.id, provider)).slots).not.toContain(booked);
    await expect(
      submitBooking(
        token,
        {
          action: 'move',
          startsAt: slotB,
          key: randomUUID(),
          lessonId: source.id,
          expectedStartsAt: booked,
        },
        provider,
      ),
    ).rejects.toThrow('slot_unavailable');
    expect(provider.move).not.toHaveBeenCalled();

    await submitBooking(
      token,
      { action: 'book', startsAt: transparent, key: randomUUID() },
      provider,
    );
    missing = second + 'more'; // Access was revoked after the first page.
    await expect(
      submitBooking(
        token,
        {
          action: 'move',
          startsAt: slotA,
          key: randomUUID(),
          lessonId: source.id,
          expectedStartsAt: booked,
        },
        provider,
      ),
    ).rejects.toThrow('calendar_busy_unknown');
    expect(await bookingView(token, undefined, provider)).toMatchObject({
      slots: [],
      availability: 'unavailable',
      lessons: [{ id: source.id }],
    });
    await dispatchCalendarWork(provider, 4);
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(
      (await q('SELECT status FROM workspace_calendar_connections WHERE id=$1', [connection]))
        .rows[0],
    ).toEqual({ status: 'connected' });
    await submitBooking(
      token,
      { action: 'cancel', key: randomUUID(), lessonId: source.id, expectedStartsAt: booked },
      provider,
    );
    await dispatchCalendarWork(provider, 4);
    expect(f.cancel).toHaveBeenCalledExactlyOnceWith(connection, expect.any(String), id, 'v1');
  });

  it('revalidates local admission on retry and adopt for unwritten portal operations while preserving GET-first recovery', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2030-01-06T00:00:00Z');

    const studentB = randomUUID();
    await q("INSERT INTO students(id,student,workspace_id) VALUES($1,'Learner B',$2)", [
      studentB,
      workspace,
    ]);
    const login = async (id: string) => {
      const token = portalToken();
      const email = `${id}@example.test`;
      await q(
        'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled,schedule_notifications) VALUES($1,$2,$3,true,true)',
        [id, workspace, email],
      );
      await portalStore.startSession({ subject: id, email, googleControlsMailbox: true }, token);
      return token;
    };
    const tokenA = await login(student);
    const tokenB = await login(studentB);
    await q('INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3)', [
      workspace,
      owner,
      {
        ...defaultRules,
        limit: 1,
        horizon: 7,
        weekly: Array.from({ length: 7 }, (_, weekday) => ({
          weekday,
          start: '09:00',
          end: '17:00',
        })),
      },
    ]);

    const f = providerFixture();
    let failBusy = false;
    const move = vi.fn(
      async (
        _c: string,
        _g: string,
        id: string,
        _version: string,
        patch: Record<string, unknown>,
      ) => {
        const updated = confirmed({ ...f.events.get(id), ...patch }, { etag: 'v2' });
        f.events.set(id, updated);
        return updated;
      },
    );
    const provider: CalendarProvider = {
      ...f.provider,
      move,
      busyEvents: async () => {
        if (failBusy) throw new GoogleCalendarError('provider_unavailable', false);
        return { items: [...f.events.values()] };
      },
    };

    // Day 1 (2030-01-07, Asia/Bangkok +07:00): Learner A claims 09:00, then busy read fails pre-write.
    const day1_09 = '2030-01-07T02:00:00.000Z';
    const day1_13 = '2030-01-07T06:00:00.000Z';
    const day1_15 = '2030-01-07T08:00:00.000Z';
    const day2_09 = '2030-01-08T02:00:00.000Z';
    const day2_13 = '2030-01-08T06:00:00.000Z';

    const reqA = await submitBooking(
      tokenA,
      { action: 'book', key: randomUUID(), startsAt: day1_09 },
      provider,
    );
    const opAId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqA.id])
    ).rows[0].operation_id as string;

    failBusy = true;
    await dispatchCalendarWork(provider, 1);
    const failedA = await opFor(opAId);
    expect(failedA.state).toBe('needs_review');
    expect(failedA.write_attempted_at).toBeNull();
    expect(f.insert).toHaveBeenCalledTimes(0);

    // Calendar read recovers; Learner B books 13:00 on the same day (limit=1) and succeeds.
    failBusy = false;
    const reqB = await submitBooking(
      tokenB,
      { action: 'book', key: randomUUID(), startsAt: day1_13 },
      provider,
    );
    expect(reqB.state).toBe('pending');
    await dispatchCalendarWork(provider, 4);
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(
      (await q('SELECT id FROM student_lessons WHERE workspace_id=$1', [workspace])).rowCount,
    ).toBe(1);
    expect(await notices()).toEqual(['booked']);

    // Owner retry and adopt of unwritten op A must fail closed with slot_unavailable (no cap bypass).
    await expect(retryCalendarOperation(workspace, owner, opAId)).rejects.toMatchObject({
      code: 'slot_unavailable',
    });
    const reviewedA = await reviewCalendarOperation(workspace, owner, opAId);
    await expect(
      adoptCalendarOperation(workspace, owner, opAId, reviewedA.requestHash),
    ).rejects.toMatchObject({ code: 'slot_unavailable' });
    expect((await opFor(opAId)).state).toBe('needs_review');
    expect(f.insert).toHaveBeenCalledTimes(1);

    // Same-day move retry with limit=1 must exclude own lesson + own op and succeed.
    const lessonB = (await bookingView(tokenB, undefined, provider)).lessons[0]!;
    const reqSameDayMove = await submitBooking(
      tokenB,
      {
        action: 'move',
        key: randomUUID(),
        lessonId: lessonB.id,
        expectedStartsAt: lessonB.startsAt,
        startsAt: day1_15,
      },
      provider,
    );
    const sameDayMoveOpId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqSameDayMove.id])
    ).rows[0].operation_id as string;
    failBusy = true;
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(sameDayMoveOpId)).state).toBe('needs_review');
    expect((await opFor(sameDayMoveOpId)).write_attempted_at).toBeNull();
    failBusy = false;
    await retryCalendarOperation(workspace, owner, sameDayMoveOpId);
    await dispatchCalendarWork(provider, 4);
    expect((await opFor(sameDayMoveOpId)).state).toBe('succeeded');
    expect(move).toHaveBeenCalledTimes(1);

    // Cross-day move retry into a day that later filled up must reject with slot_unavailable.
    const movedLessonB = (await bookingView(tokenB, undefined, provider)).lessons[0]!;
    const reqCrossDayMove = await submitBooking(
      tokenB,
      {
        action: 'move',
        key: randomUUID(),
        lessonId: movedLessonB.id,
        expectedStartsAt: movedLessonB.startsAt,
        startsAt: day2_13,
      },
      provider,
    );
    const crossDayMoveOpId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqCrossDayMove.id])
    ).rows[0].operation_id as string;
    failBusy = true;
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(crossDayMoveOpId)).state).toBe('needs_review');
    failBusy = false;

    // Learner A takes day 2 (limit=1), blocking B's cross-day move retry.
    const reqADay2 = await submitBooking(
      tokenA,
      { action: 'book', key: randomUUID(), startsAt: day2_09 },
      provider,
    );
    await dispatchCalendarWork(provider, 4);
    expect(reqADay2.state).toBe('pending');
    expect(f.insert).toHaveBeenCalledTimes(2);
    await expect(retryCalendarOperation(workspace, owner, crossDayMoveOpId)).rejects.toMatchObject({
      code: 'slot_unavailable',
    });

    // Once day 1 frees up (cancel B's lesson), retrying A's unwritten op excludes itself and succeeds.
    await submitBooking(
      tokenB,
      {
        action: 'cancel',
        key: randomUUID(),
        lessonId: movedLessonB.id,
        expectedStartsAt: movedLessonB.startsAt,
      },
      provider,
    );
    await dispatchCalendarWork(provider, 4);
    await retryCalendarOperation(workspace, owner, opAId);
    await dispatchCalendarWork(provider, 4);
    expect((await opFor(opAId)).state).toBe('succeeded');
    expect(f.insert).toHaveBeenCalledTimes(3);

    // GET-first recovery remains allowed when write_attempted_at IS NOT NULL (even on a full day),
    // while a write that never landed on Google Calendar still fails closed before a second insert.
    const day3_09 = '2030-01-09T02:00:00.000Z';
    const day3_13 = '2030-01-09T06:00:00.000Z';
    const reqLost = await submitBooking(
      tokenA,
      { action: 'book', key: randomUUID(), startsAt: day3_09 },
      provider,
    );
    const opLostId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqLost.id])
    ).rows[0].operation_id as string;
    f.insert.mockImplementationOnce(async (_c, _g, event) => {
      // Simulate lost reply where provider event exists with mismatched boundary -> needs_review.
      const created = confirmed(event, {
        end: { dateTime: new Date(Date.parse(day3_09) + 30 * 60000).toISOString() },
      });
      f.events.set(created.id, created);
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(provider, 1);
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [opLostId]);
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(opLostId)).state).toBe('needs_review');
    expect((await opFor(opLostId)).write_attempted_at).not.toBeNull();

    // Fix the provider event boundary and add another local lesson on day 3 so limit=1 is full;
    // retry must still recover via GET without a second insert.
    const lostEventId = (await opFor(opLostId)).provider_event_id!;
    const lostEvent = f.events.get(lostEventId)!;
    f.events.set(lostEventId, {
      ...lostEvent,
      end: { dateTime: new Date(Date.parse(day3_09) + 50 * 60000).toISOString() },
    });
    await q(
      `INSERT INTO student_lessons(id,student_id,workspace_id,starts_at,timezone,duration_minutes,status,consumes_credit,planned_charge)
       VALUES($1,$2,$3,$4,'Asia/Bangkok',50,'scheduled',false,true)`,
      [randomUUID(), studentB, workspace, day3_13],
    );
    const insertsBeforeRecovery = f.insert.mock.calls.length;
    await retryCalendarOperation(workspace, owner, opLostId);
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(opLostId)).state).toBe('succeeded');
    expect(f.insert).toHaveBeenCalledTimes(insertsBeforeRecovery);

    // If write_attempted_at IS NOT NULL but provider.get returns null (write never landed) on a full day,
    // the pre-write admission gate blocks a new insert with slot_unavailable.
    const day4_09 = '2030-01-10T02:00:00.000Z';
    const day4_13 = '2030-01-10T06:00:00.000Z';
    const reqNeverLanded = await submitBooking(
      tokenA,
      { action: 'book', key: randomUUID(), startsAt: day4_09 },
      provider,
    );
    const opNeverLandedId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqNeverLanded.id])
    ).rows[0].operation_id as string;
    f.insert.mockImplementationOnce(async () => {
      throw new GoogleCalendarError('provider_unavailable', false);
    });
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(opNeverLandedId)).state).toBe('needs_review');
    expect((await opFor(opNeverLandedId)).write_attempted_at).not.toBeNull();
    await q(
      `INSERT INTO student_lessons(id,student_id,workspace_id,starts_at,timezone,duration_minutes,status,consumes_credit,planned_charge)
       VALUES($1,$2,$3,$4,'Asia/Bangkok',50,'scheduled',false,true)`,
      [randomUUID(), studentB, workspace, day4_13],
    );
    const insertsBeforeBlockedRetry = f.insert.mock.calls.length;
    await retryCalendarOperation(workspace, owner, opNeverLandedId);
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(opNeverLandedId)).state).toBe('needs_review');
    expect((await opFor(opNeverLandedId)).error_code).toBe('slot_unavailable');
    expect(f.insert).toHaveBeenCalledTimes(insertsBeforeBlockedRetry);
  });

  async function bookingWorld(limit: number) {
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2030-01-06T00:00:00Z');
    const second = randomUUID();
    await q("INSERT INTO students(id,student,workspace_id) VALUES($1,'Learner B',$2)", [
      second,
      workspace,
    ]);
    const login = async (id: string) => {
      const token = portalToken();
      const email = `${id}@example.test`;
      await q(
        'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled,schedule_notifications) VALUES($1,$2,$3,true,true)',
        [id, workspace, email],
      );
      await portalStore.startSession({ subject: id, email, googleControlsMailbox: true }, token);
      return token;
    };
    const a = await login(student);
    const b = await login(second);
    const weekly = Array.from({ length: 7 }, (_, weekday) => ({
      weekday,
      start: '09:00',
      end: '17:00',
    }));
    await q('INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3)', [
      workspace,
      owner,
      { ...defaultRules, limit, horizon: 21, weekly },
    ]);
    const f = providerFixture();
    const move = vi.fn(
      async (_c: string, _g: string, id: string, _v: string, patch: Record<string, unknown>) => {
        const updated = confirmed({ ...f.events.get(id), ...patch }, { etag: 'v2' });
        f.events.set(id, updated);
        return updated;
      },
    );
    const provider: CalendarProvider = {
      ...f.provider,
      move,
      busyEvents: async () => ({ items: [...f.events.values()] }),
    };
    const operationId = async (requestId: string): Promise<string> =>
      (await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [requestId])).rows[0]
        .operation_id;
    const book = async (token: string, startsAt: string) =>
      operationId(
        (await submitBooking(token, { action: 'book', key: randomUUID(), startsAt }, provider)).id,
      );
    const moveOwnLesson = async (token: string, startsAt: string) => {
      const lesson = (await bookingView(token, undefined, provider)).lessons[0]!;
      const action = {
        action: 'move' as const,
        key: randomUUID(),
        lessonId: lesson.id,
        expectedStartsAt: lesson.startsAt,
        startsAt,
      };
      return operationId((await submitBooking(token, action, provider)).id);
    };
    const slots = async (token: string) => (await bookingView(token, undefined, provider)).slots;
    const creditEvents = async () =>
      (
        await q('SELECT 1 FROM student_credit_events WHERE student_id=ANY($1::uuid[])', [
          [student, second],
        ])
      ).rowCount;
    return { f, move, provider, a, b, book, moveOwnLesson, slots, creditEvents };
  }
  const at = (day: number, hour: number) =>
    new Date(Date.UTC(2030, 0, day, hour - 7)).toISOString();

  it('counts a lesson and its pending same-day move once while blocking both times', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    const w = await bookingWorld(2);
    await w.book(w.a, at(7, 9));
    await dispatchCalendarWork(w.provider, 8);
    const moveId = await w.moveOwnLesson(w.a, at(7, 15));
    const offered = await w.slots(w.b);
    expect(offered).toContain(at(7, 13));
    expect(offered).not.toContain(at(7, 9));
    expect(offered).not.toContain(at(7, 15));
    const bookId = await w.book(w.b, at(7, 13));
    // The worker writes the create first, with the move still pending.
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(bookId)).state).toBe('succeeded');
    expect((await opFor(moveId)).state).toBe('succeeded');
    expect(w.f.insert).toHaveBeenCalledTimes(2);
    expect(w.move).toHaveBeenCalledTimes(1);
    expect(await w.creditEvents()).toBe(0);
  });

  it('holds capacity on both days of a pending cross-day move', async ({ onTestFinished }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    const w = await bookingWorld(1);
    await w.book(w.a, at(7, 9));
    await dispatchCalendarWork(w.provider, 8);
    const moveId = await w.moveOwnLesson(w.a, at(8, 15));
    const offered = await w.slots(w.b);
    expect(offered).not.toContain(at(7, 13));
    expect(offered).not.toContain(at(8, 13));
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(moveId)).state).toBe('succeeded');
    const after = await w.slots(w.b);
    expect(after).toContain(at(7, 13));
    expect(after).not.toContain(at(8, 13));
  });

  it('counts a projected move with a lost reply once and recovers it by GET', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    const w = await bookingWorld(2);
    await w.book(w.a, at(7, 9));
    await dispatchCalendarWork(w.provider, 8);
    const moveId = await w.moveOwnLesson(w.a, at(7, 15));
    w.move.mockImplementationOnce(async (_c, _g, id, _v, patch) => {
      w.f.events.set(id, confirmed({ ...w.f.events.get(id), ...patch }, { etag: 'v2' }));
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(w.provider, 1);
    await q(
      'UPDATE calendar_schedule_bindings SET next_projection_at=now() WHERE workspace_id=$1',
      [workspace],
    );
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(moveId)).state).toBe('retry_wait');
    expect((await bookingView(w.a, undefined, w.provider)).lessons).toEqual([]);
    expect(await w.slots(w.b)).toContain(at(7, 13));
    const bookId = await w.book(w.b, at(7, 13));
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(bookId)).state).toBe('succeeded');
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [moveId]);
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(moveId)).state).toBe('succeeded');
    expect(w.move).toHaveBeenCalledTimes(1);
    expect(w.f.insert).toHaveBeenCalledTimes(2);
    expect(await w.creditEvents()).toBe(0);
  });

  it('releases a teacher series or learner move only when its first write was definitely rejected', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    const w = await bookingWorld(8);
    const rejected = () => new GoogleCalendarError('invalid_request', false, true);
    const series = async (key: string, localTime: string) =>
      (
        await createCalendarSetup(workspace, student, member, key, {
          title: 'Series',
          timezone: 'Asia/Bangkok',
          sendInvitation: false,
          slots: [
            {
              kind: 'weekly',
              weekday: 1,
              startDate: '2030-01-07',
              localTime,
              durationMinutes: 50,
            },
          ],
        })
      ).operations[0]!.id;

    const refused = await series('refused', '11:00');
    w.f.insert.mockImplementationOnce(async () => {
      throw rejected();
    });
    await dispatchCalendarWork(w.provider, 1);
    const closed = {
      state: 'needs_review',
      error_code: 'write_rejected',
      write_attempted_at: null,
    };
    expect(await opFor(refused)).toMatchObject(closed);
    // The same immutable request can neither be retried nor adopted, so it never reserves again.
    await expect(retryCalendarOperation(workspace, member, refused)).rejects.toMatchObject({
      code: 'operation_not_retryable',
    });
    const review = await reviewCalendarOperation(workspace, owner, refused);
    await expect(
      adoptCalendarOperation(workspace, owner, refused, review.requestHash),
    ).rejects.toMatchObject({ code: 'operation_not_retryable' });
    expect(await opFor(refused)).toMatchObject({ ...closed, adopted_by: null });
    expect(await w.slots(w.b)).toEqual(expect.arrayContaining([at(7, 11), at(21, 11)]));

    // A corrected setup is a new request and warns about whoever took the time meanwhile.
    await w.book(w.b, at(14, 11));
    await expect(series('corrected', '11:00')).rejects.toMatchObject({
      code: 'learner_booking_conflict',
    });
    await dispatchCalendarWork(w.provider, 8);

    // An earlier unanswered attempt keeps protection, even if a later one is refused.
    const unknown = await series('unknown', '12:00');
    w.f.insert.mockImplementationOnce(async () => {
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(w.provider, 1);
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [unknown]);
    w.f.insert.mockImplementationOnce(async () => {
      throw rejected();
    });
    await dispatchCalendarWork(w.provider, 1);
    expect((await opFor(unknown)).state).toBe('needs_review');
    expect((await opFor(unknown)).write_attempted_at).not.toBeNull();
    expect(await w.slots(w.b)).not.toContain(at(21, 12));

    // So does an error that does not prove the write was refused.
    const vague = await series('vague', '14:00');
    w.f.insert.mockImplementationOnce(async () => {
      throw new GoogleCalendarError('invalid_request');
    });
    await dispatchCalendarWork(w.provider, 1);
    expect((await opFor(vague)).write_attempted_at).not.toBeNull();
    expect(await w.slots(w.b)).not.toContain(at(21, 14));

    // A landed write with a lost reply is read back, never inserted again.
    const landed = await series('landed', '16:00');
    w.f.insert.mockImplementationOnce(async (_c, _g, event) => {
      w.f.events.set(String(event.id), confirmed(event));
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(w.provider, 1);
    const inserts = w.f.insert.mock.calls.length;
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [landed]);
    await dispatchCalendarWork(w.provider, 1);
    expect((await opFor(landed)).state).toBe('succeeded');
    expect(w.f.insert).toHaveBeenCalledTimes(inserts);

    await w.book(w.a, at(8, 9));
    await dispatchCalendarWork(w.provider, 8);
    const moveId = await w.moveOwnLesson(w.a, at(8, 15));
    w.move.mockImplementationOnce(async () => {
      throw rejected();
    });
    await dispatchCalendarWork(w.provider, 8);
    expect(await opFor(moveId)).toMatchObject({
      state: 'needs_review',
      error_code: 'write_rejected',
      write_attempted_at: null,
    });
    await expect(retryCalendarOperation(workspace, owner, moveId)).rejects.toMatchObject({
      code: 'operation_not_retryable',
    });
    const offered = await w.slots(w.b);
    expect(offered).toContain(at(8, 15));
    expect(offered).not.toContain(at(8, 9));
    expect(w.move).toHaveBeenCalledTimes(1);

    // The learner's refused booking and move are dismissed, then asked for afresh.
    w.f.insert.mockImplementationOnce(async () => {
      throw rejected();
    });
    const bookId = await w.book(w.b, at(9, 9));
    await dispatchCalendarWork(w.provider, 8);
    const { requests } = await readLearnerRequests(workspace, owner);
    for (const operationId of [moveId, bookId]) {
      const request = requests.find((item) => item.operationId === operationId)!;
      expect(request).toMatchObject({
        errorCode: 'write_rejected',
        canDismiss: true,
        canRetry: false,
      });
      await dismissLearnerRequest(workspace, owner, request.id);
    }
    expect((await readLearnerRequests(workspace, owner)).requests).toEqual([]);
    const freshMove = await w.moveOwnLesson(w.a, at(8, 15));
    const freshBook = await w.book(w.b, at(9, 9));
    await dispatchCalendarWork(w.provider, 8);
    expect((await opFor(freshMove)).state).toBe('succeeded');
    expect((await opFor(freshBook)).state).toBe('succeeded');

    // A stored generic 400 is not proof of an unwritten rejection and keeps its retry.
    await q("UPDATE calendar_operations SET error_code='invalid_request' WHERE id=$1", [unknown]);
    await retryCalendarOperation(workspace, member, unknown);
    expect((await opFor(unknown)).state).toBe('pending');
    expect(await w.creditEvents()).toBe(0);
  });

  it('blocks later weekly teacher series occurrences and yields on simultaneous teacher-learner claim', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_NOTICES_ENABLED', 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2030-01-06T00:00:00Z');

    const learnerId = randomUUID();
    await q("INSERT INTO students(id,student,workspace_id) VALUES($1,'Portal learner',$2)", [
      learnerId,
      workspace,
    ]);
    const token = portalToken();
    const email = `${learnerId}@example.test`;
    await q(
      'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled,schedule_notifications) VALUES($1,$2,$3,true,true)',
      [learnerId, workspace, email],
    );
    await portalStore.startSession(
      { subject: learnerId, email, googleControlsMailbox: true },
      token,
    );
    const rules = {
      ...defaultRules,
      limit: 2,
      horizon: 21,
      weekly: [{ weekday: 1, start: '09:00', end: '17:00' }],
    };
    await q('INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3)', [
      workspace,
      owner,
      rules,
    ]);

    const f = providerFixture();
    const provider: CalendarProvider = {
      ...f.provider,
      busyEvents: async () => ({ items: [...f.events.values()] }),
    };

    // Teacher queues weekly Monday 11:00 covering T (Jan 7) and T+7 (Jan 14), ending before T+14 (Jan 21).
    const setup = await createCalendarSetup(workspace, student, member, 'teacher-weekly-t7', {
      title: 'Weekly lesson',
      timezone: 'Asia/Bangkok',
      sendInvitation: false,
      slots: [
        {
          kind: 'weekly',
          weekday: 1,
          startDate: '2030-01-07',
          endDate: '2030-01-14',
          localTime: '11:00',
          durationMinutes: 50,
        },
      ],
    });
    const teacherOpId = setup.operations[0]!.id;
    const t0 = '2030-01-07T04:00:00.000Z';
    const t7 = '2030-01-14T04:00:00.000Z';
    const t7OtherHour = '2030-01-14T06:00:00.000Z';
    const t14 = '2030-01-21T04:00:00.000Z';

    // 1. While teacher create is pending, T and T+7 are blocked while T+14 (after UNTIL) stays open.
    const viewPending = await bookingView(token, undefined, provider);
    expect(viewPending.slots).not.toContain(t0);
    expect(viewPending.slots).not.toContain(t7);
    expect(viewPending.slots).toContain(t14);
    await expect(
      submitBooking(token, { action: 'book', key: randomUUID(), startsAt: t7 }, provider),
    ).rejects.toMatchObject({ code: 'slot_unavailable' });

    // 2. While teacher create is needs_review with write_attempted_at set, T+7 remains blocked.
    await q(
      "UPDATE calendar_operations SET state='needs_review',write_attempted_at=now() WHERE id=$1",
      [teacherOpId],
    );
    expect((await bookingView(token, undefined, provider)).slots).not.toContain(t7);

    // 3. After teacher create succeeds but BEFORE refresh projects the series (projected_until IS NULL),
    // T+7 remains blocked and counts toward the daily cap on T+7.
    await q("UPDATE calendar_operations SET state='pending',write_attempted_at=NULL WHERE id=$1", [
      teacherOpId,
    ]);
    await dispatchCalendarWork(provider, 1);
    expect((await opFor(teacherOpId)).state).toBe('succeeded');
    expect(
      (
        await q(
          'SELECT projected_until FROM calendar_schedule_bindings WHERE setup_operation_id=$1',
          [teacherOpId],
        )
      ).rows[0],
    ).toEqual({ projected_until: null });
    expect((await bookingView(token, undefined, provider)).slots).not.toContain(t7);
    expect((await bookingView(token, undefined, provider)).slots).toContain(t14);

    // With limit=1, the unprojected T+7 occurrence also enforces the daily cap for other hours on Jan 14.
    await q('UPDATE portal_booking_rules SET rules=$1 WHERE workspace_id=$2', [
      { ...rules, limit: 1 },
      workspace,
    ]);
    const cappedView = await bookingView(token, undefined, provider);
    expect(cappedView.slots).not.toContain(t7OtherHour);
    expect(cappedView.slots).toContain(t14);

    // 4. Warn-and-allow explicitly when teacher setup overlaps an in-flight or confirmed learner booking,
    // rejecting stale/superseded confirmations and never canceling/moving/charging the learner booking.
    await q('UPDATE portal_booking_rules SET rules=$1 WHERE workspace_id=$2', [rules, workspace]);
    await q("DELETE FROM calendar_operations WHERE workspace_id=$1 AND kind='refresh'", [
      workspace,
    ]);
    const learnerReq = await submitBooking(
      token,
      { action: 'book', key: randomUUID(), startsAt: t14 },
      provider,
    );
    const learnerOpId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [learnerReq.id])
    ).rows[0].operation_id as string;
    const t14Afternoon = '2030-01-21T08:00:00.000Z';
    const teacherOverlapInput = {
      title: 'Competing weekly lesson',
      timezone: 'Asia/Bangkok',
      sendInvitation: false,
      slots: [
        {
          kind: 'weekly' as const,
          weekday: 1,
          startDate: '2030-01-14',
          endDate: '2030-01-21',
          localTime: '11:00',
          durationMinutes: 50,
        },
        {
          kind: 'one_off' as const,
          startDate: '2030-01-21',
          localTime: '15:00',
          durationMinutes: 50,
        },
      ],
    };

    // Unconfirmed teacher setup must not silently create an overlap.
    type Refused = {
      code?: string;
      status?: number;
      details?: { confirmationToken: string; conflicts: Array<Record<string, unknown>> };
    };
    const refusalOf = (work: Promise<unknown>) =>
      work.then(
        () => null,
        (error) => error as Refused,
      );
    const firstConflict = await refusalOf(
      createCalendarSetup(workspace, student, member, 'teacher-overlap-1', teacherOverlapInput),
    );
    expect(firstConflict?.code).toBe('learner_booking_conflict');
    expect(firstConflict?.status).toBe(409);
    expect(firstConflict?.details?.conflicts).toHaveLength(1);
    expect(firstConflict?.details?.conflicts[0]).toMatchObject({
      slotIndex: 0,
      bookingKind: 'in_flight',
      bookingStartsAt: t14,
      studentName: 'Portal learner',
    });
    expect(
      (
        await q(
          "SELECT 1 FROM calendar_operations WHERE workspace_id=$1 AND idempotency_key='teacher-overlap-1'",
          [workspace],
        )
      ).rowCount,
    ).toBe(0);

    // A second learner booking appears between check and confirm -> replaying the first token must fail.
    const learnerReq2 = await submitBooking(
      token,
      { action: 'book', key: randomUUID(), startsAt: t14Afternoon },
      provider,
    );
    const learnerOp2Id = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [learnerReq2.id])
    ).rows[0].operation_id as string;
    const secondConflict = await refusalOf(
      createCalendarSetup(workspace, student, member, 'teacher-overlap-2', {
        ...teacherOverlapInput,
        overlapConfirmation: firstConflict!.details!.confirmationToken,
      }),
    );
    expect(secondConflict?.code).toBe('learner_booking_conflict');
    expect(secondConflict?.details?.conflicts).toHaveLength(2);
    expect(secondConflict?.details?.confirmationToken).not.toBe(
      firstConflict!.details!.confirmationToken,
    );

    // Confirming with the fresh token creates the setup; replaying the same key returns it idempotently.
    const confirmedSetup = await createCalendarSetup(
      workspace,
      student,
      member,
      'teacher-overlap-3',
      {
        ...teacherOverlapInput,
        overlapConfirmation: secondConflict!.details!.confirmationToken,
      },
    );
    expect(confirmedSetup.operations).toHaveLength(2);
    expect(
      await createCalendarSetup(workspace, student, member, 'teacher-overlap-3', {
        ...teacherOverlapInput,
        overlapConfirmation: secondConflict!.details!.confirmationToken,
      }),
    ).toEqual(confirmedSetup);

    // Both teacher operations AND the learner's existing bookings succeed cleanly (never canceled/charged).
    await dispatchCalendarWork(provider, 8);
    expect((await opFor(learnerOpId)).state).toBe('succeeded');
    expect((await opFor(learnerOp2Id)).state).toBe('succeeded');
    expect((await opFor(confirmedSetup.operations[0]!.id)).state).toBe('succeeded');
    expect((await opFor(confirmedSetup.operations[1]!.id)).state).toBe('succeeded');
    expect((await notices()).filter((kind) => kind === 'booked')).toHaveLength(2);
    expect(
      (
        await q(
          "SELECT id FROM student_lessons WHERE workspace_id=$1 AND student_id=$2 AND status='scheduled' AND NOT consumes_credit",
          [workspace, learnerId],
        )
      ).rowCount,
    ).toBe(2);

    // Confirmed learner booking also triggers warning on a fresh overlapping teacher setup.
    await expect(
      createCalendarSetup(workspace, student, member, 'teacher-confirmed-conflict', {
        title: 'One-off overlapping confirmed booking',
        timezone: 'Asia/Bangkok',
        sendInvitation: false,
        slots: [
          {
            kind: 'one_off',
            startDate: '2030-01-21',
            localTime: '11:00',
            durationMinutes: 50,
          },
        ],
      }),
    ).rejects.toMatchObject({
      code: 'learner_booking_conflict',
      status: 409,
      details: {
        conflicts: [
          expect.objectContaining({
            slotIndex: 0,
            bookingKind: 'confirmed',
            bookingStartsAt: t14,
            studentName: 'Portal learner',
          }),
        ],
      },
    });
  });

  it('uses civil 30-minute increments for new bookings while enforcing buffers and reconciling already-accepted old-grid requests', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });
    vi.stubEnv('STUDENT_PORTAL_ENABLED', 'true');
    vi.stubEnv('STUDENT_BOOKING_ENABLED', 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime('2030-01-08T17:00:00Z'); // Wed 2030-01-09 00:00 Asia/Ho_Chi_Minh

    await q(
      "UPDATE workspace_business_settings SET timezone='Asia/Ho_Chi_Minh' WHERE workspace_id=$1",
      [workspace],
    );
    await q(
      "UPDATE workspace_calendar_connections SET calendar_timezone='Asia/Ho_Chi_Minh' WHERE id=$1",
      [connection],
    );
    const learnerB = randomUUID();
    await q("INSERT INTO students(id,student,workspace_id) VALUES($1,'Learner B',$2)", [
      learnerB,
      workspace,
    ]);
    const login = async (id: string) => {
      const token = portalToken();
      const email = `${id}@example.test`;
      const row = await q(
        'INSERT INTO student_portal_enrollments(student_id,workspace_id,email,booking_enabled) VALUES($1,$2,$3,true) RETURNING id',
        [id, workspace, email],
      );
      await portalStore.startSession({ subject: id, email, googleControlsMailbox: true }, token);
      return { token, enrollmentId: row.rows[0].id as string };
    };
    const learnerA = await login(student);
    const learnerBAuth = await login(learnerB);
    const policyRow = await q(
      'INSERT INTO portal_booking_rules(workspace_id,approved_by,rules) VALUES($1,$2,$3) RETURNING version',
      [
        workspace,
        owner,
        {
          ...defaultRules,
          duration: 50,
          buffer: 10,
          limit: 8,
          horizon: 14,
          notice: 12,
          move: 12,
          cancel: 12,
          weekly: [{ weekday: 3, start: '16:10', end: '21:00' }],
        },
      ],
    );
    const policyVersion = policyRow.rows[0].version as string;

    const f = providerFixture();
    const move = vi.fn(
      async (_c: string, _g: string, id: string, _v: string, patch: Record<string, unknown>) => {
        const updated = confirmed({ ...f.events.get(id), ...patch }, { etag: 'v2' });
        f.events.set(id, updated);
        return updated;
      },
    );
    const provider: CalendarProvider = {
      ...f.provider,
      move,
      busyEvents: async () => ({ items: [...f.events.values()] }),
    };

    const wed = (hh: number, mm: number, day = 9) =>
      new Date(Date.UTC(2030, 0, day, hh - 7, mm)).toISOString();
    const wedSlots = (slots: string[]) => slots.filter((s) => s.startsWith('2030-01-09T'));

    // Empty Wed 16:10-21:00 offers civil :00/:30 grid from 16:30 through 20:00.
    expect(wedSlots((await bookingView(learnerA.token, undefined, provider)).slots)).toEqual([
      wed(16, 30),
      wed(17, 0),
      wed(17, 30),
      wed(18, 0),
      wed(18, 30),
      wed(19, 0),
      wed(19, 30),
      wed(20, 0),
    ]);

    // Fresh off-grid booking at 17:10 is rejected outside policy.
    await expect(
      submitBooking(
        learnerA.token,
        { action: 'book', key: randomUUID(), startsAt: wed(17, 10) },
        provider,
      ),
    ).rejects.toMatchObject({ code: 'slot_unavailable' });

    // Simulate an already-accepted pre-upgrade pending booking on the old 17:10 grid.
    const legacyAction = {
      action: 'book' as const,
      key: randomUUID(),
      startsAt: wed(17, 10),
    };
    const legacySetup = await createCalendarSetup(
      workspace,
      student,
      owner,
      `portal:${learnerA.enrollmentId}:${legacyAction.key}`,
      {
        title: 'English lesson',
        timezone: 'Asia/Ho_Chi_Minh',
        sendInvitation: false,
        slots: [
          {
            kind: 'one_off',
            startDate: '2030-01-09',
            localTime: '17:10',
            durationMinutes: 50,
          },
        ],
      },
    );
    const legacyOpId = legacySetup.operations[0]!.id;
    await q(
      `INSERT INTO portal_booking_requests(enrollment_id,request_key,payload_hash,action,starts_at,duration_minutes,operation_id,policy_version)
       VALUES($1,$2,$3,'book',$4,50,$5,$6)`,
      [
        learnerA.enrollmentId,
        legacyAction.key,
        hashCalendarRequest(legacyAction),
        wed(17, 10),
        legacyOpId,
        policyVersion,
      ],
    );
    // Idempotent replay of the already-accepted old-grid booking remains valid.
    expect((await submitBooking(learnerA.token, legacyAction, provider)).state).toBe('pending');

    // Pending 17:10-18:00 + 10m buffer excludes 16:30..18:00 and leaves 18:30..20:00 open.
    expect(wedSlots((await bookingView(learnerBAuth.token, undefined, provider)).slots)).toEqual([
      wed(18, 30),
      wed(19, 0),
      wed(19, 30),
      wed(20, 0),
    ]);
    await expect(
      submitBooking(
        learnerBAuth.token,
        { action: 'book', key: randomUUID(), startsAt: wed(18, 0) },
        provider,
      ),
    ).rejects.toMatchObject({ code: 'slot_unavailable' });
    const reqB = await submitBooking(
      learnerBAuth.token,
      { action: 'book', key: randomUUID(), startsAt: wed(18, 30) },
      provider,
    );
    expect(reqB.state).toBe('pending');
    const opBId = (
      await q('SELECT operation_id FROM portal_booking_requests WHERE id=$1', [reqB.id])
    ).rows[0].operation_id as string;

    // Worker dispatches both the legacy 17:10 booking and the new 18:30 booking without drift.
    await dispatchCalendarWork(provider, 8);
    expect((await opFor(legacyOpId)).state).toBe('succeeded');
    expect((await opFor(opBId)).state).toBe('succeeded');
    expect((await submitBooking(learnerA.token, legacyAction, provider)).state).toBe('succeeded');

    // Moving learner A's confirmed 17:10 lesson omits its own event/row so 17:00 is available,
    // while learner B's 18:30-19:20 lesson + 10m buffer still blocks 18:00..19:00.
    const [lessonA] = (await bookingView(learnerA.token, undefined, provider)).lessons;
    expect(lessonA?.startsAt).toBe(wed(17, 10));
    expect(wedSlots((await bookingView(learnerA.token, lessonA!.id, provider)).slots)).toEqual([
      wed(16, 30),
      wed(17, 0),
      wed(17, 30),
      wed(19, 30),
      wed(20, 0),
    ]);
    await expect(
      submitBooking(
        learnerA.token,
        {
          action: 'move',
          key: randomUUID(),
          lessonId: lessonA!.id,
          expectedStartsAt: lessonA!.startsAt,
          startsAt: wed(18, 0),
        },
        provider,
      ),
    ).rejects.toMatchObject({ code: 'slot_unavailable' });
    const moveReq = await submitBooking(
      learnerA.token,
      {
        action: 'move',
        key: randomUUID(),
        lessonId: lessonA!.id,
        expectedStartsAt: lessonA!.startsAt,
        startsAt: wed(17, 0),
      },
      provider,
    );
    expect(moveReq.state).toBe('pending');
    await dispatchCalendarWork(provider, 8);
    expect((await bookingView(learnerA.token, undefined, provider)).lessons[0]?.startsAt).toBe(
      wed(17, 0),
    );

    // Concurrent overlapping claims on adjacent 30m grid slots (17:00 vs 17:30 on Jan 16) admit only one.
    const overlapRace = await Promise.allSettled([
      submitBooking(
        learnerA.token,
        { action: 'book', key: randomUUID(), startsAt: wed(17, 0, 16) },
        provider,
      ),
      submitBooking(
        learnerBAuth.token,
        { action: 'book', key: randomUUID(), startsAt: wed(17, 30, 16) },
        provider,
      ),
    ]);
    expect(overlapRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = overlapRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'slot_unavailable' });
  });

  it('shows the frozen assignment title for a completed Calendar lesson', async ({
    onTestFinished,
  }) => {
    const directory = await mkdtemp(join(tmpdir(), 'esl-calendar-assignment-title-'));
    onTestFinished(async () => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    });
    vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', directory);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-08T06:00:00Z'));

    const calendarTitle = 'Weekly lesson appointment';
    const assignmentTitle = 'Making and changing travel plans';
    await project(await bindingFixture(), occurrence('instance', { summary: calendarTitle }));
    const lessonId = (
      await q('SELECT lesson_id FROM calendar_lesson_bindings WHERE connection_id=$1', [connection])
    ).rows[0].lesson_id;
    expect(await getStudentLesson(workspace, student, lessonId)).toMatchObject({
      title: calendarTitle,
    });

    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const promptId = randomUUID();
    const draftId = randomUUID();
    const assignment = assignmentFixture();
    const { requestEnvelope } = promptPackageFixture();
    assignment.metadata.student = requestEnvelope.assignmentContext!.studentName;
    assignment.metadata.title = assignmentTitle;
    const storage = new FilesystemTranscriptionStorage(directory);
    const published = await storage.putDraft({
      draftId,
      text: serializeAssignmentV1(assignment),
      format: 'assignment_v1',
    });
    await q(
      `INSERT INTO recordings (id, source, student_id, bytes, status, audio_lifecycle)
       VALUES ($1, 'manual_transcript', $2, 12, 'transcribed', 'not_retained')`,
      [recordingId, student],
    );
    await q(
      `INSERT INTO transcripts (id, recording_id, storage_uri, stt_provider, mode, model)
       VALUES ($1, $2, 'local://transcripts/calendar-title.json', 'manual', 'timeline', 'manual')`,
      [transcriptId, recordingId],
    );
    await q(
      `INSERT INTO prompt_packages (id, recording_id, transcript_id, student_id, template_version, storage_uri, request_envelope)
       VALUES ($1, $2, $3, $4, 'assignment_v1', 'local://prompts/calendar-title.txt', $5)`,
      [promptId, recordingId, transcriptId, student, JSON.stringify(requestEnvelope)],
    );
    await q(
      `INSERT INTO jobs (id, state, student_id, lesson_id, prompt_package_id, draft_id, html_url, assignment_artifact, assignment_renderer_version)
       VALUES ($1, 'succeeded', $2, $3, $4, $5, 'https://example.test/homework', $6, 3)`,
      [
        randomUUID(),
        student,
        lessonId,
        promptId,
        draftId,
        JSON.stringify({
          format: 'assignment_v1',
          schemaVersion: 1,
          serializationVersion: 1,
          workingVersion: 1,
          storageUri: published.uri,
          contentHash: published.sha256,
        }),
      ],
    );

    const updated = await updateStudentLesson(
      workspace,
      student,
      lessonId,
      { status: 'completed' },
      member,
    );
    expect(updated.lessonWindows.recent.items[0]).toMatchObject({
      id: lessonId,
      title: assignmentTitle,
    });
    const schedule = await getStudentScheduleBillingSurface(workspace, student);
    expect(schedule?.lessonWindows.recent.items[0]).toMatchObject({
      id: lessonId,
      status: 'completed',
      title: assignmentTitle,
    });
    expect(await getStudentLesson(workspace, student, lessonId)).toMatchObject({
      title: assignmentTitle,
    });
    const business = await getBusinessScheduleSurface(workspace, {
      from: '2030-01-07',
      to: '2030-01-07',
    });
    expect(business.lessons[0]).toMatchObject({ id: lessonId, title: assignmentTitle });
    expect(
      (await q('SELECT title FROM student_lessons WHERE id=$1', [lessonId])).rows[0].title,
    ).toBe(calendarTitle);

    let titleReadAborted = false;
    const stalledRead = vi.spyOn(FilesystemTranscriptionStorage.prototype, 'getText');
    stalledRead.mockImplementationOnce(
      (_uri, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              titleReadAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
    );
    onTestFinished(() => {
      stalledRead.mockRestore();
    });
    const paid = await recordStudentPayment(
      workspace,
      student,
      { amountMinor: 1200, currency: 'USD' },
      member,
    );
    expect(titleReadAborted).toBe(true);
    expect(paid.payments).toMatchObject([{ amountMinor: 1200, currency: 'USD' }]);
    expect(paid.lessonWindows.recent.items[0]).toMatchObject({
      id: lessonId,
      title: calendarTitle,
    });
    expect(
      (await q('SELECT id FROM student_payment_records WHERE student_id=$1', [student])).rowCount,
    ).toBe(1);

    await storage.delete(published.uri);
    expect(await getStudentLesson(workspace, student, lessonId)).toMatchObject({
      title: calendarTitle,
    });
  });

  it('stores independent Monday/Friday series, scoped idempotency, optional invitations and rejects changed payloads', async () => {
    const setup = await createCalendarSetup(workspace, student, member, 'monday-friday', request);
    const retry = await createCalendarSetup(workspace, student, member, 'monday-friday', request);
    expect(retry).toEqual(setup);
    expect(setup.operations).toHaveLength(2);
    const children = (
      await q('SELECT * FROM calendar_operations WHERE parent_id=$1 ORDER BY slot_index', [
        setup.id,
      ])
    ).rows;
    expect(new Set(children.map((row) => row.provider_event_id)).size).toBe(2);
    expect(children.map((row) => row.request_payload.event.recurrence[0])).toEqual([
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'RRULE:FREQ=WEEKLY;BYDAY=FR',
    ]);
    expect(children[0].request_payload.event.attendees).toEqual([
      { email: 'controlled@example.test' },
    ]);
    expect(children[0].request_payload.event.guestsCanInviteOthers).toBe(false);
    expect(JSON.stringify(setup)).not.toContain('controlled@example.test');
    await expect(
      createCalendarSetup(workspace, student, member, 'monday-friday', {
        ...request,
        title: 'Changed',
      }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    const noInvite = await createCalendarSetup(workspace, student, member, 'opt-out', {
      ...request,
      sendInvitation: false,
      slots: [request.slots[0]!],
    });
    expect((await opFor(noInvite.operations[0]!.id)).request_payload.event).not.toHaveProperty(
      'attendees',
    );
    await q('UPDATE students SET email=NULL WHERE id=$1', [student]);
    const noEmail = await createCalendarSetup(workspace, student, member, 'no-email', {
      ...request,
      slots: [request.slots[0]!],
    });
    expect((await opFor(noEmail.operations[0]!.id)).request_payload.invite).toBe(false);
    const another = randomUUID();
    await q(
      "INSERT INTO students(id,student,workspace_id,email) VALUES($1,'Second synthetic learner',$2,'controlled@example.test')",
      [another, workspace],
    );
    expect(another).not.toBe(student);
  });
  it('rejects fresh stale forms but recovers the frozen accepted request after workspace clock changes', async () => {
    await q("UPDATE workspace_business_settings SET timezone='Asia/Saigon' WHERE workspace_id=$1", [
      workspace,
    ]);
    const accepted = { ...request, timezone: 'Asia/Saigon', slots: [request.slots[0]!] };
    await expect(
      createCalendarSetup(workspace, student, member, 'stale', request),
    ).rejects.toMatchObject({ code: 'workspace_timezone_changed' });
    expect(
      (
        await q(
          "SELECT 1 FROM calendar_operations WHERE workspace_id=$1 AND idempotency_key='stale'",
          [workspace],
        )
      ).rows,
    ).toHaveLength(0);
    const setup = await createCalendarSetup(workspace, student, member, 'frozen-zone', accepted);
    const before = await opFor(setup.operations[0]!.id);
    expect(before.request_payload.event).toMatchObject({
      start: { dateTime: '2030-01-07T04:00:00.000Z', timeZone: 'Asia/Ho_Chi_Minh' },
    });
    await q(
      "UPDATE workspace_business_settings SET timezone='America/New_York' WHERE workspace_id=$1",
      [workspace],
    );
    expect(await createCalendarSetup(workspace, student, member, 'frozen-zone', accepted)).toEqual(
      setup,
    );
    await expect(
      createCalendarSetup(workspace, student, member, 'frozen-zone', {
        ...accepted,
        timezone: 'America/New_York',
      }),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await retryCalendarOperation(workspace, member, before.id);
    const fixture = providerFixture();
    await processCalendarCreate(await claim(before.id), fixture.provider);
    await processCalendarCreate(await claim(before.id), fixture.provider);
    const after = await opFor(before.id);
    expect(after.provider_event_id).toBe(before.provider_event_id);
    expect(after.request_hash).toBe(before.request_hash);
    expect(after.request_payload).toEqual(before.request_payload);
    expect(fixture.insert).toHaveBeenCalledTimes(1);
    expect(fixture.insert.mock.calls[0]![3]).toBe(true);
  });
  it('uses provider Calendar metadata for a zone-less one-off without workspace retiming', async () => {
    const binding = await bindingFixture('one_off');
    await q(
      "UPDATE workspace_calendar_connections SET calendar_timezone='Europe/London' WHERE id=$1",
      [connection],
    );
    const event = {
      id: 'master',
      start: { dateTime: '2030-01-07T11:00:00+07:00' },
      end: { dateTime: '2030-01-07T12:00:00+07:00' },
      etag: 'zone-less-1',
    };
    await project(binding, event);
    const before = (
      await q('SELECT id,starts_at,timezone FROM student_lessons WHERE student_id=$1', [student])
    ).rows;
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({
      starts_at: new Date('2030-01-07T04:00:00Z'),
      timezone: 'Europe/London',
    });
    await q("UPDATE workspace_business_settings SET timezone='Asia/Tokyo' WHERE workspace_id=$1", [
      workspace,
    ]);
    await project(binding, { ...event, etag: 'zone-less-2' });
    expect(
      (await q('SELECT id,starts_at,timezone FROM student_lessons WHERE student_id=$1', [student]))
        .rows,
    ).toEqual(before);
  });
  it('rejects cross-workspace and viewer mutations without persisting setup children', async () => {
    const foreign = randomUUID();
    await q("INSERT INTO workspaces(id,name) VALUES($1,'Other')", [foreign]);
    await expect(
      createCalendarSetup(foreign, student, member, 'cross', request),
    ).rejects.toMatchObject({ code: 'calendar_permission_changed' });
    await q("UPDATE workspace_memberships SET role='viewer' WHERE workspace_id=$1 AND user_id=$2", [
      workspace,
      member,
    ]);
    await expect(
      createCalendarSetup(workspace, student, member, 'viewer', request),
    ).rejects.toMatchObject({ code: 'calendar_permission_changed' });
    await expect(getCalendarSchedulingStatus(workspace, member)).resolves.toMatchObject({
      connectionId: connection,
    });
    expect(
      (await q('SELECT id FROM calendar_operations WHERE workspace_id=$1', [workspace])).rowCount,
    ).toBe(0);
  });
  it('keeps a successful sibling when another series fails and recovers an accepted timeout by GET without reinvitation', async () => {
    const f = providerFixture();
    const setup = await createCalendarSetup(workspace, student, member, 'partial', request);
    f.insert.mockImplementationOnce(async (_c, _g, event) => {
      const created = confirmed(event);
      f.events.set(created.id, created);
      return created;
    });
    f.insert.mockImplementationOnce(async (_c, _g, event) => {
      const created = confirmed(event);
      f.events.set(created.id, created);
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(f.provider, 2);
    const first = await getCalendarSetup(workspace, owner, setup.id);
    expect(first.operations.map((op) => op.state).sort()).toEqual(['retry_wait', 'succeeded']);
    const failed = first.operations.find((op) => op.state === 'retry_wait')!;
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [failed.id]);
    await dispatchCalendarWork(f.provider, 1);
    const final = await getCalendarSetup(workspace, owner, setup.id);
    expect(final.operations.every((op) => op.state === 'succeeded')).toBe(true);
    expect(f.insert).toHaveBeenCalledTimes(2);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(
      (await q('SELECT id FROM calendar_schedule_bindings WHERE student_id=$1', [student]))
        .rowCount,
    ).toBe(2);
  });
  it('blocks a removed initiator new write, allows read-only recovery, and preserves event identity on explicit adoption', async () => {
    const f = providerFixture();
    const setup = await createCalendarSetup(workspace, student, member, 'role-loss', request);
    const attempted = await opFor(setup.operations[0]!.id);
    f.events.set(
      attempted.provider_event_id!,
      confirmed(attempted.request_payload.event as Record<string, unknown>),
    );
    await q('UPDATE calendar_operations SET write_attempted_at=now() WHERE id=$1', [attempted.id]);
    await q('DELETE FROM workspace_memberships WHERE workspace_id=$1 AND user_id=$2', [
      workspace,
      member,
    ]);
    await dispatchCalendarWork(f.provider, 2);
    const result = await getCalendarSetup(workspace, owner, setup.id);
    expect(result.operations[0]!.state).toBe('succeeded');
    expect(result.operations[1]!.state).toBe('needs_review');
    expect(f.insert).not.toHaveBeenCalled();
    expect(f.get).toHaveBeenCalledTimes(1);
    const blockedId = result.operations[1]!.id;
    const before = await opFor(blockedId);
    await expect(retryCalendarOperation(workspace, owner, blockedId)).rejects.toMatchObject({
      code: 'operation_adoption_required',
    });
    await expect(reviewCalendarOperation(workspace, member, blockedId)).rejects.toMatchObject({
      code: 'calendar_permission_changed',
    });
    const review = await reviewCalendarOperation(workspace, owner, blockedId);
    expect(review.invitationRecipient).toBe('controlled@example.test');
    await expect(
      adoptCalendarOperation(workspace, owner, blockedId, 'wrong-reviewed-hash'),
    ).rejects.toMatchObject({ code: 'operation_review_changed' });
    await adoptCalendarOperation(workspace, owner, blockedId, review.requestHash);
    await dispatchCalendarWork(f.provider, 1);
    const after = await opFor(blockedId);
    expect(after.state).toBe('succeeded');
    expect(after.provider_event_id).toBe(before.provider_event_id);
    expect(after.request_hash).toBe(before.request_hash);
    expect(after.adopted_by).toBe(owner);
  });
  it('fences authorizer loss and stale worker completion without losing uncertain provider success', async () => {
    const f = providerFixture();
    const setup = await createCalendarSetup(workspace, student, member, 'fence', request);
    const op = await claim(setup.operations[0]!.id);
    f.insert.mockImplementationOnce(async (_c, _g, event) => {
      const created = confirmed(event);
      f.events.set(created.id, created);
      await q(
        "UPDATE workspace_memberships SET role='viewer' WHERE workspace_id=$1 AND user_id=$2",
        [workspace, owner],
      );
      return created;
    });
    await expect(processCalendarCreate(op, f.provider)).rejects.toMatchObject({
      code: expect.stringMatching(/connection|permission/),
    });
    expect(
      (await q('SELECT id FROM calendar_schedule_bindings WHERE student_id=$1', [student]))
        .rowCount,
    ).toBe(0);
    expect((await opFor(op.id)).write_attempted_at).not.toBeNull();
    const c = (await q('SELECT * FROM workspace_calendar_connections WHERE id=$1', [connection]))
      .rows[0];
    expect(c.status).toBe('reconnect_required');
    expect(c.generation).toBe(2);
    await q("UPDATE workspace_memberships SET role='owner' WHERE workspace_id=$1 AND user_id=$2", [
      workspace,
      owner,
    ]);
    expect(
      (await q('SELECT status FROM workspace_calendar_connections WHERE id=$1', [connection]))
        .rows[0].status,
    ).toBe('reconnect_required');
  });
  it('serializes workers for a connection while a remote create is in flight', async () => {
    const f = providerFixture();
    await createCalendarSetup(workspace, student, member, 'workers', {
      ...request,
      slots: [request.slots[0]!],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    f.insert.mockImplementationOnce(async (_c, _g, event) => {
      entered();
      await gate;
      return confirmed(event);
    });
    const first = dispatchCalendarWork(f.provider, 1);
    await started;
    expect(await dispatchCalendarWork(f.provider, 1)).toBe(0);
    release();
    await first;
    expect(f.insert).toHaveBeenCalledTimes(1);
  });
  it('commits dirty work with each cursor page and preserves it on later failure; 410 resets only the cursor', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lesson = (
      await q('SELECT lesson_id FROM calendar_lesson_bindings WHERE schedule_binding_id=$1', [
        binding.id,
      ])
    ).rows[0].lesson_id;
    const op = await operationFixture('sync');
    f.changes.mockResolvedValueOnce({ items: [occurrence()], nextPageToken: 'page-2' });
    await processCalendarSync(op, f.provider);
    const c = (await q('SELECT * FROM workspace_calendar_connections WHERE id=$1', [connection]))
      .rows[0];
    expect(c.sync_page_token).toBe('page-2');
    expect(c.sync_token).toBeNull();
    expect(
      (
        await q(
          "SELECT id FROM calendar_operations WHERE kind='refresh' AND request_payload->>'bindingId'=$1",
          [binding.id],
        )
      ).rowCount,
    ).toBe(1);
    f.changes.mockRejectedValueOnce(new GoogleCalendarError('provider_unavailable', true));
    await expect(processCalendarSync(await claim(op.id), f.provider)).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    expect(
      (
        await q('SELECT sync_page_token FROM workspace_calendar_connections WHERE id=$1', [
          connection,
        ])
      ).rows[0].sync_page_token,
    ).toBe('page-2');
    await q("UPDATE workspace_calendar_connections SET sync_token='expired' WHERE id=$1", [
      connection,
    ]);
    f.changes.mockRejectedValueOnce(new GoogleCalendarError('cursor_expired'));
    await processCalendarSync(await claim(op.id), f.provider);
    const reset = (
      await q('SELECT * FROM workspace_calendar_connections WHERE id=$1', [connection])
    ).rows[0];
    expect(reset.sync_token).toBeNull();
    expect(reset.sync_page_token).toBeNull();
    expect((await q('SELECT id FROM student_lessons WHERE id=$1', [lesson])).rowCount).toBe(1);
    expect(
      (await q('SELECT lesson_id FROM calendar_lesson_bindings WHERE lesson_id=$1', [lesson]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await q(
          "SELECT id FROM calendar_operations WHERE kind='refresh' AND request_payload->>'bindingId'=$1",
          [binding.id],
        )
      ).rowCount,
    ).toBe(1);
  });
  it.each([true, false])(
    'keeps Google timing and cancellation available with planned charge %s',
    async (plannedCharge) => {
      const binding = await bindingFixture();
      await project(binding, occurrence());
      const original = (await q('SELECT * FROM student_lessons WHERE student_id=$1', [student]))
        .rows[0];
      expect(original).toMatchObject({
        planned_charge: true,
        consumes_credit: false,
        credit_event_id: null,
      });
      await updateStudentLesson(workspace, student, original.id, { plannedCharge }, owner);
      await project(
        binding,
        occurrence('moved-id', {
          start: { dateTime: '2030-01-08T06:00:00Z', timeZone: 'Asia/Bangkok' },
          end: { dateTime: '2030-01-08T07:00:00Z' },
          etag: 'v2',
          updated: '2029-01-02T00:00:00Z',
        }),
      );
      let row = (await q('SELECT * FROM student_lessons WHERE id=$1', [original.id])).rows[0];
      expect(row.starts_at.toISOString()).toBe('2030-01-08T06:00:00.000Z');
      expect(row).toMatchObject({ planned_charge: plannedCharge, consumes_credit: false });
      await project(
        binding,
        occurrence('moved-id', {
          status: 'cancelled',
          etag: 'v3',
          updated: '2029-01-03T00:00:00Z',
        }),
      );
      row = (await q('SELECT * FROM student_lessons WHERE id=$1', [original.id])).rows[0];
      expect(row).toMatchObject({
        status: 'canceled',
        planned_charge: plannedCharge,
        consumes_credit: false,
        credit_event_id: null,
      });
    },
  );

  it('retains an explicit free occurrence when Google replaces provider identities', async () => {
    const f = providerFixture(),
      binding = await bindingFixture();
    await project(binding, occurrence());
    const old = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows[0]
      .id;
    await updateStudentLesson(workspace, student, old, { plannedCharge: false }, owner);
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.events.set('instance', { id: 'instance', status: 'cancelled' });
    f.instances.mockResolvedValue({
      items: [
        occurrence('replacement', { originalStartTime: { dateTime: '2030-01-07T03:00:00Z' } }),
      ],
    });
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    expect(
      (
        await q(
          'SELECT id,planned_charge,schedule_hidden_at FROM student_lessons WHERE student_id=$1',
          [student],
        )
      ).rows,
    ).toEqual([{ id: old, planned_charge: false, schedule_hidden_at: null }]);
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('needs_attention');
    const activity = await getStudentActivity(workspace, student, owner, { category: 'lessons' });
    expect(activity?.items.some((item) => item.type === 'lesson_changed')).toBe(true);
  });

  it('keeps an unmanaged lesson separate from a Google occurrence at the same time', async () => {
    const legacyId = randomUUID();
    await q(
      `INSERT INTO student_lessons(id,student_id,workspace_id,starts_at,status)
       VALUES($1,$2,$3,'2030-01-07T04:00:00Z','scheduled')`,
      [legacyId, student, workspace],
    );
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const { rows } = await q(
      'SELECT lesson_id FROM calendar_lesson_bindings WHERE connection_id=$1',
      [connection],
    );
    const googleLessonId = rows[0].lesson_id;
    expect(googleLessonId).not.toBe(legacyId);

    await project(binding, occurrence('instance', { status: 'cancelled', etag: 'v2' }));
    expect(
      (
        await q('SELECT id,status FROM student_lessons WHERE id=$1 OR id=$2 ORDER BY status', [
          legacyId,
          googleLessonId,
        ])
      ).rows,
    ).toEqual([
      { id: googleLessonId, status: 'canceled' },
      { id: legacyId, status: 'scheduled' },
    ]);
  });

  it('keeps stable occurrence identity through moves, ignores older observations and protects completed history', async () => {
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const original = (await q('SELECT * FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0];
    await project(
      binding,
      occurrence('moved-id', {
        summary: 'Renamed in Google',
        htmlLink: 'https://calendar.google.com/calendar/event?eid=moved',
        start: { dateTime: '2030-01-08T06:00:00Z', timeZone: 'Asia/Bangkok' },
        end: { dateTime: '2030-01-08T07:00:00Z' },
        etag: 'v2',
        updated: '2029-01-02T00:00:00Z',
      }),
    );
    const moved = (await q('SELECT * FROM student_lessons WHERE student_id=$1', [student])).rows;
    expect(moved).toHaveLength(1);
    expect(moved[0].id).toBe(original.id);
    expect(moved[0].starts_at.toISOString()).toBe('2030-01-08T06:00:00.000Z');
    expect(moved[0].title).toBe('Renamed in Google');
    expect(moved[0].timezone).toBe('Asia/Bangkok');
    await project(
      binding,
      occurrence('moved-id', { etag: 'old', updated: '2028-12-01T00:00:00Z' }),
    );
    expect(
      (
        await q('SELECT starts_at FROM student_lessons WHERE id=$1', [original.id])
      ).rows[0].starts_at.toISOString(),
    ).toBe('2030-01-08T06:00:00.000Z');
    await q("UPDATE student_lessons SET status='completed',completed_by=$2 WHERE id=$1", [
      original.id,
      owner,
    ]);
    await project(
      binding,
      occurrence('moved-id', { status: 'cancelled', etag: 'v3', updated: '2029-01-03T00:00:00Z' }),
    );
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [original.id])).rows[0].status,
    ).toBe('completed');
    expect(
      (
        await q('SELECT attention_code FROM calendar_lesson_bindings WHERE lesson_id=$1', [
          original.id,
        ])
      ).rows[0].attention_code,
    ).toBe('protected_lesson_deleted');
    const status = await getCalendarSchedulingStatus(workspace, member);
    expect(status.issues).toMatchObject({
      items: [
        {
          id: original.id,
          studentName: 'Synthetic learner',
          kind: 'lesson',
          startsAt: '2030-01-08T06:00:00.000Z',
          errorCode: 'protected_lesson_deleted',
          eventUrl: 'https://calendar.google.com/calendar/event?eid=moved',
        },
      ],
      hasMore: false,
    });
  });
  it('moves an exact future occurrence and keeps a concurrently attached preparation', async () => {
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    await withPgClient(async (sourceClient) => {
      await sourceClient.query('BEGIN');
      const sourcePid = (await sourceClient.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      try {
        await sourceClient.query(
          `INSERT INTO assignment_sessions(id,user_id,student_id,lesson_id,confirmed_step,confirmed_snapshot)
          VALUES($1,$2,$3,$4,'student',$5::jsonb)`,
          [
            randomUUID(),
            member,
            student,
            lessonId,
            JSON.stringify({
              student: { studentId: student },
              source: null,
              context: null,
              create: null,
            }),
          ],
        );
        await withPgClient(async (projectionClient) => {
          await projectionClient.query('BEGIN');
          const projectionPid = (await projectionClient.query('SELECT pg_backend_pid() AS pid'))
            .rows[0].pid;
          const projecting = projectCalendarObservation(
            projectionClient,
            binding,
            occurrence('instance', {
              start: { dateTime: '2030-01-08T06:00:00Z' },
              end: { dateTime: '2030-01-08T07:00:00Z' },
              updated: '2029-01-02T00:00:00Z',
              etag: 'concurrent-v2',
            }),
            new Date('2029-01-01T00:00:00Z'),
          );
          try {
            await expect
              .poll(
                async () =>
                  (await q('SELECT pg_blocking_pids($1) AS blockers', [projectionPid])).rows[0]
                    .blockers,
              )
              .toContain(sourcePid);
            await sourceClient.query('COMMIT');
            await projecting;
            await projectionClient.query('COMMIT');
          } catch (error) {
            await sourceClient.query('ROLLBACK');
            await projecting.catch(() => {});
            await projectionClient.query('ROLLBACK');
            throw error;
          }
        });
      } catch (error) {
        await sourceClient.query('ROLLBACK');
        throw error;
      }
    });
    const retained = (
      await q(
        `SELECT l.starts_at,b.attention_code FROM student_lessons l
      JOIN calendar_lesson_bindings b ON b.lesson_id=l.id WHERE l.id=$1`,
        [lessonId],
      )
    ).rows[0];
    expect(retained.starts_at.toISOString()).toBe('2030-01-08T06:00:00.000Z');
    expect(retained.attention_code).toBeNull();
    expect(
      (await q('SELECT lesson_id FROM assignment_sessions WHERE lesson_id=$1', [lessonId])).rows,
    ).toEqual([{ lesson_id: lessonId }]);
  });
  it('cancels only the queued recurring occurrence and recovers a lost response without repeating the write', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    const target = occurrence();
    const sibling = occurrence('sibling', {
      originalStartTime: { dateTime: '2030-01-14T04:00:00Z' },
      start: { dateTime: '2030-01-14T04:00:00Z' },
      end: { dateTime: '2030-01-14T05:00:00Z' },
    });
    for (const event of [target, sibling]) {
      await project(binding, event);
      f.events.set(event.id, event);
    }
    const lessonId = (
      await q(
        "SELECT lesson_id FROM calendar_lesson_bindings WHERE provider_event_id='instance' AND connection_id=$1",
        [connection],
      )
    ).rows[0].lesson_id;
    const preparationId = randomUUID();
    await q(
      "INSERT INTO assignment_sessions(id,user_id,student_id,lesson_id,confirmed_step,confirmed_snapshot) VALUES($1,$2,$3,$4,'student',$5)",
      [
        preparationId,
        member,
        student,
        lessonId,
        JSON.stringify({
          student: { studentId: student },
          source: null,
          context: null,
          create: null,
        }),
      ],
    );
    const startsAt = '2030-01-07T04:00:00.000Z';
    const [first, duplicate] = await Promise.all([
      requestCalendarLessonCancellation(workspace, student, lessonId, member, startsAt),
      requestCalendarLessonCancellation(workspace, student, lessonId, member, startsAt),
    ]);
    expect(first).toMatchObject({ kind: 'cancel_lesson', state: 'pending', lessonId });
    expect(duplicate.id).toBe(first.id);
    f.cancel.mockImplementationOnce(async (_c, _g, id) => {
      f.events.delete(id);
      throw new GoogleCalendarError('provider_unavailable', true);
    });
    await dispatchCalendarWork(f.provider);
    expect((await opFor(first.id)).state).toBe('retry_wait');
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [lessonId])).rows[0].status,
    ).toBe('scheduled');
    await q('UPDATE calendar_operations SET due_at=now() WHERE id=$1', [first.id]);
    await dispatchCalendarWork(f.provider);
    expect(f.cancel.mock.calls).toEqual([[connection, '1', 'instance', 'v1']]);
    expect(f.events.get('sibling')).toEqual(sibling);
    expect((await opFor(first.id)).state).toBe('succeeded');
    expect(
      (
        await q('SELECT status,consumes_credit,credit_event_id FROM student_lessons WHERE id=$1', [
          lessonId,
        ])
      ).rows[0],
    ).toEqual({ status: 'canceled', consumes_credit: false, credit_event_id: null });
    expect((await getCalendarSchedulingStatus(workspace, owner)).lastAppliedAt).toBeTruthy();
    const tombstone = { ...target, status: 'cancelled', etag: 'v2' };
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.instances.mockResolvedValue({ items: [tombstone, sibling] });
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    expect(
      (await q('SELECT status,schedule_hidden_at FROM student_lessons WHERE id=$1', [lessonId]))
        .rows,
    ).toEqual([{ status: 'canceled', schedule_hidden_at: null }]);
    expect(
      (await q('SELECT lesson_id FROM assignment_sessions WHERE id=$1', [preparationId])).rows,
    ).toEqual([{ lesson_id: lessonId }]);
    expect((await getCalendarSchedulingStatus(workspace, owner)).issues?.items).toEqual([]);
  });

  it('retains a Google cancellation when the next refresh extends the series horizon', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await q(
      "UPDATE calendar_schedule_bindings SET projected_until='2030-01-15T00:00:00Z' WHERE id=$1",
      [binding.id],
    );
    const canceled = occurrence();
    const sibling = occurrence('sibling', {
      originalStartTime: { dateTime: '2030-01-14T04:00:00Z' },
      start: { dateTime: '2030-01-14T04:00:00Z' },
      end: { dateTime: '2030-01-14T05:00:00Z' },
    });
    const extra = occurrence('horizon-extension', {
      originalStartTime: { dateTime: '2030-01-21T04:00:00Z' },
      start: { dateTime: '2030-01-21T04:00:00Z' },
      end: { dateTime: '2030-01-21T05:00:00Z' },
    });
    await project(binding, canceled);
    await project(binding, sibling);
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.instances.mockResolvedValue({
      items: [{ ...canceled, status: 'cancelled', etag: 'v2' }, sibling, extra],
    });
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    const { rows } = await q(
      `SELECT b.provider_event_id,l.status,l.schedule_hidden_at FROM student_lessons l
       JOIN calendar_lesson_bindings b ON b.lesson_id=l.id WHERE l.student_id=$1 ORDER BY l.starts_at`,
      [student],
    );
    expect(rows).toEqual([
      { provider_event_id: 'instance', status: 'canceled', schedule_hidden_at: null },
      { provider_event_id: 'sibling', status: 'scheduled', schedule_hidden_at: null },
      { provider_event_id: 'horizon-extension', status: 'scheduled', schedule_hidden_at: null },
    ]);
  });

  it('leaves a concurrent Google move intact and exposes a cancellation review', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    f.events.set(
      'instance',
      occurrence('instance', {
        etag: 'new-version',
        start: { dateTime: '2030-01-07T06:00:00Z' },
        end: { dateTime: '2030-01-07T07:00:00Z' },
      }),
    );
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    const op = await requestCalendarLessonCancellation(
      workspace,
      student,
      lessonId,
      member,
      '2030-01-07T04:00:00.000Z',
    );
    await dispatchCalendarWork(f.provider);
    expect(f.cancel).not.toHaveBeenCalled();
    expect(await opFor(op.id)).toMatchObject({
      state: 'needs_review',
      error_code: 'lesson_cancellation_changed',
    });
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [lessonId])).rows[0].status,
    ).toBe('scheduled');
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('needs_attention');
  });

  it('keeps a past discrepancy out of schedule health and reopens it only when the difference changes', async () => {
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    await q("UPDATE student_lessons SET starts_at='2020-01-07T04:00:00Z' WHERE id=$1", [lessonId]);
    await q('UPDATE workspace_calendar_connections SET last_synced_at=now() WHERE id=$1', [
      connection,
    ]);
    const changed = occurrence('instance', { etag: 'v2', summary: 'Moved in Google' });
    await project(binding, changed);
    const status = await getCalendarSchedulingStatus(workspace, member);
    expect(status.state).toBe('synced');
    const review = status.issues?.items[0];
    expect(review).toMatchObject({
      id: lessonId,
      historical: true,
      details: { title: 'Moved in Google' },
    });
    await keepCalendarLessonRecord(workspace, member, lessonId, review!.reviewVersion!);
    await project(binding, { ...changed, etag: 'v3' });
    expect((await getCalendarSchedulingStatus(workspace, member)).issues?.items).toEqual([]);
    await project(binding, { ...changed, etag: 'v4', summary: 'Moved again' });
    await expect(
      keepCalendarLessonRecord(workspace, member, lessonId, review!.reviewVersion!),
    ).rejects.toMatchObject({ code: 'calendar_issue_changed' });
    expect((await getCalendarSchedulingStatus(workspace, member)).issues?.items[0]).toMatchObject({
      id: lessonId,
      details: { title: 'Moved again' },
    });
  });
  it('keeps an acknowledged past decline closed when only the Google event version changes', async () => {
    const binding = await bindingFixture();
    const instance = occurrence('instance', { attendees: [{ responseStatus: 'declined' }] });
    await project(binding, instance);
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    const past = '2020-01-07T04:00:00Z';
    await q('UPDATE student_lessons SET starts_at=$2 WHERE id=$1', [lessonId, past]);
    const issue = (await getCalendarSchedulingStatus(workspace, owner)).issues?.items[0];
    await keepCalendarLessonRecord(workspace, owner, lessonId, issue!.reviewVersion!);
    await project(binding, {
      ...instance,
      etag: 'v2',
      start: { dateTime: past, timeZone: 'Asia/Bangkok' },
      end: { dateTime: '2020-01-07T05:00:00Z' },
    });
    expect((await getCalendarSchedulingStatus(workspace, owner)).issues?.items).toEqual([]);
  });
  it('does not cancel absent occurrences on incomplete instance pagination or lost access', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const op = await operationFixture('refresh', { bindingId: binding.id });
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.instances
      .mockResolvedValueOnce({ items: [], nextPageToken: 'second' })
      .mockRejectedValueOnce(new GoogleCalendarError('provider_unavailable', true));
    await expect(processCalendarRefresh(op, f.provider)).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    expect(
      (await q('SELECT status FROM student_lessons WHERE student_id=$1', [student])).rows[0].status,
    ).toBe('scheduled');
    expect(f.get).toHaveBeenCalledTimes(1);
    f.instances.mockRejectedValueOnce(new GoogleCalendarError('permission_denied'));
    await expect(processCalendarRefresh(await claim(op.id), f.provider)).rejects.toMatchObject({
      code: 'permission_denied',
    });
    expect(
      (await q('SELECT status FROM student_lessons WHERE student_id=$1', [student])).rows[0].status,
    ).toBe('scheduled');
  });
  it('replaces unused future series projections without canceled duplicates or activity noise', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const old = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows[0]
      .id;
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.events.set('instance', { id: 'instance', status: 'cancelled' });
    const replacement = occurrence('replacement', {
      originalStartTime: { dateTime: '2030-01-07T03:00:00Z' },
      start: { dateTime: '2030-01-07T03:00:00Z', timeZone: 'Asia/Bangkok' },
      end: { dateTime: '2030-01-07T03:50:00Z', timeZone: 'Asia/Bangkok' },
    });
    f.instances.mockResolvedValue({ items: [replacement] });
    const op = await operationFixture('refresh', { bindingId: binding.id });
    await processCalendarRefresh(op, f.provider);
    const visible = (
      await q(
        'SELECT id,starts_at FROM student_lessons WHERE student_id=$1 AND schedule_hidden_at IS NULL',
        [student],
      )
    ).rows;
    expect(visible).toHaveLength(1);
    expect(visible[0].id).not.toBe(old);
    expect(visible[0].starts_at.toISOString()).toBe('2030-01-07T03:00:00.000Z');
    expect(
      (await q('SELECT schedule_hidden_reason FROM student_lessons WHERE id=$1', [old])).rows[0]
        .schedule_hidden_reason,
    ).toBe('calendar_projection_replaced');
    const activity = await getStudentActivity(workspace, student, owner, { category: 'lessons' });
    expect(activity!.items.map((item) => item.type)).toEqual(['lesson_created']);
    await expect(
      updateStudentLesson(
        workspace,
        student,
        old,
        { status: 'completed', consumesCredit: true },
        owner,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      confirmStudentAssignmentSession({
        userId: owner,
        studentId: student,
        lessonId: old,
        requestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: '23514', constraint: 'calendar_projection_reference_visible' });
    await processCalendarRefresh(op, f.provider);
    expect((await getCalendarSchedulingStatus(workspace, owner)).issues?.items).toEqual([]);
    expect(
      (
        await q(
          'SELECT id FROM student_lessons WHERE student_id=$1 AND schedule_hidden_at IS NULL',
          [student],
        )
      ).rowCount,
    ).toBe(1);
    expect(
      (await q('SELECT id FROM student_credit_events WHERE student_id=$1', [student])).rowCount,
    ).toBe(0);
    f.instances.mockResolvedValue({
      items: [occurrence('instance', { etag: 'restored-v3', updated: '2029-01-03T00:00:00Z' })],
    });
    f.events.set(
      'instance',
      occurrence('instance', { etag: 'restored-v3', updated: '2029-01-03T00:00:00Z' }),
    );
    f.events.set('replacement', { id: 'replacement', status: 'cancelled' });
    await processCalendarRefresh(op, f.provider);
    expect(
      (
        await q(
          'SELECT id FROM student_lessons WHERE student_id=$1 AND schedule_hidden_at IS NULL',
          [student],
        )
      ).rows,
    ).toEqual([{ id: old }]);
    expect(
      (await getStudentActivity(workspace, student, owner, { category: 'lessons' }))!.items.map(
        (item) => item.type,
      ),
    ).toEqual(['lesson_created']);
  });
  it('does not publish replacement occurrences before all provider pages succeed', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.instances
      .mockResolvedValueOnce({
        items: [
          occurrence('replacement', { originalStartTime: { dateTime: '2030-01-07T03:00:00Z' } }),
        ],
        nextPageToken: 'later',
      })
      .mockRejectedValueOnce(new GoogleCalendarError('provider_unavailable', true));
    await expect(
      processCalendarRefresh(
        await operationFixture('refresh', { bindingId: binding.id }),
        f.provider,
      ),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(
      (
        await q('SELECT status,schedule_hidden_at FROM student_lessons WHERE student_id=$1', [
          student,
        ])
      ).rows,
    ).toEqual([{ status: 'scheduled', schedule_hidden_at: null }]);
  });
  it('renews the lease between slow provider reads without publishing a partial projection', async () => {
    const f = providerFixture(),
      binding = await bindingFixture();
    await project(binding, occurrence());
    const op = await operationFixture('refresh', { bindingId: binding.id });
    const master = confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] });
    let paged = false;
    const renewals: boolean[] = [];
    f.get.mockImplementation(async (_c, _g, id) => {
      if (paged) {
        const lease = (
          await q(
            "SELECT lease_expires_at>now()+interval '40 seconds' AS renewed FROM calendar_operations WHERE id=$1",
            [op.id],
          )
        ).rows[0];
        renewals.push(lease.renewed);
      }
      return id === 'master' ? master : null;
    });
    f.instances.mockImplementation(async () => {
      await q(
        "UPDATE calendar_operations SET lease_expires_at=now()+interval '5 seconds' WHERE id=$1",
        [op.id],
      );
      paged = true;
      return { items: [occurrence()] };
    });
    await processCalendarRefresh(op, f.provider);
    expect(renewals).toEqual([true]);
    expect(
      (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rowCount,
    ).toBe(1);
  });
  it('automatically projects a split successor with exact creation provenance, keeping one visible lesson per Google occurrence', async () => {
    const f = providerFixture();
    const setup = await createCalendarSetup(workspace, student, owner, 'split-source', {
      ...request,
      sendInvitation: false,
      slots: request.slots.slice(0, 1),
    });
    await processCalendarCreate(await claim(setup.operations[0]!.id), f.provider);
    const source = (
      await q('SELECT * FROM calendar_schedule_bindings WHERE connection_id=$1', [connection])
    ).rows[0];
    const before = occurrence('before-split', { recurringEventId: source.provider_event_id });
    const after = occurrence('after-split-old', {
      recurringEventId: source.provider_event_id,
      originalStartTime: { dateTime: '2030-01-14T04:00:00Z' },
      start: { dateTime: '2030-01-14T04:00:00Z' },
      end: { dateTime: '2030-01-14T05:00:00Z' },
    });
    await project(source, before);
    await project(source, after);
    const original = f.events.get(source.provider_event_id)!;
    const successor = { ...original, id: 'successor', etag: 'split-v2' };
    f.events.set('successor', successor);
    f.events.set(after.id, { id: after.id, status: 'cancelled' });
    f.changes.mockResolvedValueOnce({
      items: [successor, { ...original, etag: 'split-v2' }],
      nextSyncToken: 'split-complete',
    });
    await processCalendarSync(await operationFixture('sync'), f.provider);
    expect(
      (await q('SELECT id FROM calendar_schedule_bindings WHERE connection_id=$1', [connection]))
        .rowCount,
    ).toBe(2);
    const next = occurrence('after-split-new', {
      recurringEventId: 'successor',
      originalStartTime: { dateTime: '2030-01-14T06:00:00Z' },
      start: { dateTime: '2030-01-14T06:00:00Z' },
      end: { dateTime: '2030-01-14T07:00:00Z' },
    });
    f.instances.mockImplementation(async (...args: unknown[]) => ({
      items: args[2] === 'successor' ? [next] : [before],
    }));
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: source.id }),
      f.provider,
    );
    const visible = (
      await q(
        'SELECT l.starts_at,l.status FROM student_lessons l WHERE student_id=$1 AND schedule_hidden_at IS NULL ORDER BY starts_at',
        [student],
      )
    ).rows;
    expect(visible.map((row) => [row.starts_at.toISOString(), row.status])).toEqual([
      ['2030-01-07T04:00:00.000Z', 'scheduled'],
      ['2030-01-14T06:00:00.000Z', 'scheduled'],
    ]);
    expect(f.insert).toHaveBeenCalledOnce();
    expect(
      (await q('SELECT id FROM student_credit_events WHERE student_id=$1', [student])).rowCount,
    ).toBe(0);
  });
  it('keeps protected history visible and does not add an ambiguous replacement duplicate', async () => {
    const f = providerFixture(),
      binding = await bindingFixture();
    await project(binding, occurrence());
    const old = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows[0]
      .id;
    await q("UPDATE student_lessons SET status='completed',completed_by=$2 WHERE id=$1", [
      old,
      owner,
    ]);
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.events.set('instance', { id: 'instance', status: 'cancelled' });
    f.instances.mockResolvedValue({
      items: [
        occurrence('replacement', { originalStartTime: { dateTime: '2030-01-07T03:00:00Z' } }),
      ],
    });
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    expect(
      (
        await q('SELECT id,status,schedule_hidden_at FROM student_lessons WHERE student_id=$1', [
          student,
        ])
      ).rows,
    ).toEqual([{ id: old, status: 'completed', schedule_hidden_at: null }]);
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('needs_attention');
  });
  it('rejects a new reference that waited behind the projection row lock', async () => {
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lesson = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    let attempted!: Promise<unknown>;
    await withPgClient(async (projection) => {
      await projection.query('BEGIN');
      try {
        const ownerPid = (await projection.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        await projection.query('SELECT id FROM student_lessons WHERE id=$1 FOR UPDATE', [lesson]);
        let reportPid!: (pid: number) => void;
        const waitingPid = new Promise<number>((resolve) => {
          reportPid = resolve;
        });
        attempted = withPgClient(async (writer) => {
          reportPid((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
          return writer.query(
            "INSERT INTO assignment_sessions(id,user_id,student_id,lesson_id,revision,confirmed_step,confirmed_snapshot,creation_request_id) VALUES($1,$2,$3,$4,1,'student',$5,$6)",
            [
              randomUUID(),
              owner,
              student,
              lesson,
              JSON.stringify({
                student: { studentId: student },
                source: null,
                context: null,
                create: null,
              }),
              randomUUID(),
            ],
          );
        }).then(
          () => null,
          (error) => error,
        );
        const pid = await waitingPid;
        await vi.waitFor(async () => {
          expect(
            (await q('SELECT $2::int=ANY(pg_blocking_pids($1::int)) AS waiting', [pid, ownerPid]))
              .rows[0].waiting,
          ).toBe(true);
        });
        await projection.query(
          "UPDATE student_lessons SET schedule_hidden_at=now(),schedule_hidden_reason='calendar_projection_replaced' WHERE id=$1",
          [lesson],
        );
        await projection.query('COMMIT');
      } catch (error) {
        await projection.query('ROLLBACK');
        throw error;
      }
    });
    expect(await attempted!).toMatchObject({
      code: '23514',
      constraint: 'calendar_projection_reference_visible',
    });
    expect(
      (await q('SELECT id FROM assignment_sessions WHERE lesson_id=$1', [lesson])).rowCount,
    ).toBe(0);
  });
  it('retains deleted-master evidence when protected history pauses a multi-master family', async () => {
    const f = providerFixture(),
      binding = await bindingFixture();
    const anchor = await operationFixture('refresh', { bindingId: binding.id });
    await q('UPDATE calendar_schedule_bindings SET setup_operation_id=$2 WHERE id=$1', [
      binding.id,
      anchor.id,
    ]);
    await project(binding, occurrence());
    await q("UPDATE student_lessons SET status='completed',completed_by=$2 WHERE student_id=$1", [
      student,
      owner,
    ]);
    await q(
      "INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker,setup_operation_id) VALUES($1,$2,$3,$4,'successor','series',$5,$6)",
      [randomUUID(), workspace, student, connection, randomUUID(), anchor.id],
    );
    f.events.set('successor', confirmed({ id: 'successor', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.changes.mockResolvedValueOnce({
      items: [{ id: 'master', status: 'cancelled', etag: 'deleted' }],
      nextSyncToken: 'deleted',
    });
    await processCalendarSync(await operationFixture('sync'), f.provider);
    f.instances.mockResolvedValue({
      items: [occurrence('next', { recurringEventId: 'successor' })],
    });
    await processCalendarRefresh(anchor, f.provider);
    expect(
      (
        await q(
          "SELECT next_projection_at='infinity'::timestamptz AS deleted FROM calendar_schedule_bindings WHERE id=$1",
          [binding.id],
        )
      ).rows[0].deleted,
    ).toBe(true);
    await q(
      "UPDATE calendar_operations SET state='succeeded',lease_token=NULL,lease_expires_at=NULL WHERE connection_id=$1 AND kind='refresh'",
      [connection],
    );
    await expect(
      processCalendarRefresh(
        await operationFixture('refresh', { bindingId: binding.id }),
        f.provider,
      ),
    ).resolves.toBeUndefined();
    expect(
      (
        await q('SELECT status,schedule_hidden_at FROM student_lessons WHERE student_id=$1', [
          student,
        ])
      ).rows,
    ).toEqual([{ status: 'completed', schedule_hidden_at: null }]);
  });
  it('rejects stale operation leases and copied association markers without reassigning a student', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const op = await operationFixture('sync');
    await q('UPDATE calendar_operations SET lease_token=$2 WHERE id=$1', [op.id, randomUUID()]);
    await expect(
      calendarTransaction((client) => lockCalendarOperation(client, op)),
    ).rejects.toMatchObject({ code: 'lease_lost' });
    const copyOp = await operationFixture('sync');
    f.changes.mockResolvedValueOnce({
      items: [
        {
          id: 'copied-master',
          recurrence: ['RRULE:FREQ=WEEKLY'],
          extendedProperties: { private: { eslAssociation: binding.association_marker } },
        },
      ],
      nextSyncToken: 'next',
    });
    await processCalendarSync(copyOp, f.provider);
    expect(
      (await q('SELECT attention_code FROM calendar_schedule_bindings WHERE id=$1', [binding.id]))
        .rows[0].attention_code,
    ).toBe('association_provenance_conflict');
    expect(
      (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rowCount,
    ).toBe(1);
    expect(
      (
        await q('SELECT provider_event_id FROM calendar_schedule_bindings WHERE id=$1', [
          binding.id,
        ])
      ).rows[0].provider_event_id,
    ).toBe('master');
  });
  it('publishes a final sync cursor only after durable refresh work and reports it as still syncing', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    const op = await operationFixture('sync');
    f.changes.mockResolvedValueOnce({
      items: [{ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }],
      nextPageToken: 'last-page',
    });
    await processCalendarSync(op, f.provider);
    expect(
      (await q('SELECT sync_token FROM workspace_calendar_connections WHERE id=$1', [connection]))
        .rows[0].sync_token,
    ).toBeNull();
    f.changes.mockResolvedValueOnce({ items: [], nextSyncToken: 'complete-cursor' });
    await processCalendarSync(await claim(op.id), f.provider);
    expect(
      (
        await q(
          'SELECT sync_token,sync_page_token FROM workspace_calendar_connections WHERE id=$1',
          [connection],
        )
      ).rows[0],
    ).toEqual({ sync_token: 'complete-cursor', sync_page_token: null });
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('syncing');
    const refresh = (
      await q(
        "SELECT * FROM calendar_operations WHERE connection_id=$1 AND kind='refresh' AND request_payload->>'bindingId'=$2",
        [connection, binding.id],
      )
    ).rows;
    expect(refresh).toHaveLength(1);
  });
  it('applies tombstones carried only by the feed and restores only Calendar-owned cancellations', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    f.changes.mockResolvedValueOnce({
      items: [
        {
          id: 'instance',
          status: 'cancelled',
          updated: '2029-01-02T00:00:00Z',
          etag: 'canceled-v2',
        },
      ],
      nextSyncToken: 'deleted',
    });
    await processCalendarSync(await operationFixture('sync'), f.provider);
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [lessonId])).rows[0].status,
    ).toBe('scheduled');
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    expect(
      (await q('SELECT status,consumes_credit FROM student_lessons WHERE id=$1', [lessonId]))
        .rows[0],
    ).toEqual({ status: 'canceled', consumes_credit: false });
    await project(
      binding,
      occurrence('instance', { updated: '2029-01-03T00:00:00Z', etag: 'restored-v3' }),
    );
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [lessonId])).rows[0].status,
    ).toBe('scheduled');
    // A tutor cancellation cannot be silently undone by a later provider restoration.
    await q("UPDATE student_lessons SET status='canceled',updated_by=$2 WHERE id=$1", [
      lessonId,
      owner,
    ]);
    await project(
      binding,
      occurrence('instance', { updated: '2029-01-04T00:00:00Z', etag: 'restored-v4' }),
    );
    expect(
      (await q('SELECT status FROM student_lessons WHERE id=$1', [lessonId])).rows[0].status,
    ).toBe('canceled');
    expect(
      (
        await q('SELECT attention_code FROM calendar_lesson_bindings WHERE lesson_id=$1', [
          lessonId,
        ])
      ).rows[0].attention_code,
    ).toBe('protected_lesson_changed');
  });
  it('waits for the lesson lock and preserves a completion that wins against a provider cancellation', async () => {
    const binding = await bindingFixture();
    await project(binding, occurrence());
    const lessonId = (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student]))
      .rows[0].id;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const obtained = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const complete = calendarTransaction(async (client) => {
      await client.query('SELECT id FROM student_lessons WHERE id=$1 FOR UPDATE', [lessonId]);
      locked();
      await gate;
      await client.query(
        "UPDATE student_lessons SET status='completed',completed_by=$2,consumes_credit=true WHERE id=$1",
        [lessonId, owner],
      );
    });
    await obtained;
    const deletion = project(
      binding,
      occurrence('instance', {
        status: 'cancelled',
        etag: 'delete-v2',
        updated: '2029-01-02T00:00:00Z',
      }),
    );
    release();
    await Promise.all([complete, deletion]);
    expect(
      (
        await q('SELECT status,consumes_credit,completed_by FROM student_lessons WHERE id=$1', [
          lessonId,
        ])
      ).rows[0],
    ).toEqual({ status: 'completed', consumes_credit: true, completed_by: owner });
    expect(
      (
        await q('SELECT attention_code FROM calendar_lesson_bindings WHERE lesson_id=$1', [
          lessonId,
        ])
      ).rows[0].attention_code,
    ).toBe('protected_lesson_deleted');
  });
  it('reports old pending work beyond response limits, binding discrepancies, decline and stale sync honestly', async () => {
    await q('UPDATE workspace_calendar_connections SET last_synced_at=now() WHERE id=$1', [
      connection,
    ]);
    const op = await operationFixture('refresh', { bindingId: randomUUID() });
    await q(
      "UPDATE calendar_operations SET state='pending',lease_token=NULL,lease_expires_at=NULL,created_at=now()-interval '2 days' WHERE id=$1",
      [op.id],
    );
    await q(
      `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,authority_policy,kind,idempotency_key,request_hash,state)
      SELECT gen_random_uuid(),$1,$2,1,'workspace_service','sync','done-'||n,n::text,'succeeded' FROM generate_series(1,101) n`,
      [workspace, connection],
    );
    const pending = await getCalendarSchedulingStatus(workspace, owner);
    expect(pending.operations).toHaveLength(100);
    expect(pending.operations.some((item) => item.id === op.id)).toBe(false);
    expect(pending.state).toBe('syncing');
    await q("UPDATE calendar_operations SET state='succeeded' WHERE id=$1", [op.id]);
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('synced');
    const binding = await bindingFixture();
    await project(binding, occurrence('declined', { attendees: [{ responseStatus: 'declined' }] }));
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('needs_attention');
    await q('UPDATE calendar_lesson_bindings SET attention_code=NULL WHERE connection_id=$1', [
      connection,
    ]);
    await q(
      "UPDATE workspace_calendar_connections SET last_synced_at=now()-interval '10 minutes' WHERE id=$1",
      [connection],
    );
    expect(await getCalendarSchedulingStatus(workspace, owner)).toMatchObject({
      state: 'needs_attention',
      errorCode: 'sync_stale',
    });
  });
  it('preserves completed lessons when a deleted master is no longer readable', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence('future'));
    await project(
      binding,
      occurrence('completed', {
        originalStartTime: { dateTime: '2030-01-14T04:00:00Z' },
        start: { dateTime: '2030-01-14T04:00:00Z' },
        end: { dateTime: '2030-01-14T05:00:00Z' },
      }),
    );
    const completed = (
      await q(
        "SELECT lesson_id FROM calendar_lesson_bindings WHERE provider_event_id='completed' AND connection_id=$1",
        [connection],
      )
    ).rows[0].lesson_id;
    await q(
      "UPDATE student_lessons SET status='completed',completed_by=$2,consumes_credit=true WHERE id=$1",
      [completed, owner],
    );
    f.changes.mockResolvedValueOnce({
      items: [
        {
          id: 'master',
          status: 'cancelled',
          etag: 'deleted-master',
          updated: '2029-01-03T00:00:00Z',
        },
      ],
      nextSyncToken: 'master-deleted',
    });
    await processCalendarSync(await operationFixture('sync'), f.provider);
    await processCalendarRefresh(
      await operationFixture('refresh', { bindingId: binding.id }),
      f.provider,
    );
    const rows = (
      await q(
        'SELECT b.provider_event_id,l.status,l.consumes_credit,b.attention_code FROM calendar_lesson_bindings b JOIN student_lessons l ON l.id=b.lesson_id WHERE b.schedule_binding_id=$1',
        [binding.id],
      )
    ).rows;
    expect(rows.find((row) => row.provider_event_id === 'future')).toMatchObject({
      status: 'canceled',
      consumes_credit: false,
    });
    expect(rows.find((row) => row.provider_event_id === 'completed')).toMatchObject({
      status: 'completed',
      consumes_credit: true,
      attention_code: 'protected_lesson_deleted',
    });
    expect(f.instances).not.toHaveBeenCalled();
    await q(
      "UPDATE calendar_operations SET state='succeeded',lease_token=NULL,lease_expires_at=NULL WHERE connection_id=$1 AND kind='refresh'",
      [connection],
    );
    await expect(
      processCalendarRefresh(
        await operationFixture('refresh', { bindingId: binding.id }),
        f.provider,
      ),
    ).resolves.toBeUndefined();
  });
  it('rejects cyclic provider pagination and stops work at shutdown without absence-based cancellation', async () => {
    const f = providerFixture();
    const binding = await bindingFixture();
    await project(binding, occurrence());
    f.events.set('master', confirmed({ id: 'master', recurrence: ['RRULE:FREQ=WEEKLY'] }));
    f.instances.mockResolvedValue({ items: [], nextPageToken: 'loop' });
    const refresh = await operationFixture('refresh', { bindingId: binding.id });
    await expect(processCalendarRefresh(refresh, f.provider)).rejects.toMatchObject({
      code: 'provider_pagination_cycle',
    });
    expect(f.instances).toHaveBeenCalledTimes(2);
    expect(
      (await q('SELECT status FROM student_lessons WHERE student_id=$1', [student])).rows[0].status,
    ).toBe('scheduled');
    f.get.mockClear();
    const abort = new AbortController();
    abort.abort();
    await expect(
      processCalendarRefresh(await claim(refresh.id), f.provider, abort.signal),
    ).rejects.toMatchObject({ code: 'calendar_shutdown' });
    expect(f.get).not.toHaveBeenCalled();
    const sync = await operationFixture('sync');
    f.changes.mockResolvedValue({ items: [], nextPageToken: 'repeated' });
    await processCalendarSync(sync, f.provider);
    await expect(processCalendarSync(await claim(sync.id), f.provider)).rejects.toMatchObject({
      code: 'provider_pagination_cycle',
    });
    expect(
      (
        await q(
          'SELECT sync_page_token,sync_token FROM workspace_calendar_connections WHERE id=$1',
          [connection],
        )
      ).rows[0],
    ).toEqual({ sync_page_token: 'repeated', sync_token: null });
  });
  it('recovers a conflict by deterministic GET but refuses mismatched event provenance', async () => {
    const f = providerFixture();
    const setup = await createCalendarSetup(workspace, student, member, 'conflict', request);
    const op = await claim(setup.operations[0]!.id);
    f.events.set(
      op.provider_event_id!,
      confirmed(op.request_payload.event as Record<string, unknown>),
    );
    f.insert.mockRejectedValueOnce(new GoogleCalendarError('conflict'));
    await processCalendarCreate(op, f.provider);
    expect((await opFor(op.id)).state).toBe('succeeded');
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(f.get).toHaveBeenCalledTimes(1);
    const second = await claim(setup.operations[1]!.id);
    await q('UPDATE calendar_operations SET write_attempted_at=now() WHERE id=$1', [second.id]);
    f.events.set(
      second.provider_event_id!,
      confirmed(second.request_payload.event as Record<string, unknown>, {
        extendedProperties: {
          private: { eslAssociation: 'foreign', eslRequest: second.request_hash },
        },
      }),
    );
    await expect(processCalendarCreate(await opFor(second.id), f.provider)).rejects.toMatchObject({
      code: 'provider_provenance_conflict',
    });
    expect(f.insert).toHaveBeenCalledTimes(1);
    expect(
      (await q('SELECT id FROM calendar_schedule_bindings WHERE student_id=$1', [student]))
        .rowCount,
    ).toBe(1);
  });
  it('persists explicit bind before provider work and retries the same identity without duplicate association', async () => {
    const f = providerFixture();
    f.events.set(
      'explicit-event',
      confirmed({
        id: 'explicit-event',
        start: { dateTime: '2030-01-07T04:00:00Z' },
        end: { dateTime: '2030-01-07T05:00:00Z' },
      }),
    );
    const binding = await bindCalendarEvent(workspace, owner, student, 'explicit-event');
    expect(await bindCalendarEvent(workspace, owner, student, 'explicit-event')).toEqual(binding);
    expect((await opFor(binding.operationId!)).state).toBe('pending');
    expect(f.get).not.toHaveBeenCalled();
    await dispatchCalendarWork(f.provider, 1);
    expect((await opFor(binding.operationId!)).state).toBe('succeeded');
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(
      (
        await q('SELECT student_id,provider_event_id FROM calendar_schedule_bindings WHERE id=$1', [
          binding.bindingId,
        ])
      ).rows[0],
    ).toEqual({ student_id: student, provider_event_id: 'explicit-event' });
    expect(f.insert).not.toHaveBeenCalled();
    await expect(bindCalendarEvent(workspace, member, student, 'other')).rejects.toMatchObject({
      code: 'calendar_permission_changed',
    });
  });
  it.each([30, 90])(
    'projects an explicitly associated one-off that started %i minutes ago without charging or duplicating it',
    async (minutesAgo) => {
      const f = providerFixture();
      const startsAt = new Date(Date.now() - minutesAgo * 60_000);
      const event = confirmed({
        id: 'elapsed-explicit-event',
        summary: 'Explicit past lesson',
        start: { dateTime: startsAt.toISOString(), timeZone: 'Asia/Bangkok' },
        end: { dateTime: new Date(startsAt.getTime() + 50 * 60_000).toISOString() },
      });
      f.events.set(event.id, event);
      const bound = await bindCalendarEvent(workspace, owner, student, event.id);
      await dispatchCalendarWork(f.provider, 1);
      expect((await opFor(bound.operationId!)).state).toBe('succeeded');

      // Also exercises recovery of an association saved before its first lesson projection.
      const refresh = await operationFixture('refresh', { bindingId: bound.bindingId });
      await processCalendarRefresh(refresh, f.provider);
      const lessons = await q(
        `SELECT l.id,l.starts_at,l.duration_minutes,l.status,l.consumes_credit,l.credit_event_id,l.completed_by
         FROM student_lessons l JOIN calendar_lesson_bindings b ON b.lesson_id=l.id
         WHERE b.schedule_binding_id=$1`,
        [bound.bindingId],
      );
      expect(lessons.rows).toHaveLength(1);
      expect(lessons.rows[0]).toMatchObject({
        starts_at: startsAt,
        duration_minutes: 50,
        status: 'scheduled',
        consumes_credit: false,
        credit_event_id: null,
        completed_by: null,
      });

      await processCalendarRefresh(refresh, f.provider);
      f.changes.mockResolvedValue({ items: [event], nextSyncToken: 'past-event-sync' });
      await processCalendarSync(await operationFixture('sync'), f.provider);
      expect(
        (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows,
      ).toEqual([{ id: lessons.rows[0].id }]);
      expect(
        (await q('SELECT id FROM student_credit_events WHERE student_id=$1', [student])).rows,
      ).toEqual([]);
      expect(f.insert).not.toHaveBeenCalled();
    },
  );
  it.each(['one_off', 'series'] as const)(
    'does not backfill elapsed %s observations without an exact explicit one-off association',
    async (kind) => {
      const binding = await bindingFixture(kind);
      const event = occurrence(kind === 'one_off' ? 'master' : 'instance', {
        ...(kind === 'one_off'
          ? { recurringEventId: undefined, originalStartTime: undefined }
          : {}),
        start: { dateTime: '2028-12-31T04:00:00Z' },
        end: { dateTime: '2028-12-31T04:50:00Z' },
      });
      await project(binding, event);
      expect(
        (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows,
      ).toEqual([]);
    },
  );
  it.each(['create', 'different-event'])(
    'rejects elapsed one-off backfill when its saved provenance points to %s',
    async (mismatch) => {
      const f = providerFixture();
      const event = confirmed({
        id: 'past-event',
        start: { dateTime: '2020-01-07T04:00:00Z' },
        end: { dateTime: '2020-01-07T04:50:00Z' },
      });
      f.events.set(event.id, event);
      const bound = await bindCalendarEvent(workspace, owner, student, event.id);
      await dispatchCalendarWork(f.provider, 1);
      await q(
        mismatch === 'create'
          ? "UPDATE calendar_operations SET kind='create' WHERE id=$1"
          : "UPDATE calendar_operations SET provider_event_id='different-event' WHERE id=$1",
        [bound.operationId],
      );
      await processCalendarRefresh(
        await operationFixture('refresh', { bindingId: bound.bindingId }),
        f.provider,
      );
      expect(
        (await q('SELECT id FROM student_lessons WHERE student_id=$1', [student])).rows,
      ).toEqual([]);
    },
  );
  it('does not automatically churn sync intents while a current sync requires authorized review', async () => {
    const f = providerFixture();
    const op = await operationFixture('sync');
    await q(
      "UPDATE calendar_operations SET state='needs_review',error_code='provider_pagination_cycle',lease_token=NULL,lease_expires_at=NULL WHERE id=$1",
      [op.id],
    );
    await q(
      "UPDATE workspace_calendar_connections SET next_sync_at=now()-interval '1 minute' WHERE id=$1",
      [connection],
    );
    expect(await dispatchCalendarWork(f.provider, 4)).toBe(0);
    expect(
      (
        await q("SELECT id FROM calendar_operations WHERE connection_id=$1 AND kind='sync'", [
          connection,
        ])
      ).rowCount,
    ).toBe(1);
    expect((await getCalendarSchedulingStatus(workspace, owner)).state).toBe('needs_attention');
  });
  it('discovers one provider page per call and continues past entirely bound/deleted pages with a source-bound cursor', async () => {
    const f = providerFixture();
    await bindingFixture();
    f.changes.mockResolvedValueOnce({
      items: [{ id: 'master' }, { id: 'deleted', status: 'cancelled' }],
      nextPageToken: 'provider-secret-page-2',
    });
    const first = await listUnlinkedCalendarEvents(workspace, owner, f.provider);
    expect(first.events).toEqual([]);
    expect(first.nextPageToken).toBeTruthy();
    expect(first.nextPageToken).not.toContain('provider-secret-page-2');
    expect(f.changes).toHaveBeenCalledTimes(1);
    f.changes.mockResolvedValueOnce({
      items: [
        {
          id: 'exact-later-event',
          summary: 'Synthetic later event',
          start: { dateTime: '2030-01-08T04:00:00Z' },
          end: { dateTime: '2030-01-08T05:00:00Z' },
        },
      ],
    });
    const second = await listUnlinkedCalendarEvents(
      workspace,
      owner,
      f.provider,
      first.nextPageToken!,
    );
    expect(second.events.map((event) => event.id)).toEqual(['exact-later-event']);
    expect(second.nextPageToken).toBeNull();
    expect(f.changes).toHaveBeenLastCalledWith(connection, '1', {
      pageToken: 'provider-secret-page-2',
    });
    await expect(
      listUnlinkedCalendarEvents(workspace, owner, f.provider, `${first.nextPageToken}tampered`),
    ).rejects.toMatchObject({ code: 'invalid_discovery_cursor' });
    await q('UPDATE workspace_calendar_connections SET generation=generation+1 WHERE id=$1', [
      connection,
    ]);
    await expect(
      listUnlinkedCalendarEvents(workspace, owner, f.provider, first.nextPageToken!),
    ).rejects.toMatchObject({ code: 'invalid_discovery_cursor' });
    expect(f.changes).toHaveBeenCalledTimes(2);
  });
});
