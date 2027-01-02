import type { PoolClient } from 'pg';

import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';
import { botAvailable, sendStudentTelegram } from '../infrastructure/student-telegram.js';
import { calendarTransaction } from './calendar-repository.js';
import {
  detailedNoticesAvailable,
  type HomeworkNoticeDisplay,
  homeworkNoticeDisplay,
  type NoticeEmail,
  renderLearnerNotice,
} from './learner-notice-content.js';
import { noticeTargets, permitted } from './portal-access.js';
import { portalPublications, worksheetPattern } from './student-portal-store.js';

// $1 is the job. Resolve only its enrolled learner's visible lesson, both at
// publication and again at dispatch. Never use the teacher's contact book.
const eligible = `visible_lessons AS (
  SELECT l.id, l.student_id, l.status, l.starts_at, e.id AS enrollment_id, e.email,CASE WHEN e.telegram_messages AND e.notice_delivery<>'email' THEN e.telegram_chat_id::text END AS chat,
    e.notice_delivery,e.detailed_notice_grant
  FROM jobs target JOIN student_lessons l
    ON l.id=target.lesson_id AND l.student_id=target.student_id
  JOIN student_portal_enrollments e ON e.student_id=l.student_id
    AND e.workspace_id=coalesce(l.workspace_id,'00000000-0000-4000-8000-000000000001'::uuid)
  WHERE target.id=$1 AND l.schedule_hidden_at IS NULL AND e.revoked_at IS NULL
    AND e.homework_email_enabled AND e.verified_email=e.email AND (e.google_subject IS NOT NULL OR e.code_verified_at IS NOT NULL)
), ${portalPublications}`;

// Called under the existing root lock, before the successful job transition commits.
// Compare adjacent visible publications, including those made before opt-in.
export async function enqueueHomeworkEmail(
  db: PoolClient,
  jobId: string,
  rootId: string,
  metadata?: HomeworkNoticeDisplay,
) {
  const detailsEnabled = detailedNoticesAvailable();
  await db.query(
    `WITH RECURSIVE ${eligible}, versions AS (
      SELECT id, lesson_id, published_content_hash,
        lag(published_content_hash) OVER (ORDER BY publication_sequence, id) AS previous
      FROM publications WHERE root=$3 AND publication_sequence>0 AND html_url ~ $2
    ), queued AS (
    INSERT INTO homework_email_outbox
      (job_id,enrollment_id,mailbox_hash,telegram_recipient_hash,detailed_notice_grant,homework_display)
    SELECT v.id,l.enrollment_id,sha256(convert_to(l.email,'UTF8')),
      CASE WHEN $4 AND l.chat IS NOT NULL THEN encode(sha256(convert_to(l.chat,'UTF8')),'hex') END,
      CASE WHEN $5 THEN l.detailed_notice_grant END,
      CASE WHEN $5 AND l.detailed_notice_grant IS NOT NULL THEN $6::jsonb END
    FROM versions v JOIN visible_lessons l ON l.id=v.lesson_id
    WHERE v.id=$1 AND v.published_content_hash IS DISTINCT FROM v.previous
    ON CONFLICT (job_id) DO NOTHING
      RETURNING job_id,enrollment_id,telegram_recipient_hash,detailed_notice_grant,homework_display)
    -- A learner who chose both places gets an email of its own next to the bot message.
    INSERT INTO learner_notices(enrollment_id,kind,job_id,channel,recipient_hash,detailed_notice_grant,homework_display)
    SELECT l.enrollment_id,'homework',q.job_id,'email',encode(sha256(convert_to(l.email,'UTF8')),'hex'),
      q.detailed_notice_grant,q.homework_display
    FROM queued q JOIN visible_lessons l USING (enrollment_id)
    WHERE q.telegram_recipient_hash IS NOT NULL AND l.notice_delivery='both'
    ON CONFLICT DO NOTHING`,
    [
      jobId,
      worksheetPattern,
      rootId,
      botAvailable(),
      detailsEnabled,
      detailsEnabled && metadata ? homeworkNoticeDisplay(metadata) : null,
    ],
  );
}

export async function homeworkNoticeLesson(
  db: PoolClient,
  jobId: string,
  enrollmentId: string,
  currentOnly: boolean,
) {
  const { rows } = await db.query<{ lessonId: string; lessonDate: Date | null }>(
    `WITH RECURSIVE ${eligible}
     SELECT l.id AS "lessonId",
       CASE WHEN l.status='completed' AND isfinite(l.starts_at) AND l.starts_at<=now()
         THEN l.starts_at END AS "lessonDate"
     FROM visible_lessons l
     JOIN publications p ON p.lesson_id=l.id
     WHERE p.id=$1 AND p.publication_sequence>0 AND p.html_url ~ $2 AND l.enrollment_id=$3
       AND (NOT $4 OR NOT EXISTS (SELECT 1 FROM publications newer WHERE newer.root=p.root
         AND newer.publication_sequence>p.publication_sequence AND newer.html_url ~ $2))`,
    [jobId, worksheetPattern, enrollmentId, currentOnly],
  );
  return rows[0];
}
type Claim = { job_id: string; attempts: number };
export type SendHomeworkEmail = (
  jobId: string,
  email: string,
  content: NoticeEmail,
) => Promise<'accepted' | 'retry' | 'failed'>;

