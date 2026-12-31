-- Lets the server attach a generated draft to its assignment without the page that started it.
-- delivery is empty for a generation whose client saves the draft itself.
-- Writers without this migration clear every answer an hour after it finished and do not see one that
-- still waits to replace a draft, so they could lose it or pay for it again. It is declared
-- incompatible: they must stop before it runs.
ALTER TABLE homework_generations
  ADD COLUMN delivery text NULL,
  -- The draft that the tutor agreed to replace, exactly as they saw it.
  ADD COLUMN base_draft_id uuid NULL REFERENCES drafts(id) ON DELETE SET NULL,
  ADD COLUMN base_draft_version integer NULL,
  ADD COLUMN draft_id uuid NULL REFERENCES drafts(id) ON DELETE SET NULL,
  ADD CONSTRAINT homework_generations_delivery_check
    CHECK (delivery IS NULL OR delivery IN ('pending', 'attached', 'set_aside'));

CREATE INDEX idx_homework_generations_prompt_package ON homework_generations (prompt_package_id);
