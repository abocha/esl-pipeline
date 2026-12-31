import { randomInt, timingSafeEqual } from 'node:crypto';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { calendarTransaction } from './calendar-repository.js';
import { portalTokenHash } from './student-portal-store.js';

const enrollmentFields = `e.id, e.email, e.workspace_id, e.student_id,
  e.verified_email IS NOT NULL AS verified, e.booking_enabled, e.homework_email_enabled,
  e.schedule_notifications, e.payment_notifications, e.lesson_reminders, e.soon_reminder,
  e.notice_delivery, e.telegram_subject, e.telegram_messages, e.telegram_chat_id`;

/**
 * Where enrollment `e` receives notices now. One place unless the learner chose both.
 * `bot` is the parameter that says whether the learner bot is configured.
 */
export const noticeTargets = (bot: string) => `CROSS JOIN LATERAL (
  SELECT 'telegram' AS channel, e.telegram_chat_id::text AS recipient
  WHERE e.telegram_messages AND ${bot}::boolean AND e.notice_delivery<>'email'
  UNION ALL
  SELECT 'email', e.verified_email WHERE e.verified_email=e.email
    AND (e.notice_delivery<>'auto' OR NOT (e.telegram_messages AND ${bot}::boolean))
) t`;

export interface Enrollment {
  id: string;
  email: string;
  workspace_id: string;
  student_id: string;
  verified: boolean;
  booking_enabled: boolean;
  homework_email_enabled: boolean;
  schedule_notifications: boolean;
  payment_notifications: boolean;
  lesson_reminders: boolean;
  soon_reminder: boolean;
  notice_delivery: 'auto' | 'email' | 'both';
  telegram_subject: string | null;
  telegram_messages: boolean;
  telegram_chat_id: string | null;
}

export function rollout() {
  const email = process.env.STUDENT_PORTAL_PILOT_EMAIL?.trim().toLowerCase();
  const student = process.env.STUDENT_PORTAL_PILOT_STUDENT_ID;
  if (email || student) return { email: z.email().parse(email), student: z.uuid().parse(student) };
  if (process.env.NODE_ENV === 'production' && process.env.STUDENT_PORTAL_ROLLOUT !== 'approved')
    throw new Error('Specify the single learner pilot or explicitly approve wider enrollment.');
  return null;
}
export function permitted(studentId: string, email: string) {
  const pilot = rollout();
  return !pilot || (studentId === pilot.student && email === pilot.email);
}

export async function getEnrollment(db: PoolClient, token: string) {
  const result = await db.query<Enrollment>(
    `SELECT ${enrollmentFields} FROM student_portal_sessions p
   JOIN student_portal_enrollments e ON p.enrollment_id=e.id
   WHERE p.token_hash=$1 AND p.expires_at>now() AND e.revoked_at IS NULL
   FOR NO KEY UPDATE OF e`,
    [portalTokenHash(token)],
  );
  const e = result.rows[0];
  return e && permitted(e.student_id, e.email) ? e : null;
}

const mailProof = (browser: string, code: string) => portalTokenHash(browser + ':' + code);

export async function issueCode(email: string, browser: string) {
  const code = String(randomInt(100000000)).padStart(8, '0');
  return calendarTransaction(async (db) => {
    const e = (
      await db.query<Enrollment>(
        `SELECT ${enrollmentFields} FROM student_portal_enrollments e
   WHERE email=$1 AND revoked_at IS NULL FOR UPDATE`,
        [email],
      )
    ).rows[0];
    if (!e || !permitted(e.student_id, e.email)) return null;
    // Invalidate the previous code without letting retries reset the hourly sending cap.
    const attempt = await db.query(
      `INSERT INTO student_portal_codes AS c
    (enrollment_id,browser_hash,proof,mailbox_hash,sent_at,hour_started,sent_count)
    VALUES ($1,$2,$3,$4,now(),now(),1) ON CONFLICT(enrollment_id) DO UPDATE SET
    browser_hash=excluded.browser_hash, proof=excluded.proof,mailbox_hash=excluded.mailbox_hash,
    sent_at=now(),failures=0, hour_started=CASE WHEN c.hour_started<=now()-interval '1 hour' THEN now() ELSE c.hour_started END,
    sent_count=CASE WHEN c.hour_started<=now()-interval '1 hour' THEN 1 ELSE c.sent_count+1 END
    WHERE c.sent_at<=now()-interval '60 seconds' AND (c.sent_count<5 OR c.hour_started<=now()-interval '1 hour')`,
      [e.id, portalTokenHash(browser), mailProof(browser, code), portalTokenHash(email)],
    );
    return attempt.rowCount === 1 ? code : null;
  });
}