export async function dispatchHomeworkEmail(send: SendHomeworkEmail) {
  // Commit the lease and the start of the retry window BEFORE any network I/O.
  // Keep the network call outside withPgClient, which can replay its callback.
  const ready = await calendarTransaction(async (db) => {
    // Until the first attempt due_at is the time of publication. Delivery may have been paused
    // since then, so drop the whole old backlog instead of sending it on resume.
    await db.query(
      `UPDATE homework_email_outbox SET status='expired',email_content=NULL,homework_display=NULL
       WHERE status='pending' AND coalesce(first_attempt_at,due_at)<=now()-interval '23 hours'`,
    );
    const claim = (
      await db.query<Claim>(
        `UPDATE homework_email_outbox SET due_at=now()+interval '2 minutes', attempts=attempts+1
     WHERE job_id=(SELECT job_id FROM homework_email_outbox
       WHERE status='pending' AND due_at<=now() ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING job_id, attempts`,
      )
    ).rows[0];
    if (!claim) return;
    const { job_id, attempts } = claim;
    const target = (
      await db.query<{
        enrollment_id: string;
        email: string;
        student_id: string;
        recipient: string | null;
        recipient_matches: boolean | null;
        telegram: boolean;
        detailed_notice_grant: string | null;
        detail_granted: boolean | null;
        notice_language: 'ru' | 'en';
        notice_time_zone: string | null;
        email_content: NoticeEmail | null;
        homework_display: HomeworkNoticeDisplay | null;
        first_attempt_at: Date | null;
        teacher_display_name: string | null;
      }>(
        `WITH RECURSIVE ${eligible}
       SELECT e.id AS enrollment_id,e.student_id,e.email,e.notice_language,e.notice_time_zone,wbs.teacher_display_name,
         o.email_content,o.homework_display,o.detailed_notice_grant,o.first_attempt_at,
         (o.detailed_notice_grant IS NULL OR ($4 AND e.detailed_notice_grant=o.detailed_notice_grant))
           AS detail_granted,
         o.telegram_recipient_hash IS NOT NULL AS telegram,t.recipient,
         CASE WHEN o.telegram_recipient_hash IS NULL
           THEN sha256(convert_to(t.recipient,'UTF8'))=o.mailbox_hash
           ELSE encode(sha256(convert_to(t.recipient,'UTF8')),'hex')=o.telegram_recipient_hash END AS recipient_matches
       FROM homework_email_outbox o JOIN student_portal_enrollments e ON e.id=o.enrollment_id
       LEFT JOIN workspace_business_settings wbs ON wbs.workspace_id=e.workspace_id
       LEFT JOIN LATERAL (SELECT t.* FROM (SELECT 1) one ${noticeTargets('$3')}) t
         ON t.channel=CASE WHEN o.telegram_recipient_hash IS NOT NULL THEN 'telegram' ELSE 'email' END
         AND EXISTS (SELECT 1 FROM visible_lessons l JOIN publications p ON p.lesson_id=l.id
           WHERE p.id=o.job_id AND p.publication_sequence>0 AND p.html_url ~ $2
             AND l.enrollment_id=o.enrollment_id AND sha256(convert_to(l.email,'UTF8'))=o.mailbox_hash)
       WHERE o.job_id=$1 FOR NO KEY UPDATE OF e`,
        [job_id, worksheetPattern, botAvailable(), detailedNoticesAvailable()],
      )
    ).rows[0];
    if (!target) return;
    const lesson = target.detailed_notice_grant
      ? await homeworkNoticeLesson(db, job_id, target.enrollment_id, true)
      : undefined;
    // Withdrawal before any attempt leaves the plain notice. An attempted payload is frozen under
    // its idempotency key, so it goes out unchanged or not at all.
    const plain = !target.detail_granted && !target.first_attempt_at;
    const allowed =
      (target.detail_granted || plain) &&
      target.recipient_matches &&
      target.recipient &&
      permitted(target.student_id, target.email) &&
      (!target.detailed_notice_grant || lesson) &&
      (!target.email_content?.homeworkLessonDate ||
        target.email_content.homeworkLessonDate === lesson?.lessonDate?.toISOString());
    const content = allowed
      ? renderLearnerNotice(
          'homework',
          target.notice_language,
          target.notice_time_zone,
          lesson && !plain
            ? { kind: 'homework', ...lesson, display: target.homework_display }
            : undefined,
          target.teacher_display_name,
        )
      : null;
    const email =
      content && !target.telegram
        ? (target.email_content ??
          (target.first_attempt_at
            ? {
                subject: 'Домашнее задание опубликовано',
                text: 'Откройте задание в личном кабинете: https://learner.eslpipeline.com/portal',
              }
            : content.email))
        : null;
    await db.query(
      `UPDATE homework_email_outbox SET status=$2,email_content=$3,homework_display=NULL,
         detailed_notice_grant=CASE WHEN $4 THEN NULL ELSE detailed_notice_grant END,
         first_attempt_at=coalesce(first_attempt_at,now()) WHERE job_id=$1`,
      [job_id, !allowed ? 'suppressed' : target.telegram ? 'unknown' : 'pending', email, plain],
    );
    return allowed && target.recipient && content
      ? { job_id, attempts, recipient: target.recipient, content, email }
      : null;
  });
  if (!ready) return;
  const { job_id, attempts } = ready;
  const outcome = ready.email
    ? await send(job_id, ready.recipient, ready.email).catch(() => 'retry' as const)
    : await sendStudentTelegram(ready.recipient, ready.content.telegram);
  if (outcome === 'unknown') return;
  await withSanitizedPgLogging(() =>
    withPgClient((db) =>
      db.query(
        `UPDATE homework_email_outbox SET status=$3,
       accepted_at=CASE WHEN $3='accepted' THEN now() END,
       email_content=CASE WHEN $3='pending' THEN email_content END,
       due_at=now()+$4::integer * interval '1 minute'
     WHERE job_id=$1 AND attempts=$2 AND status IN ('pending','unknown')`,
        [
          job_id,
          attempts,
          outcome === 'retry' ? 'pending' : outcome,
          2 ** Math.min(6, attempts - 1),
        ],
      ),
    ),
  );
}
