import './support/bootstrap-pg-test-env.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';

import type { GenerateDraftResponse } from '@esl-pipeline/contracts';

import {
  deliverGeneratedDraft,
  matchesAcceptedDraft,
} from '../src/application/deliver-generated-draft.js';
import {
  confirmAssignmentSessionStepPersistence,
  getAssignmentGenerationRecovery,
  getAssignmentSessionByIdForUser,
  lockGenerationTarget,
  updateAssignmentSessionRecovery,
} from '../src/domain/assignment-session-repository.js';
import {
  getDraftById,
  insertDraft,
  updateDraftWorkingContent,
} from '../src/domain/draft-repository.js';
import {
  finishHomeworkRun,
  getHomeworkModel,
  readHomeworkRun,
  recentHomeworkRuns,
  setHomeworkModel,
  startHomeworkRun,
} from '../src/domain/homework-generations.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import type { TranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { freshAssignmentFixture } from './assignment-v1.test-harness.js';
import { requirePgTestEnv } from './support/test-env.js';

requirePgTestEnv();
afterAll(closePgPool);

async function createPackageLineage() {
  const [student, user, workspace, recording, transcript, prompt] = Array.from({ length: 6 }, () =>
    randomUUID(),
  ) as [string, string, string, string, string, string];
  await withPgClient(async (c) => {
    await c.query('DELETE FROM homework_generation_settings');
    await c.query("INSERT INTO users(id,email,password_hash) VALUES ($1,$2,'hash')", [
      user,
      user + '@example.test',
    ]);
    await c.query("INSERT INTO workspaces(id,name) VALUES ($1,'Test')", [workspace]);
    await c.query(
      "INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'member')",
      [workspace, user],
    );
    await c.query("INSERT INTO students(id,workspace_id,student) VALUES ($1,$2,'Test')", [
      student,
      workspace,
    ]);
    await c.query(
      "INSERT INTO recordings(id,student_id,source,storage_uri,bytes,status) VALUES ($1,$2,'upload','memory://test',12,'ingested')",
      [recording, student],
    );
    await c.query(
      "INSERT INTO transcripts(id,recording_id,storage_uri,working_version,content_hash) VALUES ($1,$2,'memory://transcript',1,$3)",
      [transcript, recording, 'a'.repeat(64)],
    );
    await c.query(
      "INSERT INTO prompt_packages(id,recording_id,transcript_id,template_version,resolved_template_version_label,storage_uri) VALUES ($1,$2,$3,'v1','revision-42','memory://prompt')",
      [prompt, recording, transcript],
    );
  });
  return { student, user, workspace, recording, transcript, prompt };
}

