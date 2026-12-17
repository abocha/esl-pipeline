import { createHash, randomBytes } from 'node:crypto';

import { HOMEWORK_SHARE_HOST, HOMEWORK_SHARE_TOKEN } from '@esl-pipeline/orchestrator';

import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';
import { type FileFormat, type Material, materialList } from './student-materials.js';

export const portalToken = () => randomBytes(32).toString('base64url');
export const portalTokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
type Attempt = { state: string; browser: string; verifier: string; nonce: string };
type Identity = { subject: string; email: string; googleControlsMailbox: boolean };
type PortalLesson = {
  id: string;
  startsAt: string;
  durationMinutes: number;
  status: 'scheduled' | 'completed' | 'canceled' | 'no_show';
  homework: string[];
};
export type PortalHome = {
  lessons: PortalLesson[];
  materials: Material[];
  balance: number;
  payments: { amountMinor: number; currency: string; date: string }[];
};

// Archived student records retain their approved read access. Only the session
// and its explicit enrollment establish the student/workspace for these reads.
const owned = (alias: string) => `${alias}.student_id = a.student_id AND
  (${alias}.workspace_id = a.workspace_id OR (${alias}.workspace_id IS NULL
    AND a.workspace_id = '00000000-0000-4000-8000-000000000001'::uuid))`;
export const authorizedPortalLessons = `authorized AS (
  SELECT e.student_id, e.workspace_id FROM student_portal_sessions p
  JOIN student_portal_enrollments e ON e.id = p.enrollment_id
  JOIN students s ON (s.id,s.workspace_id) = (e.student_id,e.workspace_id)
  WHERE p.token_hash = $1 AND p.expires_at > now() AND e.revoked_at IS NULL
), visible_lessons AS (
  SELECT l.id, a.student_id, a.workspace_id, l.starts_at, l.duration_minutes, l.status
  FROM authorized a JOIN student_lessons l ON ${owned('l')}
  WHERE l.schedule_hidden_at IS NULL
)`;

// The public reader accepts exactly one opaque path segment, never arbitrary HTTPS links.
export const worksheetPattern = `^https://${HOMEWORK_SHARE_HOST.replaceAll('.', '[.]')}/${HOMEWORK_SHARE_TOKEN.source.slice(1)}`;

const pilotWorksheetPattern = `^https://learner[.]eslpipeline[.]com/worksheet/${HOMEWORK_SHARE_TOKEN.source.slice(1)}`;

export function readMaterialFile(token: string, id: string) {
  return withSanitizedPgLogging(() =>
    withPgClient(
      async (db) =>
        (
          await db.query<{ content: Buffer; format: FileFormat }>(
            `WITH ${authorizedPortalLessons}
      SELECT m.content,m.format FROM authorized a JOIN student_materials m
      ON (m.student_id,m.workspace_id)=(a.student_id,a.workspace_id) WHERE m.id=$2 AND m.content IS NOT NULL`,
            [portalTokenHash(token), id],
          )
        ).rows[0],
    ),
  );
}

export const portalPublications = `html_jobs AS (
            SELECT j.id, j.lesson_id, j.user_id, j.source_job_id, j.draft_id, j.prompt_package_id,
                   j.publication_sequence, j.html_url, j.published_content_hash
            FROM visible_lessons l JOIN jobs j ON j.lesson_id=l.id AND j.student_id=l.student_id
            WHERE j.state='succeeded' AND j.publish_target='html'
              AND j.published_content_hash=j.assignment_artifact->>'contentHash'
          ), publications AS (
            SELECT j.id AS root, j.* FROM html_jobs j WHERE j.source_job_id IS NULL
            UNION ALL
            SELECT p.root, j.* FROM publications p JOIN html_jobs j ON j.source_job_id=p.id
              AND j.lesson_id=p.lesson_id AND j.user_id=p.user_id
              AND j.draft_id=p.draft_id AND j.prompt_package_id=p.prompt_package_id
          )`;

