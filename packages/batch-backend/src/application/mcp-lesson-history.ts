import { createHash } from 'node:crypto';
import { type PoolClient } from 'pg';
import { z } from 'zod';

import {
  type AssignmentArtifactReference,
  type mcpLessonDetailInputSchema,
  type mcpLessonDetailSchema,
  type mcpLessonHistoryInputSchema,
  type mcpLessonHistorySchema,
  type mcpLessonSearchInputSchema,
  type mcpLessonSearchSchema,
  type mcpTeachingSnapshotSchema,
} from '@esl-pipeline/contracts';

import { buildVerifiedHomeworkMemoryEvidenceSqlPredicate } from '../domain/homework-memory-repository.js';
import { getJobWorkspaceAuthority } from '../domain/job-repository.js';
import type { LessonMemoryRecord } from '../domain/lesson-memory-model.js';
import { buildVerifiedLessonMemoryEvidenceSqlPredicate } from '../domain/lesson-memory-repository.js';
import { getStudentById } from '../domain/student-repository.js';
import { postgresWorkspaceTimezone, readWorkspaceTimezone } from '../domain/workspace-timezone.js';
import { withPgClient } from '../infrastructure/db.js';
import { assignmentContext, readValidatedAssignment } from './assignment-artifact.js';
import { publishedHomeworkActivityPredicate } from './student-activity.js';
import { loadStudentMemorySelection } from './student-memory-availability.js';

type History = z.infer<typeof mcpLessonHistorySchema>;
type Detail = z.infer<typeof mcpLessonDetailSchema>;
type Occurrence = Detail['lesson'];
type Snapshot = z.infer<typeof mcpTeachingSnapshotSchema>;
type HistoryInput = z.infer<typeof mcpLessonHistoryInputSchema>;
type SearchInput = z.infer<typeof mcpLessonSearchInputSchema>;
type Search = z.infer<typeof mcpLessonSearchSchema>;
type DetailInput = z.infer<typeof mcpLessonDetailInputSchema>;
type MatchSource = Search['lessons'][number]['matchedIn'][number];

const SECTION_LIMIT = 5;
const boundText = (value: string) => value.slice(0, 1000);
const httpUrl = z.httpUrl();

function publicUrl(url: string | null) {
  return httpUrl.safeParse(url).data ?? null;
}

function note(label: string, value: string) {
  return { label: boundText(label), note: boundText(value) };
}

export async function readMcpTeachingSnapshot(
  workspaceId: string,
  studentId: string,
): Promise<Snapshot | null> {
  const student = await getStudentById(studentId, { workspaceId });
  if (!student) return null;

  const { snapshot, availability } = await loadStudentMemorySelection(student.id);
  if (!snapshot) return { studentId, availability, snapshot: null };

  const notes = (items: Array<{ label: string; note: string }>) =>
    items.slice(0, SECTION_LIMIT).map((item) => note(item.label, item.note));
  // The narrative overview and personalized recommendations can contain personal facts.
  return {
    studentId,
    availability,
    snapshot: {
      generatedAt: snapshot.generatedAt.toISOString(),
      // The stored narrative overview may also summarize personal facts.
      // Build the short view from stored teaching sections without regeneration.
      summary: [
        snapshot.recentProgress[0],
        snapshot.stableStrengths[0],
        snapshot.recurringIssues[0],
      ].flatMap((item) => (item ? [boundText(item.note)] : [])),
      stableStrengths: notes(snapshot.stableStrengths),
      recurringIssues: snapshot.recurringIssues.slice(0, SECTION_LIMIT).map((item) => ({
        ...note(item.label, item.note),
        confidence: item.confidence,
      })),
      activeReviewBacklog: notes(snapshot.activeReviewBacklog),
      recentProgress: notes(snapshot.recentProgress),
      unresolvedIssues: snapshot.unresolvedIssues.slice(0, SECTION_LIMIT).map((item) => ({
        ...note(item.label, item.note),
        priority: item.priority,
      })),
    },
  };
}

const cursorSchema = z
  .object({
    scope: z.hash('sha256'),
    startsAt: z.iso.datetime(),
    id: z.uuid(),
  })
  .strict();

export class McpLessonHistoryInputError extends Error {}

interface LessonRow {
  id: string;
  local_date: string;
  start_key: string;
  starts_at: Date;
  duration_minutes: number;
  status: Occurrence['status'];
  title: string | null;
  event_url: string | null;
  analysis_id: string | null;
  archived_id?: string | null;
  html_url: string | null;
  published_at: Date | null;
}

