import { getActiveProfileRevision } from '../src/domain/profile-revision-repository.js';
import './support/bootstrap-pg-test-env.js';

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { serializeAssignmentV1 } from '@esl-pipeline/contracts';

import { assignmentHash } from '../src/application/assignment-artifact.js';
import { closePgPool, withPgClientSessionContext } from '../src/infrastructure/db.js';
import { assignmentFixture, promptPackageFixture } from './assignment-v1.test-harness.js';
import { requirePgTestEnv } from './support/test-env.js';

requirePgTestEnv();

async function resetTables() {
  await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    await client.query(
      'TRUNCATE TABLE assignment_sessions, homework_memory_handoffs RESTART IDENTITY CASCADE',
    );
  });
}

async function insertUserAndStudent(userId: string, studentId: string) {
  const workspaceId = randomUUID();
  await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    await client.query(
      `INSERT INTO users (id, email, password_hash, role)
       VALUES ($1, $2, 'hash', 'user') ON CONFLICT (id) DO NOTHING`,
      [userId, `${userId}@example.test`],
    );
    await client.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'Assignment test')`, [
      workspaceId,
    ]);
    await client.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [workspaceId, userId],
    );
    await client.query(
      `INSERT INTO students (id, student, workspace_id) VALUES ($1, 'Alpha Tester', $2)`,
      [studentId, workspaceId],
    );
  });
}

async function insertStudentConfirmedSession(params: {
  id: string;
  userId: string;
  studentId: string;
  recordingId?: string;
}) {
  return withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    if (params.recordingId) {
      await client.query(
        `
        INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status,
          source_identity_kind, source_fingerprint_scheme, source_fingerprint)
        VALUES ($1::uuid, 'upload', $2, $3, 12, 'ingested', 'audio',
          'prepared-media-sha256-v1', replace(($1::uuid)::text, '-', '') || replace(($1::uuid)::text, '-', ''))
        ON CONFLICT (id) DO NOTHING
        `,
        [params.recordingId, params.studentId, `s3://recordings/${params.recordingId}.mp3`],
      );
    }
    return client.query(
      `
      INSERT INTO assignment_sessions (
        id, user_id, student_id, recording_id, revision, confirmed_step, confirmed_snapshot
      )
      VALUES ($1, $2, $3, $4, 1, 'student', $5::jsonb)
      RETURNING revision, confirmed_step, confirmed_snapshot
      `,
      [
        params.id,
        params.userId,
        params.studentId,
        params.recordingId ?? null,
        JSON.stringify({
          student: { studentId: params.studentId },
          source: null,
          context: null,
          create: null,
        }),
      ],
    );
  });
}

async function createMixedSourceConfirmationFixture(params: {
  workingVersion: number;
  contentHash: string;
  mappingWorkingVersion: number;
  mappingContentHash: string;
  /** Another lesson of a learner that an earlier fixture made. */
  learner?: { userId: string; studentId: string };
}) {
  const userId = params.learner?.userId ?? randomUUID();
  const studentId = params.learner?.studentId ?? randomUUID();
  const recordingId = randomUUID();
  const transcriptId = randomUUID();
  if (!params.learner) await insertUserAndStudent(userId, studentId);
  const repository = await import('../src/domain/assignment-session-repository.js');
  const session = await repository.confirmStudentAssignmentSession({
    userId,
    requestId: randomUUID(),
    studentId,
    lessonId: null,
  });
  await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    await client.query(
      `INSERT INTO recordings
         (id, source, student_id, storage_uri, bytes, status, audio_topology,
          source_identity_kind, source_fingerprint_scheme, source_fingerprint)
       VALUES ($1::uuid, 'upload', $2, $3, 12, 'transcribed', 'mixed_recording', 'audio',
         'prepared-media-sha256-v1', replace(($1::uuid)::text, '-', '') || replace(($1::uuid)::text, '-', ''))`,
      [recordingId, studentId, `local://recordings/${recordingId}.mp3`],
    );
    await client.query(
      `INSERT INTO transcripts
         (id, recording_id, storage_uri, working_version, content_hash, stt_provider,
          mode, model, language, fallback_used, summary_json)
       VALUES ($1, $2, $3, $4, $5, 'elevenlabs', 'timeline', 'scribe_v2', 'auto', false, $6::jsonb)`,
      [
        transcriptId,
        recordingId,
        `local://transcripts/${transcriptId}.txt`,
        params.workingVersion,
        params.contentHash,
        JSON.stringify({
          audioTopology: 'mixed_recording',
          speakerTracks: { speakers: [{ speaker: 0 }, { speaker: 1 }] },
          speakerRoleMapping: {
            version: 'speaker-role-mapping-v1',
            provenance: 'tutor_confirmed',
            confidence: null,
            roles: [
              { speaker: 0, role: 'teacher' },
              { speaker: 1, role: 'student' },
            ],
            confirmedWorkingVersion: params.mappingWorkingVersion,
            confirmedContentHash: params.mappingContentHash,
          },
        }),
      ],
    );
  });
  await repository.attachAssignmentSourceCandidate({
    id: session.id,
    userId,
    expectedRevision: session.revision,
    recordingId,
    transcriptId,
  });
  return { userId, studentId, recordingId, transcriptId, sessionId: session.id, ...params };
}

async function confirmMixedSource(
  repository: Pick<
    typeof import('../src/domain/assignment-session-repository.js'),
    'confirmAssignmentSessionStepPersistence'
  >,
  fixture: Awaited<ReturnType<typeof createMixedSourceConfirmationFixture>>,
  expectedRevision = 2,
) {
  return repository.confirmAssignmentSessionStepPersistence({
    id: fixture.sessionId,
    userId: fixture.userId,
    request: {
      step: 'source',
      expectedRevision,
      lessonId: null,
      recordingId: fixture.recordingId,
      transcriptId: fixture.transcriptId,
      transcriptWorkingVersion: fixture.workingVersion,
    },
    lessonMemory: {
      schemaVersion: 'lesson-memory-test-v1',
      provider: 'openai',
      model: 'test-model',
      requestedAt: new Date(),
    },
  });
}

async function createInitialEnrichmentWithEvidence(status: 'ready' | 'failed') {
  const fixture = await createMixedSourceConfirmationFixture({
    workingVersion: 1,
    contentHash: 'a'.repeat(64),
    mappingWorkingVersion: 1,
    mappingContentHash: 'a'.repeat(64),
  });
  const repository = await import('../src/domain/assignment-session-repository.js');
  const confirmed = await confirmMixedSource(repository, fixture);
  const operationId = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
      confirmed.lessonMemoryIntent?.entryId,
      status,
    ]);
    const result = await client.query<{ id: string }>(
      'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
      [fixture.sessionId],
    );
    return result.rows[0]!.id;
  });
  return { fixture, confirmed, operationId };
}

// Model an existing pre-cutover snapshot while retaining canonical confirmed Source and evidence.
async function makeEnrichmentSessionHistorical(sessionId: string) {
  await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
    await client.query(
      'ALTER TABLE assignment_sessions DISABLE TRIGGER historical_sessions_read_only',
    );
    await client.query(
      `UPDATE assignment_sessions SET confirmed_snapshot = jsonb_set(confirmed_snapshot,
      '{create}', '{"draftId":"historical-draft"}'::jsonb) WHERE id=$1`,
      [sessionId],
    );
    await client.query(
      'ALTER TABLE assignment_sessions ENABLE TRIGGER historical_sessions_read_only',
    );
  });
}

const artifactDirs: string[] = [];
async function storedAssignment(workingVersion = 1) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'esl7-native-pg-'));
  artifactDirs.push(dir);
  vi.stubEnv('FILESYSTEM_UPLOAD_DIR', dir);
  vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
  const assignment = assignmentFixture();
  assignment.metadata.student = 'Alpha Tester';
  const contentHash = assignmentHash(assignment);
  const storageUri = `local://drafts/content/${contentHash}.json`;
  await fs.mkdir(path.join(dir, 'drafts/content'), { recursive: true });
  await fs.writeFile(
    path.join(dir, `drafts/content/${contentHash}.json`),
    serializeAssignmentV1(assignment),
  );
  return {
    format: 'assignment_v1' as const,
    schemaVersion: 1 as const,
    serializationVersion: 1 as const,
    workingVersion,
    contentHash,
    storageUri,
  };
}

async function insertNativeHistoryJob(
  client: import('pg').PoolClient,
  jobId: string,
  userId: string,
  studentId: string,
  recordingId: string,
) {
  const transcriptId = randomUUID(),
    promptId = randomUUID(),
    draftId = randomUUID();
  const artifact = await storedAssignment();
  await client.query(
    `INSERT INTO transcripts(id,recording_id,storage_uri,stt_provider,mode,model,language,fallback_used) VALUES($1,$2,'local://transcripts/native.json','manual','timeline','manual','en',false)`,
    [transcriptId, recordingId],
  );
  await client.query(
    `INSERT INTO prompt_packages(id,recording_id,transcript_id,student_id,template_version,storage_uri,request_envelope) VALUES($1,$2,$3,$4,'assignment_v1','local://prompts/native.txt',$5::jsonb)`,
    [
      promptId,
      recordingId,
      transcriptId,
      studentId,
      JSON.stringify(promptPackageFixture().requestEnvelope),
    ],
  );
  await client.query(
    `INSERT INTO drafts(id,prompt_package_id,student_id,format,storage_uri,working_version,content_hash) VALUES($1,$2,$3,'assignment_v1',$4,1,$5)`,
    [draftId, promptId, studentId, artifact.storageUri, artifact.contentHash],
  );
  await client.query(
    `INSERT INTO jobs(id,state,student_id,user_id,prompt_package_id,draft_id,assignment_artifact,assignment_renderer_version) VALUES($1,'succeeded',$2,$3,$4,$5,$6::jsonb,2)`,
    [jobId, studentId, userId, promptId, draftId, JSON.stringify(artifact)],
  );
}

