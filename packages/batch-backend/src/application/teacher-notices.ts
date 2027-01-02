import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';

import type {
  TeacherNotificationChannel,
  TeacherNotificationLanguage,
  TeacherNotificationPreferencesDto,
  UpdateTeacherNotificationPreferencesRequest,
} from '@esl-pipeline/contracts';

import { calendarTransaction } from '../domain/calendar-repository.js';
import type { NoticeEmail } from '../domain/learner-notice-content.js';
import { renderTeacherNotice, type TeacherNoticeKind } from '../domain/teacher-notice-content.js';
import { withPgClient } from '../infrastructure/db.js';
import { sendNoticeEmail } from '../infrastructure/learner-notice-email.js';

const ELIGIBLE_TEACHER_ROLES = ['owner', 'admin', 'member'] as const;

export class TeacherNotificationError extends Error {
  constructor(
    readonly code: 'teacher_notification_forbidden',
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TeacherNotificationError';
  }
}

export function teacherNoticesEnabled(): boolean {
  return (
    process.env.STUDENT_PORTAL_ENABLED === 'true' &&
    process.env.STUDENT_BOOKING_ENABLED === 'true' &&
    process.env.TEACHER_BOOKING_NOTICES_ENABLED !== 'false'
  );
}

export function normalizeTeacherRecipientEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function hashTeacherRecipient(email: string): string {
  return createHash('sha256').update(normalizeTeacherRecipientEmail(email), 'utf8').digest('hex');
}

const sqlRecipientHash = (expr: string) =>
  `encode(sha256(convert_to(lower(btrim(${expr})),'UTF8')),'hex')`;

interface MemberPreferencesRow {
  role: string;
  email: string;
  channel: TeacherNotificationChannel | null;
  language: TeacherNotificationLanguage | null;
  booking_enabled: boolean | null;
  reschedule_enabled: boolean | null;
  cancellation_enabled: boolean | null;
  updated_at: Date | null;
}

function mapPreferencesDto(
  workspaceId: string,
  row: MemberPreferencesRow,
): TeacherNotificationPreferencesDto {
  return {
    workspaceId,
    channel: row.channel ?? 'email',
    recipientEmail: row.email,
    language: row.language ?? 'en',
    bookingEnabled: row.booking_enabled ?? false,
    rescheduleEnabled: row.reschedule_enabled ?? false,
    cancellationEnabled: row.cancellation_enabled ?? false,
    deliveryAvailable: Boolean(process.env.RESEND_API_KEY?.trim()),
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null,
  };
}

async function assertEligibleTeacherMember(
  db: PoolClient,
  workspaceId: string,
  userId: string,
): Promise<MemberPreferencesRow> {
  const row = (
    await db.query<MemberPreferencesRow>(
      `SELECT m.role, u.email, p.channel, p.language, p.booking_enabled, p.reschedule_enabled,
         p.cancellation_enabled, p.updated_at
       FROM workspace_memberships m
       JOIN users u ON u.id = m.user_id
       LEFT JOIN teacher_notification_preferences p
         ON p.workspace_id = m.workspace_id AND p.user_id = m.user_id
       WHERE m.workspace_id = $1 AND m.user_id = $2 AND u.is_active`,
      [workspaceId, userId],
    )
  ).rows[0];
  if (!row || !(ELIGIBLE_TEACHER_ROLES as readonly string[]).includes(row.role)) {
    throw new TeacherNotificationError(
      'teacher_notification_forbidden',
      403,
      'Active teacher workspace membership is required for notification preferences',
    );
  }
  return row;
}

export async function getTeacherNotificationPreferences(
  workspaceId: string,
  userId: string,
  runWithClient: typeof withPgClient = withPgClient,
): Promise<TeacherNotificationPreferencesDto> {
  return runWithClient(async (db) => {
    const row = await assertEligibleTeacherMember(db, workspaceId, userId);
    return mapPreferencesDto(workspaceId, row);
  });
}