interface LessonDetailRow extends LessonRow {
  publication_id: string | null;
  generated_at: Date | null;
  lesson_summary: string | null;
  topics_discussed: LessonMemoryRecord['topicsDiscussed'];
  mistake_patterns: LessonMemoryRecord['mistakePatterns'];
  grammar_watchlist: LessonMemoryRecord['grammarWatchlist'];
  grammar_reviewed: LessonMemoryRecord['grammarReviewed'];
  vocabulary_focus: LessonMemoryRecord['vocabularyFocus'];
  pronunciation_focus: LessonMemoryRecord['pronunciationFocus'];
  progress_signals: LessonMemoryRecord['progressSignals'];
  follow_up_recommendations: LessonMemoryRecord['followUpRecommendations'];
  homework_summary: string | null;
  archived_generated_at?: Date;
  archived_grammar?: unknown;
  archived_grammar_reviewed?: unknown;
  archived_vocabulary?: unknown;
  archived_pronunciation?: unknown;
  matched_in: MatchSource[];
}

function topicPattern(query: string) {
  const phrase = query
    .normalize()
    .split(/\s+/u)
    .map((word) => word.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'))
    .join('[[:space:]-]+');
  return `(?<![[:alnum:]_])${phrase}(?![[:alnum:]_])`;
}

function matchesFields(...fields: string[]) {
  const values = fields.map((field) => `(${field})`).join(', ');
  return `EXISTS (SELECT 1 FROM (VALUES ${values}) field(value)
    WHERE normalize(field.value) ~* $10)`;
}

// Match only teaching fields, one at a time. Evidence quotes, private facts,
// JSON keys and phrases spanning unrelated values cannot create a hit.
function matchesNotes(column: string, label: string, note: string, archive = false) {
  const title = `item.value->>'${label}'`;
  const body = `item.value->>'${note}'`;
  const bounds = archive ? `AND item.ordinality <= 5 AND ${title} <> ''` : '';
  const fields = archive ? [`left(${title}, 1000)`, `left(${body}, 1000)`] : [title, body];
  return `EXISTS (
    SELECT 1
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${column}) = 'array'
      THEN ${column} ELSE '[]'::jsonb END) WITH ORDINALITY item(value, ordinality)
    WHERE jsonb_typeof(item.value->'${label}') = 'string'
      AND jsonb_typeof(item.value->'${note}') = 'string' ${bounds}
      AND ${matchesFields(...fields)}
  )`;
}

function searchMatches(includeArchived: boolean) {
  const analysis = [
    matchesFields('analysis.lesson_title', 'analysis.lesson_summary'),
    matchesNotes('analysis.topics_discussed', 'topic', 'note'),
    matchesNotes('analysis.mistake_patterns', 'label', 'explanation'),
    matchesNotes('analysis.grammar_watchlist', 'name', 'note'),
    matchesNotes('analysis.grammar_reviewed', 'name', 'note'),
    matchesNotes('analysis.vocabulary_focus', 'text', 'note'),
    matchesNotes('analysis.pronunciation_focus', 'label', 'note'),
    matchesNotes('analysis.progress_signals', 'label', 'note'),
    matchesNotes('analysis.follow_up_recommendations', 'label', 'note'),
  ];
  const homework = [
    matchesFields('homework.topic', 'homework.homework_summary', 'homework.communicative_outcome'),
    matchesNotes('homework.grammar_targets', 'name', 'note'),
    matchesNotes('homework.vocabulary_targets', 'text', 'note'),
    matchesNotes('homework.review_targets', 'label', 'note'),
    matchesNotes('homework.pronunciation_focus', 'target', 'action'),
  ];
  const archive = [
    matchesNotes('archived.grammar_watchlist', 'name', 'note', true),
    matchesNotes('archived.grammar_reviewed', 'name', 'note', true),
    matchesNotes('archived.vocabulary_focus', 'text', 'note', true),
    matchesNotes('archived.pronunciation_focus', 'label', 'note', true),
  ];
  const sources = {
    lesson_title: [matchesFields('l.title')],
    saved_analysis: analysis,
    published_homework: homework,
    ...(includeArchived ? { archived_analysis: archive } : {}),
  };
  return Object.entries(sources)
    .map(([source, conditions]) => `CASE WHEN ${conditions.join(' OR ')} THEN '${source}' END`)
    .join(', ');
}

// Activity timestamps record when a change was saved. This read follows the same
// canonical lesson identity and schedule visibility, keyed by occurrence time.
// Compare local dates directly because midnight can occur twice on some dates.
async function readOccurrences(
  client: PoolClient,
  workspaceId: string,
  input: HistoryInput | DetailInput,
  timezone: string,
  cursor?: z.infer<typeof cursorSchema>,
  pattern?: string,
) {
  const detail = 'lessonId' in input;
  const search = pattern !== undefined;
  const includeArchived = input.includeArchivedAnalysis === true;
  return client.query<LessonDetailRow>(
    `WITH occurrences AS (
      SELECT l.* FROM student_lessons l
      JOIN students s ON s.id = l.student_id AND s.workspace_id = $2 AND s.archived_at IS NULL
      WHERE l.student_id = $1
        AND (l.workspace_id = $2 OR (l.workspace_id IS NULL AND $2 = '00000000-0000-4000-8000-000000000001'::uuid))
        AND l.schedule_hidden_at IS NULL AND l.starts_at <= statement_timestamp()
        AND ($4::date IS NULL OR (l.starts_at AT TIME ZONE $3)::date >= $4::date)
        AND ($5::date IS NULL OR (l.starts_at AT TIME ZONE $3)::date <= $5::date)
        AND ($6::timestamptz IS NULL OR (l.starts_at, l.id) < ($6::timestamptz, $7::uuid))
        AND ($8::uuid IS NULL OR l.id = $8)
      ${search ? '' : 'ORDER BY l.starts_at DESC, l.id DESC LIMIT $9'}
    )
    SELECT l.id, l.starts_at, l.duration_minutes, l.status, l.title,
      to_char(l.starts_at AT TIME ZONE $3, 'YYYY-MM-DD') AS local_date,
      to_char(l.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_key,
      analysis.id AS analysis_id, published.html_url, published.published_at,
      calendar.event_url
      ${search ? ', matches.matched_in' : ''}
      ${
        includeArchived
          ? `, archived.id AS archived_id${
              detail
                ? `,
        archived.generated_at AS archived_generated_at,
        archived.grammar_watchlist AS archived_grammar,
        archived.grammar_reviewed AS archived_grammar_reviewed,
        archived.vocabulary_focus AS archived_vocabulary,
        archived.pronunciation_focus AS archived_pronunciation`
                : ''
            }`
          : ''
      }
      ${
        detail
          ? `, analysis.generated_at, analysis.lesson_summary, analysis.topics_discussed,
        analysis.mistake_patterns, analysis.grammar_watchlist, analysis.grammar_reviewed, analysis.vocabulary_focus,
        analysis.pronunciation_focus, analysis.progress_signals, analysis.follow_up_recommendations,
        published.id AS publication_id, homework.homework_summary`
          : ''
      }
    FROM occurrences l
    LEFT JOIN calendar_lesson_bindings calendar ON calendar.lesson_id = l.id AND EXISTS (
      SELECT 1 FROM calendar_schedule_bindings schedule
      WHERE schedule.id = calendar.schedule_binding_id AND schedule.connection_id = calendar.connection_id
        AND schedule.student_id = l.student_id AND schedule.workspace_id = $2
    )
    LEFT JOIN LATERAL (
      SELECT a.id ${
        detail || search
          ? `, a.generated_at, a.lesson_title, a.lesson_summary, a.topics_discussed, a.mistake_patterns,
        a.grammar_watchlist, a.grammar_reviewed, a.vocabulary_focus, a.pronunciation_focus,
        a.progress_signals, a.follow_up_recommendations`
          : ''
      }
      FROM assignment_sessions sess
      JOIN lesson_memory_entries a ON a.assignment_session_id = sess.id AND a.student_id = l.student_id
      WHERE sess.lesson_id = l.id AND sess.student_id = l.student_id
        AND sess.confirmed_snapshot #>> '{source,lessonId}' = l.id::text
        AND a.status = 'ready' AND a.source_content_hash IS NOT NULL
        AND ${buildVerifiedLessonMemoryEvidenceSqlPredicate('a')}
      ORDER BY a.generated_at DESC, a.created_at DESC, a.id DESC LIMIT 1
    ) analysis ON TRUE
    ${
      includeArchived
        ? `LEFT JOIN LATERAL (
  SELECT candidate.* FROM (
    SELECT m.id, m.generated_at, m.grammar_watchlist, m.grammar_reviewed,
      m.vocabulary_focus, m.pronunciation_focus, count(*) OVER () AS candidate_count
    FROM schema_migrations cut
    JOIN lesson_memory_entries m ON m.superseded_at = cut.applied_at
    JOIN recordings r ON r.id = m.recording_id AND r.student_id = l.student_id AND r.workspace_id = $2
    JOIN transcripts t ON t.id = m.transcript_id AND t.recording_id = r.id
    WHERE cut.id = '0044_assignment_step_confirmation_contract'
      AND l.status = 'completed'
      AND m.student_id = l.student_id AND m.status = 'superseded'
      AND m.superseded_by_id IS NULL AND m.assignment_session_id IS NULL
      AND m.source_storage_uri IS NULL AND m.source_content_hash IS NULL
      AND m.source_kind = 'lesson_transcript' AND m.schema_version = 'lesson-memory.v1'
      AND m.generated_at < cut.applied_at
      AND NULLIF(btrim(m.lesson_summary), '') IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM jobs legacy
        WHERE legacy.student_id = l.student_id AND legacy.lesson_id = l.id
          AND legacy.recording_id = r.id AND legacy.transcript_id = t.id
          AND legacy.state = 'succeeded' AND legacy.created_at < cut.applied_at
      )
      AND NOT EXISTS (
        SELECT 1 FROM jobs other
        WHERE other.state = 'succeeded' AND (other.recording_id = r.id OR other.transcript_id = t.id)
          AND (other.student_id IS DISTINCT FROM l.student_id
            OR (other.lesson_id IS NOT NULL AND other.lesson_id <> l.id))
      )
      AND NOT EXISTS (
        SELECT 1 FROM assignment_source_bindings b
        WHERE b.binding_role = 'confirmed' AND (b.recording_id = r.id OR b.transcript_id = t.id)
      )
  ) candidate WHERE candidate_count = 1
) archived ON TRUE`
        : ''
    }
    LEFT JOIN LATERAL (
      SELECT j.id, j.html_url, COALESCE(j.finished_at, j.updated_at, j.created_at) AS published_at
      FROM jobs j
      WHERE j.lesson_id = l.id AND j.student_id = l.student_id
        AND ${publishedHomeworkActivityPredicate}
        ${detail ? 'AND ($10::uuid IS NULL OR j.id = $10)' : ''}
      ORDER BY published_at DESC, j.id DESC LIMIT 1
    ) published ON TRUE
    ${
      detail || search
        ? `LEFT JOIN LATERAL (
      SELECT h.homework_summary${
        search
          ? ', h.topic, h.communicative_outcome, h.grammar_targets, h.vocabulary_targets, h.review_targets, h.pronunciation_focus'
          : ''
      }
      FROM homework_memory_entries h
      WHERE h.job_id = published.id AND h.lesson_id = l.id AND h.student_id = l.student_id
        AND h.status = 'ready' AND ${buildVerifiedHomeworkMemoryEvidenceSqlPredicate('h')}
      ORDER BY h.generated_at DESC, h.created_at DESC, h.id DESC LIMIT 1
    ) homework ON TRUE`
        : ''
    }
    ${
      search
        ? `CROSS JOIN LATERAL (
      SELECT array_remove(ARRAY[${searchMatches(includeArchived)}], NULL) AS matched_in
    ) matches
    WHERE cardinality(matches.matched_in) > 0`
        : ''
    }
    ORDER BY l.starts_at DESC, l.id DESC
    ${search ? 'LIMIT $9' : ''}`,
    [
      input.studentId,
      workspaceId,
      postgresWorkspaceTimezone(timezone),
      detail ? null : (input.from ?? null),
      detail ? null : (input.to ?? null),
      cursor?.startsAt ?? null,
      cursor?.id ?? null,
      detail ? input.lessonId : null,
      detail ? 1 : (input.limit ?? 10) + 1,
      ...(detail ? [input.fullHomeworkPublicationId ?? null] : []),
      ...(search ? [pattern] : []),
    ],
  );
}

