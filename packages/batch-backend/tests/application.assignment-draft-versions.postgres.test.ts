import './support/bootstrap-pg-test-env.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';

import type {
  AssignmentDraftVersion,
  AssignmentDraftVersionPage,
  AssignmentDraftVersionPreview,
  GenerateDraftResponse,
  RestoreAssignmentDraftVersionRequest,
  RestoreAssignmentDraftVersionResponse,
} from '@esl-pipeline/contracts';

import { listAssignmentDraftVersions } from '../src/application/assignment-draft-versions.js';
import { deliverGeneratedDraft } from '../src/application/deliver-generated-draft.js';
import { getDraft } from '../src/application/get-draft.js';
import { stitchPromptEnvelope } from '../src/application/prompt-assembly.js';
import { updateDraft } from '../src/application/update-draft.js';
import {
  confirmAssignmentSessionStepPersistence,
  getAssignmentGenerationRecovery,
  getAssignmentSessionByIdForUser,
  lockGenerationTarget,
} from '../src/domain/assignment-session-repository.js';
import { keepWorkingVersion } from '../src/domain/draft-repository.js';
import { finishHomeworkRun, startHomeworkRun } from '../src/domain/homework-generations.js';
import { closePgPool, withPgClient } from '../src/infrastructure/db.js';
import { registerAssignmentDraftVersionRoutes } from '../src/transport/extended-routes/assignment-draft-version-routes.js';
import { freshAssignmentFixture } from './assignment-v1.test-harness.js';
import { requirePgTestEnv } from './support/test-env.js';

requirePgTestEnv();

const app = Fastify();
registerAssignmentDraftVersionRoutes(app, {
  authenticate: async (request, reply) => {
    const id = request.headers.user;
    if (!id) return reply.code(401).send();
    Object.assign(request, { user: { id, role: 'user' } });
  },
});
let uploads: string;
const uploadDir = process.env.FILESYSTEM_UPLOAD_DIR;
beforeAll(async () => {
  uploads = await mkdtemp(path.join(tmpdir(), 'esl-draft-versions-'));
  process.env.FILESYSTEM_UPLOAD_DIR = uploads;
});
afterAll(async () => {
  if (uploadDir === undefined) delete process.env.FILESYSTEM_UPLOAD_DIR;
  else process.env.FILESYSTEM_UPLOAD_DIR = uploadDir;
  await app.close();
  await closePgPool();
  await rm(uploads, { recursive: true, force: true });
});

const sql = (text: string, values: unknown[] = []) =>
  withPgClient(async (client) => (await client.query(text, values)).rows);
const hashOf = (text: string) => createHash('sha256').update(text).digest('hex');
const TRANSCRIPT = 'a'.repeat(64);

function lessonText(goal: string): string {
  const assignment = freshAssignmentFixture();
  assignment.mission.goal = goal;
  return JSON.stringify(assignment);
}

