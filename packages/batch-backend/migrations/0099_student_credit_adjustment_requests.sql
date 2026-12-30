-- A credit adjustment and its durable request identity commit together, so an
-- uncertain response can be retried without posting the adjustment twice.
CREATE TABLE student_credit_adjustment_requests (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  request_id UUID NOT NULL,
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (workspace_id, student_id, request_id)
);
