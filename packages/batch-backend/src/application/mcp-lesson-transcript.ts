import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { addAbortSignal } from 'node:stream';
import type { z } from 'zod';

import type {
  mcpLessonTranscriptInputSchema,
  mcpLessonTranscriptSchema,
} from '@esl-pipeline/contracts';

import { confirmedSourceBindingPredicate } from '../domain/assignment-session-repository.js';
import { type BoundOAuthGrant, hasTranscriptScope } from '../domain/mcp-oauth-grants.js';
import { withPgClient } from '../infrastructure/db.js';
import { createTranscriptionStorageForUri } from '../infrastructure/transcription-storage.js';

type Input = z.output<typeof mcpLessonTranscriptInputSchema>;
type Result = z.output<typeof mcpLessonTranscriptSchema>;
type Excerpt = Result['excerpts'][number];

interface Source {
  session_id: string;
  transcript_id: string;
  working_version: string;
  storage_uri: string;
  content_hash: string;
  mode: 'timeline' | 'stack';
}

type Selection =
  | { status: 'available'; source: Source }
  | { status: 'no_transcript' | 'not_confirmed' | 'unavailable' | 'ambiguous' };

const PAGE_SIZE = 4000;
const EXCERPT_SIZE = 600;
const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

export class McpLessonTranscriptInputError extends Error {}

