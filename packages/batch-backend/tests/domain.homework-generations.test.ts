import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';

import {
  getAssignmentGenerationRecovery,
  updateAssignmentSessionRecovery,
} from '../src/domain/assignment-session-repository.js';
import { insertDraft } from '../src/domain/draft-repository.js';
import {
  finishHomeworkRun,
  getHomeworkModel,
  readHomeworkRun,
  recentHomeworkRuns,
  setHomeworkModel,
  startHomeworkRun,
} from '../src/domain/homework-generations.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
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
      "INSERT INTO transcripts(id,recording_id,storage_uri) VALUES ($1,$2,'memory://transcript')",
      [transcript, recording],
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
  return { id, user, student, prompt, other, save, start };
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
  expect(await recovery()).toEqual({ runId: paid, draft: null });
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
  expect(await recovery()).toEqual({ runId: paid, draft: null });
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
  expect(await recovery()).toEqual({ runId: failed, draft: null });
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