/** One tutor's assignment with a confirmed lesson and context, driven as its pages drive it. */
async function createAssignment() {
  const [user, workspace, student, recording, transcript, id] = Array.from({ length: 6 }, () =>
    randomUUID(),
  ) as [string, string, string, string, string, string];
  const fingerprint = hashOf(recording);
  await sql("INSERT INTO users(id,email,password_hash) VALUES ($1,$2,'x')", [
    user,
    `${user}@example.test`,
  ]);
  await sql("INSERT INTO workspaces(id,name) VALUES ($1,'Test')", [workspace]);
  await sql(
    "INSERT INTO workspace_memberships(workspace_id,user_id,role) VALUES ($1,$2,'member')",
    [workspace, user],
  );
  await sql('INSERT INTO students(id,workspace_id,student) VALUES ($1,$2,$3)', [
    student,
    workspace,
    'Student',
  ]);
  await sql(
    `INSERT INTO recordings(id,student_id,workspace_id,source,storage_uri,bytes,status,
       source_identity_kind,source_fingerprint_scheme,source_fingerprint)
     VALUES ($1,$2,$3,'manual_transcript','memory://test',12,'transcribed','manual_transcript','test',$4)`,
    [recording, student, workspace, fingerprint],
  );
  await sql(
    "INSERT INTO transcripts(id,recording_id,storage_uri,working_version,content_hash) VALUES ($1,$2,'memory://transcript',1,$3)",
    [transcript, recording, TRANSCRIPT],
  );
  const confirmed = {
    student: { studentId: student },
    source: {
      lessonId: null,
      recordingId: recording,
      transcriptId: transcript,
      transcriptWorkingVersion: 1,
      transcriptStorageUri: 'memory://transcript',
      transcriptHash: TRANSCRIPT,
      sourceIdentityKind: 'manual_transcript',
      sourceFingerprintScheme: 'test',
      sourceFingerprint: fingerprint,
    },
    context: { teacherNotes: null, profileRevisionId: null, profileRevisionHash: null },
    create: null,
  };
  await sql(
    `INSERT INTO assignment_sessions(id,user_id,student_id,recording_id,transcript_id,confirmed_step,confirmed_snapshot)
     VALUES ($1,$2,$3,$4,$5,'context',$6)`,
    [id, user, student, recording, transcript, JSON.stringify(confirmed)],
  );
  await sql(
    `INSERT INTO assignment_source_bindings(id,workspace_id,user_id,student_id,assignment_session_id,
       source_identity_kind,source_fingerprint_scheme,source_fingerprint,binding_role,recording_id,transcript_id)
     VALUES ($1,$2,$3,$4,$5,'manual_transcript','test',$6,'confirmed',$7,$8)`,
    [randomUUID(), workspace, user, student, id, fingerprint, recording, transcript],
  );

  const session = async () => (await getAssignmentSessionByIdForUser(id, user))!;
  /** A prompt for the confirmed context, as Generate and "use as basis" prepare it. */
  const prepare = async (pinned: string | null = TRANSCRIPT) => {
    const promptPackageId = randomUUID();
    const notes = (await session()).confirmed.context?.teacherNotes ?? null;
    const envelope = stitchPromptEnvelope({
      template: 'Create homework.',
      canonicalStudentName: freshAssignmentFixture().metadata.student,
      profile: '',
      studentMemorySnapshot: '',
      recentLessonMemory: '',
      recentHomeworkMemory: '',
      unresolvedIssues: '',
      transcript: 'First, then, finally.',
      notes,
    });
    await sql(
      `INSERT INTO prompt_packages(id,assignment_session_id,student_id,recording_id,transcript_id,notes,
         template_version,storage_uri,request_envelope,transcript_content_hash)
       SELECT $1,id,student_id,recording_id,transcript_id,$3,'v1','memory://prompt',$4,$5
       FROM assignment_sessions WHERE id=$2`,
      [promptPackageId, id, notes, JSON.stringify(envelope), pinned],
    );
    return promptPackageId;
  };
  const working = async () => {
    const { draftId } = await session();
    return draftId ? (await getDraft(draftId))! : null;
  };
  const start = async (pinned?: string | null) => {
    const [run, promptPackageId, shown] = [
      randomUUID(),
      await prepare(pinned),
      await working(),
    ] as const;
    if (!shown)
      await sql('UPDATE assignment_sessions SET prompt_package_id=$2 WHERE id=$1', [
        id,
        promptPackageId,
      ]);
    const replaces = shown && { draftId: shown.id, workingVersion: shown.workingVersion! };
    expect(
      await startHomeworkRun(run, user, promptPackageId, 240000, {
        replaces,
        accepts: async (client) =>
          (await lockGenerationTarget(client, { sessionId: id, userId: user, promptPackageId })) !==
          null,
      }),
    ).toHaveProperty('model');
    return run;
  };
  const answer = async (run: string, goal: string) => {
    const result = {
      text: lessonText(goal),
      format: 'assignment_v1',
      validationContext: {},
      provider: 'openai',
      model: 'test',
      quota: { source: 'hybrid', lastUpdatedAt: new Date().toISOString() },
    } as GenerateDraftResponse;
    await finishHomeworkRun(run, result, { model: 'model-reported', providerRequestId: run });
    return deliverGeneratedDraft(run);
  };
  const generate = async (goal: string, pinned?: string | null) => {
    const run = await start(pinned);
    await answer(run, goal);
    return run;
  };
  const edit = async (goal: string) => {
    const shown = (await working())!;
    return updateDraft({
      id: shown.id,
      text: lessonText(goal),
      expectedWorkingVersion: shown.workingVersion!,
    });
  };
  const confirmNotes = async (teacherNotes: string) =>
    confirmAssignmentSessionStepPersistence({
      id,
      userId: user,
      request: {
        step: 'context',
        expectedRevision: (await session()).revision,
        teacherNotes,
        profileRevisionId: null,
        profileRevisionHash: null,
        continueWithoutAnalysis: true,
      },
    });
  const confirmCreate = async () => {
    const shown = (await working())!;
    return confirmAssignmentSessionStepPersistence({
      id,
      userId: user,
      request: {
        step: 'create',
        expectedRevision: (await session()).revision,
        promptPackageId: shown.promptPackageId,
        draftId: shown.id,
        draftWorkingVersion: shown.workingVersion!,
      },
    });
  };

  const url = `/assignment-sessions/${id}/draft-versions`;
  const get = (suffix = '', as = user) =>
    app.inject({ method: 'GET', url: url + suffix, headers: { user: as } });
  const list = async () => (await get()).json<AssignmentDraftVersionPage>().versions;
  const goalOf = async (version: AssignmentDraftVersion) =>
    (await get(`/${version.id}`)).json<AssignmentDraftVersionPreview>().assignment.mission.goal;
  /** What the page sends for the state that it shows now. */
  const request = async (
    action: RestoreAssignmentDraftVersionRequest['action'] = 'restore',
    promptPackageId?: string,
  ): Promise<RestoreAssignmentDraftVersionRequest> => {
    const shown = await working();
    return {
      action,
      expectedRevision: (await session()).revision,
      expectedDraft: shown && { id: shown.id, workingVersion: shown.workingVersion! },
      ...(promptPackageId ? { promptPackageId } : {}),
    };
  };
  const post = (versionId: string, payload: RestoreAssignmentDraftVersionRequest, as = user) =>
    app.inject({
      method: 'POST',
      url: `${url}/${versionId}/restore`,
      headers: { user: as },
      payload,
    });
  const restore = async (versionId: string, payload: RestoreAssignmentDraftVersionRequest) => {
    const reply = await post(versionId, payload);
    expect(reply.statusCode, reply.body).toBe(200);
    return reply.json<RestoreAssignmentDraftVersionResponse>();
  };
  return {
    ...{ id, user, workspace, student, recording, transcript, session, prepare, working, start },
    ...{ answer, generate, edit, confirmNotes, confirmCreate, get, list, goalOf, request, post },
    ...{ restore },
  };
}

