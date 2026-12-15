-- Private pilot PDFs. No public storage URL or homework publication is created.
CREATE TABLE student_materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  student_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  category text NOT NULL CHECK (category IN ('reference','practice','other')),
  created_at timestamptz NOT NULL DEFAULT now(),
  pdf bytea NOT NULL CHECK (octet_length(pdf) BETWEEN 1 AND 5242880),
  FOREIGN KEY (student_id, workspace_id) REFERENCES students(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (student_id, id)
);
CREATE INDEX student_materials_by_owner ON student_materials(student_id, created_at DESC, id DESC);

CREATE UNIQUE INDEX student_lessons_material_owner ON student_lessons(student_id, id);
CREATE TABLE student_material_lessons (
  student_id uuid NOT NULL,
  material_id uuid NOT NULL,
  lesson_id uuid NOT NULL,
  PRIMARY KEY (material_id, lesson_id),
  FOREIGN KEY (student_id, material_id) REFERENCES student_materials(student_id, id) ON DELETE CASCADE,
  FOREIGN KEY (student_id, lesson_id) REFERENCES student_lessons(student_id, id) ON DELETE CASCADE
);
CREATE INDEX student_material_lessons_by_lesson ON student_material_lessons(lesson_id);
