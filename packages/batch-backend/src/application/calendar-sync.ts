import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import type { CalendarIssueDto } from '@esl-pipeline/contracts';

import {
  type CalendarConnection,
  CalendarError,
  type CalendarOperation,
  calendarTransaction,
  enqueueCalendarRefresh,
  lockCalendarOperation,
} from '../domain/calendar-repository.js';
import type {
  CalendarProvider,
  GoogleCalendarEvent,
} from '../infrastructure/google-calendar-client.js';
import { GoogleCalendarError } from '../infrastructure/google-calendar-client.js';
import { withScheduleNotice } from './portal-notices.js';

const projectionWindowMs = 120 * 86_400_000;

interface ScheduleBinding {
  id: string;
  workspace_id: string;
  student_id: string;
  connection_id: string;
  provider_event_id: string;
  kind: 'one_off' | 'series';
  association_marker: string;
  source_version: string | null;
  setup_operation_id: string | null;
  attention_code: string | null;
  projected_until?: Date | null;
  provider_deleted?: boolean;
}
export interface LessonBinding {
  lesson_id: string;
  provider_event_id: string;
  original_start_time: string | null;
  provider_updated_at: Date | null;
  canceled_by_calendar: boolean;
  provider_status: string;
  source_version: string | null;
  attention_code: string | null;
  guest_hashes?: string[] | null;
}
/** Who Google can write to about this event. Null when Google left guests out of the reply. */
function guestHashes(event: GoogleCalendarEvent): string[] | null {
  if (event.attendeesOmitted) return null;
  return (event.attendees ?? []).flatMap(({ email }) =>
    email ? [createHash('sha256').update(email.trim().toLowerCase()).digest('hex')] : [],
  );
}
export function calendarEventTiming(
  event: GoogleCalendarEvent,
  contextTimezone?: string,
): { startsAt: Date; duration: number; timezone: string } | null {
  if (!event.start?.dateTime || !event.end?.dateTime || event.start.date || event.end.date)
    return null;
  // Offsets are mandatory in observations; never interpret a provider wall time in the host zone.
  if (
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(event.start.dateTime) ||
    !/(?:Z|[+-]\d{2}:\d{2})$/.test(event.end.dateTime)
  )
    return null;
  const start = new Date(event.start.dateTime),
    end = new Date(event.end.dateTime);
  const duration = (end.getTime() - start.getTime()) / 60000;
  if (
    !Number.isFinite(start.getTime()) ||
    !Number.isInteger(duration) ||
    duration <= 0 ||
    duration > 1440
  )
    return null;
  // A numeric offset establishes an instant, never a region. Prefer evidenced
  // provider event/master/calendar context and retain an offset if no zone exists.
  const offset = event.start.dateTime.match(/(Z|[+-]\d{2}:\d{2})$/)![1]!;
  return {
    startsAt: start,
    duration,
    timezone:
      event.start.timeZone ??
      event.originalStartTime?.timeZone ??
      contextTimezone ??
      (offset === 'Z' ? 'UTC' : offset),
  };
}
export function safeCalendarEventUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      ['calendar.google.com', 'www.google.com'].includes(url.hostname) &&
      !url.username &&
      !url.password
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}
function occurrenceIdentity(event: GoogleCalendarEvent): string | null {
  if (!event.originalStartTime?.dateTime) return event.originalStartTime?.date ?? null;
  const date = new Date(event.originalStartTime.dateTime);
  return Number.isFinite(date.getTime()) &&
    /(?:Z|[+-]\d{2}:\d{2})$/.test(event.originalStartTime.dateTime)
    ? date.toISOString()
    : null;
}
async function attention(
  client: PoolClient,
  bindingId: string,
  lessonId: string | null,
  code: string,
  details?: CalendarIssueDto['details'],
): Promise<void> {
  if (lessonId) {
    await client.query(
      `UPDATE calendar_lesson_bindings SET
         reviewed_attention=CASE WHEN attention_code=$2 AND attention_details IS NOT DISTINCT FROM $3::jsonb
           THEN reviewed_attention ELSE NULL END,
         attention_code=$2,attention_details=$3 WHERE lesson_id=$1`,
      [lessonId, code, details ? JSON.stringify(details) : null],
    );
  } else {
    await client.query('UPDATE calendar_schedule_bindings SET attention_code=$2 WHERE id=$1', [
      bindingId,
      code,
    ]);
  }
}
/** Caller holds operation/connection fence; same row lock as completion/session linking. */
export async function projectCalendarObservation(
  client: PoolClient,
  binding: ScheduleBinding,
  event: GoogleCalendarEvent,
  now = new Date(),
  providerTimezone?: string,
): Promise<void> {
  const original = occurrenceIdentity(event);
  if (
    binding.kind === 'series' &&
    (event.recurringEventId !== binding.provider_event_id || !original)
  ) {
    const known = await client.query<LessonBinding>(
      'SELECT * FROM calendar_lesson_bindings WHERE connection_id=$1 AND provider_event_id=$2',
      [binding.connection_id, event.id],
    );
    if (event.status === 'cancelled' && known.rows[0])
      return cancelCalendarLesson(client, binding, known.rows[0], event, now);
    await attention(client, binding.id, null, 'association_required');
    return;
  }
  const existing = (
    await client.query<LessonBinding>(
      `SELECT * FROM calendar_lesson_bindings WHERE connection_id=$1 AND (provider_event_id=$2 OR (schedule_binding_id=$3 AND original_start_time=$4)) FOR UPDATE`,
      [binding.connection_id, event.id, binding.id, original],
    )
  ).rows;
  if (existing.length > 1) {
    await attention(client, binding.id, null, 'identity_conflict');
    return;
  }
  const link = existing[0];
  if (
    link &&
    event.updated &&
    link.provider_updated_at &&
    new Date(event.updated) < link.provider_updated_at
  )
    return;
  if (
    link &&
    event.etag &&
    link.source_version === event.etag &&
    link.attention_code !== 'provider_event_missing'
  ) {
    // Lessons projected before guests were recorded learn them on the next routine refresh.
    if (link.guest_hashes === null && event.status !== 'cancelled')
      await client.query('UPDATE calendar_lesson_bindings SET guest_hashes=$2 WHERE lesson_id=$1', [
        link.lesson_id,
        guestHashes(event),
      ]);
    return;
  }
  if (event.status === 'cancelled') {
    if (link) await cancelCalendarLesson(client, binding, link, event, now);
    return;
  }
  const calendarTimezone =
    providerTimezone ??
    (
      await client.query<{ calendar_timezone: string }>(
        'SELECT calendar_timezone FROM workspace_calendar_connections WHERE id=$1',
        [binding.connection_id],
      )
    ).rows[0]?.calendar_timezone;
  const timing = calendarEventTiming(event, calendarTimezone);
  if (!timing) {
    await attention(client, binding.id, link?.lesson_id ?? null, 'unsupported_event');
    return;
  }
  const declined =
    event.attendees?.some((attendee) => attendee.responseStatus === 'declined') ?? false;
  if (!link) {
    // Only an explicit association of this exact one-off admits past history.
    // Check durable provenance here so an already-saved association can recover on refresh.
    if (timing.startsAt < now) {
      if (
        binding.kind !== 'one_off' ||
        event.id !== binding.provider_event_id ||
        event.recurringEventId ||
        event.recurrence?.length
      )
        return;
      const explicitBind = await client.query(
        `SELECT id FROM calendar_operations
         WHERE id=$1 AND kind='bind' AND state='succeeded'
           AND workspace_id=$2 AND student_id=$3 AND connection_id=$4
           AND provider_event_id=$5 AND request_payload->>'bindingId'=$6`,
        [
          binding.setup_operation_id,
          binding.workspace_id,
          binding.student_id,
          binding.connection_id,
          event.id,
          binding.id,
        ],
      );
      if (!explicitBind.rowCount) return;
    }
    const lessonId = randomUUID();
    await client.query(
      `INSERT INTO student_lessons(id,student_id,workspace_id,starts_at,timezone,duration_minutes,title,status,consumes_credit,planned_charge)
      VALUES($1,$2,$3,$4,$5,$6,$7,'scheduled',false,true)`,
      [
        lessonId,
        binding.student_id,
        binding.workspace_id,
        timing.startsAt,
        timing.timezone,
        timing.duration,
        event.summary ?? null,
      ],
    );
    await client.query(
      `INSERT INTO calendar_lesson_bindings(lesson_id,schedule_binding_id,connection_id,provider_event_id,recurring_event_id,original_start_time,source_version,provider_updated_at,provider_status,event_url,attention_code,guest_hashes)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        lessonId,
        binding.id,
        binding.connection_id,
        event.id,
        event.recurringEventId ?? null,
        original,
        event.etag ?? null,
        event.updated ?? null,
        event.status ?? 'confirmed',
        safeCalendarEventUrl(event.htmlLink),
        declined ? 'invitation_declined' : null,
        guestHashes(event),
      ],
    );
    return;
  }
  // A concurrent FK insertion can hold KEY SHARE while this waits. Take the row lock in
  // its own statement so the following READ COMMITTED snapshot sees newly committed links.
  await client.query('SELECT id FROM student_lessons WHERE id=$1 FOR UPDATE', [link.lesson_id]);
  const lesson = (
    await client.query(
      `SELECT l.*,
    EXISTS(SELECT 1 FROM student_credit_events c WHERE c.source_lesson_id=l.id OR c.id=l.credit_event_id) AS has_credit
    FROM student_lessons l WHERE l.id=$1`,
      [link.lesson_id],
    )
  ).rows[0];
  if (
    !lesson ||
    lesson.workspace_id !== binding.workspace_id ||
    lesson.student_id !== binding.student_id
  )
    throw new CalendarError('lesson_ownership_conflict');
  const changed =
    new Date(lesson.starts_at).getTime() !== timing.startsAt.getTime() ||
    lesson.duration_minutes !== timing.duration ||
    lesson.timezone !== timing.timezone ||
    lesson.title !== (event.summary ?? null) ||
    Boolean(lesson.schedule_hidden_at) ||
    lesson.status === 'canceled';
  const protectedLesson =
    lesson.status === 'completed' ||
    lesson.status === 'no_show' ||
    lesson.consumes_credit ||
    lesson.credit_event_id ||
    lesson.completed_by ||
    lesson.has_credit ||
    new Date(lesson.starts_at) < now ||
    (lesson.schedule_hidden_at && lesson.schedule_hidden_reason !== 'calendar_projection_replaced');
  if (
    changed &&
    (protectedLesson || (lesson.status === 'canceled' && !link.canceled_by_calendar))
  ) {
    await attention(client, binding.id, link.lesson_id, 'protected_lesson_changed', {
      ...(new Date(lesson.starts_at).getTime() !== timing.startsAt.getTime()
        ? { startsAt: timing.startsAt.toISOString() }
        : {}),
      ...(lesson.duration_minutes !== timing.duration ? { durationMinutes: timing.duration } : {}),
      ...(lesson.timezone !== timing.timezone ? { timezone: timing.timezone } : {}),
      ...(lesson.title !== (event.summary ?? null) ? { title: event.summary ?? null } : {}),
    });
    return;
  }
  if (changed)
    await client.query(
      `UPDATE student_lessons SET starts_at=$2,timezone=$3,duration_minutes=$4,status='scheduled',title=$5,updated_by=NULL,updated_at=now(),schedule_hidden_at=NULL,schedule_hidden_reason=NULL,schedule_hidden_by=NULL WHERE id=$1`,
      [link.lesson_id, timing.startsAt, timing.timezone, timing.duration, event.summary ?? null],
    );
  await client.query(
    `UPDATE calendar_lesson_bindings SET provider_event_id=$2,source_version=$3,provider_updated_at=$4,
       provider_status=$5,canceled_by_calendar=false,event_url=$6,
       reviewed_attention=CASE WHEN attention_code=$7 AND attention_details IS NULL THEN reviewed_attention ELSE NULL END,
       attention_code=$7,attention_details=NULL,guest_hashes=$8 WHERE lesson_id=$1`,
    [
      link.lesson_id,
      event.id,
      event.etag ?? null,
      event.updated ?? null,
      event.status ?? 'confirmed',
      safeCalendarEventUrl(event.htmlLink),
      declined ? 'invitation_declined' : null,
      guestHashes(event),
    ],
  );
}
export async function cancelCalendarLesson(
  client: PoolClient,
  binding: Pick<ScheduleBinding, 'id'>,
  link: LessonBinding,
  event: GoogleCalendarEvent,
  now: Date,
): Promise<void> {
  if (
    event.updated &&
    link.provider_updated_at &&
    new Date(event.updated) < link.provider_updated_at
  )
    return;
  // Lock before checking every accounting/lineage predicate, matching completion's lock boundary.
  const lesson = (
    await client.query('SELECT * FROM student_lessons WHERE id=$1 FOR UPDATE', [link.lesson_id])
  ).rows[0];
  if (!lesson) return;
  const refs = (
    await client.query(
      `SELECT
    EXISTS(SELECT 1 FROM student_credit_events WHERE source_lesson_id=$1 OR id=$2) AS protected`,
      [link.lesson_id, lesson.credit_event_id],
    )
  ).rows[0];
  const hasTeachingHistory =
    lesson.consumes_credit || lesson.credit_event_id || lesson.completed_by || refs.protected;
  // Series replacement already retired this occurrence. Keep its identity for restoration.
  if (
    lesson.status === 'scheduled' &&
    lesson.schedule_hidden_at &&
    lesson.schedule_hidden_reason === 'calendar_projection_replaced' &&
    link.canceled_by_calendar &&
    link.provider_status === 'cancelled' &&
    !hasTeachingHistory
  )
    return;
  if (
    lesson.status !== 'scheduled' ||
    hasTeachingHistory ||
    new Date(lesson.starts_at) < now ||
    lesson.schedule_hidden_at
  ) {
    if (lesson.status === 'canceled' && link.canceled_by_calendar) return;
    await attention(client, binding.id, link.lesson_id, 'protected_lesson_deleted');
    return;
  }
  await client.query(
    "UPDATE student_lessons SET status='canceled',updated_by=NULL,updated_at=now() WHERE id=$1",
    [link.lesson_id],
  );
  await client.query(
    `UPDATE calendar_lesson_bindings SET source_version=COALESCE($2,source_version),
       provider_updated_at=COALESCE($3,provider_updated_at),provider_status='cancelled',
       canceled_by_calendar=true,attention_code=NULL,attention_details=NULL,reviewed_attention=NULL WHERE lesson_id=$1`,
    [link.lesson_id, event.etag ?? null, event.updated ?? null],
  );
}
async function fencedProjection(
  op: CalendarOperation,
  fn: (client: PoolClient, connection: CalendarConnection) => Promise<void>,
): Promise<void> {
  await calendarTransaction(async (client) => {
    const connection = await lockCalendarOperation(client, op);
    await client.query(
      "SELECT set_config('app.calendar_sync','on',true),set_config('app.activity_actor_id','',true),set_config('app.user_id','',true)",
    );
    await fn(client, connection);
    await client.query(
      "UPDATE calendar_operations SET lease_expires_at=now()+interval '60 seconds',updated_at=now() WHERE id=$1 AND lease_token=$2",
      [op.id, op.lease_token],
    );
  });
}
async function matchingCalendarStudent(
  client: PoolClient,
  connection: CalendarConnection,
  event: GoogleCalendarEvent,
  from: Date,
  until: Date,
): Promise<string | undefined> {
  if (
    event.status === 'cancelled' ||
    event.attendeesOmitted ||
    event.recurringEventId ||
    event.recurrence?.length ||
    event.extendedProperties?.private?.eslAssociation
  )
    return;
  const startsAt = calendarEventTiming(event)?.startsAt;
  if (!startsAt || startsAt < from || startsAt >= until) return;
  const emails = (event.attendees ?? [])
    .map((attendee) => attendee.email?.trim().toLowerCase())
    .filter(Boolean);
  if (!emails.length) return;

  // Operational emails can be shared. Require exactly one active matching student.
  const { rows: students } = await client.query<{ id: string }>(
    `SELECT id FROM students WHERE workspace_id=$1 AND archived_at IS NULL
      AND lower(email)=ANY($2::text[]) LIMIT 2 FOR SHARE`,
    [connection.workspace_id, emails],
  );
  return students.length === 1 ? students[0]!.id : undefined;
}

// Called under the connection fence when scheduling and again before publishing ownership.
async function canAutoLinkBooking(
  client: PoolClient,
  connectionId: string,
  eventId: string,
): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 WHERE NOT EXISTS (
      SELECT 1 FROM calendar_schedule_bindings WHERE connection_id=$1 AND provider_event_id=$2)
      AND NOT EXISTS (
        SELECT 1 FROM calendar_lesson_bindings WHERE connection_id=$1 AND provider_event_id=$2)
      AND NOT EXISTS (
        SELECT 1 FROM calendar_operations WHERE connection_id=$1 AND provider_event_id=$2
          AND kind IN ('bind','create'))`,
    [connectionId, eventId],
  );
  return Boolean(result.rowCount);
}

async function enqueueCalendarBookingCheck(
  client: PoolClient,
  connection: CalendarConnection,
  event: GoogleCalendarEvent,
  from: Date,
  until: Date,
): Promise<void> {
  if (!(await matchingCalendarStudent(client, connection, event, from, until))) return;
  if (!(await canAutoLinkBooking(client, connection.id, event.id))) return;
  const id = randomUUID();
  await client.query(
    `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,authority_policy,kind,idempotency_key,request_hash,request_payload,provider_event_id)
     SELECT $1::uuid,$2,$3,$4,'workspace_service','refresh',$1::uuid::text,$1::uuid::text,$5,$6
     WHERE NOT EXISTS (SELECT 1 FROM calendar_operations WHERE connection_id=$3
       AND connection_generation=$4 AND provider_event_id=$6 AND kind='refresh'
       AND request_payload ? 'autoLinkUntil' AND state IN ('pending','running','retry_wait'))`,
    [
      id,
      connection.workspace_id,
      connection.id,
      connection.generation,
      JSON.stringify({ autoLinkUntil: until.toISOString() }),
      event.id,
    ],
  );
}

async function processCalendarBookingCheck(
  op: CalendarOperation,
  provider: CalendarProvider,
  eventId: string,
  until: Date,
): Promise<void> {
  await calendarTransaction((client) => lockCalendarOperation(client, op));
  const event = await provider.get(op.connection_id, op.connection_generation, eventId);
  if (!event) return;
  if (event.id !== eventId) throw new CalendarError('provider_identity_conflict');

  await fencedProjection(op, async (client, current) => {
    const now = new Date();
    const studentId = await matchingCalendarStudent(client, current, event, now, until);
    if (!studentId || !(await canAutoLinkBooking(client, current.id, event.id))) return;

    const { rows } = await client.query<ScheduleBinding>(
      `INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker,source_version,next_projection_at)
       VALUES($1,$2,$3,$4,$5,'one_off',$6,$7,now()+interval '1 day')
       ON CONFLICT(connection_id,provider_event_id) DO NOTHING RETURNING *`,
      [
        randomUUID(),
        current.workspace_id,
        studentId,
        current.id,
        event.id,
        randomUUID(),
        event.etag ?? null,
      ],
    );
    const binding = rows[0];
    if (binding)
      await withScheduleNotice(client, studentId, () =>
        projectCalendarObservation(client, binding, event, now, current.calendar_timezone),
      );
  });
}

function syncPageTokens(op: CalendarOperation): string[] {
  return Array.isArray(op.request_payload.pageTokens)
    ? op.request_payload.pageTokens.filter((item): item is string => typeof item === 'string')
    : [];
}

async function continueSyncPage(
  client: PoolClient,
  op: CalendarOperation,
  previousTokens: string[],
  nextPageToken: string,
): Promise<void> {
  await client.query(
    "UPDATE calendar_operations SET state='pending',lease_token=NULL,lease_expires_at=NULL,due_at=now(),request_payload=jsonb_set(request_payload,'{pageTokens}',$2::jsonb) WHERE id=$1",
    [op.id, JSON.stringify([...previousTokens.slice(-1000), nextPageToken])],
  );
}

async function processCalendarDiscovery(
  op: CalendarOperation,
  provider: CalendarProvider,
  from: Date,
): Promise<void> {
  const connection = await calendarTransaction((client) => lockCalendarOperation(client, op));
  const until = new Date(from.getTime() + projectionWindowMs);
  const previousTokens = syncPageTokens(op);
  const pageToken = previousTokens.at(-1);
  const page = await provider.listEvents(connection.id, String(connection.generation), {
    timeMin: from.toISOString(),
    timeMax: until.toISOString(),
    ...(pageToken ? { pageToken } : {}),
  });
  if (page.nextPageToken && previousTokens.includes(page.nextPageToken))
    throw new CalendarError('provider_pagination_cycle');

  await fencedProjection(op, async (client, current) => {
    const earliest = new Date(Math.max(from.getTime(), Date.now()));
    for (const event of page.items)
      await enqueueCalendarBookingCheck(client, current, event, earliest, until);

    if (page.nextPageToken) {
      await continueSyncPage(client, op, previousTokens, page.nextPageToken);
    } else {
      await client.query(
        "UPDATE calendar_operations SET state='succeeded',lease_token=NULL,lease_expires_at=NULL,error_code=NULL,updated_at=now() WHERE id=$1",
        [op.id],
      );
      await client.query(
        `UPDATE calendar_operations SET state='superseded',updated_at=now()
         WHERE connection_id=$1 AND connection_generation=$2 AND kind='sync'
           AND request_payload ? 'discoveryFrom' AND state='needs_review'`,
        [current.id, current.generation],
      );
    }
  });
}

export async function processCalendarSync(
  op: CalendarOperation,
  provider: CalendarProvider,
): Promise<void> {
  if (typeof op.request_payload.discoveryFrom === 'string') {
    return processCalendarDiscovery(op, provider, new Date(op.request_payload.discoveryFrom));
  }
  const connection = await calendarTransaction((client) => lockCalendarOperation(client, op));
  let page;
  try {
    page = await provider.changes(connection.id, String(connection.generation), {
      ...(connection.sync_token ? { syncToken: connection.sync_token } : {}),
      ...(connection.sync_page_token ? { pageToken: connection.sync_page_token } : {}),
    });
  } catch (error) {
    if (error instanceof GoogleCalendarError && error.code === 'cursor_expired') {
      await fencedProjection(op, async (client) => {
        await client.query(
          "UPDATE workspace_calendar_connections SET sync_token=NULL,sync_page_token=NULL,error_code='rebaselining' WHERE id=$1",
          [connection.id],
        );
        await client.query(
          "UPDATE calendar_operations SET state='pending',lease_token=NULL,lease_expires_at=NULL,due_at=now() WHERE id=$1",
          [op.id],
        );
      });
      return;
    }
    throw error;
  }
  await fencedProjection(op, async (client, current) => {
    const previousTokens = syncPageTokens(op);
    if (
      page.nextPageToken &&
      (page.nextPageToken === current.sync_page_token ||
        previousTokens.includes(page.nextPageToken))
    )
      throw new CalendarError('provider_pagination_cycle');
    const from = new Date();
    const until = new Date(from.getTime() + projectionWindowMs);
    for (const event of page.items) {
      const ids = (
        await client.query<{ id: string }>(
          `SELECT DISTINCT b.id FROM calendar_schedule_bindings b LEFT JOIN calendar_lesson_bindings l ON l.schedule_binding_id=b.id
        WHERE b.connection_id=$1 AND (b.provider_event_id=$2 OR b.provider_event_id=$3 OR l.provider_event_id=$2)`,
          [current.id, event.id, event.recurringEventId ?? null],
        )
      ).rows;
      for (const { id } of ids) {
        const binding = (
          await client.query<ScheduleBinding>(
            'SELECT * FROM calendar_schedule_bindings WHERE id=$1',
            [id],
          )
        ).rows[0]!;
        if (binding.kind === 'series') {
          // Keep feed-only tombstones durable with the refresh intent. Applying them before
          // all pages/related masters arrive exposes canceled/recreated implementation rows.
          await enqueueCalendarRefresh(client, current, id);
          await client.query(
            `UPDATE calendar_operations SET request_payload=jsonb_set(request_payload,'{observations}',
              COALESCE(request_payload->'observations','{}'::jsonb) || jsonb_build_object($3::text,$4::jsonb))
             WHERE connection_id=$1 AND kind='refresh' AND request_payload->>'bindingId'=$2 AND state IN ('pending','retry_wait')`,
            [current.id, id, event.id, JSON.stringify(event)],
          );
          continue;
        }
        const projectOne = () =>
          withScheduleNotice(client, binding.student_id, () =>
            projectCalendarObservation(
              client,
              binding,
              event,
              new Date(),
              page.timeZone ?? current.calendar_timezone,
            ),
          );
        // Tombstones may no longer be readable through events.get. Apply their authoritative
        // evidence in the same commit as the page checkpoint, then retain refresh work.
        if (event.status === 'cancelled') {
          await projectOne();
          if (event.id === binding.provider_event_id) {
            await client.query(
              "UPDATE calendar_schedule_bindings SET next_projection_at='infinity',source_version=$2 WHERE id=$1",
              [id, event.etag ?? null],
            );
            continue;
          }
        } else if (event.id !== binding.provider_event_id || binding.kind === 'one_off')
          await projectOne();
        await enqueueCalendarRefresh(client, current, id);
      }
      const marker = event.extendedProperties?.private?.eslAssociation;
      if (!ids.length && marker) {
        // A registered marker + durable request hash establishes student ownership only.
        // A split or a copy remains a distinct provider series; never merge occurrences.
        const source = (
          await client.query<ScheduleBinding>(
            `SELECT b.* FROM calendar_schedule_bindings b JOIN calendar_operations o ON o.id=b.setup_operation_id
           WHERE b.connection_id=$1 AND b.association_marker=$2 AND b.kind='series'
             AND o.kind='create' AND o.state='succeeded' AND o.request_hash=$3
             AND o.student_id=b.student_id AND o.workspace_id=b.workspace_id`,
            [current.id, marker, event.extendedProperties?.private?.eslRequest ?? null],
          )
        ).rows[0];
        if (
          source &&
          event.status !== 'cancelled' &&
          !event.recurringEventId &&
          event.recurrence?.length &&
          calendarEventTiming(event)
        ) {
          await client.query(
            `INSERT INTO calendar_schedule_bindings(id,workspace_id,student_id,connection_id,provider_event_id,kind,association_marker,setup_operation_id)
             VALUES($1,$2,$3,$4,$5,'series',$6,$7) ON CONFLICT(connection_id,provider_event_id) DO NOTHING`,
            [
              randomUUID(),
              source.workspace_id,
              source.student_id,
              current.id,
              event.id,
              randomUUID(),
              source.setup_operation_id,
            ],
          );
          await enqueueCalendarRefresh(client, current, source.id);
        } else
          await client.query(
            "UPDATE calendar_schedule_bindings SET attention_code='association_provenance_conflict' WHERE connection_id=$1 AND association_marker=$2",
            [current.id, marker],
          );
      } else if (!ids.length) {
        await enqueueCalendarBookingCheck(client, current, event, from, until);
      }
    }
    if (page.nextPageToken) {
      await client.query(
        'UPDATE workspace_calendar_connections SET sync_page_token=$2 WHERE id=$1',
        [current.id, page.nextPageToken],
      );
      await continueSyncPage(client, op, previousTokens, page.nextPageToken);
    } else {
      if (!page.nextSyncToken) throw new GoogleCalendarError('invalid_provider_response');
      // A full rebaseline revisits every known binding, preserving its ledger and identity.
      if (!current.sync_token) {
        const bindings = await client.query<{ id: string }>(
          'SELECT id FROM calendar_schedule_bindings WHERE connection_id=$1',
          [current.id],
        );
        for (const binding of bindings.rows)
          await enqueueCalendarRefresh(client, current, binding.id);
      }
      await client.query(
        "UPDATE workspace_calendar_connections SET sync_token=$2,sync_page_token=NULL,last_synced_at=now(),next_sync_at=now()+interval '60 seconds',error_code=NULL WHERE id=$1",
        [current.id, page.nextSyncToken],
      );
      await client.query(
        "UPDATE calendar_operations SET state='succeeded',lease_token=NULL,lease_expires_at=NULL,error_code=NULL WHERE id=$1",
        [op.id],
      );
    }
  });
}
export async function processCalendarRefresh(
  op: CalendarOperation,
  provider: CalendarProvider,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new CalendarError('calendar_shutdown');
  if (op.provider_event_id && typeof op.request_payload.autoLinkUntil === 'string') {
    return processCalendarBookingCheck(
      op,
      provider,
      op.provider_event_id,
      new Date(op.request_payload.autoLinkUntil),
    );
  }
  const binding = await calendarTransaction(async (client) => {
    await lockCalendarOperation(client, op);
    return (
      await client.query<ScheduleBinding>(
        'SELECT * FROM calendar_schedule_bindings WHERE id=$1 AND connection_id=$2',
        [op.request_payload.bindingId, op.connection_id],
      )
    ).rows[0];
  });
  if (!binding) throw new CalendarError('binding_not_found');
  if (binding.kind === 'series') {
    await projectCalendarSeriesFamily(op, binding, provider, signal);
    return;
  }
  const master = await provider.get(
    op.connection_id,
    op.connection_generation,
    binding.provider_event_id,
  );
  if (!master) {
    await fencedProjection(op, async (client) => {
      const linked = (
        await client.query<LessonBinding>(
          'SELECT * FROM calendar_lesson_bindings WHERE schedule_binding_id=$1',
          [binding.id],
        )
      ).rows[0];
      if (
        linked?.provider_status === 'cancelled' ||
        linked?.attention_code === 'protected_lesson_deleted'
      )
        return;
      await attention(client, binding.id, linked?.lesson_id ?? null, 'provider_event_missing');
    });
    return;
  }
  if (master.id !== binding.provider_event_id)
    throw new CalendarError('provider_identity_conflict');
  if (master.status === 'cancelled') {
    await fencedProjection(op, async (client) => {
      const links = (
        await client.query<LessonBinding>(
          'SELECT * FROM calendar_lesson_bindings WHERE schedule_binding_id=$1 ORDER BY lesson_id',
          [binding.id],
        )
      ).rows;
      await withScheduleNotice(client, binding.student_id, async () => {
        for (const link of links)
          await cancelCalendarLesson(client, binding, link, master, new Date());
      });
    });
    return;
  }
  if (binding.kind === 'one_off') {
    await fencedProjection(op, async (client) => {
      await withScheduleNotice(client, binding.student_id, () =>
        projectCalendarObservation(client, binding, master),
      );
      await client.query(
        "UPDATE calendar_schedule_bindings SET attention_code=NULL WHERE id=$1 AND attention_code='provider_event_missing'",
        [binding.id],
      );
    });
    return;
  }
}

/** A family shares exact durable creation provenance, never inferred occurrence identity. */
async function projectCalendarSeriesFamily(
  op: CalendarOperation,
  binding: ScheduleBinding,
  provider: CalendarProvider,
  signal?: AbortSignal,
): Promise<void> {
  const snapshot = await calendarTransaction(async (client) => {
    const current = await lockCalendarOperation(client, op);
    if (current.sync_page_token) throw new GoogleCalendarError('provider_unavailable', true);
    const family = (
      await client.query<ScheduleBinding>(
        `SELECT *,next_projection_at='infinity'::timestamptz AS provider_deleted FROM calendar_schedule_bindings WHERE connection_id=$1 AND kind='series'
       AND (id=$2 OR ($3::uuid IS NOT NULL AND setup_operation_id=$3 AND student_id=$4)) ORDER BY id LIMIT 33`,
        [binding.connection_id, binding.id, binding.setup_operation_id, binding.student_id],
      )
    ).rows;
    if (family.length > 32) throw new CalendarError('provider_projection_limit');
    const ids = family.map((item) => item.id);
    const known = (
      await client.query<
        LessonBinding & {
          schedule_binding_id: string;
          lesson_status: string;
          schedule_hidden_at: Date | null;
        }
      >(
        `SELECT b.*,l.status AS lesson_status,l.schedule_hidden_at
       FROM calendar_lesson_bindings b JOIN student_lessons l ON l.id=b.lesson_id
       WHERE b.schedule_binding_id=ANY($1::uuid[]) AND l.starts_at>=now() ORDER BY b.lesson_id LIMIT 1001`,
        [ids],
      )
    ).rows;
    if (known.length > 1000) throw new CalendarError('provider_projection_limit');
    const pending = (
      await client.query<{ request_payload: Record<string, unknown> }>(
        `SELECT request_payload FROM calendar_operations WHERE connection_id=$1 AND connection_generation=$2
       AND kind='refresh' AND state IN ('pending','retry_wait','running') AND request_payload->>'bindingId'=ANY($3::text[]) ORDER BY created_at`,
        [op.connection_id, op.connection_generation, ids],
      )
    ).rows;
    const observations = new Map<string, GoogleCalendarEvent>();
    for (const row of pending)
      for (const event of Object.values(row.request_payload.observations ?? {})) {
        const value = event as GoogleCalendarEvent;
        if (value?.id) observations.set(value.id, value);
      }
    return { family, known, observations };
  });
  const now = new Date(),
    timeMin = now.toISOString(),
    timeMax = new Date(now.getTime() + projectionWindowMs).toISOString();
  const collections: {
    binding: ScheduleBinding;
    master: GoogleCalendarEvent;
    events: Map<string, GoogleCalendarEvent>;
    missing: Set<string>;
    timezone?: string;
  }[] = [];
  const renewLease = () => fencedProjection(op, async () => {});
  for (const item of snapshot.family) {
    if (signal?.aborted) throw new CalendarError('calendar_shutdown');
    const master =
      (await provider.get(op.connection_id, op.connection_generation, item.provider_event_id)) ??
      snapshot.observations.get(item.provider_event_id) ??
      (item.provider_deleted
        ? {
            id: item.provider_event_id,
            status: 'cancelled',
            etag: item.source_version ?? undefined,
          }
        : undefined);
    await renewLease();
    if (!master || master.id !== item.provider_event_id)
      throw new GoogleCalendarError('provider_unavailable', true);
    const events = new Map<string, GoogleCalendarEvent>(),
      missing = new Set<string>(),
      tokens = new Set<string>();
    let token: string | undefined;
    let timezone = master.start?.timeZone;
    if (master.status !== 'cancelled')
      do {
        if (signal?.aborted) throw new CalendarError('calendar_shutdown');
        const page = await provider.instances(
          op.connection_id,
          op.connection_generation,
          item.provider_event_id,
          { timeMin, timeMax, ...(token ? { pageToken: token } : {}) },
        );
        await renewLease();
        timezone ??= page.timeZone;
        for (const event of page.items) {
          if (event.recurringEventId !== item.provider_event_id || !occurrenceIdentity(event))
            throw new CalendarError('provider_identity_conflict');
          events.set(event.id, event);
        }
        if (events.size > 8000) throw new CalendarError('provider_projection_limit');
        token = page.nextPageToken;
        if (token) {
          if (tokens.has(token)) throw new CalendarError('provider_pagination_cycle');
          tokens.add(token);
          if (tokens.size >= 32) throw new CalendarError('provider_projection_limit');
        }
      } while (token);
    for (const link of snapshot.known.filter((link) => link.schedule_binding_id === item.id)) {
      if (events.has(link.provider_event_id)) continue;
      if (master.status === 'cancelled') {
        missing.add(link.lesson_id);
        continue;
      }
      const event =
        (await provider.get(op.connection_id, op.connection_generation, link.provider_event_id)) ??
        snapshot.observations.get(link.provider_event_id);
      await renewLease();
      if (event && event.id !== link.provider_event_id)
        throw new CalendarError('provider_identity_conflict');
      if (event) events.set(event.id, event);
      else {
        const original = link.original_start_time ? new Date(link.original_start_time) : null;
        if (original && original >= now && original < new Date(timeMax))
          missing.add(link.lesson_id);
        else throw new GoogleCalendarError('provider_unavailable', true);
      }
    }
    // Retry the whole observation if Google changed a master during pagination.
    const latest = await provider.get(
      op.connection_id,
      op.connection_generation,
      item.provider_event_id,
    );
    await renewLease();
    if ((!latest && master.status !== 'cancelled') || (latest && latest.etag !== master.etag))
      throw new GoogleCalendarError('provider_unavailable', true);
    collections.push({ binding: item, master, events, missing, timezone });
  }
  const publishFamily = async (client: PoolClient, current: CalendarConnection) => {
    const lost = snapshot.known.filter((link) => {
      // An earlier exact cancellation is part of lesson history, even when a sibling or
      // a new series occurrence is visible. Hidden replacement rows remain eligible to restore.
      if (
        link.lesson_status === 'canceled' &&
        link.canceled_by_calendar &&
        !link.schedule_hidden_at
      )
        return false;
      const collection = collections.find((item) => item.binding.id === link.schedule_binding_id)!;
      const event = collection.events.get(link.provider_event_id);
      return collection.missing.has(link.lesson_id) || event?.status === 'cancelled';
    });
    // A restored replacement or a new identity within previously projected coverage is
    // replacement evidence. Live siblings and expansion beyond that range are routine.
    const replacing = collections.some((collection) =>
      [...collection.events.values()].some((event) => {
        if (event.status === 'cancelled') return false;
        const original = occurrenceIdentity(event);
        const previous = snapshot.known.find(
          (link) =>
            link.provider_event_id === event.id ||
            (link.schedule_binding_id === collection.binding.id &&
              link.original_start_time === original),
        );
        if (previous) return previous.canceled_by_calendar && previous.schedule_hidden_at !== null;
        return (
          !collection.binding.projected_until ||
          Boolean(original && Date.parse(original) < collection.binding.projected_until.getTime())
        );
      }),
    );
    if (replacing && lost.length) {
      const eligible = [];
      for (const link of lost) {
        if (await canReplaceCalendarProjection(client, link, now)) eligible.push(link);
        else {
          for (const item of snapshot.family)
            await attention(client, item.id, null, 'protected_series_changed');
          await attention(
            client,
            link.schedule_binding_id,
            link.lesson_id,
            'protected_series_changed',
          );
          return;
        }
      }
      for (const link of eligible) {
        await client.query(
          `UPDATE student_lessons SET schedule_hidden_at=now(),schedule_hidden_reason='calendar_projection_replaced',updated_by=NULL,updated_at=now() WHERE id=$1`,
          [link.lesson_id],
        );
        await client.query(
          "UPDATE calendar_lesson_bindings SET provider_status='cancelled',canceled_by_calendar=true,source_version=NULL,attention_code=NULL,attention_details=NULL,reviewed_attention=NULL WHERE lesson_id=$1",
          [link.lesson_id],
        );
      }
    }
    for (const collection of collections) {
      const item = collection.binding;
      for (const event of collection.events.values()) {
        if (
          replacing &&
          lost.some(
            (link) => link.schedule_binding_id === item.id && link.provider_event_id === event.id,
          )
        )
          continue;
        await projectCalendarObservation(
          client,
          item,
          event,
          now,
          collection.timezone ?? current.calendar_timezone,
        );
      }
      if (!replacing)
        for (const link of snapshot.known.filter((link) => collection.missing.has(link.lesson_id)))
          await cancelCalendarLesson(
            client,
            item,
            link,
            { id: link.provider_event_id, status: 'cancelled', updated: collection.master.updated },
            now,
          );
      await client.query(
        `UPDATE calendar_schedule_bindings SET projected_until=$2,next_projection_at=CASE WHEN $4 THEN 'infinity'::timestamptz ELSE now()+interval '1 day' END,source_version=$3,
         attention_code=CASE WHEN attention_code IN ('association_required','protected_series_changed') THEN NULL ELSE attention_code END WHERE id=$1`,
        [
          item.id,
          timeMax,
          collection.master.etag ?? null,
          collection.master.status === 'cancelled',
        ],
      );
    }
  };
  await fencedProjection(op, async (client, current) => {
    if (current.sync_page_token) throw new GoogleCalendarError('provider_unavailable', true);
    const latestFamily = (
      await client.query<{ id: string }>(
        `SELECT id FROM calendar_schedule_bindings WHERE connection_id=$1 AND kind='series'
       AND (id=$2 OR ($3::uuid IS NOT NULL AND setup_operation_id=$3 AND student_id=$4)) ORDER BY id`,
        [binding.connection_id, binding.id, binding.setup_operation_id, binding.student_id],
      )
    ).rows;
    if (
      latestFamily.map((item) => item.id).join(':') !==
      snapshot.family.map((item) => item.id).join(':')
    )
      throw new GoogleCalendarError('provider_unavailable', true);
    // Keep authoritative deletion evidence even when protected history pauses this batch.
    // Later refreshes must not depend on an unfinished operation retaining its feed payload.
    for (const collection of collections)
      if (collection.master.status === 'cancelled')
        await client.query(
          "UPDATE calendar_schedule_bindings SET next_projection_at='infinity',source_version=$2 WHERE id=$1",
          [collection.binding.id, collection.master.etag ?? null],
        );
    // Extending an already projected series is routine. A new series is announced once.
    const projected = snapshot.family.flatMap((item) =>
      item.projected_until ? [item.projected_until.getTime()] : [],
    );
    await withScheduleNotice(
      client,
      binding.student_id,
      () => publishFamily(client, current),
      projected.length ? new Date(Math.max(...projected)) : null,
    );
  });
}

async function canReplaceCalendarProjection(
  client: PoolClient,
  link: LessonBinding,
  now: Date,
): Promise<boolean> {
  await client.query('SELECT id FROM student_lessons WHERE id=$1 FOR UPDATE', [link.lesson_id]);
  // Read after the row lock: an FK/source writer may have committed while we waited.
  const row = (
    await client.query(
      `SELECT l.*,
      EXISTS(SELECT 1 FROM student_credit_events c WHERE c.source_lesson_id=l.id OR c.id=l.credit_event_id) OR
      EXISTS(SELECT 1 FROM assignment_sessions a WHERE a.lesson_id=l.id OR (a.student_id=l.student_id AND jsonb_path_exists(to_jsonb(a),'$.** ? (@ == $lesson)',jsonb_build_object('lesson',l.id::text)))) OR
      EXISTS(SELECT 1 FROM student_material_lessons WHERE lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM prompt_packages p WHERE p.lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM drafts d WHERE d.lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM jobs j WHERE j.lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM homework_memory_entries h WHERE h.lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM student_profile_candidates p WHERE p.source_lesson_id=l.id) OR
      EXISTS(SELECT 1 FROM student_reminder_preferences r WHERE r.workspace_id=l.workspace_id AND
        (r.latest_hidden_lesson_followup_lesson_id=l.id OR r.latest_hidden_lesson_followup_key LIKE '%'||l.id::text||'%'
         OR EXISTS(SELECT 1 FROM unnest(r.hidden_lesson_followup_keys) k WHERE k LIKE '%'||l.id::text||'%'))) OR
      EXISTS(SELECT 1 FROM student_activity a WHERE a.workspace_id=l.workspace_id
        AND (a.entity_id=l.id OR jsonb_path_exists(a.payload,'$.** ? (@ == $lesson)',jsonb_build_object('lesson',l.id::text)))
        AND NOT(a.entity_id=l.id AND a.actor_kind='system' AND a.type IN ('lesson_created','lesson_changed','lesson_canceled','lesson_restored')))
      AS protected FROM student_lessons l WHERE l.id=$1`,
      [link.lesson_id],
    )
  ).rows[0];
  return Boolean(
    row &&
      !row.protected &&
      !row.consumes_credit &&
      !row.credit_event_id &&
      !row.completed_by &&
      new Date(row.starts_at) >= now &&
      (row.status === 'scheduled' || (row.status === 'canceled' && link.canceled_by_calendar)) &&
      (!row.schedule_hidden_at || row.schedule_hidden_reason === 'calendar_projection_replaced'),
  );
}
