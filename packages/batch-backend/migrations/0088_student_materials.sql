-- Private files and external resources. No public storage URL or homework publication is created.
CREATE TABLE student_materials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  student_id uuid NOT NULL,
  title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 160),
  category text NOT NULL CHECK (category IN ('reference','practice','other')),
  created_at timestamptz NOT NULL DEFAULT now(),
  format text NOT NULL CHECK (format IN ('pdf','txt','md','png','jpg','mp3','link')),
  content bytea,
  url text,
  CHECK ((format='link' AND content IS NULL AND url IS NOT NULL AND url LIKE 'https://%' AND length(url)<=2048)
      OR (format<>'link' AND url IS NULL AND content IS NOT NULL AND octet_length(content) BETWEEN 1 AND 5242880)),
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