describe('domain/assignment-session-repository persistence contract', () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const dir of artifactDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    await resetTables();
  });

  it('paginates active sessions in stable owner-scoped order without capping the total', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const otherUserId = randomUUID();
    const otherStudentId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    await insertUserAndStudent(otherUserId, otherStudentId);
    const ownIds = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
    for (const id of ownIds) await insertStudentConfirmedSession({ id, userId, studentId });
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      // A session with nothing but its learner is not listed.
      await client.query(
        `UPDATE assignment_sessions SET teacher_notes = 'Keep' WHERE user_id = $1`,
        [userId],
      );
    });
    await insertStudentConfirmedSession({
      id: randomUUID(),
      userId: otherUserId,
      studentId: otherStudentId,
    });
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE assignment_sessions SET updated_at = $2 WHERE user_id = $1', [
        userId,
        '2026-10-30T10:00:00Z',
      ]);
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const first = await repository.listAssignmentSessionsForUser(userId, 2, 'active', 0);
    const next = await repository.listAssignmentSessionsForUser(userId, 2, 'active', 2);
    expect(first.map((session) => session.id)).toEqual(ownIds.slice(0, 2));
    expect(next.map((session) => session.id)).toEqual(ownIds.slice(2));
    expect([...first, ...next].every((session) => session.userId === userId)).toBe(true);
    expect(await repository.countAssignmentSessionsForUser(userId, 'active')).toBe(3);
    expect(await repository.listAssignmentSessionsForUser(userId, 2, 'active', 3)).toEqual([]);
  });

  it('freezes validated typed confirmation and correction input with exact replay and direct mixed-format memory', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'esl-typed-pg-'));
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', dir);
    vi.stubEnv('STORAGE_PROVIDER', 'filesystem');
    try {
      const f = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      });
      const repo = await import('../src/domain/assignment-session-repository.js');
      await confirmMixedSource(repo, f);
      const promptId = randomUUID();
      const envelope = promptPackageFixture().requestEnvelope;
      envelope.assignmentContext!.studentName = 'Alpha Tester';
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query(
          `UPDATE assignment_sessions SET confirmed_step = 'context', revision = 4,
          confirmed_snapshot = jsonb_set(confirmed_snapshot, '{context}', $2::jsonb) WHERE id = $1`,
          [
            f.sessionId,
            JSON.stringify({
              teacherNotes: null,
              profileRevisionId: null,
              profileRevisionHash: null,
            }),
          ],
        );
        await client.query(
          `INSERT INTO prompt_packages (id, recording_id, transcript_id, student_id, template_version, storage_uri, assignment_session_id, request_envelope)
          VALUES ($1, $2, $3, $4, 'assignment_v1', 'local://prompts/test.txt', $5, $6::jsonb)`,
          [
            promptId,
            f.recordingId,
            f.transcriptId,
            f.studentId,
            f.sessionId,
            JSON.stringify(envelope),
          ],
        );
      });
      const { isPromptPackageAccessibleForUser } = await import(
        '../src/domain/prompt-package-repository.js'
      );
      expect(await isPromptPackageAccessibleForUser(promptId, f.userId)).toBe(true);
      expect(await isPromptPackageAccessibleForUser(promptId, randomUUID())).toBe(false);
      const { createDraft } = await import('../src/application/create-draft.js');
      const { updateDraft } = await import('../src/application/update-draft.js');
      const { getDraft } = await import('../src/application/get-draft.js');
      const original = assignmentFixture();
      original.metadata.student = 'Alpha Tester';
      const draft = (await createDraft({
        promptPackageId: promptId,
        text: JSON.stringify(original),
        createdBy: f.userId,
      }))!;
      expect(draft.format).toBe('assignment_v1');
      await expect(
        updateDraft({ id: draft.id, text: '{', expectedWorkingVersion: 1 }),
      ).rejects.toThrow('syntax');
      expect((await getDraft(draft.id))?.artifact).toEqual(draft.artifact);
      const confirmed = await repo.confirmAssignmentSessionStepPersistence({
        id: f.sessionId,
        userId: f.userId,
        request: {
          step: 'create',
          expectedRevision: 4,
          promptPackageId: promptId,
          draftId: draft.id,
          draftWorkingVersion: 1,
        },
      });
      expect(confirmed.session.confirmed.create?.artifact).toEqual(draft.artifact);
      await expect(
        repo.confirmAssignmentSessionStepPersistence({
          id: f.sessionId,
          userId: randomUUID(),
          request: {
            step: 'create',
            expectedRevision: 4,
            promptPackageId: promptId,
            draftId: draft.id,
            draftWorkingVersion: 1,
          },
        }),
      ).rejects.toThrow();
      const requestId = randomUUID();
      const reserve = {
        sessionId: f.sessionId,
        userId: f.userId,
        expectedRevision: confirmed.session.revision,
        requestId,
        jobConfig: { publishTarget: 'html' as const, upload: 'auto' as const },
      };
      const reserved = await repo.reserveAssignmentShare(reserve);
      expect(reserved.job.assignmentArtifact).toEqual(draft.artifact);
      expect(reserved.job.assignmentRendererVersion).toBe(3);
      expect(reserved.job.mdStorageUri).toBeNull();
      const edited = structuredClone(original);
      edited.metadata.title = 'Correction title';
      const corrected = (await updateDraft({
        id: draft.id,
        text: JSON.stringify(edited, null, 4),
        expectedWorkingVersion: 1,
      }))!;
      await expect(
        updateDraft({ id: draft.id, text: JSON.stringify(original), expectedWorkingVersion: 1 }),
      ).rejects.toMatchObject({ code: 'ARTIFACT_WORKING_CONFLICT' });
      const { materializeDraft } = await import('../src/application/materialize-draft.js');
      const materialized = (await materializeDraft(
        {
          draftId: draft.id,
          jobId: requestId,
          sourceStorageUri: draft.storageUri,
          expectedContentHash: draft.contentHash!,
          assignmentShare: { sessionId: f.sessionId, userId: f.userId },
        },
        { localExport: false },
      ))!;
      expect(materialized.mdStorageUri).toBe(draft.artifact!.storageUri);
      expect(materialized.mdStorageUri).not.toBe(corrected.artifact!.storageUri);
      expect(materialized.mdPath).toBeNull();
      const jobs = await import('../src/domain/job-repository.js');
      await jobs.approveAssignmentShareJob({
        id: requestId,
        sessionId: f.sessionId,
        userId: f.userId,
        expectedState: 'awaiting_approval',
        mdStorageUri: materialized.mdStorageUri,
      });
      expect((await jobs.getJobById(requestId))?.assignmentRendererVersion).toBe(3);
      await repo.completeAssignmentShare({
        sessionId: f.sessionId,
        userId: f.userId,
        jobId: requestId,
        enqueueSatisfied: true,
      });
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE jobs SET state = 'succeeded', html_url = 'https://test/typed', finished_at = NOW(), published_content_hash = $2 WHERE id = $1`,
          [requestId, 'f'.repeat(64)],
        ),
      );
      const correction = {
        publishedJobId: requestId,
        userId: f.userId,
        request: {
          requestId: randomUUID(),
          draftId: draft.id,
          draftWorkingVersion: corrected.workingVersion!,
          draftHash: corrected.contentHash!,
          artifact: corrected.artifact,
        },
      };
      await expect(
        repo.publishAssignmentCorrectionJob({
          ...correction,
          request: { ...correction.request, artifact: undefined },
        }),
      ).rejects.toMatchObject({ code: 'ASSIGNMENT_CORRECTION_DRAFT_CONFLICT' });
      const child = await repo.publishAssignmentCorrectionJob(correction);
      expect(child.job.assignmentArtifact).toEqual(corrected.artifact);
      expect(child.job.assignmentRendererVersion).toBe(3);
      const later = structuredClone(edited);
      later.metadata.title = 'Unpublished later draft';
      await updateDraft({ id: draft.id, text: JSON.stringify(later), expectedWorkingVersion: 2 });
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(`UPDATE jobs SET state = 'failed' WHERE id = $1`, [child.job.id]),
      );
      const replay = await repo.publishAssignmentCorrectionJob(correction);
      expect(replay.job.assignmentRendererVersion).toBe(3);
      expect(replay).toMatchObject({
        created: false,
        job: { state: 'queued', assignmentArtifact: corrected.artifact },
      });
      await expect(
        repo.publishAssignmentCorrectionJob({
          ...correction,
          request: {
            ...correction.request,
            artifact: { ...corrected.artifact!, workingVersion: 3 },
          },
        }),
      ).rejects.toMatchObject({ code: 'ASSIGNMENT_CORRECTION_REQUEST_CONFLICT' });
      await expect(
        withPgClientSessionContext({ rlsBypass: true }, (client) =>
          client.query(`UPDATE jobs SET assignment_artifact = $2::jsonb WHERE id = $1`, [
            child.job.id,
            JSON.stringify(draft.artifact),
          ]),
        ),
      ).rejects.toThrow('Frozen assignment');
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query(
          `UPDATE jobs SET state = 'succeeded', html_url = 'https://test/corrected', finished_at = NOW(), md_storage_uri = 'local://missing-projection.md' WHERE id = $1`,
          [child.job.id],
        );
      });
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await expect(
          client.query(
            `INSERT INTO jobs (id, state, student_id, source_job_id, md_storage_uri, publish_target, html_url, published_content_hash) VALUES ($1, 'succeeded', $2, $3, 'local://missing-legacy.md', 'html', 'https://test/legacy', $4)`,
            [randomUUID(), f.studentId, requestId, draft.contentHash],
          ),
        ).rejects.toThrow('legacy_assignment_read_only');
      });
      const { resolveHomeworkMemorySourceFromSucceededJob } = await import(
        '../src/application/homework-memory-source.js'
      );
      const source = await resolveHomeworkMemorySourceFromSucceededJob(child.job.id);
      expect(source).toMatchObject({
        format: 'assignment_v1',
        assignment: edited,
        artifact: corrected.artifact,
        assignmentLineageKey: requestId,
      });
      expect(source).not.toHaveProperty('normalizedMarkdown');
      expect(source.contentHash).toBe(
        createHash('sha256').update(`assignment_v1:1:${corrected.contentHash}`).digest('hex'),
      );
      const { buildHomeworkMemoryEnvelope } = await import(
        '../src/application/homework-memory-prompt.js'
      );
      expect(JSON.stringify(buildHomeworkMemoryEnvelope({ source }))).toContain('Correction title');
      const sameContent = await jobs.insertJob({
        studentId: f.studentId,
        promptPackageId: promptId,
        draftId: draft.id,
        sourceJobId: requestId,
        assignmentArtifact: draft.artifact,
        assignmentRendererVersion: 1,
        publishTarget: 'html',
      });
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE jobs SET state = 'succeeded', html_url = 'https://test/same-content', finished_at = NOW() WHERE id = $1`,
          [sameContent.id],
        ),
      );
      const initialSource = await resolveHomeworkMemorySourceFromSucceededJob(requestId);
      expect(initialSource.assignment).toEqual(original);
      expect(initialSource.contentHash).not.toBe(source.contentHash);
      expect(initialSource.publishTargets.map((target) => target.jobId)).toEqual([sameContent.id]);
      const { insertCanonicalReadyHomeworkMemoryEntry } = await import(
        '../src/domain/homework-memory-repository.js'
      );
      await insertCanonicalReadyHomeworkMemoryEntry({
        studentId: f.studentId,
        jobId: requestId,
        assignmentLineageKey: requestId,
        schemaVersion: 'homework-memory.v1',
        provider: 'openai',
        model: 'offline-test',
        contentHash: initialSource.contentHash,
        homeworkSummary: 'Frozen typed memory',
        topic: 'Demos',
        grammarTargets: [],
        vocabularyTargets: [],
        reviewTargets: [],
        taskList: [],
        pronunciationFocus: [],
        studyTextType: 'dialogue',
        inputType: 'generate',
        communicativeOutcome: 'Explain a product',
        teacherFollowUpCues: [],
        publishedAt: initialSource.publishedAt,
        publishTargets: initialSource.publishTargets,
      });
      const { evaluateHomeworkMemoryGenerationForSucceededJob } = await import(
        '../src/application/homework-memory-source.js'
      );
      expect(await evaluateHomeworkMemoryGenerationForSucceededJob(sameContent.id)).toMatchObject({
        shouldGenerate: false,
        reason: 'no_material_change',
      });
      expect(await evaluateHomeworkMemoryGenerationForSucceededJob(child.job.id)).toMatchObject({
        shouldGenerate: true,
        reason: 'published_content_changed',
      });
      // Displacing the confirmed source prevents future writes, without changing frozen jobs.
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE assignment_source_bindings SET binding_role = 'working' WHERE assignment_session_id = $1`,
          [f.sessionId],
        ),
      );
      await expect(
        updateDraft({ id: draft.id, text: JSON.stringify(original), expectedWorkingVersion: 3 }),
      ).rejects.toMatchObject({ code: 'PROMPT_PACKAGE_SOURCE_NOT_CANONICAL' });
      expect((await jobs.getJobById(child.job.id))?.assignmentArtifact).toEqual(corrected.artifact);
    } finally {
      vi.unstubAllEnvs();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 30000);

  it.each(['waiting_evidence', 'queued', 'submitting', 'uncertain', 'result_ready'])(
    'blocks historical enrichment %s admission, recovery and publication while preserving evidence',
    async (state) => {
      const { fixture, confirmed, operationId } =
        await createInitialEnrichmentWithEvidence('ready');
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE profile_initial_enrichment_operations
        SET state=$2, updated_at=NOW()-INTERVAL '2 minutes', generation_input='{"prompt":"retained input"}',
        validated_result='{"schemaVersion":"foundational_profile_v1"}',result_hash=$3 WHERE id=$1`,
          [operationId, state, 'b'.repeat(64)],
        ),
      );
      await makeEnrichmentSessionHistorical(fixture.sessionId);
      const {
        enqueuePendingProfileInitialEnrichments,
        reconcileProfileInitialEnrichmentOperation,
      } = await import('../src/application/profile-initial-enrichment.js');
      const { reconcileInitialEnrichmentIntent } = await import(
        '../src/domain/profile-initial-enrichment-repository.js'
      );
      const { loadConfig } = await import('../src/config/env.js');
      const reconcile = vi.fn(),
        generate = vi.fn();
      await enqueuePendingProfileInitialEnrichments({ reconcile });
      expect(reconcile).not.toHaveBeenCalled();
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        reconcileInitialEnrichmentIntent(client, confirmed.session),
      );
      await reconcileProfileInitialEnrichmentOperation(operationId, loadConfig(), generate);
      expect(generate).not.toHaveBeenCalled();
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        expect(
          (
            await client.query(
              'SELECT state,failure_code,generation_input,validated_result FROM profile_initial_enrichment_operations WHERE id=$1',
              [operationId],
            )
          ).rows[0],
        ).toMatchObject({
          state: 'superseded',
          failure_code: 'legacy_assignment_read_only',
          generation_input: { prompt: 'retained input' },
          validated_result: { schemaVersion: 'foundational_profile_v1' },
        });
        expect(
          (
            await client.query(
              'SELECT COUNT(*)::int AS count FROM profile_initial_enrichment_operations WHERE assignment_session_id=$1',
              [fixture.sessionId],
            )
          ).rows[0].count,
        ).toBe(1);
        expect(
          (
            await client.query('SELECT profile_provenance FROM students WHERE id=$1', [
              fixture.studentId,
            ])
          ).rows[0].profile_provenance,
        ).toBe('tutor_only');
      });
    },
  );

  it('rechecks historical authority after deferred pacing before provider dispatch', async () => {
    const { fixture, operationId } = await createInitialEnrichmentWithEvidence('ready');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    const generate = vi.fn();
    const pacer = {
      run: async (args: { execute: () => Promise<unknown> }) => {
        await makeEnrichmentSessionHistorical(fixture.sessionId);
        return args.execute();
      },
    };
    await reconcileProfileInitialEnrichmentOperation(
      operationId,
      loadConfig(),
      generate,
      pacer as never,
    );
    expect(generate).not.toHaveBeenCalled();
  });

  it('rejects a late validated profile response after its session becomes historical', async () => {
    const { fixture, operationId } = await createInitialEnrichmentWithEvidence('ready');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    const generate = vi.fn(async () => {
      await makeEnrichmentSessionHistorical(fixture.sessionId);
      return {
        structuredProfile: {
          schemaVersion: 'foundational_profile_v1' as const,
          overallLevel: 'B1',
          primaryGoals: [],
          communicationContexts: [],
          interestsAndUsefulThemes: [],
          stableStrengths: [],
          persistentChallenges: [],
          studyPreferences: [],
          durableConstraints: [],
          teacherNotes: null,
        },
        rawOutput: {},
        rawText: '{}',
        provider: 'openai' as const,
        model: 'test-model',
      };
    });
    await reconcileProfileInitialEnrichmentOperation(operationId, loadConfig(), generate);
    expect(generate).toHaveBeenCalledTimes(1);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      expect(
        (
          await client.query(
            'SELECT state,result_revision_id FROM profile_initial_enrichment_operations WHERE id=$1',
            [operationId],
          )
        ).rows[0],
      ).toEqual({ state: 'superseded', result_revision_id: null });
      expect(
        (
          await client.query('SELECT profile_provenance FROM students WHERE id=$1', [
            fixture.studentId,
          ])
        ).rows[0].profile_provenance,
      ).toBe('tutor_only');
    });
  });

  it('creates one source-bound onboarding intent and atomically activates one evidence revision', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const first = await confirmMixedSource(repository, fixture);
    await confirmMixedSource(repository, fixture, first.session.revision);
    const before = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operations = await client.query<{ id: string; student_id: string; state: string }>(
        `SELECT id, student_id, state FROM profile_initial_enrichment_operations
         WHERE assignment_session_id = $1`,
        [fixture.sessionId],
      );
      const profile = await client.query<{ provenance: string }>(
        'SELECT profile_provenance AS provenance FROM students WHERE id = $1',
        [operations.rows[0]?.student_id],
      );
      await client.query(
        `UPDATE lesson_memory_entries SET status = 'ready'
         WHERE id = $1`,
        [first.lessonMemoryIntent?.entryId],
      );
      return { operations: operations.rows, provenance: profile.rows[0]?.provenance };
    });
    expect(before.operations).toHaveLength(1);
    expect(before.operations[0]?.state).toBe('waiting_evidence');
    expect(before.provenance).toBe('tutor_only');
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const generate = async () => ({
      structuredProfile: {
        schemaVersion: 'foundational_profile_v1' as const,
        overallLevel: 'B1',
        primaryGoals: ['Practise clear updates'],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
      rawOutput: {},
      rawText: '{}',
      provider: 'openai' as const,
      model: 'test-model',
    });
    await reconcileProfileInitialEnrichmentOperation(
      before.operations[0]!.id,
      loadConfig(),
      generate,
    );
    await reconcileProfileInitialEnrichmentOperation(
      before.operations[0]!.id,
      loadConfig(),
      generate,
    );
    const after = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operations = await client.query<{ state: string; result_revision_id: string }>(
        'SELECT state, result_revision_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [before.operations[0]!.id],
      );
      const profile = await client.query<{ provenance: string; active_revision_id: string }>(
        `SELECT s.profile_provenance AS provenance, r.id AS active_revision_id FROM students s LEFT JOIN student_profile_revisions r ON r.student_id = s.id AND r.status = 'active' WHERE s.id = $1`,
        [before.operations[0]!.student_id],
      );
      const revisions = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM student_profile_revisions WHERE student_id = $1',
        [before.operations[0]!.student_id],
      );
      return { operation: operations.rows[0], profile: profile.rows[0], revisions: revisions.rows };
    });
    expect(after.operation?.state).toBe('succeeded');
    expect(after.profile?.provenance).toBe('evidence_enriched');
    expect(after.profile?.active_revision_id).toBe(after.operation?.result_revision_id);
    expect(after.revisions).toEqual([
      { id: after.operation?.result_revision_id, status: 'active' },
    ]);
    const { getAssignmentLearnerContext } = await import(
      '../src/application/assignment-learner-context.js'
    );
    const learnerContext = await getAssignmentLearnerContext(fixture.userId, fixture.sessionId);
    expect(learnerContext?.state).toBe('completed');
    expect(learnerContext?.profile?.revisionId).toBe(after.operation?.result_revision_id);
    await expect(
      repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'context',
          expectedRevision: first.session.revision,
          teacherNotes: null,

          profileRevisionId: null,
          profileRevisionHash: null,
        },
      }),
    ).rejects.toThrow('ASSIGNMENT_STEP_PROFILE_STALE');
  });

  it('preserves free-form tutor seed content that structured parsing cannot round-trip', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const studentId = fixture.studentId;
    const seedContent =
      '# About Alex\n\nNever schedule calls after 18:00.\n\n| Topic | Tutor note |\n|---|---|\n| Family | Ask privately before using in exercises |';

    const { insertProfileRevision } = await import('../src/domain/profile-revision-repository.js');
    await insertProfileRevision({
      expectedActiveRevisionId: (await getActiveProfileRevision(studentId))?.id ?? null,
      studentId,
      content: seedContent,
      contentHash: createHash('sha256').update(seedContent).digest('hex'),
      source: 'create',
      status: 'active',
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        confirmed.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const result = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), async () => ({
      structuredProfile: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: 'B1',
        primaryGoals: ['Speak confidently'],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
      rawOutput: {},
      rawText: '{}',
      provider: 'openai',
      model: 'test-model',
    }));
    const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operation = await client.query<{
        generation_input: { seedContent: string; seedIsStructured: boolean };
      }>('SELECT generation_input FROM profile_initial_enrichment_operations WHERE id = $1', [
        op.id,
      ]);
      const revision = await client.query<{
        content: string;
        structured_content: { teacherNotes: string };
      }>(
        `SELECT content, structured_content FROM student_profile_revisions WHERE student_id = $1 AND status = 'active'`,
        [studentId],
      );
      return { input: operation.rows[0]!.generation_input, revision: revision.rows[0]! };
    });
    expect(result.input).toMatchObject({ seedContent, seedIsStructured: false });
    expect(result.revision.content).toContain(seedContent);
    expect(result.revision.structured_content.teacherNotes).toContain(seedContent);
    expect(result.revision.content).toContain('Speak confidently');
  });

  it.each([false, true])(
    'protects a structured starter seed and tracks deterministic initial additions (evidence=%s)',
    async (withEligibleFact) => {
      const fixture = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      });
      const studentId = fixture.studentId;
      const structuredSeed = {
        schemaVersion: 'foundational_profile_v1' as const,
        overallLevel: 'A2',
        primaryGoals: ['Prepare for interviews'],
        communicationContexts: ['Weekly team calls'],
        interestsAndUsefulThemes: ['Gardening'],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: ['Avoid evening calls'],
        teacherNotes: 'Use short examples.',
      };
      const { renderFoundationalProfileContent } = await import(
        '../src/application/foundational-profile.js'
      );
      const seedContent = renderFoundationalProfileContent(structuredSeed);

      const { insertProfileRevision } = await import(
        '../src/domain/profile-revision-repository.js'
      );
      await insertProfileRevision({
        expectedActiveRevisionId: (await getActiveProfileRevision(studentId))?.id ?? null,
        studentId,
        content: seedContent,
        contentHash: createHash('sha256').update(seedContent).digest('hex'),
        structuredContent: structuredSeed,
        source: 'create',
        status: 'active',
      });
      const repository = await import('../src/domain/assignment-session-repository.js');
      const confirmed = await confirmMixedSource(repository, fixture);
      const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
          confirmed.lessonMemoryIntent?.entryId,
          'ready',
        ]);
        if (withEligibleFact)
          await client.query(
            'UPDATE lesson_memory_entries SET student_facts=$2::jsonb WHERE id=$1',
            [
              confirmed.lessonMemoryIntent?.entryId,
              JSON.stringify([
                {
                  fact: 'Works with international clients.',
                  category: 'profession',
                  authority: 'student_stated',
                  confidence: 'high',
                  reviewNeeded: false,
                  evidence: [
                    { quote: 'I work with international clients.', speakerRole: 'student' },
                  ],
                },
              ]),
            ],
          );
        const result = await client.query<{ id: string }>(
          'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
          [fixture.sessionId],
        );
        return result.rows[0]!;
      });
      const { loadConfig } = await import('../src/config/env.js');
      const { reconcileProfileInitialEnrichmentOperation } = await import(
        '../src/application/profile-initial-enrichment.js'
      );
      await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), async () => ({
        structuredProfile: {
          schemaVersion: 'foundational_profile_v1',
          overallLevel: 'B1',
          primaryGoals: ['Speak confidently'],
          communicationContexts: [],
          interestsAndUsefulThemes: [],
          stableStrengths: [],
          persistentChallenges: [],
          studyPreferences: [],
          durableConstraints: [],
          teacherNotes: 'Practice aloud.',
        },
        rawOutput: {},
        rawText: '{}',
        provider: 'openai',
        model: 'test-model',
      }));
      const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        const operation = await client.query<{
          generation_input: { seedContent: string; seedIsStructured: boolean };
        }>('SELECT generation_input FROM profile_initial_enrichment_operations WHERE id = $1', [
          op.id,
        ]);
        const revision = await client.query<{
          content: string;
          structured_content: {
            primaryGoals: string[];
            communicationContexts: string[];
            durableConstraints: string[];
            teacherNotes: string;
          };
        }>(
          `SELECT content, structured_content FROM student_profile_revisions WHERE student_id = $1 AND status = 'active'`,
          [studentId],
        );
        const changes = await client.query<{ initial_operation_id: string; evidence: unknown }>(
          'SELECT initial_operation_id,evidence FROM student_profile_maintenance_changes WHERE student_id=$1',
          [studentId],
        );
        const provenance = await client.query<{
          profile_provenance: string;
          profile_initial_enrichment_completed_at: Date | null;
        }>(
          'SELECT profile_provenance,profile_initial_enrichment_completed_at FROM students WHERE id=$1',
          [studentId],
        );
        return {
          input: operation.rows[0]!.generation_input,
          revision: revision.rows[0]!,
          changes: changes.rows,
          provenance: provenance.rows[0]!,
        };
      });
      expect(result.input).toMatchObject({ seedContent, seedIsStructured: true });
      expect(result.revision.structured_content.primaryGoals).toEqual(['Prepare for interviews']);
      expect(result.revision.structured_content.communicationContexts).toEqual(
        withEligibleFact
          ? ['Weekly team calls', 'Works with international clients.']
          : ['Weekly team calls'],
      );
      expect(result.changes.map((change) => change.initial_operation_id)).toEqual(
        withEligibleFact ? [op.id] : [],
      );
      expect(result.provenance.profile_provenance).toBe(
        withEligibleFact ? 'evidence_enriched' : 'tutor_only',
      );
      expect(result.provenance.profile_initial_enrichment_completed_at !== null).toBe(
        withEligibleFact,
      );
      expect(result.revision.structured_content.durableConstraints).toContain(
        'Avoid evening calls',
      );
      expect(result.revision.structured_content.teacherNotes).toBe('Use short examples.');
      expect(result.revision.structured_content.teacherNotes).not.toContain(
        '# Foundational Profile',
      );
      expect(result.revision.content).not.toContain('Original tutor-authored profile (verbatim)');
    },
  );

  it.each([
    { decision: 'suppressed', emptySeed: false },
    { decision: 'rejected', emptySeed: false },
    { decision: 'deferred', emptySeed: false },
    { decision: 'suppressed', emptySeed: true },
    { decision: 'rejected', emptySeed: true },
    { decision: 'deferred', emptySeed: true },
    { decision: 'represented', emptySeed: false },
  ] as const)(
    'filters $decision initial facts before publication (empty=$emptySeed)',
    async ({ decision, emptySeed }) => {
      const fixture = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      });
      const { createEmptyFoundationalProfile, renderFoundationalProfileContent } = await import(
        '../src/application/foundational-profile.js'
      );
      const { insertProfileRevision } = await import(
        '../src/domain/profile-revision-repository.js'
      );
      const { maintenanceFactKey } = await import(
        '../src/application/profile-maintenance-policy.js'
      );
      const { insertStudentProfileCandidate, updateStudentProfileCandidateReview } = await import(
        '../src/domain/student-profile-candidate-repository.js'
      );
      const seed = createEmptyFoundationalProfile();
      if (!emptySeed) seed.teacherNotes = 'Keep the tutor note.';
      if (decision === 'represented')
        seed.communicationContexts = ['WORKS  with international clients.'];
      const content = renderFoundationalProfileContent(seed);
      const seedRevision = await insertProfileRevision({
        studentId: fixture.studentId,
        expectedActiveRevisionId: (await getActiveProfileRevision(fixture.studentId))?.id ?? null,
        content,
        contentHash: createHash('sha256').update(content).digest('hex'),
        structuredContent: seed,
        source: 'create',
        status: 'active',
      });
      const repository = await import('../src/domain/assignment-session-repository.js');
      const confirmed = await confirmMixedSource(repository, fixture);
      const blockedFact = 'Works with international clients.';
      const allowedFact = 'Works in customer support.';
      const facts = [blockedFact, ...(decision === 'represented' ? [] : [allowedFact])].map(
        (fact) => ({
          fact,
          category: 'profession',
          authority: 'student_stated' as const,
          confidence: 'high' as const,
          reviewNeeded: false,
          evidence: [{ quote: fact, speakerRole: 'student' as const }],
        }),
      );
      const opId = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query(
          "UPDATE lesson_memory_entries SET status='ready',student_facts=$2::jsonb WHERE id=$1",
          [confirmed.lessonMemoryIntent?.entryId, JSON.stringify(facts)],
        );
        return (
          await client.query<{ id: string }>(
            'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id=$1',
            [fixture.sessionId],
          )
        ).rows[0]!.id;
      });
      const candidate =
        decision === 'rejected' || decision === 'deferred'
          ? await insertStudentProfileCandidate({
              studentId: fixture.studentId,
              targetSection: 'work_communication_context',
              candidateKey: 'work:clients',
              ...facts[0]!,
              sourceLessonMemoryIds: [confirmed.lessonMemoryIntent!.entryId],
            })
          : null;
      const { reconcileProfileInitialEnrichmentOperation } = await import(
        '../src/application/profile-initial-enrichment.js'
      );
      const { loadConfig } = await import('../src/config/env.js');
      const generated = {
        ...createEmptyFoundationalProfile(),
        communicationContexts: [blockedFact, allowedFact],
      };
      const generator = vi.fn(async () => {
        // The request is already reserved. A current tutor decision must win even
        // when the validated response was based on the earlier evidence.
        if (candidate && (decision === 'rejected' || decision === 'deferred'))
          await updateStudentProfileCandidateReview({
            studentId: fixture.studentId,
            candidateId: candidate.id,
            status: decision === 'rejected' ? 'rejected' : 'pending_review',
            reviewState: decision,
            reviewerId: fixture.userId,
          });
        if (decision === 'suppressed')
          await withPgClientSessionContext({ rlsBypass: true }, (client) =>
            client.query(
              "INSERT INTO student_profile_fact_suppressions(student_id,fact_key,reason) VALUES($1,$2,'tutor_removed')",
              [fixture.studentId, maintenanceFactKey('communicationContexts', blockedFact)],
            ),
          );
        return {
          structuredProfile: generated,
          rawOutput: {},
          rawText: '{}',
          provider: 'openai' as const,
          model: 'test-model',
        };
      });
      await reconcileProfileInitialEnrichmentOperation(opId, loadConfig(), generator);
      await reconcileProfileInitialEnrichmentOperation(opId, loadConfig(), generator);
      const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => ({
        op: (
          await client.query<{ state: string; validated_result: unknown }>(
            'SELECT state,validated_result FROM profile_initial_enrichment_operations WHERE id=$1',
            [opId],
          )
        ).rows[0]!,
        changes: (
          await client.query<{ added_value: string }>(
            'SELECT added_value FROM student_profile_maintenance_changes WHERE student_id=$1',
            [fixture.studentId],
          )
        ).rows,
        revision: (
          await client.query<{ id: string; structured_content: typeof seed }>(
            "SELECT id,structured_content FROM student_profile_revisions WHERE student_id=$1 AND status='active'",
            [fixture.studentId],
          )
        ).rows[0]!,
      }));
      expect(generator).toHaveBeenCalledTimes(1);
      expect(result.op.state).toBe('succeeded');
      expect(result.revision.structured_content.communicationContexts).toEqual(
        decision === 'represented' ? seed.communicationContexts : [allowedFact],
      );
      expect(result.changes.map((change) => change.added_value)).toEqual(
        decision === 'represented' ? [] : [allowedFact],
      );
      expect(result.revision.id === seedRevision.id).toBe(decision === 'represented');
      expect(result.revision.structured_content.teacherNotes).toBe(seed.teacherNotes);
    },
  );

  it('does not resubmit an ambiguous reserved provider call after duplicate delivery', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        confirmed.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const rows = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return rows.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let rejectProvider!: (reason: Error) => void;
    const provider = new Promise<never>((_resolve, reject) => {
      rejectProvider = reject;
    });
    const generate = vi.fn(async () => {
      enter();
      return provider;
    });
    const first = reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generate);
    await entered;
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generate);
    expect(generate).toHaveBeenCalledTimes(1);
    rejectProvider(new Error('provider timeout after submission'));
    await first;
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generate);
    expect(generate).toHaveBeenCalledTimes(1);
    const state = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query<{ state: string; submission_id: string }>(
        'SELECT state, submission_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      ),
    );
    expect(state.rows[0]?.state).toBe('uncertain');
    expect(state.rows[0]?.submission_id).toBeTruthy();
  });

  it('expires an unresolved reserved submission without making another provider call', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const result = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      await client.query(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'submitting', submission_id = $2,
           submission_reserved_at = NOW() - INTERVAL '16 minutes' WHERE id = $1`,
        [result.rows[0]!.id, randomUUID()],
      );
      await client.query('UPDATE transcripts SET content_hash = $2 WHERE id = $1', [
        fixture.transcriptId,
        'b'.repeat(64),
      ]);
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const generate = vi.fn();
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generate);
    const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query<{ state: string; failure_code: string }>(
        'SELECT state, failure_code FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      ),
    );
    expect(result.rows[0]).toEqual({
      state: 'uncertain',
      failure_code: 'submission_unresolved',
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it.each(['before', 'after'] as const)(
    'gives a lesson confirmed %s an unanswered call its own analysis and drops the late answer',
    async (order) => {
      const lesson = {
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      };
      const repository = await import('../src/domain/assignment-session-repository.js');
      const { reconcileProfileInitialEnrichmentOperation: reconcile } = await import(
        '../src/application/profile-initial-enrichment.js'
      );
      const { getAssignmentLearnerContext } = await import(
        '../src/application/assignment-learner-context.js'
      );
      const config = (await import('../src/config/env.js')).loadConfig();
      const answer = (goal: string) => ({
        structuredProfile: {
          schemaVersion: 'foundational_profile_v1' as const,
          overallLevel: 'B1',
          primaryGoals: [goal],
          communicationContexts: [],
          interestsAndUsefulThemes: [],
          stableStrengths: [],
          persistentChallenges: [],
          studyPreferences: [],
          durableConstraints: [],
          teacherNotes: null,
        },
        rawOutput: {},
        rawText: '{}',
        provider: 'openai' as const,
        model: 'test-model',
      });
      const first = await createInitialEnrichmentWithEvidence('ready');
      let answerLate!: () => void;
      const lateAnswer = new Promise<void>((resolve) => {
        answerLate = resolve;
      });
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const firstCall = vi.fn(async () => {
        enter();
        await lateAnswer;
        return answer('Late goal');
      });
      const running = reconcile(first.operationId, config, firstCall);
      await entered;
      const giveUp = async () => {
        await withPgClientSessionContext({ rlsBypass: true }, (client) =>
          client.query(
            `UPDATE profile_initial_enrichment_operations
             SET submission_reserved_at = NOW() - INTERVAL '16 minutes' WHERE id = $1`,
            [first.operationId],
          ),
        );
        await reconcile(first.operationId, config, firstCall);
      };
      const next = await createMixedSourceConfirmationFixture({
        ...lesson,
        learner: first.fixture,
      });
      const operations = async () =>
        (
          await withPgClientSessionContext({ rlsBypass: true }, (client) =>
            client.query<{
              id: string;
              assignment_session_id: string;
              state: string;
              failure_code: string | null;
              validated_result: unknown;
            }>(
              `SELECT id, assignment_session_id, state, failure_code, validated_result
               FROM profile_initial_enrichment_operations WHERE student_id = $1 ORDER BY created_at`,
              [first.fixture.studentId],
            ),
          )
        ).rows;

      if (order === 'after') await giveUp();
      const confirmed = await confirmMixedSource(repository, next);
      // A call that is really in flight keeps its place until it is given up.
      expect(await operations()).toHaveLength(order === 'before' ? 1 : 2);
      if (order === 'before') {
        await giveUp();
        await repository.reconcileDeferredInitialEnrichmentIntents();
      }
      const replaced = {
        id: first.operationId,
        state: 'superseded',
        failure_code: 'unresolved_source_replaced',
        validated_result: null,
      };
      expect(await operations()).toMatchObject([
        replaced,
        { assignment_session_id: next.sessionId, state: 'waiting_evidence' },
      ]);
      expect(await getAssignmentLearnerContext(next.userId, next.sessionId)).toMatchObject({
        state: 'preparing',
        warning: null,
      });

      answerLate();
      await running;
      await reconcile(first.operationId, config, firstCall);
      await repository.reconcileDeferredInitialEnrichmentIntents();
      expect(await operations()).toMatchObject([replaced, { state: 'waiting_evidence' }]);

      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(`UPDATE lesson_memory_entries SET status = 'ready' WHERE id = $1`, [
          confirmed.lessonMemoryIntent?.entryId,
        ]),
      );
      const nextCall = vi.fn(async () => answer('New goal'));
      await reconcile((await operations())[1]!.id, config, nextCall);
      expect(await operations()).toMatchObject([replaced, { state: 'succeeded' }]);
      expect(firstCall).toHaveBeenCalledTimes(1);
      expect(nextCall).toHaveBeenCalledTimes(1);
      const context = await getAssignmentLearnerContext(next.userId, next.sessionId);
      expect(context?.profile?.structuredContent).toMatchObject({ primaryGoals: ['New goal'] });
    },
  );

  it.each(['queued', 'uncertain', 'failed'] as const)(
    'never analyses an unanswered lesson again when it is edited while a later one is %s',
    async (laterState) => {
      const first = await createInitialEnrichmentWithEvidence('ready');
      const repository = await import('../src/domain/assignment-session-repository.js');
      const { getAssignmentLearnerContext } = await import(
        '../src/application/assignment-learner-context.js'
      );
      const run = (text: string, values: unknown[]) =>
        withPgClientSessionContext({ rlsBypass: true }, (client) => client.query(text, values));
      await run(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'uncertain', submission_id = $2, submission_reserved_at = NOW() WHERE id = $1`,
        [first.operationId, randomUUID()],
      );
      const later = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
        learner: first.fixture,
      });
      await confirmMixedSource(repository, later);
      await run(
        `UPDATE profile_initial_enrichment_operations SET state = $2
         WHERE assignment_session_id = $1`,
        [later.sessionId, laterState],
      );
      await run(
        `UPDATE transcripts SET working_version = 2, content_hash = $2,
           summary_json = jsonb_set(jsonb_set(summary_json,
             '{speakerRoleMapping,confirmedWorkingVersion}', '2'::jsonb),
             '{speakerRoleMapping,confirmedContentHash}', to_jsonb($2::text))
         WHERE id = $1`,
        [first.fixture.transcriptId, 'b'.repeat(64)],
      );
      const reopened = await confirmMixedSource(
        repository,
        { ...first.fixture, workingVersion: 2 },
        first.confirmed.session.revision,
      );
      await repository.reconcileDeferredInitialEnrichmentIntents();
      const operations = await run(
        `SELECT assignment_session_id, state FROM profile_initial_enrichment_operations
         WHERE student_id = $1 ORDER BY created_at`,
        [first.fixture.studentId],
      );
      expect(operations.rows).toEqual([
        { assignment_session_id: first.fixture.sessionId, state: 'superseded' },
        { assignment_session_id: later.sessionId, state: laterState },
      ]);
      // The reopened lesson says so and lets the tutor go on at once.
      expect(
        await getAssignmentLearnerContext(first.fixture.userId, first.fixture.sessionId),
      ).toMatchObject({
        state: 'failed',
        warning: 'enrichment_uncertain',
        confirmationAvailable: true,
      });
      await repository.confirmAssignmentSessionStepPersistence({
        id: first.fixture.sessionId,
        userId: first.fixture.userId,
        request: {
          step: 'context',
          expectedRevision: reopened.session.revision,
          teacherNotes: null,
          profileRevisionId: null,
          profileRevisionHash: null,
        },
      });
    },
  );

  it('still analyses the later lesson when the unanswered one was touched last', async () => {
    const first = await createInitialEnrichmentWithEvidence('ready');
    const repository = await import('../src/domain/assignment-session-repository.js');
    const later = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
      learner: first.fixture,
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'submitting', submission_id = $2, submission_reserved_at = NOW() WHERE id = $1`,
        [first.operationId, randomUUID()],
      ),
    );
    await confirmMixedSource(repository, later);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `UPDATE profile_initial_enrichment_operations SET state = 'uncertain' WHERE id = $1`,
        [first.operationId],
      );
      await client.query('UPDATE assignment_sessions SET updated_at = NOW() WHERE id = $1', [
        first.fixture.sessionId,
      ]);
    });
    await repository.reconcileDeferredInitialEnrichmentIntents();
    const operations = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT assignment_session_id, state FROM profile_initial_enrichment_operations
         WHERE student_id = $1 ORDER BY created_at`,
        [first.fixture.studentId],
      ),
    );
    expect(operations.rows).toEqual([
      { assignment_session_id: first.fixture.sessionId, state: 'superseded' },
      { assignment_session_id: later.sessionId, state: 'waiting_evidence' },
    ]);
  });

  it.each(['automatic addition', 'tutor edit'] as const)(
    'completes a partly filled profile unless the profile changed by a tutor (%s)',
    async (change) => {
      const fixture = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      });
      const { createEmptyFoundationalProfile, renderFoundationalProfileContent } = await import(
        '../src/application/foundational-profile.js'
      );
      const { insertProfileRevision } = await import(
        '../src/domain/profile-revision-repository.js'
      );
      const save = async (
        profile: ReturnType<typeof createEmptyFoundationalProfile>,
        source: 'update' | 'automatic_maintenance' = 'update',
      ) => {
        const content = renderFoundationalProfileContent(profile);
        return insertProfileRevision({
          studentId: fixture.studentId,
          expectedActiveRevisionId: (await getActiveProfileRevision(fixture.studentId))?.id ?? null,
          content,
          contentHash: createHash('sha256').update(content).digest('hex'),
          structuredContent: profile,
          source,
          status: 'active',
        });
      };
      const typed = {
        ...createEmptyFoundationalProfile(),
        overallLevel: 'B2',
        primaryGoals: ['Pass IELTS with 7'],
      };
      await save({ ...typed, persistentChallenges: ['Articles'] });
      await save(typed);
      const repository = await import('../src/domain/assignment-session-repository.js');
      const confirmed = await confirmMixedSource(repository, fixture);
      const exactFact = 'Works in customer support.';
      const operationId = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query(
          "UPDATE lesson_memory_entries SET status='ready',student_facts=$2::jsonb WHERE id=$1",
          [
            confirmed.lessonMemoryIntent?.entryId,
            JSON.stringify([
              {
                fact: exactFact,
                category: 'profession',
                authority: 'student_stated',
                confidence: 'high',
                reviewNeeded: false,
                evidence: [{ quote: 'I work in support.', speakerRole: 'student' }],
              },
            ]),
          ],
        );
        return (
          await client.query<{ id: string }>(
            'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id=$1',
            [fixture.sessionId],
          )
        ).rows[0]!.id;
      });
      const { reconcileProfileInitialEnrichmentOperation } = await import(
        '../src/application/profile-initial-enrichment.js'
      );
      const { loadConfig } = await import('../src/config/env.js');
      const generate = vi.fn(async () => {
        // Something else writes the profile while the model is answering.
        await (change === 'tutor edit'
          ? save({ ...typed, primaryGoals: ['Speak at work'] })
          : save({ ...typed, communicationContexts: [exactFact] }, 'automatic_maintenance'));
        return {
          structuredProfile: {
            ...createEmptyFoundationalProfile(),
            overallLevel: 'B1',
            primaryGoals: ['No longer needs an exam'],
            communicationContexts: ['Customer support work'],
            persistentChallenges: ['articles', 'Past simple'],
            teacherNotes: 'Calm speaker.',
          },
          rawOutput: {},
          rawText: '{}',
          provider: 'openai' as const,
          model: 'test-model',
        };
      });
      await reconcileProfileInitialEnrichmentOperation(operationId, loadConfig(), generate);
      expect(generate).toHaveBeenCalledTimes(1);
      const active = await getActiveProfileRevision(fixture.studentId);
      expect(active?.structuredContent).toEqual(
        change === 'tutor edit'
          ? { ...typed, primaryGoals: ['Speak at work'] }
          : {
              ...typed,
              communicationContexts: [exactFact],
              // "Articles" was removed by the tutor before the lesson.
              persistentChallenges: ['Past simple'],
              teacherNotes: 'Calm speaker.',
            },
      );
    },
  );

  it('does not analyse the same lesson again after an unanswered call', async () => {
    const { fixture, confirmed, operationId } = await createInitialEnrichmentWithEvidence('ready');
    const repository = await import('../src/domain/assignment-session-repository.js');
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `UPDATE profile_initial_enrichment_operations SET state = 'uncertain' WHERE id = $1`,
        [operationId],
      );
      await client.query(
        `UPDATE transcripts SET working_version = 2, content_hash = $2,
           summary_json = jsonb_set(jsonb_set(summary_json,
             '{speakerRoleMapping,confirmedWorkingVersion}', '2'::jsonb),
             '{speakerRoleMapping,confirmedContentHash}', to_jsonb($2::text))
         WHERE id = $1`,
        [fixture.transcriptId, 'b'.repeat(64)],
      );
    });
    await confirmMixedSource(
      repository,
      { ...fixture, workingVersion: 2 },
      confirmed.session.revision,
    );
    await repository.reconcileDeferredInitialEnrichmentIntents();
    const rows = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        'SELECT id, state FROM profile_initial_enrichment_operations WHERE student_id = $1',
        [fixture.studentId],
      ),
    );
    expect(rows.rows).toEqual([{ id: operationId, state: 'uncertain' }]);
  });

  it('lets the tutor go on without an analysis that never comes, and still takes it once', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const { getAssignmentLearnerContext } = await import(
      '../src/application/assignment-learner-context.js'
    );
    const source = await confirmMixedSource(repository, fixture);
    const learnerContext = () => getAssignmentLearnerContext(fixture.userId, fixture.sessionId);
    const continueWith = (
      expectedRevision: number,
      teacherNotes: string,
      choice: { continueWithoutAnalysis?: true } = {},
    ) =>
      repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'context',
          expectedRevision,
          teacherNotes,
          profileRevisionId: null,
          profileRevisionHash: null,
          ...choice,
        },
      });
    expect(await learnerContext()).toMatchObject({
      confirmationAvailable: false,
      analysisOverdue: false,
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE profile_initial_enrichment_operations
         SET created_at = NOW() - INTERVAL '3 minutes' WHERE assignment_session_id = $1`,
        [fixture.sessionId],
      ),
    );
    expect(await learnerContext()).toMatchObject({
      confirmationAvailable: false,
      analysisOverdue: true,
    });
    await expect(continueWith(source.session.revision, 'First')).rejects.toMatchObject({
      code: 'ASSIGNMENT_STEP_PROFILE_PREPARING',
    });
    const chosen = await continueWith(source.session.revision, 'First', {
      continueWithoutAnalysis: true,
    });
    expect(await learnerContext()).toMatchObject({
      state: 'preparing',
      confirmationAvailable: true,
    });
    const changed = await continueWith(chosen.session.revision, 'Second');
    expect(changed.session.confirmed.context).toMatchObject({
      teacherNotes: 'Second',
      profileRevisionId: null,
    });

    const operation = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(`UPDATE lesson_memory_entries SET status = 'ready' WHERE id = $1`, [
        source.lessonMemoryIntent?.entryId,
      ]);
      const rows = await client.query<{ id: string; state: string }>(
        'SELECT id, state FROM profile_initial_enrichment_operations WHERE student_id = $1',
        [fixture.studentId],
      );
      expect(rows.rows).toMatchObject([{ state: 'waiting_evidence' }]);
      return rows.rows[0]!;
    });
    const { reconcileProfileInitialEnrichmentOperation: reconcile } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const config = (await import('../src/config/env.js')).loadConfig();
    const generate = vi.fn(async () => ({
      structuredProfile: {
        schemaVersion: 'foundational_profile_v1' as const,
        overallLevel: 'B1',
        primaryGoals: ['Goal that came late'],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
      rawOutput: {},
      rawText: '{}',
      provider: 'openai' as const,
      model: 'test-model',
    }));
    await reconcile(operation.id, config, generate);
    await reconcile(operation.id, config, generate);
    expect(generate).toHaveBeenCalledTimes(1);
    const late = await learnerContext();
    expect(late).toMatchObject({ state: 'completed', pinned: { revisionId: null } });
    expect(late?.profile?.structuredContent).toMatchObject({
      primaryGoals: ['Goal that came late'],
    });
    const session = await repository.getAssignmentSessionByIdForUser(
      fixture.sessionId,
      fixture.userId,
    );
    expect(session?.confirmed.context).toEqual(changed.session.confirmed.context);
  });

  it('blocks Context while preparing, then pins and replays the enriched revision', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmedSource = await confirmMixedSource(repository, fixture);
    await expect(
      repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'context',
          expectedRevision: confirmedSource.session.revision,
          teacherNotes: 'Practice introductions',

          profileRevisionId: null,
          profileRevisionHash: null,
        },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_STEP_PROFILE_PREPARING' });
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        confirmedSource.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const result = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), async () => ({
      structuredProfile: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: 'B1',
        primaryGoals: ['Generated goal'],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
      rawOutput: {},
      rawText: '{}',
      provider: 'openai',
      model: 'test-model',
    }));
    const active = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const result = await client.query<{
        student_id: string;
        active_revision_id: string;
        content_hash: string;
      }>(
        `SELECT r.student_id, r.id AS active_revision_id, r.content_hash FROM student_profile_revisions r WHERE r.student_id = $1 AND r.status = 'active'`,
        [fixture.studentId],
      );
      return result.rows[0]!;
    });
    const request = {
      step: 'context' as const,
      expectedRevision: confirmedSource.session.revision,
      teacherNotes: 'Practice introductions',
      profileRevisionId: active.active_revision_id,
      profileRevisionHash: active.content_hash,
    };
    const confirmedContext = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request,
    });
    const replay = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request,
    });
    expect(replay.session.confirmed.context).toEqual(confirmedContext.session.confirmed.context);
    expect(replay.session.revision).toBe(confirmedContext.session.revision);
    // Historical snapshots retain metadata that new context requests do not own.
    for (const legacyProfileId of [null, 'legacy.md']) {
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE assignment_sessions SET confirmed_snapshot=jsonb_set(confirmed_snapshot,'{context,profileId}',$2::jsonb) WHERE id=$1`,
          [fixture.sessionId, JSON.stringify(legacyProfileId)],
        ),
      );
      const historicalReplay = await repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request,
      });
      expect(historicalReplay.session.revision).toBe(confirmedContext.session.revision);
      expect(historicalReplay.session.confirmed.context?.profileId).toBe(legacyProfileId);
    }
  });

  it.each(['failed', 'uncertain'] as const)(
    'allows all-null Context fallback after %s onboarding',
    async (state) => {
      const fixture = await createMixedSourceConfirmationFixture({
        workingVersion: 1,
        contentHash: 'a'.repeat(64),
        mappingWorkingVersion: 1,
        mappingContentHash: 'a'.repeat(64),
      });
      const repository = await import('../src/domain/assignment-session-repository.js');
      const source = await confirmMixedSource(repository, fixture);
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `UPDATE profile_initial_enrichment_operations SET state = $2,
           failure_code = 'controlled_failure' WHERE assignment_session_id = $1`,
          [fixture.sessionId, state],
        ),
      );
      const { getAssignmentLearnerContext } = await import(
        '../src/application/assignment-learner-context.js'
      );
      const projection = await getAssignmentLearnerContext(fixture.userId, fixture.sessionId);
      expect(projection?.confirmationAvailable).toBe(true);
      expect(projection?.state).toBe('failed');
      const confirmed = await repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'context',
          expectedRevision: source.session.revision,
          teacherNotes: 'Continue with tutor guidance',

          profileRevisionId: null,
          profileRevisionHash: null,
        },
      });
      expect(confirmed.session.confirmed.context?.teacherNotes).toBe(
        'Continue with tutor guidance',
      );
    },
  );

  it('preserves a tutor revision activated while generation is in flight', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        confirmed.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const result = await client.query<{ id: string; student_id: string }>(
        'SELECT id, student_id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let resolveProvider!: (value: any) => void;
    const provider = new Promise<any>((resolve) => {
      resolveProvider = resolve;
    });
    const first = reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), async () => {
      enter();
      return provider;
    });
    await entered;
    const { insertProfileRevision } = await import('../src/domain/profile-revision-repository.js');
    const tutor = await insertProfileRevision({
      expectedActiveRevisionId: (await getActiveProfileRevision(op.student_id))?.id ?? null,
      studentId: op.student_id,
      content: '# Tutor edit',
      contentHash: 'b'.repeat(64),
      source: 'update',
      status: 'active',
    });
    resolveProvider({
      structuredProfile: {
        schemaVersion: 'foundational_profile_v1',
        overallLevel: 'B1',
        primaryGoals: ['Generated goal'],
        communicationContexts: [],
        interestsAndUsefulThemes: [],
        stableStrengths: [],
        persistentChallenges: [],
        studyPreferences: [],
        durableConstraints: [],
        teacherNotes: null,
      },
    });
    await first;
    const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operation = await client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      );
      const profile = await client.query<{ active_revision_id: string; provenance: string }>(
        `SELECT r.id AS active_revision_id, s.profile_provenance AS provenance FROM students s LEFT JOIN student_profile_revisions r ON r.student_id = s.id AND r.status = 'active' WHERE s.id = $1`,
        [op.student_id],
      );
      return { operation: operation.rows[0], profile: profile.rows[0] };
    });
    expect(result.operation?.state).toBe('superseded');
    expect(result.profile).toEqual({ active_revision_id: tutor.id, provenance: 'tutor_only' });
  });

  it('rolls back active revision deprecation when insertion fails', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    const studentId = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const result = await client.query<{ student_id: string }>(
        'SELECT student_id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return result.rows[0]!.student_id;
    });
    const { insertProfileRevision } = await import('../src/domain/profile-revision-repository.js');
    const original = await insertProfileRevision({
      expectedActiveRevisionId: (await getActiveProfileRevision(studentId))?.id ?? null,
      studentId,
      content: '# Tutor seed',
      contentHash: 'b'.repeat(64),
      source: 'create',
      status: 'active',
    });
    await expect(
      insertProfileRevision({
        expectedActiveRevisionId: (await getActiveProfileRevision(studentId))?.id ?? null,
        id: original.id,
        studentId,
        content: '# Conflicting revision',
        contentHash: 'c'.repeat(64),
        source: 'update',
        status: 'active',
      }),
    ).rejects.toBeTruthy();
    const rows = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const profile = await client.query<{ active_revision_id: string }>(
        `SELECT id AS active_revision_id FROM student_profile_revisions WHERE student_id = $1 AND status = 'active'`,
        [studentId],
      );
      const revisions = await client.query<{ id: string; status: string }>(
        'SELECT id, status FROM student_profile_revisions WHERE student_id = $1',
        [studentId],
      );
      return { profile: profile.rows[0], revisions: revisions.rows };
    });
    expect(rows.profile?.active_revision_id).toBe(original.id);
    expect(rows.revisions).toEqual([{ id: original.id, status: 'active' }]);
  });

  it('recovers a lost Source onboarding intent without creating a second operation', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        'DELETE FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
    });
    await repository.reconcileDeferredInitialEnrichmentIntents();
    await repository.reconcileDeferredInitialEnrichmentIntents();
    const operations = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      ),
    );
    expect(operations.rows).toEqual([{ state: 'waiting_evidence' }]);
  });

  it('reconciles stable queue delivery and terminalizes exhausted lesson evidence without starving ready work', async () => {
    const repository = await import('../src/domain/assignment-session-repository.js');
    const stale = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    await confirmMixedSource(repository, stale);
    const ready = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'b'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'b'.repeat(64),
    });
    const readyConfirmation = await confirmMixedSource(repository, ready);
    const ids = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `UPDATE profile_initial_enrichment_operations
         SET created_at = NOW() - INTERVAL '25 hours' WHERE assignment_session_id = $1`,
        [stale.sessionId],
      );
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        readyConfirmation.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const result = await client.query<{ id: string; assignment_session_id: string }>(
        `SELECT id, assignment_session_id FROM profile_initial_enrichment_operations
         WHERE assignment_session_id = ANY($1::uuid[])`,
        [[stale.sessionId, ready.sessionId]],
      );
      return result.rows;
    });
    const staleId = ids.find((row) => row.assignment_session_id === stale.sessionId)!.id;
    const readyId = ids.find((row) => row.assignment_session_id === ready.sessionId)!.id;
    const { enqueuePendingProfileInitialEnrichments, initialEnrichmentJobId } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const delivered: Array<{ operationId: string; jobId: string }> = [];
    let dropReadyOnce = true;
    const queue = {
      reconcile: vi.fn(async (payload: { operationId: string }, options: { jobId?: string }) => {
        if (payload.operationId === readyId && dropReadyOnce) {
          dropReadyOnce = false;
          throw new Error('queue temporarily unavailable');
        }
        delivered.push({ operationId: payload.operationId, jobId: options.jobId! });
      }),
    };
    await enqueuePendingProfileInitialEnrichments(queue as never);
    await enqueuePendingProfileInitialEnrichments(queue as never);
    expect(queue.reconcile.mock.calls[0]?.[0]).toMatchObject({ operationId: readyId });
    expect(delivered).toContainEqual({
      operationId: readyId,
      jobId: initialEnrichmentJobId(readyId),
    });
    expect(delivered).toContainEqual({
      operationId: staleId,
      jobId: initialEnrichmentJobId(staleId),
    });
    const { processStudentMemoryJob } = await import(
      '../src/application/process-student-memory-job.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    await processStudentMemoryJob({
      config: loadConfig(),
      payload: { kind: 'profile-initial-enrichment', operationId: staleId },
    });
    await processStudentMemoryJob({
      config: loadConfig(),
      payload: { kind: 'profile-initial-enrichment', operationId: staleId },
    });
    const terminal = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; failure_code: string }>(
        'SELECT state, failure_code FROM profile_initial_enrichment_operations WHERE id = $1',
        [staleId],
      ),
    );
    expect(terminal.rows[0]).toEqual({
      state: 'failed',
      failure_code: 'lesson_evidence_timeout',
    });
  });

  it('rechecks active revision after waiting for a concurrent tutor edit', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const source = await confirmMixedSource(repository, fixture);
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE profile_initial_enrichment_operations SET state='failed',failure_code='controlled_failure' WHERE assignment_session_id=$1`,
        [fixture.sessionId],
      ),
    );
    const { insertProfileRevision, getActiveProfileRevision } = await import(
      '../src/domain/profile-revision-repository.js'
    );
    const original = await insertProfileRevision({
      expectedActiveRevisionId: (await getActiveProfileRevision(fixture.studentId))?.id ?? null,
      studentId: fixture.studentId,
      content: 'Original',
      contentHash: 'b'.repeat(64),
      source: 'create',
      status: 'active',
    });
    const next = randomUUID();
    let confirmation!: Promise<{ code?: string }>;
    await withPgClientSessionContext({ rlsBypass: true }, async (writer) => {
      const pid = (await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await writer.query('SELECT id FROM students WHERE id=$1 FOR UPDATE', [fixture.studentId]);
      await writer.query(
        `UPDATE student_profile_revisions SET status='deprecated',deprecated_at=NOW() WHERE id=$1`,
        [original.id],
      );
      await writer.query(
        `INSERT INTO student_profile_revisions (id,student_id,content,content_hash,source,status,version_number,version_label,activated_at) VALUES ($1,$2,'Concurrent tutor edit',repeat('c',64),'update','active',2,'v2',NOW())`,
        [next, fixture.studentId],
      );
      confirmation = repository
        .confirmAssignmentSessionStepPersistence({
          id: fixture.sessionId,
          userId: fixture.userId,
          request: {
            step: 'context',
            expectedRevision: source.session.revision,
            teacherNotes: null,
            profileRevisionId: original.id,
            profileRevisionHash: original.contentHash,
          },
        })
        .then(
          () => ({ code: 'accepted_stale_revision' }),
          (error: { code?: string }) => error,
        );
      let blocked = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        await writer.query('SELECT pg_stat_clear_snapshot()');
        const result = await writer.query<{ blocked: boolean }>(
          `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS blocked`,
          [pid],
        );
        if (result.rows[0]?.blocked) {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(blocked).toBe(true);
    });
    expect(await confirmation).toMatchObject({ code: 'ASSIGNMENT_STEP_PROFILE_STALE' });
    expect((await getActiveProfileRevision(fixture.studentId))?.id).toBe(next);
  });

  it('supersedes waiting evidence after a tutor edit and unlocks Context', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const source = await confirmMixedSource(repository, fixture);
    const operation = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const row = await client.query<{ id: string; student_id: string }>(
        'SELECT id, student_id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return row.rows[0]!;
    });
    const { insertProfileRevision } = await import('../src/domain/profile-revision-repository.js');
    const tutor = await insertProfileRevision({
      expectedActiveRevisionId: (await getActiveProfileRevision(operation.student_id))?.id ?? null,
      studentId: operation.student_id,
      content: '# Tutor correction while lesson evidence is pending',
      contentHash: 'b'.repeat(64),
      source: 'update',
      status: 'active',
    });
    const { enqueuePendingProfileInitialEnrichments } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const queue = { reconcile: vi.fn().mockResolvedValue(undefined) };
    await enqueuePendingProfileInitialEnrichments(queue as never);
    expect(queue.reconcile).toHaveBeenCalledWith(
      { kind: 'profile-initial-enrichment', operationId: operation.id },
      expect.anything(),
    );
    const { processStudentMemoryJob } = await import(
      '../src/application/process-student-memory-job.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    await processStudentMemoryJob({
      config: loadConfig(),
      payload: { kind: 'profile-initial-enrichment', operationId: operation.id },
    });
    const state = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE id = $1',
        [operation.id],
      ),
    );
    expect(state.rows[0]?.state).toBe('superseded');
    const { getAssignmentLearnerContext } = await import(
      '../src/application/assignment-learner-context.js'
    );
    const context = await getAssignmentLearnerContext(fixture.userId, fixture.sessionId);
    expect(context?.confirmationAvailable).toBe(true);
    expect(context?.profile?.revisionId).toBe(tutor.id);
    const confirmed = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'context',
        expectedRevision: source.session.revision,
        teacherNotes: 'Tutor correction is authoritative',
        profileRevisionId: tutor.id,
        profileRevisionHash: tutor.contentHash,
      },
    });
    expect(confirmed.session.confirmed.context?.profileRevisionId).toBe(tutor.id);
  });

  it('holds Context through a source replacement until deferred onboarding intent exists', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const original = await confirmMixedSource(repository, fixture);
    const oldId = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const row = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      await client.query(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'submitting', submission_id = $2, submission_reserved_at = NOW()
         WHERE id = $1`,
        [row.rows[0]!.id, randomUUID()],
      );
      await client.query(
        `UPDATE transcripts SET working_version = 2, content_hash = $2,
           summary_json = jsonb_set(jsonb_set(summary_json,
             '{speakerRoleMapping,confirmedWorkingVersion}', '2'::jsonb),
             '{speakerRoleMapping,confirmedContentHash}', to_jsonb($2::text))
         WHERE id = $1`,
        [fixture.transcriptId, 'b'.repeat(64)],
      );
      return row.rows[0]!.id;
    });
    const replacement = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'source',
        expectedRevision: original.session.revision,
        lessonId: null,
        recordingId: fixture.recordingId,
        transcriptId: fixture.transcriptId,
        transcriptWorkingVersion: 2,
      },
      lessonMemory: {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
    });
    const { getAssignmentLearnerContext } = await import(
      '../src/application/assignment-learner-context.js'
    );
    const assertPreparing = async () => {
      const context = await getAssignmentLearnerContext(fixture.userId, fixture.sessionId);
      expect(context?.state).toBe('preparing');
      expect(context?.confirmationAvailable).toBe(false);
      await expect(
        repository.confirmAssignmentSessionStepPersistence({
          id: fixture.sessionId,
          userId: fixture.userId,
          request: {
            step: 'context',
            expectedRevision: replacement.session.revision,
            teacherNotes: 'Wait for current source',

            profileRevisionId: null,
            profileRevisionHash: null,
          },
        }),
      ).rejects.toMatchObject({ code: 'ASSIGNMENT_STEP_PROFILE_PREPARING' });
    };
    await assertPreparing();
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE profile_initial_enrichment_operations SET state = 'superseded'
         WHERE id = $1`,
        [oldId],
      ),
    );
    await assertPreparing();
    await repository.reconcileDeferredInitialEnrichmentIntents();
    const rows = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; transcript_hash: string }>(
        `SELECT state, transcript_hash FROM profile_initial_enrichment_operations
         WHERE assignment_session_id = $1 ORDER BY created_at`,
        [fixture.sessionId],
      ),
    );
    expect(rows.rows).toContainEqual({
      state: 'waiting_evidence',
      transcript_hash: 'b'.repeat(64),
    });
    await assertPreparing();
  });

  it('fails onboarding when exact lesson-memory generation has terminally failed', async () => {
    const { operationId } = await createInitialEnrichmentWithEvidence('failed');
    const { enqueuePendingProfileInitialEnrichments } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const queue = { reconcile: vi.fn().mockResolvedValue(undefined) };
    await enqueuePendingProfileInitialEnrichments(queue as never);
    expect(queue.reconcile).toHaveBeenCalledWith(
      { kind: 'profile-initial-enrichment', operationId },
      expect.objectContaining({ jobId: `profile-initial-enrichment-${operationId}` }),
    );
    const { processStudentMemoryJob } = await import(
      '../src/application/process-student-memory-job.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    await processStudentMemoryJob({
      config: loadConfig(),
      payload: { kind: 'profile-initial-enrichment', operationId },
    });
    const result = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; failure_code: string }>(
        'SELECT state, failure_code FROM profile_initial_enrichment_operations WHERE id = $1',
        [operationId],
      ),
    );
    expect(result.rows[0]).toEqual({
      state: 'failed',
      failure_code: 'lesson_evidence_failed',
    });
  });

  it('defers before execution through pacing and releases the provider reservation', async () => {
    const { operationId } = await createInitialEnrichmentWithEvidence('ready');
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const { StudentMemoryPacingDeferredError } = await import(
      '../src/application/student-memory-generation-pacing.js'
    );
    const deferred = new StudentMemoryPacingDeferredError({
      reason: 'budget_rpm_minute',
      provider: 'openai',
      model: 'test-model',
      notBefore: new Date(Date.now() + 60_000),
      estimatedTokens: 100,
    });
    const generator = vi.fn();
    const pacer = { run: vi.fn().mockRejectedValue(deferred) };
    await expect(
      reconcileProfileInitialEnrichmentOperation(
        operationId,
        loadConfig(),
        generator,
        pacer as never,
      ),
    ).rejects.toBe(deferred);
    expect(pacer.run).toHaveBeenCalledWith(
      expect.objectContaining({
        workload: 'profile_initial_enrichment',
        recordUsage: false,
      }),
    );
    expect(generator).not.toHaveBeenCalled();
    const row = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; submission_id: string | null }>(
        'SELECT state, submission_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [operationId],
      ),
    );
    expect(row.rows[0]).toEqual({ state: 'queued', submission_id: null });
  });

  it.each([
    { provider: 'google_ai_studio', model: 'gemma-4-31b-it', claimed: false },
    { provider: 'openrouter', model: 'historical-openrouter', claimed: false },
    { provider: 'openai', model: 'gemma-4-31b-it', claimed: false },
    { provider: 'google_ai_studio', model: 'gemma-4-31b-it', claimed: true },
  ] as const)(
    'terminalizes frozen $provider/$model before reservation without overwriting a competing claim ($claimed)',
    async ({ provider, model, claimed }) => {
      const { operationId } = await createInitialEnrichmentWithEvidence('ready');
      const { loadConfig } = await import('../src/config/env.js');
      const { reconcileProfileInitialEnrichmentOperation } = await import(
        '../src/application/profile-initial-enrichment.js'
      );
      const { createStudentMemoryGenerationPacer } = await import(
        '../src/application/student-memory-generation-pacing.js'
      );
      const config = loadConfig();
      const generator = vi.fn();
      // Freeze a real evidence-derived input without dispatch, then model a pre-migration target.
      await reconcileProfileInitialEnrichmentOperation(operationId, config, generator, {
        run: vi.fn().mockResolvedValue({ skipped: true }),
      } as never);
      const frozen = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        const row = await client.query(
          'UPDATE profile_initial_enrichment_operations SET generation_provider=$2, generation_model=$3 WHERE id=$1 RETURNING generation_input',
          [operationId, provider, model],
        );
        return row.rows[0]!.generation_input;
      });
      const reserve = vi.fn();
      const recordActual = vi.fn();
      const fetch = vi.fn();
      vi.stubGlobal('fetch', fetch);
      const realPacer = createStudentMemoryGenerationPacer(config, {
        repository: { reserve, recordActual, getUsage: vi.fn() },
      });
      const submissionId = randomUUID();
      const pacer = claimed
        ? {
            run: async (args: Parameters<typeof realPacer.run>[0]) => {
              await withPgClientSessionContext({ rlsBypass: true }, (client) =>
                client.query(
                  "UPDATE profile_initial_enrichment_operations SET state='submitting', submission_id=$2, submission_reserved_at=NOW() WHERE id=$1",
                  [operationId, submissionId],
                ),
              );
              return realPacer.run(args);
            },
          }
        : realPacer;
      try {
        await reconcileProfileInitialEnrichmentOperation(
          operationId,
          config,
          generator,
          pacer as never,
        );
        const row = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
          client.query(
            'SELECT state, failure_code, submission_id, generation_provider, generation_model, generation_input FROM profile_initial_enrichment_operations WHERE id=$1',
            [operationId],
          ),
        );
        expect(row.rows[0]).toMatchObject({
          state: claimed ? 'submitting' : 'failed',
          ...(claimed ? {} : { failure_code: 'provider_rejected' }),
          submission_id: claimed ? submissionId : null,
          generation_provider: provider,
          generation_model: model,
          generation_input: frozen,
        });
        expect(generator).not.toHaveBeenCalled();
        expect(reserve).not.toHaveBeenCalled();
        expect(recordActual).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it('terminalizes a non-minute budget preflight without reserving provider submission', async () => {
    const { operationId } = await createInitialEnrichmentWithEvidence('ready');
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const { GenerationBudgetExceededError } = await import(
      '../src/application/generation-budget-guard.js'
    );
    const generator = vi.fn();
    const pacer = {
      run: vi.fn().mockRejectedValue(
        new GenerationBudgetExceededError({
          provider: 'openai',
          model: 'test-model',
          limitType: 'daily_requests',
          limit: 1,
          used: 1,
          window: 'day',
          message: 'daily budget exhausted',
        }),
      ),
    };
    await reconcileProfileInitialEnrichmentOperation(
      operationId,
      loadConfig(),
      generator,
      pacer as never,
    );
    const row = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; failure_code: string; submission_id: string | null }>(
        'SELECT state, failure_code, submission_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [operationId],
      ),
    );
    expect(row.rows[0]).toEqual({
      state: 'failed',
      failure_code: 'budget_unavailable',
      submission_id: null,
    });
    expect(generator).not.toHaveBeenCalled();
  });

  it.each([
    { status: 400, category: 'provider_contract_error', state: 'failed' },
    { status: 429, category: 'provider_rate_limit', state: 'queued' },
  ] as const)('classifies a definite provider $status rejection as $state', async (caseInfo) => {
    const { operationId } = await createInitialEnrichmentWithEvidence('ready');
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const { ProfileRevisionDraftingError } = await import(
      '../src/application/profile-revision-drafting.js'
    );
    const generator = vi.fn().mockRejectedValue(
      new ProfileRevisionDraftingError({
        category: caseInfo.category,
        provider: 'openai',
        model: 'test-model',
        message: 'definite rejection',
        rejectedBeforeExecution: true,
        providerStatus: caseInfo.status,
        ...(caseInfo.status === 429 ? { retryAfterMs: 120_000 } : {}),
      }),
    );
    const attempt = reconcileProfileInitialEnrichmentOperation(
      operationId,
      loadConfig(),
      generator,
    );
    if (caseInfo.status === 429) {
      const { StudentMemoryPacingDeferredError } = await import(
        '../src/application/student-memory-generation-pacing.js'
      );
      await expect(attempt).rejects.toMatchObject({
        name: StudentMemoryPacingDeferredError.name,
        retryAfterMs: 120_000,
        notBefore: expect.any(Date),
      });
    } else {
      await attempt;
    }
    const row = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ state: string; submission_id: string | null }>(
        'SELECT state, submission_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [operationId],
      ),
    );
    expect(row.rows[0]).toEqual({ state: caseInfo.state, submission_id: null });
    expect(generator).toHaveBeenCalledTimes(1);
  });

  it('does not recover a lost intent from a stale confirmed transcript', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        'DELETE FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      await client.query(
        'UPDATE transcripts SET working_version = working_version + 1 WHERE id = $1',
        [fixture.transcriptId],
      );
    });
    await repository.reconcileDeferredInitialEnrichmentIntents();
    const operations = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      ),
    );
    expect(operations.rows).toEqual([]);
  });

  it('replays the same confirmed source without restarting a terminal operation', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const first = await confirmMixedSource(repository, fixture);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `UPDATE profile_initial_enrichment_operations SET state = 'failed',
         failure_code = 'model_unavailable' WHERE assignment_session_id = $1`,
        [fixture.sessionId],
      );
    });
    await confirmMixedSource(repository, fixture, first.session.revision);
    const rows = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      ),
    );
    expect(rows.rows).toEqual([{ state: 'failed' }]);
  });

  it('discards a persisted result when canonical Source ownership has changed', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    const { renderFoundationalProfileContent } = await import(
      '../src/application/foundational-profile.js'
    );
    const profileResult = {
      schemaVersion: 'foundational_profile_v1' as const,
      overallLevel: 'B1',
      primaryGoals: ['Generated goal'],
      communicationContexts: [],
      interestsAndUsefulThemes: [],
      stableStrengths: [],
      persistentChallenges: [],
      studyPreferences: [],
      durableConstraints: [],
      teacherNotes: null,
    };
    const content = renderFoundationalProfileContent(profileResult);
    const { createHash } = await import('node:crypto');
    const resultHash = createHash('sha256').update(content, 'utf8').digest('hex');
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const result = await client.query<{ id: string; student_id: string }>(
        'SELECT id, student_id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      await client.query(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'result_ready', validated_result = $2::jsonb, result_hash = $3
         WHERE id = $1`,
        [result.rows[0]!.id, JSON.stringify(profileResult), resultHash],
      );
      await client.query(
        `UPDATE assignment_source_bindings SET binding_role = 'working'
         WHERE assignment_session_id = $1`,
        [fixture.sessionId],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig());
    const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operation = await client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      );
      const profile = await client.query<{ active_revision_id: string | null; provenance: string }>(
        `SELECT r.id AS active_revision_id, s.profile_provenance AS provenance FROM students s LEFT JOIN student_profile_revisions r ON r.student_id = s.id AND r.status = 'active' WHERE s.id = $1`,
        [op.student_id],
      );
      return { operation: operation.rows[0], profile: profile.rows[0] };
    });
    expect(result.operation?.state).toBe('superseded');
    expect(result.profile).toEqual({ active_revision_id: null, provenance: 'tutor_only' });
  });

  it('commits a persisted result after worker restart without provider regeneration', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await confirmMixedSource(repository, fixture);
    const { renderFoundationalProfileContent } = await import(
      '../src/application/foundational-profile.js'
    );
    const profileResult = {
      schemaVersion: 'foundational_profile_v1' as const,
      overallLevel: 'B1',
      primaryGoals: ['Generated goal'],
      communicationContexts: [],
      interestsAndUsefulThemes: [],
      stableStrengths: [],
      persistentChallenges: [],
      studyPreferences: [],
      durableConstraints: [],
      teacherNotes: null,
    };
    const { createHash } = await import('node:crypto');
    const resultHash = createHash('sha256')
      .update(renderFoundationalProfileContent(profileResult), 'utf8')
      .digest('hex');
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const result = await client.query<{ id: string; student_id: string }>(
        'SELECT id, student_id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      await client.query(
        `UPDATE profile_initial_enrichment_operations
         SET state = 'result_ready', validated_result = $2::jsonb, result_hash = $3
         WHERE id = $1`,
        [result.rows[0]!.id, JSON.stringify(profileResult), resultHash],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const generate = vi.fn();
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generate);
    expect(generate).not.toHaveBeenCalled();
    const result = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const operation = await client.query<{ state: string; result_revision_id: string }>(
        'SELECT state, result_revision_id FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      );
      const profile = await client.query<{ active_revision_id: string; provenance: string }>(
        `SELECT r.id AS active_revision_id, s.profile_provenance AS provenance FROM students s LEFT JOIN student_profile_revisions r ON r.student_id = s.id AND r.status = 'active' WHERE s.id = $1`,
        [op.student_id],
      );
      return { operation: operation.rows[0], profile: profile.rows[0] };
    });
    expect(result.operation?.state).toBe('succeeded');
    expect(result.profile).toEqual({
      active_revision_id: result.operation?.result_revision_id,
      provenance: 'evidence_enriched',
    });
  });

  it('keeps a validated provider result when post-response accounting fails', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const op = await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE lesson_memory_entries SET status = $2 WHERE id = $1', [
        confirmed.lessonMemoryIntent?.entryId,
        'ready',
      ]);
      const result = await client.query<{ id: string }>(
        'SELECT id FROM profile_initial_enrichment_operations WHERE assignment_session_id = $1',
        [fixture.sessionId],
      );
      return result.rows[0]!;
    });
    const { loadConfig } = await import('../src/config/env.js');
    const { reconcileProfileInitialEnrichmentOperation } = await import(
      '../src/application/profile-initial-enrichment.js'
    );
    const generator: typeof import('../src/application/profile-revision-drafting.js').generateProfileRevisionDraft =
      vi.fn(async ({ request }) => {
        await request.onValidatedResponse!({
          schemaVersion: 'foundational_profile_v1',
          overallLevel: 'B1',
          primaryGoals: ['Generated goal'],
          communicationContexts: [],
          interestsAndUsefulThemes: [],
          stableStrengths: [],
          persistentChallenges: [],
          studyPreferences: [],
          durableConstraints: [],
          teacherNotes: null,
        });
        throw new Error('budget usage database write failed');
      });
    const config = loadConfig();
    config.generation.targets.profile_revision_drafting = {
      provider: 'google_ai_studio',
      model: 'gemini-3-flash-preview',
    };
    await reconcileProfileInitialEnrichmentOperation(op.id, config, generator);
    await reconcileProfileInitialEnrichmentOperation(op.id, loadConfig(), generator);
    expect(generator).toHaveBeenCalledTimes(1);
    expect(generator).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          providerOverride: 'google_ai_studio',
          modelOverride: 'gemini-3-flash-preview',
        }),
      }),
    );
    const operation = await withPgClientSessionContext({ rlsBypass: true }, async (client) =>
      client.query<{ state: string }>(
        'SELECT state FROM profile_initial_enrichment_operations WHERE id = $1',
        [op.id],
      ),
    );
    expect(operation.rows[0]?.state).toBe('succeeded');
  });

  it('requires the first persisted row to contain a confirmed Student snapshot', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    await insertUserAndStudent(userId, studentId);

    const inserted = await insertStudentConfirmedSession({
      id: randomUUID(),
      userId,
      studentId,
    });

    expect(inserted.rows[0]).toEqual({
      revision: 1,
      confirmed_step: 'student',
      confirmed_snapshot: {
        student: { studentId },
        source: null,
        context: null,
        create: null,
      },
    });
  });

  it('idempotently confirms Student and CAS-updates recovery without stage or archive state', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const requestId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const { confirmStudentAssignmentSession, updateAssignmentSessionRecovery } = await import(
      '../src/domain/assignment-session-repository.js'
    );

    const created = await confirmStudentAssignmentSession({
      userId,
      requestId,
      studentId,
      lessonId: null,
    });
    const replayed = await confirmStudentAssignmentSession({
      userId,
      requestId,
      studentId,
      lessonId: null,
    });

    expect(replayed.id).toBe(created.id);
    expect(created).toMatchObject({
      revision: 1,
      confirmedStep: 'student',
      confirmed: { student: { studentId }, source: null, context: null, create: null },
    });
    expect(created).not.toHaveProperty('currentStage');
    expect(created).not.toHaveProperty('archivedAt');

    const updated = await updateAssignmentSessionRecovery({
      id: created.id,
      userId,
      expectedRevision: 1,
      patch: { teacherNotes: 'Recovered automatically' },
    });
    expect(updated).toMatchObject({ revision: 2, teacherNotes: 'Recovered automatically' });

    await expect(
      updateAssignmentSessionRecovery({
        id: created.id,
        userId,
        expectedRevision: 1,
        patch: { teacherNotes: 'Stale tab' },
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_SESSION_REVISION_CONFLICT',
      session: expect.objectContaining({ revision: 2, teacherNotes: 'Recovered automatically' }),
    });

    await expect(
      updateAssignmentSessionRecovery({
        id: created.id,
        userId,
        expectedRevision: 2,
        patch: { confirmedStep: 'share' } as never,
      }),
    ).rejects.toThrow('Assignment recovery field is not allowed');
  });

  it('returns the canonical unfinished assignment when source recovery collides', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const canonicalSessionId = randomUUID();
    const newerSessionId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    await insertStudentConfirmedSession({
      id: canonicalSessionId,
      userId,
      studentId,
      recordingId,
    });
    await insertStudentConfirmedSession({ id: newerSessionId, userId, studentId });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `INSERT INTO transcripts
           (id, recording_id, storage_uri, working_version, content_hash, stt_provider)
         VALUES ($1, $2, 'local://transcripts/canonical.txt', 1, $3, 'deepgram')`,
        [transcriptId, recordingId, 'a'.repeat(64)],
      ),
    );
    const {
      attachAssignmentSourceCandidate,
      getCanonicalAssignmentSessionBySourceRecording,
      updateAssignmentSessionRecovery,
    } = await import('../src/domain/assignment-session-repository.js');
    await attachAssignmentSourceCandidate({
      id: canonicalSessionId,
      userId,
      expectedRevision: 1,
      recordingId,
      transcriptId,
    });

    await expect(
      updateAssignmentSessionRecovery({
        id: newerSessionId,
        userId,
        expectedRevision: 1,
        patch: { recordingId, transcriptId },
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_SOURCE_ALREADY_OWNED',
      session: expect.objectContaining({ id: canonicalSessionId, recordingId }),
    });

    const losingRecordingId = randomUUID();
    const losingTranscriptId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (
           id, source, student_id, storage_uri, bytes, status,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint
         )
         SELECT $2, source, student_id, $3, bytes, status,
                source_identity_kind, source_fingerprint_scheme, source_fingerprint
         FROM recordings WHERE id = $1`,
        [recordingId, losingRecordingId, `local://recordings/${losingRecordingId}.mp3`],
      );
      await client.query(
        `INSERT INTO transcripts
           (id, recording_id, storage_uri, working_version, content_hash, stt_provider)
         VALUES ($1, $2, $3, 1, $4, 'deepgram')`,
        [
          losingTranscriptId,
          losingRecordingId,
          `local://transcripts/${losingTranscriptId}.txt`,
          'b'.repeat(64),
        ],
      );
    });

    await expect(
      attachAssignmentSourceCandidate({
        id: newerSessionId,
        userId,
        expectedRevision: 1,
        recordingId: losingRecordingId,
        transcriptId: losingTranscriptId,
      }),
    ).resolves.toMatchObject({
      outcome: 'existing_assignment_resumed',
      session: { id: canonicalSessionId },
    });
    const retired = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT audio_lifecycle, audio_deletion_requested_at
         FROM recordings WHERE id = $1`,
        [losingRecordingId],
      ),
    );
    expect(retired.rows[0]).toMatchObject({
      audio_lifecycle: 'pending',
      audio_deletion_requested_at: expect.any(Date),
    });
    await expect(
      getCanonicalAssignmentSessionBySourceRecording({
        userId,
        studentId,
        recordingId: losingRecordingId,
      }),
    ).resolves.toMatchObject({ id: canonicalSessionId });
  });

  it('rejects mixing source attachment with unrelated recovery fields', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const { confirmStudentAssignmentSession, updateAssignmentSessionRecovery } = await import(
      '../src/domain/assignment-session-repository.js'
    );
    const session = await confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: null,
    });

    await expect(
      updateAssignmentSessionRecovery({
        id: session.id,
        userId,
        expectedRevision: session.revision,
        patch: {
          recordingId,
          transcriptId,
          teacherNotes: 'must be a separate recovery write',
        },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_RECOVERY_LINEAGE_INVALID' });
  });

  it('keeps an unclassified historical source readable but rejects a new canonical claim', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const repository = await import('../src/domain/assignment-session-repository.js');
    const session = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: null,
    });
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (
           id, source, student_id, storage_uri, audio_lifecycle, bytes, status
         ) VALUES ($1, 'manual_transcript', $2, NULL, 'not_retained', 12, 'transcribed')`,
        [recordingId, studentId],
      );
      await client.query(
        `INSERT INTO transcripts (
           id, recording_id, storage_uri, working_version, content_hash, stt_provider,
           mode, model, language, fallback_used
         ) VALUES ($1, $2, $3, 1, $4, 'manual', 'timeline', 'manual', 'en', false)`,
        [transcriptId, recordingId, `local://transcripts/${transcriptId}.txt`, 'a'.repeat(64)],
      );
    });
    await expect(
      repository.getAssignmentSessionByIdForUser(session.id, userId),
    ).resolves.toMatchObject({
      id: session.id,
    });
    await expect(
      repository.attachAssignmentSourceCandidate({
        id: session.id,
        userId,
        expectedRevision: session.revision,
        recordingId,
        transcriptId,
      }),
    ).rejects.toMatchObject({ code: 'SOURCE_IDENTITY_REQUIRED' });
  });

  it('rejects Student request-id reuse with different recovery identity', async () => {
    const userId = randomUUID();
    const firstStudentId = randomUUID();
    const secondStudentId = randomUUID();
    const requestId = randomUUID();
    await insertUserAndStudent(userId, firstStudentId);
    await insertUserAndStudent(userId, secondStudentId);
    const { confirmStudentAssignmentSession } = await import(
      '../src/domain/assignment-session-repository.js'
    );

    await confirmStudentAssignmentSession({
      userId,
      requestId,
      studentId: firstStudentId,
      lessonId: null,
    });

    await expect(
      confirmStudentAssignmentSession({
        userId,
        requestId,
        studentId: secondStudentId,
        lessonId: null,
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_SESSION_REQUEST_CONFLICT' });
  });

  it('atomically reserves one Share job from clean confirmed lineage and replays by stable id', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const promptPackageId = randomUUID();
    const draftId = randomUUID();
    const sessionId = randomUUID();
    const requestId = randomUUID();
    const artifact = await storedAssignment();
    const draftUri = artifact.storageUri;
    await insertUserAndStudent(userId, studentId);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (
           id, source, student_id, storage_uri, bytes, status,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint
         ) VALUES ($1::uuid, 'upload', $2, 'local://recordings/a.opus', 1, 'transcribed',
           'audio', 'prepared-media-sha256-v1',
           replace(($1::uuid)::text, '-', '') || replace(($1::uuid)::text, '-', ''))`,
        [recordingId, studentId],
      );
      await client.query(
        `INSERT INTO transcripts
           (id, recording_id, storage_uri, working_version, content_hash, stt_provider,
            mode, model, language, fallback_used)
         VALUES ($1, $2, 'local://transcripts/a.txt', 1, $3, 'deepgram',
                 'timeline', 'nova-3', 'multi', false)`,
        [transcriptId, recordingId, 'a'.repeat(64)],
      );
      await client.query(
        `INSERT INTO prompt_packages
           (id, recording_id, transcript_id, student_id, template_version, storage_uri, request_envelope)
         VALUES ($1, $2, $3, $4, 'assignment_v1', 'local://prompts/a.txt', $5::jsonb)`,
        [
          promptPackageId,
          recordingId,
          transcriptId,
          studentId,
          JSON.stringify({
            ...promptPackageFixture().requestEnvelope,
            assignmentContext: {
              ...promptPackageFixture().requestEnvelope.assignmentContext,
              studentName: 'Alpha Tester',
            },
          }),
        ],
      );
      await client.query(
        `INSERT INTO drafts
           (id, prompt_package_id, student_id, storage_uri, working_version, content_hash, created_by, format)
         VALUES ($1, $2, $3, $4, 1, $5, $6, 'assignment_v1')`,
        [draftId, promptPackageId, studentId, draftUri, artifact.contentHash, userId],
      );
      await client.query(
        `INSERT INTO assignment_sessions
           (id, user_id, student_id, recording_id, transcript_id, prompt_package_id, draft_id,
            revision, confirmed_step, confirmed_snapshot, teacher_notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 4, 'create', $8::jsonb, 'dirty')`,
        [
          sessionId,
          userId,
          studentId,
          recordingId,
          transcriptId,
          promptPackageId,
          draftId,
          JSON.stringify({
            student: { studentId },
            source: {
              lessonId: null,
              recordingId,
              transcriptId,
              transcriptWorkingVersion: 1,
              transcriptStorageUri: 'local://transcripts/a.txt',
              transcriptHash: 'a'.repeat(64),
              sourceIdentityKind: 'audio',
              sourceFingerprintScheme: 'prepared-media-sha256-v1',
              sourceFingerprint: recordingId.replaceAll('-', '').repeat(2),
            },
            context: {
              teacherNotes: null,

              profileRevisionId: null,
              profileRevisionHash: null,
            },
            create: {
              artifact,
              promptPackageId,
              draftId,
              draftWorkingVersion: 1,
              draftStorageUri: draftUri,
              draftHash: artifact.contentHash,
            },
          }),
        ],
      );
      await client.query(
        `INSERT INTO assignment_source_bindings (
           id, workspace_id, user_id, student_id, assignment_session_id,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint,
           binding_role, recording_id, transcript_id
         )
         SELECT $1, s.workspace_id, $2, $3, $4, 'audio', 'prepared-media-sha256-v1',
                replace(($5::uuid)::text, '-', '') || replace(($5::uuid)::text, '-', ''),
                'confirmed', $5, $6
         FROM students s WHERE s.id = $3`,
        [randomUUID(), userId, studentId, sessionId, recordingId, transcriptId],
      );
    });
    const { completeAssignmentShare, publishAssignmentCorrectionJob, reserveAssignmentShare } =
      await import('../src/domain/assignment-session-repository.js');

    await expect(
      reserveAssignmentShare({
        sessionId,
        userId,
        expectedRevision: 4,
        requestId,
        jobConfig: { publishTarget: 'html', upload: 'auto' },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_SHARE_DIRTY_RECOVERY' });

    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query('UPDATE assignment_sessions SET teacher_notes = NULL WHERE id = $1', [
        sessionId,
      ]),
    );
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE transcripts SET storage_uri = 'local://transcripts/b.txt', working_version = 2,
         content_hash = $2 WHERE id = $1`,
        [transcriptId, 'c'.repeat(64)],
      ),
    );
    await expect(
      reserveAssignmentShare({
        sessionId,
        userId,
        expectedRevision: 4,
        requestId,
        jobConfig: { publishTarget: 'html', upload: 'auto' },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_SHARE_DIRTY_RECOVERY' });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE transcripts SET storage_uri = 'local://transcripts/a.txt', working_version = 1,
         content_hash = $2 WHERE id = $1`,
        [transcriptId, 'a'.repeat(64)],
      ),
    );
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE drafts SET storage_uri = 'local://drafts/content/' || $2 || '.json', working_version = 2,
         content_hash = $2 WHERE id = $1`,
        [draftId, 'd'.repeat(64)],
      ),
    );
    await expect(
      reserveAssignmentShare({
        sessionId,
        userId,
        expectedRevision: 4,
        requestId,
        jobConfig: { publishTarget: 'html', upload: 'auto' },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_SHARE_DIRTY_RECOVERY' });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE drafts SET storage_uri = $2, working_version = 1,
         content_hash = $3 WHERE id = $1`,
        [draftId, draftUri, artifact.contentHash],
      ),
    );
    const [first, second] = await Promise.all([
      reserveAssignmentShare({
        sessionId,
        userId,
        expectedRevision: 4,
        requestId,
        jobConfig: { publishTarget: 'html', upload: 'auto' },
      }),
      reserveAssignmentShare({
        sessionId,
        userId,
        expectedRevision: 4,
        requestId,
        jobConfig: { publishTarget: 'html', upload: 'auto' },
      }),
    ]);
    const reserved = first.created ? first : second;
    const replay = first.created ? second : first;

    expect(reserved).toMatchObject({
      created: true,
      session: { shareJobId: requestId, revision: 5, confirmedStep: 'create' },
      job: {
        id: requestId,
        assignmentArtifact: artifact,
        mdStorageUri: null,
        state: 'awaiting_approval',
      },
    });
    expect(replay).toMatchObject({ created: false, job: { id: requestId } });
    const {
      approveAssignmentShareJob,
      approveJob,
      updateAssignmentShareJobDraftLink,
      updateJobDraftLink,
    } = await import('../src/domain/job-repository.js');
    await expect(
      updateJobDraftLink({
        id: requestId,
        expectedState: 'awaiting_approval',
        draftId,
        mdStorageUri: 'local://drafts/operator-replacement.md',
      }),
    ).resolves.toBeNull();
    await expect(
      approveJob({
        id: requestId,
        expectedState: 'awaiting_approval',
        mdStorageUri: draftUri,
      }),
    ).resolves.toBeNull();
    await expect(
      updateAssignmentShareJobDraftLink({
        id: requestId,
        sessionId,
        userId,
        expectedState: 'awaiting_approval',
        draftId,
        mdStorageUri: draftUri,
      }),
    ).resolves.toMatchObject({ id: requestId, draftId, mdStorageUri: draftUri });
    await expect(
      approveAssignmentShareJob({
        id: requestId,
        sessionId,
        userId,
        expectedState: 'awaiting_approval',
        mdStorageUri: draftUri,
      }),
    ).resolves.toMatchObject({ id: requestId, state: 'queued' });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(`UPDATE jobs SET state = 'failed' WHERE id = $1`, [requestId]),
    );
    await expect(
      completeAssignmentShare({
        sessionId,
        userId,
        jobId: requestId,
        enqueueSatisfied: false,
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_SHARE_JOB_INTEGRITY_INVALID' });
    await expect(
      completeAssignmentShare({
        sessionId,
        userId,
        jobId: requestId,
        enqueueSatisfied: true,
      }),
    ).resolves.toMatchObject({ confirmedStep: 'share', revision: 6 });
    const jobs = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM jobs WHERE id = $1', [
        requestId,
      ]),
    );
    expect(jobs.rows[0]?.count).toBe('1');
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE jobs
         SET state = 'succeeded', html_url = 'https://example.test/share',
             manifest_path = 's3://manifests/share.json'
         WHERE id = $1`,
        [requestId],
      ),
    );

    for (const correctionFirst of [false, true]) {
      const correctionRequest = {
        artifact,
        requestId: randomUUID(),
        draftId,
        draftWorkingVersion: 1,
        draftHash: artifact.contentHash,
      };
      const shareReplay = () =>
        reserveAssignmentShare({
          sessionId,
          userId,
          expectedRevision: 6,
          requestId,
          jobConfig: { publishTarget: 'html', upload: 'auto' },
        });
      const correction = () =>
        publishAssignmentCorrectionJob({
          userId,
          publishedJobId: requestId,
          request: correctionRequest,
        });
      const [share, correctionChild] = correctionFirst
        ? await Promise.all([correction(), shareReplay()]).then(([child, replay]) => [
            replay,
            child,
          ])
        : await Promise.all([shareReplay(), correction()]);

      expect(share).toMatchObject({ created: false, job: { id: requestId } });
      expect(correctionChild).toMatchObject({
        created: true,
        job: { id: correctionRequest.requestId, sourceJobId: requestId, state: 'queued' },
      });
    }
  });

  const publishedAt = new Date('2026-10-04T10:00:00Z');
  async function publishedAssignment() {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const promptPackageId = randomUUID();
    const draftId = randomUUID();
    const parentId = randomUUID();
    const artifact = await storedAssignment(3);
    const draftHash = artifact.contentHash;
    const draftUri = artifact.storageUri;
    await insertUserAndStudent(userId, studentId);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status)
         VALUES ($1, 'upload', $2, 'local://recordings/a.opus', 1, 'transcribed')`,
        [recordingId, studentId],
      );
      await client.query(
        `INSERT INTO transcripts
           (id, recording_id, storage_uri, working_version, content_hash, stt_provider,
            mode, model, language, fallback_used)
         VALUES ($1, $2, 'local://transcripts/a.txt', 1, $3, 'deepgram',
                 'timeline', 'nova-3', 'multi', false)`,
        [transcriptId, recordingId, 'a'.repeat(64)],
      );
      await client.query(
        `INSERT INTO prompt_packages
           (id, recording_id, transcript_id, student_id, template_version, storage_uri, request_envelope)
         VALUES ($1, $2, $3, $4, 'assignment_v1', 'local://prompts/a.txt', $5::jsonb)`,
        [
          promptPackageId,
          recordingId,
          transcriptId,
          studentId,
          JSON.stringify({
            ...promptPackageFixture().requestEnvelope,
            assignmentContext: {
              ...promptPackageFixture().requestEnvelope.assignmentContext,
              studentName: 'Alpha Tester',
            },
          }),
        ],
      );
      await client.query(
        `INSERT INTO drafts
           (id, prompt_package_id, student_id, storage_uri, working_version, content_hash, created_by, format)
         VALUES ($1, $2, $3, $4, 3, $5, $6, 'assignment_v1')`,
        [draftId, promptPackageId, studentId, draftUri, draftHash, userId],
      );
      await client.query(
        `INSERT INTO jobs
           (id, state, md_storage_uri, recording_id, transcript_id, prompt_package_id, draft_id,
            student_id, user_id, preset, with_tts, upload, publish_target, assignment_artifact, assignment_renderer_version)
         VALUES ($1, 'running', $2, $3, $4, $5, $6, $7, $8, 'b1-default', true,
                 's3', 'html', $9::jsonb, 3)`,
        [
          parentId,
          draftUri,
          recordingId,
          transcriptId,
          promptPackageId,
          draftId,
          studentId,
          userId,
          JSON.stringify(artifact),
        ],
      );
      await client.query(
        `INSERT INTO assignment_sessions
           (id, user_id, student_id, recording_id, transcript_id, prompt_package_id, draft_id,
            revision, confirmed_step, confirmed_snapshot, share_job_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 6, 'share', $8::jsonb, $9)`,
        [
          randomUUID(),
          userId,
          studentId,
          recordingId,
          transcriptId,
          promptPackageId,
          draftId,
          JSON.stringify({
            student: { studentId },
            source: {
              lessonId: null,
              recordingId,
              transcriptId,
              transcriptWorkingVersion: 1,
              transcriptStorageUri: 'local://transcripts/a.txt',
              transcriptHash: 'a'.repeat(64),
            },
            context: {
              teacherNotes: null,

              profileRevisionId: null,
              profileRevisionHash: null,
            },
            create: {
              artifact,
              promptPackageId,
              draftId,
              draftWorkingVersion: 3,
              draftStorageUri: draftUri,
              draftHash,
            },
          }),
          parentId,
        ],
      );
    });
    const { updateJobStateAndResult } = await import('../src/domain/job-repository.js');
    await updateJobStateAndResult({
      id: parentId,
      expectedState: 'running',
      nextState: 'succeeded',
      htmlUrl: 'https://example.test/parent',
      manifestPath: 's3://manifests/parent.json',
      publishedContentHash: draftHash,
      finishedAt: publishedAt,
    });
    return { userId, studentId, parentId, draftId, artifact, draftHash };
  }

  async function homeworkPublicationFixture() {
    const { parentId, studentId, userId, draftId } = await publishedAssignment();
    const { publishAssignmentCorrectionJob } = await import(
      '../src/domain/assignment-session-repository.js'
    );
    const { updateDraftWorkingContent } = await import('../src/domain/draft-repository.js');
    const { updateJobStateAndResult } = await import('../src/domain/job-repository.js');
    const { createTranscriptionStorage } = await import(
      '../src/infrastructure/transcription-storage.js'
    );
    const { requestHomeworkMemoryGeneration } = await import(
      '../src/application/request-homework-memory-generation.js'
    );
    const { processHomeworkMemoryJob } = await import(
      '../src/application/process-homework-memory-job.js'
    );
    const { generateHomeworkMemoryFromSource } = await import(
      '../src/application/homework-memory-generation.js'
    );
    const { listHomeworkMemoryEntries } = await import(
      '../src/domain/homework-memory-repository.js'
    );
    const { loadConfig } = await import('../src/config/env.js');
    const config = loadConfig();
    const queue = vi.fn();
    const refresh = vi.fn();
    const extract = vi.fn();
    let version = 3;

    async function correct(publishedJobId: string, title?: string) {
      const assignment = assignmentFixture();
      assignment.metadata.student = 'Alpha Tester';
      if (title) assignment.metadata.title = title;
      const stored = await createTranscriptionStorage().putDraft({
        draftId,
        text: serializeAssignmentV1(assignment),
        format: 'assignment_v1',
      });
      const draft = await updateDraftWorkingContent({
        id: draftId,
        expectedWorkingVersion: version,
        storageUri: stored.uri,
        contentHash: stored.sha256,
      });
      version = draft.workingVersion!;
      const { draftArtifact } = await import('../src/application/assignment-artifact.js');
      const { job } = await publishAssignmentCorrectionJob({
        userId,
        publishedJobId,
        request: {
          requestId: randomUUID(),
          draftId,
          draftHash: stored.sha256,
          draftWorkingVersion: version,
          artifact: draftArtifact(draft),
        },
      });
      await updateJobStateAndResult({ id: job.id, expectedState: 'queued', nextState: 'running' });
      await updateJobStateAndResult({
        id: job.id,
        expectedState: 'running',
        nextState: 'succeeded',
        finishedAt: publishedAt,
        publishedContentHash: stored.sha256,
        htmlUrl: 'https://example.test/' + job.id,
      });
      return job.id;
    }

    function request(jobId: string) {
      return requestHomeworkMemoryGeneration({
        config,
        params: { jobId, studentId, publishKind: jobId === parentId ? 'initial' : 'correction' },
        overrides: { queue: { reconcile: queue } },
      });
    }
    function run(index: number, inFlight?: () => Promise<void>) {
      return processHomeworkMemoryJob({
        config,
        payload: queue.mock.calls[index]![0],
        overrides: {
          snapshots: { requestRefresh: refresh },
          pacer: { run: ({ execute }) => execute() },
          generator: (args) =>
            generateHomeworkMemoryFromSource({
              ...args,
              overrides: {
                extractor: async () => {
                  extract(args.request.source.jobId);
                  await inFlight?.();
                  return {
                    rawText: '',
                    rawOutput: {},
                    content: {
                      homeworkSummary: 'Demo',
                      topic: 'Demos',
                      grammarTargets: [],
                      vocabularyTargets: [],
                      reviewTargets: [],
                      taskList: [],
                      pronunciationFocus: [],
                      teacherFollowUpCues: [],
                      inputType: 'generate',
                      studyTextType: 'monologue',
                      communicativeOutcome: 'Explain a product',
                    },
                  };
                },
              },
            }),
        },
      });
    }
    const entries = () =>
      listHomeworkMemoryEntries({ assignmentLineageKey: parentId, limit: 20, offset: 0 });
    async function recover() {
      const { reconcileMemoryDelivery } = await import(
        '../src/application/reconcile-memory-delivery.js'
      );
      await reconcileMemoryDelivery({ config, queue: { reconcile: queue } });
    }
    return {
      parentId,
      studentId,
      correct,
      request,
      run,
      entries,
      queue,
      refresh,
      extract,
      recover,
    };
  }

  it.each(['initial', 'correction'] as const)(
    'recovers the committed %s publication after restart before memory admission',
    async (publishKind) => {
      const f = await homeworkPublicationFixture();
      const jobId =
        publishKind === 'initial' ? f.parentId : await f.correct(f.parentId, 'Correction B');
      const publications = () =>
        withPgClientSessionContext({ rlsBypass: true }, async (client) => {
          const result = await client.query(
            `SELECT id, state, html_url, manifest_path, publication_sequence, published_content_hash, updated_at
             FROM jobs WHERE student_id = $1 ORDER BY publication_sequence`,
            [f.studentId],
          );
          return result.rows;
        });
      const before = await publications();
      expect(before.at(-1)).toMatchObject({
        id: jobId,
        state: 'succeeded',
        publication_sequence: publishKind === 'initial' ? '1' : '2',
        html_url: 'https://example.test/' + (publishKind === 'initial' ? 'parent' : jobId),
      });
      expect(await f.entries()).toEqual([]);
      // Stop at the publication commit. No request callback, queue job or in-memory
      // job ID is passed from the publisher to the startup reconciler.
      await closePgPool();
      await f.recover();
      const [pending] = await f.entries();
      expect(pending).toMatchObject({ status: 'pending', jobId, generationNotes: { publishKind } });
      const handoffs = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query('SELECT 1 FROM homework_memory_handoffs WHERE assignment_lineage_key = $1', [
          f.parentId,
        ]),
      );
      expect(handoffs.rowCount).toBe(0);
      await f.recover();
      expect(f.queue).toHaveBeenCalledTimes(2);
      for (const [payload, options] of f.queue.mock.calls) {
        expect(payload).toMatchObject({
          jobId,
          pendingEntryId: pending!.id,
          studentId: f.studentId,
        });
        expect(options.jobId).toBe('homework-memory:' + pending!.id);
      }
      await f.run(0);
      await f.run(1);
      expect(f.extract).toHaveBeenCalledTimes(1);
      expect((await f.entries()).map((entry) => entry.status).sort()).toEqual([
        'ready',
        'superseded',
      ]);
      expect(await publications()).toEqual(before);
    },
  );

  it('rotates a failed handoff past a bounded page and retries it after restart', async () => {
    const { claimHomeworkMemoryHandoffs } = await import('../src/domain/memory-replay-delivery.js');
    const { reconcileMemoryDelivery } = await import(
      '../src/application/reconcile-memory-delivery.js'
    );
    const blocked = await homeworkPublicationFixture();
    const missing = await blocked.correct(blocked.parentId, 'Unavailable artifact');
    const originalStorage = process.env.FILESYSTEM_UPLOAD_DIR;
    // The second fixture has its own storage directory without the correction.
    const next = await homeworkPublicationFixture();
    const recoverOne = () =>
      reconcileMemoryDelivery({
        claimHomework: () => claimHomeworkMemoryHandoffs(1),
        list: async () => [],
        listReadyLessons: async () => [],
        queue: { reconcile: next.queue },
      });
    await recoverOne();
    expect(next.queue).not.toHaveBeenCalled();
    await closePgPool();
    await recoverOne();
    expect(next.queue.mock.calls[0]![0].jobId).toBe(next.parentId);
    vi.stubEnv('FILESYSTEM_UPLOAD_DIR', originalStorage);
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query('UPDATE homework_memory_handoffs SET retry_at = now() WHERE job_id = $1', [
        missing,
      ]),
    );
    await recoverOne();
    expect(next.queue.mock.calls[1]![0].jobId).toBe(missing);
  });

  it('leaves a cancelled publication closed through repeated recovery', async () => {
    const f = await homeworkPublicationFixture();
    const { cancelMemoryReplayIntent } = await import('../src/domain/memory-replay-delivery.js');
    await f.recover();
    const pendingEntryId = f.queue.mock.calls[0]![0].pendingEntryId;
    expect(
      await cancelMemoryReplayIntent({
        family: 'homework',
        studentId: f.studentId,
        pendingEntryId,
        reason: 'Operator decision',
      }),
    ).toBe(true);
    await f.recover();
    await f.recover();
    expect(f.queue).toHaveBeenCalledTimes(1);
    expect(await f.entries()).toMatchObject([{ id: pendingEntryId, status: 'superseded' }]);
  });

  async function changeJobStudent(jobId: string) {
    const other = randomUUID();
    await insertUserAndStudent(randomUUID(), other);
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query('UPDATE jobs SET student_id = $2 WHERE id = $1', [jobId, other]),
    );
  }

  it('does not transfer a missed publication to a different student', async () => {
    const f = await homeworkPublicationFixture();
    await changeJobStudent(f.parentId);
    await f.recover();
    expect(await f.entries()).toEqual([]);
    expect(f.queue).not.toHaveBeenCalled();
  });

  it('recovers ready reuse and retires the intervening pending correction without extracting again', async () => {
    const f = await homeworkPublicationFixture();
    await f.request(f.parentId);
    await f.run(0);
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    await f.correct(b);
    await closePgPool();
    await f.recover();
    await f.recover();
    await f.run(1);
    const rows = await f.entries();
    expect(rows.filter((entry) => entry.status === 'ready')).toMatchObject([{ jobId: f.parentId }]);
    expect(rows.filter((entry) => entry.jobId === b)).toMatchObject([{ status: 'superseded' }]);
    expect(rows.filter((entry) => entry.status === 'pending')).toEqual([]);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps ready A on A → B → A even when B completes late and is retried', async () => {
    const f = await homeworkPublicationFixture();
    await f.request(f.parentId);
    await f.run(0);
    const [a] = await f.entries().then((rows) => rows.filter((row) => row.status === 'ready'));
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    await f.run(1, async () => {
      const reverted = await f.correct(b);
      expect(await f.request(reverted)).toMatchObject({
        outcome: 'ready_exists',
        entry: { id: a!.id },
      });
    });
    await f.run(1);
    await f.request(b);
    const rows = await f.entries();
    expect(rows.filter((row) => row.status === 'ready')).toEqual([a]);
    expect(rows.filter((row) => row.status === 'pending')).toEqual([]);
    expect(f.queue).toHaveBeenCalledTimes(2);
    expect(f.extract).toHaveBeenCalledTimes(2);
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it('rejects B before C requests memory, even with identical publication times', async () => {
    const f = await homeworkPublicationFixture();
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    let c = '';
    await f.run(0, async () => {
      c = await f.correct(b, 'Correction C');
    });
    expect(f.refresh).not.toHaveBeenCalled();
    await f.request(b);
    await f.request(f.parentId);
    expect(f.queue).toHaveBeenCalledTimes(1);
    const admitted = await f.request(c);
    expect(await f.request(c)).toMatchObject({
      outcome: 'pending_exists',
      entry: { id: admitted!.entry.id },
    });
    await f.run(1);
    await f.run(0);
    expect((await f.entries()).filter((row) => row.status === 'ready')).toMatchObject([
      { jobId: c },
    ]);
    expect(f.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps C canonical when it finishes before B and a later media rerun republishes A', async () => {
    const f = await homeworkPublicationFixture();
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    let c = '';
    await f.run(0, async () => {
      c = await f.correct(b, 'Correction C');
      const rerun = randomUUID();
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        await client.query(
          `INSERT INTO jobs (id, source_job_id, student_id, user_id, prompt_package_id, draft_id,
             recording_id, transcript_id, assignment_artifact, assignment_renderer_version, state,
             publish_target)
           SELECT $1, id, student_id, user_id, prompt_package_id, draft_id, recording_id, transcript_id,
             assignment_artifact, assignment_renderer_version, 'running', 'html' FROM jobs WHERE id = $2`,
          [rerun, f.parentId],
        );
        await client.query(
          `INSERT INTO job_action_history (id, job_id, created_job_id, requested_by, action_type,
            requested_at, outcome, message, payload_json)
           SELECT uuid_generate_v4(), source_job_id, id, user_id, 'rerun', NOW(), 'succeeded',
             'Republish', '{"republishOnly":true}' FROM jobs WHERE id = $1`,
          [rerun],
        );
      });
      const { updateJobStateAndResult, getJobById } = await import(
        '../src/domain/job-repository.js'
      );
      await updateJobStateAndResult({
        id: rerun,
        expectedState: 'running',
        nextState: 'succeeded',
        publishedContentHash: (await getJobById(f.parentId))!.assignmentArtifact!.contentHash,
        htmlUrl: 'https://example.test/extra',
        finishedAt: publishedAt,
      });
      expect(await f.request(rerun)).toBeNull();
      const { reconcileMemoryDelivery } = await import(
        '../src/application/reconcile-memory-delivery.js'
      );
      await reconcileMemoryDelivery({
        list: async () => [],
        listReadyLessons: async () => [],
        queue: { reconcile: f.queue },
      });
      expect(f.queue.mock.calls[1]![0].jobId).toBe(c);
      await f.run(1);
    });
    expect((await f.entries()).filter((row) => row.status === 'ready')).toMatchObject([
      { jobId: c },
    ]);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect(f.queue).toHaveBeenCalledTimes(2);
  });

  it('rejects conflicting or mismatched correction evidence and a foreign intermediate owner', async () => {
    const f = await homeworkPublicationFixture();
    const b = await f.correct(f.parentId, 'Correction B');
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE job_action_history SET payload_json = payload_json || '{"draftWorkingVersion":99}'
       WHERE created_job_id = $1`,
        [b],
      ),
    );
    expect(await f.request(b)).toBeNull();
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `INSERT INTO job_action_history (id, job_id, created_job_id, requested_by, action_type,
        requested_at, outcome, message, payload_json)
       SELECT uuid_generate_v4(), job_id, created_job_id, requested_by, action_type, requested_at,
         outcome, message, payload_json || '{"draftWorkingVersion":4}'
       FROM job_action_history WHERE created_job_id = $1`,
        [b],
      ),
    );
    expect(await f.request(b)).toBeNull();
    await f.recover();
    expect(f.queue).not.toHaveBeenCalled();
    const c = await f.correct(b, 'Correction C');
    await changeJobStudent(b);
    expect(await f.request(c)).toBeNull();
    await f.recover();
    expect(await f.entries()).toEqual([]);
    expect(f.queue).not.toHaveBeenCalled();
  });

  it('skips queued B after A is republished even before its memory request', async () => {
    const f = await homeworkPublicationFixture();
    await f.request(f.parentId);
    await f.run(0);
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    const reverted = await f.correct(b);
    await f.run(1);
    expect(await f.request(reverted)).toMatchObject({ outcome: 'ready_exists' });
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect((await f.entries()).filter((row) => row.jobId === b)).toMatchObject([
      { status: 'superseded' },
    ]);
  });

  it('requires the backend correction reservation even when the recorded draft fields match', async () => {
    const f = await homeworkPublicationFixture();
    const b = await f.correct(f.parentId, 'Correction B');
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        "UPDATE job_action_history SET message = 'Republish queued' WHERE created_job_id = $1",
        [b],
      ),
    );
    expect(await f.request(b)).toBeNull();
    expect(await f.request(f.parentId)).toMatchObject({ outcome: 'created' });
    expect(f.queue).toHaveBeenCalledTimes(1);
  });

  it('extracts when a same-hash ready observation lacks verified lineage evidence', async () => {
    const f = await homeworkPublicationFixture();
    const { insertHomeworkMemoryEntry } = await import(
      '../src/domain/homework-memory-repository.js'
    );
    const { resolveHomeworkMemorySourceFromSucceededJob } = await import(
      '../src/application/homework-memory-source.js'
    );
    const source = await resolveHomeworkMemorySourceFromSucceededJob(f.parentId);
    const unrelated = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `INSERT INTO jobs (id, state, student_id, assignment_artifact, assignment_renderer_version, prompt_package_id, draft_id)
       SELECT $1, 'succeeded', student_id, assignment_artifact, assignment_renderer_version, prompt_package_id, draft_id
       FROM jobs WHERE id = $2`,
        [unrelated, f.parentId],
      ),
    );
    await insertHomeworkMemoryEntry({
      ...source,
      jobId: unrelated,
      status: 'ready',
      schemaVersion: 'homework-memory.v1',
      provider: 'openai',
      model: 'fixture',
    });
    expect(await f.request(f.parentId)).toMatchObject({ outcome: 'created' });
    await f.run(0);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.refresh).toHaveBeenCalledTimes(1);
    expect((await f.entries()).filter((row) => row.status === 'ready')).toMatchObject([
      { jobId: f.parentId },
    ]);
  });

  it('reuses verified content only while the exact homework intent is pending', async () => {
    const f = await homeworkPublicationFixture();
    const pending = await f.request(f.parentId);
    const { insertHomeworkMemoryEntry, reuseVerifiedReadyHomeworkMemory } = await import(
      '../src/domain/homework-memory-repository.js'
    );
    const { resolveHomeworkMemorySourceFromSucceededJob } = await import(
      '../src/application/homework-memory-source.js'
    );
    const ready = await insertHomeworkMemoryEntry({
      ...(await resolveHomeworkMemorySourceFromSucceededJob(f.parentId)),
      status: 'ready',
      schemaVersion: 'homework-memory.v1',
      provider: 'openai',
      model: 'fixture',
    });
    await f.run(0);
    expect((await f.entries()).find((row) => row.id === pending!.entry.id)).toMatchObject({
      status: 'superseded',
      supersededById: ready.id,
    });
    expect(await reuseVerifiedReadyHomeworkMemory(pending!.entry.id)).toBe(false);
    expect(f.extract).not.toHaveBeenCalled();
    expect(f.refresh).not.toHaveBeenCalled();
  });

  it('commits homework Batch supersession with intent before delivery and preserves it through reconciliation', async () => {
    const f = await homeworkPublicationFixture();
    const batch = await import('../src/domain/student-memory-openai-batch-repository.js');
    const { reconcileMemoryDelivery } = await import(
      '../src/application/reconcile-memory-delivery.js'
    );
    const { listRecoverableMemoryDeliveries, claimHomeworkMemoryHandoffs } = await import(
      '../src/domain/memory-replay-delivery.js'
    );
    const {
      importValidatedStudentMemoryOpenAiBatchResult,
      StudentMemoryOpenAiBatchIneligibleClaimError,
    } = await import('../src/application/student-memory-openai-batch-importer.js');
    const { resolveHomeworkMemorySourceFromSucceededJob } = await import(
      '../src/application/homework-memory-source.js'
    );
    const { contentHash } = await resolveHomeworkMemorySourceFromSucceededJob(f.parentId);
    async function claim() {
      const run = await batch.createStudentMemoryOpenAiBatchRun({
        workload: 'homework_memory',
        model: 'gpt-5.2',
        inputJsonlSha256: 'a'.repeat(64),
        inputBytes: 123,
        items: [
          {
            studentId: f.studentId,
            customId: randomUUID(),
            canonicalScopeKey: f.parentId,
            sourceVersionHash: contentHash,
            requestEnvelope: { sourceSelectionHash: contentHash },
            responseSchemaFingerprint: 'homework-schema',
            requestBody: {},
            sourceRefs: {
              sourceFormat: 'assignment_v1',
              jobId: f.parentId,
              assignmentLineageKey: f.parentId,
              contentHash,
              sourceSelectionHash: contentHash,
            },
          },
        ],
      });
      return async () => (await batch.listStudentMemoryOpenAiBatchItems({ runId: run.id }))[0]!;
    }
    const readClaim = await claim();
    const item = await readClaim();
    expect(item.claimState).toBe('active');
    const failure = vi
      .spyOn(batch, 'supersedeStudentMemoryOpenAiBatchClaimsForOnlineWork')
      .mockRejectedValueOnce(new Error('Batch unavailable'));
    try {
      await expect(f.request(f.parentId)).rejects.toThrow('Batch unavailable');
    } finally {
      failure.mockRestore();
    }
    expect(await f.entries()).toEqual([]);
    expect(f.queue).not.toHaveBeenCalled();
    f.queue.mockRejectedValueOnce(new Error('Queue unavailable'));
    await expect(f.request(f.parentId)).rejects.toThrow('Queue unavailable');
    expect((await readClaim()).claimState).toBe('superseded_by_online');
    const payloads = (await listRecoverableMemoryDeliveries()).filter(
      (p) => p.kind === 'homework-memory-generate' && p.studentId === f.studentId,
    );
    expect(payloads).toHaveLength(1);
    const recover = () =>
      reconcileMemoryDelivery({
        list: async () => payloads,
        listReadyLessons: async () => [],
        queue: { reconcile: f.queue },
      });
    await recover();
    await f.run(1);
    await expect(
      importValidatedStudentMemoryOpenAiBatchResult({ item, content: {} }),
    ).rejects.toBeInstanceOf(StudentMemoryOpenAiBatchIneligibleClaimError);
    const later = await claim();
    await recover();
    expect((await later()).claimState).toBe('active');
    const restored = await f.correct(f.parentId);
    expect(await f.request(f.parentId)).toBeNull();
    expect((await later()).claimState).toBe('active');
    const claimed = await claimHomeworkMemoryHandoffs();
    expect(claimed).toMatchObject([{ jobId: restored }]);
    expect(await f.request(restored)).toMatchObject({ outcome: 'ready_exists' });
    expect((await later()).claimState).toBe('superseded_by_online');
    const afterReuse = await claim();
    // A delayed reconciler must not commit a second Batch fence after ready reuse.
    await reconcileMemoryDelivery({
      list: async () => [],
      listReadyLessons: async () => [],
      claimHomework: async () => claimed,
      queue: { reconcile: f.queue },
    });
    expect((await afterReuse()).claimState).toBe('active');
    expect(f.extract).toHaveBeenCalledTimes(1);
  });

  it('keeps a failed automatic intent terminal and leaves the published correction intact', async () => {
    const f = await homeworkPublicationFixture();
    const b = await f.correct(f.parentId, 'Correction B');
    await f.request(b);
    await expect(
      f.run(0, async () => {
        throw new Error('Extraction failed');
      }),
    ).rejects.toThrow('Extraction failed');
    await f.recover();
    await f.recover();
    await f.request(b);
    await f.run(0);
    expect(await f.entries()).toMatchObject([{ jobId: b, status: 'failed' }]);
    expect(f.extract).toHaveBeenCalledTimes(1);
    expect(f.queue).toHaveBeenCalledTimes(1);
    expect(f.refresh).not.toHaveBeenCalled();
    const { getJobById } = await import('../src/domain/job-repository.js');
    expect(await getJobById(b)).toMatchObject({
      state: 'succeeded',
      htmlUrl: 'https://example.test/' + b,
    });
  });

  it('creates one queued correction child from a terminal Share snapshot and rejects mismatched replays', async () => {
    const { userId, parentId, draftId, artifact, draftHash } = await publishedAssignment();
    const requestId = randomUUID();
    const { publishAssignmentCorrectionJob } = await import(
      '../src/domain/assignment-session-repository.js'
    );
    const request = { requestId, draftId, draftWorkingVersion: 3, draftHash, artifact };

    const [first, second] = await Promise.all([
      publishAssignmentCorrectionJob({ userId, publishedJobId: parentId, request }),
      publishAssignmentCorrectionJob({ userId, publishedJobId: parentId, request }),
    ]);
    const created = first.created ? first : second;
    const replay = first.created ? second : first;

    expect(created).toMatchObject({
      created: true,
      job: {
        id: requestId,
        state: 'queued',
        sourceJobId: parentId,
        draftId,
        md: null,
        mdStorageUri: null,
        htmlUrl: null,
        manifestPath: null,
      },
    });
    expect(replay).toMatchObject({ created: false, job: { id: requestId } });
    await expect(
      publishAssignmentCorrectionJob({
        userId,
        publishedJobId: parentId,
        request: { ...request, draftHash: 'd'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_CORRECTION_REQUEST_CONFLICT' });
    await expect(
      publishAssignmentCorrectionJob({
        userId,
        publishedJobId: parentId,
        request: { ...request, draftWorkingVersion: 4 },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_CORRECTION_REQUEST_CONFLICT' });
    const competingRequest = { ...request, requestId: randomUUID() };
    const competing = await Promise.allSettled([
      publishAssignmentCorrectionJob({
        userId,
        publishedJobId: parentId,
        request: competingRequest,
      }),
      publishAssignmentCorrectionJob({
        userId,
        publishedJobId: parentId,
        request: { ...competingRequest, draftWorkingVersion: 4 },
      }),
    ]);
    expect(competing.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(competing.filter((result) => result.status === 'rejected')).toHaveLength(1);
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE jobs
         SET state = 'failed', error = 'pipeline failed', started_at = NOW(), finished_at = NOW(),
             manifest_path = 's3://manifests/partial-child.json', html_url = 'https://example.test/child'
         WHERE id = $1`,
        [requestId],
      ),
    );
    const resetReplays = await Promise.all([
      publishAssignmentCorrectionJob({ userId, publishedJobId: parentId, request }),
      publishAssignmentCorrectionJob({ userId, publishedJobId: parentId, request }),
    ]);
    for (const resetReplay of resetReplays) {
      expect(resetReplay).toMatchObject({
        created: false,
        job: {
          id: requestId,
          state: 'queued',
          sourceJobId: parentId,
          draftId,
          mdStorageUri: null,
          error: null,
          startedAt: null,
          finishedAt: null,
          manifestPath: null,
          htmlUrl: null,
        },
      });
    }
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(`UPDATE jobs SET state = 'failed' WHERE id = $1`, [requestId]),
    );
    await expect(
      publishAssignmentCorrectionJob({
        userId,
        publishedJobId: parentId,
        request: { ...request, draftHash: 'd'.repeat(64) },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_CORRECTION_REQUEST_CONFLICT' });
    await expect(
      withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query<{ state: string }>(`SELECT state FROM jobs WHERE id = $1`, [requestId]),
      ),
    ).resolves.toMatchObject({ rows: [{ state: 'failed' }] });
    await expect(
      withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(`SELECT html_url, manifest_path FROM jobs WHERE id = $1`, [parentId]),
      ),
    ).resolves.toMatchObject({
      rows: [
        { html_url: 'https://example.test/parent', manifest_path: 's3://manifests/parent.json' },
      ],
    });
  });

  it('keeps completed Share readable while direct recovery cannot reclaim its recording pointer', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const shareJobId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const repository = await import('../src/domain/assignment-session-repository.js');

    const completed = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: null,
    });
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint)
         VALUES ($1::uuid, 'upload', $2, $3, 12, 'ingested', 'audio',
           'prepared-media-sha256-v1', replace(($1::uuid)::text, '-', '') || replace(($1::uuid)::text, '-', ''))`,
        [recordingId, studentId, `s3://recordings/${recordingId}.mp3`],
      );
      await insertNativeHistoryJob(client, shareJobId, userId, studentId, recordingId);
      await client.query(
        `UPDATE assignment_sessions
         SET recording_id = $2, confirmed_step = 'share', share_job_id = $3, revision = revision + 1
         WHERE id = $1`,
        [completed.id, recordingId, shareJobId],
      );
    });

    await expect(repository.listAssignmentSessionsForUser(userId, 20)).resolves.toEqual([]);
    await expect(repository.countAssignmentSessionsForUser(userId)).resolves.toBe(0);
    await expect(
      repository.getAssignmentSessionByIdForUser(completed.id, userId),
    ).resolves.toMatchObject({
      id: completed.id,
      confirmedStep: 'share',
    });

    const next = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: null,
    });
    await expect(
      repository.updateAssignmentSessionRecovery({
        id: next.id,
        userId,
        expectedRevision: 1,
        patch: { recordingId },
      }),
    ).rejects.toMatchObject({ code: 'ASSIGNMENT_RECOVERY_LINEAGE_INVALID' });
  });

  it('fails closed when confirmed snapshot JSON is structurally malformed', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const sessionId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO assignment_sessions (
           id, user_id, student_id, revision, confirmed_step, confirmed_snapshot
         ) VALUES ($1, $2, $3, 1, 'source', $4::jsonb)`,
        [
          sessionId,
          userId,
          studentId,
          JSON.stringify({
            student: { studentId },
            source: {},
            context: null,
            create: null,
          }),
        ],
      );
    });
    const { getAssignmentSessionByIdForUser } = await import(
      '../src/domain/assignment-session-repository.js'
    );

    await expect(getAssignmentSessionByIdForUser(sessionId, userId)).rejects.toMatchObject({
      name: 'ZodError',
    });
  });

  it('does not use assignment-session recording pointers as source ownership', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const firstSessionId = randomUUID();
    const shareJobId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    await insertStudentConfirmedSession({
      id: firstSessionId,
      userId,
      studentId,
      recordingId,
    });

    await expect(
      insertStudentConfirmedSession({
        id: randomUUID(),
        userId,
        studentId,
        recordingId,
      }),
    ).resolves.toBeDefined();

    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await insertNativeHistoryJob(client, shareJobId, userId, studentId, recordingId);
      await client.query(
        `
        UPDATE assignment_sessions
        SET confirmed_step = 'share', share_job_id = $2, revision = revision + 1
        WHERE id = $1
        `,
        [firstSessionId, shareJobId],
      );
    });

    await expect(
      insertStudentConfirmedSession({
        id: randomUUID(),
        userId,
        studentId,
        recordingId,
      }),
    ).resolves.toBeDefined();
  });

  it('rejects completed Share without the stable linked job', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const sessionId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    await insertStudentConfirmedSession({ id: sessionId, userId, studentId });

    await expect(
      withPgClientSessionContext({ rlsBypass: true }, async (client) =>
        client.query(`UPDATE assignment_sessions SET confirmed_step = 'share' WHERE id = $1`, [
          sessionId,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects invalid revisions, steps, and malformed confirmed snapshots', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    await insertUserAndStudent(userId, studentId);

    await expect(
      withPgClientSessionContext({ rlsBypass: true }, async (client) =>
        client.query(
          `
          INSERT INTO assignment_sessions (
            id, user_id, student_id, revision, confirmed_step, confirmed_snapshot
          )
          VALUES ($1, $2, $3, 0, 'unknown', '{}'::jsonb)
          `,
          [randomUUID(), userId, studentId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('keeps resumable indexes separate from canonical source-binding indexes', async () => {
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const indexes = await client.query<{ indexname: string; indexdef: string }>(
        `
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND indexname IN (
            'idx_assignment_sessions_user_active_updated',
            'idx_assignment_sessions_lesson_updated',
            'idx_assignment_source_bindings_scoped_source',
            'idx_assignment_source_bindings_session_role'
          )
        ORDER BY indexname
        `,
      );

      expect(indexes.rows).toHaveLength(4);
      for (const index of indexes.rows.filter((row) =>
        row.indexname.startsWith('idx_assignment_sessions_'),
      )) {
        expect(index.indexdef).toContain("confirmed_step <> 'share'::text");
        expect(index.indexdef).not.toContain('archived_at');
      }
    });
  });

  it('accepts source confirmation when the tutor mapping binds the current transcript state', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 2,
      contentHash: 'b'.repeat(64),
      mappingWorkingVersion: 2,
      mappingContentHash: 'b'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');

    await expect(confirmMixedSource(repository, fixture)).resolves.toMatchObject({
      session: { confirmedStep: 'source' },
    });
    const audio = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT audio_lifecycle, audio_deletion_requested_at
         FROM recordings WHERE id = $1`,
        [fixture.recordingId],
      ),
    );
    expect(audio.rows[0]).toMatchObject({
      audio_lifecycle: 'pending',
      audio_deletion_requested_at: expect.any(Date),
    });
  });

  it('keeps confirmed binding lineage stable until same-identity replacement is confirmed', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const nextRecordingId = randomUUID();
    const nextTranscriptId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (
           id, source, student_id, storage_uri, bytes, status, audio_topology,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint
         )
         SELECT $2, source, student_id, $3, bytes, status, audio_topology,
                source_identity_kind, source_fingerprint_scheme, source_fingerprint
         FROM recordings WHERE id = $1`,
        [fixture.recordingId, nextRecordingId, `local://recordings/${nextRecordingId}.mp3`],
      );
      await client.query(
        `INSERT INTO transcripts (
           id, recording_id, storage_uri, working_version, content_hash, stt_provider,
           mode, model, language, fallback_used, summary_json
         )
         SELECT $2, $3, $4, working_version, content_hash, stt_provider,
                mode, model, language, fallback_used, summary_json
         FROM transcripts WHERE id = $1`,
        [
          fixture.transcriptId,
          nextTranscriptId,
          nextRecordingId,
          `local://transcripts/${nextTranscriptId}.txt`,
        ],
      );
    });

    const attached = await repository.attachAssignmentSourceCandidate({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: confirmed.session.revision,
      recordingId: nextRecordingId,
      transcriptId: nextTranscriptId,
    });
    expect(attached).toMatchObject({
      outcome: 'source_attached',
      session: { recordingId: nextRecordingId, transcriptId: nextTranscriptId },
    });
    await expect(
      repository.attachAssignmentSourceCandidate({
        id: fixture.sessionId,
        userId: fixture.userId,
        expectedRevision: confirmed.session.revision,
        recordingId: nextRecordingId,
        transcriptId: nextTranscriptId,
      }),
    ).resolves.toMatchObject({
      outcome: 'source_attached',
      session: { revision: attached.session.revision },
    });
    const bindingBeforeConfirmation = await withPgClientSessionContext(
      { rlsBypass: true },
      (client) =>
        client.query(
          `SELECT recording_id, transcript_id FROM assignment_source_bindings
           WHERE assignment_session_id = $1 AND binding_role = 'confirmed'`,
          [fixture.sessionId],
        ),
    );
    expect(bindingBeforeConfirmation.rows[0]).toEqual({
      recording_id: fixture.recordingId,
      transcript_id: fixture.transcriptId,
    });

    const cancelled = await repository.updateAssignmentSessionRecovery({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: attached.session.revision,
      patch: { recordingId: null, transcriptId: null },
    });
    expect(cancelled).toMatchObject({
      recordingId: fixture.recordingId,
      transcriptId: fixture.transcriptId,
    });
    const reattached = await repository.attachAssignmentSourceCandidate({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: cancelled.revision,
      recordingId: nextRecordingId,
      transcriptId: nextTranscriptId,
    });
    const replaced = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'source',
        expectedRevision: reattached.session.revision,
        lessonId: null,
        recordingId: nextRecordingId,
        transcriptId: nextTranscriptId,
        transcriptWorkingVersion: 1,
      },
      lessonMemory: {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
    });
    expect(replaced.session.confirmed.source).toMatchObject({
      recordingId: nextRecordingId,
      transcriptId: nextTranscriptId,
    });
    const bindingAfterConfirmation = await withPgClientSessionContext(
      { rlsBypass: true },
      (client) =>
        client.query(
          `SELECT recording_id, transcript_id FROM assignment_source_bindings
           WHERE assignment_session_id = $1 AND binding_role = 'confirmed'`,
          [fixture.sessionId],
        ),
    );
    expect(bindingAfterConfirmation.rows[0]).toEqual({
      recording_id: nextRecordingId,
      transcript_id: nextTranscriptId,
    });
  });

  it('serializes competing released-source claims and gives the new owner fresh lineage', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmedA = await confirmMixedSource(repository, fixture);
    const replacementRecordingId = randomUUID();
    const replacementTranscriptId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (
           id, source, student_id, storage_uri, bytes, status,
           source_identity_kind, source_fingerprint_scheme, source_fingerprint
         ) VALUES ($1, 'upload', $2, $3, 10, 'transcribed',
           'audio', 'prepared-media-sha256-v1', $4)`,
        [
          replacementRecordingId,
          fixture.studentId,
          `local://recordings/${replacementRecordingId}.mp3`,
          'b'.repeat(64),
        ],
      );
      await client.query(
        `INSERT INTO transcripts (
           id, recording_id, storage_uri, working_version, content_hash, stt_provider,
           mode, model, language, fallback_used
         ) VALUES ($1, $2, $3, 1, $4, 'deepgram', 'timeline', 'nova-3', 'multi', false)`,
        [
          replacementTranscriptId,
          replacementRecordingId,
          `local://transcripts/${replacementTranscriptId}.txt`,
          'b'.repeat(64),
        ],
      );
    });
    const attachedB = await repository.attachAssignmentSourceCandidate({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: confirmedA.session.revision,
      recordingId: replacementRecordingId,
      transcriptId: replacementTranscriptId,
    });
    expect(attachedB.outcome).toBe('source_attached');
    await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'source',
        expectedRevision: attachedB.session.revision,
        lessonId: null,
        recordingId: replacementRecordingId,
        transcriptId: replacementTranscriptId,
        transcriptWorkingVersion: 1,
      },
      lessonMemory: {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
    });

    const contenders = await Promise.all(
      [randomUUID(), randomUUID()].map((requestId) =>
        repository.confirmStudentAssignmentSession({
          userId: fixture.userId,
          requestId,
          studentId: fixture.studentId,
          lessonId: null,
        }),
      ),
    );
    const outcomes = await Promise.all(
      contenders.map((session) =>
        repository.attachAssignmentSourceCandidate({
          id: session.id,
          userId: fixture.userId,
          expectedRevision: session.revision,
          recordingId: fixture.recordingId,
          transcriptId: fixture.transcriptId,
        }),
      ),
    );
    expect(outcomes.map((result) => result.outcome).sort()).toEqual([
      'existing_assignment_resumed',
      'source_attached',
    ]);
    const owner = outcomes.find((result) => result.outcome === 'source_attached')!.session;
    const resumed = outcomes.find((result) => result.outcome === 'existing_assignment_resumed')!;
    expect(resumed.session.id).toBe(owner.id);
    expect(owner.recordingId).not.toBe(fixture.recordingId);
    expect(owner.transcriptId).not.toBe(fixture.transcriptId);
    const cloned = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{
        source_fingerprint: string;
        original_recording_id: string;
        original_transcript_id: string;
      }>(
        `SELECT r.source_fingerprint,
                $2::uuid::text AS original_recording_id,
                $3::uuid::text AS original_transcript_id
         FROM recordings r
         JOIN transcripts t ON t.recording_id = r.id
         WHERE r.id = $1 AND t.id = $4`,
        [owner.recordingId, fixture.recordingId, fixture.transcriptId, owner.transcriptId],
      ),
    );
    expect(cloned.rows[0]).toMatchObject({
      source_fingerprint: fixture.recordingId.replaceAll('-', '').repeat(2),
      original_recording_id: fixture.recordingId,
      original_transcript_id: fixture.transcriptId,
    });
  });

  it('makes operator remap authoritative immediately for bindings and late memory workers', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'd'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'd'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const confirmed = await confirmMixedSource(repository, fixture);
    const { insertPromptPackage, isPromptPackageSourceCanonical } = await import(
      '../src/domain/prompt-package-repository.js'
    );
    const originalPackage = await insertPromptPackage({
      recordingId: fixture.recordingId,
      transcriptId: fixture.transcriptId,
      assignmentSessionId: fixture.sessionId,
      studentId: fixture.studentId,
      templateVersion: 'test',
      storageUri: 'local://prompt-packages/original.txt',
    });
    await expect(isPromptPackageSourceCanonical(originalPackage.id)).resolves.toBe(true);
    const target = await repository.confirmStudentAssignmentSession({
      userId: fixture.userId,
      requestId: randomUUID(),
      studentId: fixture.studentId,
      lessonId: null,
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE assignment_sessions
         SET recording_id = $2, transcript_id = $3, confirmed_step = 'source',
             confirmed_snapshot = $4::jsonb, revision = 2, updated_at = NOW()
         WHERE id = $1`,
        [
          target.id,
          fixture.recordingId,
          fixture.transcriptId,
          JSON.stringify({
            student: { studentId: fixture.studentId },
            source: confirmed.session.confirmed.source,
            context: null,
            create: null,
          }),
        ],
      ),
    );

    const remapped = await repository.remapCanonicalAssignmentSource({
      userId: fixture.userId,
      targetSessionId: target.id,
      reason: 'test historical correction',
    });
    expect(remapped).toMatchObject({
      previousSessionId: fixture.sessionId,
      session: { id: target.id },
      changed: true,
    });
    await expect(
      repository.isAssignmentConfirmedSourceCanonical(fixture.sessionId, fixture.userId),
    ).resolves.toBe(false);
    await expect(
      repository.isAssignmentConfirmedSourceCanonical(target.id, fixture.userId),
    ).resolves.toBe(true);
    await expect(isPromptPackageSourceCanonical(originalPackage.id)).resolves.toBe(false);
    const currentPackage = await insertPromptPackage({
      recordingId: fixture.recordingId,
      transcriptId: fixture.transcriptId,
      assignmentSessionId: target.id,
      studentId: fixture.studentId,
      templateVersion: 'test',
      storageUri: 'local://prompt-packages/current.txt',
    });
    await expect(isPromptPackageSourceCanonical(currentPackage.id)).resolves.toBe(true);
    const standalonePackage = await insertPromptPackage({
      recordingId: fixture.recordingId,
      transcriptId: fixture.transcriptId,
      studentId: fixture.studentId,
      templateVersion: 'test',
      storageUri: 'local://prompt-packages/standalone.txt',
    });
    await expect(isPromptPackageSourceCanonical(standalonePackage.id)).resolves.toBe(true);

    const { publishConfirmedLessonMemoryEntry } = await import(
      '../src/domain/lesson-memory-repository.js'
    );
    const source = confirmed.session.confirmed.source!;
    await expect(
      publishConfirmedLessonMemoryEntry({
        id: confirmed.lessonMemoryIntent!.entryId,
        assignmentSessionId: fixture.sessionId,
        studentId: fixture.studentId,
        transcriptId: fixture.transcriptId,
        recordingId: fixture.recordingId,
        schemaVersion: 'lesson-memory-test-v1',
        generatedAt: new Date(),
        provider: 'openai',
        model: 'test-model',
        sourceStorageUri: source.transcriptStorageUri,
        sourceContentHash: source.transcriptHash,
      }),
    ).resolves.toBeNull();
    const replayed = await repository.confirmAssignmentSessionStepPersistence({
      id: target.id,
      userId: fixture.userId,
      request: {
        step: 'source',
        expectedRevision: 2,
        lessonId: null,
        recordingId: fixture.recordingId,
        transcriptId: fixture.transcriptId,
        transcriptWorkingVersion: 1,
      },
      lessonMemory: {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
    });
    expect(replayed.lessonMemoryIntent).toMatchObject({
      entryId: confirmed.lessonMemoryIntent!.entryId,
      outcome: 'pending_exists',
    });
    await expect(
      publishConfirmedLessonMemoryEntry({
        id: confirmed.lessonMemoryIntent!.entryId,
        assignmentSessionId: target.id,
        studentId: fixture.studentId,
        transcriptId: fixture.transcriptId,
        recordingId: fixture.recordingId,
        schemaVersion: 'lesson-memory-test-v1',
        generatedAt: new Date(),
        provider: 'openai',
        model: 'test-model',
        sourceStorageUri: source.transcriptStorageUri,
        sourceContentHash: source.transcriptHash,
      }),
    ).resolves.toMatchObject({ assignmentSessionId: target.id, status: 'ready' });
    const audit = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT prior_assignment_session_id, canonical_assignment_session_id, action, reason
         FROM assignment_source_binding_audit
         WHERE canonical_assignment_session_id = $1`,
        [target.id],
      ),
    );
    expect(audit.rows).toEqual([
      {
        prior_assignment_session_id: fixture.sessionId,
        canonical_assignment_session_id: target.id,
        action: 'operator_remap',
        reason: 'test historical correction',
      },
    ]);
  });

  it('restores the deletion request without resetting state when Source confirmation is replayed', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 2,
      contentHash: 'd'.repeat(64),
      mappingWorkingVersion: 2,
      mappingContentHash: 'd'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const first = await confirmMixedSource(repository, fixture);
    const nextAttemptAt = new Date('2026-09-07T02:02:03.000Z');
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE recordings
         SET audio_lifecycle = 'delete_failed',
             audio_deletion_requested_at = NULL,
             audio_deletion_attempt_count = 3,
             audio_deletion_error_code = 'recording_audio_delete_failed',
             audio_deletion_next_attempt_at = $2
         WHERE id = $1`,
        [fixture.recordingId, nextAttemptAt],
      ),
    );

    await expect(
      confirmMixedSource(repository, fixture, first.session.revision),
    ).resolves.toMatchObject({
      session: { confirmedStep: 'source' },
    });
    const replayed = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT audio_lifecycle, audio_deletion_requested_at,
                audio_deletion_attempt_count, audio_deletion_error_code,
                audio_deletion_next_attempt_at, storage_uri
         FROM recordings WHERE id = $1`,
        [fixture.recordingId],
      ),
    );
    expect(replayed.rows[0]).toEqual({
      audio_lifecycle: 'delete_failed',
      audio_deletion_requested_at: expect.any(Date),
      audio_deletion_attempt_count: 3,
      audio_deletion_error_code: 'recording_audio_delete_failed',
      audio_deletion_next_attempt_at: nextAttemptAt,
      storage_uri: `local://recordings/${fixture.recordingId}.mp3`,
    });
  });

  it('keeps a cache-hit Source recording not_retained when confirmed', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 2,
      contentHash: 'e'.repeat(64),
      mappingWorkingVersion: 2,
      mappingContentHash: 'e'.repeat(64),
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE recordings SET storage_uri = NULL, audio_lifecycle = 'not_retained'
         WHERE id = $1`,
        [fixture.recordingId],
      ),
    );
    const repository = await import('../src/domain/assignment-session-repository.js');

    await expect(confirmMixedSource(repository, fixture)).resolves.toMatchObject({
      session: { confirmedStep: 'source' },
    });
    const audio = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `SELECT audio_lifecycle, audio_deletion_requested_at, storage_uri
         FROM recordings WHERE id = $1`,
        [fixture.recordingId],
      ),
    );
    expect(audio.rows[0]).toEqual({
      audio_lifecycle: 'not_retained',
      audio_deletion_requested_at: null,
      storage_uri: null,
    });
  });

  it('rejects stale mappings until the tutor reconfirms them for the current transcript state', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 3,
      contentHash: 'c'.repeat(64),
      mappingWorkingVersion: 2,
      mappingContentHash: 'b'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');

    await expect(confirmMixedSource(repository, fixture)).rejects.toMatchObject({
      code: 'ASSIGNMENT_STEP_SPEAKER_ROLE_MAPPING_REQUIRED',
    });

    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE transcripts
         SET summary_json = jsonb_set(
           summary_json,
           '{speakerRoleMapping}',
           $2::jsonb
         )
         WHERE id = $1`,
        [
          fixture.transcriptId,
          JSON.stringify({
            version: 'speaker-role-mapping-v1',
            provenance: 'tutor_confirmed',
            confidence: null,
            roles: [
              { speaker: 0, role: 'teacher' },
              { speaker: 1, role: 'student' },
            ],
            confirmedWorkingVersion: 3,
            confirmedContentHash: 'c'.repeat(64),
          }),
        ],
      ),
    );

    await expect(confirmMixedSource(repository, fixture)).resolves.toMatchObject({
      session: { confirmedStep: 'source' },
    });
  });

  it('keys lesson-memory intent by transcript and confirmed source hash', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const sourceHash = 'a'.repeat(64);
    await insertUserAndStudent(userId, studentId);

    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `
        INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status)
        VALUES ($1, 'upload', $2, 's3://recordings/memory.mp3', 12, 'ingested')
        `,
        [recordingId, studentId],
      );
      await client.query(
        `
        INSERT INTO transcripts (id, recording_id, storage_uri, stt_provider)
        VALUES ($1, $2, 's3://transcripts/memory.json', 'deepgram')
        `,
        [transcriptId, recordingId],
      );

      const insertMemory = () =>
        client.query(
          `
          INSERT INTO lesson_memory_entries (
            id, student_id, transcript_id, recording_id, schema_version, generated_at,
            provider, model, status, source_storage_uri, source_content_hash
          )
          VALUES ($1, $2, $3, $4, '1', NOW(), 'openai', 'gpt-5.6', 'pending', $5, $6)
          `,
          [
            randomUUID(),
            studentId,
            transcriptId,
            recordingId,
            's3://confirmed-transcripts/a.json',
            sourceHash,
          ],
        );

      await insertMemory();
      await expect(insertMemory()).rejects.toMatchObject({ code: '23505' });
    });
  });

  it('rejects partial working and confirmed-source provenance pairs', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    await insertUserAndStudent(userId, studentId);

    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      const expectCheckViolation = async (query: () => Promise<unknown>) => {
        await client.query('SAVEPOINT expected_check_violation');
        await expect(query()).rejects.toMatchObject({ code: '23514' });
        await client.query('ROLLBACK TO SAVEPOINT expected_check_violation');
        await client.query('RELEASE SAVEPOINT expected_check_violation');
      };

      await client.query(
        `
        INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status)
        VALUES ($1, 'upload', $2, 's3://recordings/provenance.mp3', 12, 'ingested')
        `,
        [recordingId, studentId],
      );
      await client.query(
        `
        INSERT INTO transcripts (id, recording_id, storage_uri, stt_provider)
        VALUES ($1, $2, 's3://transcripts/provenance.json', 'deepgram')
        `,
        [transcriptId, recordingId],
      );

      await expectCheckViolation(() =>
        client.query(`UPDATE transcripts SET working_version = 1 WHERE id = $1`, [transcriptId]),
      );
      await expectCheckViolation(() =>
        client.query(`UPDATE transcripts SET content_hash = $2 WHERE id = $1`, [
          transcriptId,
          'b'.repeat(64),
        ]),
      );

      const insertMemory = (sourceStorageUri: string | null, sourceContentHash: string | null) =>
        client.query(
          `
          INSERT INTO lesson_memory_entries (
            id, student_id, transcript_id, recording_id, schema_version, generated_at,
            provider, model, status, source_storage_uri, source_content_hash
          )
          VALUES ($1, $2, $3, $4, '1', NOW(), 'openai', 'gpt-5.6', 'pending', $5, $6)
          `,
          [randomUUID(), studentId, transcriptId, recordingId, sourceStorageUri, sourceContentHash],
        );

      await expectCheckViolation(() =>
        insertMemory('s3://confirmed-transcripts/partial.json', null),
      );
      await expectCheckViolation(() => insertMemory(null, 'c'.repeat(64)));
    });
  });
});

