-- A receipt and its money/credit writes commit together, so uncertain retries cannot post twice.
CREATE TABLE student_billing_requests (
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  request_id UUID NOT NULL,
  request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (student_id, request_id)
);
