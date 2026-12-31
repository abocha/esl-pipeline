import './support/bootstrap-pg-test-env.js';

import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  attachAssignmentSourceCandidate,
  confirmAssignmentSessionStepPersistence,
  confirmStudentAssignmentSession,
  getAssignmentSessionByIdForUser,
} from '../src/domain/assignment-session-repository.js';
import {
  insertCachedRecordingLineage,
  insertRecording,
  insertRecordingWithQueuedTranscriptionRun,
} from '../src/domain/recording-repository.js';
import {
  beginRecordingUploadOperation,
  completeRecordingUploadOperationWithCanonicalAssignment,
  RecordingUploadOperationConflictError,
  recordUploadAttemptCandidate,
  releaseRecordingUploadAttempt,
  reserveRecordingUploadOperation,
  setRecordingUploadSelected,
} from '../src/domain/recording-upload-operation-repository.js';
import { insertTranscript } from '../src/domain/transcript-repository.js';
import {
  claimTranscriptionRun,
  completeTranscriptionRun,
} from '../src/domain/transcription-run-repository.js';
import { withPgClientSessionContext } from '../src/infrastructure/db.js';

type Tenant = Awaited<ReturnType<typeof seedTenant>>;

describe('uploads selected for an assignment', () => {
  beforeEach(async () => {
    await sql(
      `TRUNCATE TABLE assignment_sessions, transcripts, transcription_runs, recordings,
       recording_upload_operations, students, workspace_memberships, workspaces, users
       RESTART IDENTITY CASCADE`,
    );
  });

  it('attaches the recording and transcript without an open page, once per operation', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);

    expect(await storedSource(session.id)).toEqual({ recording_id: null, transcript_id: null });
    expect(await pendingUpload(tenant, session.id)).toBe(upload.operationUuid);

    const received = await receive(tenant, upload, 'a');
    expect(await pendingUpload(tenant, session.id)).toBe(upload.operationUuid);

    // A lost response is retried with the same identity: no second recording or paid run.
    const replay = await beginRecordingUploadOperation(upload.context);
    expect(replay).toMatchObject({
      kind: 'completed',
      operation: { finalRecordingId: received.recordingId },
    });

    const transcriptId = await transcribe(received.runId, received.recordingId);
    expect(await storedSource(session.id)).toEqual({
      recording_id: received.recordingId,
      transcript_id: transcriptId,
    });
    expect(await pendingUpload(tenant, session.id)).toBeNull();
    const counts = await sql(
      `SELECT (SELECT count(*)::int FROM recordings) AS recordings,
              (SELECT count(*)::int FROM transcription_runs) AS runs,
              (SELECT count(*)::int FROM assignment_source_bindings
               WHERE assignment_session_id = $1 AND recording_id = $2) AS bindings`,
      [session.id, received.recordingId],
    );
    expect(counts[0]).toEqual({ recordings: 1, runs: 1, bindings: 1 });
  });

  it('attaches a reused transcript in the same transaction', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);
    const transcriptId = randomUUID();
    await insertCachedRecordingLineage({
      recording: { ...recordingParams(tenant, upload.recordingId, 'c'), status: 'transcribed' },
      transcript: { ...transcriptParams(upload.recordingId), id: transcriptId },
      uploadOperation: { id: upload.id, attemptToken: upload.attemptToken },
    });
    expect(await storedSource(session.id)).toEqual({
      recording_id: upload.recordingId,
      transcript_id: transcriptId,
    });
  });

  it('keeps the newest selected source whatever order the uploads finish in', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const older = await selectUpload(tenant, session.id);
    const newer = await selectUpload(tenant, session.id);
    const olderReceived = await receive(tenant, older, 'a');
    const newerReceived = await receive(tenant, newer, 'b');

    const newerTranscript = await transcribe(newerReceived.runId, newerReceived.recordingId);
    const olderTranscript = await transcribe(olderReceived.runId, olderReceived.recordingId);
    const expected = { recording_id: newerReceived.recordingId, transcript_id: newerTranscript };
    expect(await storedSource(session.id)).toEqual(expected);

    // A page still open on the older upload asks explicitly and with the current revision.
    const current = await getAssignmentSessionByIdForUser(session.id, tenant.userId);
    const stale = await attachAssignmentSourceCandidate({
      id: session.id,
      userId: tenant.userId,
      expectedRevision: current!.revision,
      recordingId: olderReceived.recordingId,
      transcriptId: olderTranscript,
    });
    expect(stale.session.recordingId).toBe(newerReceived.recordingId);
    expect(await storedSource(session.id)).toEqual(expected);
  });

  it('keeps the later choice when its file reaches the server before the earlier one', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const earlier = uploadContext(tenant, session.id);
    const later = uploadContext(tenant, session.id);
    await reserveRecordingUploadOperation(earlier);
    await reserveRecordingUploadOperation(later);
    // Repeating the request, as a retry does, never moves the earlier choice past the later one.
    await reserveRecordingUploadOperation(earlier);
    expect(await pendingUpload(tenant, session.id)).toBe(later.operationUuid);

    const laterReceived = await receive(tenant, await beginUpload(later), 'b');
    const laterTranscript = await transcribe(laterReceived.runId, laterReceived.recordingId);
    const attached = await assignmentState(session.id);
    expect(attached).toMatchObject({
      recording_id: laterReceived.recordingId,
      transcript_id: laterTranscript,
      selections: ['superseded', 'attached'],
    });

    const earlierReceived = await receive(tenant, await beginUpload(earlier), 'a');
    await transcribe(earlierReceived.runId, earlierReceived.recordingId);
    expect(await assignmentState(session.id)).toEqual(attached);
  });

  it.each(['pasted', 'confirmed'])(
    'keeps a %s source when a file chosen before it arrives afterwards',
    async (kind) => {
      const tenant = await seedTenant();
      const session = await startAssignment(tenant);
      const earlier = uploadContext(tenant, session.id);
      if (kind === 'pasted') await reserveRecordingUploadOperation(earlier);
      const manual = await pasteTranscript(tenant, session);
      if (kind === 'confirmed') {
        await reserveRecordingUploadOperation(earlier);
        await confirmSource(tenant, session.id, manual);
      }
      const kept = await assignmentState(session.id);
      expect(kept).toMatchObject({
        recording_id: manual.recordingId,
        selections: ['superseded'],
      });

      const received = await receive(tenant, await beginUpload(earlier), 'a');
      await transcribe(received.runId, received.recordingId);
      expect(await assignmentState(session.id)).toEqual(kept);
    },
  );

  describe('choosing the confirmed audio again after a replacement was attached', () => {
    async function confirmThenReplace() {
      const tenant = await seedTenant();
      const session = await startAssignment(tenant);
      const first = await receive(tenant, await selectUpload(tenant, session.id), 'a', null);
      const confirmed = {
        recordingId: first.recordingId,
        transcriptId: await transcribe(first.runId, first.recordingId),
      };
      await confirmSource(tenant, session.id, confirmed);
      const second = await receive(tenant, await selectUpload(tenant, session.id), 'b');
      await transcribe(second.runId, second.recordingId);
      const replaced = await assignmentState(session.id);
      expect(replaced).toMatchObject({
        recording_id: second.recordingId,
        selections: ['superseded', 'attached'],
        bindings: [
          { role: 'confirmed', recording_id: confirmed.recordingId },
          { role: 'working', recording_id: second.recordingId },
        ],
      });
      return { tenant, session, confirmed, replaced };
    }
    const arrive = async (sessionId: string, context: ReturnType<typeof uploadContext>) => {
      const again = await beginUpload(context);
      expect(
        await completeRecordingUploadOperationWithCanonicalAssignment({
          operationId: again.id,
          attemptToken: again.attemptToken,
          assignmentSessionId: sessionId,
          ...audioFingerprint('a'),
        }),
      ).toBe(true);
    };

    it('makes it the current source again', async () => {
      const { tenant, session, confirmed, replaced } = await confirmThenReplace();
      const again = uploadContext(tenant, session.id);
      await reserveRecordingUploadOperation(again);
      await arrive(session.id, again);
      expect(await assignmentState(session.id)).toEqual({
        recording_id: confirmed.recordingId,
        transcript_id: confirmed.transcriptId,
        revision: Number(replaced.revision) + 1,
        confirmed_step: 'source',
        selections: ['superseded', 'superseded', 'attached'],
        bindings: [{ role: 'confirmed', recording_id: confirmed.recordingId }],
      });
      expect(await pendingUpload(tenant, session.id)).toBeNull();
    });

    it('leaves a transcript pasted after that choice alone', async () => {
      const { tenant, session } = await confirmThenReplace();
      const again = uploadContext(tenant, session.id);
      await reserveRecordingUploadOperation(again);
      const current = await getAssignmentSessionByIdForUser(session.id, tenant.userId);
      const manual = await pasteTranscript(tenant, current!);
      const kept = await assignmentState(session.id);
      expect(kept.recording_id).toBe(manual.recordingId);

      await arrive(session.id, again);
      expect(await assignmentState(session.id)).toEqual(kept);
    });

    it('does not change an assignment whose sharing has started', async () => {
      const { tenant, session, replaced } = await confirmThenReplace();
      const again = uploadContext(tenant, session.id);
      await reserveRecordingUploadOperation(again);
      await sql(
        `WITH job AS (
           INSERT INTO jobs (
             id, state, student_id, user_id, assignment_artifact, assignment_renderer_version,
             prompt_package_id, draft_id
           ) VALUES (
             gen_random_uuid(), 'succeeded', $2, $3, $4::jsonb, 2, gen_random_uuid(),
             gen_random_uuid()
           ) RETURNING id
         )
         UPDATE assignment_sessions SET confirmed_step = 'share', share_job_id = (SELECT id FROM job)
         WHERE id = $1`,
        [
          session.id,
          tenant.studentId,
          tenant.userId,
          JSON.stringify({
            format: 'assignment_v1',
            schemaVersion: 1,
            serializationVersion: 1,
            workingVersion: 1,
            contentHash: 'a'.repeat(64),
            storageUri: `local://drafts/content/${'a'.repeat(64)}.json`,
          }),
        ],
      );
      await arrive(session.id, again);
      expect(await assignmentState(session.id)).toMatchObject({
        recording_id: replaced.recording_id,
        revision: replaced.revision,
        bindings: replaced.bindings,
      });
    });
  });

  it('lets a later upload replace an earlier one that finished while it was still sending', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const older = await selectUpload(tenant, session.id);
    const newer = await selectUpload(tenant, session.id);
    const olderReceived = await receive(tenant, older, 'a');
    await transcribe(olderReceived.runId, olderReceived.recordingId);
    expect((await storedSource(session.id)).recording_id).toBe(olderReceived.recordingId);
    expect(await pendingUpload(tenant, session.id)).toBe(newer.operationUuid);

    const newerReceived = await receive(tenant, newer, 'b');
    await transcribe(newerReceived.runId, newerReceived.recordingId);
    expect((await storedSource(session.id)).recording_id).toBe(newerReceived.recordingId);
  });

  it('does not replace a pasted transcript chosen while the upload was running', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);
    const manual = await pasteTranscript(tenant, session);

    const received = await receive(tenant, upload, 'a');
    await transcribe(received.runId, received.recordingId);
    expect(await storedSource(session.id)).toEqual({
      recording_id: manual.recordingId,
      transcript_id: manual.transcriptId,
    });
  });

  it('keeps the attached recording when it is chosen again over a running replacement', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const first = await selectUpload(tenant, session.id);
    const firstReceived = await receive(tenant, first, 'a');
    await transcribe(firstReceived.runId, firstReceived.recordingId);
    const replacement = await selectUpload(tenant, session.id);
    const replacementReceived = await receive(tenant, replacement, 'b');

    // The same file again: the upload route finds this assignment as its owner.
    const again = await selectUpload(tenant, session.id);
    expect(
      await completeRecordingUploadOperationWithCanonicalAssignment({
        operationId: again.id,
        attemptToken: again.attemptToken,
        assignmentSessionId: session.id,
        ...audioFingerprint('a'),
      }),
    ).toBe(true);

    await transcribe(replacementReceived.runId, replacementReceived.recordingId);
    expect((await storedSource(session.id)).recording_id).toBe(firstReceived.recordingId);
    expect(await pendingUpload(tenant, session.id)).toBeNull();
  });

  it('does not replace a source confirmed while its replacement was running', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const manual = await pasteTranscript(tenant, session);
    const replacement = await selectUpload(tenant, session.id);
    const received = await receive(tenant, replacement, 'a');

    await confirmSource(tenant, session.id, manual);

    await transcribe(received.runId, received.recordingId);
    expect((await storedSource(session.id)).recording_id).toBe(manual.recordingId);
  });

  it('honours a cancel and its retry, but only from the assignment owner', async () => {
    const tenant = await seedTenant();
    const stranger = await seedTenant();
    const session = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);
    const select = (owner: Tenant, selected: boolean) =>
      setRecordingUploadSelected({
        workspaceId: owner.workspaceId,
        userId: owner.userId,
        operationUuid: upload.operationUuid,
        selected,
      });

    await select(stranger, false);
    await select({ ...stranger, workspaceId: tenant.workspaceId }, false);
    expect(await pendingUpload(tenant, session.id)).toBe(upload.operationUuid);

    await select(tenant, false);
    expect(await pendingUpload(tenant, session.id)).toBeNull();
    // The bytes had already arrived when Cancel was pressed.
    const received = await receive(tenant, upload, 'a');
    await transcribe(received.runId, received.recordingId);
    expect(await storedSource(session.id)).toEqual({ recording_id: null, transcript_id: null });

    await select(tenant, true);
    expect(await pendingUpload(tenant, session.id)).toBe(upload.operationUuid);
  });

  it('refuses the same operation for another assignment and can be claimed again after a lost connection', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const other = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);
    await expect(
      beginRecordingUploadOperation({ ...upload.context, assignmentSessionId: other.id }),
    ).rejects.toBeInstanceOf(RecordingUploadOperationConflictError);

    expect((await beginRecordingUploadOperation(upload.context)).kind).toBe('active');
    await releaseRecordingUploadAttempt({
      operationId: upload.id,
      attemptToken: upload.attemptToken,
    });
    const retried = await beginRecordingUploadOperation(upload.context);
    expect(retried).toMatchObject({
      kind: 'claimed',
      operation: { recordingId: upload.recordingId },
    });
    expect(await pendingUpload(tenant, session.id)).toBe(upload.operationUuid);
  });

  it('saves the paid transcript when another assignment already owns this source', async () => {
    const tenant = await seedTenant();
    const owner = await startAssignment(tenant);
    const second = await startAssignment(tenant);
    const ownerUpload = await selectUpload(tenant, owner.id);
    const secondUpload = await selectUpload(tenant, second.id);
    const ownerReceived = await receive(tenant, ownerUpload, 'a');
    const secondReceived = await receive(tenant, secondUpload, 'a');
    await transcribe(ownerReceived.runId, ownerReceived.recordingId);
    const transcriptId = await transcribe(secondReceived.runId, secondReceived.recordingId);

    expect((await storedSource(owner.id)).recording_id).toBe(ownerReceived.recordingId);
    expect((await storedSource(second.id)).recording_id).toBeNull();
    expect(await sql('SELECT id FROM transcripts WHERE id = $1', [transcriptId])).toHaveLength(1);

    // Opening the second assignment sends the tutor to the owner once.
    expect(await pendingUpload(tenant, second.id)).toBe(secondUpload.operationUuid);
    const opened = await attachAssignmentSourceCandidate({
      id: second.id,
      userId: tenant.userId,
      expectedRevision: second.revision,
      recordingId: secondReceived.recordingId,
      transcriptId,
    });
    expect(opened).toMatchObject({
      outcome: 'existing_assignment_resumed',
      session: { id: owner.id },
    });
    expect(await pendingUpload(tenant, second.id)).toBeNull();
  });

  it('saves the paid transcript when attaching it is refused', async () => {
    const tenant = await seedTenant();
    const session = await startAssignment(tenant);
    const upload = await selectUpload(tenant, session.id);
    const received = await receive(tenant, upload, 'a');
    await sql('DELETE FROM workspace_memberships WHERE user_id = $1', [tenant.userId]);
    await transcribe(received.runId, received.recordingId);
    expect(await storedSource(session.id)).toEqual({ recording_id: null, transcript_id: null });
    const [recording] = await sql('SELECT status FROM recordings WHERE id = $1', [
      received.recordingId,
    ]);
    expect(recording).toEqual({ status: 'transcribed' });
  });
});

