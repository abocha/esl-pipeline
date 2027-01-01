import {
  type AssignmentDraftVersionPage,
  type AssignmentDraftVersionPreview,
  type RestoreAssignmentDraftVersionRequest,
  type RestoreAssignmentDraftVersionResponse,
  serializeAssignmentV1,
} from '@esl-pipeline/contracts';

import {
  AssignmentDraftVersionError,
  type DraftVersionCursor,
  type DraftVersionRecord,
  findDraftVersion,
  isPromptOfConfirmedContext,
  listDraftVersions,
  readRetainedAnswer,
  restoreDraftVersion,
} from '../domain/assignment-draft-versions.js';
import { getAssignmentSessionByIdForUser } from '../domain/assignment-session-repository.js';
import { getPromptPackageById } from '../domain/prompt-package-repository.js';
import { withPgClient } from '../infrastructure/db.js';
import {
  createTranscriptionStorage,
  type TranscriptionStorage,
} from '../infrastructure/transcription-storage.js';
import {
  AssignmentArtifactValidationError,
  admitAssignment,
  assignmentContext,
  readValidatedAssignment,
} from './assignment-artifact.js';
import { toAssignmentSessionDto } from './assignment-sessions.js';
import { toDraftResponse } from './create-draft.js';

const PAGE_SIZE = 20;

interface VersionTarget {
  userId: string;
  sessionId: string;
  versionId: string;
}

export async function listAssignmentDraftVersions(
  params: { userId: string; sessionId: string; after: DraftVersionCursor | null },
  limit = PAGE_SIZE,
): Promise<Pick<AssignmentDraftVersionPage, 'versions'> & { next: DraftVersionCursor | null }> {
  const session = await getAssignmentSessionByIdForUser(params.sessionId, params.userId);
  if (!session) throw new AssignmentDraftVersionError('assignment_version_not_found');
  const { versions, next } = await listDraftVersions(session, limit, params.after);
  return { versions: versions.map((version) => version.view), next };
}

export async function previewAssignmentDraftVersion(
  target: VersionTarget,
  storage?: TranscriptionStorage,
): Promise<AssignmentDraftVersionPreview> {
  const { version } = await findReadable(target);
  const { assignment, context } = await readContent(
    version,
    version.promptPackageId,
    storage,
  ).catch(refuseInvalid('assignment_version_unavailable'));
  return { version: version.view, assignment, validationContext: context };
}

/** Makes an earlier version the working draft again. Never calls the AI and never shares. */
export async function restoreAssignmentDraftVersion(
  target: VersionTarget,
  request: RestoreAssignmentDraftVersionRequest,
  storage?: TranscriptionStorage,
): Promise<RestoreAssignmentDraftVersionResponse> {
  const { session, version } = await findReadable(target);
  if (!version.view.current && version.view.action !== request.action)
    throw new AssignmentDraftVersionError('assignment_version_action_changed');
  const promptPackageId =
    request.action === 'use_as_basis'
      ? (request.promptPackageId ?? session.promptPackageId)
      : version.promptPackageId;
  if (
    !promptPackageId ||
    (request.action === 'use_as_basis' &&
      !(await withPgClient((client) =>
        isPromptOfConfirmedContext(client, session, promptPackageId),
      )))
  )
    throw new AssignmentDraftVersionError('assignment_version_prompt_required');
  const { assignment, context } = await readContent(version, promptPackageId, storage).catch(
    refuseInvalid('assignment_version_incompatible'),
  );
  const text = serializeAssignmentV1(assignment);
  let content = version.content;
  if (!content) {
    // The same object that delivery writes for this run.
    const stored = await (storage ?? createTranscriptionStorage()).putDraft({
      draftId: version.view.id,
      text,
      format: 'assignment_v1',
    });
    content = { storageUri: stored.uri, contentHash: stored.sha256 };
  }
  const restored = await restoreDraftVersion({ ...target, request, promptPackageId, content });
  return {
    session: toAssignmentSessionDto(restored.session),
    draft: toDraftResponse(restored.draft, text, context),
  };
}

async function findReadable({ userId, sessionId, versionId }: VersionTarget) {
  const session = await getAssignmentSessionByIdForUser(sessionId, userId);
  const version =
    session && (await withPgClient((client) => findDraftVersion(client, session, versionId)));
  if (!version) throw new AssignmentDraftVersionError('assignment_version_not_found');
  if (version.view.source === 'different')
    throw new AssignmentDraftVersionError('assignment_version_source_changed');
  if (!version.view.available)
    throw new AssignmentDraftVersionError('assignment_version_unavailable');
  return { session, version };
}

/** Reads a version by its pinned hash and checks it against the rules of the given prompt. */
async function readContent(
  version: DraftVersionRecord,
  promptPackageId: string,
  storage?: TranscriptionStorage,
) {
  const prompt = await getPromptPackageById(promptPackageId);
  if (!prompt) throw new AssignmentDraftVersionError('assignment_version_prompt_required');
  const context = assignmentContext(prompt);
  if (version.content) {
    const reference = {
      format: 'assignment_v1',
      schemaVersion: 1,
      serializationVersion: 1,
      workingVersion: 1,
      ...version.content,
    } as const;
    return { context, assignment: await readValidatedAssignment(reference, context, storage) };
  }
  const answer = version.runId ? await readRetainedAnswer(version.runId) : null;
  if (!answer) throw new AssignmentDraftVersionError('assignment_version_unavailable');
  return { context, assignment: admitAssignment(answer.text, context) };
}

function refuseInvalid(code: AssignmentDraftVersionError['code']) {
  return (error: unknown): never => {
    if (error instanceof AssignmentArtifactValidationError)
      throw new AssignmentDraftVersionError(code);
    throw error;
  };
}
