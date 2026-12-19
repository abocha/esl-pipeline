import { z } from 'zod';

import { mcpLessonDetailInputSchema } from './mcp-lesson-history.js';

export const mcpLessonTranscriptInputSchema = mcpLessonDetailInputSchema
  .omit({ fullHomeworkPublicationId: true })
  .extend({
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Words or phrase to find in this lesson'),
    fullText: z
      .literal(true)
      .optional()
      .describe('Set only when the tutor explicitly asks for the full transcript'),
    cursor: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Continue the same full transcript read'),
  });

export const mcpLessonTranscriptSchema = z
  .object({
    status: z.enum([
      'available',
      'no_match',
      'no_transcript',
      'not_confirmed',
      'unavailable',
      'ambiguous',
      'source_changed',
    ]),
    excerpts: z
      .object({
        text: z.string().max(600),
        speaker: z.string().max(24).optional(),
        timestamp: z
          .string()
          .regex(/^\d{2,6}:[0-5]\d$/)
          .optional(),
        clipped: z.boolean(),
      })
      .strict()
      .array()
      .max(5),
    text: z.string().max(4000).optional(),
    nextCursor: z.string().nullable(),
  })
  .strict();
