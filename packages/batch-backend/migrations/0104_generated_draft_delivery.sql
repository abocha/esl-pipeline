-- Lets the server attach a generated draft to its assignment without the page that started it.
-- delivery is empty for a generation whose client saves the draft itself, which is all that writers
-- without this migration create, so both can run together.
ALTER TABLE homework_generations
  ADD COLUMN delivery text NULL,
  -- The draft that the tutor agreed to replace, exactly as they saw it.
  ADD COLUMN base_draft_id uuid NULL REFERENCES drafts(id) ON DELETE SET NULL,
  ADD COLUMN base_draft_version integer NULL,
  ADD COLUMN draft_id uuid NULL REFERENCES drafts(id) ON DELETE SET NULL,
  ADD CONSTRAINT homework_generations_delivery_check
    CHECK (delivery IS NULL OR delivery IN ('pending', 'attached', 'set_aside'));

CREATE INDEX idx_homework_generations_prompt_package ON homework_generations (prompt_package_id);