/** An assignment with a confirmed lesson and context, and two packages that tabs can generate from. */
async function createAssignment() {
  const { student, user, workspace, recording, transcript, prompt } = await createPackageLineage();
  const id = randomUUID();
  const other = randomUUID();
  const source = {
    lessonId: null,
    recordingId: recording,
    transcriptId: transcript,
    transcriptWorkingVersion: 1,
    transcriptStorageUri: 'memory://transcript',
    transcriptHash: 'a'.repeat(64),
    sourceIdentityKind: 'manual_transcript',
    sourceFingerprintScheme: 'test',
    sourceFingerprint: 'b'.repeat(64),
  };
  const context = { teacherNotes: null, profileRevisionId: null, profileRevisionHash: null };
  const confirmed = { student: { studentId: student }, source, context, create: null };
  await withPgClient(async (c) => {
    await c.query(
      `INSERT INTO prompt_packages(id,recording_id,transcript_id,template_version,storage_uri)
       VALUES ($1,$2,$3,'v1','memory://other')`,
      [other, recording, transcript],
    );
    await c.query(
      `UPDATE prompt_packages SET student_id=$1, request_envelope='{"promptVersion":"assignment_v1"}'
       WHERE recording_id=$2`,
      [student, recording],
    );
    await c.query(
      `INSERT INTO assignment_sessions(id,user_id,student_id,recording_id,transcript_id,prompt_package_id,confirmed_step,confirmed_snapshot)
       VALUES ($1,$2,$3,$4,$5,$6,'context',$7)`,
      [id, user, student, recording, transcript, prompt, JSON.stringify(confirmed)],
    );
    await c.query('UPDATE prompt_packages SET assignment_session_id=$1 WHERE recording_id=$2', [
      id,
      recording,
    ]);
    await c.query(
      `INSERT INTO assignment_source_bindings(id,workspace_id,user_id,student_id,assignment_session_id,
         source_identity_kind,source_fingerprint_scheme,source_fingerprint,binding_role,recording_id,transcript_id)
       VALUES ($1,$2,$3,$4,$5,'manual_transcript','test',$6,'confirmed',$7,$8)`,
      [randomUUID(), workspace, user, student, id, source.sourceFingerprint, recording, transcript],
    );
  });
  const revision = () =>
    withPgClient(
      async (c) =>
        (await c.query('SELECT revision FROM assignment_sessions WHERE id=$1', [id])).rows[0]
          .revision as number,
    );
  const save = async (patch: Parameters<typeof updateAssignmentSessionRecovery>[0]['patch']) =>
    updateAssignmentSessionRecovery({
      id,
      userId: user,
      expectedRevision: await revision(),
      patch,
    });
  const start = (promptPackageId: string, run = randomUUID()) =>
    startHomeworkRun(run, user, promptPackageId, 240000);
  return { id, user, workspace, student, transcript, prompt, other, save, start };
}

it('pins the global choice per run, guards concurrent dispatch and restricts recovered content to the current owner', async () => {
  const { user, prompt } = await createPackageLineage();
  const first = randomUUID(),
    second = randomUUID(),
    third = randomUUID();
  try {
    expect(await getHomeworkModel()).toBe('gpt-6.3-astra');
    expect(await startHomeworkRun(first, user, prompt, 240000)).toEqual({
      model: 'gpt-6.3-astra',
    });
    await setHomeworkModel('gpt-6.1-sol');
    expect(await readHomeworkRun(first, user, prompt)).toMatchObject({ status: 'running' });
    await withPgClient((c) =>
      c.query(
        "UPDATE homework_generations SET started_at=now()-interval '3 minutes',heartbeat_at=now()-interval '1 minute' WHERE id=$1",
        [first],
      ),
    );
    expect(await readHomeworkRun(first, user, prompt)).toMatchObject({ status: 'checking' });
    expect(await startHomeworkRun(second, user, prompt, 240000)).toEqual({
      conflict: 'generation_in_progress',
    });
    await finishHomeworkRun(
      first,
      {
        text: 'private draft',
        provider: 'openai',
        model: 'gpt-6.3-astra',
        quota: { source: 'hybrid', lastUpdatedAt: new Date().toISOString() },
      },
      {
        model: 'gpt-6.3-astra-2026-12-01',
        providerRequestId: 'resp_test',
        usage: { inputTokens: 50, outputTokens: 4 },
      },
    );
    expect(await readHomeworkRun(first, randomUUID(), prompt)).toBeNull();
    expect(await readHomeworkRun(first, user, prompt)).toMatchObject({
      status: 'succeeded',
      result: { text: 'private draft' },
    });
    expect(await startHomeworkRun(second, user, prompt, 240000)).toEqual({
      model: 'gpt-6.1-sol',
    });
    await finishHomeworkRun(second, null, undefined);
    expect(await readHomeworkRun(second, user, prompt)).toEqual({
      status: 'failed',
      durationMs: expect.any(Number),
    });
    const rejected = randomUUID();
    await startHomeworkRun(rejected, user, prompt, 240000);
    await finishHomeworkRun(rejected, null, { usage: { totalTokens: 36 } });
    expect(await readHomeworkRun(rejected, user, prompt)).toMatchObject({
      status: 'failed',
      failureCode: 'generation_output_unusable',
    });
    await setHomeworkModel('gpt-5.6-luna');
    expect(await getHomeworkModel()).toBe('gpt-5.6-luna');
    expect(await startHomeworkRun(third, user, prompt, 240000)).toEqual({
      model: 'gpt-5.6-luna',
    });
    await finishHomeworkRun(
      third,
      {
        text: 'luna draft',
        provider: 'openai',
        model: 'gpt-5.6-luna',
        quota: { source: 'hybrid', lastUpdatedAt: new Date().toISOString() },
      },
      {
        model: 'gpt-5.6-luna-2026-07-01',
        providerRequestId: 'resp_luna',
        usage: { inputTokens: 30, outputTokens: 12 },
      },
    );
    const recent = await recentHomeworkRuns();
    expect(recent.find((r) => r.id === first)).toMatchObject({
      actualModel: 'gpt-6.3-astra-2026-12-01',
      requestedModel: 'gpt-6.3-astra',
      responseId: 'resp_test',
      tokens: 54,
      promptVersion: 'revision-42',
    });
    expect(recent.find((r) => r.id === third)).toMatchObject({
      actualModel: 'gpt-5.6-luna-2026-07-01',
      requestedModel: 'gpt-5.6-luna',
      responseId: 'resp_luna',
      tokens: 42,
      promptVersion: 'revision-42',
    });
    expect(JSON.stringify(recent)).not.toContain('private draft');
    await withPgClient((c) =>
      c.query('DELETE FROM workspace_memberships WHERE user_id=$1', [user]),
    );
    expect(await readHomeworkRun(first, user, prompt)).toBeNull();
  } finally {
    await withPgClient((c) => c.query('DELETE FROM homework_generation_settings'));
  }
});