export async function verifyCode(browser: string, code: string, token: string) {
  return calendarTransaction(async (db) => {
    const browserHash = portalTokenHash(browser);
    const e = (
      await db.query<Enrollment>(
        `SELECT ${enrollmentFields} FROM student_portal_codes c
   JOIN student_portal_enrollments e ON e.id=c.enrollment_id
   WHERE c.browser_hash=$1 AND e.revoked_at IS NULL FOR UPDATE OF e`,
        [browserHash],
      )
    ).rows[0];
    if (!e || !permitted(e.student_id, e.email)) return false;
    const row = (
      await db.query<{ proof: string }>(
        `UPDATE student_portal_codes SET failures=failures+1
     WHERE enrollment_id=$1 AND browser_hash=$2 AND mailbox_hash=$3 AND failures<5 AND
     sent_at>now()-interval '10 minutes' RETURNING proof`,
        [e.id, browserHash, portalTokenHash(e.email)],
      )
    ).rows[0];
    if (!row || !timingSafeEqual(Buffer.from(row.proof), Buffer.from(mailProof(browser, code))))
      return false;
    await db.query('UPDATE student_portal_codes SET failures=5 WHERE enrollment_id=$1', [e.id]);
    await db.query(
      'UPDATE student_portal_enrollments SET verified_email=email,code_verified_at=now() WHERE id=$1',
      [e.id],
    );
    await createSession(db, e.id, token);
    return true;
  });
}

export async function createSession(db: PoolClient, id: string, token: string) {
  await db.query('DELETE FROM student_portal_sessions WHERE expires_at<=now()');
  await db.query(
    `INSERT INTO student_portal_sessions(token_hash,enrollment_id,expires_at)
    VALUES ($1,$2,now()+interval '8 hours')`,
    [portalTokenHash(token), id],
  );
}

// An expired link can no longer be claimed, read or confirmed. Remove the name and chat it holds.
// A row in use by a portal request is left for the next sweep.
export async function deleteExpiredPairings() {
  await calendarTransaction((db) =>
    db.query(
      `DELETE FROM student_portal_telegram_pairings WHERE enrollment_id IN
       (SELECT enrollment_id FROM student_portal_telegram_pairings WHERE expires_at<=now()
        FOR UPDATE SKIP LOCKED)`,
    ),
  );
}

export const enrollmentChange = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('grant'),
      email: z.string().trim().toLowerCase().pipe(z.email().max(254)),
      accessAttested: z.literal(true),
    })
    .strict(),
  z.object({ action: z.literal('revoke'), id: z.uuid() }).strict(),
  z.object({ action: z.literal('booking'), id: z.uuid(), enabled: z.boolean() }).strict(),
]);

export async function manageEnrollment(
  db: PoolClient,
  studentId: string,
  workspaceId: string,
  actorId: string,
  change?: z.infer<typeof enrollmentChange>,
) {
  if (change?.action === 'grant') {
    if (!permitted(studentId, change.email)) return false;
    return (
      (
        await db.query(
          `INSERT INTO student_portal_enrollments
    (student_id,workspace_id,email,access_attested_at,access_attested_by)
   SELECT id,workspace_id,$3,now(),$4 FROM students
   WHERE id=$1 AND workspace_id=$2 AND archived_at IS NULL
   ON CONFLICT DO NOTHING`,
          [studentId, workspaceId, change.email, actorId],
        )
      ).rowCount === 1
    );
  }
  if (change?.action === 'revoke') {
    const result = await db.query(
      `UPDATE student_portal_enrollments SET revoked_at=now(),homework_email_enabled=false,
    booking_enabled=false,telegram_messages=false,schedule_notifications=false,
    payment_notifications=false,lesson_reminders=false,soon_reminder=false,notice_delivery='auto',
    detailed_notice_grant=NULL
    WHERE student_id=$1 AND workspace_id=$2 AND id=$3 AND revoked_at IS NULL`,
      [studentId, workspaceId, change.id],
    );
    if (!result.rowCount) return false;
    await db.query('DELETE FROM student_portal_sessions WHERE enrollment_id=$1', [change.id]);
    await db.query('DELETE FROM student_portal_codes WHERE enrollment_id=$1', [change.id]);
    return true;
  }
  if (change?.action === 'booking') {
    if (process.env.STUDENT_BOOKING_ENABLED !== 'true') return false;
    return (
      (
        await db.query(
          `UPDATE student_portal_enrollments SET booking_enabled=$4
    WHERE student_id=$1 AND workspace_id=$2 AND id=$3 AND revoked_at IS NULL`,
          [studentId, workspaceId, change.id, change.enabled],
        )
      ).rowCount === 1
    );
  }
  const enrollment =
    (
      await db.query(
        `SELECT id,email,verified_email IS NOT NULL AS verified,booking_enabled AS "booking"
   FROM student_portal_enrollments WHERE student_id=$1 AND workspace_id=$2 AND revoked_at IS NULL`,
        [studentId, workspaceId],
      )
    ).rows[0] ?? null;
  return { enrollment, bookingAvailable: process.env.STUDENT_BOOKING_ENABLED === 'true' };
}