async function selectSource(grant: BoundOAuthGrant, input: Input): Promise<Selection | null> {
  // Use the same occurrence visibility as dated lesson history. Qualify the exact
  // grant and occurrence in the same statement that resolves storage authority.
  // A replacement upload changes working IDs but leaves the confirmed binding in place.
  // Reuse can clone IDs while keeping the original content-addressed object. The
  // original must still belong to this learner and workspace and have prior Source
  // history for the same recording identity, as required by candidate attachment.
  const result = await withPgClient((client) =>
    client.query<{
      had_confirmation: boolean;
      has_working_transcript: boolean;
      ambiguous: boolean;
      sources: Source[];
    }>(
      `WITH occurrence AS (
        SELECT l.id, l.student_id, s.workspace_id
        FROM mcp_oauth_grants g
        JOIN users u ON u.id = g.user_id AND u.is_active = TRUE
        JOIN workspace_memberships m ON m.user_id = g.user_id AND m.workspace_id = g.workspace_id
          AND m.role IN ('owner', 'admin')
        JOIN students s ON s.id = $6 AND s.workspace_id = g.workspace_id AND s.archived_at IS NULL
        JOIN student_lessons l ON l.id = $7 AND l.student_id = s.id
        WHERE g.id = $1 AND g.user_id = $2 AND g.workspace_id = $3 AND g.client_id = $4
          AND g.resource = $5 AND g.scope = $8 AND g.revoked_at IS NULL AND g.expires_at > NOW()
          AND (l.workspace_id = g.workspace_id OR (l.workspace_id IS NULL AND
            g.workspace_id = '00000000-0000-4000-8000-000000000001'::uuid))
          AND l.schedule_hidden_at IS NULL AND l.starts_at <= statement_timestamp()
      ), candidates AS (
        SELECT a.id AS session_id, t.id AS transcript_id,
          a.confirmed_snapshot #>> '{source,transcriptWorkingVersion}' AS working_version,
          a.confirmed_snapshot #>> '{source,transcriptStorageUri}' AS storage_uri,
          a.confirmed_snapshot #>> '{source,transcriptHash}' AS content_hash,
          r.source_identity_kind, r.source_fingerprint_scheme, r.source_fingerprint,
          a.student_id, l.workspace_id,
          t.mode,
          ((a.homework_intent = 'create' AND (jsonb_typeof(a.confirmed_snapshot -> 'source') = 'object'
             OR a.confirmed_step <> 'student')) OR jsonb_array_length(a.transcript_completion_history) > 0)
             AS had_confirmation,
          EXISTS (
            SELECT 1 FROM recordings working
            JOIN transcripts working_text ON working_text.recording_id = working.id
            WHERE working.id = a.recording_id AND working_text.id = a.transcript_id
              AND working.student_id = l.student_id AND working.workspace_id = l.workspace_id
          ) AS has_working_transcript,
          (b.workspace_id = l.workspace_id AND b.student_id = l.student_id
            AND b.recording_id = r.id AND b.transcript_id = t.id
            AND b.source_identity_kind = r.source_identity_kind
            AND b.source_fingerprint_scheme = r.source_fingerprint_scheme
            AND b.source_fingerprint = r.source_fingerprint
            AND a.confirmed_step <> 'student'
            AND lower(a.confirmed_snapshot #>> '{source,lessonId}') = l.id::text
            AND (a.homework_intent = 'create' OR a.transcript_completed_at IS NOT NULL)
            AND ${confirmedSourceBindingPredicate}
          ) AS canonical
        FROM occurrence l
        JOIN assignment_sessions a ON a.lesson_id = l.id AND a.student_id = l.student_id
        LEFT JOIN assignment_source_bindings b ON b.assignment_session_id = a.id
          AND b.binding_role = 'confirmed'
        LEFT JOIN recordings r ON r.id = b.recording_id AND r.student_id = l.student_id
          AND r.workspace_id = l.workspace_id
        LEFT JOIN transcripts t ON t.id = b.transcript_id AND t.recording_id = r.id
      ), pinned AS (
        SELECT c.*, substring(c.storage_uri FROM
          '^(?:local://|s3://[^/]+/(?:[^/]+/)*)transcripts/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/content/[a-f0-9]{64}[.]txt$'
        ) AS storage_transcript_id
        FROM candidates c
        WHERE c.canonical AND c.working_version ~ '^[1-9][0-9]*$'
          AND right(c.storage_uri, 68) = c.content_hash || '.txt'
      ), verified AS (
        SELECT p.* FROM pinned p
        WHERE p.storage_transcript_id = p.transcript_id::text OR EXISTS (
          SELECT 1 FROM transcripts original
          JOIN recordings original_recording ON original_recording.id = original.recording_id
          WHERE original.id = p.storage_transcript_id::uuid
            AND original_recording.student_id = p.student_id
            AND original_recording.workspace_id = p.workspace_id
            AND original_recording.source_identity_kind = p.source_identity_kind
            AND original_recording.source_fingerprint_scheme = p.source_fingerprint_scheme
            AND original_recording.source_fingerprint = p.source_fingerprint
            AND (
              EXISTS (
                SELECT 1 FROM assignment_sessions prior
                WHERE prior.id <> p.session_id AND prior.student_id = p.student_id
                  AND lower(prior.confirmed_snapshot #>> '{source,recordingId}') = original.recording_id::text
                  AND lower(prior.confirmed_snapshot #>> '{source,transcriptId}') = original.id::text
              ) OR EXISTS (
                SELECT 1 FROM lesson_memory_entries prior_memory
                WHERE prior_memory.assignment_session_id <> p.session_id
                  AND prior_memory.student_id = p.student_id
                  AND prior_memory.recording_id = original.recording_id
                  AND prior_memory.transcript_id = original.id
              )
            )
        )
      )
      SELECT EXISTS (SELECT 1 FROM candidates WHERE had_confirmation) AS had_confirmation,
        EXISTS (SELECT 1 FROM candidates WHERE has_working_transcript) AS has_working_transcript,
        (SELECT count(*) > 1 FROM (SELECT 1 FROM candidates WHERE canonical LIMIT 2) matches) AS ambiguous,
        (SELECT COALESCE(jsonb_agg(to_jsonb(source)), '[]'::jsonb) FROM (
          SELECT session_id, transcript_id, working_version, storage_uri, content_hash, mode
          FROM verified LIMIT 2
        ) source) AS sources
      FROM occurrence`,
      [
        grant.id,
        grant.userId,
        grant.workspaceId,
        grant.clientId,
        grant.resource,
        input.studentId,
        input.lessonId,
        grant.scope,
      ],
    ),
  );
  const row = result.rows[0];
  if (!row) return null;
  if (row.ambiguous) return { status: 'ambiguous' };
  const source = row.sources[0];
  if (source) return { status: 'available', source };
  if (row.had_confirmation) return { status: 'unavailable' };
  return { status: row.has_working_transcript ? 'not_confirmed' : 'no_transcript' };
}

function versionParts(source: Source) {
  return [
    source.session_id,
    source.transcript_id,
    source.working_version,
    source.storage_uri,
    source.content_hash,
    source.mode,
  ];
}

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

async function loadPinnedText(source: Source): Promise<string | null> {
  const { content_hash: hash, storage_uri: uri } = source;
  try {
    const signal = AbortSignal.timeout(10_000);
    const stream = addAbortSignal(
      signal,
      await createTranscriptionStorageForUri(uri).getStream(uri, signal),
    );
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_SOURCE_BYTES) return null;
      chunks.push(buffer);
    }
    const buffer = Buffer.concat(chunks);
    if (createHash('sha256').update(buffer).digest('hex') !== hash) return null;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
    return text.trim() ? text : null;
  } catch {
    // Storage errors can include the internal URI. Keep them out of MCP and logs.
    return null;
  }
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

  const selection = await selectSource(grant, input);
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
  const current = await selectSource(grant, input);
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
