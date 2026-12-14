import { createHash, randomBytes } from 'node:crypto';

import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';

export const portalToken = () => randomBytes(32).toString('base64url');
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
type Attempt = { state: string; browser: string; verifier: string; nonce: string };
type Identity = { subject: string; email: string; googleControlsMailbox: boolean };
type Lesson = { startsAt: string; timezone: string; title: string | null };
export type PortalHome = {
  upcoming: (Lesson & { durationMinutes: number })[];
  homework: (Omit<Lesson, 'title'> & { url: string })[];
};

export const portalStore = {
  beginAttempt(attempt: Attempt) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_google_attempts WHERE expires_at <= now()');
        await db.query(
          `INSERT INTO student_portal_google_attempts (state_hash, browser_hash, verifier, nonce, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '10 minutes')`,
          [hash(attempt.state), hash(attempt.browser), attempt.verifier, attempt.nonce],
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
          [hash(state), hash(browser)],
        );
        return rows[0] ?? null;
      }),
    );
  },
  startSession(identity: Identity, token: string) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_sessions WHERE expires_at <= now()');
        // An approved mailbox can be linked once. Subsequent sign-ins use the stable Google subject.
        const { rowCount } = await db.query(
          `WITH candidate AS (
           SELECT e.id FROM student_portal_enrollments e
           JOIN students s ON (s.id, s.workspace_id) = (e.student_id, e.workspace_id)
           WHERE e.revoked_at IS NULL AND s.archived_at IS NULL
             AND (e.google_subject = $1 OR
               ($3::boolean AND e.google_subject IS NULL AND e.email = $2))
           ORDER BY (e.google_subject = $1) DESC NULLS LAST LIMIT 1
         ), bound AS (
           UPDATE student_portal_enrollments e SET google_subject = $1 FROM candidate
           WHERE e.id = candidate.id AND e.revoked_at IS NULL
             AND (e.google_subject = $1 OR e.google_subject IS NULL)
           RETURNING e.id
         )
         INSERT INTO student_portal_sessions (token_hash, enrollment_id, expires_at)
         SELECT $4, id, now() + interval '8 hours' FROM bound`,
          [
            identity.subject,
            identity.email.trim().toLowerCase(),
            identity.googleControlsMailbox,
            hash(token),
          ],
        );
        return rowCount === 1;
      }),
    );
  },
  endSession(token: string) {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        await db.query('DELETE FROM student_portal_sessions WHERE token_hash = $1', [hash(token)]);
      }),
    );
  },
  readHome(token: string): Promise<PortalHome | null> {
    return withSanitizedPgLogging(() =>
      withPgClient(async (db) => {
        const { rows } = await db.query<PortalHome>(
          `WITH authorized AS (
           SELECT e.student_id, e.workspace_id FROM student_portal_sessions p
           JOIN student_portal_enrollments e ON e.id = p.enrollment_id
           JOIN students s ON (s.id, s.workspace_id) = (e.student_id, e.workspace_id)
           WHERE p.token_hash = $1 AND p.expires_at > now() AND e.revoked_at IS NULL
             AND s.archived_at IS NULL
         )
         SELECT ARRAY(
           SELECT json_build_object('startsAt', l.starts_at, 'timezone', l.timezone,
             'durationMinutes', l.duration_minutes, 'title', l.title)
           FROM student_lessons l
           WHERE (l.student_id, l.workspace_id) = (a.student_id, a.workspace_id)
             AND l.status = 'scheduled' AND l.schedule_hidden_at IS NULL AND l.starts_at >= now()
           ORDER BY l.starts_at, l.id LIMIT 12
         ) AS upcoming, ARRAY(
           SELECT json_build_object('startsAt', l.starts_at, 'timezone', l.timezone, 'url', published.html_url)
           FROM student_lessons l
           JOIN LATERAL (
             SELECT j.html_url FROM jobs j
             WHERE j.lesson_id = l.id AND j.student_id = a.student_id
               AND j.state = 'succeeded'
               AND j.html_url LIKE 'https://%'
             ORDER BY coalesce(j.finished_at, j.updated_at, j.created_at) DESC, j.id DESC LIMIT 1
           ) published ON true
           WHERE (l.student_id, l.workspace_id) = (a.student_id, a.workspace_id)
             AND l.schedule_hidden_at IS NULL
           ORDER BY l.starts_at DESC, l.id DESC LIMIT 30
         ) AS homework FROM authorized a`,
          [hash(token)],
        );
        return rows[0] ?? null;
      }),
    );
  },
};
