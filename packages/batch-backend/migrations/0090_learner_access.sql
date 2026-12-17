-- Revoking and granting create separate security epochs; sessions are never restored.
ALTER TABLE student_portal_enrollments
  DROP CONSTRAINT verified_portal_mailbox,
  ADD COLUMN code_verified_at timestamptz,
  ADD COLUMN booking_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN telegram_subject text,
  ADD COLUMN telegram_chat_id bigint,
  ADD COLUMN telegram_messages boolean NOT NULL DEFAULT false,
  ADD COLUMN schedule_notifications boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT verified_portal_mailbox CHECK
    (verified_email IS NULL OR (verified_email=email AND (google_subject IS NOT NULL OR code_verified_at IS NOT NULL))),
  ADD CONSTRAINT linked_telegram_account CHECK
    ((telegram_chat_id IS NULL OR (telegram_chat_id>0 AND telegram_subject IS NOT NULL))
      AND (NOT telegram_messages OR telegram_chat_id IS NOT NULL));
CREATE UNIQUE INDEX student_portal_telegram_unique ON student_portal_enrollments(telegram_subject)
  WHERE revoked_at IS NULL AND telegram_subject IS NOT NULL;
CREATE UNIQUE INDEX student_portal_bot_unique ON student_portal_enrollments(telegram_chat_id)
  WHERE revoked_at IS NULL AND telegram_chat_id IS NOT NULL;

CREATE TABLE student_portal_codes (
  enrollment_id uuid PRIMARY KEY REFERENCES student_portal_enrollments(id) ON DELETE CASCADE,
  browser_hash text UNIQUE NOT NULL,
  proof text NOT NULL,
  mailbox_hash text NOT NULL,
  sent_at timestamptz NOT NULL,
  hour_started timestamptz NOT NULL,
  sent_count integer NOT NULL,
  failures integer NOT NULL DEFAULT 0
);

CREATE TABLE student_portal_telegram_attempts (
  state_hash text PRIMARY KEY, browser_hash text NOT NULL,
  verifier text NOT NULL, nonce text NOT NULL, expires_at timestamptz NOT NULL,
  session_hash text REFERENCES student_portal_sessions(token_hash) ON DELETE CASCADE,
  mode text NOT NULL CHECK(mode IN ('login','link','messages')),
  CHECK ((mode='login')=(session_hash IS NULL))
);

ALTER TABLE homework_email_outbox ADD COLUMN telegram_recipient_hash text;
