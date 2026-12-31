import type { PoolClient } from 'pg';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { homeworkStillVisible } from '../domain/homework-email.js';
import { noticeTargets, permitted } from '../domain/portal-access.js';
import { portalTokenHash } from '../domain/student-portal-store.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';

type ScheduleKind = 'booked' | 'moved' | 'canceled' | 'schedule';
type NoticeKind = 'homework' | 'payment' | 'reminder' | 'reminder_soon' | ScheduleKind;

const portal = 'https://learner.eslpipeline.com/portal';
// The privacy policy promises no names, lesson times or homework content.
const messages: Record<NoticeKind, { subject: string; next: string }> = {
  homework: { subject: 'Домашнее задание опубликовано', next: `Открыть кабинет: ${portal}` },
  booked: {
    subject: 'Урок добавлен в расписание',
    next: `Откройте расписание: ${portal}?tab=schedule`,
  },
  moved: { subject: 'Урок перенесён', next: `Откройте расписание: ${portal}?tab=schedule` },
  canceled: { subject: 'Урок отменён', next: `Откройте расписание: ${portal}?tab=schedule` },
  schedule: {
    subject: 'Расписание уроков изменилось',
    next: `Откройте расписание: ${portal}?tab=schedule`,
  },
  payment: {
    subject: 'Преподаватель записал оплату',
    next: `История оплат и остаток занятий: ${portal}?tab=payments`,
  },
  reminder: {
    subject: 'Напоминание: до урока около суток',
    next: `Точное время: ${portal}?tab=schedule`,
  },
  reminder_soon: {
    subject: 'Напоминание: до урока около часа',
    next: `Точное время: ${portal}?tab=schedule`,
  },
};

const on = (flag: string) => process.env[flag] === 'true';
export function enabledNotices(): NoticeKind[] {
  if (!on('STUDENT_PORTAL_ENABLED')) return [];
  return [
    ...(on('STUDENT_HOMEWORK_EMAIL_ENABLED') ? (['homework'] as const) : []),
    ...(on('STUDENT_BOOKING_NOTICES_ENABLED')
      ? (['booked', 'moved', 'canceled', 'schedule'] as const)
      : []),
    ...(on('STUDENT_PAYMENT_NOTICES_ENABLED') ? (['payment'] as const) : []),
    ...(on('STUDENT_LESSON_REMINDERS_ENABLED') ? (['reminder', 'reminder_soon'] as const) : []),
  ];
}

const hash = (value: string) => `encode(sha256(convert_to(${value},'UTF8')),'hex')`;

/** Runs in the transaction that records the payment, so a replayed request adds nothing. */
export async function enqueuePaymentNotice(db: PoolClient, studentId: string, paymentId: string) {
  if (!enabledNotices().includes('payment')) return;
  await db.query(
    `INSERT INTO learner_notices(enrollment_id,kind,payment_id,channel,recipient_hash)
     SELECT e.id,'payment',$2,t.channel,${hash('t.recipient')}
     FROM student_portal_enrollments e ${noticeTargets('$3')}
     WHERE e.student_id=$1 AND e.revoked_at IS NULL AND e.payment_notifications
     ON CONFLICT DO NOTHING`,
    [studentId, paymentId, botAvailable()],
  );
}

type VisibleLesson = { id: string; start: string; key: string; guests: string[] | null };

/**
 * Compare what the learner can see before and after one Calendar projection, in its transaction.
 * Identity swaps and routine series extension change nothing visible; a new or moved series is one
 * notice. `knownUntil` is how far the series was already projected.
 */
