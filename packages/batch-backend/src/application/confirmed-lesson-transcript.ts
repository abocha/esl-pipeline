import { createHash } from 'node:crypto';
import { addAbortSignal } from 'node:stream';

import { confirmedSourceBindingPredicate } from '../domain/assignment-session-repository.js';
import type { BoundOAuthGrant } from '../domain/mcp-oauth-grants.js';
import { authorizedPortalLessons, portalTokenHash } from '../domain/student-portal-store.js';
import { withPgClient, withSanitizedPgLogging } from '../infrastructure/db.js';
import { createTranscriptionStorageForUri } from '../infrastructure/transcription-storage.js';

export interface Source {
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

const MAX_SOURCE_BYTES = 4 * 1024 * 1024;

type Access =
  | { grant: BoundOAuthGrant; input: { studentId: string; lessonId: string } }
  | { tokenHash: string; lessonId: string };

export async function selectSource(access: Access): Promise<Selection | null> {
  const portal = 'tokenHash' in access;
  const occurrence = portal
    ? `WITH ${authorizedPortalLessons}
       SELECT id, student_id, workspace_id FROM visible_lessons
       WHERE id = $2 AND starts_at <= statement_timestamp()`
    : `SELECT l.id, l.student_id, s.workspace_id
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
          AND l.schedule_hidden_at IS NULL AND l.starts_at <= statement_timestamp()`;
  const values = portal
    ? [access.tokenHash, access.lessonId]
    : [
        access.grant.id,
        access.grant.userId,
        access.grant.workspaceId,
        access.grant.clientId,
        access.grant.resource,
        access.input.studentId,
        access.input.lessonId,
        access.grant.scope,
      ];
  // Resolve access and storage authority in the same statement.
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
      `WITH occurrence AS (${occurrence}), candidates AS (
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
      values,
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

export function versionParts(source: Source) {
  return [
    source.session_id,
    source.transcript_id,
    source.working_version,
    source.storage_uri,
    source.content_hash,
    source.mode,
  ];
}

export async function loadPinnedText(source: Source): Promise<string | null> {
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
    // Storage errors can include the internal URI. Keep them out of responses and logs.
    return null;
  }
}

// Never send working text, source metadata or a partial result after revocation.
export function readPortalTranscript(token: string, lessonId: string) {
  return withSanitizedPgLogging(async () => {
    const access = { tokenHash: portalTokenHash(token), lessonId };
    const selected = await selectSource(access);
    if (!selected) return null;
    if (selected.status !== 'available') return { text: null };
    const text = await loadPinnedText(selected.source);
    const current = await selectSource(access);
    if (!current) return null;
    if (
      current.status !== 'available' ||
      JSON.stringify(versionParts(current.source)) !== JSON.stringify(versionParts(selected.source))
    )
      return { text: null };
    return { text };
  });
}