it('runs one generation per assignment when tabs use different packages, and keeps its place', async () => {
  const { id, prompt, other, save, start } = await createAssignment();
  const run = randomUUID();
  expect(await start(prompt, run)).toHaveProperty('model');
  expect(await start(other)).toEqual({ conflict: 'generation_in_progress' });
  await expect(save({ promptPackageId: other, draftId: null })).rejects.toMatchObject({
    code: 'ASSIGNMENT_GENERATION_IN_PROGRESS',
  });
  await expect(save({ teacherNotes: 'Still editable' })).resolves.toMatchObject({
    promptPackageId: prompt,
  });

  // A crashed server must not lock the assignment for good.
  await withPgClient((c) =>
    c.query(
      `UPDATE homework_generations SET heartbeat_at=now()-interval '1 hour', reclaim_after=now()-interval '1 minute' WHERE id=$1`,
      [run],
    ),
  );
  await expect(save({ promptPackageId: other, draftId: null })).resolves.toMatchObject({
    promptPackageId: other,
  });
  expect(await start(prompt)).toEqual({ conflict: 'generation_superseded' });

  // Whichever tab commits first, at most one generation starts and it stays the current one.
  let total = 0;
  for (let round = 0; round < 10; round++) {
    const next = round % 2 ? prompt : other;
    await save({ promptPackageId: next, draftId: null });
    const results = await Promise.allSettled([
      start(next),
      save({ promptPackageId: next === prompt ? other : prompt, draftId: null }),
      start(next === prompt ? other : prompt),
      start(next),
    ]);
    const started = results.filter((r) => r.status === 'fulfilled' && 'model' in r.value);
    const active = await withPgClient((c) =>
      c.query(
        `UPDATE homework_generations g SET status='failed', finished_at=now()
          FROM prompt_packages p JOIN assignment_sessions s ON s.id=p.assignment_session_id
          WHERE p.id=g.prompt_package_id AND s.id=$1 AND g.status='running' AND g.reclaim_after > now()
          RETURNING g.prompt_package_id=s.prompt_package_id AS current`,
        [id],
      ),
    );
    expect(started.length).toBeLessThanOrEqual(1);
    expect(active.rows).toEqual(started.map(() => ({ current: true })));
    total += started.length;
  }
  expect(total).toBeGreaterThan(0);
});

