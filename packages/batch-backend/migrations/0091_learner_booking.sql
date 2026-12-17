-- A workspace policy plus an individual grant are required. No existing student is enabled.
CREATE TABLE portal_booking_rules (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  approved_by uuid NOT NULL REFERENCES users(id),
  rules jsonb NOT NULL,
  version uuid NOT NULL DEFAULT gen_random_uuid()
);
ALTER TABLE calendar_operations DROP CONSTRAINT calendar_operations_kind_check,
  ADD CONSTRAINT calendar_operations_kind_check CHECK
  (kind IN ('setup','create','bind','sync','refresh','cancel_lesson','move_lesson'));
CREATE TABLE portal_booking_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enrollment_id uuid NOT NULL REFERENCES student_portal_enrollments(id),
  request_key uuid NOT NULL,
  payload_hash text NOT NULL,
  action text NOT NULL CHECK(action IN ('book','move','cancel')),
  lesson_id uuid REFERENCES student_lessons(id),
  original_start timestamptz,
  starts_at timestamptz,
  duration_minutes integer NOT NULL CHECK(duration_minutes>0),
  operation_id uuid UNIQUE REFERENCES calendar_operations(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK ((action='book')=(lesson_id IS NULL) AND (action='cancel')=(starts_at IS NULL)),
  UNIQUE (enrollment_id,request_key)
);
CREATE INDEX portal_booking_holds ON portal_booking_requests(starts_at) WHERE operation_id IS NOT NULL;
CREATE UNIQUE INDEX portal_pending_review ON portal_booking_requests(lesson_id)
  WHERE operation_id IS NULL AND resolved_at IS NULL;
CREATE TABLE portal_booking_notices (
  request_id uuid PRIMARY KEY REFERENCES portal_booking_requests(id),
  channel text NOT NULL CHECK(channel IN ('email','telegram')),
  recipient_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','failed','suppressed','unknown')),
  due_at timestamptz NOT NULL DEFAULT now(),
  first_attempt_at timestamptz
);
CREATE INDEX portal_notice_due ON portal_booking_notices(due_at) WHERE status='pending';
