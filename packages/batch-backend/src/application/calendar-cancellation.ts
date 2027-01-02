import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import {
  CalendarError,
  type CalendarOperation,
  calendarTransaction,
  hashCalendarRequest,
  lockCalendarConnection,
  lockCalendarOperation,
} from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import {
  type CalendarProvider,
  GoogleCalendarError,
  type GoogleCalendarEvent,
} from '../infrastructure/google-calendar-client.js';
import { assertCalendarStudent, calendarOperationDto } from './calendar-scheduling.js';
import { calendarEventTiming, cancelCalendarLesson, type LessonBinding } from './calendar-sync.js';
import { assertPortalDispatch } from './portal-booking.js';
import { withScheduleNotice } from './portal-notices.js';
import { enqueueTeacherNoticeForOperation } from './teacher-notices.js';

interface CancellationTarget extends LessonBinding {
  schedule_binding_id: string;
  recurring_event_id: string | null;
  status: string;
  starts_at: Date;
  protected: boolean;
}

async function getCancellationTarget(
  client: PoolClient,
  workspaceId: string,
  studentId: string,
  lessonId: string,
  connectionId: string,
): Promise<CancellationTarget> {
  await client.query(
    'SELECT id FROM student_lessons WHERE id=$1 AND workspace_id=$2 AND student_id=$3 FOR UPDATE',
    [lessonId, workspaceId, studentId],
  );
  const { rows } = await client.query<CancellationTarget>(
    `SELECT lb.*, l.status, l.starts_at,
       (l.consumes_credit OR l.completed_by IS NOT NULL OR l.credit_event_id IS NOT NULL OR
        l.schedule_hidden_at IS NOT NULL OR
        EXISTS(SELECT 1 FROM student_credit_events c WHERE c.source_lesson_id=l.id)) AS protected
     FROM student_lessons l JOIN calendar_lesson_bindings lb ON lb.lesson_id=l.id
     WHERE l.id=$1 AND l.workspace_id=$2 AND l.student_id=$3 AND lb.connection_id=$4`,
    [lessonId, workspaceId, studentId, connectionId],
  );
  if (!rows[0]) throw new CalendarError('lesson_not_found', 404);
  return rows[0];
}

function requireUpcoming(target: CancellationTarget, expectedStartsAt: string): void {
  if (
    target.status !== 'scheduled' ||
    target.protected ||
    target.starts_at.getTime() <= Date.now() ||
    target.starts_at.toISOString() !== expectedStartsAt
  )
    throw new CalendarError('lesson_cancellation_changed');
}

export async function requestCalendarLessonCancellation(
  workspaceId: string,
  studentId: string,
  lessonId: string,
  userId: string,
  expectedStartsAt: string,
) {
  return calendarTransaction((client) =>
    saveCancellation(client, workspaceId, studentId, lessonId, userId, expectedStartsAt),
  );
}
export async function saveCancellation(
  client: PoolClient,
  workspaceId: string,
  studentId: string,
  lessonId: string,
  userId: string,
  expectedStartsAt: string,
) {
  await assertWorkspaceCalendarRole(client, workspaceId, userId);
  await assertCalendarStudent(client, workspaceId, studentId);
  const selected = (
    await client.query<{ id: string }>(
      "SELECT id FROM workspace_calendar_connections WHERE workspace_id=$1 AND status='connected'",
      [workspaceId],
    )
  ).rows[0];
  if (!selected) throw new CalendarError('calendar_required');
  const connection = await lockCalendarConnection(client, selected.id);
  const target = await getCancellationTarget(client, workspaceId, studentId, lessonId, selected.id);
  requireUpcoming(target, expectedStartsAt);
  const existing = (
    await client.query<CalendarOperation>(
      `SELECT * FROM calendar_operations
         WHERE connection_id=$1 AND connection_generation=$2 AND kind='cancel_lesson'
           AND request_payload->>'lessonId'=$3 AND state IN ('pending','running','retry_wait')
         ORDER BY created_at DESC LIMIT 1`,
      [connection.id, connection.generation, lessonId],
    )
  ).rows[0];
  if (existing) return calendarOperationDto(existing);
  const payload = { lessonId, expectedStartsAt };
  const id = randomUUID();
  await client.query(
    `UPDATE calendar_operations SET state='superseded',updated_at=now()
       WHERE connection_id=$1 AND connection_generation=$2 AND kind='cancel_lesson'
         AND request_payload->>'lessonId'=$3 AND state='needs_review'`,
    [connection.id, connection.generation, lessonId],
  );
  const { rows } = await client.query<CalendarOperation>(
    `INSERT INTO calendar_operations
         (id,workspace_id,connection_id,connection_generation,student_id,initiating_user_id,
          authority_policy,kind,idempotency_key,request_hash,request_payload,provider_event_id)
       VALUES ($1,$2,$3,$4,$5,$6,'initiator','cancel_lesson',$1::uuid::text,$7,$8,$9) RETURNING *`,
    [
      id,
      workspaceId,
      connection.id,
      connection.generation,
      studentId,
      userId,
      hashCalendarRequest(payload),
      JSON.stringify(payload),
      target.provider_event_id,
    ],
  );
  return calendarOperationDto(rows[0]!);
}

