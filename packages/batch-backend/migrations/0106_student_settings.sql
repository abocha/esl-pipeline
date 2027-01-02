-- Keep the original operational name and its workspace uniqueness intact.
ALTER TABLE students
  ADD COLUMN display_name text,
  ADD COLUMN search_aliases text[] NOT NULL DEFAULT '{}';

CREATE UNIQUE INDEX idx_students_workspace_display_name
  ON students (workspace_id, lower(coalesce(display_name, student)));