function projectOccurrence(row: LessonRow): Occurrence {
  return {
    lessonId: row.id,
    date: row.local_date,
    startsAt: row.starts_at.toISOString(),
    durationMinutes: row.duration_minutes,
    status: row.status,
    taught: row.status === 'completed',
    title: row.title === null ? null : boundText(row.title),
    analysisAvailable: row.analysis_id !== null,
    ...(row.archived_id === undefined
      ? {}
      : { archivedAnalysisAvailable: row.archived_id !== null }),
    publishedHomeworkAvailable: publicUrl(row.html_url) !== null,
  };
}

async function readLessonPage(workspaceId: string, input: HistoryInput | SearchInput) {
  const from = input.from ?? null;
  const to = input.to ?? null;
  if (from && to && from > to)
    throw new McpLessonHistoryInputError('The start date must be on or before the end date.');
  const student = await getStudentById(input.studentId, { workspaceId });
  if (!student) return null;
  const pattern = 'query' in input ? topicPattern(input.query) : undefined;

  return withPgClient(async (client) => {
    const timezone = await readWorkspaceTimezone(client, workspaceId);
    const scope = createHash('sha256')
      .update(
        JSON.stringify([
          workspaceId,
          student.id,
          timezone,
          from,
          to,
          ...(input.includeArchivedAnalysis ? [true] : []),
          ...(pattern === undefined ? [] : [pattern]),
        ]),
      )
      .digest('hex');
    let cursor: z.infer<typeof cursorSchema> | undefined;
    if (input.cursor) {
      try {
        cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, 'base64url').toString()));
      } catch {
        throw new McpLessonHistoryInputError('Invalid lesson history cursor.');
      }
      if (cursor.scope !== scope) {
        throw new McpLessonHistoryInputError('Lesson history filters changed. Start a new lookup.');
      }
    }
    const { rows } = await readOccurrences(client, workspaceId, input, timezone, cursor, pattern);
    const page = rows.slice(0, input.limit ?? 10);
    const last = page.at(-1);
    return {
      timezone,
      page,
      nextCursor:
        rows.length > page.length && last
          ? Buffer.from(JSON.stringify({ scope, startsAt: last.start_key, id: last.id })).toString(
              'base64url',
            )
          : null,
    };
  });
}

