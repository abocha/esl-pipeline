import './support/bootstrap-pg-test-env.js';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assignmentHash } from '../src/application/assignment-artifact.js';
import {
  advanceShareAttempt,
  failExpiredShareAttempts,
  getJobById,
  recoverAssignmentShareJob,
  renewShareLease,
  updateJobStateAndResult,
} from '../src/domain/job-repository.js';
import { withPgClientSessionContext } from '../src/infrastructure/db.js';
import {
  createJobQueue,
  createJobWorker,
  recoverAssignmentShareQueue,
} from '../src/infrastructure/queue-bullmq.js';
import {
  assignmentArtifactFixture,
  assignmentFixture,
  promptPackageFixture,
} from './assignment-v1.test-harness.js';
import { requirePgTestEnv, requireRedisTestEnv, resolveTestTimeout } from './support/test-env.js';

requirePgTestEnv();
requireRedisTestEnv();
const timeout = resolveTestTimeout(30_000);
const FIRST_TOKEN = 'A'.repeat(22);
const OTHER_TOKEN = 'Q'.repeat(22);

async function waitFor(check: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(message);
}

describe('assignment Share recovery (requires PostgreSQL and Redis)', () => {
  const queueName = `assignment-share-recovery-${randomUUID()}`;
  let service: ReturnType<typeof createJobQueue>;
  let worker: ReturnType<typeof createJobWorker> | null = null;

  beforeAll(async () => {
    process.env.BATCH_JOBS_QUEUE_NAME = queueName;
    service = createJobQueue();
    await service.queue.waitUntilReady();
    await service.queueEvents.waitUntilReady();
  }, timeout);

  afterAll(async () => {
    await worker?.close();
    await service.queue.obliterate({ force: true }).catch(() => undefined);
    await service.queueEvents.close();
    await service.queue.close();
    await withPgClientSessionContext({ rlsBypass: true }, (client) =>
      client.query('TRUNCATE TABLE assignment_sessions, jobs RESTART IDENTITY CASCADE'),
    );
  }, timeout);

  async function fixture(renderer = 3) {
    const contentHash = assignmentHash(assignmentFixture());
    const userId = randomUUID();
    const workspaceId = randomUUID();
    const studentId = randomUUID();
    const recordingId = randomUUID();
    const transcriptId = randomUUID();
    const promptPackageId = randomUUID();
    const draftId = randomUUID();
    const sessionId = randomUUID();
    const jobId = randomUUID();
    const draftUri = `local://drafts/content/${contentHash}.json`;
    const assignmentArtifact = {
      ...assignmentArtifactFixture(),
      contentHash,
      storageUri: draftUri,
    };
    const transcriptUri = `local://transcripts/${transcriptId}.txt`;
    const snapshot = {
      student: { studentId },
      source: {
        lessonId: null,
        recordingId,
        transcriptId,
        transcriptWorkingVersion: 1,
        transcriptStorageUri: transcriptUri,
        transcriptHash: 'a'.repeat(64),
      },
      context: {
        teacherNotes: null,
        profileId: null,
        profileRevisionId: null,
        profileRevisionHash: null,
      },
      create: {
        promptPackageId,
        draftId,
        draftWorkingVersion: 1,
        draftStorageUri: draftUri,
        draftHash: contentHash,
        artifact: assignmentArtifact,
      },
    };
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('TRUNCATE TABLE assignment_sessions, jobs RESTART IDENTITY CASCADE');
      await client.query(
        `INSERT INTO users (id, email, password_hash, role)
           VALUES ($1, $2, 'hash', 'user') ON CONFLICT (id) DO NOTHING`,
        [userId, `${userId}@example.test`],
      );
      await client.query(`INSERT INTO workspaces (id, name) VALUES ($1, 'Recovery test')`, [
        workspaceId,
      ]);
      await client.query(
        `INSERT INTO workspace_memberships (workspace_id, user_id, role)
           VALUES ($1, $2, 'owner')`,
        [workspaceId, userId],
      );
      await client.query(
        `INSERT INTO students (id, student, workspace_id) VALUES ($1, 'Recovery learner', $2)`,
        [studentId, workspaceId],
      );
      await client.query(
        `INSERT INTO recordings (id, source, student_id, storage_uri, bytes, status)
           VALUES ($1, 'upload', $2, 'local://recording.opus', 1, 'transcribed')`,
        [recordingId, studentId],
      );
      await client.query(
        `INSERT INTO transcripts
             (id, recording_id, storage_uri, working_version, content_hash, stt_provider,
              mode, model, language, fallback_used)
           VALUES ($1, $2, $3, 1, $4, 'deepgram', 'timeline', 'nova-3', 'multi', false)`,
        [transcriptId, recordingId, transcriptUri, 'a'.repeat(64)],
      );
      await client.query(
        `INSERT INTO prompt_packages
             (id, recording_id, transcript_id, student_id, template_version, storage_uri, request_envelope)
           VALUES ($1, $2, $3, $4, 'template-v1', 'local://prompt.txt', $5::jsonb)`,
        [
          promptPackageId,
          recordingId,
          transcriptId,
          studentId,
          JSON.stringify(promptPackageFixture().requestEnvelope),
        ],
      );
      await client.query(
        `INSERT INTO drafts (id, prompt_package_id, student_id, storage_uri, working_version, content_hash, created_by, format)
           VALUES ($1, $2, $3, $4, 1, $5, $6, 'assignment_v1')`,
        [draftId, promptPackageId, studentId, draftUri, contentHash, userId],
      );
      await client.query(
        `INSERT INTO jobs (id, state, md_storage_uri, recording_id, transcript_id, prompt_package_id, draft_id,
              publish_target, user_id, student_id, assignment_artifact, assignment_renderer_version)
           VALUES ($1, 'queued', $2, $3, $4, $5, $6, 'html', $7, $8, $9::jsonb, $10)`,
        [
          jobId,
          draftUri,
          recordingId,
          transcriptId,
          promptPackageId,
          draftId,
          userId,
          studentId,
          JSON.stringify(assignmentArtifact),
          renderer,
        ],
      );
      await client.query(
        `INSERT INTO assignment_sessions
             (id, user_id, student_id, recording_id, transcript_id, prompt_package_id, draft_id,
              share_job_id, revision, confirmed_step, confirmed_snapshot)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 5, 'share', $9::jsonb)`,
        [
          sessionId,
          userId,
          studentId,
          recordingId,
          transcriptId,
          promptPackageId,
          draftId,
          jobId,
          JSON.stringify(snapshot),
        ],
      );
    });

    const params = { sessionId, userId, jobId };
    async function claim() {
      const running = await updateJobStateAndResult({
        id: jobId,
        expectedState: 'queued',
        nextState: 'running',
        startedAt: new Date(),
      });
      expect(running?.shareAttempt).toBeTruthy();
      return { id: jobId, attempt: running!.shareAttempt!, contentHash };
    }
    const expire = () =>
      withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          "UPDATE jobs SET share_lease_until = NOW() - interval '1 second' WHERE id = $1",
          [jobId],
        ),
      );
    return { params, claim, expire, draftUri, draftId, contentHash };
  }

  it.each(['renewal', 'failure'] as const)(
    'rejects a late %s that started before expiry and waited for a row lock',
    async (operation) => {
      const { claim } = await fixture();
      const { id, attempt } = await claim();
      expect(await renewShareLease(id, attempt)).toBe(true);
      await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          "UPDATE jobs SET share_lease_until = clock_timestamp() + interval '2 seconds' WHERE id = $1",
          [id],
        ),
      );
      let pending!: Promise<unknown>;
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        // A lock without an UPDATE leaves the row version unchanged. PostgreSQL
        // need not re-evaluate an UPDATE predicate after this wait.
        await client.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [id]);
        pending =
          operation === 'renewal'
            ? renewShareLease(id, attempt)
            : updateJobStateAndResult({
                id,
                shareAttempt: attempt,
                expectedState: 'running',
                nextState: 'failed',
                error: 'late',
              });
        await waitFor(async () => {
          const waiting = await client.query(
            'SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))',
          );
          return Boolean(waiting.rowCount);
        }, 'attempt never waited for the job lock');
        await client.query(
          'SELECT pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM share_lease_until - clock_timestamp()))) FROM jobs WHERE id = $1',
          [id],
        );
      });
      expect(await pending).toBe(operation === 'renewal' ? false : null);
      expect((await getJobById(id))?.state).toBe('running');
    },
    timeout,
  );

  it(
    'fences an expired pre-fork claim and rejects stale writes against a replacement',
    async () => {
      const { params, claim, expire } = await fixture();
      const old = await claim();
      const enqueue = vi.fn(async () => {});
      expect(await renewShareLease(old.id, old.attempt)).toBe(true);
      expect(await recoverAssignmentShareJob(params, enqueue)).toBeNull();
      expect(enqueue).not.toHaveBeenCalled();
      await expire();
      expect(await renewShareLease(old.id, old.attempt)).toBe(false);
      await recoverAssignmentShareJob(params, enqueue);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const current = await claim();
      expect(current.attempt).not.toBe(old.attempt);
      await expect(advanceShareAttempt(old, 'executing')).rejects.toThrow();
      await expect(
        updateJobStateAndResult({
          id: old.id,
          expectedState: 'running',
          nextState: 'failed',
          shareAttempt: old.attempt,
        }),
      ).resolves.toBeNull();
      await advanceShareAttempt(current, 'executing');
      await expect(advanceShareAttempt(old, 'authorized')).rejects.toThrow();
      await expect(
        advanceShareAttempt({ ...current, contentHash: 'wrong' }, 'authorized'),
      ).rejects.toThrow();
      await advanceShareAttempt(current, 'authorized');
      await expect(advanceShareAttempt(current, 'authorized')).rejects.toThrow();
      await expect(
        updateJobStateAndResult({
          id: old.id,
          expectedState: 'running',
          nextState: 'succeeded',
          shareAttempt: old.attempt,
          htmlUrl: 'https://example.test/old',
          manifestPath: 'old',
          publishedContentHash: old.contentHash,
        }),
      ).rejects.toThrow();
      expect((await getJobById(old.id))?.state).toBe('running');
    },
    timeout,
  );

  it(
    'quarantines an unsupported frozen renderer',
    async () => {
      const { params, claim, expire } = await fixture(2);
      const owner = await claim();
      await expect(advanceShareAttempt(owner, 'executing')).rejects.toThrow('no longer eligible');
      await expire();
      const enqueue = vi.fn(async () => {});
      const result = await recoverAssignmentShareJob(params, enqueue);
      expect(result?.error).toContain('review_required');
      expect(enqueue).not.toHaveBeenCalled();
    },
    timeout,
  );

  it.each(['owner', 'newer publication'])(
    'refuses authorization on conflict with %s',
    async (change) => {
      const { params, claim, expire } = await fixture();
      const owner = await claim();
      await advanceShareAttempt(owner, 'executing');
      await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
        if (change === 'owner') {
          await client.query('UPDATE jobs SET user_id=NULL WHERE id=$1', [owner.id]);
        } else {
          await client.query(
            `INSERT INTO jobs (id, source_job_id, state, publish_target, publication_sequence, html_url,
             assignment_artifact,assignment_renderer_version,prompt_package_id,draft_id,user_id,student_id)
          SELECT uuid_generate_v4(),id,'succeeded','html',1,'https://example.test/newer',
             assignment_artifact,assignment_renderer_version,prompt_package_id,draft_id,user_id,student_id
          FROM jobs WHERE id=$1`,
            [owner.id],
          );
        }
      });
      await expect(advanceShareAttempt(owner, 'authorized')).rejects.toThrow('no longer eligible');
      await expire();
      const enqueue = vi.fn(async () => {});
      await recoverAssignmentShareJob(params, enqueue);
      expect(enqueue).not.toHaveBeenCalled();
      const latest = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          'SELECT html_url FROM jobs WHERE source_job_id=$1 AND publication_sequence=1',
          [owner.id],
        ),
      );
      expect(latest.rows).toEqual(
        change === 'newer publication' ? [{ html_url: 'https://example.test/newer' }] : [],
      );
    },
    timeout,
  );

  it.each([
    'child failure',
    'lost child',
    'lease loss',
    'manifest failure after authorization',
    'lost after authorization',
  ])(
    'retries %s and publishes once under the first stored URL',
    async (scenario) => {
      const { params, claim, expire, contentHash } = await fixture();
      const id = params.jobId;
      const authorized = scenario.endsWith('after authorization');
      const old = await claim();
      await advanceShareAttempt(old, 'executing');
      if (authorized) {
        expect(await advanceShareAttempt(old, 'authorized', FIRST_TOKEN)).toBe(FIRST_TOKEN);
        // A lost commit response must not authorize the same child again.
        await expect(advanceShareAttempt(old, 'authorized', OTHER_TOKEN)).rejects.toThrow(
          'no longer eligible',
        );
      }
      expect(await failExpiredShareAttempts()).toEqual([]);
      if (scenario.startsWith('lost')) {
        await expire();
        expect(await failExpiredShareAttempts()).toEqual([
          expect.objectContaining({ id, state: 'failed', error: expect.stringMatching(/Retry/) }),
        ]);
        expect(await failExpiredShareAttempts()).toEqual([]);
      } else {
        const reported = scenario === 'lease loss' ? 'cancelled: Share lease lost' : 'write failed';
        const failed = await updateJobStateAndResult({
          id,
          expectedState: 'running',
          nextState: 'failed',
          shareAttempt: old.attempt,
          error: reported,
        });
        expect(failed?.error).toBe(
          scenario === 'lease loss' ? `Share interrupted: ${reported}` : reported,
        );
      }

      const enqueue = vi.fn(async () => {});
      expect(await recoverAssignmentShareJob(params, enqueue)).toMatchObject({ state: 'queued' });
      expect(enqueue).toHaveBeenCalledTimes(1);

      const current = await claim();
      await advanceShareAttempt(current, 'executing');
      await expect(advanceShareAttempt(old, 'authorized', OTHER_TOKEN)).rejects.toThrow();
      const token = await advanceShareAttempt(current, 'authorized', OTHER_TOKEN);
      expect(token).toBe(authorized ? FIRST_TOKEN : OTHER_TOKEN);
      expect(JSON.stringify(await getJobById(id))).not.toContain(token);

      const succeed = (attempt: string, urlToken: string) =>
        updateJobStateAndResult({
          id,
          expectedState: 'running',
          nextState: 'succeeded',
          shareAttempt: attempt,
          htmlUrl: `https://homework.eslpipeline.com/${urlToken}`,
          manifestPath: 'fixture.manifest.json',
          publishedContentHash: contentHash,
        });
      await expect(succeed(old.attempt, token!)).rejects.toThrow('publication authority');
      const wrongUrl = await succeed(current.attempt, 'w'.repeat(22)).catch(String);
      expect(wrongUrl).toContain('publication authority');
      expect(wrongUrl).not.toContain(token);
      await expect(succeed(current.attempt, token!)).resolves.toMatchObject({
        state: 'succeeded',
        htmlUrl: `https://homework.eslpipeline.com/${token}`,
      });
      await expect(succeed(current.attempt, token!)).rejects.toThrow('publication authority');
      const handoffs = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `SELECT j.publication_sequence::int AS sequence, count(h.job_id)::int AS handoffs
           FROM jobs j LEFT JOIN homework_memory_handoffs h ON h.assignment_lineage_key = j.id
           WHERE j.id = $1 GROUP BY j.publication_sequence`,
          [id],
        ),
      );
      expect(handoffs.rows).toEqual([{ sequence: 1, handoffs: 1 }]);
    },
    timeout,
  );

  it.each([
    'cancel',
    'manifest failure',
    'lost after authorization',
    'legacy running',
    'legacy failed',
    'legacy reset',
  ])(
    'never reactivates %s',
    async (scenario) => {
      const { params, claim, expire } = await fixture();
      const id = params.jobId;
      if (scenario === 'legacy reset') {
        // The previous API resets a failed job to queued without knowing share_phase.
        await withPgClientSessionContext({ rlsBypass: true }, (client) =>
          client.query("UPDATE jobs SET share_phase = 'review_required' WHERE id = $1", [id]),
        );
        expect(
          await updateJobStateAndResult({ id, expectedState: 'queued', nextState: 'running' }),
        ).toBeNull();
      } else if (scenario.startsWith('legacy')) {
        await withPgClientSessionContext({ rlsBypass: true }, (client) =>
          client.query('UPDATE jobs SET state=$2 WHERE id=$1', [id, scenario.split(' ')[1]]),
        );
      } else {
        const owner = await claim();
        await advanceShareAttempt(owner, 'executing');
        // Only the private link is recoverable: without a stored token the URL is unknown.
        await advanceShareAttempt(
          owner,
          'authorized',
          scenario === 'cancel' ? FIRST_TOKEN : undefined,
        );
        if (scenario === 'cancel' || scenario === 'manifest failure') {
          await updateJobStateAndResult({
            id,
            expectedState: 'running',
            nextState: 'failed',
            ...(scenario === 'cancel'
              ? { error: 'cancelled: stop', cancellation: true as const }
              : { shareAttempt: owner.attempt, error: 'manifest write failed' }),
          });
        } else {
          await expire();
          expect(await failExpiredShareAttempts()).toEqual([
            expect.objectContaining({ id, error: expect.stringContaining('review_required') }),
          ]);
        }
      }
      const enqueue = vi.fn(async () => {});
      await Promise.all([
        recoverAssignmentShareJob(params, enqueue),
        recoverAssignmentShareJob(params, enqueue),
      ]);
      expect(enqueue).not.toHaveBeenCalled();
      expect(await getJobById(id)).toMatchObject({
        state: 'failed',
        error:
          scenario === 'cancel' ? 'cancelled: stop' : expect.stringContaining('review_required'),
      });
      expect(
        await updateJobStateAndResult({ id, expectedState: 'queued', nextState: 'running' }),
      ).toBeNull();
    },
    timeout,
  );

  it(
    'reactivates a retained completed root only after a proven pre-publication failure commits queued',
    async () => {
      const {
        params: { jobId, userId, sessionId },
        draftUri,
        draftId,
        contentHash,
      } = await fixture();
      let deliveries = 0;
      const processor = async () => {
        deliveries += 1;
        const running = await updateJobStateAndResult({
          id: jobId,
          expectedState: 'queued',
          nextState: 'running',
          startedAt: new Date(),
        });
        if (!running) return;
        const owner = { id: jobId, attempt: running.shareAttempt!, contentHash };
        await advanceShareAttempt(owner, 'executing');
        if (deliveries === 1) {
          await updateJobStateAndResult({
            id: jobId,
            expectedState: 'running',
            nextState: 'failed',
            shareAttempt: owner.attempt,
            error: 'before upload',
            finishedAt: new Date(),
          });
          return;
        }
        await advanceShareAttempt(owner, 'authorized');
        await updateJobStateAndResult({
          id: jobId,
          expectedState: 'running',
          nextState: 'succeeded',
          manifestPath: 'fixture.manifest.json',
          shareAttempt: owner.attempt,
          htmlUrl: 'https://example.test/recovered',
          publishedContentHash: contentHash,
          finishedAt: new Date(),
        });
      };
      worker = createJobWorker(processor);

      await service.enqueue({ jobId });
      await waitFor(async () => {
        const retained = await service.queue.getJob(jobId);
        return retained ? (await retained.getState()) === 'completed' : false;
      }, 'the first execution was not retained as completed');
      expect(await getJobById(jobId)).toMatchObject({ state: 'failed', htmlUrl: null });
      await worker.close();
      worker = null;

      await expect(
        recoverAssignmentShareJob({ sessionId, userId, jobId }, async () => {
          expect(await getJobById(jobId)).toMatchObject({ state: 'queued' });
          throw new Error('simulated Redis interruption');
        }),
      ).rejects.toThrow('simulated Redis interruption');
      expect(await getJobById(jobId)).toMatchObject({ state: 'queued', htmlUrl: null });
      expect(await service.queue.getJob(jobId)).not.toBeNull();
      expect(await (await service.queue.getJob(jobId))!.getState()).toBe('completed');

      const recovered = await Promise.all([
        recoverAssignmentShareJob({ sessionId, userId, jobId }, () =>
          recoverAssignmentShareQueue({ jobId }),
        ),
        recoverAssignmentShareJob({ sessionId, userId, jobId }, () =>
          recoverAssignmentShareQueue({ jobId }),
        ),
      ]);
      expect(recovered).toEqual([
        expect.objectContaining({
          id: jobId,
          state: 'queued',
          mdStorageUri: draftUri,
          sourceJobId: null,
        }),
        expect.objectContaining({
          id: jobId,
          state: 'queued',
          mdStorageUri: draftUri,
          sourceJobId: null,
        }),
      ]);
      worker = createJobWorker(processor);
      await waitFor(
        async () => (await getJobById(jobId))?.state === 'succeeded',
        'the recovered execution did not persist success',
      );
      expect(await getJobById(jobId)).toMatchObject({
        state: 'succeeded',
        htmlUrl: 'https://example.test/recovered',
        mdStorageUri: draftUri,
        draftId,
        sourceJobId: null,
      });
      const publication = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query(
          `SELECT j.publication_sequence::int, j.published_content_hash, h.job_id
         FROM jobs j LEFT JOIN homework_memory_handoffs h ON h.assignment_lineage_key=j.id
         WHERE j.id=$1`,
          [jobId],
        ),
      );
      expect(publication.rows).toEqual([
        { publication_sequence: 1, published_content_hash: contentHash, job_id: jobId },
      ]);
      expect(deliveries).toBe(2);
      const count = await withPgClientSessionContext({ rlsBypass: true }, (client) =>
        client.query<{ count: string }>(
          'SELECT COUNT(*)::text AS count FROM jobs WHERE id = $1 OR source_job_id = $1',
          [jobId],
        ),
      );
      expect(count.rows[0]?.count).toBe('1');
      const unexpectedReactivation = vi.fn();
      await expect(
        recoverAssignmentShareJob({ sessionId, userId, jobId }, unexpectedReactivation),
      ).resolves.toBeNull();
      expect(unexpectedReactivation).not.toHaveBeenCalled();
    },
    timeout,
  );
});
