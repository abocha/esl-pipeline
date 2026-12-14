import { createHmac, timingSafeEqual } from 'node:crypto';
import type { z } from 'zod';

import type {
  mcpLessonTranscriptInputSchema,
  mcpLessonTranscriptSchema,
} from '@esl-pipeline/contracts';

import { type BoundOAuthGrant, hasTranscriptScope } from '../domain/mcp-oauth-grants.js';
import {
  type Source,
  selectSource,
  versionParts,
  loadPinnedText,
} from './confirmed-lesson-transcript.js';

type Input = z.output<typeof mcpLessonTranscriptInputSchema>;
type Result = z.output<typeof mcpLessonTranscriptSchema>;
type Excerpt = Result['excerpts'][number];

const PAGE_SIZE = 4000;
const EXCERPT_SIZE = 600;

export class McpLessonTranscriptInputError extends Error {}

function signCursor(
  key: string,
  grant: BoundOAuthGrant,
  input: Input,
  source: Source,
  offset: number,
) {
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        'mcp-transcript-page-v1',
        grant.id,
        input.studentId,
        input.lessonId,
        ...versionParts(source),
        offset,
      ]),
    )
    .digest('hex');
}

function boundedSlice(text: string, start: number, size: number) {
  const end = start + size;
  // Keep surrogate pairs whole when a page or excerpt cuts through a line.
  const stop = /[\uDC00-\uDFFF]/.test(text.charAt(end)) ? end - 1 : end;
  return text.slice(start, stop);
}

function matchingExcerpts(text: string, query: string, mode: Source['mode']): Excerpt[] {
  const phrase = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
  const searchWords = new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const best: Array<{ score: number; excerpt: Excerpt }> = [];
  let stackSpeaker: string | undefined;

  for (const line of text.split(/\r?\n/)) {
    const heading =
      mode === 'stack' && /^(Teacher|Student|Speaker [1-9]\d{0,5}|Non-speech):$/.exec(line);
    if (heading) {
      stackSpeaker = heading[1] === 'Non-speech' ? undefined : heading[1];
      continue;
    }
    // Preserve only markers in the verified text. Anonymous speakers stay anonymous.
    const marker =
      /^\[(?:(Teacher|Student|Speaker [1-9]\d{0,5})(?: (\d{2,6}:[0-5]\d))?|(\d{2,6}:[0-5]\d))\] /.exec(
        line,
      );
    const quote = line.slice(marker?.[0].length ?? 0).trim();
    if (!quote) continue;
    const exact = phrase.exec(quote);
    const hits = new Set<string>();
    let matchIndex = exact?.index;
    if (!exact) {
      for (const match of quote.matchAll(/[\p{L}\p{N}]+/gu)) {
        const word = match[0].toLowerCase();
        if (!searchWords.has(word)) continue;
        hits.add(word);
        matchIndex ??= match.index;
        if (hits.size === searchWords.size) break;
      }
    }
    const score = exact ? searchWords.size + 1 : hits.size;
    if (matchIndex === undefined || (best.length === 5 && score <= best[4]!.score)) continue;

    let start = Math.max(0, matchIndex - 150);
    if (/[\uDC00-\uDFFF]/.test(quote.charAt(start))) start -= 1;
    const excerpt = boundedSlice(quote, start, EXCERPT_SIZE);
    const speaker = marker?.[1] ?? stackSpeaker;
    const timestamp = marker?.[2] ?? marker?.[3];
    best.push({
      score,
      excerpt: {
        text: excerpt,
        ...(speaker ? { speaker } : {}),
        ...(timestamp ? { timestamp } : {}),
        clipped: excerpt.length < quote.length,
      },
    });
    best.sort((left, right) => right.score - left.score);
    if (best.length > 5) best.pop();
  }
  return best.map(({ excerpt }) => excerpt);
}

const emptyResult = (status: Result['status']): Result => ({
  status,
  excerpts: [],
  nextCursor: null,
});

export async function readMcpLessonTranscript(
  grant: BoundOAuthGrant,
  input: Input,
  cursorKey: string,
): Promise<Result | null> {
  if (!hasTranscriptScope(grant.scope)) return null;
  if (input.fullText ? input.query !== undefined : !input.query || input.cursor !== undefined) {
    throw new McpLessonTranscriptInputError(
      'Provide a search query or explicitly request fullText. A cursor requires fullText.',
    );
  }

  const selection = await selectSource({ grant, input });
  if (!selection) return null;
  if (selection.status !== 'available') {
    return emptyResult(input.cursor ? 'source_changed' : selection.status);
  }

  const { source } = selection;
  let offset = 0;
  if (input.cursor) {
    const parts = /^([1-9]\d{0,7})\.([a-f0-9]{64})$/.exec(input.cursor);
    if (!parts) throw new McpLessonTranscriptInputError('Invalid transcript cursor.');
    offset = Number(parts[1]);
    const signature = signCursor(cursorKey, grant, input, source, offset);
    if (!timingSafeEqual(Buffer.from(parts[2]!, 'hex'), Buffer.from(signature, 'hex'))) {
      return emptyResult('source_changed');
    }
  }

  const text = await loadPinnedText(source);
  if (text === null) return emptyResult('unavailable');

  // Discard a read if access or the selected source changed while storage was open.
  const current = await selectSource({ grant, input });
  if (!current) return null;
  if (
    current.status !== 'available' ||
    JSON.stringify(versionParts(current.source)) !== JSON.stringify(versionParts(source))
  ) {
    return emptyResult('source_changed');
  }

  if (!input.fullText) {
    const excerpts = matchingExcerpts(text, input.query!, source.mode);
    return { status: excerpts.length ? 'available' : 'no_match', excerpts, nextCursor: null };
  }

  const page = boundedSlice(text, offset, PAGE_SIZE);
  const next = offset + page.length;
  return {
    ...emptyResult('available'),
    text: page,
    nextCursor:
      next < text.length ? `${next}.${signCursor(cursorKey, grant, input, source, next)}` : null,
  };
}
