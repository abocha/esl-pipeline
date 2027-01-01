import { type GeneratedDraftDelivery, serializeAssignmentV1 } from '@esl-pipeline/contracts';

import { keepGeneratedVersion } from '../domain/assignment-draft-versions.js';
import {
  attachUnconfirmedDraft,
  type GenerationTarget,
  lockGenerationTarget,
} from '../domain/assignment-session-repository.js';
import {
  advanceDraft,
  insertOrReuseDraft,
  keepWorkingVersion,
} from '../domain/draft-repository.js';
import { withPgClient } from '../infrastructure/db.js';
import {
  createTranscriptionStorage,
  type TranscriptionStorage,
} from '../infrastructure/transcription-storage.js';
import { admitAssignment } from './assignment-artifact.js';

interface PendingRun {
  user_id: string;
  prompt_package_id: string;
  assignment_session_id: string;
  student_id: string | null;
  lesson_id: string | null;
  base_draft_id: string | null;
  base_draft_version: number | null;
  result: import('@esl-pipeline/contracts').GenerateDraftResponse | null;
}

/**
 * Turns the stored answer of a generation into a saved draft, without calling the AI. It is safe to
 * repeat from any request. The draft replaces only the version that the tutor agreed to replace, as
 * its next version, so a tab that still shows the old one cannot save over it unnoticed. Otherwise it
 * is saved next to the current work.
 */
export async function deliverGeneratedDraft(
  runId: string,
  storage: TranscriptionStorage = createTranscriptionStorage(),
): Promise<GeneratedDraftDelivery | null> {
  const run = await withPgClient(
    async (client) =>
      (
        await client.query<PendingRun>(
          `SELECT g.user_id, g.prompt_package_id, p.assignment_session_id, p.student_id, p.lesson_id,
             g.base_draft_id, g.base_draft_version, g.result
           FROM homework_generations g JOIN prompt_packages p ON p.id = g.prompt_package_id
           WHERE g.id = $1 AND g.status = 'succeeded' AND g.delivery = 'pending'`,
          [runId],
        )
      ).rows[0],
  );
  if (!run) return readDelivery(runId);
  if (!run.result) {
    // A release without delivery clears answers after an hour. Nothing is left to attach, and a
    // waiting answer would keep this assignment from generating again.
    await withPgClient((client) =>
      client.query(
        `UPDATE homework_generations SET status = 'failed', delivery = NULL
         WHERE id = $1 AND delivery = 'pending' AND result IS NULL`,
        [runId],
      ),
    );
    return null;
  }

  // Content is immutable and addressed by run and hash, so a repeat writes the same object. It is
  // stored before the locks are taken.
  const { text, validationContext } = run.result;
  const content = serializeAssignmentV1(admitAssignment(text, validationContext ?? {}));
  const stored = await storage.putDraft({ draftId: runId, text: content, format: 'assignment_v1' });

  await withPgClient(async (client) => {
    await client.query('BEGIN');
    try {
      // The assignment lock comes first, as in every other change of its draft.
      const target = await lockGenerationTarget(client, {
        sessionId: run.assignment_session_id,
        userId: run.user_id,
        promptPackageId: run.prompt_package_id,
      });
      const pending = await client.query<{ overtaken: boolean }>(
        `SELECT EXISTS (
             SELECT 1 FROM homework_generations n JOIN prompt_packages np ON np.id = n.prompt_package_id
             WHERE np.assignment_session_id = $2 AND n.started_at > g.started_at
               AND n.status IN ('running', 'succeeded')) AS overtaken
         FROM homework_generations g WHERE g.id = $1 AND g.delivery = 'pending' FOR UPDATE OF g`,
        [runId, run.assignment_session_id],
      );
      if (pending.rows[0]) {
        const attaches =
          target !== null &&
          !pending.rows[0].overtaken &&
          matchesAcceptedDraft(target, run.prompt_package_id, {
            draftId: run.base_draft_id,
            workingVersion: run.base_draft_version,
          });
        await keepGeneratedVersion(client, runId, {
          storageUri: stored.uri,
          contentHash: stored.sha256,
        });
        if (attaches && target.draft)
          await keepWorkingVersion(client, target.session.id, target.draft.id);
        const replaced =
          attaches && target.draft?.workingVersion
            ? await advanceDraft(client, {
                id: target.draft.id,
                expectedWorkingVersion: target.draft.workingVersion,
                storageUri: stored.uri,
                contentHash: stored.sha256,
                promptPackageId: run.prompt_package_id,
              })
            : null;
        const draft =
          replaced ??
          (await insertOrReuseDraft(client, {
            id: runId,
            promptPackageId: run.prompt_package_id,
            studentId: run.student_id,
            lessonId: run.lesson_id,
            format: 'assignment_v1',
            storageUri: stored.uri,
            workingVersion: 1,
            contentHash: stored.sha256,
            createdBy: run.user_id,
          }));
        if (attaches) await attachUnconfirmedDraft(client, target.session.id, draft);
        // Another tab can have saved and attached the same answer already.
        const state = attaches || target?.draft?.id === draft.id ? 'attached' : 'set_aside';
        await client.query(
          'UPDATE homework_generations SET delivery = $2, draft_id = $3 WHERE id = $1',
          [runId, state, draft.id],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });
  return readDelivery(runId);
}

/**
 * The assignment still has exactly the draft that the tutor agreed to replace. Without one it still
 * has no draft and points at the prompt of the run.
 */
export function matchesAcceptedDraft(
  target: GenerationTarget,
  promptPackageId: string,
  accepted: { draftId: string | null; workingVersion: number | null },
): boolean {
  return (
    target.current &&
    (accepted.workingVersion === null
      ? target.session.draftId === null && target.session.promptPackageId === promptPackageId
      : target.draft?.id === accepted.draftId &&
        target.draft.workingVersion === accepted.workingVersion)
  );
}

function readDelivery(runId: string): Promise<GeneratedDraftDelivery | null> {
  return withPgClient(async (client) => {
    const found = await client.query<GeneratedDraftDelivery>(
      `SELECT delivery AS state, draft_id AS "draftId" FROM homework_generations
       WHERE id = $1 AND status = 'succeeded' AND delivery IS NOT NULL`,
      [runId],
    );
    return found.rows[0] ?? null;
  });
}