export async function updateTeacherNotificationPreferences(
  workspaceId: string,
  userId: string,
  patch: UpdateTeacherNotificationPreferencesRequest,
  runWithClient: typeof withPgClient = withPgClient,
): Promise<TeacherNotificationPreferencesDto> {
  return runWithClient(async (db) => {
    const current = await assertEligibleTeacherMember(db, workspaceId, userId);
    const nextChannel: TeacherNotificationChannel = patch.channel ?? current.channel ?? 'email';
    const nextLanguage: TeacherNotificationLanguage = patch.language ?? current.language ?? 'en';
    const nextBooking = patch.bookingEnabled ?? current.booking_enabled ?? false;
    const nextReschedule = patch.rescheduleEnabled ?? current.reschedule_enabled ?? false;
    const nextCancellation = patch.cancellationEnabled ?? current.cancellation_enabled ?? false;

    const saved = (
      await db.query<{
        channel: TeacherNotificationChannel;
        language: TeacherNotificationLanguage;
        booking_enabled: boolean;
        reschedule_enabled: boolean;
        cancellation_enabled: boolean;
        updated_at: Date;
      }>(
        `INSERT INTO teacher_notification_preferences (
           workspace_id, user_id, channel, language,
           booking_enabled, reschedule_enabled, cancellation_enabled
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (workspace_id, user_id) DO UPDATE
         SET
           channel = EXCLUDED.channel,
           language = EXCLUDED.language,
           booking_enabled = EXCLUDED.booking_enabled,
           reschedule_enabled = EXCLUDED.reschedule_enabled,
           cancellation_enabled = EXCLUDED.cancellation_enabled,
           updated_at = now()
         RETURNING channel, language, booking_enabled, reschedule_enabled, cancellation_enabled, updated_at`,
        [
          workspaceId,
          userId,
          nextChannel,
          nextLanguage,
          nextBooking,
          nextReschedule,
          nextCancellation,
        ],
      )
    ).rows[0]!;

    return mapPreferencesDto(workspaceId, {
      ...current,
      ...saved,
    });
  });
}

const ACTION_FOR_CONFIRMED_KIND: Record<
  'booked' | 'moved' | 'canceled',
  'book' | 'move' | 'cancel'
> = {
  booked: 'book',
  moved: 'move',
  canceled: 'cancel',
};

/**
 * Enqueues teacher notifications inside the calendar confirmation transaction for a learner-initiated
 * booking, reschedule, or cancellation. Teacher-initiated calendar operations have no matching row in
 * `portal_booking_requests`, so this naturally emits zero notifications for teacher actions or
 * external Google Calendar sync echoes.
 */
export async function enqueueTeacherNoticeForOperation(
  db: PoolClient,
  operationId: string,
  kind: 'booked' | 'moved' | 'canceled',
): Promise<number> {
  if (!teacherNoticesEnabled()) return 0;
  const action = ACTION_FOR_CONFIRMED_KIND[kind];
  const result = await db.query(
    `INSERT INTO teacher_notices (
       workspace_id, user_id, student_id, request_id, lesson_id,
       kind, channel, recipient_hash, starts_at, previous_starts_at, duration_minutes
     )
     SELECT
       e.workspace_id,
       m.user_id,
       e.student_id,
       r.id,
       coalesce(
         r.lesson_id,
         (SELECT b.lesson_id
          FROM calendar_lesson_bindings b
          JOIN calendar_schedule_bindings sb ON sb.id = b.schedule_binding_id
          WHERE sb.setup_operation_id = r.operation_id
          ORDER BY b.lesson_id
          LIMIT 1)
       ),
       $3,
       p.channel,
       ${sqlRecipientHash('u.email')},
       CASE WHEN $3 = 'canceled' THEN r.original_start ELSE r.starts_at END,
       CASE WHEN $3 = 'moved' THEN r.original_start ELSE NULL END,
       r.duration_minutes
     FROM portal_booking_requests r
     JOIN student_portal_enrollments e ON e.id = r.enrollment_id
     JOIN students s ON s.id = e.student_id AND s.workspace_id = e.workspace_id
     JOIN workspace_memberships m
       ON m.workspace_id = e.workspace_id AND m.role IN ('owner', 'admin', 'member')
     JOIN users u ON u.id = m.user_id AND u.is_active
     JOIN teacher_notification_preferences p
       ON p.workspace_id = m.workspace_id AND p.user_id = m.user_id
     WHERE r.operation_id = $1
       AND r.action = $2
       AND (
         ($3 = 'booked' AND p.booking_enabled)
         OR ($3 = 'moved' AND p.reschedule_enabled)
         OR ($3 = 'canceled' AND p.cancellation_enabled)
       )
       AND (CASE WHEN $3 = 'canceled' THEN r.original_start ELSE r.starts_at END) IS NOT NULL
       AND ($3 <> 'moved' OR r.original_start IS NOT NULL)
     ON CONFLICT (request_id, user_id, channel) DO NOTHING`,
    [operationId, action, kind],
  );
  return result.rowCount ?? 0;
}