it('keeps a paid answer until it is attached, then offers the draft a failed replacement left behind', async () => {
  const { id, user, student, prompt, other, save, start } = await createAssignment();
  const recovery = () => getAssignmentGenerationRecovery(id, user);
  const draftOf = (promptPackageId: string, contentHash: string) =>
    insertDraft({
      promptPackageId,
      studentId: student,
      format: 'assignment_v1',
      storageUri: `memory://draft/content/${contentHash}.json`,
      workingVersion: 1,
      contentHash,
      createdBy: user,
    });
  const waiting = { code: 'ASSIGNMENT_GENERATION_RESULT_WAITING' };

  const paid = randomUUID();
  await start(prompt, paid);
  expect(await recovery()).toEqual({ runId: paid, runPromptPackageId: prompt, draft: null });
  await finishHomeworkRun(
    paid,
    {
      text: 'paid answer',
      provider: 'openai',
      model: 'gpt-6.3-astra',
      quota: { source: 'hybrid', lastUpdatedAt: new Date().toISOString() },
    },
    { providerRequestId: 'resp_paid' },
  );

  // Any tab can find the answer, and none can replace it or pay for the same one again.
  expect(await recovery()).toEqual({ runId: paid, runPromptPackageId: prompt, draft: null });
  expect(await getAssignmentGenerationRecovery(id, randomUUID())).toBeNull();
  expect(await start(prompt)).toEqual({ conflict: 'generation_result_waiting' });
  await expect(save({ promptPackageId: other, draftId: null })).rejects.toMatchObject(waiting);

  // Linking a lesson would make the answer unusable, so it waits too.
  await expect(save({ lessonId: randomUUID() })).rejects.toMatchObject(waiting);

  // Two tabs that save the same answer share one draft.
  const [draft, again] = await Promise.all([
    draftOf(prompt, 'c'.repeat(64)),
    draftOf(prompt, 'c'.repeat(64)),
  ]);
  expect(again.id).toBe(draft.id);
  const saved = { id: draft.id, promptPackageId: prompt };
  expect(await recovery()).toEqual({ runId: null, draft: saved });
  await expect(save({ promptPackageId: other, draftId: null })).rejects.toMatchObject(waiting);
  await save({ promptPackageId: prompt, draftId: draft.id });
  expect(await recovery()).toEqual({ runId: null, draft: null });

  // An attached draft can be replaced. When that fails, the draft can come back.
  await save({ promptPackageId: other, draftId: null });
  const failed = randomUUID();
  await start(other, failed);
  expect(await recovery()).toEqual({ runId: failed, runPromptPackageId: other, draft: null });
  await finishHomeworkRun(failed, null, undefined);
  expect(await recovery()).toEqual({ runId: null, draft: saved });
  const setNotes = (notes: string) =>
    withPgClient((c) =>
      c.query(
        `UPDATE assignment_sessions SET confirmed_snapshot=jsonb_set(confirmed_snapshot,'{context,teacherNotes}',$2) WHERE id=$1`,
        [id, notes],
      ),
    );
  await setNotes('"Another focus"');
  expect(await recovery()).toEqual({ runId: null, draft: null });
  await setNotes('null');
  await expect(save({ promptPackageId: prompt, draftId: draft.id })).resolves.toMatchObject({
    draftId: draft.id,
  });

  // An answer past its retention no longer blocks a new generation.
  await save({ promptPackageId: prompt, draftId: null });
  expect(await start(prompt)).toEqual({ conflict: 'generation_result_waiting' });
  await withPgClient((c) =>
    c.query(`UPDATE homework_generations SET finished_at=now()-interval '61 minutes' WHERE id=$1`, [
      paid,
    ]),
  );
  expect(await recovery()).toEqual({ runId: null, draft: saved });
  expect(await start(prompt)).toHaveProperty('model');
});

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
const uriOf = (draftId: string, hash: string) => `memory://drafts/${draftId}/content/${hash}.json`;
const storage = {
  putDraft: async ({ draftId, text }: { draftId: string; text: string }) => ({
    uri: uriOf(draftId, hashOf(text)),
    sha256: hashOf(text),
  }),
} as unknown as TranscriptionStorage;
const brokenStorage = {
  putDraft: () => Promise.reject(new Error('storage offline')),
} as unknown as TranscriptionStorage;