const refusal = (code: string, statusCode = 409) =>
  expect.objectContaining({ statusCode, body: expect.stringContaining(`"${code}"`) });
const runs = (id: string) =>
  sql(
    `SELECT g.id FROM homework_generations g JOIN prompt_packages p ON p.id=g.prompt_package_id
     WHERE p.assignment_session_id=$1`,
    [id],
  );
const ageRun = (run: string) =>
  sql(
    `UPDATE homework_generations SET finished_at=finished_at-interval '2 hours', result=NULL WHERE id=$1`,
    [run],
  );
/** The state that a release without stored versions leaves. */
const forgetVersions = (id: string) =>
  sql('DELETE FROM assignment_draft_versions WHERE assignment_session_id=$1', [id]);

it('keeps edits that a new generation replaces and brings them back once, unconfirmed', async () => {
  const a = await createAssignment();
  const first = await a.generate('First answer');
  await a.edit('Edited by hand');
  const second = await a.generate('Second answer');

  const versions = await a.list();
  expect(versions).toMatchObject([
    { id: second, origin: 'generated', model: 'model-reported', current: true, action: null },
    { origin: 'saved', model: null, current: false, action: 'restore' },
    { id: first, origin: 'generated', current: false, action: 'restore' },
  ]);
  const edited = versions[1]!;
  expect(edited).toMatchObject({ source: 'same', context: 'same', available: true });
  expect(await a.goalOf(edited)).toBe('Edited by hand');

  await a.confirmCreate();
  const before = (await a.working())!;
  const request = await a.request();
  const restored = await a.restore(edited.id, request);
  expect(restored.draft).toMatchObject({
    id: before.id,
    workingVersion: before.workingVersion! + 1,
    assignment: { mission: { goal: 'Edited by hand' } },
  });
  expect(restored.session).toMatchObject({
    revision: request.expectedRevision + 1,
    confirmedStep: 'context',
    confirmed: { create: null },
    shareJobId: null,
    draftId: before.id,
    promptPackageId: restored.draft.promptPackageId,
  });
  expect(await a.working()).toEqual(restored.draft);

  // The answer was lost and the page sends the same request again.
  const repeated = await a.restore(edited.id, request);
  expect(repeated.session.revision).toBe(restored.session.revision);
  expect(repeated.draft.workingVersion).toBe(restored.draft.workingVersion);

  // A later Create confirmation is not a successful retry of the earlier restore.
  await a.confirmCreate();
  expect(await a.post(edited.id, request)).toEqual(refusal('assignment_session_revision_conflict'));
  const afterConfirm = await a.request();
  expect((await a.post(edited.id, { ...afterConfirm, action: 'use_as_basis' })).statusCode).toBe(
    409,
  );

  // A tab that still shows the replaced version cannot save over the restored one.
  await expect(
    updateDraft({
      id: before.id,
      text: lessonText('Late tab'),
      expectedWorkingVersion: before.workingVersion!,
    }),
  ).rejects.toMatchObject({ code: 'ARTIFACT_WORKING_CONFLICT' });

  // Going back and forth adds nothing, and Create can be confirmed again.
  await a.restore(second, await a.request());
  await a.restore(edited.id, await a.request());
  expect((await a.list()).map((version) => version.id)).toEqual(versions.map(({ id }) => id));
  await expect(a.confirmCreate()).resolves.toMatchObject({ session: { confirmedStep: 'create' } });
  expect(await runs(a.id)).toHaveLength(2);
});

