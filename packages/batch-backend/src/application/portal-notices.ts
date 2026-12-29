import type { PoolClient } from 'pg';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { permitted } from '../domain/portal-access.js';
import { portalTokenHash } from '../domain/student-portal-store.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';

function scheduleNoticesEnabled() {
  return (
    process.env.STUDENT_PORTAL_ENABLED === 'true' &&
    process.env.STUDENT_BOOKING_ENABLED === 'true' &&
    process.env.STUDENT_BOOKING_NOTICES_ENABLED === 'true'
  );
}

// A queued operation is not a confirmation. Only enqueue after the Calendar projection succeeded.
export async function enqueueBookingNotice(db: PoolClient, operation: string) {
  if (!scheduleNoticesEnabled()) return;
  await db.query(
    `INSERT INTO portal_booking_notices(request_id,channel,recipient_hash)
 SELECT r.id,CASE WHEN e.telegram_messages AND $2 THEN 'telegram' ELSE 'email' END,
   encode(sha256(convert_to(CASE WHEN e.telegram_messages AND $2 THEN e.telegram_chat_id::text ELSE e.email END,'UTF8')),'hex')
 FROM portal_booking_requests r JOIN calendar_operations o ON o.id=r.operation_id
 JOIN student_portal_enrollments e ON e.id=r.enrollment_id
 WHERE o.id=$1 AND o.state='succeeded' AND e.revoked_at IS NULL AND e.schedule_notifications
  AND ((e.telegram_messages AND $2) OR e.verified_email=e.email)
 ON CONFLICT DO NOTHING`,
    [operation, botAvailable()],
  );
}

export async function dispatchBookingNotice(key?: string) {
  if (!scheduleNoticesEnabled()) return;
  const row = await calendarTransaction(async (db) => {
    // Until the first attempt due_at is the time of confirmation. Drop a backlog left by a pause.
    await db.query(
      `UPDATE portal_booking_notices SET status='suppressed'
       WHERE status='pending' AND first_attempt_at IS NULL AND due_at<=now()-interval '23 hours'`,
    );
    const n = (
      await db.query<{
        request_id: string;
        recipient_hash: string;
        channel: 'telegram' | 'email';
        action: 'move' | 'book' | 'cancel';
        expired: boolean | null;
        email: string;
        student_id: string;
        recipient: string | null;
        enabled: boolean;
      }>(`SELECT n.request_id,n.recipient_hash,n.channel,r.action,
    (n.first_attempt_at<=now()-interval '23 hours'
     OR coalesce(r.starts_at,r.original_start)<=now()) AS expired,e.email,e.student_id,
    CASE WHEN n.channel='telegram' AND e.telegram_messages THEN e.telegram_chat_id::text
     WHEN n.channel='email' THEN e.verified_email END AS recipient,
    (e.revoked_at IS NULL AND e.schedule_notifications) AS enabled
    FROM portal_booking_notices n JOIN portal_booking_requests r ON n.request_id=r.id
    JOIN student_portal_enrollments e ON r.enrollment_id=e.id
    WHERE n.status='pending' AND n.due_at<=now() ORDER BY n.due_at LIMIT 1 FOR UPDATE OF n SKIP LOCKED`)
    ).rows[0];
    if (!n) return;
    const allowed =
      n.enabled &&
      !n.expired &&
      permitted(n.student_id, n.email) &&
      n.recipient &&
      portalTokenHash(n.recipient) === n.recipient_hash &&
      (n.channel === 'telegram' ? botAvailable() : !!key);
    // The bot transport has no idempotency key. Persist uncertainty BEFORE attempting delivery.
    await db.query(
      `UPDATE portal_booking_notices SET status=$2,first_attempt_at=coalesce(first_attempt_at,now()),
    due_at=now()+interval '2 minutes' WHERE request_id=$1`,
      [n.request_id, !allowed ? 'suppressed' : n.channel === 'telegram' ? 'unknown' : 'pending'],
    );
    return allowed ? n : undefined;
  });
  if (!row?.recipient) return;
  const subject = {
    book: 'Урок добавлен в расписание',
    move: 'Урок перенесён',
    cancel: 'Урок отменён',
  }[row.action];
  const text =
    subject + '. Откройте расписание: https://learner.eslpipeline.com/portal?tab=schedule';
  let status = 'accepted';
  if (row.channel === 'telegram') {
    status = await sendStudentTelegram(row.recipient, text);
  } else {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'booking/' + row.request_id,
      },
      body: JSON.stringify({
        from: 'notifications@eslpipeline.com',
        to: [row.recipient],
        subject,
        text,
      }),
    });
    await response.body?.cancel();
    if (!response.ok)
      status =
        response.status >= 500 || [408, 409, 429].includes(response.status) ? 'pending' : 'failed';
  }
  await calendarTransaction((db) =>
    db.query(
      `UPDATE portal_booking_notices SET status=$2 WHERE request_id=$1 AND status IN ('pending','unknown')`,
      [row.request_id, status],
    ),
  );
}
