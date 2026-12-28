import type {
  StudentLessonHomeworkDto,
  StudentLessonHomeworkStatus,
} from '@esl-pipeline/contracts';

import { ACTIVE_ASSIGNMENT_SESSION_SQL } from '../domain/assignment-session-repository.js';

export interface LessonHomeworkRow {
  homework_status: StudentLessonHomeworkStatus;
  transcript_result_session_id: string | null;
  homework_assignment_session_id: string | null;
  homework_prompt_package_id: string | null;
  homework_draft_id: string | null;
  reserved_share_session_id: string | null;
  homework_job_id: string | null;
  homework_memory_entry_id: string | null;
  homework_html_url: string | null;
  homework_updated_at: Date | null;
}

// Once publication is authorized, a Share keeps that phase or its URL token through failure,
// cancellation and retry, so a page may exist. Jobs without a typed artifact predate these
// checkpoints and prove nothing.
const POSSIBLY_PUBLIC_SHARE_SQL = `((j.assignment_artifact IS NULL
  OR j.share_phase IN ('authorized', 'review_required')
  OR j.share_token IS NOT NULL OR j.html_url IS NOT NULL) IS TRUE)`;

// A cancellation frees the lesson only when no page can exist.
const CLEARLY_CANCELLED_SHARE_SQL = `(j.state = 'failed' AND j.error ILIKE 'cancelled%'
  AND NOT ${POSSIBLY_PUBLIC_SHARE_SQL})`;

export const LESSON_HOMEWORK_SELECT = `
  student_lessons.*,
  calendar_lesson_link.lesson_id AS calendar_lesson_id,
  calendar_lesson_link.event_url AS calendar_event_url,
  CASE
    WHEN lesson_homework_memory.id IS NOT NULL THEN 'memory_ready'
    WHEN lesson_published_job.id IS NOT NULL THEN 'published'
    WHEN lesson_publication.state = 'failed' THEN 'publication_failed'
    WHEN lesson_publication.id IS NOT NULL THEN 'publishing'
    WHEN lesson_assignment_session.draft_id IS NOT NULL THEN 'draft_in_progress'
    WHEN lesson_assignment_session.id IS NOT NULL THEN 'session_in_progress'
    WHEN lesson_transcript_result.id IS NOT NULL THEN 'not_planned'
    ELSE 'not_started'
  END AS homework_status,
  lesson_assignment_session.id AS homework_assignment_session_id,
  CASE WHEN lesson_homework_memory.id IS NULL AND lesson_published_job.id IS NULL
    THEN lesson_publication.reserved_session_id END AS reserved_share_session_id,
  CASE WHEN lesson_assignment_session.id IS NULL
    AND lesson_published_job.id IS NULL AND lesson_publication.id IS NULL
    AND lesson_homework_memory.id IS NULL THEN lesson_transcript_result.id
    ELSE NULL END AS transcript_result_session_id,
  COALESCE(
    lesson_homework_memory.prompt_package_id,
    lesson_published_job.prompt_package_id,
    lesson_publication.prompt_package_id,
    lesson_assignment_session.prompt_package_id
  ) AS homework_prompt_package_id,
  COALESCE(
    lesson_homework_memory.draft_id,
    lesson_published_job.draft_id,
    lesson_publication.draft_id,
    lesson_assignment_session.draft_id
  ) AS homework_draft_id,
  COALESCE(lesson_published_job.id, lesson_publication.id) AS homework_job_id,
  lesson_homework_memory.id AS homework_memory_entry_id,
  lesson_published_job.html_url AS homework_html_url,
  COALESCE(
    lesson_homework_memory.generated_at,
    lesson_published_job.updated_at,
    lesson_publication.updated_at,
    lesson_assignment_session.updated_at,
    lesson_transcript_result.updated_at
  ) AS homework_updated_at
`;