export async function processCalendarLessonCancellation(
  op: CalendarOperation,
  provider: CalendarProvider,
  signal?: AbortSignal,
): Promise<void> {
  const eventId = op.provider_event_id!;
  const args = [op.connection_id, op.connection_generation, eventId] as const;
  const readTarget = (client: PoolClient) =>
    getCancellationTarget(
      client,
      op.workspace_id,
      op.student_id!,
      op.request_payload.lessonId as string,
      op.connection_id,
    );
  if (signal?.aborted) throw new CalendarError('calendar_shutdown');
  const observed = await provider.get(...args);
  if (observed && observed.id !== eventId) throw new CalendarError('provider_identity_conflict');

  let confirmation: GoogleCalendarEvent | null = observed?.status === 'cancelled' ? observed : null;
  if (!observed && op.write_attempted_at) {
    // Verify the calendar is still readable. An exact event lookup can also return 404 for lost access.
    await provider.changes(op.connection_id, op.connection_generation, {});
    confirmation = { id: eventId, status: 'cancelled' };
  }
  if (!confirmation) {
    if (!observed?.etag) throw new CalendarError('lesson_cancellation_changed');
    const version = observed.etag;
    await calendarTransaction(async (client) => {
      await assertWorkspaceCalendarRole(client, op.workspace_id, op.initiating_user_id!);
      await assertCalendarStudent(client, op.workspace_id, op.student_id!);
      await assertPortalDispatch(client, op);
      const connection = await lockCalendarOperation(client, op);
      const target = await readTarget(client);
      requireUpcoming(target, op.request_payload.expectedStartsAt as string);
      if (
        target.provider_event_id !== eventId ||
        target.recurring_event_id !== (observed.recurringEventId ?? null) ||
        observed.recurrence?.length ||
        (target.source_version && target.source_version !== version) ||
        target.starts_at.getTime() !==
          calendarEventTiming(observed, connection.calendar_timezone)?.startsAt.getTime()
      )
        throw new CalendarError('lesson_cancellation_changed');
      await client.query(
        'UPDATE calendar_operations SET write_attempted_at=COALESCE(write_attempted_at,now()) WHERE id=$1',
        [op.id],
      );
    });
    if (signal?.aborted) throw new CalendarError('calendar_shutdown');
    try {
      await provider.cancel(...args, version);
    } catch (error) {
      if (
        error instanceof GoogleCalendarError &&
        ['not_found', 'stale_version'].includes(error.code)
      ) {
        const current = await provider.get(...args);
        if (current?.id !== eventId || current.status !== 'cancelled')
          throw new CalendarError('lesson_cancellation_changed');
        confirmation = current;
      } else throw error;
    }
    confirmation ??= { id: eventId, status: 'cancelled' };
  }

  const canceledEvent = confirmation;
  await calendarTransaction(async (client) => {
    await lockCalendarOperation(client, op);
    const target = await readTarget(client);
    if (target.provider_event_id !== eventId)
      throw new CalendarError('lesson_cancellation_changed');
    await client.query(
      "SELECT set_config('app.calendar_sync','on',true),set_config('app.activity_actor_id','',true),set_config('app.user_id','',true)",
    );
    await withScheduleNotice(client, op.student_id!, () =>
      cancelCalendarLesson(
        client,
        { id: target.schedule_binding_id },
        target,
        canceledEvent,
        new Date(),
      ),
    );
    const applied = (await readTarget(client)).status === 'canceled';
    if (applied) {
      await enqueueTeacherNoticeForOperation(client, op.id, 'canceled');
    }
    await client.query(
      `UPDATE calendar_operations SET state=$2,error_code=$3,updated_at=now(),
        lease_token=NULL,lease_expires_at=NULL WHERE id=$1`,
      [
        op.id,
        applied ? 'succeeded' : 'needs_review',
        applied ? null : 'lesson_cancellation_review',
      ],
    );
  });
}