export async function listMcpStudentLessons(
  workspaceId: string,
  input: HistoryInput,
): Promise<History | null> {
  const result = await readLessonPage(workspaceId, input);
  if (!result) return null;
  const { page, ...paging } = result;
  return { ...paging, lessons: page.map(projectOccurrence) };
}

export async function searchMcpStudentLessons(
  workspaceId: string,
  input: SearchInput,
): Promise<Search | null> {
  const result = await readLessonPage(workspaceId, input);
  if (!result) return null;
  const { page, ...paging } = result;
  return {
    ...paging,
    status: page.length ? 'matches' : input.cursor ? 'no_more_matches' : 'no_match',
    coverage:
      'Searched available past lesson titles, saved teaching analyses, and stored teaching metadata for the latest linked published homework per lesson. ' +
      'Some lessons may lack searchable analysis or homework metadata. Full handouts, drafts and transcripts were outside this search. ' +
      (input.includeArchivedAnalysis
        ? 'Eligible pre-cutover grammar, vocabulary and pronunciation evidence was also searched.'
        : 'Archived analysis was outside this search.'),
    lessons: page.map((row) => ({
      ...projectOccurrence(row),
      matchedIn: row.matched_in,
      sourceUrl: publicUrl(row.event_url),
      homeworkUrl: publicUrl(row.html_url),
    })),
  };
}

