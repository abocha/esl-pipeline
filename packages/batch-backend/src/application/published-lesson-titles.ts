import { once } from 'node:events';

import type { AssignmentArtifactReference, StudentLessonDto } from '@esl-pipeline/contracts';

import { withPgClient } from '../infrastructure/db.js';
import { logger } from '../infrastructure/logger.js';
import { assignmentContext, readValidatedAssignment } from './assignment-artifact.js';

interface PublishedAssignmentRow {
  id: string;
  lesson_id: string;
  assignment_artifact: AssignmentArtifactReference;
  request_envelope: unknown;
}

const ARTIFACT_READ_BATCH_SIZE = 8;
const TITLE_LOOKUP_TIMEOUT_MS = 2_000;

/** Apply display titles to authorized schedule results after releasing their database client. */
export async function applyPublishedLessonTitles(
  workspaceId: string,
  lessons: readonly StudentLessonDto[],
): Promise<void> {
  const lessonsByJob = new Map<string, StudentLessonDto[]>();
  for (const lesson of lessons) {
    const { htmlUrl, jobId } = lesson.homework;
    if (lesson.schedulingSource !== 'calendar' || !htmlUrl || !jobId) continue;
    const duplicates = lessonsByJob.get(jobId);
    if (duplicates) duplicates.push(lesson);
    else lessonsByJob.set(jobId, [lesson]);
  }
  if (lessonsByJob.size === 0) return;

  // Storage is optional even after a billing mutation has committed.
  const signal = AbortSignal.timeout(TITLE_LOOKUP_TIMEOUT_MS);
  await Promise.race([
    readPublishedLessonTitles(workspaceId, lessonsByJob, signal),
    once(signal, 'abort'),
  ]);
  if (signal.aborted) logger.warn('Published lesson title lookup timed out', { workspaceId });
}

async function readPublishedLessonTitles(
  workspaceId: string,
  lessonsByJob: ReadonlyMap<string, StudentLessonDto[]>,
  signal: AbortSignal,
): Promise<void> {
  const { rows } = await withPgClient((client) =>
    client.query<PublishedAssignmentRow>(
      `SELECT j.id, j.lesson_id, j.assignment_artifact, p.request_envelope
       FROM jobs j
       JOIN student_lessons l ON l.id = j.lesson_id AND l.student_id = j.student_id
       JOIN prompt_packages p ON p.id = j.prompt_package_id AND p.student_id = l.student_id
       WHERE j.id = ANY($1::uuid[]) AND l.workspace_id = $2
         AND j.state = 'succeeded' AND j.html_url IS NOT NULL AND j.assignment_artifact IS NOT NULL`,
      [[...lessonsByJob.keys()], workspaceId],
    ),
  ).catch(() => {
    if (!signal.aborted)
      logger.warn('Could not read published lesson title references', { workspaceId });
    return { rows: [] };
  });

  for (let start = 0; start < rows.length && !signal.aborted; start += ARTIFACT_READ_BATCH_SIZE) {
    const batch = rows.slice(start, start + ARTIFACT_READ_BATCH_SIZE);
    await Promise.all(
      batch.map(async (row) => {
        const matchingLessons = lessonsByJob
          .get(row.id)
          ?.filter((lesson) => lesson.id === row.lesson_id);
        if (!matchingLessons?.length) return;
        try {
          const context = assignmentContext({ requestEnvelope: row.request_envelope });
          const assignment = await readValidatedAssignment(
            row.assignment_artifact,
            context,
            undefined,
            signal,
          );
          if (signal.aborted) return;
          for (const lesson of matchingLessons) lesson.title = assignment.metadata.title;
        } catch {
          if (!signal.aborted)
            logger.warn('Could not read a published lesson title', { jobId: row.id });
        }
      }),
    );
  }
}
