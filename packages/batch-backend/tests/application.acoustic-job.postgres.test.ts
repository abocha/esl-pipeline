import './support/bootstrap-pg-test-env.js';

import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type SttTranscriptionResult, transcribeAudio } from '@esl-pipeline/stt-core';

import {
  type AcousticJobDependencies,
  analyzeJobVoices,
  reconcileAcousticAttempts,
} from '../src/application/acoustic-job-analysis.js';
import {
  processTranscribeJob,
  type TranscribeDependencies,
} from '../src/application/process-transcribe-job.js';
import {
  ACOUSTIC_JOB_ELEVENLABS_PROFILE,
  MIXED_ELEVENLABS_PROFILE,
} from '../src/application/transcription-routing.js';
import { loadConfig } from '../src/config/env.js';
import {
  cancelAcousticAttempt,
  listAcousticAttemptsForRun,
} from '../src/domain/acoustic-attempt-repository.js';
import { insertRecording } from '../src/domain/recording-repository.js';
import {
  claimTranscriptionRun,
  createQueuedTranscriptionRun,
  getTranscriptionRunById,
  getTranscriptionRunCheckpoint,
  listTranscriptionRunsRequiringDelivery,
  saveTranscriptionRunCheckpoint,
} from '../src/domain/transcription-run-repository.js';
import { withPgClientSessionContext } from '../src/infrastructure/db.js';
import { logger } from '../src/infrastructure/logger.js';
import { FilesystemTranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { parseArgs, runAcousticTool } from '../src/tools/acoustic-attempts.js';
import { FAKE_TARGET, FakeAcousticCloud } from './support/fake-acoustic-cloud.js';
import { requirePgTestEnv } from './support/test-env.js';

requirePgTestEnv();

const MINUTE = 60_000;
const speech = [
  [0, 3, 'V8'],
  [4, 7, 'V2'],
  [20, 23, 'V8'],
  [24, 27, 'V2'],
] as const;
const planFor = (sha256: string) => ({
  schema: 'auto-dialogue-v1',
  sha256,
  state: 'ok',
  duration: 30,
  unknown: [],
  speech,
  exclusions: [],
});

const sql = (text: string, values: unknown[] = []) =>
  withPgClientSessionContext({ rlsBypass: true }, (client) => client.query(text, values));

describe('acoustic Cloud Run Job in the transcription worker', () => {
  let cloud: FakeAcousticCloud;
  let directory: string;
  let storage: FilesystemTranscriptionStorage;
  let tenant: { workspaceId: string; studentId: string };
  let clock: { ahead: number };
  let onSleep: (() => Promise<void>) | undefined;
  const scribe = vi.fn();

  beforeEach(async () => {
    await sql(
      `TRUNCATE TABLE acoustic_attempts, transcripts, transcription_runs, recordings, students,
       workspace_memberships, workspaces, users RESTART IDENTITY CASCADE`,
    );
    tenant = await seedTenant();
    directory = await mkdtemp(join(tmpdir(), 'esl-acoustic-test-'));
    storage = new FilesystemTranscriptionStorage(directory);
    cloud = new FakeAcousticCloud();
    cloud.result = ({ sha256 }) => ({ status: 'succeeded', plan: planFor(sha256) });
    clock = { ahead: 0 };
    onSleep = undefined;
    scribe.mockReset().mockImplementation(async () => scribeResult());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await restore('transcripts');
    await restore('transcription_run_checkpoints');
    await rm(directory, { recursive: true, force: true });
  });

  const jobDependencies = (): Partial<AcousticJobDependencies> => ({
    createApi: cloud.createApi,
    now: () => Date.now() + clock.ahead,
    sleep: async () => {
      clock.ahead += MINUTE;
      const hook = onSleep;
      onSleep = undefined;
      await hook?.();
    },
  });

  function configure(
    options: { dailyLaunchLimit?: number; capable?: boolean; image?: string } = {},
  ) {
    const config = loadConfig();
    config.stt.voiceLabDir = undefined;
    config.stt.storeRawResponse = false;
    config.stt.providers.elevenlabs.apiKey = 'fake';
    if (options.capable !== false) {
      config.stt.acousticBackend = 'cloud_run_job';
      config.stt.acousticJob = {
        target: options.image ? { ...FAKE_TARGET, image: options.image } : FAKE_TARGET,
        credentialsFile: 'unused',
        dailyLaunchLimit: options.dailyLaunchLimit ?? 50,
      };
    }
    return config;
  }

  const deliver = (
    run: { id: string; recordingId: string },
    options: Parameters<typeof configure>[0] = {},
    overrides: Partial<TranscribeDependencies> = {},
  ) =>
    processTranscribeJob(
      { runId: run.id, recordingId: run.recordingId },
      {
        config: configure(options),
        storage,
        sttTranscribe: scribe as unknown as TranscribeDependencies['sttTranscribe'],
        publishEvent: vi.fn(),
        analyzeJobVoices: (args) => analyzeJobVoices(args, jobDependencies()),
        sleep: async () => undefined,
        ...overrides,
      },
    );
  const deferred = (delivery: Promise<unknown>) =>
    expect(delivery).rejects.toThrow('requires another delivery');
  const reconcile = () =>
    reconcileAcousticAttempts(
      { settings: configure().stt.acousticJob!, limit: 10 },
      { createApi: cloud.createApi, now: () => Date.now() + clock.ahead },
    );
  const expireLease = (runId: string) =>
    sql(
      `UPDATE transcription_runs SET claim_expires_at = now() - interval '1 second' WHERE id = $1`,
      [runId],
    );
  const ageRun = (runId: string) =>
    sql(`UPDATE transcription_runs SET created_at = now() - interval '25 hours' WHERE id = $1`, [
      runId,
    ]);
  const release = (attemptId: string) =>
    runAcousticTool(
      parseArgs(['release', attemptId, '--sender-is-stopped', '--no-execution-is-running']),
    );
  /** The real provider and dispatch guard. Only the network is replaced. */
  const viaNetwork = { sttTranscribe: transcribeAudio };
  const network = (answer: () => Response) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => answer());
  const transcripts = async () =>
    Number((await sql('SELECT count(*)::int AS n FROM transcripts')).rows[0]?.n);
  /** Every insert into the table fails until `restore` runs. */
  const refuseInserts = (table: 'transcripts' | 'transcription_run_checkpoints') =>
    sql(`ALTER TABLE ${table} ADD CONSTRAINT refused_by_test CHECK (false) NOT VALID`);
  const restore = (table: 'transcripts' | 'transcription_run_checkpoints') =>
    sql(`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS refused_by_test`);
  const busyStorage = () => Object.assign(new Error('storage is busy'), { status: 429 });

  async function seedRun(
    options: {
      profile?: string;
      bytes?: number;
      text?: string;
      workspaceId?: string;
      studentId?: string;
      mediaPreparationVersion?: string | null;
    } = {},
  ): Promise<{ id: string; recordingId: string }> {
    const workspaceId = options.workspaceId ?? tenant.workspaceId;
    const studentId = options.studentId ?? tenant.studentId;
    const stored = await storage.putAudio({
      workspaceId,
      recordingId: randomUUID(),
      stream: Readable.from([Buffer.from(options.text ?? 'synthetic audio')]),
      extension: '.mp3',
    });
    const recording = await insertRecording({
      workspaceId,
      source: 'upload',
      studentId,
      sourcePath: 'lesson.mp3',
      storageUri: stored.uri,
      sha256: stored.sha256,
      bytes: options.bytes ?? stored.bytes,
      audioTopology: 'mixed_recording',
      mediaPreparationVersion: options.mediaPreparationVersion ?? null,
      status: 'queued',
    });
    return createQueuedTranscriptionRun({
      recordingId: recording.id,
      workspaceId,
      provider: 'elevenlabs',
      requestProfile: options.profile ?? ACOUSTIC_JOB_ELEVENLABS_PROFILE,
    });
  }

  it('runs Job, validated plan, Scribe and reconciliation once, then removes the audio', async () => {
    const run = await seedRun();
    scribe.mockImplementation(async (args: { configByProvider: Record<string, unknown> }) => {
      const [attempt] = await listAcousticAttemptsForRun(run.id);
      expect(attempt).toMatchObject({ verdict: 'succeeded' });
      expect(args.configByProvider.elevenlabs).toMatchObject({ diarization: 'align-words' });
      return scribeResult();
    });
    const transcript = await deliver(run);
    expect(transcript?.summaryJson).toMatchObject({
      sttRequestProfile: ACOUSTIC_JOB_ELEVENLABS_PROFILE,
    });
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'succeeded',
      submissionSlotsReserved: 1,
    });
    const [attempt] = await listAcousticAttemptsForRun(run.id);
    expect(attempt).toMatchObject({
      attemptNumber: 1,
      dispatch: 'authorized',
      executionDrift: [],
      terminal: { platformSucceeded: true },
    });
    expect(attempt?.slotReleasedAt).not.toBeNull();
    expect(attempt?.inputRemovedAt).not.toBeNull();
    expect(cloud.audioObjects).toEqual([]);
    expect(await getTranscriptionRunCheckpoint(run.id)).toBeNull();

    await expect(deliver(run)).resolves.toBeNull();
    expect(cloud.launches).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('finds its own execution when the launch answer is lost', async () => {
    cloud.launchAnswer = 'lost';
    const run = await seedRun();
    await deliver(run);
    expect((await listAcousticAttemptsForRun(run.id))[0]).toMatchObject({
      launch: { unknown: true },
      verdict: 'succeeded',
    });
    expect(cloud.launches).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('never resends an unresolved launch, holds the slot, and frees it only by operator', async () => {
    cloud.launchAnswer = 'lost_without_execution';
    const [first, second] = [await seedRun(), await seedRun({ text: 'second' })];
    await deferred(deliver(first));
    await deferred(deliver(first));
    await deferred(deliver(second));
    clock.ahead = 40 * MINUTE;
    await expect(deliver(first)).resolves.toBeNull();
    expect(await getTranscriptionRunById(first.id)).toMatchObject({
      state: 'failed',
      submissionSlotsReserved: 0,
    });
    await reconcile();
    await deferred(deliver(second));
    expect(cloud.launches).toBe(1);
    expect(scribe).not.toHaveBeenCalled();

    const [attempt] = await listAcousticAttemptsForRun(first.id);
    expect(attempt?.slotReleasedAt).toBeNull();
    // The run is finished, but the hash still identifies an execution that may yet appear.
    expect(attempt?.audioSha256).toMatch(/^[0-9a-f]{64}$/);
    for (const statements of [[], ['--no-execution-is-running'], ['--sender-is-stopped']]) {
      expect(() => parseArgs(['release', attempt!.id, ...statements])).toThrow('Usage');
    }
    await release(attempt!.id);
    cloud.launchAnswer = 'ok';
    clock.ahead = 0;
    await deliver(second);
    expect(cloud.launches).toBe(2);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('refuses to release an unfinished send and sends nothing after the release', async () => {
    const [first, second] = [await seedRun(), await seedRun({ text: 'second' })];
    // The first worker is paused after its permission was committed.
    cloud.afterPermission = async () => {
      const [attempt] = await listAcousticAttemptsForRun(first.id);
      await expect(release(attempt!.id)).rejects.toThrow('Not released');
      await expireLease(first.id);
      await expect(release(attempt!.id)).rejects.toThrow('Not released');
      await sql(`UPDATE acoustic_attempts SET dispatched_at = now() - interval '31 minutes'`);
      await release(attempt!.id);
      await deliver(second);
      cloud.pausedMs = 31 * MINUTE;
    };
    await deferred(deliver(first));
    expect(cloud.launches).toBe(1);
    expect((await listAcousticAttemptsForRun(first.id))[0]).toMatchObject({
      launch: { notSent: true },
      executionName: null,
      verdict: 'lost',
    });
    expect((await getTranscriptionRunById(second.id))?.state).toBe('succeeded');
    expect(cloud.audioObjects).toEqual([]);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the lease ends', (run: { id: string }) => expireLease(run.id)],
    [
      'the recording is deleted',
      (run: { recordingId: string }) =>
        sql('DELETE FROM recordings WHERE id = $1', [run.recordingId]),
    ],
  ] as const)('uploads no audio when %s during the preflight', async (_name, loseRun) => {
    const run = await seedRun();
    cloud.onCall = async (call) => {
      if (!call.endsWith('/executions')) return;
      cloud.onCall = undefined;
      await loseRun(run);
    };
    await deferred(deliver(run));
    expect(cloud.onCall).toBeUndefined();
    expect(cloud.calls.filter((call) => call.startsWith('POST'))).toEqual([]);
    expect(await listAcousticAttemptsForRun(run.id)).toEqual([]);
  });

  it('removes the audio of an ended task while its result cannot be read', async () => {
    cloud.resultsUnreadable = true;
    const run = await seedRun();
    await deferred(deliver(run));
    expect(cloud.audioObjects).toEqual([]);
    const [attempt] = await listAcousticAttemptsForRun(run.id);
    expect(attempt).toMatchObject({ terminal: { platformSucceeded: true }, verdict: null });
    expect(attempt?.inputRemovedAt).not.toBeNull();
    expect(scribe).not.toHaveBeenCalled();

    cloud.resultsUnreadable = false;
    clock.ahead = 0;
    await deliver(run);
    expect((await getTranscriptionRunById(run.id))?.state).toBe('succeeded');
    expect(cloud.launches).toBe(1);
  });

  it('removes that audio in one reconciler pass when no delivery is waiting', async () => {
    cloud.result = () => 'running';
    const run = await seedRun();
    await deferred(deliver(run));
    const [attempt] = await listAcousticAttemptsForRun(run.id);
    cloud.finish(cloud.executions[0]!, {
      status: 'succeeded',
      plan: planFor(attempt!.audioSha256),
    });
    cloud.resultsUnreadable = true;
    expect(cloud.audioObjects).toHaveLength(1);
    await reconcile();
    expect(cloud.audioObjects).toEqual([]);
    expect((await listAcousticAttemptsForRun(run.id))[0]?.verdict).toBeNull();
    cloud.resultsUnreadable = false;
    await reconcile();
    expect((await listAcousticAttemptsForRun(run.id))[0]?.verdict).toBe('succeeded');
  });

  it('purges the audio hash of a finished run whose result stays unreadable', async () => {
    cloud.resultsUnreadable = true;
    cloud.deletesRefused = true;
    const run = await seedRun();
    await deferred(deliver(run));
    await reconcile();
    const [waiting] = await listAcousticAttemptsForRun(run.id);
    expect(waiting).toMatchObject({ terminal: { platformSucceeded: true }, verdict: null });
    expect(waiting?.slotReleasedAt).not.toBeNull();
    expect(waiting?.audioSha256).not.toBe('');

    await sql('DELETE FROM recordings WHERE id = $1', [run.recordingId]);
    const errors = vi.spyOn(logger, 'error');
    const warnings = vi.spyOn(logger, 'warn');
    await reconcile();
    // Both failures are reported, and the hash stays while the audio copy exists.
    expect(errors).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ event: 'acoustic_input_cleanup_failed', attemptId: waiting!.id }),
    );
    expect(warnings).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ event: 'acoustic_reconcile_failed', attemptId: waiting!.id }),
    );
    const [uncleaned] = await listAcousticAttemptsForRun(run.id);
    expect(uncleaned).toMatchObject({
      verdict: 'lost',
      verdictReason: 'result_unreadable',
      inputRemovedAt: null,
      audioSha256: waiting!.audioSha256,
    });

    cloud.deletesRefused = false;
    await reconcile();
    expect(cloud.audioObjects).toEqual([]);
    const { rows } = await sql('SELECT * FROM acoustic_attempts');
    expect(rows[0]).toMatchObject({
      audio_sha256: null,
      plan: null,
      metadata_purged_at: expect.any(Date),
      execution_name: waiting!.executionName,
      terminal: { platformSucceeded: true },
    });
    expect(cloud.launches).toBe(1);
  });

  it('lets a new lease owner resume a dispatched attempt without a second launch', async () => {
    cloud.result = () => 'running';
    const run = await seedRun();
    onSleep = async () => {
      await expireLease(run.id);
      const [attempt] = await listAcousticAttemptsForRun(run.id);
      cloud.finish(cloud.executions[0]!, {
        status: 'succeeded',
        plan: planFor(attempt!.audioSha256),
      });
      await deliver(run);
    };
    await expect(deliver(run)).resolves.toBeNull();
    expect(cloud.launches).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
    expect(await transcripts()).toBe(1);
  });

  it('gives a worker that lost the lease before dispatch no permission to launch', async () => {
    const run = await seedRun();
    cloud.beforeStore = async () => {
      await expireLease(run.id);
      await deliver(run);
    };
    await deferred(deliver(run));
    expect((await listAcousticAttemptsForRun(run.id)).map((a) => a.dispatch)).toEqual([
      'refused',
      'authorized',
    ]);
    expect(cloud.launches).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
    expect(await transcripts()).toBe(1);
    expect(cloud.audioObjects).toEqual([]);
  });

  it('launches nothing when the attempt is cancelled before dispatch', async () => {
    const run = await seedRun();
    cloud.beforeStore = async () => {
      const [attempt] = await listAcousticAttemptsForRun(run.id);
      await cancelAcousticAttempt(attempt!.id, 'operator');
    };
    await deferred(deliver(run));
    await expect(deliver(run)).resolves.toBeNull();
    expect((await getTranscriptionRunById(run.id))?.state).toBe('failed');
    expect(cloud.launches).toBe(0);
    expect(cloud.audioObjects).toEqual([]);
    expect(scribe).not.toHaveBeenCalled();
  });

  it('stops the execution of a deleted recording and frees the slot after its confirmed end', async () => {
    cloud.result = () => 'running';
    const run = await seedRun();
    await deferred(deliver(run));
    await reconcile();
    expect(cloud.cancelled).toEqual([]);

    await sql('DELETE FROM recordings WHERE id = $1', [run.recordingId]);
    await reconcile();
    const execution = cloud.executions[0]!;
    expect(cloud.cancelled).toEqual([execution.name]);
    const [open] = await listAcousticAttemptsForRun(run.id);
    expect(open).toMatchObject({ verdict: 'cancelled', slotReleasedAt: null });
    expect(cloud.audioObjects).toHaveLength(1);

    cloud.finish(execution, 'cancelled');
    await reconcile();
    const [closed] = await listAcousticAttemptsForRun(run.id);
    expect(closed?.terminal).toMatchObject({ cancelled: 1, platformSucceeded: false });
    expect(closed?.slotReleasedAt).not.toBeNull();
    expect(cloud.audioObjects).toEqual([]);
    expect(closed).toMatchObject({ audioSha256: '', executionName: execution.name });
  });

  it('keeps the plan while the run needs it, then only the spend record', async () => {
    const run = await seedRun();
    scribe.mockRejectedValueOnce(Object.assign(new Error('busy'), { status: 429 }));
    await expect(deliver(run)).rejects.toThrow('transcription_unavailable_after_retries');
    await reconcile();
    const [waiting] = await listAcousticAttemptsForRun(run.id);
    expect(waiting?.plan).not.toBeNull();
    await deliver(run);
    expect((await getTranscriptionRunById(run.id))?.state).toBe('succeeded');
    expect(cloud.launches).toBe(1);

    await reconcile();
    const { rows } = await sql('SELECT * FROM acoustic_attempts');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: waiting!.id,
      plan: null,
      audio_sha256: null,
      metadata_purged_at: expect.any(Date),
      execution_name: waiting!.executionName,
      terminal: { platformSucceeded: true },
      verdict: 'succeeded',
    });
    expect(JSON.stringify(rows)).not.toContain(waiting!.audioSha256);
    await expect(deliver(run)).resolves.toBeNull();
    expect(cloud.launches).toBe(1);
  });

  it('gives the global slot to one of two concurrent runs', async () => {
    cloud.result = () => 'running';
    const runs = [await seedRun(), await seedRun({ text: 'second' })];
    const outcomes = await Promise.allSettled(runs.map((run) => deliver(run)));
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected']);
    expect(cloud.launches).toBe(1);
    expect(cloud.audioObjects).toHaveLength(1);
    expect((await sql('SELECT count(*)::int AS n FROM acoustic_attempts')).rows[0]?.n).toBe(1);
  });

  it('stops launching at the daily limit and keeps the run waiting', async () => {
    const [first, second] = [await seedRun(), await seedRun({ text: 'second' })];
    await deliver(first, { dailyLaunchLimit: 1 });
    await deferred(deliver(second, { dailyLaunchLimit: 1 }));
    expect(await getTranscriptionRunById(second.id)).toMatchObject({
      state: 'retry_wait',
      submissionSlotsReserved: 0,
      lastSubmissionOutcome: null,
    });
    expect(await listAcousticAttemptsForRun(second.id)).toEqual([]);
    expect(cloud.launches).toBe(1);
  });

  it.each([
    ['an abstention', { status: 'abstained', reason: 'weak_dialogue' }, 'speakers_not_separated'],
    ['a decode failure', { status: 'failed', reason: 'decode_failed' }, 'corrupt_media'],
    [
      'a recording over the length limit',
      { status: 'failed', reason: 'too_long' },
      'voice_analysis_recording_too_long',
    ],
    [
      'a plan for other audio',
      { status: 'succeeded', plan: planFor('d'.repeat(64)) },
      'transcription_permanent_failure',
    ],
  ] as const)('makes no Scribe request after %s', async (_name, result, errorCode) => {
    cloud.result = () => result;
    const run = await seedRun();
    await expect(deliver(run)).resolves.toBeNull();
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'failed',
      errorCode,
      submissionSlotsReserved: 0,
    });
    expect(cloud.launches).toBe(1);
    expect(cloud.audioObjects).toEqual([]);
    expect(scribe).not.toHaveBeenCalled();
  });

  it('reuses a prior deterministic abstention for identical audio in the same workspace even after metadata purge, while staying isolated across tenants, images, preparation versions, and non-abstention failures', async () => {
    cloud.result = () => ({ status: 'abstained', reason: 'no_pair' });
    const first = await seedRun({ text: 'bad-mic-audio', mediaPreparationVersion: 'v1' });
    await expect(deliver(first)).resolves.toBeNull();
    expect(cloud.launches).toBe(1);
    expect(scribe).not.toHaveBeenCalled();

    // Purge attempt metadata (clears acoustic_attempts.audio_sha256); recordings.sha256 still scopes reuse.
    await reconcile();
    const { rows: purgedRows } = await sql(
      'SELECT audio_sha256, metadata_purged_at FROM acoustic_attempts WHERE transcription_run_id = $1',
      [first.id],
    );
    expect(purgedRows[0]).toMatchObject({
      audio_sha256: null,
      metadata_purged_at: expect.any(Date),
    });

    // Same workspace, same audio hash, same prep version, same image -> skips GPU launch.
    const duplicate = await seedRun({ text: 'bad-mic-audio', mediaPreparationVersion: 'v1' });
    await expect(deliver(duplicate)).resolves.toBeNull();
    expect(await getTranscriptionRunById(duplicate.id)).toMatchObject({
      state: 'failed',
      errorCode: 'speakers_not_separated',
      submissionSlotsReserved: 0,
    });
    expect(await listAcousticAttemptsForRun(duplicate.id)).toEqual([]);
    expect(cloud.launches).toBe(1);
    expect(scribe).not.toHaveBeenCalled();

    // Different workspace with identical audio hash -> NO cross-tenant leakage; runs GPU.
    const otherTenant = await seedTenant();
    const foreign = await seedRun({
      text: 'bad-mic-audio',
      mediaPreparationVersion: 'v1',
      workspaceId: otherTenant.workspaceId,
      studentId: otherTenant.studentId,
    });
    await expect(deliver(foreign)).resolves.toBeNull();
    expect(cloud.launches).toBe(2);

    // Different media preparation version in the same workspace -> runs GPU.
    const newPrep = await seedRun({ text: 'bad-mic-audio', mediaPreparationVersion: 'v2' });
    await expect(deliver(newPrep)).resolves.toBeNull();
    expect(cloud.launches).toBe(3);

    // New acoustic image digest in the same workspace -> runs GPU and can succeed.
    const nextImage = FAKE_TARGET.image.replace(/c{64}$/, '1'.repeat(64));
    cloud.image = nextImage;
    cloud.result = ({ sha256 }) => ({ status: 'succeeded', plan: planFor(sha256) });
    const upgraded = await seedRun({ text: 'bad-mic-audio', mediaPreparationVersion: 'v1' });
    await deliver(upgraded, { image: nextImage });
    expect((await getTranscriptionRunById(upgraded.id))?.state).toBe('succeeded');
    expect(cloud.launches).toBe(4);
    expect(scribe).toHaveBeenCalledTimes(1);

    // Prior non-abstention failure (decode_failed) must NEVER block a subsequent run.
    cloud.image = FAKE_TARGET.image;
    cloud.result = () => ({ status: 'failed', reason: 'decode_failed' });
    const failedRun = await seedRun({ text: 'transient-audio', mediaPreparationVersion: 'v1' });
    await expect(deliver(failedRun)).resolves.toBeNull();
    expect(cloud.launches).toBe(5);
    const retryAfterFailure = await seedRun({
      text: 'transient-audio',
      mediaPreparationVersion: 'v1',
    });
    await expect(deliver(retryAfterFailure)).resolves.toBeNull();
    expect(cloud.launches).toBe(6);
  });

  it('pays for one more launch after a confirmed crash, and then stops', async () => {
    cloud.result = () => 'crashed';
    const run = await seedRun();
    await deferred(deliver(run));
    await deferred(deliver(run));
    await expect(deliver(run)).resolves.toBeNull();
    expect((await getTranscriptionRunById(run.id))?.state).toBe('failed');
    expect(cloud.launches).toBe(2);
    expect(scribe).not.toHaveBeenCalled();
  });

  it.each([403, 'never_connected'] as const)(
    'frees the slot after a definite non-launch (%s) and retries later',
    async (answer) => {
      cloud.launchAnswer = answer;
      const run = await seedRun();
      await deferred(deliver(run));
      const [attempt] = await listAcousticAttemptsForRun(run.id);
      expect(attempt?.slotReleasedAt).not.toBeNull();
      expect(cloud.audioObjects).toEqual([]);
      await deferred(deliver(run));
      expect(cloud.launches).toBe(1);

      cloud.launchAnswer = 'ok';
      clock.ahead = 6 * MINUTE;
      await deliver(run);
      expect(cloud.launches).toBe(2);
      expect(scribe).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps an uncertain 503 launch unresolved', async () => {
    cloud.launchAnswer = 503;
    const run = await seedRun();
    await deferred(deliver(run));
    expect((await listAcousticAttemptsForRun(run.id))[0]).toMatchObject({
      launch: { unknown: true },
      slotReleasedAt: null,
    });
  });

  it('uploads nothing when the Job differs from the reviewed one', async () => {
    cloud.jobChanges = { etag: '' };
    const run = await seedRun();
    await deferred(deliver(run));
    expect(await listAcousticAttemptsForRun(run.id)).toEqual([]);
    expect(cloud.calls.filter((call) => call.startsWith('POST'))).toEqual([]);
  });

  it('rejects oversized and changed audio before a launch', async () => {
    const large = await seedRun({ bytes: 512 * 1024 * 1024 + 1 });
    await expect(deliver(large)).resolves.toBeNull();
    expect((await getTranscriptionRunById(large.id))?.errorCode).toBe(
      'voice_analysis_file_too_large',
    );
    expect(cloud.calls).toEqual([]);

    const changed = await seedRun({ text: 'original' });
    const other = Readable.from([Buffer.from('replaced')]);
    vi.spyOn(storage, 'getStream').mockResolvedValueOnce(other);
    await expect(deliver(changed)).resolves.toBeNull();
    expect((await getTranscriptionRunById(changed.id))?.state).toBe('failed');
    expect(cloud.launches).toBe(0);
    expect(cloud.audioObjects).toEqual([]);
    expect(scribe).not.toHaveBeenCalled();
  });

  it('reuses a received Scribe result after a crash before the transcript is stored', async () => {
    const run = await seedRun();
    vi.spyOn(storage, 'putTranscript').mockImplementationOnce(async () => {
      await expireLease(run.id);
      throw new Error('worker stopped');
    });
    await deferred(deliver(run));
    expect(await getTranscriptionRunCheckpoint(run.id)).not.toBeNull();
    await deliver(run);
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'succeeded',
      submissionSlotsReserved: 1,
    });
    expect(await getTranscriptionRunCheckpoint(run.id)).toBeNull();
    expect(scribe).toHaveBeenCalledTimes(1);
    expect(cloud.launches).toBe(1);
  });

  it.each([
    ['transcript', 'putTranscript'],
    ['speaker tracks', 'putRawResponse'],
  ] as const)('stores a paid result later when storage answers 429 (%s)', async (_name, method) => {
    const run = await seedRun();
    const put = vi.spyOn(storage, method as 'putTranscript').mockRejectedValue(busyStorage());
    // More deliveries than there are submission slots.
    for (let delivery = 0; delivery < 4; delivery++) await deferred(deliver(run));
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'retry_wait',
      errorCode: 'transcription_result_pending',
      submissionSlotsReserved: 1,
    });
    // Repeated attempts replace one set of files.
    expect(new Set(put.mock.calls.map(([options]) => options.transcriptId)).size).toBe(1);
    put.mockRestore();
    const transcript = await deliver(run);
    expect(await storage.getText(transcript!.storageUri)).toContain('word0');
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'succeeded',
      submissionSlotsReserved: 1,
    });
    expect(await getTranscriptionRunCheckpoint(run.id)).toBeNull();
    expect(await transcripts()).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
    expect(cloud.launches).toBe(1);
  });

  it('stores a paid result later when the database refuses the transcript', async () => {
    const run = await seedRun();
    await refuseInserts('transcripts');
    await deferred(deliver(run));
    // The next owner crashes, and a third one takes over.
    await deferred(
      deliver(
        run,
        {},
        {
          analyzeJobVoices: async () => {
            await expireLease(run.id);
            throw new Error('worker stopped');
          },
        },
      ),
    );
    await restore('transcripts');
    await deliver(run);
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'succeeded',
      submissionSlotsReserved: 1,
    });
    expect(await transcripts()).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('leaves one set of files, named after the run, while the final commit keeps failing', async () => {
    const files = async () =>
      (await readdir(join(directory, 'transcripts'), { recursive: true })).sort();
    const expire = (runId: string) =>
      sql(
        `UPDATE transcription_run_checkpoints SET created_at = now() - interval '73 hours'
         WHERE run_id = $1`,
        [runId],
      );
    await refuseInserts('transcripts');
    const run = await seedRun();
    await deferred(deliver(run));
    const written = await files();
    expect(written.length).toBeGreaterThan(0);
    // The runbook removes leftovers of an expired run by this prefix.
    expect(written.every((name) => name.startsWith(run.id))).toBe(true);
    await deferred(deliver(run));
    await deferred(deliver(run));
    expect(await files()).toEqual(written);
    const expired = await seedRun({ text: 'second' });
    await deferred(deliver(expired));
    await expire(expired.id);
    await expect(deliver(expired)).resolves.toBeNull();
    expect((await getTranscriptionRunById(expired.id))?.state).toBe('failed');
    expect(await transcripts()).toBe(0);

    // The accepted transcript uses the files that the failed attempts wrote.
    await restore('transcripts');
    const transcript = await deliver(run);
    expect(transcript?.id).toBe(run.id);
    expect(await storage.getText(transcript!.storageUri)).toContain('word0');
    expect((await files()).filter((name) => name.startsWith(run.id))).toEqual(written);
    expect(scribe).toHaveBeenCalledTimes(2);
  });

  it('restores the delivery of an unstored paid result only every five minutes', async () => {
    const waiting = async () =>
      (await listTranscriptionRunsRequiringDelivery(10)).map(({ id }) => id).sort();
    const paid = await seedRun();
    const queued = await seedRun({ text: 'second' });
    vi.spyOn(storage, 'putTranscript').mockRejectedValueOnce(busyStorage());
    await deferred(deliver(paid));
    expect(await waiting()).toEqual([queued.id]);
    await sql(
      `UPDATE transcription_runs SET updated_at = now() - interval '6 minutes' WHERE id = $1`,
      [paid.id],
    );
    expect(await waiting()).toEqual([paid.id, queued.id].sort());

    // Other waiting runs, with or without an error code, and a crashed owner are not delayed.
    for (const errorCode of [null, 'acoustic_analysis_pending']) {
      await sql(
        `UPDATE transcription_runs SET state = 'retry_wait', error_code = $2, updated_at = now()
         WHERE id = $1`,
        [queued.id, errorCode],
      );
      expect(await waiting()).toContain(queued.id);
    }
    await claimTranscriptionRun({ runId: paid.id, claimTtlMs: 10 * MINUTE });
    expect(await waiting()).not.toContain(paid.id);
    await expireLease(paid.id);
    expect(await waiting()).toContain(paid.id);
  });

  it('repeats a failed checkpoint before it stores the transcript', async () => {
    const run = await seedRun();
    await refuseInserts('transcription_run_checkpoints');
    const sleep = vi.fn(async () => restore('transcription_run_checkpoints'));
    const put = vi.spyOn(storage, 'putTranscript').mockRejectedValueOnce(busyStorage());
    await deferred(deliver(run, {}, { sleep }));
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect(await getTranscriptionRunCheckpoint(run.id)).not.toBeNull();
    await deliver(run);
    expect((await getTranscriptionRunById(run.id))?.state).toBe('succeeded');
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('closes a paid result that was neither checkpointed nor stored as ambiguous', async () => {
    await refuseInserts('transcription_run_checkpoints');
    const finished = await seedRun();
    await deliver(finished);
    expect((await getTranscriptionRunById(finished.id))?.state).toBe('succeeded');

    const run = await seedRun({ text: 'second' });
    const sleep = vi.fn(async () => undefined);
    vi.spyOn(storage, 'putTranscript').mockRejectedValueOnce(busyStorage());
    await expect(deliver(run, {}, { sleep })).resolves.toBeNull();
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'failed',
      errorCode: 'transcription_unavailable_after_retries',
      lastSubmissionOutcome: 'ambiguous',
      submissionSlotsReserved: 1,
    });
    await expect(deliver(run)).resolves.toBeNull();
    expect(scribe).toHaveBeenCalledTimes(2);
  });

  it('does not delete a paid result because of the run age or an unreadable checkpoint', async () => {
    const run = await seedRun();
    vi.spyOn(storage, 'putTranscript').mockRejectedValueOnce(busyStorage());
    await deferred(deliver(run));
    await ageRun(run.id);
    await deferred(
      deliver(
        run,
        {},
        {
          analyzeJobVoices: async () => {
            throw new Error('database is restarting');
          },
        },
      ),
    );
    await sql('ALTER TABLE transcription_run_checkpoints RENAME TO hidden_by_test');
    try {
      await deferred(deliver(run));
    } finally {
      await sql('ALTER TABLE hidden_by_test RENAME TO transcription_run_checkpoints');
    }
    await deliver(run);
    expect((await getTranscriptionRunById(run.id))?.state).toBe('succeeded');
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('stops storing a paid result after 72 hours and removes its text', async () => {
    const run = await seedRun();
    vi.spyOn(storage, 'putTranscript').mockRejectedValue(busyStorage());
    await deferred(deliver(run));
    await sql(
      `UPDATE transcription_run_checkpoints SET created_at = now() - interval '73 hours'
       WHERE run_id = $1`,
      [run.id],
    );
    await expect(deliver(run)).resolves.toBeNull();
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'failed',
      errorCode: 'transcription_unavailable_after_retries',
      submissionSlotsReserved: 1,
    });
    expect(await getTranscriptionRunCheckpoint(run.id)).toBeNull();
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the first received result and refuses an owner that lost the run meanwhile', async () => {
    const run = await seedRun();
    const claimed = await claimTranscriptionRun({ runId: run.id, claimTtlMs: 10 * MINUTE });
    const newOwner = randomUUID();
    const save = (claimToken: string, text: string) =>
      saveTranscriptionRunCheckpoint({ runId: run.id, claimToken, result: { text } });
    let late: ReturnType<typeof save> | undefined;
    // Two connections: the takeover is not committed when the old owner starts to save.
    await withPgClientSessionContext({ rlsBypass: true }, async (client) => {
      await client.query('UPDATE transcription_runs SET claim_token = $2 WHERE id = $1', [
        run.id,
        newOwner,
      ]);
      late = save(claimed!.claimToken!, 'late');
      expect(await Promise.race([late, delay(300, 'waiting')])).toBe('waiting');
    });
    expect(await late).toBeNull();
    expect(await getTranscriptionRunCheckpoint(run.id)).toBeNull();

    const answers = await Promise.all([save(newOwner, 'one'), save(newOwner, 'two')]);
    expect(answers[0]).toEqual(answers[1]);
    expect(await save(newOwner, 'three')).toEqual(answers[0]);
    expect(await getTranscriptionRunCheckpoint(run.id)).toMatchObject(answers[0]!);
  });

  it.each([
    [
      'a broken connection',
      () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
      },
    ],
    ['HTTP 503', () => Response.json({}, { status: 503 })],
  ] as const)('does not repeat a sent Scribe request after %s', async (_name, answer) => {
    const fetch = network(answer);
    const run = await seedRun();
    await expect(deliver(run, {}, viaNetwork)).resolves.toBeNull();
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'failed',
      errorCode: 'transcription_unavailable_after_retries',
      lastSubmissionOutcome: 'ambiguous',
      submissionSlotsReserved: 1,
    });
    await expect(deliver(run, {}, viaNetwork)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cloud.launches).toBe(1);
  });

  it.each([
    ['an explicit refusal', () => Response.json({}, { status: 429 })],
    [
      'a connection that was never made',
      () => {
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      },
    ],
  ] as const)('repeats the Scribe request after %s, also after a crash', async (_name, answer) => {
    const fetch = network(answer);
    const run = await seedRun();
    await expect(deliver(run, {}, viaNetwork)).rejects.toThrow(
      'transcription_unavailable_after_retries',
    );
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'retry_wait',
      lastSubmissionOutcome: 'known_failure',
      currentSubmissionSlot: null,
    });
    // The next owner stops before it reserves a slot. The settled request is not doubted again.
    await deferred(
      deliver(
        run,
        {},
        {
          analyzeJobVoices: async () => {
            await expireLease(run.id);
            throw new Error('worker stopped');
          },
        },
      ),
    );
    fetch.mockImplementation(async () => Response.json(scribeAnswer()));
    await deliver(run, {}, viaNetwork);
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'succeeded',
      submissionSlotsReserved: 2,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cloud.launches).toBe(1);
  });

  it('does not repeat a Scribe request whose worker stopped before the answer', async () => {
    const run = await seedRun();
    scribe.mockImplementationOnce(async () => {
      await expireLease(run.id);
      throw new Error('worker stopped');
    });
    await deferred(deliver(run));
    await expect(deliver(run)).resolves.toBeNull();
    expect(await getTranscriptionRunById(run.id)).toMatchObject({
      state: 'failed',
      lastSubmissionOutcome: 'ambiguous',
      submissionSlotsReserved: 1,
    });
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('keeps three bounded submissions for the previous profile', async () => {
    const fetch = network(() => {
      throw new TypeError('fetch failed');
    });
    const run = await seedRun({ profile: MIXED_ELEVENLABS_PROFILE });
    for (let submission = 1; submission <= 2; submission++) {
      await expect(deliver(run, {}, viaNetwork)).rejects.toThrow(
        'transcription_unavailable_after_retries',
      );
    }
    await expect(deliver(run, {}, viaNetwork)).resolves.toBeNull();
    expect((await getTranscriptionRunById(run.id))?.state).toBe('failed');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('starts no paid step for a run older than 24 hours, but finishes a paid result', async () => {
    const stale = await seedRun();
    await ageRun(stale.id);
    await expect(deliver(stale)).resolves.toBeNull();
    expect(await getTranscriptionRunById(stale.id)).toMatchObject({
      state: 'failed',
      errorCode: 'transcription_unavailable_after_retries',
      submissionSlotsReserved: 0,
    });
    expect(cloud.calls).toEqual([]);
    expect(scribe).not.toHaveBeenCalled();

    const paid = await seedRun({ text: 'paid' });
    vi.spyOn(storage, 'putTranscript').mockImplementationOnce(async () => {
      await expireLease(paid.id);
      throw new Error('worker stopped');
    });
    await deferred(deliver(paid));
    await ageRun(paid.id);
    await deliver(paid);
    expect((await getTranscriptionRunById(paid.id))?.state).toBe('succeeded');
    expect(cloud.launches).toBe(1);
    expect(scribe).toHaveBeenCalledTimes(1);
  });

  it('keeps the mode stored with a run through selection and rollback', async () => {
    const legacy = await seedRun({ profile: MIXED_ELEVENLABS_PROFILE });
    await deliver(legacy);
    expect(scribe.mock.calls[0]?.[0].configByProvider.elevenlabs).toMatchObject({
      diarization: 'legacy-pair',
    });
    expect(cloud.calls).toEqual([]);
    expect(await getTranscriptionRunCheckpoint(legacy.id)).toBeNull();

    const selected = await seedRun({ text: 'second' });
    await expect(deliver(selected, { capable: false })).resolves.toBeNull();
    expect((await getTranscriptionRunById(selected.id))?.state).toBe('failed');
    expect(scribe).toHaveBeenCalledTimes(1);
  });
});

function scribeResult(): SttTranscriptionResult {
  return {
    provider: 'elevenlabs',
    model: 'scribe_v2',
    language: 'auto',
    text: 'raw',
    segments: speech.map(([start, end], index) => ({
      start,
      end,
      text: `word${index}`,
      speaker: index % 2,
    })),
    rawResponse: null,
    fallbackUsed: false,
  };
}

/** The same words as the provider sends them. */
const scribeAnswer = () => ({
  language_code: 'eng',
  language_probability: 1,
  text: 'raw',
  words: speech.map(([start, end], index) => ({
    type: 'word',
    text: `word${index}`,
    logprob: -0.1,
    speaker_id: `speaker_${index % 2}`,
    start,
    end,
  })),
});

async function seedTenant() {
  const [workspaceId, userId, studentId] = [randomUUID(), randomUUID(), randomUUID()];
  await sql('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [workspaceId, 'Acoustic test']);
  await sql("INSERT INTO users (id, email, password_hash, role) VALUES ($1, $2, 'hash', 'user')", [
    userId,
    `${userId}@example.test`,
  ]);
  await sql(
    "INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')",
    [workspaceId, userId],
  );
  await sql("INSERT INTO students (id, student, workspace_id) VALUES ($1, 'Alex', $2)", [
    studentId,
    workspaceId,
  ]);
  return { workspaceId, studentId };
}
