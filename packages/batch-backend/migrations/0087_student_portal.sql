CREATE TABLE student_portal_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(btrim(email)) AND email <> ''),
  google_subject text,
  revoked_at timestamptz,
  FOREIGN KEY (student_id, workspace_id) REFERENCES students(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX student_portal_active_email ON student_portal_enrollments(email)
  WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX student_portal_active_subject ON student_portal_enrollments(google_subject)
  WHERE revoked_at IS NULL AND google_subject IS NOT NULL;
CREATE UNIQUE INDEX student_portal_active_student ON student_portal_enrollments(student_id)
  WHERE revoked_at IS NULL;

CREATE TABLE student_portal_google_attempts (
  state_hash text PRIMARY KEY,
  browser_hash text NOT NULL,
  verifier text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX student_portal_attempt_expiration ON student_portal_google_attempts(expires_at);
CREATE TABLE student_portal_sessions (
  token_hash text PRIMARY KEY,
  enrollment_id uuid NOT NULL REFERENCES student_portal_enrollments(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX student_portal_session_expiration ON student_portal_sessions(expires_at);