function archiveNotes(value: unknown, label: 'name' | 'text' | 'label') {
  if (!Array.isArray(value)) return [];
  return value.slice(0, SECTION_LIMIT).flatMap((item: unknown) => {
    const parsed = z
      .object({
        name: z.string().optional(),
        text: z.string().optional(),
        label: z.string().optional(),
        note: z.string(),
      })
      .safeParse(item);
    if (!parsed.success) return [];
    const name = parsed.data[label];
    return name ? [note(name, parsed.data.note)] : [];
  });
}

function projectArchivedAnalysis(row: LessonDetailRow): Detail['archivedAnalysis'] {
  if (row.archived_id === undefined) return undefined;
  if (!row.archived_id || !row.archived_generated_at) return null;
  return {
    evidenceKind: 'pre_cutover_unverified_source',
    generatedAt: row.archived_generated_at.toISOString(),
    grammar: archiveNotes(row.archived_grammar, 'name'),
    grammarReviewed: archiveNotes(row.archived_grammar_reviewed, 'name'),
    vocabulary: archiveNotes(row.archived_vocabulary, 'text'),
    pronunciation: archiveNotes(row.archived_pronunciation, 'label'),
  };
}

async function readPublishedAssignment(
  workspaceId: string,
  userId: string,
  input: DetailInput,
  publicationId: string,
) {
  const authority = await getJobWorkspaceAuthority(publicationId, workspaceId, userId);
  if (authority?.mode !== 'recording_backed') return null;
  const {
    rows: [row],
  } = await withPgClient((client) =>
    client.query<{
      assignment_artifact: AssignmentArtifactReference;
      request_envelope: unknown;
    }>(
      `SELECT j.assignment_artifact, p.request_envelope
     FROM jobs j
     JOIN prompt_packages p ON p.id = j.prompt_package_id AND p.student_id = j.student_id
     JOIN recordings r ON r.id = p.recording_id AND r.student_id = j.student_id
     JOIN workspace_memberships m ON m.workspace_id = r.workspace_id AND m.user_id = $5
     JOIN users u ON u.id = m.user_id AND u.is_active
     WHERE j.id = $1 AND j.student_id = $2 AND j.lesson_id = $3
       AND r.workspace_id = $4 AND r.id = $6 AND ${publishedHomeworkActivityPredicate}
       AND j.publish_target = 'html' AND j.publication_sequence > 0
       AND j.published_content_hash = j.assignment_artifact ->> 'contentHash'
       AND m.role IN ('owner','admin','member') AND u.role IN ('admin','user')`,
      [publicationId, input.studentId, input.lessonId, workspaceId, userId, authority.recordingId],
    ),
  );
  if (!row) return null;
  try {
    return await readValidatedAssignment(
      row.assignment_artifact,
      assignmentContext({ requestEnvelope: row.request_envelope }),
      undefined,
      AbortSignal.timeout(5000),
    );
  } catch {
    // An unreadable or invalid artifact must not erase the existing lesson and link.
    return null;
  }
}

