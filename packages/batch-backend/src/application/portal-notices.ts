import type { PoolClient } from 'pg';

import { calendarTransaction } from '../domain/calendar-repository.js';
import { homeworkNoticeLesson } from '../domain/homework-email.js';
import {
  detailedNoticesAvailable,
  type HomeworkNoticeDisplay,
  legacyLearnerNotice,
  type NoticeDetails,
  type NoticeEmail,
  type NoticeKind,
  renderLearnerNotice,
  type ScheduleKind,
} from '../domain/learner-notice-content.js';
import { noticeTargets, permitted } from '../domain/portal-access.js';
import { portalTokenHash } from '../domain/student-portal-store.js';
import { sendNoticeEmail } from '../infrastructure/learner-notice-email.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';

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
export async function enqueuePaymentNotice(
  db: PoolClient,
  context: { id: string; workspaceId: string | null },
  paymentId: string,
) {
  if (!enabledNotices().includes('payment')) return;
  await db.query(
    `INSERT INTO learner_notices
       (enrollment_id,kind,payment_id,channel,recipient_hash,detailed_notice_grant)
     SELECT e.id,'payment',$2,t.channel,${hash('t.recipient')},
       CASE WHEN $5 THEN e.detailed_notice_grant END
     FROM student_portal_enrollments e ${noticeTargets('$3')}
     WHERE e.student_id=$1 AND e.workspace_id=coalesce($4::uuid,'00000000-0000-4000-8000-000000000001'::uuid)
       AND e.revoked_at IS NULL AND e.payment_notifications
     ON CONFLICT DO NOTHING`,
    [context.id, paymentId, botAvailable(), context.workspaceId, detailedNoticesAvailable()],
  );
}

