import './support/bootstrap-pg-test-env.js';
import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';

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

it('pins the global choice per run, guards concurrent dispatch and restricts recovered content to the current owner', async () => {
  const student = randomUUID(),
    user = randomUUID(),
    workspace = randomUUID(),
    recording = randomUUID(),
    transcript = randomUUID(),
    prompt = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    third = randomUUID();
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
  try {
    expect(await getHomeworkModel()).toBe('gpt-6.3-astra');
    expect(await startHomeworkRun(first, user, prompt, 240000)).toBe('gpt-6.3-astra');
    await setHomeworkModel('gpt-6.1-sol');
    expect(await readHomeworkRun(first, user, prompt)).toMatchObject({ status: 'running' });
    await withPgClient((c) =>
      c.query(
        "UPDATE homework_generations SET started_at=now()-interval '3 minutes',heartbeat_at=now()-interval '1 minute' WHERE id=$1",
        [first],
      ),
    );
    expect(await readHomeworkRun(first, user, prompt)).toMatchObject({ status: 'checking' });
    expect(await startHomeworkRun(second, user, prompt, 240000)).toBeNull();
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
    expect(await startHomeworkRun(second, user, prompt, 240000)).toBe('gpt-6.1-sol');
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
    expect(await startHomeworkRun(third, user, prompt, 240000)).toBe('gpt-5.6-luna');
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
