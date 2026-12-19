import { z } from 'zod';

import { AssignmentV1Schema } from './assignment-v1.js';
import { studentMemoryAvailabilitySchema } from './student-memory-availability.js';

export const mcpStudentInputSchema = z.object({ studentId: z.uuid() }).strict();

const level = z.enum(['low', 'medium', 'high']);
const text = z.string().max(1000);
const notes = z.array(z.object({ label: text, note: text }).strict()).max(5);

export const mcpTeachingSnapshotSchema = z
  .object({
    studentId: z.uuid(),
    availability: studentMemoryAvailabilitySchema,
    snapshot: z
      .object({
        generatedAt: z.iso.datetime(),
        summary: z.array(text).max(3),
        stableStrengths: notes,
        recurringIssues: notes.element.extend({ confidence: level }).array().max(5),
        activeReviewBacklog: notes,
        recentProgress: notes,
        unresolvedIssues: notes.element.extend({ priority: level }).array().max(5),
      })
      .strict()
      .nullable(),
  })
  .strict();

const includeArchivedAnalysis = z
  .literal(true)
  .optional()
  .describe(
    'Opt in to separately labeled pre-cutover lesson evidence for an explicit historical review.',
  );

export const mcpLessonHistoryInputSchema = mcpStudentInputSchema.extend({
  includeArchivedAnalysis,
  from: z.iso.date().optional().describe('First lesson date, inclusive, in the workspace timezone'),
  to: z.iso.date().optional().describe('Last lesson date, inclusive, in the workspace timezone'),
  limit: z.number().int().min(1).max(20).optional(),
  cursor: z
    .string()
    .min(1)
    .max(2048)
    .optional()
    .describe('Repeat the same date filters when continuing a page'),
});

export const mcpLessonDetailInputSchema = mcpStudentInputSchema.extend({
  lessonId: z.uuid(),
  includeArchivedAnalysis,
  fullHomeworkPublicationId: z
    .uuid()
    .optional()
    .describe(
      'Only on explicit request for full homework, pass homework.publicationId from this lesson.',
    ),
});

export const mcpLessonSearchInputSchema = mcpLessonHistoryInputSchema.extend({
  query: z
    .string()
    .trim()
    .min(1)
    .max(160)
    .refine((value) => !value.includes('\0'), 'Search query cannot contain a null character.')
    .describe('One lesson topic or phrase'),
  cursor: mcpLessonHistoryInputSchema.shape.cursor.describe(
    'Repeat the same query, date filters and archive option when continuing a search',
  ),
});

const lesson = z
  .object({
    lessonId: z.uuid(),
    date: z.iso.date(),
    startsAt: z.iso.datetime(),
    durationMinutes: z.number().int(),
    status: z.enum(['scheduled', 'completed', 'canceled', 'no_show']),
    taught: z.boolean(),
    title: text.nullable(),
    analysisAvailable: z.boolean(),
    archivedAnalysisAvailable: z.boolean().optional(),
    publishedHomeworkAvailable: z.boolean(),
  })
  .strict();

export const mcpLessonHistorySchema = z
  .object({
    timezone: z.string(),
    lessons: lesson.array().max(20),
    nextCursor: z.string().nullable(),
  })
  .strict();

export const mcpLessonSearchSchema = mcpLessonHistorySchema
  .extend({
    status: z.enum(['matches', 'no_match', 'no_more_matches']),
    coverage: z.string(),
    lessons: lesson
      .extend({
        matchedIn: z
          .enum(['lesson_title', 'saved_analysis', 'published_homework', 'archived_analysis'])
          .array()
          .min(1)
          .max(4),
        sourceUrl: z.httpUrl().nullable(),
        homeworkUrl: z.httpUrl().nullable(),
      })
      .array()
      .max(20),
  })
  .strict();

export const mcpLessonDetailSchema = z
  .object({
    timezone: z.string(),
    lesson,
    sourceUrl: z.httpUrl().nullable(),
    analysis: z
      .object({
        generatedAt: z.iso.datetime(),
        summary: text.nullable(),
        topics: notes,
        mistakes: notes.element.extend({ confidence: level }).array().max(5),
        grammar: notes,
        grammarReviewed: notes,
        vocabulary: notes,
        pronunciation: notes,
        progress: notes,
        followUp: notes,
      })
      .strict()
      .nullable(),
    archivedAnalysis: z
      .object({
        evidenceKind: z.literal('pre_cutover_unverified_source'),
        generatedAt: z.iso.datetime(),
        grammar: notes,
        grammarReviewed: notes,
        vocabulary: notes,
        pronunciation: notes,
      })
      .strict()
      .nullable()
      .optional(),
    homework: z
      .object({
        url: z.httpUrl(),
        publishedAt: z.iso.datetime(),
        publicationId: z.uuid(),
        teacherRationale: z.string().nullable(),
        teacherNotesStatus: z.enum(['available', 'not_saved', 'unavailable']),
        assignment: AssignmentV1Schema.optional(),
        summary: text.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