export const portalStore = {
  beginAttempt(attempt: Attempt) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_google_attempts WHERE expires_at <= now()');
        await db.query(
          `INSERT INTO student_portal_google_attempts (state_hash, browser_hash, verifier, nonce, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
          [
            portalTokenHash(attempt.state),
            portalTokenHash(attempt.browser),
            attempt.verifier,
            attempt.nonce,
          ],
        );
      }),
    );
  },
  consumeAttempt(state: string, browser: string) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        const { rows } = await db.query<Pick<Attempt, 'verifier' | 'nonce'>>(
          `DELETE FROM student_portal_google_attempts
         WHERE state_hash = $1 AND browser_hash = $2 AND expires_at > now()
         RETURNING verifier, nonce`,
          [portalTokenHash(state), portalTokenHash(browser)],
        );
        return rows[0] ?? null;
      }),
    );
  },
  startSession(identity: Identity, token: string, pilotStudent?: string) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_sessions WHERE expires_at <= now()');
        // An approved mailbox can be linked once. Subsequent sign-ins use the stable Google subject.
        const { rowCount } = await db.query(
          `WITH candidate AS (
           SELECT e.id FROM student_portal_enrollments e
           JOIN students s ON (s.id, s.workspace_id) = (e.student_id, e.workspace_id)
           WHERE e.revoked_at IS NULL AND ($5::uuid IS NULL OR (e.student_id=$5 AND e.email=$2))
             AND (e.google_subject = $1 OR
               ($3::boolean AND e.google_subject IS NULL AND e.email = $2))
           ORDER BY (e.google_subject = $1) DESC NULLS LAST LIMIT 1
         ), bound AS (
           UPDATE student_portal_enrollments e SET google_subject = $1,
             verified_email = CASE WHEN $3::boolean AND e.email = $2 THEN e.email END
           FROM candidate
           WHERE e.id = candidate.id AND e.revoked_at IS NULL AND ($5::uuid IS NULL OR (e.student_id=$5 AND e.email=$2))
             AND (e.google_subject = $1 OR ($3::boolean AND e.google_subject IS NULL AND e.email = $2))
           RETURNING e.id
         )
         INSERT INTO student_portal_sessions (token_hash, enrollment_id, expires_at)
         SELECT $4, id, now() + interval '8 hours' FROM bound`,
          [
            identity.subject,
            identity.email.trim().toLowerCase(),
            identity.googleControlsMailbox,
            portalTokenHash(token),
            pilotStudent ?? null,
          ],
        );
        return rowCount === 1;
      }),
    );
  },
  endSession(token: string) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_sessions WHERE token_hash = $1', [
          portalTokenHash(token),
        ]);
      }),
    );
  },
  readHome(
    token: string,
    source: 'homework' | 'closed-pilot' = 'homework',
  ): Promise<PortalHome | null> {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        const { rows } = await db.query<PortalHome>(
          `WITH RECURSIVE ${authorizedPortalLessons},
          ${portalPublications}, current_sheets AS (
            SELECT DISTINCT ON (root) lesson_id, html_url, root
            FROM publications
            WHERE publication_sequence > 0 AND html_url ~ $2
            ORDER BY root, publication_sequence DESC, id DESC
          )
          SELECT ARRAY(
            SELECT json_build_object('id',l.id,'startsAt',l.starts_at,
              'durationMinutes',l.duration_minutes,'status',l.status,
              'homework',ARRAY(SELECT html_url FROM current_sheets WHERE lesson_id=l.id ORDER BY root))
            FROM visible_lessons l ORDER BY l.starts_at DESC,l.id DESC
          ) AS lessons, ${materialList},
          (SELECT COALESCE(SUM(c.quantity_delta),0)::int FROM student_credit_events c
            WHERE ${owned('c')} AND c.voided_at IS NULL) AS balance,
          ARRAY(SELECT json_build_object('date',to_char(p.received_at,'YYYY-MM-DD'),
            'amountMinor',p.amount_minor,'currency',p.currency)
            FROM student_payment_records p WHERE ${owned('p')} AND p.voided_at IS NULL
            ORDER BY p.received_at DESC,p.id DESC) AS payments
          FROM authorized a`,
          [
            portalTokenHash(token),
            source === 'closed-pilot' ? pilotWorksheetPattern : worksheetPattern,
          ],
        );
        return rows[0] ?? null;
      }),
    );
  },
};