/**
 * Enqueues teacher notifications inside `submitBooking` when a learner submits a late reschedule or
 * late cancellation request past the cutoff (requiring teacher review).
 */
export async function enqueueTeacherNoticeForLateRequest(
  db: PoolClient,
  requestId: string,
  kind: 'move_requested' | 'cancel_requested',
): Promise<number> {
  if (!teacherNoticesEnabled()) return 0;
  const action = kind === 'move_requested' ? 'move' : 'cancel';
  const result = await db.query(
    `INSERT INTO teacher_notices (
       workspace_id, user_id, student_id, request_id, lesson_id,
       kind, channel, recipient_hash, starts_at, previous_starts_at, duration_minutes
     )
     SELECT
       e.workspace_id,
       m.user_id,
       e.student_id,
       r.id,
       r.lesson_id,
       $3,
       p.channel,
       ${sqlRecipientHash('u.email')},
       CASE WHEN $3 = 'cancel_requested' THEN r.original_start ELSE r.starts_at END,
       CASE WHEN $3 = 'move_requested' THEN r.original_start ELSE NULL END,
       r.duration_minutes
     FROM portal_booking_requests r
     JOIN student_portal_enrollments e ON e.id = r.enrollment_id
     JOIN students s ON s.id = e.student_id AND s.workspace_id = e.workspace_id
     JOIN workspace_memberships m
       ON m.workspace_id = e.workspace_id AND m.role IN ('owner', 'admin', 'member')
     JOIN users u ON u.id = m.user_id AND u.is_active
     JOIN teacher_notification_preferences p
       ON p.workspace_id = m.workspace_id AND p.user_id = m.user_id
     WHERE r.id = $1
       AND r.operation_id IS NULL
       AND r.action = $2
       AND (
         ($3 = 'move_requested' AND p.reschedule_enabled)
         OR ($3 = 'cancel_requested' AND p.cancellation_enabled)
       )
       AND (CASE WHEN $3 = 'cancel_requested' THEN r.original_start ELSE r.starts_at END) IS NOT NULL
       AND ($3 <> 'move_requested' OR r.original_start IS NOT NULL)
     ON CONFLICT (request_id, user_id, channel) DO NOTHING`,
    [requestId, action, kind],
  );
  return result.rowCount ?? 0;
}

interface ClaimedTeacherNotice {
  id: string;
  workspace_id: string;
  user_id: string;
  student_id: string;
  kind: TeacherNoticeKind;
  channel: TeacherNotificationChannel;
  recipient_hash: string;
  starts_at: Date;
  previous_starts_at: Date | null;
  duration_minutes: number;
  email_content: NoticeEmail | null;
  first_attempt_at: Date | null;
  recipient_email: string | null;
  user_active: boolean | null;
  member_role: string | null;
  pref_channel: TeacherNotificationChannel | null;
  pref_language: TeacherNotificationLanguage | null;
  booking_enabled: boolean | null;
  reschedule_enabled: boolean | null;
  cancellation_enabled: boolean | null;
  learner_name: string | null;
  workspace_timezone: string | null;
}

export function isTeacherNoticePreferenceEnabled(
  kind: TeacherNoticeKind,
  prefs: {
    booking_enabled: boolean | null;
    reschedule_enabled: boolean | null;
    cancellation_enabled: boolean | null;
  },
): boolean {
  if (kind === 'booked') return prefs.booking_enabled === true;
  if (kind === 'moved' || kind === 'move_requested') return prefs.reschedule_enabled === true;
  return prefs.cancellation_enabled === true;
}

export type SendTeacherNoticeEmail = typeof sendNoticeEmail;

/**
 * Claims and dispatches at most one due teacher notice. Returns `false` when no pending teacher
 * notice is due, `true` when one row was processed (delivered, retried, failed, or suppressed).
 */
