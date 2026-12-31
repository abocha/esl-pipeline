-- Remembers which assignment an upload was selected for, and in which order sources were selected.
-- The order is taken before media is sent, because bodies can arrive in a different order.
-- Writers without this migration replace or confirm a source without settling pending selections,
-- so it is declared incompatible: they must stop before it runs.
ALTER TABLE recording_upload_operations
  ADD COLUMN assignment_session_id uuid NULL REFERENCES assignment_sessions(id) ON DELETE SET NULL,
  ADD COLUMN source_selection text NULL,
  ADD COLUMN source_selection_order integer NULL,
  ADD CONSTRAINT recording_upload_operations_source_selection_check
    CHECK (source_selection IS NULL
      OR source_selection IN ('pending', 'withdrawn', 'attached', 'superseded')),
  ADD CONSTRAINT recording_upload_operations_source_selection_order_check
    CHECK ((source_selection IS NULL) = (source_selection_order IS NULL));

CREATE UNIQUE INDEX idx_recording_upload_operations_source_selection_order
  ON recording_upload_operations (assignment_session_id, source_selection_order)
  WHERE assignment_session_id IS NOT NULL;
