import { calendarTransaction } from '../domain/calendar-repository.js';
import { assertWorkspaceCalendarRole } from '../domain/google-connection-repository.js';
import { permitted } from '../domain/portal-access.js';

/**
 * What learners asked for in the portal and nobody has settled: late changes that need the tutor,
 * and future bookings, moves or cancellations the calendar refused. Read only.
 */
export async function readLearnerRequests(workspace: string, user: string) {
  if (
    process.env.STUDENT_PORTAL_ENABLED !== 'true' ||
    process.env.STUDENT_BOOKING_ENABLED !== 'true'
  )
    return { requests: [] };
  return calendarTransaction(async (db) => {
    await assertWorkspaceCalendarRole(db, workspace, user, true);
    const { rows } = await db.query<{
      id: string;
      studentId: string;
      studentName: string;
      email: string;
      action: 'book' | 'move' | 'cancel';
      originalStart: Date | null;
      startsAt: Date | null;
      operationId: string | null;
      errorCode: string | null;
    }>(
      `SELECT r.id,e.student_id AS "studentId",s.student AS "studentName",e.email,r.action,
         r.original_start AS "originalStart",r.starts_at AS "startsAt",
         r.operation_id AS "operationId",o.error_code AS "errorCode"
       FROM portal_booking_requests r
       JOIN student_portal_enrollments e ON e.id=r.enrollment_id
       JOIN students s ON (s.id,s.workspace_id)=(e.student_id,e.workspace_id)
       LEFT JOIN calendar_operations o ON o.id=r.operation_id
       WHERE e.workspace_id=$1 AND r.resolved_at IS NULL
         AND (r.operation_id IS NULL
           OR (o.state='needs_review' AND coalesce(r.starts_at,r.original_start)>now()))
       ORDER BY coalesce(r.original_start,r.starts_at),r.id LIMIT 50`,
      [workspace],
    );
    return {
      requests: rows
        .filter((row) => permitted(row.studentId, row.email))
        .map(({ email: _email, ...request }) => request),
    };
  });
}