type VisibleLesson = {
  id: string;
  start: string;
  duration_minutes: number;
  key: string;
  guests: string[] | null;
};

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
        `SELECT l.id,l.starts_at::text AS start,l.duration_minutes,l.starts_at::text||'/'||l.duration_minutes AS key,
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
  else if (
    added.length === 1 &&
    removed.length === 1 &&
    added[0]!.id === removed[0]!.id &&
    added[0]!.start !== removed[0]!.start
  )
    kind = 'moved';
  // Google writes to invited guests itself. Only a guest of every changed lesson counts, and an
  // unread guest list counts as nobody.
  const guests = changed.map(
    (lesson) => (after.find((item) => item.id === lesson.id) ?? lesson).guests ?? [],
  );
  const invited = guests[0]!.filter((guest) => guests.every((list) => list.includes(guest)));
  await db.query(
    // A move still waiting to go out never reached the learner, so the next one replaces it and keeps
    // what they were last told. lesson_id stays on a waiting move only while nothing but the time
    // changed: only then is going back no change at all.
    `WITH waiting AS (
       UPDATE learner_notices n SET status='suppressed' FROM student_portal_enrollments e
       WHERE $2='moved' AND n.enrollment_id=e.id AND e.student_id=$1 AND n.kind='moved'
         AND n.starts_at=$7::timestamptz AND (n.lesson_id IS NULL OR n.lesson_id=$9::uuid)
         AND n.status='pending' AND n.first_attempt_at IS NULL
       RETURNING n.enrollment_id,n.channel,n.previous_starts_at,n.lesson_id
     )
     INSERT INTO learner_notices(enrollment_id,kind,starts_at,channel,recipient_hash,due_at,
       detailed_notice_grant,previous_starts_at,duration_minutes,lesson_id)
     SELECT e.id,k.kind,$3,t.channel,${hash('t.recipient')},now()+interval '2 minutes',
       CASE WHEN $6 AND k.kind<>'schedule' THEN e.detailed_notice_grant END,
       CASE WHEN k.kind='moved' THEN
         CASE WHEN w.enrollment_id IS NULL THEN $7::timestamptz ELSE w.previous_starts_at END END,
       CASE WHEN $6 AND k.kind<>'schedule' AND e.detailed_notice_grant IS NOT NULL THEN $8::integer END,
       CASE WHEN k.kind='booked' OR (k.kind='moved' AND $10
         AND (w.enrollment_id IS NULL OR w.lesson_id IS NOT NULL)) THEN $9::uuid END
     FROM student_portal_enrollments e ${noticeTargets('$4')}
     LEFT JOIN waiting w ON w.enrollment_id=e.id AND w.channel=t.channel
     -- Back at the old time, but not provably as it was.
     CROSS JOIN LATERAL (SELECT CASE WHEN w.previous_starts_at=$3::timestamptz
       THEN 'schedule' ELSE $2 END AS kind) k
     WHERE e.student_id=$1 AND e.revoked_at IS NULL AND e.schedule_notifications
       AND (e.notice_delivery='both' OR e.verified_email IS NULL
         OR ${hash('e.verified_email')}<>ALL($5::text[]))
       -- Silence, unless the booking itself was dropped while the lesson was away.
       AND NOT (coalesce(w.previous_starts_at=$3::timestamptz AND w.lesson_id IS NOT NULL AND $10,false)
         AND NOT EXISTS (SELECT 1 FROM learner_notices b
           WHERE b.enrollment_id=e.id AND b.channel=t.channel AND b.kind='booked'
             AND b.lesson_id=$9::uuid AND b.starts_at=$3::timestamptz AND b.status='suppressed'))
       -- Several series saved at once are one message.
       AND NOT ($2='schedule' AND EXISTS (SELECT 1 FROM learner_notices n
         WHERE n.enrollment_id=e.id AND n.kind='schedule' AND n.channel=t.channel
           AND n.status='pending' AND n.first_attempt_at IS NULL AND n.due_at>now()))`,
    [
      studentId,
      kind,
      changed[0]!.start,
      botAvailable(),
      invited,
      detailedNoticesAvailable(),
      kind === 'moved' ? removed[0]!.start : null,
      kind === 'schedule' ? null : changed[0]!.duration_minutes,
      kind === 'booked' || kind === 'moved' ? added[0]!.id : null,
      kind === 'moved' && added[0]!.duration_minutes === removed[0]!.duration_minutes,
    ],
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
      `INSERT INTO learner_notices
         (enrollment_id,kind,starts_at,channel,recipient_hash,detailed_notice_grant,lesson_id)
       SELECT DISTINCT ON (e.id,k.kind,l.starts_at,t.channel)
         e.id,k.kind,l.starts_at,t.channel,${hash('t.recipient')},
         CASE WHEN $2 THEN e.detailed_notice_grant END,
         CASE WHEN $2 AND e.detailed_notice_grant IS NOT NULL THEN l.id END
       FROM student_portal_enrollments e
       JOIN (VALUES ('reminder',interval '22 hours',interval '24 hours'),
         ('reminder_soon',interval '45 minutes',interval '1 hour')) k(kind,latest,earliest)
         ON k.kind='reminder' OR e.soon_reminder
       JOIN student_lessons l ON l.student_id=e.student_id AND l.status='scheduled'
         AND coalesce(l.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)=e.workspace_id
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
       ORDER BY e.id,k.kind,l.starts_at,t.channel,l.id
       ON CONFLICT DO NOTHING`,
      [botAvailable(), detailedNoticesAvailable()],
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
  detail_granted: boolean | null;
  detailed_notice_grant: string | null;
  notice_language: 'ru' | 'en';
  notice_time_zone: string | null;
  starts_at: Date | null;
  previous_starts_at: Date | null;
  duration_minutes: number | null;
  payment_balance: string | null;
  amount_minor: number | null;
  currency: string | null;
  email_content: NoticeEmail | null;
  homework_display: HomeworkNoticeDisplay | null;
  first_attempt_at: Date | null;
  teacher_display_name: string | null;
};

/** Sends at most one notice. Resolves to false when nothing is due. */
export async function dispatchLearnerNotice(key?: string): Promise<boolean> {
  const kinds = enabledNotices();
  if (!kinds.length) return false;
  const row = await calendarTransaction(async (db) => {
    // Until the first attempt due_at is when the notice was queued. Drop a backlog left by a pause.
    await db.query(
      `UPDATE learner_notices SET status='suppressed',email_content=NULL,homework_display=NULL
       WHERE status='pending' AND coalesce(first_attempt_at,due_at)<=now()-interval '23 hours'`,
    );
    const n = (
      await db.query<Claim>(
        `SELECT n.id,n.kind,n.channel,n.recipient_hash,n.enrollment_id,n.job_id,
           e.email,e.student_id,t.recipient,e.notice_language,e.notice_time_zone,wbs.teacher_display_name,
           n.detailed_notice_grant,n.starts_at,n.previous_starts_at,n.duration_minutes,
           CASE WHEN p.id IS NOT NULL AND n.detailed_notice_grant IS NOT NULL AND n.email_content IS NULL
             THEN (SELECT coalesce(sum(c.quantity_delta),0) FROM student_credit_events c
               WHERE c.student_id=e.student_id AND c.voided_at IS NULL
                 AND coalesce(c.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)=e.workspace_id)
           END AS payment_balance,p.amount_minor,p.currency,n.email_content,n.homework_display,n.first_attempt_at,
           (n.detailed_notice_grant IS NULL OR
             ($3 AND e.detailed_notice_grant=n.detailed_notice_grant)) AS detail_granted,
           (e.revoked_at IS NULL
             AND (n.first_attempt_at IS NULL OR n.first_attempt_at>now()-interval '23 hours')
             AND CASE
               WHEN n.kind='homework' THEN e.homework_email_enabled
               WHEN n.kind='payment' THEN e.payment_notifications AND p.id IS NOT NULL
               WHEN n.kind='reminder' THEN e.lesson_reminders AND live.found
                 AND n.starts_at>now()+interval '20 hours'
               WHEN n.kind='reminder_soon' THEN e.lesson_reminders AND e.soon_reminder AND live.found
                 AND n.starts_at>now()+interval '30 minutes'
               WHEN n.kind='canceled' THEN e.schedule_notifications AND NOT live.found
                 AND n.starts_at>now()
               WHEN n.kind='schedule' THEN e.schedule_notifications
               ELSE e.schedule_notifications AND live.found END) AS current
         FROM learner_notices n JOIN student_portal_enrollments e ON e.id=n.enrollment_id
         LEFT JOIN workspace_business_settings wbs ON wbs.workspace_id=e.workspace_id
         LEFT JOIN student_payment_records p ON p.id=n.payment_id AND p.student_id=e.student_id
           AND coalesce(p.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)=e.workspace_id
           AND p.voided_at IS NULL
         CROSS JOIN LATERAL (SELECT count(*)>0 AS found,
           coalesce(bool_or(n.kind IN ('reminder','reminder_soon') AND ${vouched('l.id')}),false) AS vouched
           FROM student_lessons l
           WHERE l.student_id=e.student_id AND l.starts_at=n.starts_at AND l.starts_at>now()
             AND coalesce(l.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)=e.workspace_id
             AND (n.lesson_id IS NULL OR n.detailed_notice_grant IS NULL OR l.id=n.lesson_id)
             AND l.status='scheduled' AND l.schedule_hidden_at IS NULL
             AND (n.kind='canceled' OR n.duration_minutes IS NULL OR l.duration_minutes=n.duration_minutes)) live
         LEFT JOIN LATERAL (SELECT t.* FROM (SELECT 1) one ${noticeTargets('$2')}) t
           ON t.channel=n.channel
         WHERE n.status='pending' AND n.due_at<=now() AND n.kind=ANY($1::text[])
           -- A reminder waits while Google is being reread, and is dropped once it is late.
           AND (n.kind NOT IN ('reminder','reminder_soon') OR live.vouched OR NOT live.found
             OR n.starts_at<=now()+CASE n.kind WHEN 'reminder' THEN interval '20 hours'
               ELSE interval '30 minutes' END)
         ORDER BY n.due_at LIMIT 1 FOR NO KEY UPDATE OF n,e SKIP LOCKED`,
        [kinds, botAvailable(), detailedNoticesAvailable()],
      )
    ).rows[0];
    if (!n) return;
    const lesson = n.job_id
      ? await homeworkNoticeLesson(db, n.job_id, n.enrollment_id, !!n.detailed_notice_grant)
      : undefined;
    // Withdrawal before any attempt leaves the plain notice. An attempted payload is frozen under
    // its idempotency key, so it goes out unchanged or not at all.
    const plain = !n.detail_granted && !n.first_attempt_at;
    const allowed =
      n.current &&
      (n.detail_granted || plain) &&
      permitted(n.student_id, n.email) &&
      n.recipient &&
      portalTokenHash(n.recipient) === n.recipient_hash &&
      (n.channel === 'telegram' || !!key) &&
      (!n.job_id || !!lesson) &&
      (!n.email_content?.homeworkLessonDate ||
        n.email_content.homeworkLessonDate === lesson?.lessonDate?.toISOString());
    const details: NoticeDetails | undefined =
      n.detail_granted && n.detailed_notice_grant
        ? n.starts_at
          ? {
              kind: 'lesson',
              start: n.starts_at,
              previous: n.previous_starts_at ?? undefined,
              duration: n.duration_minutes ?? undefined,
            }
          : n.amount_minor !== null && n.currency && n.payment_balance !== null
            ? {
                kind: 'payment',
                amountMinor: n.amount_minor,
                currency: n.currency,
                balance: n.payment_balance,
              }
            : lesson
              ? { kind: 'homework', ...lesson, display: n.homework_display }
              : undefined
        : undefined;
    const content = allowed
      ? renderLearnerNotice(
          n.kind,
          n.notice_language,
          n.notice_time_zone,
          details,
          n.teacher_display_name,
        )
      : null;
    // An attempt made by the older worker has no frozen payload. Reproduce its exact plaintext.
    const email =
      content && n.channel === 'email'
        ? (n.email_content ?? (n.first_attempt_at ? legacyLearnerNotice(n.kind) : content.email))
        : null;
    // Commit the email payload and Telegram uncertainty before provider I/O.
    await db.query(
      `UPDATE learner_notices SET status=$2,homework_display=NULL,first_attempt_at=coalesce(first_attempt_at,now()),
         due_at=now()+interval '2 minutes',email_content=$3,
         detailed_notice_grant=CASE WHEN $4 THEN NULL ELSE detailed_notice_grant END WHERE id=$1`,
      [
        n.id,
        !allowed ? 'suppressed' : n.channel === 'telegram' ? 'unknown' : 'pending',
        email,
        plain,
      ],
    );
    return { ...n, recipient: allowed ? n.recipient : null, content, email };
  });
  if (!row) return false;
  if (!row.recipient || !row.content) return true;
  const outcome = row.email
    ? await sendNoticeEmail(key!, 'notice/' + row.id, row.recipient, row.email)
    : await sendStudentTelegram(row.recipient, row.content.telegram);
  const status = outcome === 'retry' ? 'pending' : outcome;
  await calendarTransaction((db) =>
    db.query(
      `UPDATE learner_notices SET status=$2,email_content=CASE WHEN $2='pending' THEN email_content END
       WHERE id=$1 AND status IN ('pending','unknown')`,
      [row.id, status],
    ),
  );
  return true;
}
