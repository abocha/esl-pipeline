ALTER TABLE mcp_oauth_grants
  DROP CONSTRAINT mcp_oauth_grants_scope_check,
  ADD CONSTRAINT mcp_oauth_grants_scope_check CHECK (
    scope ~ '^teaching_context[.]read( billing[.]read)?( lesson_transcript[.]read)?( income_report[.]read)?( payment[.]write)?$'
  );

ALTER TABLE student_payment_records
  ADD COLUMN receipt_reference text COLLATE "C",
  ADD CONSTRAINT student_payment_records_receipt_reference_check CHECK (
    receipt_reference IS NULL OR receipt_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$'
  );

-- Workspace deletion detaches retained receipts. NULL workspace IDs are distinct in this index.
CREATE UNIQUE INDEX student_payment_records_workspace_receipt_reference_idx
  ON student_payment_records (workspace_id, receipt_reference)
  WHERE receipt_reference IS NOT NULL;

CREATE TABLE mcp_payment_previews (
  id uuid PRIMARY KEY,
  grant_id text NOT NULL REFERENCES mcp_oauth_grants(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  workspace_name text NOT NULL,
  learner_name text NOT NULL,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  currency character(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  receipt_reference text NOT NULL CHECK (receipt_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$'),
  received_on date NOT NULL,
  timezone text NOT NULL,
  credits integer CHECK (credits BETWEEN 1 AND 500),
  expires_at timestamptz NOT NULL,
  confirmed_at timestamptz,
  payment_id uuid,
  credit_event_id uuid,
  remaining_credits bigint,
  UNIQUE (grant_id, request_id),
  CHECK (
    (confirmed_at IS NULL AND payment_id IS NULL AND credit_event_id IS NULL AND remaining_credits IS NULL)
    OR
    (confirmed_at IS NOT NULL AND payment_id IS NOT NULL AND remaining_credits IS NOT NULL
      AND (credit_event_id IS NULL) = (credits IS NULL))
  )
);
