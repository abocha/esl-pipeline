import { z } from 'zod';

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
        recommendedAssignmentDirections: z
          .array(z.object({ direction: text, rationale: text }).strict())
          .max(5),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const mcpLessonHistoryInputSchema = mcpStudentInputSchema.extend({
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

export const mcpLessonDetailInputSchema = mcpStudentInputSchema.extend({ lessonId: z.uuid() });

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
    homework: z
      .object({
        url: z.httpUrl(),
        publishedAt: z.iso.datetime(),
        summary: text.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();
