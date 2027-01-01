-- Keeps earlier versions of an assignment's draft: every delivered answer, and the working draft
-- before another version takes its place. Rows are only added, and their content is the immutable
-- object that the draft already used. They live as long as the assignment.
CREATE TABLE assignment_draft_versions (
  id uuid PRIMARY KEY,
  assignment_session_id uuid NOT NULL REFERENCES assignment_sessions(id) ON DELETE CASCADE,
  -- The run that wrote it. Empty for a working draft, which can hold the tutor's edits.
  homework_generation_id uuid UNIQUE REFERENCES homework_generations(id) ON DELETE CASCADE,
  -- Pins the lesson, the teaching context and the rules that the content was checked against.
  prompt_package_id uuid NOT NULL REFERENCES prompt_packages(id) ON DELETE CASCADE,
  storage_uri text NOT NULL,
  content_hash text NOT NULL,
  -- When the answer finished or the draft was last saved.
  created_at timestamptz NOT NULL,
  CONSTRAINT assignment_draft_versions_content_check
    CHECK (storage_uri LIKE '%/content/' || content_hash || '.json')
);
CREATE INDEX idx_assignment_draft_versions_session
  ON assignment_draft_versions (assignment_session_id, created_at DESC);
CREATE INDEX idx_assignment_draft_versions_prompt_package
  ON assignment_draft_versions (prompt_package_id);

-- The transcript text that the prompt was built from. Older packages did not record it.
ALTER TABLE prompt_packages
  ADD COLUMN transcript_working_version integer NULL,
  ADD COLUMN transcript_content_hash text NULL;
CREATE INDEX idx_prompt_packages_assignment_session
  ON prompt_packages (assignment_session_id) WHERE assignment_session_id IS NOT NULL;
