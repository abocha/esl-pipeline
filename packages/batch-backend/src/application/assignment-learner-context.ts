import type {
  AssignmentConfirmedSnapshot,
  AssignmentLearnerContextDto,
} from '@esl-pipeline/contracts';

import { unansweredEnrichmentSql } from '../domain/profile-initial-enrichment-repository.js';
import { withPgClient } from '../infrastructure/db.js';

/** A healthy analysis answers sooner, so past this the tutor is offered to go on without it. */
const ANALYSIS_OVERDUE_AFTER_MINUTES = 2;

export async function getAssignmentLearnerContext(
  userId: string,
  assignmentSessionId: string,
): Promise<AssignmentLearnerContextDto | null> {
  return withPgClient(async (client) => {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      const session = await client.query<{
        student_id: string;
        confirmed_step: string;
        confirmed_snapshot: AssignmentConfirmedSnapshot;
      }>(
        `SELECT student_id, confirmed_step, confirmed_snapshot FROM assignment_sessions
         WHERE id = $1 AND user_id = $2`,
        [assignmentSessionId, userId],
      );
      const row = session.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return null;
      }
      const source = row.confirmed_snapshot.source;
      const pinned = row.confirmed_snapshot.context;
      const frozen = row.confirmed_step === 'share';
      const sourceIsCurrent =
        source && !frozen
          ? await client.query(
              `SELECT 1 FROM assignment_source_bindings b
         JOIN recordings r ON r.id = b.recording_id
         JOIN transcripts t ON t.id = b.transcript_id
         WHERE b.assignment_session_id = $1 AND b.binding_role = 'confirmed'
           AND b.recording_id = $2 AND b.transcript_id = $3
           AND b.source_identity_kind = $4 AND b.source_fingerprint_scheme = $5
           AND b.source_fingerprint = $6
           AND r.source_identity_kind = $4 AND r.source_fingerprint_scheme = $5
           AND r.source_fingerprint = $6
           AND t.content_hash = $7 AND t.storage_uri = $8
           AND t.working_version = $9`,
              [
                assignmentSessionId,
                source.recordingId,
                source.transcriptId,
                source.sourceIdentityKind,
                source.sourceFingerprintScheme,
                source.sourceFingerprint,
                source.transcriptHash,
                source.transcriptStorageUri,
                source.transcriptWorkingVersion,
              ],
            )
          : null;
      const canonicalSource = Boolean(source && (frozen || sourceIsCurrent?.rows[0]));
      const binding = await client.query<{ provenance: string; active_revision_id: string | null }>(
        `SELECT s.profile_provenance AS provenance, pr.id AS active_revision_id
         FROM students s LEFT JOIN student_profile_revisions pr
           ON pr.student_id = s.id AND pr.status = 'active'
         WHERE s.id = $1`,
        [row.student_id],
      );
      const profileRow = binding.rows[0];
      const usableId = frozen ? pinned?.profileRevisionId : profileRow?.active_revision_id;
      const usableProfileId = row.student_id;
      const revision =
        usableId && usableProfileId
          ? await client.query<{
              id: string;
              content_hash: string;
              content: string;
              structured_content: unknown;
              created_at: Date;
            }>(
              `SELECT id, content_hash, content, structured_content, created_at
         FROM student_profile_revisions WHERE (id = $1 OR legacy_revision_id = $1) AND student_id = $2
           AND ($3::text IS NULL OR content_hash = $3)`,
              [usableId, usableProfileId, frozen ? pinned?.profileRevisionHash : null],
            )
          : null;
      const active = revision?.rows[0];
      const operation =
        source && profileRow
          ? await client.query<{
              state: AssignmentLearnerContextDto['operationState'];
            }>(
              `SELECT CASE WHEN ${unansweredEnrichmentSql('op')} THEN 'uncertain' ELSE state END AS state
         FROM profile_initial_enrichment_operations op
         WHERE student_id = $1 AND assignment_session_id = $2
           AND transcript_id = $3 AND transcript_hash = $4
         ORDER BY created_at DESC LIMIT 1`,
              [row.student_id, assignmentSessionId, source.transcriptId, source.transcriptHash],
            )
          : null;
      const operationState = operation?.rows[0]?.state ?? null;
      const priorSubmission =
        !operationState && profileRow?.provenance === 'tutor_only'
          ? await client.query<{ state: 'submitting' | 'uncertain' }>(
              `SELECT CASE WHEN op.assignment_session_id = $2 AND ${unansweredEnrichmentSql('op')}
                 THEN 'uncertain' ELSE state END AS state
               FROM profile_initial_enrichment_operations op
               WHERE student_id = $1 AND (state IN ('submitting', 'uncertain')
                 OR (assignment_session_id = $2 AND ${unansweredEnrichmentSql('op')}))
               ORDER BY (assignment_session_id = $2 AND ${unansweredEnrichmentSql('op')}) DESC,
                 created_at DESC LIMIT 1`,
              [row.student_id, assignmentSessionId],
            )
          : null;
      const priorSubmissionState = priorSubmission?.rows[0]?.state ?? null;
      const eligibility: AssignmentLearnerContextDto['eligibility'] = !canonicalSource
        ? 'no_confirmed_source'
        : profileRow?.provenance === 'evidence_enriched'
          ? 'already_enriched'
          : profileRow?.provenance === 'tutor_only'
            ? 'eligible'
            : 'unknown_provenance';
      const state: AssignmentLearnerContextDto['state'] =
        operationState === 'succeeded'
          ? 'completed'
          : operationState === 'failed' ||
              operationState === 'uncertain' ||
              priorSubmissionState === 'uncertain'
            ? 'failed'
            : canonicalSource &&
                ((profileRow?.provenance === 'tutor_only' && !operationState) ||
                  ['waiting_evidence', 'queued', 'submitting', 'result_ready'].includes(
                    operationState ?? '',
                  ))
              ? 'preparing'
              : 'not_applicable';
      const analysisOverdue =
        state === 'preparing' &&
        !(
          await client.query(
            `SELECT 1 FROM profile_initial_enrichment_operations
             WHERE student_id = $1
               AND created_at > NOW() - INTERVAL '${ANALYSIS_OVERDUE_AFTER_MINUTES} minutes' LIMIT 1`,
            [row.student_id],
          )
        ).rows[0];
      const result: AssignmentLearnerContextDto = {
        assignmentSessionId,
        studentId: row.student_id,
        source: source
          ? {
              recordingId: source.recordingId,
              transcriptId: source.transcriptId,
              transcriptHash: source.transcriptHash,
            }
          : null,
        eligibility,
        state,
        operationState,
        profile:
          active && usableProfileId
            ? {
                studentId: usableProfileId,
                revisionId: active.id,
                revisionHash: active.content_hash,
                content: active.content,
                structuredContent: active.structured_content,
                updatedAt: active.created_at.toISOString(),
              }
            : null,
        pinned: pinned
          ? {
              profileId: pinned.profileId ?? null,
              revisionId: pinned.profileRevisionId,
              revisionHash: pinned.profileRevisionHash,
            }
          : null,
        // A confirmed Context during an analysis means that the tutor chose not to wait for it.
        confirmationAvailable: canonicalSource && (state !== 'preparing' || Boolean(pinned)),
        analysisOverdue,
        warning:
          operationState === 'uncertain' || priorSubmissionState === 'uncertain'
            ? 'enrichment_uncertain'
            : operationState === 'failed'
              ? 'enrichment_failed'
              : null,
      };
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
}
