ALTER TABLE student_portal_enrollments
  ADD COLUMN notice_language text NOT NULL DEFAULT 'ru'
    CONSTRAINT learner_notice_language CHECK (notice_language IN ('ru','en')),
  ADD COLUMN notice_time_zone text,
  ADD COLUMN detailed_notice_grant uuid;

-- The grant is captured at enqueue and compared at delivery. Re-enabling creates a new grant.
-- Email content survives only while a retry is pending, so a key always has one payload.
ALTER TABLE learner_notices
  ADD COLUMN detailed_notice_grant uuid,
  ADD COLUMN lesson_id uuid,
  ADD COLUMN previous_starts_at timestamptz,
  ADD COLUMN duration_minutes integer,
  ADD COLUMN email_content jsonb;

ALTER TABLE homework_email_outbox
  ADD COLUMN detailed_notice_grant uuid,
  ADD COLUMN email_content jsonb;
