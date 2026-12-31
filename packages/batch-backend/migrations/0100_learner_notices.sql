-- Every new choice starts off and existing choices keep their meaning. Nothing is backfilled,
-- so no earlier lesson or payment is announced.
ALTER TABLE student_portal_enrollments
  ADD COLUMN payment_notifications boolean NOT NULL DEFAULT false,
  ADD COLUMN lesson_reminders boolean NOT NULL DEFAULT false,
  ADD COLUMN soon_reminder boolean NOT NULL DEFAULT false,
  -- auto: the connected bot, otherwise email. Two places only when the learner picks both.
  ADD COLUMN notice_delivery text NOT NULL DEFAULT 'auto'
    CONSTRAINT learner_notice_delivery CHECK (notice_delivery IN ('auto','email','both'));

-- Hashed invited addresses of the Google event. NULL means not observed yet.
ALTER TABLE calendar_lesson_bindings ADD COLUMN guest_hashes text[];

-- One row per event and channel, so an uncertain bot attempt never affects a chosen email.
CREATE TABLE learner_notices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES student_portal_enrollments(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN
    ('homework','booked','moved','canceled','schedule','payment','reminder','reminder_soon')),
  job_id uuid REFERENCES jobs(id) ON DELETE CASCADE,
  payment_id uuid REFERENCES student_payment_records(id) ON DELETE CASCADE,
  starts_at timestamptz,
  channel text NOT NULL CHECK (channel IN ('email','telegram')),
  recipient_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','accepted','failed','suppressed','unknown')),
  created_at timestamptz NOT NULL DEFAULT now(),
  due_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz,
  CONSTRAINT learner_notice_subject CHECK (
    (kind='homework') = (job_id IS NOT NULL) AND (kind='payment') = (payment_id IS NOT NULL)
    AND (kind IN ('homework','payment')) = (starts_at IS NULL))
);
CREATE INDEX learner_notice_due ON learner_notices(due_at) WHERE status='pending';
CREATE UNIQUE INDEX learner_notice_homework ON learner_notices(job_id,enrollment_id,channel)
  WHERE kind='homework';
CREATE UNIQUE INDEX learner_notice_payment ON learner_notices(payment_id,enrollment_id,channel)
  WHERE kind='payment';
CREATE UNIQUE INDEX learner_notice_reminder ON learner_notices(enrollment_id,starts_at,kind,channel)
  WHERE kind IN ('reminder','reminder_soon');