function answer(goal: string): GenerateDraftResponse {
  const assignment = freshAssignmentFixture();
  assignment.mission.goal = goal;
  return {
    text: JSON.stringify(assignment, null, 2),
    format: 'assignment_v1',
    validationContext: {
      inputKind: 'generate',
      studentName: assignment.metadata.student,
      suppliedUrls: [],
    },
    provider: 'openai',
    model: 'gpt-6.3-astra',
    quota: { source: 'hybrid', lastUpdatedAt: new Date().toISOString() },
  };
}

/**
 * Starts a generation that the server attaches itself, and the views that tutors see. A replacement
 * has its own prompt, as every new click makes one.
 */
async function createServerOwnedAssignment() {
  const base = await createAssignment();
  const { id, user, prompt } = base;
  const generate = (
    replaces: { draftId: string; workingVersion: number } | null = null,
    run = randomUUID(),
    promptPackageId = replaces ? base.other : prompt,
  ) =>
    startHomeworkRun(run, user, promptPackageId, 240000, {
      replaces,
      accepts: async (client) => {
        const target = await lockGenerationTarget(client, {
          sessionId: id,
          userId: user,
          promptPackageId,
        });
        return (
          target !== null &&
          matchesAcceptedDraft(target, promptPackageId, {
            draftId: replaces?.draftId ?? null,
            workingVersion: replaces?.workingVersion ?? null,
          })
        );
      },
    });
  const finish = (run: string, goal: string) =>
    finishHomeworkRun(run, answer(goal), { providerRequestId: `resp_${run}` });
  const session = async () => (await getAssignmentSessionByIdForUser(id, user))!;
  const edit = async (draftId: string, version: number) => {
    const contentHash = hashOf(randomUUID());
    return updateDraftWorkingContent({
      id: draftId,
      expectedWorkingVersion: version,
      storageUri: uriOf(draftId, contentHash),
      contentHash,
    });
  };
  const first = async () => {
    const run = randomUUID();
    expect(await generate(null, run)).toHaveProperty('model');
    await finish(run, 'First version');
    const delivery = await deliverGeneratedDraft(run, storage);
    return { run, draftId: delivery!.draftId! };
  };
  return { ...base, generate, finish, session, edit, first };
}

const ageRuns = (run: string) =>
  withPgClient((c) =>
    c.query(
      `UPDATE homework_generations SET started_at=started_at-interval '2 hours',
         heartbeat_at=heartbeat_at-interval '2 hours', reclaim_after=reclaim_after-interval '2 hours',
         finished_at=finished_at-interval '2 hours' WHERE id=$1`,
      [run],
    ),
  );

const editTranscript = (transcript: string) =>
  withPgClient((c) =>
    c.query('UPDATE transcripts SET working_version=2, content_hash=$2 WHERE id=$1', [
      transcript,
      'd'.repeat(64),
    ]),
  );

