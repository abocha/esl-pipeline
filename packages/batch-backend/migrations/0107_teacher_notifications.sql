-- Teacher notification preferences are scoped per workspace member (never shared with learner
-- enrollments). Destination email is always resolved from users.email for an active workspace
-- member with owner/admin/member role. Every event opt-in starts off so existing workspaces
-- receive no unsolicited notifications on rollout.
CREATE TABLE teacher_notification_preferences (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel text NOT NULL DEFAULT 'email'
    CONSTRAINT teacher_notification_preferences_channel_check CHECK (channel IN ('email')),
  language text NOT NULL DEFAULT 'en'
    CONSTRAINT teacher_notification_preferences_language_check CHECK (language IN ('ru', 'en')),
  booking_enabled boolean NOT NULL DEFAULT false,
  reschedule_enabled boolean NOT NULL DEFAULT false,
  cancellation_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

-- Durable outbox for teacher-facing notifications about learner-initiated schedule events.
-- Keyed by (request_id, user_id, channel) so retries and calendar reconciliation emit at most
-- one notification per learner booking request per recipient per channel.
-- Email content is frozen under the row idempotency key once first attempted, so retries send
-- the exact same payload or suppress the notice.
CREATE TABLE teacher_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  request_id uuid NOT NULL REFERENCES portal_booking_requests(id) ON DELETE CASCADE,
  lesson_id uuid REFERENCES student_lessons(id) ON DELETE SET NULL,
  kind text NOT NULL
    CONSTRAINT teacher_notices_kind_check CHECK (
      kind IN ('booked', 'moved', 'canceled', 'move_requested', 'cancel_requested')
    ),
  channel text NOT NULL
    CONSTRAINT teacher_notices_channel_check CHECK (channel IN ('email')),
  recipient_hash text NOT NULL,
  starts_at timestamptz NOT NULL,
  previous_starts_at timestamptz,
  duration_minutes integer NOT NULL
    CONSTRAINT teacher_notices_duration_check CHECK (duration_minutes > 0),
  status text NOT NULL DEFAULT 'pending'
    CONSTRAINT teacher_notices_status_check CHECK (
      status IN ('pending', 'accepted', 'failed', 'suppressed')
    ),
  email_content jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz,
  CONSTRAINT teacher_notices_previous_start_check CHECK (
    (kind IN ('moved', 'move_requested')) = (previous_starts_at IS NOT NULL)
  ),
  UNIQUE (request_id, user_id, channel)
);

CREATE INDEX idx_teacher_notices_due ON teacher_notices (due_at) WHERE status = 'pending';
CREATE INDEX idx_teacher_notices_workspace_created ON teacher_notices (workspace_id, created_at DESC);