async function sql(text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> {
  return withPgClientSessionContext(
    { rlsBypass: true },
    async (client) => (await client.query(text, values)).rows,
  );
}

async function storedSource(sessionId: string) {
  const [row] = await sql(
    'SELECT recording_id, transcript_id FROM assignment_sessions WHERE id = $1',
    [sessionId],
  );
  return row!;
}

/** Everything a source change may touch, with uploads in the order they were chosen. */
async function assignmentState(sessionId: string) {
  const [row] = await sql(
    `SELECT recording_id, transcript_id, revision::int, confirmed_step,
            (SELECT jsonb_agg(source_selection ORDER BY source_selection_order)
             FROM recording_upload_operations WHERE assignment_session_id = $1) AS selections,
            (SELECT jsonb_agg(jsonb_build_object('role', binding_role, 'recording_id', recording_id)
                              ORDER BY binding_role)
             FROM assignment_source_bindings WHERE assignment_session_id = $1) AS bindings
     FROM assignment_sessions WHERE id = $1`,
    [sessionId],
  );
  return row!;
}

async function pendingUpload(tenant: Tenant, sessionId: string) {
  return (await getAssignmentSessionByIdForUser(sessionId, tenant.userId))!.pendingSourceUploadId;
}

function startAssignment(tenant: Tenant) {
  return confirmStudentAssignmentSession({
    userId: tenant.userId,
    requestId: randomUUID(),
    studentId: tenant.studentId,
    lessonId: null,
  });
}

async function confirmSource(
  tenant: Tenant,
  sessionId: string,
  source: { recordingId: string; transcriptId: string },
) {
  const current = await getAssignmentSessionByIdForUser(sessionId, tenant.userId);
  await confirmAssignmentSessionStepPersistence({
    id: sessionId,
    userId: tenant.userId,
    request: {
      step: 'source',
      expectedRevision: current!.revision,
      lessonId: null,
      ...source,
      transcriptWorkingVersion: 1,
    },
    lessonMemory: {
      schemaVersion: 'v1',
      provider: 'openai',
      model: 'synthetic',
      requestedAt: new Date(),
    },
  });
}

async function pasteTranscript(
  tenant: Tenant,
  session: Awaited<ReturnType<typeof startAssignment>>,
) {
  const recording = await insertRecording({
    ...recordingParams(tenant, randomUUID(), 'd'),
    source: 'manual_transcript',
    audioTopology: null,
    storageUri: null,
    sha256: null,
    sourceIdentity: {
      kind: 'manual_transcript',
      scheme: 'manual-transcript-nfc-lf-v1',
      fingerprint: 'd'.repeat(64),
    },
    status: 'transcribed',
  });
  const transcript = await insertTranscript(transcriptParams(recording.id));
  const source = { recordingId: recording.id, transcriptId: transcript.id };
  await attachAssignmentSourceCandidate({
    id: session.id,
    userId: tenant.userId,
    expectedRevision: session.revision,
    ...source,
  });
  return source;
}

function uploadContext(tenant: Tenant, assignmentSessionId: string) {
  return {
    workspaceId: tenant.workspaceId,
    operationUuid: randomUUID(),
    studentId: tenant.studentId,
    audioTopology: 'mixed_recording' as const,
    requestedProvider: null,
    requestProfile: 'ordinary_mixed_v1',
    assignmentSessionId,
  };
}

function selectUpload(tenant: Tenant, assignmentSessionId: string) {
  return beginUpload(uploadContext(tenant, assignmentSessionId));
}

async function beginUpload(context: ReturnType<typeof uploadContext>) {
  const started = await beginRecordingUploadOperation(context);
  if (started.kind !== 'claimed') throw new Error('Expected a claimed upload.');
  const { id, recordingId, attemptToken, operationUuid } = started.operation;
  return { context, id, recordingId, attemptToken: attemptToken!, operationUuid };
}

/** The server stored every byte and queued transcription. */
async function receive(
  tenant: Tenant,
  upload: Awaited<ReturnType<typeof selectUpload>>,
  audio: string,
  /** A mixed recording can only be confirmed with speaker roles, which these tests do not need. */
  audioTopology: 'mixed_recording' | null = 'mixed_recording',
) {
  const candidateUri = `local://recordings/${upload.recordingId}.mp3`;
  await recordUploadAttemptCandidate({
    operationId: upload.id,
    attemptToken: upload.attemptToken,
    candidateUri,
  });
  const { recording, run } = await insertRecordingWithQueuedTranscriptionRun({
    recording: {
      ...recordingParams(tenant, upload.recordingId, audio),
      audioTopology,
      storageUri: candidateUri,
    },
    provider: 'elevenlabs',
    requestProfile: 'ordinary_mixed_v1',
    uploadOperation: { id: upload.id, attemptToken: upload.attemptToken, candidateUri },
  });
  return { recordingId: recording.id, runId: run.id };
}

async function transcribe(runId: string, recordingId: string): Promise<string> {
  const claimed = await claimTranscriptionRun({ runId, claimTtlMs: 60_000 });
  const completed = await completeTranscriptionRun({
    runId,
    claimToken: claimed!.claimToken!,
    transcript: transcriptParams(recordingId),
  });
  return completed!.transcriptId;
}

function audioFingerprint(audio: string) {
  return {
    sourceFingerprintScheme: 'prepared-media-sha256-v1',
    sourceFingerprint: audio.repeat(64),
  };
}

function recordingParams(tenant: Tenant, id: string, audio: string) {
  return {
    id,
    workspaceId: tenant.workspaceId,
    source: 'upload' as const,
    studentId: tenant.studentId,
    sourcePath: 'lesson.mp3',
    storageUri: null as string | null,
    sha256: audio.repeat(64) as string | null,
    bytes: 10,
    audioTopology: 'mixed_recording' as const,
    sourceIdentity: {
      kind: 'audio' as const,
      scheme: 'prepared-media-sha256-v1',
      fingerprint: audio.repeat(64),
    },
    status: 'queued' as const,
  };
}

function transcriptParams(recordingId: string) {
  return {
    recordingId,
    storageUri: `local://transcripts/${recordingId}.txt`,
    workingVersion: 1,
    contentHash: createHash('sha256').update(recordingId).digest('hex'),
    rawResponseUri: null,
    mode: 'timeline' as const,
    model: 'scribe_v2',
    language: 'auto',
    sttProvider: 'elevenlabs' as const,
    fallbackUsed: false,
  };
}

async function seedTenant() {
  const [workspaceId, userId, studentId] = [randomUUID(), randomUUID(), randomUUID()];
  await sql(`INSERT INTO workspaces (id, name) VALUES ($1, 'Synthetic')`, [workspaceId]);
  await sql(`INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')`, [
    userId,
    `${userId}@example.test`,
  ]);
  await sql(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
    [workspaceId, userId],
  );
  await sql(`INSERT INTO students (id, student, workspace_id) VALUES ($1, 'Alex', $2)`, [
    studentId,
    workspaceId,
  ]);
  return { workspaceId, userId, studentId };
}
