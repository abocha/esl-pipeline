import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import {
  CalendarError,
  type CalendarOperation,
  calendarTransaction,
  hashCalendarRequest,
  lockCalendarConnection,
} from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import { type Enrollment, getEnrollment, permitted } from '../domain/portal-access.js';
import { readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import {
  type CalendarProvider,
  GoogleCalendarClient,
} from '../infrastructure/google-calendar-client.js';
import { saveCancellation } from './calendar-cancellation.js';
import { saveCalendarSetup } from './calendar-scheduling.js';
import {
  type Busy,
  calendarBusy,
  compiler,
  lessonSlots,
  type Rules,
  ruleSchema,
  withinNotice,
} from './portal-availability.js';

const target = { lessonId: z.uuid(), expectedStartsAt: z.iso.datetime() };
const key = { key: z.uuid() };
export const bookingSchema = z.discriminatedUnion('action', [
  z.object({ ...key, action: z.literal('book'), startsAt: z.iso.datetime() }).strict(),
  z.object({ ...key, action: z.literal('move'), ...target, startsAt: z.iso.datetime() }).strict(),
  z.object({ ...key, action: z.literal('cancel'), ...target }).strict(),
]);
type Action = z.infer<typeof bookingSchema>;
type Lesson = {
  id: string;
  starts_at: Date;
  duration_minutes: number;
  provider_event_id: string;
  source_version: string;
};
type Settings = {
  version: string;
  approved_by: string;
  rules: Rules;
  connection: string;
  generation: string;
  calendar_timezone: string;
  conflict_calendar_ids: string[];
  conflict_connection_id: string | null;
};
type Context = Settings & { e: Enrollment; timezone: string };
type Existing = { id: string; payload_hash: string; state: string };

async function context(db: PoolClient, token: string): Promise<Context> {
  if (process.env.STUDENT_BOOKING_ENABLED !== 'true') throw new CalendarError('not_available', 404);
  const e = await getEnrollment(db, token);
  if (!e) throw new CalendarError('sign_in_required', 401);
  if (!e.booking_enabled) throw new CalendarError('not_available', 404);
  const row = (
    await db.query<Settings>(
      `SELECT r.version,r.approved_by,r.rules,c.id AS connection,c.generation,c.calendar_timezone,r.conflict_calendar_ids,r.conflict_connection_id
   FROM portal_booking_rules r JOIN workspace_calendar_connections c ON c.workspace_id=r.workspace_id
   JOIN students s ON s.workspace_id=r.workspace_id AND s.id=$2 AND s.archived_at IS NULL
   WHERE r.workspace_id=$1 AND c.status='connected' FOR SHARE OF r,s`,
      [e.workspace_id, e.student_id],
    )
  ).rows[0];
  if (!row) throw new CalendarError('not_available', 404);
  await assertWorkspaceCalendarRole(db, e.workspace_id, row.approved_by, true);
  return {
    ...row,
    rules: ruleSchema.parse(row.rules),
    e,
    timezone: await readWorkspaceTimezone(db, e.workspace_id),
  };
}

function conflicts(
  settings: Pick<Settings, 'conflict_calendar_ids' | 'conflict_connection_id'>,
  connection: string,
) {
  if (settings.conflict_calendar_ids.length && settings.conflict_connection_id !== connection)
    throw new CalendarError('calendar_busy_unknown', 503);
  return settings.conflict_calendar_ids;
}
async function loadBusy(provider: CalendarProvider, c: Context) {
  return calendarBusy(
    provider,
    c.connection,
    c.generation,
    c.calendar_timezone,
    Date.now(),
    c.rules.horizon,
    conflicts(c, c.connection),
  );
}

async function ownLessons(db: PoolClient, c: Context) {
  return (
    await db.query<Lesson>(
      `SELECT l.id,l.starts_at,l.duration_minutes,b.provider_event_id,b.source_version
   FROM student_lessons l JOIN calendar_lesson_bindings b ON b.lesson_id=l.id
   WHERE l.workspace_id=$1 AND l.student_id=$2 AND b.connection_id=$3 AND l.status='scheduled'
     AND l.starts_at>now() AND l.schedule_hidden_at IS NULL AND b.attention_code IS NULL AND b.source_version IS NOT NULL
     AND l.completed_by IS NULL AND NOT l.consumes_credit AND l.credit_event_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM student_credit_events WHERE source_lesson_id=l.id)
     AND NOT EXISTS(SELECT 1 FROM calendar_operations o WHERE o.connection_id=$3
      AND o.request_payload->>'lessonId'=l.id::text AND o.kind IN ('move_lesson','cancel_lesson')
      AND o.state IN ('pending','retry_wait','running'))
     AND NOT EXISTS(SELECT 1 FROM portal_booking_requests r WHERE r.lesson_id=l.id AND r.operation_id IS NULL AND r.resolved_at IS NULL)
   ORDER BY l.starts_at LIMIT 80`,
      [c.e.workspace_id, c.e.student_id, c.connection],
    )
  ).rows;
}

async function available(
  db: PoolClient,
  c: Context,
  external: Busy[],
  now: number,
  source?: Lesson,
  ignore?: string,
) {
  // The caller holds the Calendar row lock when accepting. Unconfirmed writes occupy the slot, too.
  const local = (
    await db.query<{ starts_at: Date; duration_minutes: number }>(
      `
 SELECT starts_at,duration_minutes FROM student_lessons
  WHERE (workspace_id=$1 OR (workspace_id IS NULL AND $1='00000000-0000-4000-8000-000000000001'::uuid))
   AND status IN ('scheduled','completed','no_show') AND schedule_hidden_at IS NULL
   AND starts_at BETWEEN now()-interval '2 days' AND now()+interval '62 days' AND id IS DISTINCT FROM $2
 UNION ALL
 SELECT r.starts_at,r.duration_minutes FROM portal_booking_requests r
  JOIN calendar_operations o ON o.id=r.operation_id
  WHERE o.workspace_id=$1 AND o.id IS DISTINCT FROM $3 AND r.starts_at IS NOT NULL
   AND (o.state IN ('pending','running','retry_wait') OR (o.state='needs_review' AND o.write_attempted_at IS NOT NULL))
 UNION ALL
 SELECT (o.request_payload#>>'{event,start,dateTime}')::timestamptz,
   (extract(epoch FROM ((o.request_payload#>>'{event,end,dateTime}')::timestamptz-
                        (o.request_payload#>>'{event,start,dateTime}')::timestamptz))/60)::int
 FROM calendar_operations o WHERE o.workspace_id=$1 AND o.kind='create'
   AND o.state IN ('pending','running','retry_wait') AND NOT EXISTS(SELECT 1 FROM portal_booking_requests r WHERE r.operation_id=o.id)
   AND o.request_payload#>>'{event,start,dateTime}' IS NOT NULL`,
      [c.e.workspace_id, source?.id ?? null, ignore ?? null],
    )
  ).rows;
  const busy = external.filter((b) => !source || b.event !== source.provider_event_id);
  for (const l of local)
    busy.push({
      start: l.starts_at.getTime(),
      end: l.starts_at.getTime() + l.duration_minutes * 60000,
    });
  return lessonSlots(
    c.rules,
    c.timezone,
    now,
    busy,
    local.map((l) => l.starts_at.getTime()),
    source?.duration_minutes,
  );
}

async function previous(db: PoolClient, e: Enrollment, action: Action) {
  const existing = (
    await db.query<Existing>(
      `SELECT r.id,r.payload_hash,coalesce(o.state,CASE WHEN r.resolved_at IS NULL THEN 'review' ELSE 'resolved' END) AS state
   FROM portal_booking_requests r LEFT JOIN calendar_operations o ON o.id=r.operation_id
   WHERE r.enrollment_id=$1 AND r.request_key=$2`,
      [e.id, action.key],
    )
  ).rows[0];
  if (!existing) return null;
  if (existing.payload_hash !== hashCalendarRequest(action))
    throw new CalendarError('idempotency_conflict');
  return { id: existing.id, state: existing.state };
}

export async function bookingView(
  token: string,
  move?: string,
  provider: CalendarProvider = new GoogleCalendarClient(),
) {
  const before = await calendarTransaction((db) => context(db, token));
  // Keep the learner's own lesson actions available if read-only conflict data is incomplete.
  const busy = await loadBusy(provider, before).catch(() => null);
  return calendarTransaction(async (db) => {
    const c = await context(db, token);
    ensureCurrent(c, before);
    const lessons = await ownLessons(db, c);
    const source = lessons.find((l) => l.id === move);
    if (move && !source) throw new CalendarError('lesson_unavailable', 404);
    const r = c.rules;
    const pending = (
      await db.query(
        `SELECT r.id,r.action,r.starts_at AS "startsAt",r.original_start AS "originalStart",
    coalesce(o.state,'review') AS state
    FROM portal_booking_requests r LEFT JOIN calendar_operations o ON r.operation_id=o.id
    WHERE r.enrollment_id=$1 AND r.resolved_at IS NULL AND (o.id IS NULL OR o.state NOT IN ('succeeded','superseded'))
    ORDER BY r.created_at DESC LIMIT 20`,
        [c.e.id],
      )
    ).rows;
    return {
      slots: busy ? await available(db, c, busy, Date.now(), source) : [],
      availability: busy ? 'known' : 'unavailable',
      lessons: lessons.map((l) => ({
        id: l.id,
        startsAt: l.starts_at.toISOString(),
        duration: l.duration_minutes,
      })),
      duration: source?.duration_minutes ?? r.duration,
      notice: r.notice,
      move: r.move,
      cancel: r.cancel,
      lateCharge: r.lateCharge,
      noShowCharge: r.noShowCharge,
      pending,
    };
  });
}

function ensureCurrent(c: Context, before: Context) {
  if (
    c.connection !== before.connection ||
    c.generation !== before.generation ||
    c.e.id !== before.e.id ||
    c.version !== before.version ||
    c.timezone !== before.timezone
  )
    throw new CalendarError('settings_changed');
}

export async function submitBooking(
  token: string,
  action: Action,
  provider: CalendarProvider = new GoogleCalendarClient(),
) {
  const initial = await calendarTransaction(async (db) => {
    const c = await context(db, token);
    const prior = await previous(db, c.e, action);
    if (prior) return { c, prior, late: false };
    const late =
      action.action !== 'book' &&
      !withinNotice(Date.parse(action.expectedStartsAt), Date.now(), c.rules[action.action]);
    return { c, prior: null, late };
  });
  if (initial.prior) return initial.prior;
  const before = initial.c;
  const busy =
    action.action === 'cancel' || initial.late
      ? []
      : await loadBusy(provider, before).catch(() => {
          throw new CalendarError('calendar_busy_unknown', 503);
        });
  return calendarTransaction(async (db) => {
    const c = await context(db, token);
    ensureCurrent(c, before);
    const e = c.e,
      workspace = e.workspace_id,
      student = e.student_id;
    await lockCalendarConnection(db, c.connection, c.generation);
    const prior = await previous(db, e, action);
    if (prior) return prior;
    const source =
      action.action === 'book'
        ? undefined
        : (await ownLessons(db, c)).find((l) => l.id === action.lessonId);
    if (
      action.action !== 'book' &&
      (!source || source.starts_at.toISOString() !== action.expectedStartsAt)
    )
      throw new CalendarError('lesson_changed');
    const now = Date.now();
    const late =
      action.action !== 'book' &&
      !withinNotice(Date.parse(action.expectedStartsAt), now, c.rules[action.action]);
    if (late !== initial.late) throw new CalendarError('cutoff_changed');
    const duration = source?.duration_minutes ?? c.rules.duration;
    let operationId: string | null = null;
    if (action.action !== 'cancel') {
      if (source && source.starts_at.toISOString() === action.startsAt)
        throw new CalendarError('unchanged_time');
      if (late) {
        if (
          !withinNotice(Date.parse(action.startsAt), now, 0) ||
          Date.parse(action.startsAt) > now + c.rules.horizon * 86400000
        )
          throw new CalendarError('slot_unavailable');
      } else if (!(await available(db, c, busy, now, source)).includes(action.startsAt))
        throw new CalendarError('slot_unavailable');
    }
    if (!late) {
      if (action.action === 'book') {
        const clock = compiler(c.timezone),
          t = Date.parse(action.startsAt);
        const result = await saveCalendarSetup(
          db,
          workspace,
          student,
          c.approved_by,
          'portal:' + e.id + ':' + action.key,
          {
            title: 'English lesson',
            timezone: c.timezone,
            sendInvitation: false,
            slots: [
              {
                kind: 'one_off',
                startDate: clock.date(t),
                localTime: clock.time(t),
                durationMinutes: duration,
              },
            ],
          },
        );
        operationId = result.operations[0]!.id;
      } else if (action.action === 'cancel') {
        operationId = (
          await saveCancellation(
            db,
            workspace,
            student,
            action.lessonId,
            c.approved_by,
            action.expectedStartsAt,
          )
        ).id;
      } else {
        operationId = randomUUID();
        const payload = {
          lessonId: action.lessonId,
          expectedStartsAt: action.expectedStartsAt,
          startsAt: action.startsAt,
          duration,
          timezone: c.timezone,
          version: source!.source_version,
        };
        await db.query(
          `INSERT INTO calendar_operations
      (id,workspace_id,student_id,connection_id,connection_generation,initiating_user_id,kind,authority_policy,idempotency_key,
         request_hash,request_payload,provider_event_id)
       VALUES($1,$2,$3,$4,$5,$6,'move_lesson','initiator',$1::uuid::text,$7,$8,$9)`,
          [
            operationId,
            workspace,
            student,
            c.connection,
            c.generation,
            c.approved_by,
            hashCalendarRequest(payload),
            JSON.stringify(payload),
            source!.provider_event_id,
          ],
        );
      }
    }
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO portal_booking_requests(enrollment_id,request_key,payload_hash,
    action,lesson_id,original_start,starts_at,duration_minutes,operation_id,policy_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        e.id,
        action.key,
        hashCalendarRequest(action),
        action.action,
        source?.id ?? null,
        source?.starts_at ?? null,
        action.action === 'cancel' ? null : action.startsAt,
        duration,
        operationId,
        c.version,
      ],
    );
    return { id: inserted.rows[0]!.id, state: late ? 'review' : 'pending' };
  });
}

