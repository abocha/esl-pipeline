-- Keep the original request fingerprint even when lesson links are later replaced.
ALTER TABLE student_materials
  ADD COLUMN create_user_id uuid,
  ADD COLUMN create_key uuid,
  ADD COLUMN create_hash text,
  ADD CONSTRAINT student_materials_create_identity CHECK (
    num_nonnulls(create_user_id, create_key, create_hash) IN (0, 3)
  );

CREATE UNIQUE INDEX student_materials_create_key
  ON student_materials(workspace_id, student_id, create_user_id, create_key)
  WHERE create_key IS NOT NULL;
