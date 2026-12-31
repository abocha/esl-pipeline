import type { PoolClient } from 'pg';

import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';
import { permitted } from './portal-access.js';
import { portalPublications, portalTokenHash, worksheetPattern } from './student-portal-store.js';

// $1 is the job. Resolve only its enrolled learner's visible lesson, both at
// publication and again at dispatch. Never use the teacher's contact book.
const eligible = `visible_lessons AS (
  SELECT l.id, l.student_id, e.id AS enrollment_id, e.email,CASE WHEN e.telegram_messages AND e.notice_delivery<>'email' THEN e.telegram_chat_id::text END AS chat,
    e.notice_delivery
  FROM jobs target JOIN student_lessons l
    ON l.id=target.lesson_id AND l.student_id=target.student_id
  JOIN student_portal_enrollments e ON e.student_id=l.student_id
    AND e.workspace_id=coalesce(l.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)
  WHERE target.id=$1 AND l.schedule_hidden_at IS NULL AND e.revoked_at IS NULL
    AND e.homework_email_enabled AND e.verified_email=e.email AND (e.google_subject IS NOT NULL OR e.code_verified_at IS NOT NULL)
), ${portalPublications}`;

// Called under the existing root lock, before the successful job transition commits.
// Compare adjacent visible publications, including those made before opt-in.
export async function enqueueHomeworkEmail(db: PoolClient, jobId: string, rootId: string) {
  await db.query(
    `WITH RECURSIVE ${eligible}, versions AS (
      SELECT id, lesson_id, published_content_hash,
        lag(published_content_hash) OVER (ORDER BY publication_sequence, id) AS previous
      FROM publications WHERE root=$3 AND publication_sequence>0 AND html_url ~ $2
    ), queued AS (
    INSERT INTO homework_email_outbox (job_id,enrollment_id,mailbox_hash,telegram_recipient_hash)
    SELECT v.id,l.enrollment_id,sha256(convert_to(l.email,'UTF8')),
      CASE WHEN $4 AND l.chat IS NOT NULL THEN encode(sha256(convert_to(l.chat,'UTF8')),'hex') END
    FROM versions v JOIN visible_lessons l ON l.id=v.lesson_id
    WHERE v.id=$1 AND v.published_content_hash IS DISTINCT FROM v.previous
    ON CONFLICT (job_id) DO NOTHING RETURNING job_id,telegram_recipient_hash)
    -- A learner who chose both places gets an email of its own next to the bot message.
    INSERT INTO learner_notices(enrollment_id,kind,job_id,channel,recipient_hash)
    SELECT l.enrollment_id,'homework',q.job_id,'email',encode(sha256(convert_to(l.email,'UTF8')),'hex')
    FROM queued q CROSS JOIN visible_lessons l
    WHERE q.telegram_recipient_hash IS NOT NULL AND l.notice_delivery='both'
    ON CONFLICT DO NOTHING`,
    [jobId, worksheetPattern, rootId, botAvailable()],
  );
}

export async function homeworkStillVisible(db: PoolClient, jobId: string, enrollmentId: string) {
  const { rowCount } = await db.query(
    `WITH RECURSIVE ${eligible} SELECT 1 FROM visible_lessons l
     JOIN publications p ON p.lesson_id=l.id
     WHERE p.id=$1 AND p.publication_sequence>0 AND p.html_url ~ $2 AND l.enrollment_id=$3`,
    [jobId, worksheetPattern, enrollmentId],
  );
  return Boolean(rowCount);
}

type Claim = { job_id: string; attempts: number };
export type SendHomeworkEmail = (
  jobId: string,
  email: string,
) => Promise<'accepted' | 'retry' | 'failed'>;

