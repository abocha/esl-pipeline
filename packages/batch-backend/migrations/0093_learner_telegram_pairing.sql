CREATE TABLE student_portal_telegram_pairings (
  enrollment_id uuid PRIMARY KEY REFERENCES student_portal_enrollments(id) ON DELETE CASCADE,
  session_hash text NOT NULL REFERENCES student_portal_sessions(token_hash) ON DELETE CASCADE,
  proof_hash text UNIQUE NOT NULL,
  expires_at timestamptz NOT NULL,
  chat_id bigint CHECK (chat_id>0),
  display_name text,
  CHECK ((chat_id IS NULL) = (display_name IS NULL))
);