it('refuses a restore of a state that the tutor does not see and changes nothing', async () => {
  const a = await createAssignment();
  const first = await a.generate('First answer');
  await a.generate('Second answer');
  const stale = await a.request();
  await a.edit('Unseen edit');
  expect(await a.post(first, stale)).toEqual(refusal('artifact_working_conflict'));
  const fresh = await a.request();
  expect(await a.post(first, { ...fresh, expectedRevision: 1 })).toEqual(
    refusal('assignment_session_revision_conflict'),
  );
  expect(await a.post(first, { ...fresh, expectedDraft: null })).toEqual(
    refusal('assignment_session_revision_conflict'),
  );
  expect(await a.post(first, { ...fresh, action: 'use_as_basis' })).toEqual(
    refusal('assignment_version_action_changed'),
  );
  expect(await a.post(first, fresh, randomUUID())).toEqual(refusal('not_found', 404));
  expect(await a.request()).toEqual(fresh);
  expect((await a.list()).filter(({ origin }) => origin === 'saved')).toEqual([]);

  const running = await a.start();
  expect(await a.post(first, fresh)).toEqual(refusal('generation_in_progress'));
  await a.answer(running, 'Third answer');

  // Two tabs at once: one restores, and the other learns that its page is out of date.
  const both = await a.request();
  const second = (await a.list())[1]!.id;
  const replies = await Promise.all([a.post(first, both), a.post(second, both)]);
  expect(replies.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
  expect((await a.session()).revision).toBe(both.expectedRevision + 1);

  const { draft } = await a.restore(running, await a.request());
  const job = randomUUID();
  await sql(
    `INSERT INTO jobs(id,state,student_id,user_id,prompt_package_id,draft_id,assignment_artifact,assignment_renderer_version)
     VALUES ($1,'queued',$2,$3,$4,$5,$6,2)`,
    [job, a.student, a.user, draft.promptPackageId, draft.id, JSON.stringify(draft.artifact)],
  );
  await sql('UPDATE assignment_sessions SET share_job_id=$2 WHERE id=$1', [a.id, job]);
  expect((await a.list()).map(({ action }) => action)).toEqual([null, null, null, null]);
  expect(await a.post(first, await a.request())).toEqual(
    refusal('assignment_version_action_changed'),
  );
});

it('takes an answer that was set aside for changed notes as a basis for the current ones', async () => {
  const a = await createAssignment();
  const run = await a.start();
  // Only a run that looks dead lets the tutor move on. Its answer still arrives.
  await sql(
    `UPDATE homework_generations SET heartbeat_at=now()-interval '1 hour', reclaim_after=now()-interval '1 minute' WHERE id=$1`,
    [run],
  );
  await a.confirmNotes('New focus');
  expect(await a.answer(run, 'Set aside')).toMatchObject({ state: 'set_aside' });
  // The older recovery has nothing to offer here.
  expect(await getAssignmentGenerationRecovery(a.id, a.user)).toEqual({ runId: null, draft: null });
  const [version] = await a.list();
  expect(version).toMatchObject({ id: run, context: 'changed', action: 'use_as_basis' });

  expect(await a.post(run, await a.request('restore'))).toEqual(
    refusal('assignment_version_action_changed'),
  );
  expect(await a.post(run, await a.request('use_as_basis'))).toEqual(
    refusal('assignment_version_prompt_required'),
  );
  const [old] = await sql('SELECT prompt_package_id FROM homework_generations WHERE id=$1', [run]);
  expect(await a.post(run, await a.request('use_as_basis', old.prompt_package_id))).toEqual(
    refusal('assignment_version_prompt_required'),
  );
  const stranger = await createAssignment();
  const foreignPrompt = await stranger.prepare();
  await sql(
    "UPDATE prompt_packages SET request_envelope=jsonb_set(request_envelope,'{assignmentContext,studentName}','\"Other learner\"') WHERE id=$1",
    [foreignPrompt],
  );
  // A valid foreign package and an unknown package must be indistinguishable before content validation.
  const foreign = await a.post(run, await a.request('use_as_basis', foreignPrompt));
  const missing = await a.post(run, await a.request('use_as_basis', randomUUID()));
  expect(foreign).toEqual(refusal('assignment_version_prompt_required'));
  expect(foreign.body).toEqual(missing.body);

  const prompt = await a.prepare();
  const request = await a.request('use_as_basis', prompt);
  const { session, draft } = await a.restore(run, request);
  expect(draft).toMatchObject({
    promptPackageId: prompt,
    workingVersion: 1,
    assignment: { mission: { goal: 'Set aside' } },
  });
  expect(session).toMatchObject({
    draftId: draft.id,
    promptPackageId: prompt,
    confirmed: { context: { teacherNotes: 'New focus' }, create: null },
  });
  expect((await a.restore(run, request)).session.revision).toBe(session.revision);

  // The answer keeps its own prompt, so it is still shown as made for other notes.
  expect(await sql('SELECT prompt_package_id FROM assignment_draft_versions')).toContainEqual(old);
  expect((await a.list())[0]).toMatchObject({ id: run, context: 'changed', current: false });
  await expect(a.confirmCreate()).resolves.toMatchObject({ session: { confirmedStep: 'create' } });
  expect(await runs(a.id)).toHaveLength(1);

  // A draft left behind by new notes is offered the same way, with its edits.
  await a.edit('Basis with edits');
  await a.confirmNotes('Newest focus');
  const left = (await a.list()).find(({ origin }) => origin === 'saved')!;
  expect(left).toMatchObject({ context: 'changed', action: 'use_as_basis' });
  expect(await a.goalOf(left)).toBe('Basis with edits');

  // Content that breaks the rules of the current prompt is refused and changes nothing.
  const strict = await a.prepare();
  await sql(
    `UPDATE prompt_packages SET request_envelope=jsonb_set(request_envelope,'{assignmentContext,studentName}','"Renamed"') WHERE id=$1`,
    [strict],
  );
  expect(await a.post(left.id, await a.request('use_as_basis', strict))).toEqual(
    refusal('assignment_version_incompatible', 422),
  );
  expect(await a.working()).toBeNull();
});

it('keeps a displaced edited version before context confirmation even if its old tab saves again', async () => {
  const a = await createAssignment();
  await a.generate('First answer');
  await a.edit('My saved edits');
  const prior = (await a.working())!;
  await a.confirmNotes('Changed notes');
  const historical = (await a.list()).find(({ origin }) => origin === 'saved')!;
  expect(historical.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await a.goalOf(historical)).toBe('My saved edits');
  await updateDraft({
    id: prior.id,
    text: lessonText('Old tab saved later'),
    expectedWorkingVersion: prior.workingVersion!,
  });
  expect(await a.goalOf(historical)).toBe('My saved edits');
  await a.confirmNotes('Another context');
  const prompt = await a.prepare();
  const request = await a.request('use_as_basis', prompt);
  await a.restore(historical.id, request);
  await a.restore(historical.id, request); // a genuine lost response
  await a.confirmNotes('Final context');
  // Restoring and displacing a draft does not overwrite or re-identify the original historical version.
  const again = (await a.list()).find(({ id }) => id === historical.id)!;
  expect(again.createdAt).toBe(historical.createdAt);
  expect(await a.goalOf(again)).toBe('My saved edits');
});

it('rejects a restore retry during new generation or after the transcript changed', async () => {
  const a = await createAssignment();
  const old = await a.generate('First answer');
  await a.generate('Second answer');
  const req = await a.request();
  const restored = await a.restore(old, req);
  const pending = await a.start();
  expect(await a.post(old, req)).toEqual(refusal('generation_in_progress'));
  await a.answer(pending, 'Third answer');
  const again = await a.request();
  await a.restore(old, again);
  await sql(
    'UPDATE transcripts SET working_version=working_version+1,content_hash=$2 WHERE id=$1',
    [a.transcript, 'b'.repeat(64)],
  );
  expect((await a.post(old, again)).statusCode).toBe(409);
  expect((await a.session()).confirmed.create).toBeNull();
  expect((await a.working())?.id).toBe(restored.draft.id);
});

it('restores an answer that was set aside for an edit and stops reporting it', async () => {
  const a = await createAssignment();
  await a.generate('First answer');
  const late = await a.start();
  await a.edit('Edited meanwhile');
  expect(await a.answer(late, 'Late answer')).toMatchObject({ state: 'set_aside' });
  expect((await a.session()).generation).toMatchObject({ runId: late, status: 'set_aside' });

  const { session } = await a.restore(late, await a.request());
  expect(session.generation).toBeNull();
  const saved = (await a.list()).find(({ origin }) => origin === 'saved')!;
  expect(await a.goalOf(saved)).toBe('Edited meanwhile');
});

it('only shows a version of a transcript that was edited since, and restores an unproven one', async () => {
  const a = await createAssignment();
  const unproven = await a.generate('Before the text was recorded', null);
  const proven = await a.generate('Recorded');
  expect((await a.list())[1]).toMatchObject({
    id: unproven,
    source: 'unverified',
    context: 'same',
    action: 'restore',
  });
  await a.restore(unproven, await a.request());
  await a.edit('Saved before source confirmation');

  await sql('UPDATE transcripts SET working_version=2, content_hash=$2 WHERE id=$1', [
    a.transcript,
    'd'.repeat(64),
  ]);
  for (const version of await a.list()) {
    expect(version).toMatchObject({ source: 'changed', canPreview: true, action: null });
  }
  expect((await a.get(`/${proven}`)).statusCode).toBe(200);
  expect(await a.post(proven, await a.request())).toEqual(
    refusal('assignment_version_action_changed'),
  );
  await confirmAssignmentSessionStepPersistence({
    id: a.id,
    userId: a.user,
    request: {
      step: 'source',
      expectedRevision: (await a.session()).revision,
      lessonId: null,
      recordingId: a.recording,
      transcriptId: a.transcript,
      transcriptWorkingVersion: 2,
    },
    lessonMemory: {
      schemaVersion: 'lesson-memory-test-v1',
      provider: 'openai',
      model: 'test-model',
      requestedAt: new Date(),
    },
  });
  const prior = (await a.list()).find(({ origin }) => origin === 'saved')!;
  expect(prior.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(await a.goalOf(prior)).toBe('Saved before source confirmation');
  expect((await a.session()).draftId).toBeNull();
});

it('names a version of another recording without its content', async () => {
  const a = await createAssignment();
  const run = await a.generate('Another lesson');
  await sql(
    `UPDATE assignment_source_bindings SET source_fingerprint=$2 WHERE assignment_session_id=$1`,
    [a.id, 'c'.repeat(64)],
  );
  const reply = await a.get();
  expect(reply.json<AssignmentDraftVersionPage>().versions).toMatchObject([
    { id: run, source: 'different', canPreview: false, action: null },
  ]);
  expect(reply.body).not.toContain('Another lesson');
  expect(await a.get(`/${run}`)).toEqual(refusal('assignment_version_source_changed'));
  expect(await a.post(run, await a.request())).toEqual(
    refusal('assignment_version_source_changed'),
  );

  expect((await a.get('', randomUUID())).statusCode).toBe(404);
  expect((await a.get(`/${run}`, randomUUID())).statusCode).toBe(404);
  await sql('DELETE FROM workspace_memberships WHERE user_id=$1', [a.user]);
  expect(await a.list()).toEqual([]);
  expect((await a.get(`/${run}`)).statusCode).toBe(404);
});

it('offers from before versions were stored only what it can prove', async () => {
  const a = await createAssignment();
  const lost = await a.generate('Replaced long ago');
  const recent = await a.generate('Replaced just now');
  const held = await a.generate('Still in place');
  await forgetVersions(a.id);
  await ageRun(lost);
  await ageRun(held);

  expect(await a.list()).toMatchObject([
    { id: recent, available: true, current: false, action: 'restore' },
    { id: held, available: true, current: true },
    { id: lost, available: false, canPreview: false, action: null, model: 'model-reported' },
  ]);
  expect(await a.get(`/${lost}`)).toEqual(refusal('assignment_version_unavailable'));
  expect(await a.post(lost, await a.request())).toEqual(refusal('assignment_version_unavailable'));

  // The retained answer becomes a version, and so does the answer that it replaces.
  const { draft } = await a.restore(recent, await a.request());
  expect(draft.assignment?.mission.goal).toBe('Replaced just now');
  await ageRun(recent);
  expect(await a.list()).toMatchObject([
    { id: recent, available: true, current: true },
    { id: held, origin: 'generated', available: true, current: false, action: 'restore' },
    { id: lost, available: false },
  ]);
  // An edited draft is no longer the answer of its run.
  await forgetVersions(a.id);
  await a.edit('Edited');
  expect((await a.list()).map(({ available }) => available)).toEqual([false, false, false]);

  // An edit is not taken for the answer of a run that was to replace another draft.
  const other = await createAssignment();
  const answered = await other.generate('Saved by its page');
  await forgetVersions(other.id);
  await ageRun(answered);
  await sql('UPDATE homework_generations SET base_draft_version=1 WHERE id=$1', [answered]);
  await other.edit('Edited afterwards');
  expect(await other.list()).toMatchObject([{ id: answered, available: false, current: false }]);

  // An old package without its assignment proves no lesson, but its kept draft is still named.
  await sql(
    `UPDATE prompt_packages SET assignment_session_id=NULL
     WHERE id=(SELECT prompt_package_id FROM assignment_sessions WHERE id=$1)`,
    [other.id],
  );
  const shown = (await other.working())!;
  await withPgClient((client) => keepWorkingVersion(client, other.id, shown.id));
  expect(await other.list()).toMatchObject([
    { origin: 'saved', source: 'different', canPreview: false, action: null },
  ]);
});

it('reaches every version page by page', async () => {
  const a = await createAssignment();
  const all = [];
  for (const goal of ['One', 'Two', 'Three', 'Four', 'Five']) all.unshift(await a.generate(goal));
  // Answers of one moment must not be skipped at a page border.
  await sql(
    `UPDATE assignment_draft_versions SET created_at='2026-12-31T10:00:00.123456Z' WHERE assignment_session_id=$1`,
    [a.id],
  );
  const target = { userId: a.user, sessionId: a.id };
  const seen: string[] = [];
  const numbers: number[] = [];
  let after = null;
  do {
    const page = await listAssignmentDraftVersions({ ...target, after }, 2);
    seen.push(...page.versions.map(({ id }) => id));
    numbers.push(...page.versions.map(({ number }) => number));
    after = page.next;
  } while (after);
  expect(numbers).toEqual([5, 4, 3, 2, 1]);
  expect(seen).toHaveLength(5);
  expect(new Set(seen)).toEqual(new Set(all));

  const cursor = (value: unknown) =>
    `?cursor=${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
  const last = cursor({ at: '2026-12-31T10:00:00.123456Z', id: [...seen].sort()[1] });
  expect((await a.get(last)).json()).toMatchObject({ versions: [{ id: [...seen].sort()[0] }] });
  expect((await a.get(cursor({ at: 'now()', id: '' }))).statusCode).toBe(400);

  // A newer version takes the next number and leaves the others alone, also in a single preview.
  const newest = await a.generate('Six');
  expect((await a.list()).map(({ id, number }) => [id, number])).toEqual(
    [newest, ...seen].map((id, index) => [id, 6 - index]),
  );
  expect((await a.get(`/${seen[4]}`)).json()).toMatchObject({ version: { number: 1 } });
});
