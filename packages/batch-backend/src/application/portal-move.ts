import {
  CalendarError,
  type CalendarOperation,
  calendarTransaction,
  lockCalendarOperation,
} from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import type {
  CalendarProvider,
  GoogleCalendarEvent,
} from '../infrastructure/google-calendar-client.js';
import { assertCalendarStudent } from './calendar-scheduling.js';
import { calendarEventTiming, projectCalendarObservation } from './calendar-sync.js';
import {
  assertPortalDispatch,
  assertPortalLocalAdmission,
  checkPortalDispatch,
} from './portal-booking.js';
import { withScheduleNotice } from './portal-notices.js';
import { enqueueTeacherNoticeForOperation } from './teacher-notices.js';

export async function processPortalMove(
  op: CalendarOperation,
  provider: CalendarProvider,
  signal?: AbortSignal,
) {
  const data = op.request_payload;
  const eventId = op.provider_event_id;
  if (!eventId || !op.student_id || !op.initiating_user_id || !provider.move)
    throw new CalendarError('move_unavailable');
  const args = [op.connection_id, op.connection_generation, eventId] as const;
  if (signal?.aborted) throw new CalendarError('calendar_shutdown');
  const current = await provider.get(...args);
  if (
    !current ||
    current.id !== eventId ||
    current.status === 'cancelled' ||
    !current.etag ||
    current.recurrence?.length
  )
    throw new CalendarError('move_source_changed');
  const timing = calendarEventTiming(current);
  const matched = (event: GoogleCalendarEvent) =>
    event.id === eventId &&
    event.status !== 'cancelled' &&
    event.extendedProperties?.private?.eslMove === op.id &&
    calendarEventTiming(event)?.startsAt.toISOString() === data.startsAt &&
    calendarEventTiming(event)?.duration === data.duration;
  let moved = current;
  if (!op.write_attempted_at || !matched(current)) {
    if (
      current.etag !== data.version ||
      timing?.startsAt.toISOString() !== data.expectedStartsAt ||
      timing?.duration !== data.duration
    )
      throw new CalendarError('move_source_changed');
    const policy = await checkPortalDispatch(op, provider);
    await calendarTransaction(async (client) => {
      const portal = await assertPortalDispatch(client, op, policy);
      await assertWorkspaceCalendarRole(client, op.workspace_id, op.initiating_user_id!, true);
      await assertCalendarStudent(client, op.workspace_id, op.student_id!);
      await lockCalendarOperation(client, op);
      if (portal)
        await assertPortalLocalAdmission(client, op, portal, {
          enforceDailyLimit: Boolean(op.write_attempted_at),
        });
      const source = await client.query(
        `SELECT l.id FROM student_lessons l JOIN calendar_lesson_bindings b ON b.lesson_id=l.id
    WHERE l.id=$1 AND l.workspace_id=$2 AND l.student_id=$3 AND l.status='scheduled' AND l.starts_at=$4 AND l.starts_at>now()
     AND l.schedule_hidden_at IS NULL AND l.completed_by IS NULL AND NOT l.consumes_credit AND l.credit_event_id IS NULL
     AND NOT EXISTS(SELECT 1 FROM student_credit_events WHERE source_lesson_id=l.id)
     AND b.connection_id=$5 AND b.provider_event_id=$6 AND b.source_version=$7 AND b.attention_code IS NULL FOR UPDATE OF l,b`,
        [
          data.lessonId,
          op.workspace_id,
          op.student_id,
          data.expectedStartsAt,
          op.connection_id,
          eventId,
          data.version,
        ],
      );
      if (!source.rowCount) throw new CalendarError('move_source_changed');
      await client.query(
        'UPDATE calendar_operations SET write_attempted_at=coalesce(write_attempted_at,now()) WHERE id=$1',
        [op.id],
      );
    });
    if (signal?.aborted) throw new CalendarError('calendar_shutdown');
    moved = await provider.move(...args, current.etag, {
      start: { dateTime: data.startsAt, timeZone: data.timezone },
      end: {
        dateTime: new Date(
          Date.parse(String(data.startsAt)) + Number(data.duration) * 60000,
        ).toISOString(),
        timeZone: data.timezone,
      },
      extendedProperties: { private: { ...current.extendedProperties?.private, eslMove: op.id } },
    });
  }
  if (!matched(moved)) throw new CalendarError('move_confirmation_unavailable');
  await calendarTransaction(async (client) => {
    await lockCalendarOperation(client, op);
    const binding = (
      await client.query(
        `SELECT s.* FROM calendar_schedule_bindings s JOIN calendar_lesson_bindings b ON s.id=b.schedule_binding_id
    WHERE b.lesson_id=$1 AND b.connection_id=$2 AND b.provider_event_id=$3 AND s.student_id=$4 AND s.workspace_id=$5`,
        [data.lessonId, op.connection_id, eventId, op.student_id, op.workspace_id],
      )
    ).rows[0];
    if (!binding) throw new CalendarError('move_source_changed');
    await client.query(
      "SELECT set_config('app.calendar_sync','on',true),set_config('app.activity_actor_id','',true),set_config('app.user_id','',true)",
    );
    await withScheduleNotice(client, op.student_id!, () =>
      projectCalendarObservation(client, binding, moved),
    );
    const applied = await client.query(
      "SELECT id FROM student_lessons WHERE id=$1 AND starts_at=$2 AND status='scheduled'",
      [data.lessonId, data.startsAt],
    );
    if (!applied.rowCount) throw new CalendarError('move_confirmation_unavailable');
    await enqueueTeacherNoticeForOperation(client, op.id, 'moved');
    await client.query(
      `UPDATE calendar_operations SET state='succeeded',error_code=NULL,lease_token=NULL,lease_expires_at=NULL,updated_at=now()
    WHERE id=$1 AND lease_token=$2`,
      [op.id, op.lease_token],
    );
  });
}