export async function withScheduleNotice<T>(
  db: PoolClient,
  studentId: string,
  project: () => Promise<T>,
  knownUntil: Date | null = null,
): Promise<T> {
  const wanted =
    enabledNotices().includes('schedule') &&
    (
      await db.query(
        'SELECT 1 FROM student_portal_enrollments WHERE student_id=$1 AND revoked_at IS NULL AND schedule_notifications',
        [studentId],
      )
    ).rowCount;
  if (!wanted) return project();
  const visible = async () =>
    (
      await db.query<VisibleLesson>(
        `SELECT l.id,l.starts_at::text AS start,l.starts_at::text||'/'||l.duration_minutes AS key,
           b.guest_hashes AS guests
         FROM student_lessons l LEFT JOIN calendar_lesson_bindings b ON b.lesson_id=l.id
         WHERE l.student_id=$1 AND l.status='scheduled' AND l.schedule_hidden_at IS NULL
           AND l.starts_at>now() AND ($2::timestamptz IS NULL OR l.starts_at<=$2)
         ORDER BY l.starts_at`,
        [studentId, knownUntil],
      )
    ).rows;
  const before = await visible();
  const result = await project();
  const after = await visible();
  const missing = (from: VisibleLesson[], other: VisibleLesson[]) =>
    from.filter((lesson) => !other.some((item) => item.key === lesson.key));
  const removed = missing(before, after),
    added = missing(after, before);
  const changed = [...added, ...removed];
  if (!changed.length) return result;
  let kind: ScheduleKind = 'schedule';
  if (added.length === 1 && !removed.length) kind = 'booked';
  else if (removed.length === 1 && !added.length) kind = 'canceled';
  else if (added.length === 1 && removed.length === 1 && added[0]!.start !== removed[0]!.start)
    kind = 'moved';
  // Google writes to invited guests itself. Only a guest of every changed lesson counts, and an
  // unread guest list counts as nobody.
  const guests = changed.map(
    (lesson) => (after.find((item) => item.id === lesson.id) ?? lesson).guests ?? [],
  );
  const invited = guests[0]!.filter((guest) => guests.every((list) => list.includes(guest)));
  await db.query(
    `INSERT INTO learner_notices(enrollment_id,kind,starts_at,channel,recipient_hash,due_at)
     SELECT e.id,$2,$3,t.channel,${hash('t.recipient')},now()+interval '2 minutes'
     FROM student_portal_enrollments e ${noticeTargets('$4')}
     WHERE e.student_id=$1 AND e.revoked_at IS NULL AND e.schedule_notifications
       AND (e.notice_delivery='both' OR e.verified_email IS NULL
         OR ${hash('e.verified_email')}<>ALL($5::text[]))
       -- Several series saved at once are one message.
       AND NOT ($2='schedule' AND EXISTS (SELECT 1 FROM learner_notices n
         WHERE n.enrollment_id=e.id AND n.kind='schedule' AND n.channel=t.channel
           AND n.status='pending' AND n.first_attempt_at IS NULL AND n.due_at>now()))`,
    [studentId, kind, changed[0]!.start, botAvailable(), invited],
  );
  return result;
}

/** Whether the calendar still vouches for a lesson's time. An unread Google change means no. */
const vouched = (lesson: string) => `EXISTS (SELECT 1 FROM calendar_lesson_bindings b
  JOIN calendar_schedule_bindings s ON s.id=b.schedule_binding_id AND s.attention_code IS NULL
  JOIN workspace_calendar_connections c ON c.id=b.connection_id AND c.status='connected'
    AND c.last_synced_at>now()-interval '1 hour'
  WHERE b.lesson_id=${lesson} AND b.attention_code IS NULL AND NOT EXISTS (
    SELECT 1 FROM calendar_operations o WHERE o.connection_id=c.id AND o.kind='refresh'
      AND o.request_payload->>'bindingId'=s.id::text
      AND (o.state IN ('pending','running','retry_wait') OR (o.state='needs_review'
        AND NOT EXISTS (SELECT 1 FROM calendar_operations later
          WHERE later.connection_id=c.id AND later.kind='refresh' AND later.state='succeeded'
            AND later.request_payload->>'bindingId'=s.id::text
            AND later.updated_at>o.updated_at)))))`;

/**
 * Reminders are read from the current schedule when due, never stored ahead, so a moved lesson
 * leaves no stale one behind. A worker that was down past the window skips it instead of being late.
 */
export async function planLessonReminders() {
  if (!enabledNotices().includes('reminder')) return;
  await calendarTransaction((db) =>
    db.query(
      `INSERT INTO learner_notices(enrollment_id,kind,starts_at,channel,recipient_hash)
       SELECT DISTINCT ON (e.id,k.kind,l.starts_at,t.channel)
         e.id,k.kind,l.starts_at,t.channel,${hash('t.recipient')}
       FROM student_portal_enrollments e
       JOIN (VALUES ('reminder',interval '22 hours',interval '24 hours'),
         ('reminder_soon',interval '45 minutes',interval '1 hour')) k(kind,latest,earliest)
         ON k.kind='reminder' OR e.soon_reminder
       JOIN student_lessons l ON l.student_id=e.student_id AND l.status='scheduled'
         AND l.schedule_hidden_at IS NULL
         AND l.starts_at>now()+k.latest AND l.starts_at<=now()+k.earliest
       ${noticeTargets('$1')}
       WHERE e.revoked_at IS NULL AND e.lesson_reminders AND ${vouched('l.id')}
         AND NOT EXISTS (SELECT 1 FROM learner_notices n
           WHERE n.enrollment_id=e.id AND n.starts_at=l.starts_at AND (n.kind=k.kind
             -- They were just told about this time.
             OR (k.kind='reminder' AND n.kind IN ('booked','moved')
               AND n.status IN ('pending','accepted','unknown')
               AND n.created_at>l.starts_at-interval '26 hours')))
       ON CONFLICT DO NOTHING`,
      [botAvailable()],
    ),
  );
}