describe('typed assignment material recovery and confirmation', () => {
  beforeEach(resetTables);
  it('retains recoverable source across modes and conflicts and invalidates changed confirmed material', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const source = await confirmMixedSource(repository, fixture);
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE profile_initial_enrichment_operations SET state='failed', failure_code='controlled_failure' WHERE assignment_session_id=$1`,
        [fixture.sessionId],
      ),
    );
    const material = {
      mode: 'authentic' as const,
      sourceUrl: '  HTTPS://EXAMPLE.COM/garden  ',
      sourceTextUrl: '  https://example.com/garden  ',
      sourceText: 'People opened a shared garden.',
    };
    const recovered = await repository.updateAssignmentSessionRecovery({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: source.session.revision,
      patch: { material, teacherNotes: 'Practice describing changes.' },
    });
    const loaded = await repository.getAssignmentSessionByIdForUser(
      fixture.sessionId,
      fixture.userId,
    );
    expect(loaded?.material).toEqual(material);
    expect(loaded?.teacherNotes).toBe('Practice describing changes.');
    await expect(
      repository.updateAssignmentSessionRecovery({
        id: fixture.sessionId,
        userId: fixture.userId,
        expectedRevision: source.session.revision,
        patch: { material: { ...material, sourceText: 'Stale edit' } },
      }),
    ).rejects.toMatchObject({ name: 'AssignmentSessionRevisionConflictError' });
    expect(
      (await repository.getAssignmentSessionByIdForUser(fixture.sessionId, fixture.userId))
        ?.material?.sourceText,
    ).toBe(material.sourceText);
    const confirmed = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'context',
        expectedRevision: recovered.revision,
        material,
        teacherNotes: recovered.teacherNotes,
        profileRevisionId: null,
        profileRevisionHash: null,
      },
    });
    const effective = {
      ...material,
      sourceUrl: 'https://example.com/garden',
      sourceTextUrl: 'https://example.com/garden',
    };
    expect(confirmed.session.confirmed.context?.material).toEqual(effective);
    expect(confirmed.session.material).toEqual(material);
    expect(confirmed.invalidated).toEqual(['prompt', 'draft', 'preview']);
    const nextMaterial = { ...material, mode: 'generated' as const };
    const changed = await repository.updateAssignmentSessionRecovery({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: confirmed.session.revision,
      patch: { material: nextMaterial },
    });
    expect(changed.material).toEqual(nextMaterial);
    expect(changed.confirmed.context?.material).toEqual(effective);
    const generated = await repository.confirmAssignmentSessionStepPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        step: 'context',
        expectedRevision: changed.revision,
        material: nextMaterial,
        teacherNotes: changed.teacherNotes,
        profileRevisionId: null,
        profileRevisionHash: null,
      },
    });
    expect(generated.session.confirmed.context?.material).toEqual({
      mode: 'generated',
      sourceUrl: '',
      sourceTextUrl: '',
      sourceText: '',
    });
    expect(generated.session.material).toEqual(nextMaterial);
    expect(generated.invalidated).toEqual(['prompt', 'draft', 'preview']);
    await expect(
      repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'context',
          expectedRevision: generated.session.revision,
          material: { ...material, sourceTextUrl: 'https://example.com/other' },
          teacherNotes: null,
          profileRevisionId: null,
          profileRevisionHash: null,
        },
      }),
    ).rejects.toThrow('Confirm that this text belongs');
    const final = await repository.getAssignmentSessionByIdForUser(
      fixture.sessionId,
      fixture.userId,
    );
    expect(final?.material).toEqual(nextMaterial);
    expect(final?.confirmed.context?.material?.mode).toBe('generated');
  });
});

describe('unfinished lesson assignment session uniqueness', () => {
  beforeEach(resetTables);
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const dir of artifactDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
  });

  async function insertStudentLesson(studentId: string, startsAt = '2026-05-18T10:00:00.000Z') {
    const lessonId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at)
         SELECT $1, id, workspace_id, $3::timestamptz FROM students WHERE id = $2`,
        [lessonId, studentId, startsAt],
      );
    });
    return lessonId;
  }

  async function seedLessonShareJob(params: {
    userId: string;
    studentId: string;
    lessonId: string;
    state: 'queued' | 'running' | 'succeeded' | 'failed';
    error?: string | null;
    sharePhase?: 'claimed' | 'executing' | 'authorized' | 'cancelled' | 'review_required' | null;
    shareToken?: string | null;
  }) {
    const recordingId = randomUUID();
    const jobId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query(
        `INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status,
          source_identity_kind, source_fingerprint_scheme, source_fingerprint)
         VALUES ($1::uuid, 'upload', $2, $3, 12, 'transcribed', 'audio',
          'prepared-media-sha256-v1', replace(($1::uuid)::text, '-', '') || replace(($1::uuid)::text, '-', ''))`,
        [recordingId, params.studentId, `local://recordings/${recordingId}.mp3`],
      );
      await insertNativeHistoryJob(client, jobId, params.userId, params.studentId, recordingId);
      await client.query(
        `UPDATE jobs
         SET lesson_id = $2,
             state = $3,
             publish_target = 'html',
             error = $4,
             share_phase = $5::text,
             share_attempt_id = CASE WHEN $5::text IS NULL OR $5::text = 'review_required' THEN NULL ELSE $1::uuid END,
             share_token = $6
         WHERE id = $1`,
        [
          jobId,
          params.lessonId,
          params.state,
          params.error ?? null,
          params.sharePhase ?? null,
          params.shareToken ?? null,
        ],
      );
    });
    return jobId;
  }

  it('serializes concurrent starts with different request IDs to one unfinished lesson session while preserving same-request replay', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const lessonId = await insertStudentLesson(studentId);
    const otherLessonId = await insertStudentLesson(studentId, '2026-05-19T10:00:00.000Z');
    const repository = await import('../src/domain/assignment-session-repository.js');

    const requestA = randomUUID();
    const requestB = randomUUID();
    const attempts = await Promise.allSettled([
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: requestA,
        studentId,
        lessonId,
      }),
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: requestB,
        studentId,
        lessonId,
      }),
    ]);

    const fulfilled = attempts.filter((item) => item.status === 'fulfilled');
    const rejected = attempts.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winner = fulfilled[0]!.value;
    const winningRequestId = attempts[0]!.status === 'fulfilled' ? requestA : requestB;

    expect(rejected[0]!.reason).toMatchObject({
      name: 'AssignmentLessonSessionConflictError',
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: winner.id, lessonId },
    });

    const countResult = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM assignment_sessions WHERE user_id = $1 AND lesson_id = $2`,
        [userId, lessonId],
      ),
    );
    expect(Number(countResult.rows[0]?.count)).toBe(1);

    // Lost-response replay with the winning requestId succeeds sequentially and concurrently.
    const sequentialReplay = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: winningRequestId,
      studentId,
      lessonId,
    });
    expect(sequentialReplay.id).toBe(winner.id);
    const concurrentReplays = await Promise.all([
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: winningRequestId,
        studentId,
        lessonId,
      }),
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: winningRequestId,
        studentId,
        lessonId,
      }),
    ]);
    expect(concurrentReplays.map((s) => s.id)).toEqual([winner.id, winner.id]);

    // Reusing the same requestId with different input still reports request conflict.
    await expect(
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: winningRequestId,
        studentId,
        lessonId: otherLessonId,
      }),
    ).rejects.toMatchObject({
      name: 'AssignmentSessionRequestConflictError',
      code: 'ASSIGNMENT_SESSION_REQUEST_CONFLICT',
      session: { id: winner.id },
    });
    await expect(
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: winningRequestId,
        studentId,
        lessonId: null,
      }),
    ).rejects.toMatchObject({
      name: 'AssignmentSessionRequestConflictError',
      code: 'ASSIGNMENT_SESSION_REQUEST_CONFLICT',
      session: { id: winner.id },
    });
  });

  it('allows intended separate starts across unlinked drafts, distinct lessons, and after completed or clearly-cancelled sessions', async () => {
    const userId = randomUUID();
    const studentId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const lesson1 = await insertStudentLesson(studentId, '2026-05-18T10:00:00.000Z');
    const lesson2 = await insertStudentLesson(studentId, '2026-05-19T10:00:00.000Z');
    const repository = await import('../src/domain/assignment-session-repository.js');

    // Multiple unlinked sessions for the same student remain allowed.
    const [unlinkedA, unlinkedB] = await Promise.all([
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: null,
      }),
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: null,
      }),
    ]);
    expect(unlinkedA.id).not.toBe(unlinkedB.id);

    // Concurrent unfinished sessions for different lessons of the same student remain allowed.
    const [lesson1Session, lesson2Session] = await Promise.all([
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: lesson1,
      }),
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: lesson2,
      }),
    ]);
    expect(lesson1Session.id).not.toBe(lesson2Session.id);

    // A live unconfirmed Share reservation still blocks a new session for the same lesson.
    const queuedShareJobId = await seedLessonShareJob({
      userId,
      studentId,
      lessonId: lesson1,
      state: 'queued',
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE assignment_sessions SET confirmed_step = 'create', share_job_id = $2 WHERE id = $1`,
        [lesson1Session.id, queuedShareJobId],
      ),
    );
    await expect(
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: lesson1,
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: lesson1Session.id },
    });

    // A cancelled Share after publication authorization may be public and still blocks a new session.
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE jobs SET state = 'failed', error = 'cancelled', share_phase = 'authorized',
            share_attempt_id = id, share_token = $2 WHERE id = $1`,
        [queuedShareJobId, `${'a'.repeat(21)}A`],
      ),
    );
    await expect(
      repository.confirmStudentAssignmentSession({
        userId,
        requestId: randomUUID(),
        studentId,
        lessonId: lesson1,
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: lesson1Session.id },
    });

    // Once the unconfirmed Share reservation is clearly cancelled before authorization, a new session is allowed.
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE jobs SET state = 'failed', error = 'cancelled', share_phase = 'cancelled',
            share_token = NULL, html_url = NULL WHERE id = $1`,
        [queuedShareJobId],
      ),
    );
    const afterCancelSession = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: lesson1,
    });
    expect(afterCancelSession.id).not.toBe(lesson1Session.id);

    // Completing homework (confirmed_step = 'share') allows starting another session for the same lesson.
    const completedShareJobId = await seedLessonShareJob({
      userId,
      studentId,
      lessonId: lesson1,
      state: 'succeeded',
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE assignment_sessions SET confirmed_step = 'share', share_job_id = $2 WHERE id = $1`,
        [afterCancelSession.id, completedShareJobId],
      ),
    );
    const secondHomeworkSession = await repository.confirmStudentAssignmentSession({
      userId,
      requestId: randomUUID(),
      studentId,
      lessonId: lesson1,
    });
    expect(secondHomeworkSession.id).not.toBe(afterCancelSession.id);
  });

  it('guards recovery relinking, source confirmation relinking, and transcript promotion without breaking legacy duplicates', async () => {
    const fixture = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    const lesson1 = await insertStudentLesson(fixture.studentId, '2026-05-18T10:00:00.000Z');
    const lesson2 = await insertStudentLesson(fixture.studentId, '2026-05-19T10:00:00.000Z');
    const lesson3 = await insertStudentLesson(fixture.studentId, '2026-05-20T10:00:00.000Z');

    // Session A owns lesson1; unlinked session B cannot steal lesson1 via recovery.
    const sessionA = await repository.confirmStudentAssignmentSession({
      userId: fixture.userId,
      requestId: randomUUID(),
      studentId: fixture.studentId,
      lessonId: lesson1,
    });
    const sessionB = await repository.confirmStudentAssignmentSession({
      userId: fixture.userId,
      requestId: randomUUID(),
      studentId: fixture.studentId,
      lessonId: null,
    });

    await expect(
      repository.updateAssignmentSessionRecovery({
        id: sessionB.id,
        userId: fixture.userId,
        expectedRevision: sessionB.revision,
        patch: { lessonId: lesson1 },
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: sessionA.id },
    });
    expect(
      (await repository.getAssignmentSessionByIdForUser(sessionB.id, fixture.userId))?.lessonId,
    ).toBeNull();

    // Re-patching sessionA with its own lessonId remains allowed.
    const repatchedA = await repository.updateAssignmentSessionRecovery({
      id: sessionA.id,
      userId: fixture.userId,
      expectedRevision: sessionA.revision,
      patch: { lessonId: lesson1, teacherNotes: 'Keep link' },
    });
    expect(repatchedA.lessonId).toBe(lesson1);
    expect(repatchedA.teacherNotes).toBe('Keep link');

    // Concurrent confirmStudent + recovery relink onto lesson2 serialize without deadlock.
    const race = await Promise.allSettled([
      repository.confirmStudentAssignmentSession({
        userId: fixture.userId,
        requestId: randomUUID(),
        studentId: fixture.studentId,
        lessonId: lesson2,
      }),
      repository.updateAssignmentSessionRecovery({
        id: sessionB.id,
        userId: fixture.userId,
        expectedRevision: sessionB.revision,
        patch: { lessonId: lesson2 },
      }),
    ]);
    const raceFulfilled = race.filter((item) => item.status === 'fulfilled');
    const raceRejected = race.filter((item) => item.status === 'rejected');
    expect(raceFulfilled).toHaveLength(1);
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0]!.reason).toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: raceFulfilled[0]!.value.id },
    });

    // Source confirmation cannot relink the fixture session onto lesson1 while sessionA is active.
    await expect(
      repository.confirmAssignmentSessionStepPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        request: {
          step: 'source',
          expectedRevision: 2,
          lessonId: lesson1,
          recordingId: fixture.recordingId,
          transcriptId: fixture.transcriptId,
          transcriptWorkingVersion: fixture.workingVersion,
        },
        lessonMemory: {
          schemaVersion: 'lesson-memory-test-v1',
          provider: 'openai',
          model: 'test-model',
          requestedAt: new Date(),
        },
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: repatchedA.id },
    });

    // Transcript-only completion frees the lesson for a new session, and blocks promotion while that session is active.
    const linkedFixture = await repository.updateAssignmentSessionRecovery({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: 2,
      patch: { lessonId: lesson3, homeworkIntent: 'none' },
    });
    const finishedTranscript = await repository.finishTranscriptAssignmentSessionPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      request: {
        expectedRevision: linkedFixture.revision,
        lessonId: lesson3,
        recordingId: fixture.recordingId,
        transcriptId: fixture.transcriptId,
        transcriptWorkingVersion: fixture.workingVersion,
        transcriptHash: fixture.contentHash,
      },
      lessonMemory: {
        schemaVersion: 'lesson-memory-test-v1',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
    });
    const activeOnLesson3 = await repository.confirmStudentAssignmentSession({
      userId: fixture.userId,
      requestId: randomUUID(),
      studentId: fixture.studentId,
      lessonId: lesson3,
    });
    await expect(
      repository.startHomeworkAssignmentSessionPersistence({
        id: fixture.sessionId,
        userId: fixture.userId,
        expectedRevision: finishedTranscript.session.revision,
      }),
    ).rejects.toMatchObject({
      code: 'ASSIGNMENT_LESSON_ALREADY_ACTIVE',
      session: { id: activeOnLesson3.id },
    });

    const lesson3ShareJobId = await seedLessonShareJob({
      userId: fixture.userId,
      studentId: fixture.studentId,
      lessonId: lesson3,
      state: 'succeeded',
    });
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `UPDATE assignment_sessions SET confirmed_step = 'share', share_job_id = $2 WHERE id = $1`,
        [activeOnLesson3.id, lesson3ShareJobId],
      ),
    );
    const promoted = await repository.startHomeworkAssignmentSessionPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: finishedTranscript.session.revision,
    });
    expect(promoted.homeworkIntent).toBe('create');
    expect(promoted.transcriptCompletedAt).toBeNull();
    const replayedPromotion = await repository.startHomeworkAssignmentSessionPersistence({
      id: fixture.sessionId,
      userId: fixture.userId,
      expectedRevision: finishedTranscript.session.revision,
    });
    expect(replayedPromotion.id).toBe(promoted.id);
    expect(replayedPromotion.revision).toBe(promoted.revision);

    // Pre-existing legacy duplicate drafts on lesson1 stay readable and editable without silent loss.
    const legacyDuplicateId = randomUUID();
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query(
        `INSERT INTO assignment_sessions (
           id, user_id, student_id, lesson_id, revision, confirmed_step, confirmed_snapshot
         )
         VALUES ($1, $2, $3, $4, 1, 'student', $5::jsonb)`,
        [
          legacyDuplicateId,
          fixture.userId,
          fixture.studentId,
          lesson1,
          JSON.stringify({
            student: { studentId: fixture.studentId },
            source: null,
            context: null,
            create: null,
          }),
        ],
      ),
    );
    const editedLegacy = await repository.updateAssignmentSessionRecovery({
      id: legacyDuplicateId,
      userId: fixture.userId,
      expectedRevision: 1,
      patch: { teacherNotes: 'Preserved legacy draft' },
    });
    expect(editedLegacy.teacherNotes).toBe('Preserved legacy draft');
  });
});

describe('empty sessions in the unfinished list', () => {
  beforeEach(resetTables);

  async function setup() {
    const userId = randomUUID();
    const studentId = randomUUID();
    await insertUserAndStudent(userId, studentId);
    const repository = await import('../src/domain/assignment-session-repository.js');
    const start = (lessonId: string | null = null, requestId: string = randomUUID()) =>
      repository.confirmStudentAssignmentSession({ userId, requestId, studentId, lessonId });
    const listed = async () => {
      const sessions = await repository.listAssignmentSessionsForUser(userId, 50);
      expect(await repository.countAssignmentSessionsForUser(userId)).toBe(sessions.length);
      return sessions.map((session) => session.id).sort();
    };
    return { userId, studentId, repository, start, listed };
  }

  const sql = (text: string, values: unknown[]) =>
    withPgClientSessionContext({ rlsBypass: true }, (client) => client.query(text, values));

  async function insertRecording(
    studentId: string,
    source: 'upload' | 'manual_transcript',
    createdAt: string,
  ) {
    const id = randomUUID();
    await sql(
      `INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status, created_at)
       VALUES ($1, $2, $3, 'local://recordings/x', 12, 'ingested', $4)`,
      [id, source, studentId, createdAt],
    );
    return id;
  }

  it('hides an empty session from the list, total and pages but keeps it reachable', async () => {
    const { userId, studentId, repository, start, listed } = await setup();
    const lessonId = randomUUID();
    await sql(
      `INSERT INTO student_lessons (id, student_id, workspace_id, starts_at)
       SELECT $1, id, workspace_id, '2027-02-01T10:00:00Z' FROM students WHERE id = $2`,
      [lessonId, studentId],
    );
    const requestId = randomUUID();
    const empty = await start(lessonId, requestId);
    const older = await start();
    const newer = await start();
    for (const session of [older, newer]) {
      await repository.updateAssignmentSessionRecovery({
        id: session.id,
        userId,
        expectedRevision: 1,
        patch: { teacherNotes: 'Past tense' },
      });
    }
    // The editor saves the default material by itself.
    await repository.updateAssignmentSessionRecovery({
      id: empty.id,
      userId,
      expectedRevision: 1,
      patch: {
        teacherNotes: null,
        material: { mode: 'generated', sourceUrl: '', sourceText: '', sourceTextUrl: '' },
      },
    });
    await start();

    expect(await listed()).toEqual([older.id, newer.id].sort());
    const pages = [
      ...(await repository.listAssignmentSessionsForUser(userId, 1, 'active', 0)),
      ...(await repository.listAssignmentSessionsForUser(userId, 1, 'active', 1)),
    ];
    expect(pages.map((session) => session.id)).toEqual([newer.id, older.id]);
    expect((await repository.getAssignmentSessionByIdForUser(empty.id, userId))?.id).toBe(empty.id);
    expect((await start(lessonId, requestId)).id).toBe(empty.id);
    await expect(start(lessonId)).rejects.toMatchObject({ session: { id: empty.id } });
  });

  it.each([
    ['notes', `teacher_notes = 'Past tense'`],
    [
      'authentic material',
      `material = '{"mode":"authentic","sourceUrl":"","sourceText":"","sourceTextUrl":""}'`,
    ],
    [
      'support language',
      `material = '{"mode":"generated","sourceUrl":"","sourceText":"","sourceTextUrl":"","supportLanguage":"ru"}'`,
    ],
    ['no homework', `homework_intent = 'none'`],
    ['a chosen preset', `selected_preset = 'default'`],
    ['a chosen profile', `selected_profile_id = 'teen'`],
  ])('keeps a session with %s', async (_name, assignment) => {
    const { start, listed } = await setup();
    const session = await start();
    await sql(`UPDATE assignment_sessions SET ${assignment} WHERE id = $1`, [session.id]);
    expect(await listed()).toEqual([session.id]);
  });

  it('keeps a session with an upload that has only been selected', async () => {
    const { studentId, start, listed } = await setup();
    const session = await start();
    const { reserveRecordingUploadOperation } = await import(
      '../src/domain/recording-upload-operation-repository.js'
    );
    const workspace = await sql('SELECT workspace_id FROM students WHERE id = $1', [studentId]);
    await reserveRecordingUploadOperation({
      workspaceId: workspace.rows[0].workspace_id,
      operationUuid: randomUUID(),
      studentId,
      audioTopology: 'mixed_recording',
      requestedProvider: null,
      requestProfile: 'test',
      assignmentSessionId: session.id,
    });
    expect(await listed()).toEqual([session.id]);
  });

  it('keeps a session whose source was attached, and hides another for the same learner', async () => {
    const source = await createMixedSourceConfirmationFixture({
      workingVersion: 1,
      contentHash: 'a'.repeat(64),
      mappingWorkingVersion: 1,
      mappingContentHash: 'a'.repeat(64),
    });
    const repository = await import('../src/domain/assignment-session-repository.js');
    await repository.confirmStudentAssignmentSession({
      userId: source.userId,
      requestId: randomUUID(),
      studentId: source.studentId,
      lessonId: null,
    });
    const listedIds = async () =>
      (await repository.listAssignmentSessionsForUser(source.userId, 50)).map((item) => item.id);
    expect(await listedIds()).toEqual([source.sessionId]);
    await confirmMixedSource(repository, source);
    expect(await listedIds()).toEqual([source.sessionId]);
    expect(await repository.countAssignmentSessionsForUser(source.userId)).toBe(1);
  });

  it('keeps a session that an unlinked recording may belong to', async () => {
    const { studentId, start, listed } = await setup();
    const session = await start();
    const createdAt = (value: string) =>
      sql('UPDATE assignment_sessions SET created_at = $2 WHERE id = $1', [session.id, value]);
    const forget = () => sql('DELETE FROM recordings WHERE student_id = $1', [studentId]);

    await createdAt('2026-12-30T10:00:00Z');
    await insertRecording(studentId, 'upload', '2026-12-30T11:00:00Z');
    expect(await listed()).toEqual([session.id]);
    await forget();
    await insertRecording(studentId, 'upload', '2026-12-31T11:00:00Z');
    expect(await listed()).toEqual([]);

    // Uploads after the cutoff name their assignment, so an unnamed one is someone else's.
    await createdAt('2027-01-02T10:00:00Z');
    await forget();
    await insertRecording(studentId, 'upload', '2027-01-02T11:00:00Z');
    expect(await listed()).toEqual([]);
    // A pasted transcript has no upload record at any date.
    await insertRecording(studentId, 'manual_transcript', '2027-01-02T11:00:00Z');
    expect(await listed()).toEqual([session.id]);
  });
});
