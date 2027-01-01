import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import type {
  CalendarIssueDto,
  CalendarLearnerBookingConflictDto,
  CalendarOperationDto,
  CalendarOperationReviewDto,
  CalendarSchedulingStatusDto,
  CalendarSetupDto,
  CalendarSetupRequestDto,
  CalendarSlotDto,
} from '@esl-pipeline/contracts';
import { calendarSetupRequestSchema } from '@esl-pipeline/contracts';

import {
  CalendarError,
  type CalendarOperation,
  calendarTransaction,
  hashCalendarRequest,
  lockCalendarConnection,
  newCalendarEventId,
  WRITE_REJECTED,
} from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import { normalizeWorkspaceTimezone, readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import { safeCalendarEventUrl } from './calendar-sync.js';
import { expandPlannedCreateOccurrences, type PlannedCreateEvent } from './portal-availability.js';
import {
  assertPortalDispatch,
  assertPortalLocalAdmission,
  isPortalWriteOperation,
  lockPortalRetryContext,
} from './portal-booking.js';

function wallParts(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
}
/** Resolve one requested wall time, rejecting both DST gaps and folds. Never expands recurrence. */
export function resolveCalendarWallTime(date: string, time: string, timezone: string): Date {
  const wall = `${date}T${time}`;
  const naive = Date.parse(`${wall}:00Z`);
  if (!Number.isFinite(naive) || new Date(naive).toISOString().slice(0, 16) !== wall)
    throw new CalendarError('invalid_local_time', 400);
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en', { timeZone: timezone });
    formatter.format(new Date());
  } catch {
    throw new CalendarError('invalid_timezone', 400);
  }
  const offsets = new Set<number>();
  for (let h = -48; h <= 48; h += 6) {
    const probe = naive + h * 3600000;
    offsets.add(Date.parse(`${wallParts(new Date(probe), timezone)}:00Z`) - probe);
  }
  const matches = [...offsets]
    .map((offset) => new Date(naive - offset))
    .filter((candidate) => wallParts(candidate, timezone) === wall);
  if (matches.length !== 1)
    throw new CalendarError(
      matches.length ? 'ambiguous_local_time' : 'nonexistent_local_time',
      400,
    );
  return matches[0]!;
}
function firstSlotDate(slot: CalendarSlotDto): string {
  const date = new Date(`${slot.startDate}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== slot.startDate)
    throw new CalendarError('invalid_date', 400);
  if (slot.kind === 'weekly')
    date.setUTCDate(date.getUTCDate() + ((slot.weekday! - date.getUTCDay() + 7) % 7));
  const first = date.toISOString().slice(0, 10);
  if (slot.endDate && first > slot.endDate) throw new CalendarError('empty_series', 400);
  return first;
}
export function calendarEventProjection(
  request: CalendarSetupRequestDto,
  slot: CalendarSlotDto,
  id: string,
  marker: string,
  requestHash: string,
  recipient: string | null,
): Record<string, unknown> {
  const startsAt = resolveCalendarWallTime(firstSlotDate(slot), slot.localTime, request.timezone);
  const end = new Date(startsAt.getTime() + slot.durationMinutes * 60000);
  const recurrence =
    slot.kind === 'weekly'
      ? [
          `RRULE:FREQ=WEEKLY;BYDAY=${['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][slot.weekday!]}${slot.endDate ? `;UNTIL=${resolveCalendarWallTime(slot.endDate, '23:59', request.timezone).toISOString().replace(/[-:]/g, '').replace('.000', '')}` : ''}`,
        ]
      : undefined;
  return {
    id,
    summary: request.title,
    start: { dateTime: startsAt.toISOString(), timeZone: request.timezone },
    end: { dateTime: end.toISOString(), timeZone: request.timezone },
    ...(recurrence ? { recurrence } : {}),
    guestsCanInviteOthers: false,
    guestsCanModify: false,
    ...(recipient ? { attendees: [{ email: recipient }] } : {}),
    extendedProperties: { private: { eslAssociation: marker, eslRequest: requestHash } },
  };
}
export const calendarOperationDto = (op: CalendarOperation): CalendarOperationDto => ({
  id: op.id,
  parentId: op.parent_id,
  kind: op.kind,
  state: op.state,
  errorCode: op.error_code,
  slotIndex: op.slot_index,
  eventUrl: op.event_url,
  ...(op.kind === 'cancel_lesson'
    ? { lessonId: op.request_payload.lessonId as string, studentId: op.student_id! }
    : {}),
});
export async function assertCalendarStudent(
  client: PoolClient,
  workspaceId: string,
  studentId: string,
): Promise<{ email: string | null }> {
  const { rows } = await client.query<{ email: string | null }>(
    'SELECT email FROM students WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL FOR SHARE',
    [studentId, workspaceId],
  );
  if (!rows[0]) throw new CalendarError('student_not_found', 404);
  return rows[0];
}
interface LearnerBookingConflict extends CalendarLearnerBookingConflictDto {
  bookingKey: string;
  operationId: string | null;
}

async function findLearnerBookingConflicts(
  client: PoolClient,
  workspaceId: string,
  connectionId: string,
  timezone: string,
  slots: CalendarSlotDto[],
  children: Array<{ index: number; event: Record<string, unknown> }>,
): Promise<LearnerBookingConflict[]> {
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs: number | null = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < children.length; i++) {
    const event = children[i]!.event as PlannedCreateEvent;
    const slot = slots[i]!;
    const startMs = Date.parse(event.start?.dateTime ?? '');
    const endMs = Date.parse(event.end?.dateTime ?? '');
    if (startMs < minStartMs) minStartMs = startMs;
    if (maxEndMs !== null) {
      if (slot.kind === 'one_off') {
        if (endMs > maxEndMs) maxEndMs = endMs;
      } else if (slot.endDate) {
        const seriesEndMs =
          resolveCalendarWallTime(slot.endDate, '23:59', timezone).getTime() +
          (slot.durationMinutes + 1) * 60_000;
        if (seriesEndMs > maxEndMs) maxEndMs = seriesEndMs;
      } else {
        maxEndMs = null;
      }
    }
  }
  if (!Number.isFinite(minStartMs)) return [];
  const rows = (
    await client.query<{
      booking_kind: 'confirmed' | 'in_flight';
      booking_key: string;
      operation_id: string | null;
      starts_at: Date;
      duration_minutes: number;
      student_name: string;
    }>(
      `SELECT
         'confirmed'::text AS booking_kind,
         'lesson:' || l.id::text AS booking_key,
         NULL::uuid AS operation_id,
         l.starts_at,
         l.duration_minutes,
         COALESCE(s.display_name,s.student) AS student_name
       FROM student_lessons l
       JOIN calendar_lesson_bindings lb ON lb.lesson_id=l.id
       JOIN calendar_schedule_bindings sb ON sb.id=lb.schedule_binding_id
       JOIN students s ON s.id=l.student_id
       WHERE l.workspace_id=$1 AND lb.connection_id=$2
         AND l.status='scheduled' AND l.schedule_hidden_at IS NULL
         AND (l.starts_at + (l.duration_minutes * interval '1 minute')) > $3::timestamptz
         AND ($4::timestamptz IS NULL OR l.starts_at < $4::timestamptz)
         AND EXISTS (
           SELECT 1 FROM portal_booking_requests r
           JOIN calendar_operations ro ON ro.id=r.operation_id
           WHERE ro.state='succeeded'
             AND (
               (r.action='book' AND r.operation_id=sb.setup_operation_id)
               OR (r.action='move' AND r.lesson_id=l.id)
             )
         )
       UNION ALL
       SELECT
         'in_flight'::text AS booking_kind,
         'op:' || o.id::text AS booking_key,
         o.id AS operation_id,
         r.starts_at,
         r.duration_minutes,
         COALESCE(s.display_name,s.student) AS student_name
       FROM portal_booking_requests r
       JOIN calendar_operations o ON o.id=r.operation_id
       JOIN student_portal_enrollments e ON e.id=r.enrollment_id
       JOIN students s ON s.id=e.student_id
       WHERE o.workspace_id=$1 AND o.connection_id=$2
         AND r.starts_at IS NOT NULL
         AND (r.starts_at + (r.duration_minutes * interval '1 minute')) > $3::timestamptz
         AND ($4::timestamptz IS NULL OR r.starts_at < $4::timestamptz)
         AND (
           o.state IN ('pending','running','retry_wait')
           OR (o.state='needs_review' AND o.write_attempted_at IS NOT NULL)
         )`,
      [
        workspaceId,
        connectionId,
        new Date(minStartMs),
        maxEndMs === null ? null : new Date(maxEndMs),
      ],
    )
  ).rows;
  if (!rows.length) return [];

  const seen = new Set<string>();
  const conflicts: LearnerBookingConflict[] = [];
  for (const row of rows) {
    const bookingStartMs = row.starts_at.getTime();
    const bookingEndMs = bookingStartMs + row.duration_minutes * 60_000;
    const bookingStartsAt = new Date(bookingStartMs).toISOString();
    const bookingEndsAt = new Date(bookingEndMs).toISOString();
    for (const child of children) {
      const occurrences = expandPlannedCreateOccurrences(
        child.event as PlannedCreateEvent,
        bookingStartMs,
        bookingEndMs,
      );
      for (const occ of occurrences) {
        if (!(occ.start < bookingEndMs && occ.end > bookingStartMs)) continue;
        const slotStartsAt = new Date(occ.start).toISOString();
        const slotEndsAt = new Date(occ.end).toISOString();
        const dedupeKey = `${child.index}:${slotStartsAt}:${slotEndsAt}:${row.booking_key}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        conflicts.push({
          slotIndex: child.index,
          slotStartsAt,
          slotEndsAt,
          bookingKind: row.booking_kind,
          bookingStartsAt,
          bookingEndsAt,
          studentName: row.student_name,
          bookingKey: row.booking_key,
          operationId: row.operation_id,
        });
      }
    }
  }
  conflicts.sort(
    (a, b) =>
      a.slotIndex - b.slotIndex ||
      a.slotStartsAt.localeCompare(b.slotStartsAt) ||
      a.bookingStartsAt.localeCompare(b.bookingStartsAt) ||
      a.bookingKind.localeCompare(b.bookingKind) ||
      a.bookingKey.localeCompare(b.bookingKey),
  );
  return conflicts;
}

export async function createCalendarSetup(
  workspaceId: string,
  studentId: string,
  userId: string,
  key: string,
  input: CalendarSetupRequestDto,
): Promise<CalendarSetupDto> {
  return calendarTransaction((client) =>
    saveCalendarSetup(client, workspaceId, studentId, userId, key, input),
  );
}
export async function saveCalendarSetup(
  client: PoolClient,
  workspaceId: string,
  studentId: string,
  userId: string,
  key: string,
  input: CalendarSetupRequestDto,
  options: { checkLearnerConflicts?: boolean } = {},
) {
  const request = calendarSetupRequestSchema.parse(input);
  const { overlapConfirmation, ...baseInput } = request;
  if (!key || key.length > 150) throw new CalendarError('invalid_idempotency_key', 400);
  await assertWorkspaceCalendarRole(client, workspaceId, userId);
  const student = await assertCalendarStudent(client, workspaceId, studentId);
  // Normalize invitation choice into the immutable payload; student email is captured once.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
    `${workspaceId}:setup:${key}`,
  ]);
  const prior = await client.query<CalendarOperation>(
    "SELECT * FROM calendar_operations WHERE workspace_id=$1 AND kind='setup' AND idempotency_key=$2",
    [workspaceId, key],
  );
  if (prior.rows[0]) {
    // Student contact changes cannot alter a previously accepted request.
    const old = prior.rows[0];
    const accepted = old.request_payload.request as CalendarSetupRequestDto;
    if (
      hashCalendarRequest({
        studentId,
        request: {
          ...baseInput,
          sendInvitation: baseInput.sendInvitation ?? accepted.sendInvitation,
        },
      }) !== hashCalendarRequest({ studentId: old.request_payload.studentId, request: accepted })
    )
      throw new CalendarError('idempotency_conflict');
    return loadSetup(client, workspaceId, old.id);
  }
  // Recovery above compares the original immutable payload before today's settings.
  // A fresh stale form must be resubmitted in the authoritative tutor clock.
  const timezone = await readWorkspaceTimezone(client, workspaceId);
  let submittedTimezone: string;
  try {
    submittedTimezone = normalizeWorkspaceTimezone(baseInput.timezone);
  } catch {
    throw new CalendarError('invalid_timezone', 400);
  }
  if (submittedTimezone !== timezone) throw new CalendarError('workspace_timezone_changed');
  const invite = baseInput.sendInvitation ?? Boolean(student.email);
  if (invite && !student.email) throw new CalendarError('invitation_email_required', 400);
  const payload = {
    studentId,
    request: { ...baseInput, sendInvitation: invite },
    recipient: invite ? student.email : null,
  };
  const hash = hashCalendarRequest(payload);
  const connectionRows = await client.query<{ id: string }>(
    "SELECT id FROM workspace_calendar_connections WHERE workspace_id=$1 AND status='connected' ORDER BY id LIMIT 1",
    [workspaceId],
  );
  if (!connectionRows.rows[0]) throw new CalendarError('calendar_required');
  const connection = await lockCalendarConnection(client, connectionRows.rows[0].id);
  const setupId = randomUUID();
  // Validate every child before storing any intent.
  const children = baseInput.slots.map((slot, index) => {
    const id = randomUUID(),
      eventId = newCalendarEventId(),
      marker = randomUUID(),
      childHash = hashCalendarRequest({ hash, index });
    return {
      id,
      eventId,
      marker,
      index,
      event: calendarEventProjection(
        { ...baseInput, timezone },
        slot,
        eventId,
        marker,
        childHash,
        payload.recipient,
      ),
      childHash,
    };
  });
  const approvedBySlot = new Map<number, string[]>();
  let confirmedOverlapToken: string | undefined;
  if (options.checkLearnerConflicts !== false) {
    const conflicts = await findLearnerBookingConflicts(
      client,
      workspaceId,
      connection.id,
      timezone,
      baseInput.slots,
      children,
    );
    if (conflicts.length > 0) {
      const confirmationToken = hashCalendarRequest({
        v: 1,
        workspaceId,
        connectionId: connection.id,
        connectionGeneration: String(connection.generation),
        studentId,
        requestHash: hash,
        conflicts: conflicts.map((c) => ({
          slotIndex: c.slotIndex,
          slotStartsAt: c.slotStartsAt,
          slotEndsAt: c.slotEndsAt,
          bookingKey: c.bookingKey,
          bookingKind: c.bookingKind,
          bookingStartsAt: c.bookingStartsAt,
          bookingEndsAt: c.bookingEndsAt,
        })),
      });
      if (overlapConfirmation !== confirmationToken) {
        const publicConflicts: CalendarLearnerBookingConflictDto[] = conflicts.map(
          ({ bookingKey: _key, operationId: _opId, ...item }) => item,
        );
        throw new CalendarError('learner_booking_conflict', 409, {
          confirmationToken,
          conflicts: publicConflicts,
        });
      }
      confirmedOverlapToken = confirmationToken;
      for (const c of conflicts) {
        if (!c.operationId) continue;
        const list = approvedBySlot.get(c.slotIndex) ?? [];
        if (!list.includes(c.operationId)) list.push(c.operationId);
        approvedBySlot.set(c.slotIndex, list);
      }
    }
  }
  const storedSetupPayload = confirmedOverlapToken
    ? { ...payload, overlapConfirmation: confirmedOverlapToken }
    : payload;
  await client.query(
    `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,student_id,initiating_user_id,authority_policy,kind,idempotency_key,request_hash,request_payload,state)
      VALUES($1,$2,$3,$4,$5,$6,'initiator','setup',$7,$8,$9,'succeeded')`,
    [
      setupId,
      workspaceId,
      connection.id,
      connection.generation,
      studentId,
      userId,
      key,
      hash,
      JSON.stringify(storedSetupPayload),
    ],
  );
  for (const child of children) {
    const approvedPortalOperations = (approvedBySlot.get(child.index) ?? []).sort();
    await client.query(
      `INSERT INTO calendar_operations(id,workspace_id,connection_id,connection_generation,student_id,initiating_user_id,authority_policy,parent_id,kind,idempotency_key,request_hash,request_payload,provider_event_id,association_marker,slot_index)
      VALUES($1,$2,$3,$4,$5,$6,'initiator',$7,'create',$8,$9,$10,$11,$12,$13)`,
      [
        child.id,
        workspaceId,
        connection.id,
        connection.generation,
        studentId,
        userId,
        setupId,
        `${key}:${child.index}`,
        child.childHash,
        JSON.stringify({
          event: child.event,
          invite,
          ...(approvedPortalOperations.length ? { approvedPortalOperations } : {}),
        }),
        child.eventId,
        child.marker,
        child.index,
      ],
    );
  }
  return loadSetup(client, workspaceId, setupId);
}
async function loadSetup(
  client: PoolClient,
  workspaceId: string,
  id: string,
): Promise<CalendarSetupDto> {
  const { rows } = await client.query<CalendarOperation>(
    'SELECT * FROM calendar_operations WHERE workspace_id=$1 AND (id=$2 OR parent_id=$2) ORDER BY slot_index NULLS FIRST',
    [workspaceId, id],
  );
  if (!rows.some((op) => op.id === id && op.kind === 'setup'))
    throw new CalendarError('setup_not_found', 404);
  return { id, operations: rows.filter((op) => op.kind !== 'setup').map(calendarOperationDto) };
}
export async function getCalendarSetup(workspaceId: string, userId: string, id: string) {
  return calendarTransaction(async (client) => {
    await assertWorkspaceCalendarRole(client, workspaceId, userId);
    return loadSetup(client, workspaceId, id);
  });
}
export async function retryCalendarOperation(workspaceId: string, userId: string, id: string) {
  return calendarTransaction(async (client) => {
    await assertWorkspaceCalendarRole(client, workspaceId, userId);
    const { rows } = await client.query<CalendarOperation>(
      'SELECT * FROM calendar_operations WHERE id=$1 AND workspace_id=$2',
      [id, workspaceId],
    );
    const op = rows[0];
    if (!op) throw new CalendarError('operation_not_found', 404);
    if (op.authority_policy === 'initiator' && (op.adopted_by ?? op.initiating_user_id) !== userId)
      throw new CalendarError('operation_adoption_required', 403);
    if (op.authority_policy === 'workspace_service')
      await assertWorkspaceCalendarRole(client, workspaceId, userId, true);
    if (!op.write_attempted_at && isPortalWriteOperation(op))
      await lockPortalRetryContext(client, op);
    await lockCalendarConnection(client, op.connection_id, op.connection_generation);
    const current = (
      await client.query<CalendarOperation>(
        'SELECT * FROM calendar_operations WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0]!;
    if (op.student_id) await assertCalendarStudent(client, workspaceId, op.student_id);
    if (current.state === 'running') throw new CalendarError('operation_in_flight');
    if (
      current.state === 'succeeded' ||
      current.state === 'superseded' ||
      current.kind === 'setup' ||
      current.error_code === WRITE_REJECTED
    )
      throw new CalendarError('operation_not_retryable');
    // Revalidate local admission only for a new write; preserve GET-first recovery when a prior write may exist.
    if (!current.write_attempted_at && isPortalWriteOperation(current)) {
      const portal = await assertPortalDispatch(client, current);
      if (portal) await assertPortalLocalAdmission(client, current, portal);
    }
    const restartDiscovery =
      typeof current.request_payload.discoveryFrom === 'string' &&
      ['cursor_expired', 'invalid_request', 'provider_pagination_cycle'].includes(
        current.error_code ?? '',
      );
    await client.query(
      `UPDATE calendar_operations SET state='pending',error_code=NULL,due_at=now(),updated_at=now(),
       request_payload=CASE WHEN $2 THEN request_payload-'pageTokens' ELSE request_payload END WHERE id=$1`,
      [id, restartDiscovery],
    );
  });
}
/** Explicit privileged review is the only API that exposes the captured invitation recipient. */
export async function reviewCalendarOperation(
  workspaceId: string,
  userId: string,
  id: string,
): Promise<CalendarOperationReviewDto> {
  return calendarTransaction(async (client) => {
    await assertWorkspaceCalendarRole(client, workspaceId, userId, true);
    const op = (
      await client.query<CalendarOperation>(
        "SELECT * FROM calendar_operations WHERE id=$1 AND workspace_id=$2 AND kind='create'",
        [id, workspaceId],
      )
    ).rows[0];
    if (!op) throw new CalendarError('operation_not_found', 404);
    const event = op.request_payload.event as {
      summary: string;
      start: { dateTime: string; timeZone: string };
      end: { dateTime: string };
      recurrence?: string[];
      attendees?: { email: string }[];
    };
    return {
      id: op.id,
      requestHash: op.request_hash,
      title: event.summary,
      startsAt: event.start.dateTime,
      endsAt: event.end.dateTime,
      timezone: event.start.timeZone,
      recurrence: event.recurrence ?? [],
      invitationRecipient: event.attendees?.[0]?.email ?? null,
    };
  });
}
export async function adoptCalendarOperation(
  workspaceId: string,
  userId: string,
  id: string,
  reviewedRequestHash: string,
): Promise<void> {
  return calendarTransaction(async (client) => {
    await assertWorkspaceCalendarRole(client, workspaceId, userId, true);
    const snapshot = (
      await client.query<CalendarOperation>(
        "SELECT * FROM calendar_operations WHERE id=$1 AND workspace_id=$2 AND kind='create'",
        [id, workspaceId],
      )
    ).rows[0];
    if (!snapshot) throw new CalendarError('operation_not_found', 404);
    if (!snapshot.write_attempted_at && isPortalWriteOperation(snapshot))
      await lockPortalRetryContext(client, snapshot);
    await lockCalendarConnection(client, snapshot.connection_id, snapshot.connection_generation);
    const op = (
      await client.query<CalendarOperation>(
        'SELECT * FROM calendar_operations WHERE id=$1 FOR UPDATE',
        [id],
      )
    ).rows[0]!;
    if (op.request_hash !== reviewedRequestHash)
      throw new CalendarError('operation_review_changed');
    if (op.state === 'running') throw new CalendarError('operation_in_flight');
    if (op.state === 'succeeded' || op.state === 'superseded' || op.error_code === WRITE_REJECTED)
      throw new CalendarError('operation_not_retryable');
    await assertCalendarStudent(client, workspaceId, op.student_id!);
    if (!op.write_attempted_at && isPortalWriteOperation(op)) {
      const portal = await assertPortalDispatch(client, op);
      if (portal) await assertPortalLocalAdmission(client, op, portal);
    }
    await client.query(
      "UPDATE calendar_operations SET adopted_by=$2,state='pending',error_code=NULL,due_at=now(),updated_at=now() WHERE id=$1",
      [id, userId],
    );
  });
}
const issueVersion = (code: string, details: CalendarIssueDto['details'] | null) =>
  hashCalendarRequest({ code, details });

export async function keepCalendarLessonRecord(
  workspaceId: string,
  userId: string,
  lessonId: string,
  reviewVersion: string,
): Promise<void> {
  await calendarTransaction(async (client) => {
    await assertWorkspaceCalendarRole(client, workspaceId, userId);
    const { rows } = await client.query<{
      attention_code: string;
      attention_details: CalendarIssueDto['details'] | null;
    }>(
      `SELECT lb.attention_code,lb.attention_details
       FROM calendar_lesson_bindings lb
       JOIN student_lessons l ON l.id=lb.lesson_id
       JOIN workspace_calendar_connections c ON c.id=lb.connection_id
       JOIN calendar_schedule_bindings b ON b.id=lb.schedule_binding_id
       WHERE lb.lesson_id=$1 AND l.workspace_id=$2 AND c.workspace_id=$2
         AND c.status<>'disconnected' AND l.starts_at<now()
         AND (lb.attention_code<>'protected_series_changed' OR b.attention_code IS DISTINCT FROM lb.attention_code)
       FOR UPDATE OF lb`,
      [lessonId, workspaceId],
    );
    const issue = rows[0];
    if (!issue || issueVersion(issue.attention_code, issue.attention_details) !== reviewVersion)
      throw new CalendarError('calendar_issue_changed');
    await client.query(
      'UPDATE calendar_lesson_bindings SET reviewed_attention=$2 WHERE lesson_id=$1',
      [lessonId, reviewVersion],
    );
  });
}

export async function getCalendarSchedulingStatus(
  workspaceId: string,
  userId: string,
): Promise<CalendarSchedulingStatusDto> {
  return calendarTransaction(async (client) => {
    const member = await client.query(
      `SELECT 1 FROM workspace_memberships m JOIN users u ON u.id=m.user_id
       WHERE m.workspace_id=$1 AND m.user_id=$2 AND u.is_active`,
      [workspaceId, userId],
    );
    if (!member.rowCount) throw new CalendarError('calendar_permission_changed', 403);
    const { rows } = await client.query(
      `SELECT c.*,g.google_email FROM workspace_calendar_connections c JOIN google_oauth_grants g ON g.id=c.grant_id WHERE c.workspace_id=$1 ORDER BY (c.status<>'disconnected') DESC,c.updated_at DESC LIMIT 1`,
      [workspaceId],
    );
    const c = rows[0];
    const ops = await client.query<CalendarOperation>(
      `SELECT o.* FROM calendar_operations o
       WHERE workspace_id=$1 AND kind<>'setup'
         AND (kind<>'cancel_lesson' OR (connection_id=$2 AND connection_generation=$3 AND state<>'superseded'))
         AND (kind<>'cancel_lesson' OR state<>'needs_review' OR EXISTS (
           SELECT 1 FROM student_lessons l
           WHERE l.id::text=o.request_payload->>'lessonId' AND l.status='scheduled' AND l.starts_at>now()
         ))
         AND (state<>'succeeded' OR updated_at>now()-interval '1 day')
       ORDER BY (kind='cancel_lesson' AND state<>'succeeded') DESC, created_at DESC LIMIT 100`,
      [workspaceId, c?.id ?? null, c?.generation ?? null],
    );
    const flags = c
      ? (
          await client.query<{
            pending: boolean;
            needs_review: boolean;
            last_applied_at: Date | null;
          }>(
            `SELECT
    EXISTS(SELECT 1 FROM calendar_operations WHERE connection_id=$1 AND connection_generation=$2 AND state IN ('pending','running','retry_wait')) AS pending,
    EXISTS(SELECT 1 FROM calendar_operations o
      WHERE connection_id=$1 AND connection_generation=$2 AND state='needs_review'
        AND (kind<>'cancel_lesson' OR EXISTS (
          SELECT 1 FROM student_lessons l
          WHERE l.id::text=o.request_payload->>'lessonId' AND l.status='scheduled' AND l.starts_at>now()
        ))) AS needs_review,
    (SELECT max(updated_at) FROM calendar_operations WHERE connection_id=$1 AND connection_generation=$2
      AND kind IN ('refresh','cancel_lesson') AND state='succeeded') AS last_applied_at`,
            [c.id, c.generation],
          )
        ).rows[0]
      : null;
    const issueLimit = 20;
    const issueRows =
      c && c.status !== 'disconnected'
        ? (
            await client.query<{
              id: string;
              student: string;
              student_id: string;
              kind: CalendarIssueDto['kind'];
              starts_at: Date | null;
              attention_code: string;
              event_url: string | null;
              historical: boolean;
              details: CalendarIssueDto['details'] | null;
              lesson: CalendarIssueDto['lesson'] | null;
            }>(
              `WITH issues AS (
             SELECT lb.lesson_id AS id, l.student_id, 'lesson' AS kind, l.starts_at,
                    lb.attention_code, lb.event_url,
                    l.starts_at<now() AND
                      (lb.attention_code<>'protected_series_changed' OR b.attention_code IS DISTINCT FROM lb.attention_code) AS historical,
                    lb.attention_details AS details,
                    jsonb_build_object('status',l.status,'consumesCredit',l.consumes_credit,
                      'durationMinutes',l.duration_minutes,'timezone',l.timezone,'title',l.title) AS lesson
             FROM calendar_lesson_bindings lb
             JOIN student_lessons l ON l.id=lb.lesson_id AND l.workspace_id=$2
             JOIN calendar_schedule_bindings b ON b.id=lb.schedule_binding_id
             WHERE lb.connection_id=$1 AND lb.attention_code IS NOT NULL AND lb.reviewed_attention IS NULL
             UNION ALL
             SELECT b.id, b.student_id, b.kind, NULL, b.attention_code, NULL, false, NULL, NULL
             FROM calendar_schedule_bindings b
             WHERE b.connection_id=$1 AND b.workspace_id=$2 AND b.attention_code IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM calendar_lesson_bindings lb
                 WHERE lb.schedule_binding_id=b.id AND lb.connection_id=b.connection_id
                   AND lb.attention_code=b.attention_code
               )
           )
           SELECT i.*, COALESCE(s.display_name,s.student) AS student FROM issues i
           JOIN students s ON s.id=i.student_id AND s.workspace_id=$2
           ORDER BY i.historical, i.starts_at DESC NULLS FIRST, i.id
           LIMIT $3`,
              [c.id, workspaceId, issueLimit + 1],
            )
          ).rows
        : [];
    const attention = issueRows.some((issue) => !issue.historical);
    const stale = Boolean(c?.last_synced_at && Date.now() - c.last_synced_at.getTime() > 180_000);
    return {
      state:
        !c || c.status === 'disconnected'
          ? 'disconnected'
          : c.status === 'reconnect_required'
            ? 'reconnect_required'
            : c.error_code || flags?.needs_review || attention
              ? 'needs_attention'
              : flags?.pending
                ? 'syncing'
                : stale
                  ? 'needs_attention'
                  : c.last_synced_at
                    ? 'synced'
                    : 'syncing',
      connectionId: c?.id ?? null,
      calendarName: c?.calendar_name ?? null,
      googleEmail: c?.google_email ?? null,
      lastSyncedAt: c?.last_synced_at?.toISOString() ?? null,
      lastAppliedAt: flags?.last_applied_at?.toISOString() ?? null,
      errorCode:
        c?.error_code ?? (stale ? 'sync_stale' : attention ? 'lesson_attention_required' : null),
      operations: ops.rows.map(calendarOperationDto),
      issues: {
        items: issueRows.slice(0, issueLimit).map((issue) => ({
          id: issue.id,
          studentName: issue.student,
          kind: issue.kind,
          startsAt: issue.starts_at?.toISOString() ?? null,
          errorCode: issue.attention_code,
          eventUrl: safeCalendarEventUrl(issue.event_url ?? undefined),
          studentId: issue.student_id,
          historical: issue.historical,
          ...(issue.details ? { details: issue.details } : {}),
          ...(issue.lesson ? { lesson: issue.lesson } : {}),
          ...(issue.historical
            ? { reviewVersion: issueVersion(issue.attention_code, issue.details) }
            : {}),
        })),
        hasMore: issueRows.length > issueLimit,
      },
    };
  });
}
