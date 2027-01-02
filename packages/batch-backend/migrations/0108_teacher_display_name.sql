-- Optional workspace-scoped teacher display name for learner-facing notifications.
-- Separate from owner account identity (users.email) and internal workspace name.
-- NULL preserves the existing unattributed notification fallback.
ALTER TABLE workspace_business_settings
  ADD COLUMN teacher_display_name text,
  ADD CONSTRAINT workspace_business_settings_teacher_display_name_check CHECK (
    teacher_display_name IS NULL
    OR (
      char_length(teacher_display_name) BETWEEN 1 AND 80
      AND teacher_display_name = btrim(teacher_display_name)
      AND teacher_display_name !~ '[[:cntrl:]]'
    )
  );