type Claim = {
  id: string;
  kind: NoticeKind;
  channel: 'telegram' | 'email';
  recipient_hash: string;
  enrollment_id: string;
  job_id: string | null;
  email: string;
  student_id: string;
  recipient: string | null;
  current: boolean;
};

/** Sends at most one notice. Resolves to false when nothing is due. */
export async function dispatchLearnerNotice(key?: string): Promise<boolean> {
  const kinds = enabledNotices();
  if (!kinds.length) return false;
  const row = await calendarTransaction(async (db) => {
    // Until the first attempt due_at is when the notice was queued. Drop a backlog left by a pause.
    await db.query(
      `UPDATE learner_notices SET status='suppressed'
       WHERE status='pending' AND first_attempt_at IS NULL AND due_at<=now()-interval '23 hours'`,
    );
    const n = (
      await db.query<Claim>(
        `SELECT n.id,n.kind,n.channel,n.recipient_hash,n.enrollment_id,n.job_id,
           e.email,e.student_id,t.recipient,
           (e.revoked_at IS NULL
             AND (n.first_attempt_at IS NULL OR n.first_attempt_at>now()-interval '23 hours')
             AND CASE
               WHEN n.kind='homework' THEN e.homework_email_enabled
               WHEN n.kind='payment' THEN e.payment_notifications AND EXISTS(
                 SELECT 1 FROM student_payment_records p WHERE p.id=n.payment_id AND p.voided_at IS NULL)
               WHEN n.kind='reminder' THEN e.lesson_reminders AND live.found
                 AND n.starts_at>now()+interval '20 hours'
               WHEN n.kind='reminder_soon' THEN e.lesson_reminders AND e.soon_reminder AND live.found
                 AND n.starts_at>now()+interval '30 minutes'
               WHEN n.kind='canceled' THEN e.schedule_notifications AND NOT live.found
                 AND n.starts_at>now()
               WHEN n.kind='schedule' THEN e.schedule_notifications
               ELSE e.schedule_notifications AND live.found END) AS current
         FROM learner_notices n JOIN student_portal_enrollments e ON e.id=n.enrollment_id
         CROSS JOIN LATERAL (SELECT count(*)>0 AS found,
           coalesce(bool_or(n.kind IN ('reminder','reminder_soon') AND ${vouched('l.id')}),false) AS vouched
           FROM student_lessons l
           WHERE l.student_id=e.student_id AND l.starts_at=n.starts_at AND l.starts_at>now()
             AND l.status='scheduled' AND l.schedule_hidden_at IS NULL) live
         LEFT JOIN LATERAL (SELECT t.* FROM (SELECT 1) one ${noticeTargets('$2')}) t
           ON t.channel=n.channel
         WHERE n.status='pending' AND n.due_at<=now() AND n.kind=ANY($1::text[])
           -- A reminder waits while Google is being reread, and is dropped once it is late.
           AND (n.kind NOT IN ('reminder','reminder_soon') OR live.vouched OR NOT live.found
             OR n.starts_at<=now()+CASE n.kind WHEN 'reminder' THEN interval '20 hours'
               ELSE interval '30 minutes' END)
         ORDER BY n.due_at LIMIT 1 FOR UPDATE OF n SKIP LOCKED`,
        [kinds, botAvailable()],
      )
    ).rows[0];
    if (!n) return;
    const allowed =
      n.current &&
      permitted(n.student_id, n.email) &&
      n.recipient &&
      portalTokenHash(n.recipient) === n.recipient_hash &&
      (n.channel === 'telegram' || !!key) &&
      (!n.job_id || (await homeworkStillVisible(db, n.job_id, n.enrollment_id)));
    // The bot transport has no idempotency key. Persist uncertainty BEFORE attempting delivery.
    await db.query(
      `UPDATE learner_notices SET status=$2,first_attempt_at=coalesce(first_attempt_at,now()),
         due_at=now()+interval '2 minutes' WHERE id=$1`,
      [n.id, !allowed ? 'suppressed' : n.channel === 'telegram' ? 'unknown' : 'pending'],
    );
    return { ...n, recipient: allowed ? n.recipient : null };
  });
  if (!row) return false;
  if (!row.recipient) return true;
  const { subject, next } = messages[row.kind];
  const text = `${subject}. ${next}`;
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
        'Idempotency-Key': 'notice/' + row.id,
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
      `UPDATE learner_notices SET status=$2 WHERE id=$1 AND status IN ('pending','unknown')`,
      [row.id, status],
    ),
  );
  return true;
}