// The Calendar worker checks live conflicts once more immediately before writing. A lost response
// is first reconciled against the provider identity, never treated as a second booking.
type DispatchPolicy = Pick<
  Settings,
  'version' | 'rules' | 'calendar_timezone' | 'conflict_calendar_ids' | 'conflict_connection_id'
> & {
  student_id: string;
  email: string;
  booking_enabled: boolean;
  revoked_at: Date | null;
  starts_at: Date | null;
  duration_minutes: number;
  source: string | null;
  policy_version: string | null;
};

export async function assertPortalDispatch(
  db: PoolClient,
  op: CalendarOperation,
  expectedVersion?: string,
) {
  const data = (
    await db.query<DispatchPolicy>(
      `SELECT e.student_id,e.email,e.booking_enabled,e.revoked_at,r.starts_at,r.duration_minutes,r.policy_version,
      p.rules,p.version,p.conflict_calendar_ids,p.conflict_connection_id,b.provider_event_id AS source,c.calendar_timezone
      FROM portal_booking_requests r JOIN student_portal_enrollments e ON e.id=r.enrollment_id
      JOIN workspace_calendar_connections c ON c.id=$2
      LEFT JOIN portal_booking_rules p ON p.workspace_id=e.workspace_id
      LEFT JOIN calendar_lesson_bindings b ON b.lesson_id=r.lesson_id AND b.connection_id=c.id WHERE r.operation_id=$1
      FOR SHARE OF e`,
      [op.id, op.connection_id],
    )
  ).rows[0];
  if (!data) {
    if (op.kind === 'move_lesson' || op.idempotency_key.startsWith('portal:'))
      throw new CalendarError('booking_access_changed');
    return null;
  }
  if (
    process.env.STUDENT_BOOKING_ENABLED !== 'true' ||
    process.env.STUDENT_PORTAL_ENABLED !== 'true' ||
    !data.booking_enabled ||
    data.revoked_at ||
    !data.rules ||
    !permitted(data.student_id, data.email)
  )
    throw new CalendarError('booking_access_changed');
  if (expectedVersion && data.starts_at) {
    // Final fence in the brief DB transaction that marks a write. No provider call holds a row lock.
    const lock = await db.query(
      'SELECT version FROM portal_booking_rules WHERE workspace_id=$1 AND version=$2 FOR SHARE',
      [op.workspace_id, expectedVersion],
    );
    if (!lock.rowCount) throw new CalendarError('settings_changed');
  }
  if (
    data.starts_at &&
    ((data.policy_version && data.policy_version !== data.version) ||
      (expectedVersion && expectedVersion !== data.version))
  )
    throw new CalendarError('settings_changed');
  return data;
}

export async function checkPortalDispatch(op: CalendarOperation, provider: CalendarProvider) {
  const data = await calendarTransaction((db) => assertPortalDispatch(db, op));
  if (!data?.starts_at) return undefined;
  const start = data.starts_at.getTime();
  const rules = ruleSchema.parse(data.rules);
  const busy = await calendarBusy(
    provider,
    op.connection_id,
    op.connection_generation,
    data.calendar_timezone,
    start,
    1,
    conflicts(data, op.connection_id),
  );
  if (
    start <= Date.now() ||
    busy.some(
      (b) =>
        !(data.source && b.event === data.source) &&
        b.start < start + (data.duration_minutes + rules.buffer) * 60000 &&
        b.end > start - rules.buffer * 60000,
    )
  )
    throw new CalendarError('slot_unavailable');
  return data.version;
}
