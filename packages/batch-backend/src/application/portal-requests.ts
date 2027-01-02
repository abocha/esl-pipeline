import type { PoolClient } from 'pg';

import {
  CalendarError,
  calendarTransaction,
  WRITE_REJECTED,
} from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import { permitted } from '../domain/portal-access.js';

const enabled = () =>
  process.env.STUDENT_PORTAL_ENABLED === 'true' && process.env.STUDENT_BOOKING_ENABLED === 'true';

type Refusal = {
  action: 'book' | 'move' | 'cancel';
  kind: string;
  state: string;
  attempted: boolean;
  errorCode: string | null;
  created: boolean;
};
const refusal = `r.action,o.kind,o.state,o.write_attempted_at IS NOT NULL AS attempted,
  o.error_code AS "errorCode",EXISTS(SELECT 1 FROM calendar_schedule_bindings b
    WHERE b.connection_id=o.connection_id AND b.provider_event_id=o.provider_event_id
      AND o.kind='create') AS created`;
const kinds = { book: 'create', move: 'move_lesson', cancel: 'cancel_lesson' };

/**
 * The worker commits write_attempted_at before every provider write, so a refused operation without
 * it changed nothing. Anything else stays with reconciliation: Google may already have the change.
 */
function neverWritten(op: Refusal) {
  return (
    op.state === 'needs_review' &&
    !op.attempted &&
    !op.created &&
    op.kind === kinds[op.action] &&
    // Google had already canceled this event, so the lesson itself needs a look.
    op.errorCode !== 'lesson_cancellation_review'
  );
}
// The request is fenced to the rules, access and lesson version it was made with,
// and one that Google rejected would only be rejected again.
const final = ['settings_changed', 'booking_access_changed', 'move_source_changed', WRITE_REJECTED];

/**
 * What learners asked for in the portal and nobody has settled: late changes that need the tutor,
 * and bookings, moves or cancellations the calendar refused. Read only.
 */
export async function readLearnerRequests(workspace: string, user: string) {
  if (!enabled()) return { requests: [] };
  return calendarTransaction(async (db) => {
    await assertWorkspaceCalendarRole(db, workspace, user, true);
    const { rows } = await db.query<
      Refusal & {
        id: string;
        studentId: string;
        studentName: string;
        email: string;
        originalStart: Date | null;
        startsAt: Date | null;
        operationId: string | null;
        upcoming: boolean;
        retryable: boolean;
      }
    >(
      // A refused booking or move still marks the calendar after its time has passed.
      `SELECT r.id,e.student_id AS "studentId",COALESCE(s.display_name,s.student) AS "studentName",e.email,
         r.original_start AS "originalStart",r.starts_at AS "startsAt",
         r.operation_id AS "operationId",coalesce(r.starts_at,r.original_start)>now() AS upcoming,
         coalesce(o.adopted_by,o.initiating_user_id)=$2 AND c.status='connected' AS retryable,
         ${refusal}
       FROM portal_booking_requests r
       JOIN student_portal_enrollments e ON e.id=r.enrollment_id
       JOIN students s ON (s.id,s.workspace_id)=(e.student_id,e.workspace_id)
       LEFT JOIN calendar_operations o ON o.id=r.operation_id
       LEFT JOIN workspace_calendar_connections c ON c.id=o.connection_id
       WHERE e.workspace_id=$1 AND r.resolved_at IS NULL
         AND (r.operation_id IS NULL OR (o.state='needs_review'
           AND (coalesce(r.starts_at,r.original_start)>now()
             OR (r.action<>'cancel' AND c.status<>'disconnected'))))
       ORDER BY coalesce(r.original_start,r.starts_at),r.id LIMIT 50`,
      [workspace, user],
    );
    return {
      requests: rows
        .filter((row) => permitted(row.studentId, row.email))
        .map((row) => ({
          id: row.id,
          studentId: row.studentId,
          studentName: row.studentName,
          action: row.action,
          originalStart: row.originalStart,
          startsAt: row.startsAt,
          operationId: row.operationId,
          errorCode: row.errorCode,
          upcoming: row.upcoming,
          canDismiss: row.operationId !== null && neverWritten(row),
          // After a write a retry first reads Google. Before one it can only help while time is left.
          canRetry:
            row.operationId !== null &&
            row.retryable &&
            (row.attempted || (row.upcoming && !final.includes(row.errorCode ?? ''))),
        })),
    };
  });
}

/** Closes a refused request that never reached Google. No lesson, credit or message changes. */
export async function dismissLearnerRequest(workspace: string, user: string, id: string) {
  if (!enabled()) throw new CalendarError('not_available', 404);
  await calendarTransaction(async (db) => {
    await assertWorkspaceCalendarRole(db, workspace, user, true);
    const operation = await lockRefusal(db, workspace, id);
    // Superseded is terminal: neither a retry from another tab nor a worker can revive it.
    // Replace the code too, because reconnecting resumes rows superseded as connection_changed.
    await db.query(
      "UPDATE calendar_operations SET state='superseded',error_code='request_dismissed',updated_at=now() WHERE id=$1",
      [operation],
    );
    await db.query('UPDATE portal_booking_requests SET resolved_at=now() WHERE id=$1', [id]);
  });
}

async function lockRefusal(db: PoolClient, workspace: string, id: string) {
  const found = (
    await db.query<{ operation: string | null; student: string; email: string }>(
      `SELECT r.operation_id AS operation,e.student_id AS student,e.email
       FROM portal_booking_requests r JOIN student_portal_enrollments e ON e.id=r.enrollment_id
       WHERE r.id=$1 AND e.workspace_id=$2`,
      [id, workspace],
    )
  ).rows[0];
  if (!found || !permitted(found.student, found.email))
    throw new CalendarError('request_not_found', 404);
  // Retry, adoption and the worker lock the same row. Judge only what is true under the lock.
  await db.query('SELECT 1 FROM calendar_operations WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [
    found.operation,
    workspace,
  ]);
  const op = (
    await db.query<Refusal & { id: string }>(
      `SELECT o.id,${refusal} FROM portal_booking_requests r
       JOIN calendar_operations o ON o.id=r.operation_id
       WHERE r.id=$1 AND o.workspace_id=$2 AND r.resolved_at IS NULL FOR UPDATE OF r`,
      [id, workspace],
    )
  ).rows[0];
  if (!op || !neverWritten(op)) throw new CalendarError('request_changed');
  return op.id;
}