export async function dispatchHomeworkEmail(send: SendHomeworkEmail) {
  // Commit the lease and the start of the retry window BEFORE any network I/O.
  // Keep the network call outside withPgClient, which can replay its callback.
  const claim = await withPgClient(async (db) => {
    // Until the first attempt due_at is the time of publication. Delivery may have been paused
    // since then, so drop the whole old backlog instead of sending it on resume.
    await db.query(
      `UPDATE homework_email_outbox SET status='expired'
       WHERE status='pending' AND first_attempt_at IS NULL AND due_at<=now()-interval '23 hours'`,
    );
    const { rows } = await db.query<Claim>(
      `UPDATE homework_email_outbox SET first_attempt_at=coalesce(first_attempt_at,now()),
       due_at=now()+interval '2 minutes', attempts=attempts+1
     WHERE job_id=(SELECT job_id FROM homework_email_outbox
       WHERE status='pending' AND due_at<=now() ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING job_id, attempts`,
    );
    return rows[0];
  });
  if (!claim) return;
  const { job_id, attempts } = claim;
  const target = await withSanitizedPgLogging(() =>
    withPgClient(async (db) => {
      const { rows } = await db.query<{
        email: string | null;
        expired: boolean;
        student_id: string;
        chat: string | null;
        telegram_recipient_hash: string | null;
      }>(
        `WITH RECURSIVE ${eligible}
       SELECT (SELECT student_id FROM visible_lessons LIMIT 1) AS student_id,
        (SELECT chat FROM visible_lessons LIMIT 1) AS chat,o.telegram_recipient_hash,o.first_attempt_at <= now()-interval '23 hours' AS expired,
         (SELECT l.email FROM visible_lessons l JOIN publications p ON p.lesson_id=l.id
          WHERE p.id=o.job_id AND p.publication_sequence>0 AND p.html_url ~ $2
            AND l.enrollment_id=o.enrollment_id AND sha256(convert_to(l.email,'UTF8'))=o.mailbox_hash) AS email
       FROM homework_email_outbox o WHERE o.job_id=$1 AND o.attempts=$3 AND o.status='pending' AND o.due_at>now()`,
        [job_id, worksheetPattern, attempts],
      );
      return rows[0];
    }),
  );
  if (!target) return;
  let outcome: 'accepted' | 'failed' | 'retry' | 'expired' | 'suppressed';
  if (target.expired) outcome = 'expired';
  else if (!target.email || !permitted(target.student_id, target.email)) outcome = 'suppressed';
  else if (target.telegram_recipient_hash) {
    if (
      !botAvailable() ||
      !target.chat ||
      portalTokenHash(target.chat) !== target.telegram_recipient_hash
    )
      outcome = 'suppressed';
    else {
      // Persist the uncertain terminal claim before any bot I/O. A timeout is not a refusal.
      const claimed = await withPgClient((db) =>
        db.query(
          `UPDATE homework_email_outbox SET status='unknown' WHERE job_id=$1 AND attempts=$2 AND status='pending'`,
          [job_id, attempts],
        ),
      );
      if (!claimed.rowCount) return;
      const delivery = await sendStudentTelegram(
        target.chat,
        'Домашнее задание опубликовано. Открыть кабинет: https://learner.eslpipeline.com/portal',
      );
      if (delivery !== 'unknown')
        await withPgClient((db) =>
          db.query(
            `UPDATE homework_email_outbox SET status=$3,accepted_at=CASE WHEN $3='accepted' THEN now() END
            WHERE job_id=$1 AND attempts=$2 AND status='unknown'`,
            [job_id, attempts, delivery],
          ),
        );
      return;
    }
  } else {
    try {
      outcome = await send(job_id, target.email);
    } catch {
      // A lost response may mean Resend already accepted the request.
      outcome = 'retry';
    }
  }
  await withPgClient((db) =>
    db.query(
      `UPDATE homework_email_outbox SET status=$3,
       accepted_at=CASE WHEN $3='accepted' THEN now() END,
       due_at=now()+$4::integer * interval '1 minute'
     WHERE job_id=$1 AND attempts=$2 AND status='pending'`,
      [job_id, attempts, outcome === 'retry' ? 'pending' : outcome, 2 ** Math.min(6, attempts - 1)],
    ),
  );
}
