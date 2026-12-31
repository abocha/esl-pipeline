-- An uploaded recording belongs to the assignment it was selected for, not to an open page.
-- Upload operations created before this migration have no assignment and keep the client attach.
ALTER TABLE recording_upload_operations
  ADD COLUMN assignment_session_id uuid NULL REFERENCES assignment_sessions(id) ON DELETE SET NULL,
  ADD COLUMN source_selection text NULL,
  ADD CONSTRAINT recording_upload_operations_source_selection_check CHECK (
    source_selection IS NULL
    OR source_selection IN ('pending', 'withdrawn', 'attached', 'superseded')
  );

CREATE INDEX idx_recording_upload_operations_assignment_session
  ON recording_upload_operations (assignment_session_id, created_at DESC)
  WHERE assignment_session_id IS NOT NULL;