it('attaches a generated draft once, without its page, and keeps it past the answer retention', async () => {
  const { user, prompt, generate, finish, session } = await createServerOwnedAssignment();
  const run = randomUUID();
  expect(await generate(null, run)).toHaveProperty('model');
  expect((await session()).generation).toEqual({
    runId: run,
    promptPackageId: prompt,
    status: 'running',
  });
  await finish(run, 'First version');
  // An answer alone is not a draft yet.
  expect(await session()).toMatchObject({
    draftId: null,
    generation: { runId: run, status: 'answered' },
  });

  const deliveries = await Promise.all([
    deliverGeneratedDraft(run, storage),
    deliverGeneratedDraft(run, storage),
  ]);
  expect(deliveries[0]).toEqual({ state: 'attached', draftId: run });
  expect(deliveries[1]).toEqual(deliveries[0]);
  const attached = await session();
  expect(attached).toMatchObject({ draftId: run, generation: null, confirmedStep: 'context' });
  expect(attached.confirmed.create).toBeNull();

  await ageRuns(run);
  // The same screen, still without this draft, may not pay again.
  expect(await generate()).toEqual({ conflict: 'generation_superseded' });
  expect(await deliverGeneratedDraft(run, storage)).toEqual(deliveries[0]);
  const status = await readHomeworkRun(run, user, prompt);
  expect(status).toMatchObject({ status: 'succeeded', delivery: deliveries[0] });
  expect(status).not.toHaveProperty('result');
  expect((await session()).revision).toBe(attached.revision);
});

it('replaces only the draft version that the tutor agreed to replace', async () => {
  const { id, user, transcript, prompt, other, generate, finish, session, edit, first, save } =
    await createServerOwnedAssignment();
  const { draftId } = await first();

  const replacement = randomUUID();
  await generate({ draftId, workingVersion: 1 }, replacement);
  // Another tab without any memory of this run can find it.
  expect(await getAssignmentGenerationRecovery(id, user)).toEqual({
    runId: replacement,
    runPromptPackageId: other,
    draft: null,
  });
  // Until then the assignment keeps the draft and the prompt that it has.
  expect(await session()).toMatchObject({
    draftId,
    promptPackageId: prompt,
    generation: { runId: replacement, promptPackageId: other, status: 'running' },
  });
  await finish(replacement, 'Second version');
  expect(await deliverGeneratedDraft(replacement, storage)).toEqual({ state: 'attached', draftId });
  expect(await getDraftById(draftId)).toMatchObject({ workingVersion: 2, promptPackageId: other });
  expect(await session()).toMatchObject({ draftId, promptPackageId: other, generation: null });
  // The tab that still shows version 1 cannot save over it.
  await expect(edit(draftId, 1)).rejects.toMatchObject({ code: 'ARTIFACT_WORKING_CONFLICT' });

  // A tab that still shows version 1 is refused before the AI is asked.
  expect(await generate({ draftId, workingVersion: 1 })).toEqual({
    conflict: 'generation_superseded',
  });

  const late = randomUUID();
  await generate({ draftId, workingVersion: 2 }, late, prompt);
  const edited = await edit(draftId, 2);
  await finish(late, 'Third version');
  expect(await deliverGeneratedDraft(late, storage)).toEqual({ state: 'set_aside', draftId: late });
  expect(await getDraftById(draftId)).toMatchObject({
    workingVersion: 3,
    contentHash: edited.contentHash,
  });
  expect(await session()).toMatchObject({
    draftId,
    generation: { runId: late, status: 'set_aside' },
  });

  // Both versions stay reachable, whichever one is open.
  const recovery = () => getAssignmentGenerationRecovery(id, user);
  expect(await recovery()).toEqual({ runId: null, draft: { id: late, promptPackageId: prompt } });
  await save({ promptPackageId: prompt, draftId: late });
  expect(await recovery()).toEqual({
    runId: null,
    draft: { id: draftId, promptPackageId: other },
  });
  // Neither is offered for a lesson that has been edited since.
  await editTranscript(transcript);
  expect(await recovery()).toEqual({ runId: null, draft: null });
});

it('does not attach a draft of a lesson that was edited while it was generated', async () => {
  const { transcript, generate, finish, session } = await createServerOwnedAssignment();
  const run = randomUUID();
  await generate(null, run);
  await editTranscript(transcript);
  await finish(run, 'Outdated');
  expect(await deliverGeneratedDraft(run, storage)).toEqual({ state: 'set_aside', draftId: run });
  expect((await session()).draftId).toBeNull();
  expect(await generate()).toEqual({ conflict: 'generation_superseded' });
});