export const LESSON_HOMEWORK_JOINS = `
  LEFT JOIN calendar_lesson_bindings calendar_lesson_link ON calendar_lesson_link.lesson_id = student_lessons.id
  LEFT JOIN LATERAL (
    SELECT id, prompt_package_id, draft_id, updated_at
    FROM assignment_sessions
    WHERE lesson_id = student_lessons.id
      AND ${ACTIVE_ASSIGNMENT_SESSION_SQL}
      -- A session cannot replace its Share job, so a cancelled reservation cannot continue.
      AND NOT EXISTS (
        SELECT 1 FROM jobs j
        WHERE j.id = assignment_sessions.share_job_id AND ${CLEARLY_CANCELLED_SHARE_SQL}
      )
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  ) lesson_assignment_session ON TRUE
  LEFT JOIN LATERAL (
    SELECT id, updated_at
    FROM assignment_sessions
    WHERE lesson_id = student_lessons.id
      AND homework_intent = 'none' AND transcript_completed_at IS NOT NULL
    ORDER BY transcript_completed_at DESC, updated_at DESC, id DESC
    LIMIT 1
  ) lesson_transcript_result ON TRUE
  LEFT JOIN LATERAL (
    SELECT id, prompt_package_id, draft_id, html_url,
           COALESCE(finished_at, updated_at, created_at) AS updated_at
    FROM jobs
    WHERE lesson_id = student_lessons.id
      AND state = 'succeeded'
    ORDER BY COALESCE(finished_at, updated_at, created_at) DESC, id DESC
    LIMIT 1
  ) lesson_published_job ON TRUE
  LEFT JOIN LATERAL (
    SELECT id, prompt_package_id, draft_id, job_id, generated_at
    FROM homework_memory_entries
    WHERE lesson_id = student_lessons.id
      AND status = 'ready'
    ORDER BY generated_at DESC, created_at DESC, id DESC
    LIMIT 1
  ) lesson_homework_memory ON TRUE
  -- The latest edited session need not own this job. Only the unique reservation
  -- can replay Share before completion, never a rerun's ancestor.
  LEFT JOIN LATERAL (
    SELECT * FROM (
      SELECT j.id, j.state, j.prompt_package_id, j.draft_id,
             CASE WHEN owner.confirmed_step = 'create' THEN owner.id END AS reserved_session_id,
             ${CLEARLY_CANCELLED_SHARE_SQL} AS clearly_cancelled,
             COALESCE(j.finished_at, j.updated_at, j.created_at) AS updated_at
      FROM jobs j
      LEFT JOIN assignment_sessions owner
        ON owner.share_job_id = j.id
        AND owner.user_id = j.user_id
        AND owner.student_id = j.student_id
        AND owner.student_id = student_lessons.student_id
        AND owner.lesson_id = student_lessons.id
      WHERE j.lesson_id = student_lessons.id
        AND (
          j.state IN ('queued', 'running', 'awaiting_approval')
          -- Only recover a failed root Share when this lesson otherwise has no work.
          OR (j.state = 'failed' AND owner.id IS NOT NULL
              AND lesson_assignment_session.id IS NULL AND lesson_transcript_result.id IS NULL
              AND lesson_published_job.id IS NULL AND lesson_homework_memory.id IS NULL)
        )
      -- A failed Share that may be public outranks newer failures until it is settled.
      ORDER BY (j.state = 'failed'), (j.state = 'failed' AND NOT ${POSSIBLY_PUBLIC_SHARE_SQL}),
               COALESCE(j.finished_at, j.updated_at, j.created_at) DESC, j.id DESC
      LIMIT 1
    ) selected
    -- Filter after choosing, so a cancellation never revives an older ordinary failure.
    WHERE NOT COALESCE(selected.clearly_cancelled, false)
  ) lesson_publication ON TRUE
`;

export function mapLessonHomework(row: LessonHomeworkRow): StudentLessonHomeworkDto {
  return {
    status: row.homework_status ?? 'not_started',
    transcriptResultSessionId: row.transcript_result_session_id ?? null,
    assignmentSessionId: row.homework_assignment_session_id ?? null,
    promptPackageId: row.homework_prompt_package_id ?? null,
    draftId: row.homework_draft_id ?? null,
    reservedShareSessionId: row.reserved_share_session_id ?? null,
    jobId: row.homework_job_id ?? null,
    homeworkMemoryEntryId: row.homework_memory_entry_id ?? null,
    htmlUrl: row.homework_html_url ?? null,
    updatedAt: row.homework_updated_at ? row.homework_updated_at.toISOString() : null,
  };
}
