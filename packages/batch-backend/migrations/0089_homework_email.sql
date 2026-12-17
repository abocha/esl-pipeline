-- Only a matching authoritative sign-in verifies the enrolled mailbox. No backfill.
ALTER TABLE student_portal_enrollments
  ADD COLUMN verified_email text,
  ADD COLUMN homework_email_enabled boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT verified_portal_mailbox CHECK
    (verified_email IS NULL OR (verified_email = email AND google_subject IS NOT NULL));

CREATE TABLE homework_email_outbox (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  enrollment_id uuid NOT NULL REFERENCES student_portal_enrollments(id) ON DELETE CASCADE,
  mailbox_hash bytea NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','suppressed','expired','failed')),
  due_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  accepted_at timestamptz
);
CREATE INDEX homework_email_due ON homework_email_outbox (due_at) WHERE status='pending';
