-- Only publications committed by a handoff-aware writer create work. In particular,
-- absence of an entry for an older job does not distinguish ready reuse from a crash.
CREATE TABLE homework_memory_handoffs (
  assignment_lineage_key uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  student_id uuid NOT NULL,
  retry_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX idx_homework_memory_handoffs_retry
  ON homework_memory_handoffs (retry_at, assignment_lineage_key);