it('keeps a paid answer until storage accepts it and refuses to pay again meanwhile', async () => {
  const { prompt, generate, finish, session, other, save } = await createServerOwnedAssignment();
  const run = randomUUID();
  await generate(null, run);
  await finish(run, 'Paid');
  await expect(deliverGeneratedDraft(run, brokenStorage)).rejects.toThrow('storage offline');
  await ageRuns(run);
  // Any start clears old answers, but not this one.
  expect(await generate()).toEqual({ conflict: 'generation_result_waiting' });
  await expect(save({ promptPackageId: other, draftId: null })).rejects.toMatchObject({
    code: 'ASSIGNMENT_GENERATION_RESULT_WAITING',
  });
  expect((await session()).generation).toEqual({
    runId: run,
    promptPackageId: prompt,
    status: 'answered',
  });
  expect(await deliverGeneratedDraft(run, storage)).toEqual({ state: 'attached', draftId: run });
});

it.each([
  'another lesson source',
  'another lesson source under an attached draft',
  'another teaching context',
])('finds and settles a waiting answer after %s, then generates again', async (change) => {
  const { id, user, workspace, student, prompt, other, generate, finish, session, first, save } =
    await createServerOwnedAssignment();
  const replaced = change.endsWith('attached draft') ? (await first()).draftId : null;
  const confirm = async (step: 'source' | 'context') => {
    const { revision: expectedRevision, recordingId, transcriptId } = await session();
    return confirmAssignmentSessionStepPersistence({
      id,
      userId: user,
      lessonMemory: {
        schemaVersion: 'test',
        provider: 'openai',
        model: 'test-model',
        requestedAt: new Date(),
      },
      request:
        step === 'source'
          ? {
              step,
              expectedRevision,
              lessonId: null,
              recordingId: recordingId!,
              transcriptId: transcriptId!,
              transcriptWorkingVersion: 1,
            }
          : {
              step,
              expectedRevision,
              teacherNotes: 'New focus',
              profileRevisionId: null,
              profileRevisionHash: null,
              continueWithoutAnalysis: true,
            },
    });
  };
  const run = randomUUID();
  const runPackage = replaced ? other : prompt;
  await generate(replaced ? { draftId: replaced, workingVersion: 1 } : null, run);
  if (change === 'another teaching context') {
    // Only a run that looks dead lets the tutor move on. Its answer can still arrive.
    await ageRuns(run);
    await confirm('context');
    expect((await session()).generation).toBeNull();
  } else {
    const [recordingId, transcriptId] = [randomUUID(), randomUUID()];
    await withPgClient(async (c) => {
      await c.query(
        `INSERT INTO recordings(id,student_id,workspace_id,source,storage_uri,bytes,status,
           source_identity_kind,source_fingerprint_scheme,source_fingerprint)
         VALUES ($1,$2,$3,'manual_transcript','memory://new',12,'transcribed','manual_transcript','test',$4)`,
        [recordingId, student, workspace, hashOf(recordingId)],
      );
      await c.query(
        "INSERT INTO transcripts(id,recording_id,storage_uri,working_version,content_hash) VALUES ($1,$2,'memory://new',1,$3)",
        [transcriptId, recordingId, 'e'.repeat(64)],
      );
    });
    await save({ recordingId, transcriptId });
    // The run is still visible while it works.
    expect((await session()).generation).toMatchObject({ runId: run, status: 'running' });
  }
  await finish(run, 'Outdated');
  await expect(deliverGeneratedDraft(run, brokenStorage)).rejects.toThrow('storage offline');

  // It blocks this assignment, so its owner can find it wherever the assignment points now.
  const before = await session();
  expect(before.generation).toEqual({
    runId: run,
    promptPackageId: runPackage,
    status: 'answered',
  });
  await expect(
    change === 'another teaching context'
      ? save({ promptPackageId: other, draftId: null })
      : confirm('source'),
  ).rejects.toMatchObject({ code: 'ASSIGNMENT_GENERATION_RESULT_WAITING' });
  expect(await getAssignmentGenerationRecovery(id, user)).toEqual({
    runId: run,
    runPromptPackageId: runPackage,
    draft: null,
  });
  expect(await getAssignmentGenerationRecovery(id, randomUUID())).toBeNull();
  expect(await readHomeworkRun(run, randomUUID(), runPackage)).toBeNull();

  expect(await deliverGeneratedDraft(run, storage)).toEqual({ state: 'set_aside', draftId: run });
  expect(await session()).toMatchObject({
    revision: before.revision,
    recordingId: before.recordingId,
    promptPackageId: before.promptPackageId,
    draftId: replaced,
  });
  // The outdated answer is not offered, and the next click may pay for a new one.
  expect(await getAssignmentGenerationRecovery(id, user)).toEqual({ runId: null, draft: null });
  if (change !== 'another teaching context') {
    // The page saves its lesson first, while the session still names the old source's prompt.
    await save({ lessonId: null });
    await confirm('source');
  }
  await confirm('context');
  const next = randomUUID();
  await withPgClient((c) =>
    c.query(
      `INSERT INTO prompt_packages(id,assignment_session_id,student_id,recording_id,transcript_id,notes,
         template_version,storage_uri,request_envelope)
       SELECT $1,id,student_id,recording_id,transcript_id,'New focus','v1','memory://next',
         '{"promptVersion":"assignment_v1"}' FROM assignment_sessions WHERE id=$2`,
      [next, id],
    ),
  );
  await save({ promptPackageId: next, draftId: null });
  expect(await generate(null, randomUUID(), next)).toHaveProperty('model');
});