export async function readMcpStudentLesson(
  workspaceId: string,
  input: DetailInput,
  userId: string,
): Promise<Detail | null> {
  const { timezone, row } = await withPgClient(async (client) => {
    const timezone = await readWorkspaceTimezone(client, workspaceId);
    const {
      rows: [row],
    } = await readOccurrences(client, workspaceId, input, timezone);
    return { timezone, row };
  });
  if (!row || (input.fullHomeworkPublicationId && !row.publication_id)) return null;
  const url = publicUrl(row.html_url);
  const assignment =
    url && row.publication_id
      ? await readPublishedAssignment(workspaceId, userId, input, row.publication_id)
      : null;
  const teacherRationale =
    assignment && 'teacherRationale' in assignment ? assignment.teacherRationale : null;
  const archivedAnalysis = projectArchivedAnalysis(row);
  return {
    timezone,
    lesson: projectOccurrence(row),
    sourceUrl: publicUrl(row.event_url),
    ...(archivedAnalysis === undefined ? {} : { archivedAnalysis }),
    analysis: row.generated_at
      ? {
          generatedAt: row.generated_at.toISOString(),
          summary: row.lesson_summary === null ? null : boundText(row.lesson_summary),
          topics: row.topics_discussed
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.topic, item.note)),
          mistakes: row.mistake_patterns.slice(0, SECTION_LIMIT).map((item) => ({
            ...note(item.label, item.explanation),
            confidence: item.confidence,
          })),
          grammar: row.grammar_watchlist
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.name, item.note)),
          grammarReviewed: row.grammar_reviewed
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.name, item.note)),
          vocabulary: row.vocabulary_focus
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.text, item.note)),
          pronunciation: row.pronunciation_focus
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.label, item.note)),
          progress: row.progress_signals
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.label, item.note)),
          followUp: row.follow_up_recommendations
            .slice(0, SECTION_LIMIT)
            .map((item) => note(item.label, item.note)),
        }
      : null,
    homework:
      url && row.published_at && row.publication_id
        ? {
            url,
            publishedAt: row.published_at.toISOString(),
            publicationId: row.publication_id,
            teacherRationale,
            teacherNotesStatus: !assignment
              ? 'unavailable'
              : teacherRationale
                ? 'available'
                : 'not_saved',
            ...(input.fullHomeworkPublicationId && assignment ? { assignment } : {}),
            summary: row.homework_summary === null ? null : boundText(row.homework_summary),
          }
        : null,
  };
}