export async function dispatchTeacherNotice(
  apiKey?: string,
  sendEmail: SendTeacherNoticeEmail = sendNoticeEmail,
  runTransaction: typeof calendarTransaction = calendarTransaction,
): Promise<boolean> {
  if (!teacherNoticesEnabled()) return false;
  const claimed = await runTransaction(async (db) => {
    await db.query(
      `UPDATE teacher_notices
       SET status = 'suppressed', email_content = NULL
       WHERE status = 'pending'
         AND coalesce(first_attempt_at, due_at) <= now() - interval '23 hours'`,
    );

    const row = (
      await db.query<ClaimedTeacherNotice>(
        `SELECT
           n.id, n.workspace_id, n.user_id, n.student_id, n.kind, n.channel,
           n.recipient_hash, n.starts_at, n.previous_starts_at, n.duration_minutes,
           n.email_content, n.first_attempt_at,
           u.email AS recipient_email,
           u.is_active AS user_active,
           m.role AS member_role,
           p.channel AS pref_channel,
           p.language AS pref_language,
           p.booking_enabled,
           p.reschedule_enabled,
           p.cancellation_enabled,
           coalesce(nullif(btrim(s.display_name), ''), s.student) AS learner_name,
           wbs.timezone AS workspace_timezone
         FROM teacher_notices n
         LEFT JOIN users u ON u.id = n.user_id
         LEFT JOIN workspace_memberships m
           ON m.workspace_id = n.workspace_id AND m.user_id = n.user_id
         LEFT JOIN teacher_notification_preferences p
           ON p.workspace_id = n.workspace_id AND p.user_id = n.user_id
         LEFT JOIN students s
           ON s.id = n.student_id AND s.workspace_id = n.workspace_id
         LEFT JOIN workspace_business_settings wbs
           ON wbs.workspace_id = n.workspace_id
         WHERE n.status = 'pending' AND n.due_at <= now()
         ORDER BY n.due_at ASC
         LIMIT 1
         FOR NO KEY UPDATE OF n SKIP LOCKED`,
      )
    ).rows[0];

    if (!row) return null;

    const allowed = Boolean(
      apiKey &&
        row.user_active === true &&
        row.member_role &&
        (ELIGIBLE_TEACHER_ROLES as readonly string[]).includes(row.member_role) &&
        row.recipient_email &&
        hashTeacherRecipient(row.recipient_email) === row.recipient_hash &&
        row.pref_channel === row.channel &&
        row.learner_name &&
        isTeacherNoticePreferenceEnabled(row.kind, row),
    );

    if (!allowed) {
      await db.query(
        `UPDATE teacher_notices
         SET status = 'suppressed', email_content = NULL,
             first_attempt_at = coalesce(first_attempt_at, now())
         WHERE id = $1`,
        [row.id],
      );
      return {
        id: row.id,
        recipientEmail: null as string | null,
        email: null as NoticeEmail | null,
      };
    }

    const email: NoticeEmail =
      row.email_content ??
      renderTeacherNotice({
        kind: row.kind,
        language: row.pref_language ?? 'en',
        timeZone: row.workspace_timezone,
        studentId: row.student_id,
        learnerDisplayName: row.learner_name!,
        startsAt: row.starts_at,
        previousStartsAt: row.previous_starts_at,
        durationMinutes: row.duration_minutes,
      });

    // Freeze the payload under this notice's idempotency key before provider I/O.
    await db.query(
      `UPDATE teacher_notices
       SET first_attempt_at = coalesce(first_attempt_at, now()),
           due_at = now() + interval '2 minutes',
           email_content = $2
       WHERE id = $1`,
      [row.id, email],
    );

    return { id: row.id, recipientEmail: row.recipient_email!, email };
  });

  if (!claimed) return false;
  if (!claimed.recipientEmail || !claimed.email) return true;

  let outcome: 'accepted' | 'retry' | 'failed';
  try {
    outcome = await sendEmail(
      apiKey!,
      'teacher-notice/' + claimed.id,
      claimed.recipientEmail,
      claimed.email,
    );
  } catch {
    outcome = 'retry';
  }

  const nextStatus = outcome === 'retry' ? 'pending' : outcome;
  await runTransaction((db) =>
    db.query(
      `UPDATE teacher_notices
       SET status = $2,
           email_content = CASE WHEN $2 = 'pending' THEN email_content ELSE NULL END
       WHERE id = $1 AND status = 'pending'`,
      [claimed.id, nextStatus],
    ),
  );

  return true;
}
