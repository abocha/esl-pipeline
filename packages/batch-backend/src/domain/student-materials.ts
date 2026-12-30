import { createHash, randomUUID } from 'node:crypto';

import { withPgClient, withPgClientSessionContext } from '../infrastructure/db.js';

export const fileTypes = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  png: 'image/png',
  jpg: 'image/jpeg',
  mp3: 'audio/mpeg',
} as const;
export type FileFormat = keyof typeof fileTypes;
export type Material = {
  format: FileFormat | 'link';
  url: string | null;
  id: string;
  title: string;
  category: 'reference' | 'practice' | 'other';
  createdAt: string;
  lessonIds: string[];
};

// Both lists use the same projection. The caller provides the authorized student (a)
// and visible_lessons; neither filenames nor file bytes belong in a list response.
export const materialList = `ARRAY(
  SELECT json_build_object('id',m.id,'title',m.title,'format',m.format,'url',m.url,'category',m.category,'createdAt',m.created_at,
    'lessonIds',ARRAY(SELECT l.id FROM student_material_lessons ml
      JOIN visible_lessons l ON l.id=ml.lesson_id AND l.student_id=ml.student_id
      WHERE ml.material_id=m.id AND ml.student_id=a.student_id ORDER BY l.starts_at DESC,l.id DESC))
  FROM student_materials m WHERE (m.student_id,m.workspace_id)=(a.student_id,a.workspace_id)
  ORDER BY m.created_at DESC,m.id DESC
) AS materials`;

const ownedLesson = `l.student_id=$1 AND (l.workspace_id=$2 OR
  (l.workspace_id IS NULL AND $2::uuid='00000000-0000-4000-8000-000000000001'))
  AND l.schedule_hidden_at IS NULL`;

export function teacherMaterials(student: string, workspace: string) {
  return withPgClient(
    async (db) =>
      (
        await db.query(
          `WITH visible_lessons AS (
    SELECT l.id,l.student_id,l.starts_at,l.status FROM student_lessons l WHERE ${ownedLesson}
  ) SELECT ${materialList}, ARRAY(SELECT json_build_object('id',id,'startsAt',starts_at,'status',status)
    FROM visible_lessons ORDER BY starts_at DESC,id DESC) AS lessons
    FROM (SELECT id AS student_id,workspace_id FROM students WHERE id=$1 AND workspace_id=$2) a`,
          [student, workspace],
        )
      ).rows[0],
  );
}

export type Upload = Pick<Material, 'title' | 'category'> &
  (
    | { format: FileFormat; content: Buffer; url: null }
    | { format: 'link'; content: null; url: string }
  );
export function saveMaterial(
  student: string,
  workspace: string,
  lessonIds: string[],
  input: (Upload & { request?: { userId: string; key: string } }) | string,
) {
  const id = typeof input === 'string' ? input : randomUUID();
  const request = typeof input === 'string' ? undefined : input.request;
  const hash =
    typeof input !== 'string' && request
      ? createHash('sha256')
          .update(
            JSON.stringify([
              input.title,
              input.category,
              input.format,
              input.url,
              lessonIds.map((lesson) => lesson.toLowerCase()).sort(),
            ]),
          )
          .update(input.content ?? '')
          .digest('hex')
      : null;
  return withPgClientSessionContext({}, async (db) => {
    const owner = await db.query(
      'SELECT id FROM students WHERE id=$1 AND workspace_id=$2 FOR KEY SHARE',
      [student, workspace],
    );
    if (!owner.rowCount) return null;
    if (request) {
      // Wait for a concurrent creator before reading its committed result. A replay
      // must never validate or rewrite the current (possibly edited) lesson links.
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))', [
        request.key,
      ]);
      const prior = await db.query<{ id: string; create_hash: string }>(
        `SELECT id, create_hash FROM student_materials
         WHERE workspace_id=$1 AND student_id=$2 AND create_user_id=$3 AND create_key=$4`,
        [workspace, student, request.userId, request.key],
      );
      const saved = prior.rows[0];
      if (saved) return { id: saved.id, conflict: saved.create_hash !== hash };
    }
    // Serialize against calendar replacement and reject the whole request on one stale/foreign ID.
    const lessons = await db.query(
      `SELECT l.id FROM student_lessons l WHERE ${ownedLesson}
      AND l.id=ANY($3::uuid[]) ORDER BY l.id FOR UPDATE`,
      [student, workspace, lessonIds],
    );
    if (lessons.rowCount !== lessonIds.length) return null;
    if (typeof input === 'string') {
      const material = await db.query(
        'SELECT id FROM student_materials WHERE student_id=$1 AND workspace_id=$2 AND id=$3 FOR UPDATE',
        [student, workspace, id],
      );
      if (!material.rowCount) return null;
      await db.query(
        'DELETE FROM student_material_lessons WHERE student_id=$1 AND material_id=$2',
        [student, id],
      );
    } else {
      await db.query(
        `INSERT INTO student_materials(id,student_id,workspace_id,title,category,format,content,url,
          create_user_id,create_key,create_hash)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          id,
          student,
          workspace,
          input.title,
          input.category,
          input.format,
          input.content,
          input.url,
          request?.userId ?? null,
          request?.key ?? null,
          hash,
        ],
      );
    }
    await db.query(
      `INSERT INTO student_material_lessons(student_id,material_id,lesson_id)
      SELECT $1,$2,unnest($3::uuid[])`,
      [student, id, lessonIds],
    );
    return { id };
  });
}