it('does not bring back an outdated answer that its page has to save', async () => {
  const { id, user, prompt, other, save, start, session } = await createServerOwnedAssignment();
  const run = randomUUID();
  await start(prompt, run);
  await ageRuns(run);
  await save({ promptPackageId: other, draftId: null });
  await finishHomeworkRun(run, answer('Late'), undefined);
  expect((await session()).generation).toBeNull();
  expect(await getAssignmentGenerationRecovery(id, user)).toEqual({ runId: null, draft: null });
  expect(await start(other)).toHaveProperty('model');
});

it('stops waiting for an answer that an older release cleared', async () => {
  const { generate, finish, session } = await createServerOwnedAssignment();
  const run = randomUUID();
  await generate(null, run);
  await finish(run, 'Paid');
  await withPgClient((client) =>
    client.query('UPDATE homework_generations SET result = NULL WHERE id = $1', [run]),
  );
  expect(await deliverGeneratedDraft(run, storage)).toBeNull();
  expect((await session()).generation).toMatchObject({ runId: run, status: 'failed' });
  expect(await generate()).toHaveProperty('model');
});

it('reports an interrupted generation and never lets its late answer replace a newer one', async () => {
  const { generate, finish, session } = await createServerOwnedAssignment();
  const lost = randomUUID();
  await generate(null, lost);
  await ageRuns(lost);
  expect(await session()).toMatchObject({
    draftId: null,
    generation: { runId: lost, status: 'interrupted' },
  });

  const retry = randomUUID();
  expect(await generate(null, retry)).toHaveProperty('model');
  await finish(lost, 'Late');
  expect(await deliverGeneratedDraft(lost, storage)).toEqual({ state: 'set_aside', draftId: lost });
  expect(await session()).toMatchObject({
    draftId: null,
    generation: { runId: retry, status: 'running' },
  });
  await finish(retry, 'Current');
  expect(await deliverGeneratedDraft(retry, storage)).toEqual({
    state: 'attached',
    draftId: retry,
  });

  // A failed replacement leaves the draft alone and says so until the draft is saved again.
  const failed = randomUUID();
  await generate({ draftId: retry, workingVersion: 1 }, failed);
  await finishHomeworkRun(failed, null, undefined);
  expect(await session()).toMatchObject({
    draftId: retry,
    generation: { runId: failed, status: 'failed' },
  });
});
