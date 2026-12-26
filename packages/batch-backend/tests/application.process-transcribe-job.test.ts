import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';

import type { SttProviderId } from '@esl-pipeline/contracts';
import { createSttEngine, type SttTranscriptionResult } from '@esl-pipeline/stt-core';
import { createDeepgramSttProvider } from '@esl-pipeline/stt-provider-deepgram';
import { createElevenLabsSttProvider } from '@esl-pipeline/stt-provider-elevenlabs';

const jobLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  child: vi.fn(),
}));

const transcriptionRuns = vi.hoisted(() => ({
  claim: vi.fn(async ({ runId }: { runId: string }) => ({
    id: runId,
    recordingId: runId,
    provider: 'elevenlabs',
    requestProfile: 'mixed-recording-elevenlabs-scribe-v2-v1',
    claimToken: 'claim-token',
    submissionSlotsReserved: 0,
  })),
  reserve: vi.fn(async ({ runId }: { runId: string }) => ({
    id: runId,
    submissionSlotsReserved: 1,
    currentSubmissionSlot: 1,
  })),
  renew: vi.fn(async () => ({ id: 'run', claimToken: 'claim-token' })),
  complete: vi.fn(async ({ transcript }: { transcript: { id?: string } }) => ({
    transcriptId: transcript.id ?? 'transcript-1',
  })),
  get: vi.fn(async () => ({ submissionSlotsReserved: 1 })),
  retry: vi.fn(async () => ({ state: 'retry_wait' as const })),
  fail: vi.fn(async () => ({ state: 'failed' as const })),
}));

vi.mock('../src/infrastructure/logger.js', () => ({
  createJobLogger: vi.fn(() => jobLogger),
}));

vi.mock('../src/domain/transcription-run-repository.js', () => ({
  claimTranscriptionRun: transcriptionRuns.claim,
  reserveTranscriptionSubmissionSlot: transcriptionRuns.reserve,
  completeTranscriptionRun: transcriptionRuns.complete,
  getTranscriptionRunById: transcriptionRuns.get,
  markTranscriptionRunRetryWait: transcriptionRuns.retry,
  failTranscriptionRun: transcriptionRuns.fail,
  renewTranscriptionRunLease: transcriptionRuns.renew,
}));

import { alignMixedDialogue } from '../src/application/align-mixed-dialogue.js';
import { buildLessonMemoryEnvelope } from '../src/application/lesson-memory-prompt.js';
import type { TranscribeDependencies } from '../src/application/process-transcribe-job.js';
import {
  processTranscribeJob,
  resolveElevenLabsSttApiKey,
} from '../src/application/process-transcribe-job.js';
import {
  ACOUSTIC_ELEVENLABS_PROFILE,
  MIXED_ELEVENLABS_PROFILE,
  resolveTranscriptionRoute,
  TRUSTED_SPLIT_DEEPGRAM_PROFILE,
} from '../src/application/transcription-routing.js';
import type { BatchBackendConfig } from '../src/config/env.js';
import type { RecordingRecord } from '../src/domain/recording-model.js';
import type { TranscriptRecord } from '../src/domain/transcript-model.js';
import type { TranscriptionStorage } from '../src/infrastructure/transcription-storage.js';
import { parseVoicePlan } from '../src/infrastructure/voice-lab.js';

describe('application/process-transcribe-job', () => {
  describe('local mixed-recording dialogue', () => {
    function acousticClaim(id: string, profile = ACOUSTIC_ELEVENLABS_PROFILE) {
      transcriptionRuns.claim.mockResolvedValueOnce({
        id,
        recordingId: id,
        provider: 'elevenlabs',
        requestProfile: profile,
        claimToken: 'claim-token',
        submissionSlotsReserved: 0,
      });
    }
    const sha256 = 'a'.repeat(64);
    const plan = {
      schema: 'auto-dialogue-v1',
      sha256,
      state: 'ok',
      duration: 30,
      speech: [
        [0, 3, 'V8'],
        [4, 7, 'V2'],
        [20, 23, 'V8'],
        [24, 27, 'V2'],
      ],
      exclusions: [{ start: 8, end: 19, reason: 'extra' }],
    };

    function hybrid(unknown: number[][] | undefined, guestSeconds = 0) {
      const speech = Array.from({ length: 6 }, (_, i) => [i * 6, i * 6 + 5, i % 2 ? 'V2' : 'V1']);
      const map = parseVoicePlan(
        {
          ...plan,
          duration: 90,
          unknown,
          speech: [...speech, [36, 40, 'V1'], [41, 48, 'V1'], [48, 65, 'V2'], [82, 87, 'V1']],
          exclusions: [{ start: 66, end: 81, reason: 'extra' }],
        },
        sha256,
      );
      const word = (speaker: number, start: number, end: number, text: string) => ({
        speaker,
        start,
        end,
        text,
      });
      const segments = [
        ...speech.map((_, i) => word(i % 2, i * 6, i * 6 + 5, 'live')),
        word(0, 35.9, 36.3, 'edge'),
        word(0, 38, 38, 'point'),
        word(0, 40.3, 40.6, 'pause'),
        word(0, 47.9, 48.1, 'BAD-cross'),
        word(1, 48, 48, 'BAD-point'),
        word(0, 48.1, 48.5, 'BAD-conflict'),
        word(9, 49, 49 + guestSeconds, 'BAD-actor'),
        word(2, 66, 70, 'BAD-video'),
        word(3, 70, 76, 'BAD-video'),
        word(4, 76, 80, 'BAD-narrator'),
        word(0, 80, 80, 'BAD-shared'),
        word(4, 82, 82.5, 'BAD-tail'),
        word(0, 83, 84, 'return'),
      ];
      return alignMixedDialogue(
        {
          provider: 'elevenlabs',
          model: 'scribe_v3',
          language: 'auto',
          text: 'raw',
          fallbackUsed: false,
          rawResponse: null,
          segments,
        },
        map,
      );
    }

    it('recovers corroborated boundaries but excludes a multi-actor video and role conflicts', () => {
      const result = hybrid([]);
      expect(result.text).toContain('edge point pause');
      expect(result.text).toContain('return');
      expect(result.text).not.toContain('BAD');
      expect(result.summary?.dialogue).toMatchObject({ paired: true, recovered: 3 });
    });
    it('does not interpolate through unknown speech or when the old plan lacks unknown intervals', () => {
      expect(hybrid([[40.7, 40.9]]).text).not.toContain('pause');
      expect(hybrid([[35.8, 36]]).text).not.toContain('edge');
      expect(hybrid(undefined).summary?.dialogue).toMatchObject({ recovered: 0 });
    });
    it('keeps vetoes when a long additional actor makes the reverse mapping uncertain', () => {
      const result = hybrid([], 12);
      expect(result.summary?.dialogue).toMatchObject({ paired: false, recovered: 0 });
      expect(result.text).not.toContain('BAD');
      expect(result.text).toContain('return');
    });

    it.each([
      [0, 1, 2, 3],
      [2, 7, 8, 7],
      [1, 1, 1, 1],
      [5, 2, 2, 5],
    ])('uses acoustic identity during ordinary conversation (%i, %i, %i, %i)', (...labels) => {
      const ordinary = parseVoicePlan({ ...plan, exclusions: [] }, sha256);
      const result = alignMixedDialogue(
        {
          provider: 'elevenlabs',
          model: 'scribe_v3',
          language: 'auto',
          rawResponse: null,
          text: 'unfiltered',
          fallbackUsed: false,
          segments: ordinary.speech.map(([start, end], i) => ({
            start,
            end,
            text: 'word' + i,
            speaker: labels[i],
          })),
        },
        ordinary,
      );
      expect(result.segments.map((s) => [s.speaker, s.text])).toEqual([
        [0, 'word0'],
        [1, 'word1'],
        [0, 'word2'],
        [1, 'word3'],
      ]);
      expect(result.summary?.dialogue).toMatchObject({ omittedWords: 0, excludedIntervals: 0 });
    });

    it.each(['timeline', 'stack'] as const)(
      'keeps two anonymous tracks and only eligible words in %s',
      async (mode) => {
        const recording = { ...createRecording('multi'), sha256 };
        acousticClaim(recording.id);
        const config = createConfig();
        config.stt.defaultProvider = 'elevenlabs';
        config.stt.providers.elevenlabs.apiKey = 'fake';
        config.stt.voiceLabDir = 'fixture';
        config.stt.storeRawResponse = false;
        config.transcription.mode = mode;
        expect(resolveTranscriptionRoute({ config, topology: 'mixed_recording' }).profile).toBe(
          ACOUSTIC_ELEVENLABS_PROFILE,
        );
        expect(ACOUSTIC_ELEVENLABS_PROFILE).not.toEqual(MIXED_ELEVENLABS_PROFILE);
        expect(
          resolveTranscriptionRoute({ config, topology: 'trusted_split_channels' }).profile,
        ).toBe(TRUSTED_SPLIT_DEEPGRAM_PROFILE);
        const words = [
          ['ask', 9, 0, 1],
          ['answer', 4, 4, 5],
          ['continued', 4, 6, 7],
          ['BAN-edge', 4, 6.9, 8.5],
          ['BAN-guest', 7, 9, 12],
          ['BAN-reused', 4, 15, 16],
          ['BAN-gap', 9, 19.1, 19.5],
          ['again', 3, 20, 21],
          ['reply', 1, 24, 25],
          ['BAN-tail', 7, 25, 25.6],
        ].map(([text, id, start, end]) => ({ text, speaker_id: 'speaker_' + id, start, end }));
        const convert = vi.fn(async (_: Record<string, unknown>) => ({
          text: 'BAN-raw',
          words: [
            ...words.slice(0, 1),
            { text: 'BAN-punctuation', type: 'punctuation', start: 9, end: 10 },
            ...words.slice(1),
          ],
        }));
        const engine = createSttEngine([
          createElevenLabsSttProvider({ clientFactory: () => ({ speechToText: { convert } }) }),
        ]);
        const storage = createStorageStub();
        storage.getProviderSubmissionSource = async () => ({
          kind: 'url',
          url: 'https://example.test/mock',
        });
        const texts: string[] = [];
        const saveText = storage.putTranscript;
        storage.putTranscript = async (args) => {
          texts.push(args.text);
          return saveText(args);
        };
        const artifacts: unknown[] = [];
        const saveJson = storage.putRawResponse;
        storage.putRawResponse = async (args) => {
          artifacts.push(args.json);
          return saveJson(args);
        };
        const result = await processTranscribeJob(
          { recordingId: recording.id },
          {
            config,
            storage,
            sttTranscribe: (args) => engine.transcribe(args),
            analyzeVoices: async (args) => parseVoicePlan(plan, args.sha256),
            recordings: { getById: async () => recording, updateStatus: vi.fn() },
            publishEvent: vi.fn(),
          },
        );
        expect(convert).toHaveBeenCalledTimes(1);
        expect(convert.mock.calls[0]![0]).not.toHaveProperty('numSpeakers');
        expect(result?.summaryJson).toMatchObject({
          sttRequestProfile: ACOUSTIC_ELEVENLABS_PROFILE,
          dialogue: { providerSpeakerCount: 5, omittedWords: 5, excludedIntervals: 1 },
        });
        expect(texts).toHaveLength(3);
        expect(texts[0]).toContain('Listening excluded');
        expect(texts[1]).toBe('ask\nagain');
        expect(texts[2]).toBe('answer continued\nreply');
        expect(JSON.stringify([texts, artifacts, result?.summaryJson])).not.toContain('BAN-');
        const confirmed = texts[0]!
          .replaceAll('Speaker 1', 'Teacher')
          .replaceAll('Speaker 2', 'Student');
        const input = buildLessonMemoryEnvelope({ transcriptText: confirmed }).input;
        expect(input).not.toContain('Listening excluded');
        expect(input).not.toContain('Non-speech:');
        const helper = input.split('label="STUDENT_ONLY_HELPER_TRANSCRIPT">')[1];
        expect(helper).toContain('reply');
        expect(helper).not.toContain('ask');
      },
    );

    it('fails before reserving a provider call if the audio identity or pair is unsafe', async () => {
      for (const invalid of [
        { ...plan, sha256: 'b'.repeat(64) },
        { ...plan, state: 'weak_dialogue' },
        { ...plan, speech: [[1, 2, 'V1']] },
        { ...plan, exclusions: [{ start: 2, end: 22, reason: 'extra' }] },
      ])
        expect(() => parseVoicePlan(invalid, sha256)).toThrow();
      const recording = { ...createRecording('no-pair'), sha256 };
      acousticClaim(recording.id);
      const config = createConfig();
      config.stt.voiceLabDir = 'fixture';
      const submit = vi.fn();
      transcriptionRuns.reserve.mockClear();
      const out = await processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage: createStorageStub(),
          sttTranscribe: submit,
          analyzeVoices: async () => parseVoicePlan({ ...plan, state: 'ambiguous' }, sha256),
          recordings: { getById: async () => recording, updateStatus: vi.fn() },
          publishEvent: vi.fn(),
        },
      );
      expect(out).toBeNull();
      expect(transcriptionRuns.reserve).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
    });

    it('cancels local work before billing when the transcription lease is lost', async () => {
      const recording = { ...createRecording('lost-lease'), sha256 };
      acousticClaim(recording.id);
      const config = createConfig();
      config.stt.voiceLabDir = 'fixture';
      config.transcription.claimTtlMs = 60_000;
      transcriptionRuns.renew.mockResolvedValueOnce(null as never);
      transcriptionRuns.reserve.mockClear();
      transcriptionRuns.fail.mockClear();
      const submit = vi.fn();
      vi.useFakeTimers();
      try {
        const job = processTranscribeJob(
          { recordingId: recording.id },
          {
            config,
            storage: createStorageStub(),
            sttTranscribe: submit,
            analyzeVoices: ({ signal }) =>
              new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(new Error('cancelled')), {
                  once: true,
                });
              }),
            recordings: { getById: async () => recording, updateStatus: vi.fn() },
            publishEvent: vi.fn(),
          },
        );
        const stopped = expect(job).rejects.toThrow('requires another delivery');
        await vi.advanceTimersByTimeAsync(21_000);
        await stopped;
        expect(transcriptionRuns.reserve).not.toHaveBeenCalled();
        expect(transcriptionRuns.fail).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([ACOUSTIC_ELEVENLABS_PROFILE, 'mixed-recording-elevenlabs-auto-dialogue-v1'])(
      'does not downgrade a queued %s request after a worker configuration change',
      async (profile) => {
        const recording = createRecording('restarted');
        acousticClaim(recording.id, profile);
        transcriptionRuns.reserve.mockClear();
        const submit = vi.fn();
        await processTranscribeJob(
          { recordingId: recording.id },
          {
            config: createConfig(),
            storage: createStorageStub(),
            sttTranscribe: submit,
            recordings: { getById: async () => recording, updateStatus: vi.fn() },
            publishEvent: vi.fn(),
          },
        );
        expect(transcriptionRuns.reserve).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      },
    );
  });

  it('projects a committed terminal failure after all three submission slots are exhausted', async () => {
    const recording = createRecording('reservation-exhausted');
    const publishEvent = vi.fn();
    transcriptionRuns.reserve.mockResolvedValueOnce(null as never);
    transcriptionRuns.fail.mockResolvedValueOnce({ state: 'failed' } as never);
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage: createStorageStub(),
        sttTranscribe: vi.fn(),
        recordings: { getById: async () => recording, updateStatus },
        transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
        publishEvent,
      },
    );

    expect(transcriptionRuns.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'ambiguous',
        errorCode: 'transcription_unavailable_after_retries',
      }),
    );
    expect(publishEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ recording: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  it('does not publish a fabricated failed projection when terminal transition loses authority', async () => {
    const recording = createRecording('reservation-authority-lost');
    const publishEvent = vi.fn();
    transcriptionRuns.reserve.mockResolvedValueOnce(null as never);
    transcriptionRuns.fail.mockResolvedValueOnce(null as never);
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage: createStorageStub(),
        sttTranscribe: vi.fn(),
        recordings: { getById: async () => recording, updateStatus },
        transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
        publishEvent,
      },
    );

    expect(publishEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ recording: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  it('acknowledges a durably terminal provider account failure without another delivery', async () => {
    const recording = createRecording('provider-account-unavailable');
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    const publishEvent = vi.fn();
    transcriptionRuns.retry.mockClear();
    transcriptionRuns.fail.mockClear();
    jobLogger.error.mockClear();

    await expect(
      processTranscribeJob(
        { recordingId: recording.id },
        {
          config: createConfig(),
          storage: createStorageStub(),
          sttTranscribe: vi.fn(async () => {
            throw Object.assign(new Error('PROVIDER_SECRET'), {
              code: 'PROVIDER_ACCOUNT_UNAVAILABLE',
              status: 402,
            });
          }),
          recordings: { getById: async () => recording, updateStatus },
          transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
          publishEvent,
        },
      ),
    ).resolves.toBeNull();

    expect(transcriptionRuns.retry).not.toHaveBeenCalled();
    expect(transcriptionRuns.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'transcription_provider_account_unavailable',
        outcome: 'known_failure',
      }),
    );
    expect(recording).toMatchObject({
      status: 'failed',
      error: 'transcription_provider_account_unavailable',
    });
    expect(publishEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        run: expect.objectContaining({ state: 'failed' }),
      }),
    );
    expect(jobLogger.error.mock.calls[0]?.[1]).toMatchObject({
      errorCode: 'transcription_provider_account_unavailable',
      providerStatus: 402,
    });
    expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain('PROVIDER_SECRET');
  });

  it.each([
    { detail: { code: 'insufficient_credits' }, status: 402, hasSlot: true, usesBackup: true },
    { detail: { status: 'quota_exceeded' }, status: 401, hasSlot: true, usesBackup: true },
    { detail: { code: 'invalid_api_key' }, status: 401, hasSlot: true, usesBackup: false },
    { detail: { code: 'insufficient_credits' }, status: 402, hasSlot: false, usesBackup: false },
  ])(
    'fences ElevenLabs backup dispatch for $detail with a fresh slot available: $hasSlot',
    async ({ detail, status, hasSlot, usesBackup }) => {
      const recording = createRecording('elevenlabs-credential-backup');
      const config = createConfig();
      config.stt.providers.elevenlabs = {
        apiKey: 'test-primary',
        fallbackApiKey: 'test-backup',
        model: 'scribe_v3',
      };
      const getProviderSubmissionSource = vi
        .fn(async () => ({ kind: 'url' as const, url: 'https://example.test/primary.wav' }))
        .mockResolvedValueOnce({ kind: 'url', url: 'https://example.test/primary.wav' })
        .mockResolvedValueOnce({ kind: 'url', url: 'https://example.test/backup.wav' });
      const requests: Array<{
        key: string | null;
        source: ReturnType<FormData['get']>;
        model: ReturnType<FormData['get']>;
      }> = [];
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const request = new Request(input, init);
        const form = await request.formData();
        requests.push({
          key: request.headers.get('xi-api-key'),
          source: form.get('source_url'),
          model: form.get('model_id'),
        });
        if (requests.length === 1) return Response.json({ detail }, { status });
        return Response.json({
          language_code: 'eng',
          language_probability: 1,
          text: 'Hello there',
          words: [
            {
              type: 'word',
              text: 'Hello',
              logprob: -0.1,
              speaker_id: 'speaker_0',
              start: 0,
              end: 0.5,
            },
            {
              type: 'word',
              text: 'there',
              logprob: -0.1,
              speaker_id: 'speaker_1',
              start: 1,
              end: 1.5,
            },
          ],
        });
      });
      transcriptionRuns.reserve.mockClear();
      transcriptionRuns.renew.mockClear();
      const firstSlot = hasSlot ? 1 : 3;
      transcriptionRuns.reserve.mockResolvedValueOnce({
        id: recording.id,
        submissionSlotsReserved: firstSlot,
        currentSubmissionSlot: firstSlot,
      });
      if (usesBackup) {
        transcriptionRuns.reserve.mockResolvedValueOnce({
          id: recording.id,
          submissionSlotsReserved: 2,
          currentSubmissionSlot: 2,
        });
      } else if (!hasSlot) {
        transcriptionRuns.reserve.mockResolvedValueOnce(null as never);
      }

      let result: TranscriptRecord | null;
      try {
        result = await processTranscribeJob(
          { recordingId: recording.id },
          {
            config,
            storage: { ...createStorageStub(), getProviderSubmissionSource },
            recordings: { getById: async () => recording, updateStatus: async () => recording },
            publishEvent: vi.fn(),
          },
        );
      } finally {
        fetch.mockRestore();
      }

      const expectedRequests = [
        { key: 'test-primary', source: 'https://example.test/primary.wav', model: 'scribe_v3' },
      ];
      if (usesBackup) {
        expectedRequests.push({
          key: 'test-backup',
          source: 'https://example.test/backup.wav',
          model: 'scribe_v3',
        });
        expect(result).toMatchObject({ model: 'scribe_v3', sttProvider: 'elevenlabs' });
        expect(transcriptionRuns.renew).toHaveBeenCalledWith(
          expect.objectContaining({ submissionSlot: 2 }),
        );
      } else {
        expect(result).toBeNull();
      }
      expect(requests).toEqual(expectedRequests);
      expect(transcriptionRuns.reserve).toHaveBeenCalledTimes(status === 402 || usesBackup ? 2 : 1);
      expect(getProviderSubmissionSource).toHaveBeenCalledTimes(expectedRequests.length);
    },
  );

  it('marks a recording failed when a forced route-resolution error occurs before provider execution', async () => {
    const recording = {
      ...createRecording('trusted-override'),
      audioTopology: 'trusted_split_channels' as const,
    };
    const config = createConfig();
    config.transcription.hardOverride = 'elevenlabs';
    const sttTranscribe = vi.fn();
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    const publishEvent = vi.fn();

    await expect(
      processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage: createStorageStub(),
          sttTranscribe,
          recordings: {
            getById: async () => recording,
            updateStatus,
          },
          transcripts: {
            getByRecordingId: async () => null,
            insert: vi.fn(),
          },
          publishEvent,
        },
      ),
    ).resolves.toBeNull();

    expect(sttTranscribe).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        id: recording.id,
        status: 'failed',
        error: 'transcription_permanent_failure',
      }),
    );
    expect(publishEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'recording_state_changed',
        recording: expect.objectContaining({ status: 'failed' }),
      }),
    );
  });

  it('keeps trusted Deepgram and ordinary mixed ElevenLabs routes distinct', () => {
    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    config.stt.trustedSplitProvider = 'deepgram';

    expect(resolveTranscriptionRoute({ config, topology: 'mixed_recording' })).toEqual({
      provider: 'elevenlabs',
      profile: MIXED_ELEVENLABS_PROFILE,
    });

    expect(resolveTranscriptionRoute({ config, topology: 'trusted_split_channels' })).toEqual({
      provider: 'deepgram',
      profile: TRUSTED_SPLIT_DEEPGRAM_PROFILE,
    });
    expect(() =>
      resolveTranscriptionRoute({
        config,
        topology: 'trusted_split_channels',
        requestedProvider: 'elevenlabs',
      }),
    ).toThrow(/require the Deepgram multichannel route/i);
    expect(
      resolveTranscriptionRoute({
        config,
        topology: 'mixed_recording',
        requestedProvider: 'elevenlabs',
      }),
    ).toEqual({ provider: 'elevenlabs', profile: MIXED_ELEVENLABS_PROFILE });

    config.transcription.hardOverride = 'deepgram';
    expect(resolveTranscriptionRoute({ config, topology: 'trusted_split_channels' })).toEqual({
      provider: 'deepgram',
      profile: TRUSTED_SPLIT_DEEPGRAM_PROFILE,
    });
  });

  it('persists the ingest-captured preparation version rather than the worker media module version', async () => {
    const recording = createRecording('recording-1');
    const transcriptStore: TranscriptRecord[] = [];
    const updates: string[] = [];

    const storage = createStorageStub();
    const sttTranscribe = vi.fn(async () =>
      createSttResult({
        provider: 'elevenlabs',
        model: 'nova-3',
        language: 'multi',
        text: 'Hello there Hi!',
        segments: [
          { text: 'Hello there', speaker: 0, start: 0.2, end: 0.8 },
          { text: 'Hi!', speaker: 1, start: 1, end: 1.3 },
        ],
      }),
    );

    const result = await processTranscribeJob(
      { recordingId: recording.id, mediaPreparationVersion: 'recording-media-vA' },
      {
        config: createConfig(),
        storage,
        sttTranscribe,
        recordings: {
          async getById(id: string) {
            return id === recording.id ? recording : null;
          },
          async updateStatus({ id, status, error }) {
            if (id !== recording.id) return null;
            recording.status = status;
            recording.error = error ?? null;
            updates.push(status);
            return recording;
          },
        },
        transcripts: {
          async getByRecordingId() {
            return transcriptStore[0] ?? null;
          },
          async insert(params) {
            const transcript: TranscriptRecord = {
              id: params.id ?? 'transcript-1',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            transcriptStore.push(transcript);
            return transcript;
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(result).not.toBeNull();
    expect(result?.recordingId).toBe(recording.id);
    expect(result?.mode).toBe('timeline');
    expect(result?.fallbackUsed).toBe(false);
    expect(result?.sttProvider).toBe('elevenlabs');
    expect(result).toMatchObject({ workingVersion: 1, contentHash: expect.any(String) });
    expect((result?.summaryJson as { provider?: unknown } | null)?.provider).toBe('elevenlabs');
    expect(
      (result?.summaryJson as { mediaPreparationVersion?: unknown } | null)
        ?.mediaPreparationVersion,
    ).toBe('recording-media-vA');
    expect(updates).toEqual(['transcribing', 'transcribed']);
    expect(sttTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'elevenlabs',
      }),
    );
  });

  it('passes a lazy storage-owned provider submission source to the STT engine', async () => {
    const recording = createRecording('recording-source');
    const source = {
      kind: 'file' as const,
      path: 'C:\\recordings\\audio.opus',
      filename: 'audio.opus',
      contentType: 'audio/ogg',
      contentLength: 128,
    };
    const getProviderSubmissionSource = vi.fn(async (uri: string) => {
      expect(uri).toBe(recording.storageUri);
      return source;
    });
    const storage: TranscriptionStorage = {
      ...createStorageStub(),
      getProviderSubmissionSource,
    };
    const sttTranscribe: TranscribeDependencies['sttTranscribe'] = vi.fn(async ({ context }) => {
      expect(context.getSubmissionSource).toBeDefined();
      await expect(context.getSubmissionSource?.()).resolves.toEqual(source);
      return createSttResult({
        provider: 'deepgram',
        model: 'nova-3',
        language: 'multi',
        text: 'Hello there',
        segments: [
          { text: 'Hello', speaker: 0, start: 0, end: 0.5 },
          { text: 'there', speaker: 1, start: 0.6, end: 1 },
        ],
      });
    });

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage,
        sttTranscribe,
        recordings: {
          async getById() {
            return recording;
          },
          async updateStatus({ status, error }) {
            recording.status = status;
            recording.error = error ?? null;
            return recording;
          },
        },
        transcripts: {
          async getByRecordingId() {
            return null;
          },
          async insert(params) {
            return {
              id: params.id ?? 'transcript-source',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(getProviderSubmissionSource).toHaveBeenCalledTimes(1);
  });

  it('leaves historical recordings without a preparation version cache-ineligible', async () => {
    const recording = createRecording('historical-recording');
    const transcriptStore: TranscriptRecord[] = [];

    const result = await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage: createStorageStub(),
        sttTranscribe: vi.fn(async () =>
          createSttResult({
            provider: 'deepgram',
            model: 'nova-3',
            language: 'multi',
            text: 'Historical recording.',
            segments: [
              { text: 'Historical', speaker: 0, start: 0, end: 0.4 },
              { text: 'recording.', speaker: 1, start: 0.5, end: 1 },
            ],
          }),
        ),
        recordings: {
          async getById(id: string) {
            return id === recording.id ? recording : null;
          },
          async updateStatus({ id, status, error }) {
            if (id !== recording.id) return null;
            recording.status = status;
            recording.error = error ?? null;
            return recording;
          },
        },
        transcripts: {
          async getByRecordingId() {
            return transcriptStore[0] ?? null;
          },
          async insert(params) {
            const transcript: TranscriptRecord = {
              id: params.id ?? 'historical-transcript',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            transcriptStore.push(transcript);
            return transcript;
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(result?.summaryJson).not.toHaveProperty('mediaPreparationVersion');
  });

  it('accepts ELEVENLABS_API_TOKEN fallback for ElevenLabs STT credentials', () => {
    const config = createConfig();
    config.stt.providers.elevenlabs.apiKey = undefined;
    config.orchestrator.elevenLabsApiKey = undefined;

    const previousApiKey = process.env.ELEVENLABS_API_KEY;
    const previousApiToken = process.env.ELEVENLABS_API_TOKEN;
    delete process.env.ELEVENLABS_API_KEY;
    process.env.ELEVENLABS_API_TOKEN = 'token-only-credential';

    try {
      expect(resolveElevenLabsSttApiKey(config)).toBe('token-only-credential');
    } finally {
      if (previousApiKey === undefined) {
        delete process.env.ELEVENLABS_API_KEY;
      } else {
        process.env.ELEVENLABS_API_KEY = previousApiKey;
      }
      if (previousApiToken === undefined) {
        delete process.env.ELEVENLABS_API_TOKEN;
      } else {
        process.env.ELEVENLABS_API_TOKEN = previousApiToken;
      }
    }
  });

  it('persists fallbackUsed when provider returns fallback transcript', async () => {
    const recording = createRecording('recording-fallback');
    const inserted: TranscriptRecord[] = [];

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage: createStorageStub(),
        sttTranscribe: vi.fn(async () =>
          createSttResult({
            provider: 'elevenlabs',
            model: 'scribe_v2',
            language: 'auto',
            text: 'Fallback text here',
            segments: [
              { text: 'Fallback text', speaker: 0, start: 0.1, end: 0.5 },
              { text: 'here', speaker: 1, start: 0.6, end: 0.9 },
            ],
            fallbackUsed: true,
          }),
        ),
        recordings: {
          async getById() {
            return recording;
          },
          async updateStatus({ status }) {
            recording.status = status;
            return recording;
          },
        },
        transcripts: {
          async getByRecordingId() {
            return null;
          },
          async insert(params) {
            const transcript: TranscriptRecord = {
              id: params.id ?? 'transcript-fallback',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            inserted.push(transcript);
            return transcript;
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(inserted[0]?.fallbackUsed).toBe(true);
    expect(inserted[0]?.sttProvider).toBe('elevenlabs');
  });

  it('acknowledges a terminal recording failure when the provider throws', async () => {
    const recording = createRecording('recording-fail');

    await expect(
      processTranscribeJob(
        { recordingId: recording.id },
        {
          config: createConfig(),
          storage: createStorageStub(),
          sttTranscribe: vi.fn(async () => {
            throw new Error('service unavailable');
          }),
          recordings: {
            async getById() {
              return recording;
            },
            async updateStatus({ status, error }) {
              recording.status = status;
              recording.error = error ?? null;
              return recording;
            },
          },
          transcripts: {
            async getByRecordingId() {
              return null;
            },
            async insert() {
              throw new Error('insert should not be called on failures');
            },
          },
          publishEvent: vi.fn(),
        },
      ),
    ).resolves.toBeNull();

    expect(recording.status).toBe('failed');
    expect(recording.error).toBe('transcription_permanent_failure');
  });

  it('routes a malformed successful trusted-channel Deepgram result through retry_wait classification', async () => {
    const recording = {
      ...createRecording('recording-malformed-deepgram'),
      audioTopology: 'trusted_split_channels' as const,
    };
    const provider = createDeepgramSttProvider({
      clientFactory: () => ({
        listen: {
          v1: {
            media: {
              async transcribeFile() {
                return {
                  metadata: { channels: 2 },
                  results: {
                    channels: [{ alternatives: [{ transcript: 'Only one channel' }] }],
                    utterances: [{ channel: 0, transcript: 'Only one channel', start: 0, end: 1 }],
                  },
                };
              },
            },
          },
        },
      }),
    });
    transcriptionRuns.claim.mockResolvedValueOnce({
      id: recording.id,
      recordingId: recording.id,
      provider: 'deepgram',
      requestProfile: TRUSTED_SPLIT_DEEPGRAM_PROFILE,
      claimToken: 'claim-token',
      submissionSlotsReserved: 0,
    });
    const config = createConfig();
    config.stt.defaultProvider = 'deepgram';
    config.stt.trustedSplitProvider = 'deepgram';
    config.stt.providers.deepgram.apiKey = 'deepgram-test-key';
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    const publishEvent = vi.fn();

    let thrown: unknown;
    try {
      await processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage: createStorageStub(),
          sttTranscribe: ({ context }) =>
            provider.transcribe({
              context,
              config: {
                apiKey: 'deepgram-test-key',
                model: 'nova-3',
                language: 'en',
                trustedSplitChannels: true,
              },
            }),
          recordings: { getById: async () => recording, updateStatus },
          transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
          publishEvent,
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toHaveProperty('message', 'malformed_provider_result');
    expect(transcriptionRuns.retry).toHaveBeenLastCalledWith(
      expect.objectContaining({ errorCode: 'malformed_provider_result', outcome: 'known_failure' }),
    );
    expect(updateStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: 'transcribing', error: null }),
    );
    expect(publishEvent).toHaveBeenLastCalledWith(
      expect.objectContaining({ recording: expect.objectContaining({ status: 'transcribing' }) }),
    );
  });

  it.each([
    ['missing_start', undefined, 0.9],
    ['missing_end', 0.5, undefined],
    ['non_finite_start', NaN, 0.9],
    ['non_finite_end', 0.5, Infinity],
    ['negative_start', -0.5, 0.9],
    ['reversed_timing', 0.9, 0.5],
    ['invalid_speaker_attribution', 0.5, 0.9],
  ])(
    'terminalizes first-submission %s and logs only controlled diagnostics',
    async (issue, start, end) => {
      const secret = 'TRANSCRIPT_SECRET_DO_NOT_LOG';
      const resultModelSecret = 'RESULT_MODEL_SECRET_DO_NOT_LOG';
      const recording = createRecording('recording-structural-rejection');
      const sttTranscribe = vi.fn(async () =>
        createSttResult({
          provider: 'elevenlabs',
          model: resultModelSecret,
          language: 'auto',
          text: `Teacher ${secret} Student`,
          segments: [
            { text: 'Teacher', speaker: 0, start: 0, end: 0.4 },
            { text: secret, start: start as number | undefined, end: end as number | undefined },
            { text: 'Student', speaker: 1, start: 1, end: 1.4 },
          ],
        }),
      );
      const updateStatus = vi.fn(async ({ status, error }) => {
        recording.status = status;
        recording.error = error ?? null;
        return recording;
      });
      transcriptionRuns.claim.mockClear();
      transcriptionRuns.get.mockClear();
      transcriptionRuns.retry.mockClear();
      transcriptionRuns.fail.mockClear();
      jobLogger.error.mockClear();
      transcriptionRuns.claim
        .mockResolvedValueOnce({
          id: recording.id,
          recordingId: recording.id,
          provider: 'elevenlabs',
          requestProfile: MIXED_ELEVENLABS_PROFILE,
          claimToken: 'claim-token',
          submissionSlotsReserved: 0,
        })
        .mockResolvedValueOnce(null as never);
      transcriptionRuns.get
        .mockResolvedValueOnce({ submissionSlotsReserved: 1 } as never)
        .mockResolvedValueOnce({ state: 'failed' } as never);

      const dependencies = {
        config: createConfig(),
        storage: createStorageStub(),
        sttTranscribe,
        recordings: { getById: async () => recording, updateStatus },
        transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
        publishEvent: vi.fn(),
      };
      dependencies.config.stt.defaultProvider = 'elevenlabs';

      await expect(
        processTranscribeJob({ recordingId: recording.id }, dependencies),
      ).resolves.toBeNull();
      await expect(
        processTranscribeJob({ recordingId: recording.id }, dependencies),
      ).resolves.toBeNull();

      expect(sttTranscribe).toHaveBeenCalledTimes(1);
      expect(transcriptionRuns.retry).not.toHaveBeenCalled();
      expect(transcriptionRuns.fail).toHaveBeenCalledTimes(1);
      expect(transcriptionRuns.fail).toHaveBeenCalledWith(
        expect.objectContaining({
          errorCode: 'malformed_provider_result',
          outcome: 'known_failure',
        }),
      );
      expect(recording).toMatchObject({ status: 'failed', error: 'malformed_provider_result' });
      const logFields = jobLogger.error.mock.calls[0]?.[1];
      expect(logFields).toMatchObject({
        provider: 'elevenlabs',
        providerCategory: 'malformed',
        errorCode: 'malformed_provider_result',
        runId: recording.id,
        recordingId: recording.id,
        sttRequestProfile: MIXED_ELEVENLABS_PROFILE,
        providerModel: 'scribe_v2',
        submissionSlot: 1,
        structuralValidation: {
          reason: issue === 'invalid_speaker_attribution' ? issue : 'invalid_segment_timing',
          ...(issue === 'invalid_speaker_attribution'
            ? {}
            : {
                timingIssue: issue,
                segmentIndexBasis: 'normalized',
              }),
          segmentCount: 3,
          lexicalSegmentCount: 3,
          segmentIndex: 1,
        },
      });
      expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain(secret);
      expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain(resultModelSecret);
    },
  );

  it('persists a received structural-failure response before terminalization and logs only its URI', async () => {
    const rawResponse = { providerPayload: 'RAW_PROVIDER_SECRET_DO_NOT_LOG' };
    const recording = createRecording('recording-structural-raw-response');
    const sttTranscribe = vi.fn(async () =>
      createSttResult({
        provider: 'elevenlabs',
        model: 'scribe_v2',
        language: 'auto',
        text: 'Teacher malformed Student',
        segments: [
          { text: 'Teacher', speaker: 0, start: 0, end: 0.4 },
          { text: 'malformed', speaker: 0, start: 0.5, end: 0.4 },
          { text: 'Student', speaker: 1, start: 1, end: 1.4 },
        ],
        rawResponse,
      }),
    );
    const putRawResponse = vi.fn(async () => ({
      uri: 's3://bucket/transcripts/structural-response.json',
      bytes: 1,
      sha256: 'raw-hash',
    }));
    const putTranscript = vi.fn(createStorageStub().putTranscript);
    const insert = vi.fn();
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    transcriptionRuns.claim.mockClear();
    transcriptionRuns.get.mockClear();
    transcriptionRuns.retry.mockClear();
    transcriptionRuns.fail.mockClear();
    jobLogger.error.mockClear();
    transcriptionRuns.claim
      .mockResolvedValueOnce({
        id: recording.id,
        recordingId: recording.id,
        provider: 'elevenlabs',
        requestProfile: MIXED_ELEVENLABS_PROFILE,
        claimToken: 'claim-token',
        submissionSlotsReserved: 0,
      })
      .mockResolvedValueOnce(null as never);
    transcriptionRuns.get
      .mockResolvedValueOnce({ submissionSlotsReserved: 1 } as never)
      .mockResolvedValueOnce({ state: 'failed' } as never);

    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    const dependencies = {
      config,
      storage: { ...createStorageStub(), putRawResponse, putTranscript },
      sttTranscribe,
      recordings: { getById: async () => recording, updateStatus },
      transcripts: { getByRecordingId: async () => null, insert },
      publishEvent: vi.fn(),
    };
    await expect(
      processTranscribeJob({ recordingId: recording.id }, dependencies),
    ).resolves.toBeNull();
    await expect(
      processTranscribeJob({ recordingId: recording.id }, dependencies),
    ).resolves.toBeNull();

    expect(putRawResponse).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ transcriptId: expect.any(String), json: rawResponse }),
    );
    expect(putRawResponse.mock.invocationCallOrder[0]).toBeLessThan(
      transcriptionRuns.fail.mock.invocationCallOrder[0]!,
    );
    expect(putTranscript).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(sttTranscribe).toHaveBeenCalledTimes(1);
    expect(jobLogger.error.mock.calls[0]?.[1]).toMatchObject({
      rawResponseUri: 's3://bucket/transcripts/structural-response.json',
      structuralValidation: { reason: 'invalid_segment_timing' },
    });
    expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain(
      'RAW_PROVIDER_SECRET_DO_NOT_LOG',
    );
  });

  it('does not persist a received structural-failure response when raw-response storage is disabled', async () => {
    const recording = createRecording('recording-structural-raw-disabled');
    const putRawResponse = vi.fn(createStorageStub().putRawResponse);
    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    config.stt.storeRawResponse = false;

    await expect(
      processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage: { ...createStorageStub(), putRawResponse },
          sttTranscribe: async () =>
            createSttResult({
              provider: 'elevenlabs',
              model: 'scribe_v2',
              language: 'auto',
              text: 'Teacher malformed Student',
              segments: [
                { text: 'Teacher', speaker: 0, start: 0, end: 0.4 },
                { text: 'malformed', speaker: 0, start: 0.5, end: 0.4 },
                { text: 'Student', speaker: 1, start: 1, end: 1.4 },
              ],
              rawResponse: { providerPayload: 'not-stored' },
            }),
          recordings: {
            getById: async () => recording,
            updateStatus: async ({ status, error }) => {
              recording.status = status;
              recording.error = error ?? null;
              return recording;
            },
          },
          transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
          publishEvent: vi.fn(),
        },
      ),
    ).resolves.toBeNull();

    expect(putRawResponse).not.toHaveBeenCalled();
  });

  it('keeps reflected signed URL details out of worker persistence and logs', async () => {
    const secret = 'SIGNED_URL_SECRET_123';
    const signedUrl = `https://storage.example.test/audio.mp3?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${secret}`;
    const rawCause = new Error(`provider cause ${signedUrl}`);
    const rawError = new Error(`provider message ${signedUrl}`);
    const providerCodeSecret = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    Object.assign(rawError, {
      body: { message: `provider body ${signedUrl}` },
      status: 504,
      code: providerCodeSecret,
    });
    Object.defineProperty(rawError, 'cause', { value: rawCause, enumerable: true });
    rawError.stack = `Error: provider stack ${signedUrl}`;

    const recording = { ...createRecording('recording-url-secret') };
    recording.storageUri = 's3://bucket/recordings/recording.mp3';
    const storage = createStorageStub();
    storage.getProviderSubmissionSource = async () => ({
      kind: 'url' as const,
      url: signedUrl,
    });
    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    config.stt.providers.elevenlabs.apiKey = 'elevenlabs-test-key';
    const convert = vi.fn().mockRejectedValue(rawError);
    const provider = createElevenLabsSttProvider({
      clientFactory: () => ({ speechToText: { convert } }),
    });
    const sttEngine = createSttEngine([provider]);
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    jobLogger.error.mockClear();

    let thrown: unknown;
    try {
      await processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage,
          sttTranscribe: (args) => sttEngine.transcribe(args),
          recordings: {
            getById: async () => recording,
            updateStatus,
          },
          transcripts: {
            getByRecordingId: async () => null,
            insert: vi.fn(),
          },
          publishEvent: vi.fn(),
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBe(rawError);
    expect((thrown as Error).message).not.toContain(signedUrl);
    expect((thrown as Error).message).not.toContain('X-Amz-Signature');
    expect((thrown as Error).message).not.toContain(secret);
    expect((thrown as Error).message).not.toContain(providerCodeSecret);
    expect((thrown as Error).stack).not.toContain(signedUrl);
    expect((thrown as Error).stack).not.toContain('X-Amz-Signature');
    expect((thrown as Error).stack).not.toContain(secret);
    expect((thrown as Error).stack).not.toContain(providerCodeSecret);
    expect((thrown as Error & { cause?: unknown }).cause).toBeUndefined();
    expect((thrown as Error & { status?: number }).status).toBeUndefined();
    expect((thrown as Error & { code?: string }).code).toBeUndefined();
    expect(recording.status).toBe('transcribing');
    expect(recording.error).toBeNull();
    const persistedRecording = JSON.stringify(recording);
    expect(persistedRecording).not.toContain(signedUrl);
    expect(persistedRecording).not.toContain('X-Amz-Signature');
    expect(persistedRecording).not.toContain(secret);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(jobLogger.error).toHaveBeenCalledTimes(1);
    const loggedError = jobLogger.error.mock.calls[0]?.[0];
    expect(loggedError).toBe('Transcription attempt failed');
    const applicationLogs = JSON.stringify(jobLogger.error.mock.calls);
    expect(applicationLogs).not.toContain(signedUrl);
    expect(applicationLogs).not.toContain('X-Amz-Signature');
    expect(applicationLogs).not.toContain(secret);
    expect(applicationLogs).not.toContain(providerCodeSecret);
    expect(jobLogger.error.mock.calls[0]?.[1]).toMatchObject({
      provider: 'elevenlabs',
      providerCategory: 'transient',
    });
  });

  it('persists a URL-backed provider response once and attaches its URI to the successful transcript', async () => {
    const signedUrl =
      'https://storage.example.test/audio.mp3?X-Amz-Signature=SIGNED_URL_SECRET_123&X-Amz-Security-Token=TEMP_TOKEN_SECRET_456';
    const recording = {
      ...createRecording('recording-url-success'),
      storageUri: 's3://bucket/recordings/recording.mp3',
    };
    const storedTexts: string[] = [];
    const putRawResponse = vi.fn(async () => ({
      uri: 'local://transcripts/raw.json',
      bytes: 1,
      sha256: 'raw-hash',
    }));
    const storage: TranscriptionStorage = {
      ...createStorageStub(),
      putRawResponse,
      async putTranscript({ text }) {
        storedTexts.push(text);
        return { uri: 'local://transcripts/transcript.txt', bytes: text.length, sha256: 'hash' };
      },
      async getProviderSubmissionSource() {
        return { kind: 'url' as const, url: signedUrl };
      },
    };
    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    config.stt.providers.elevenlabs.apiKey = 'elevenlabs-test-key';
    const response = {
      language_code: 'eng',
      language_probability: 1,
      text: 'Hello there',
      words: [
        { text: 'Hello', speakerId: 'speaker_0', start: 0, end: 0.4 },
        { text: 'there', speakerId: 'speaker_1', start: 0.5, end: 0.9 },
      ],
      provider_echo: signedUrl,
      diagnostics: { nested_secret: 'TEMP_TOKEN_SECRET_456' },
    };
    const convert = vi.fn(async (_request: Record<string, unknown>) => response);
    const provider = createElevenLabsSttProvider({
      clientFactory: () => ({ speechToText: { convert } }),
    });
    const sttEngine = createSttEngine([provider]);
    const inserted: TranscriptRecord[] = [];
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    jobLogger.info.mockClear();
    jobLogger.error.mockClear();

    const result = await processTranscribeJob(
      { recordingId: recording.id },
      {
        config,
        storage,
        sttTranscribe: (args) => sttEngine.transcribe(args),
        recordings: {
          getById: async () => recording,
          updateStatus,
        },
        transcripts: {
          getByRecordingId: async () => null,
          async insert(params) {
            const transcript: TranscriptRecord = {
              id: params.id ?? 'transcript-url-success',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            inserted.push(transcript);
            return transcript;
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(result).not.toBeNull();
    expect(recording.status).toBe('transcribed');
    expect(recording.error).toBeNull();
    expect(storedTexts).toContain('[Speaker 1 00:00] Hello\n[Speaker 2 00:01] there');
    expect(inserted[0]?.rawResponseUri).toBe('local://transcripts/raw.json');
    expect(putRawResponse).toHaveBeenCalledTimes(2);
    expect(putRawResponse).toHaveBeenCalledWith(
      expect.objectContaining({ transcriptId: expect.any(String), json: response }),
    );
    expect(putRawResponse).toHaveBeenCalledWith(
      expect.objectContaining({ transcriptId: expect.stringContaining('-speaker-tracks') }),
    );
    expect(convert).toHaveBeenCalledTimes(1);
    const durableState = JSON.stringify({ recording, inserted, storedTexts });
    expect(durableState).not.toContain(signedUrl);
    expect(durableState).not.toContain('SIGNED_URL_SECRET_123');
    expect(durableState).not.toContain('TEMP_TOKEN_SECRET_456');
    expect(JSON.stringify(putRawResponse.mock.calls)).toContain(signedUrl);
    expect(JSON.stringify(jobLogger.info.mock.calls)).not.toContain('SIGNED_URL_SECRET_123');
    expect(JSON.stringify(jobLogger.info.mock.calls)).not.toContain('TEMP_TOKEN_SECRET_456');
    expect(jobLogger.error).not.toHaveBeenCalled();
  });

  it('contains normalized URL credential reflections before worker persistence and logging', async () => {
    const signedUrl =
      'https://storage.example.test/audio.mp3?X-Amz-Signature=SIGNED_URL_SECRET_123&X-Amz-Security-Token=TEMP_TOKEN_SECRET_456';
    const recording = {
      ...createRecording('recording-url-contaminated'),
      storageUri: 's3://bucket/recordings/recording.mp3',
    };
    const storage = createStorageStub();
    const putRawResponse = vi.fn(storage.putRawResponse);
    storage.putRawResponse = putRawResponse;
    storage.getProviderSubmissionSource = async () => ({
      kind: 'url' as const,
      url: signedUrl,
    });
    const config = createConfig();
    config.stt.defaultProvider = 'elevenlabs';
    config.stt.providers.elevenlabs.apiKey = 'elevenlabs-test-key';
    const convert = vi.fn(async (_request: Record<string, unknown>) => ({
      language_code: 'eng',
      language_probability: 1,
      text: signedUrl,
      words: [],
    }));
    const provider = createElevenLabsSttProvider({
      clientFactory: () => ({ speechToText: { convert } }),
    });
    const sttEngine = createSttEngine([provider]);
    const updateStatus = vi.fn(async ({ status, error }) => {
      recording.status = status;
      recording.error = error ?? null;
      return recording;
    });
    jobLogger.info.mockClear();
    jobLogger.error.mockClear();

    let thrown: unknown;
    try {
      await processTranscribeJob(
        { recordingId: recording.id },
        {
          config,
          storage,
          sttTranscribe: (args) => sttEngine.transcribe(args),
          recordings: {
            getById: async () => recording,
            updateStatus,
          },
          transcripts: {
            getByRecordingId: async () => null,
            insert: vi.fn(),
          },
          publishEvent: vi.fn(),
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('transcription_unavailable_after_retries');
    expect(recording.status).toBe('transcribing');
    expect(recording.error).toBeNull();
    expect(putRawResponse).not.toHaveBeenCalled();
    const workerState = JSON.stringify({ recording, thrown });
    expect(workerState).not.toContain(signedUrl);
    expect(workerState).not.toContain('SIGNED_URL_SECRET_123');
    expect(workerState).not.toContain('TEMP_TOKEN_SECRET_456');
    expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain(signedUrl);
    expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain('SIGNED_URL_SECRET_123');
    expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain('TEMP_TOKEN_SECRET_456');
    expect(jobLogger.error.mock.calls[0]?.[1]).toMatchObject({
      provider: 'elevenlabs',
      providerCategory: 'ambiguous',
    });
    expect(convert).toHaveBeenCalledTimes(1);
  });

  it('acknowledges a terminal provider response error after durable failure projection', async () => {
    const recording = createRecording('recording-accepted-response');

    await expect(
      processTranscribeJob(
        { recordingId: recording.id },
        {
          config: createConfig(),
          storage: createStorageStub(),
          sttTranscribe: vi.fn(async () => {
            throw new Error(
              'Deepgram returned async accepted response (request_id=req-123); synchronous transcription response is required.',
            );
          }),
          recordings: {
            async getById() {
              return recording;
            },
            async updateStatus({ status, error }) {
              recording.status = status;
              recording.error = error ?? null;
              return recording;
            },
          },
          transcripts: {
            async getByRecordingId() {
              return null;
            },
            async insert() {
              throw new Error('insert should not be called for async accepted responses');
            },
          },
          publishEvent: vi.fn(),
        },
      ),
    ).resolves.toBeNull();

    expect(recording.status).toBe('failed');
  });

  it('formats transcript with speaker labels and merges adjacent utterances', async () => {
    const recording = createRecording('recording-3');
    const storedTexts: string[] = [];

    const storage: TranscriptionStorage = {
      ...createStorageStub(),
      async putTranscript({ text }) {
        storedTexts.push(text);
        return { uri: 'local://transcripts/transcript.txt', bytes: text.length, sha256: 'hash' };
      },
    };

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage,
        sttTranscribe: vi.fn(async () =>
          createSttResult({
            provider: 'deepgram',
            model: 'nova-3',
            language: 'multi',
            text: 'Hello there. Hi.',
            segments: [
              { text: 'Hello there.', speaker: 0, start: 0, end: 1.2 },
              { text: 'Hi.', speaker: 1, start: 2, end: 2.4 },
            ],
          }),
        ),
        recordings: {
          async getById() {
            return recording;
          },
          async updateStatus({ status }) {
            recording.status = status;
            return recording;
          },
        },
        transcripts: {
          async getByRecordingId() {
            return null;
          },
          async insert(params) {
            return {
              id: params.id ?? 'transcript-3',
              recordingId: params.recordingId,
              storageUri: params.storageUri,
              workingVersion: params.workingVersion,
              contentHash: params.contentHash,
              rawResponseUri: params.rawResponseUri ?? null,
              mode: params.mode,
              model: params.model,
              language: params.language,
              sttProvider: params.sttProvider,
              fallbackUsed: params.fallbackUsed,
              summaryJson: params.summaryJson ?? null,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
          },
        },
        publishEvent: vi.fn(),
      },
    );

    expect(storedTexts).toContain('[Speaker 1 00:00] Hello there.\n[Speaker 2 00:02] Hi.');
    expect(storedTexts).toContain('Hello there.');
    expect(storedTexts).toContain('Hi.');
  });

  it.each(['provider_invalid_present', 'normalization'] as const)(
    'logs allowlisted adapter provenance for %s timing failure',
    async (origin) => {
      const secret = 'TRANSCRIPT_PROVIDER_URL_CREDENTIAL_SECRET';
      const recording = createRecording('recording-provenance');
      const provider = createElevenLabsSttProvider({
        clientFactory: () => ({
          speechToText: {
            convert: async () => ({
              text: secret,
              arbitrary: secret,
              words: [
                { text: ' ', type: 'spacing' },
                {
                  text: secret,
                  type: 'word',
                  speaker_id: 'speaker_0',
                  start: 10,
                  end: origin === 'normalization' ? 11 : 9,
                },
                { text: secret, type: 'word', speaker_id: 'speaker_0', start: 0, end: 1 },
                { text: secret, type: 'word', speaker_id: 'speaker_1', start: 12, end: 13 },
              ],
            }),
          },
        }),
      });
      const sttTranscribe = vi.fn(async ({ context }) => {
        const result = await provider.transcribe({ context, config: { apiKey: 'test' } });
        if (origin === 'normalization') {
          const firstSegment = result.segments[0];
          if (!firstSegment) throw new Error('Expected a normalized segment.');
          result.segments[0] = { ...firstSegment, start: 10, end: 9 };
        }
        result.summary = {
          ...result.summary,
          arbitrary: secret,
          elevenLabsPreMergeTiming: {
            ...(result.summary?.elevenLabsPreMergeTiming as object),
            text: secret,
            start: secret,
            end: secret,
            rawResponse: { secret },
            url: secret,
          },
        };
        return result;
      });
      const config = createConfig();
      config.stt.defaultProvider = 'elevenlabs';
      const storage = createStorageStub();
      storage.getProviderSubmissionSource = async () => ({
        kind: 'url',
        url: 'https://storage.example.test/audio.wav',
      });
      jobLogger.error.mockClear();
      await expect(
        processTranscribeJob(
          { recordingId: recording.id },
          {
            config,
            storage,
            sttTranscribe,
            recordings: {
              getById: async () => recording,
              updateStatus: vi.fn(async () => recording),
            },
            transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
            publishEvent: vi.fn(),
          },
        ),
      ).resolves.toBeNull();
      const fields = jobLogger.error.mock.calls[0]?.[1];
      expect(fields.structuralValidation).toEqual({
        reason: 'invalid_segment_timing',
        segmentCount: 3,
        lexicalSegmentCount: 3,
        segmentIndex: origin === 'normalization' ? 0 : 1,
        segmentIndexBasis: 'normalized',
        timingIssue: 'reversed_timing',
        timingOrigin: origin,
        elevenLabsPreMergeTiming: {
          indexBasis: 'provider_words_zero_based',
          lexicalTokenCount: 3,
          invalidTimingTokenCount: origin === 'normalization' ? 0 : 1,
          ...(origin === 'normalization'
            ? {}
            : { firstInvalidTokenIndex: 1, firstInvalidTimingIssue: 'reversed_timing' }),
        },
      });
      expect(JSON.stringify(jobLogger.error.mock.calls)).not.toContain(secret);
      expect(sttTranscribe).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves ElevenLabs speaker turns through timeline formatting and speaker-track counts', async () => {
    const recording = createRecording('recording-elevenlabs-turns');
    const storedTexts: string[] = [];
    const rawPayloads: unknown[] = [];
    const storage: TranscriptionStorage = {
      ...createStorageStub(),
      async getProviderSubmissionSource() {
        return { kind: 'url' as const, url: 'https://storage.example.test/audio.wav' };
      },
      async putTranscript({ text }) {
        storedTexts.push(text);
        return { uri: 'local://transcripts/transcript.txt', bytes: text.length, sha256: 'hash' };
      },
      async putRawResponse({ json }) {
        rawPayloads.push(json);
        return { uri: 'local://transcripts/transcript.json', bytes: 10, sha256: 'raw-hash' };
      },
    };
    const provider = createElevenLabsSttProvider({
      clientFactory: () => ({
        speechToText: {
          async convert() {
            return {
              text: 'Hello there! [applause] [laughter] Again hi',
              words: [
                { text: 'Hello', type: 'word', speakerId: 'speaker_0', start: 0, end: 0.2 },
                { text: ' ', type: 'spacing', start: 0.2, end: 0.2 },
                { text: 'there', type: 'word', speakerId: 'speaker_0', start: 0.3, end: 0.5 },
                { text: '!', type: 'punctuation', start: 0.5, end: 0.5 },
                {
                  text: '[applause]',
                  type: 'audio_event',
                  speakerId: 'speaker_0',
                  start: 0.6,
                  end: 0.8,
                },
                { text: '[laughter]', type: 'audio_event', start: 0.85, end: 0.9 },
                { text: 'Again', type: 'word', speakerId: 'speaker_0', start: 0.9, end: 1.1 },
                { text: 'hi', type: 'word', speakerId: 'speaker_1', start: 1.2, end: 1.4 },
              ],
            };
          },
        },
      }),
    });

    await processTranscribeJob(
      { recordingId: recording.id },
      {
        config: createConfig(),
        storage,
        sttTranscribe: ({ context }) =>
          provider.transcribe({ context, config: { apiKey: 'elevenlabs-test-key' } }),
        recordings: {
          async getById() {
            return recording;
          },
          async updateStatus({ status, error }) {
            recording.status = status;
            recording.error = error ?? null;
            return recording;
          },
        },
        transcripts: { getByRecordingId: async () => null, insert: vi.fn() },
        publishEvent: vi.fn(),
      },
    );

    expect(storedTexts).toContain(
      '[Speaker 1 00:00] Hello there!\n[Speaker 1 00:01] [applause]\n[00:01] [laughter]\n[Speaker 1 00:01] Again\n[Speaker 2 00:01] hi',
    );
    const speakerTracks = rawPayloads.find(
      (payload) =>
        payload &&
        typeof payload === 'object' &&
        Array.isArray((payload as { tracks?: unknown }).tracks),
    );
    expect(speakerTracks).toMatchObject({
      tracks: [
        { speaker: 0, text: 'Hello there!\nAgain', turns: 2 },
        { speaker: 1, text: 'hi', turns: 1 },
      ],
    });
  });
});

function createRecording(id: string): RecordingRecord {
  return {
    id,
    workspaceId: 'workspace-1',
    source: 'upload',
    audioLifecycle: 'retained',
    studentId: null,
    sourcePath: '/tmp/audio.opus',
    storageUri: 'local://recordings/recording.opus',
    sha256: 'hash',
    bytes: 10,
    durationSec: null,
    channels: null,
    status: 'queued',
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

function createConfig(): BatchBackendConfig {
  return {
    nodeEnv: 'test',
    httpPort: 0,
    pg: {
      enabled: false,
      host: '',
      port: 0,
      user: '',
      password: '',
      database: '',
      applicationName: 'esl-pipeline-test',
      poolMax: 10,
      idleTimeoutMs: 30_000,
      connectionTimeoutMs: 5_000,
      autoMigrateOnBoot: false,
      migrationLockKey: '910001',
    },
    redis: {
      enabled: false,
      host: '',
      port: 0,
    },
    queue: { name: 'esl-jobs' },
    transcription: {
      queueName: 'transcribe-queue',
      mode: 'timeline',
      maxConcurrency: 1,
      sttProvider: 'deepgram',
      sttProviders: ['deepgram', 'elevenlabs', 'google'],
      reconciliationIntervalMs: 30_000,
      reconciliationBatchSize: 100,
    },
    studentMemory: {
      queueName: 'student-memory-queue',
      maxConcurrency: 1,
      openAiBatchEnabled: false,
    },
    stt: {
      defaultProvider: 'deepgram',
      providerOrder: ['deepgram', 'elevenlabs', 'google'],
      storeRawResponse: true,
      providers: {
        deepgram: {
          apiKey: 'dg-key',
          accessToken: undefined,
          model: 'nova-3',
          language: 'multi',
        },
        elevenlabs: {
          apiKey: undefined,
          model: 'scribe_v2',
        },
        google: {
          projectId: '',
          location: 'us-central1',
          recognizer: undefined,
          model: 'latest_long',
          languageCodes: ['en-US'],
          gcsStagingBucket: '',
          gcsStagingPrefix: 'stt-staging',
        },
      },
    },
    recordings: {
      maxFileSize: 0,
      diskReserveBytes: 0,
      audioCleanupEnabled: false,
      audioRecoveryTtlDays: 7,
    },
    deepgram: {
      apiKey: 'dg-key',
      accessToken: undefined,
      model: 'nova-3',
      language: 'multi',
      storeRawResponse: true,
    },
    worker: {
      concurrency: 1,
      maxConcurrentFfmpeg: 1,
      ttsCacheDir: '/tmp/tts-cache',
      ttsCacheMaxAgeDays: 30,
      ttsCacheMaxBytes: 10 * 1024 * 1024 * 1024,
      ttsCacheMaintenanceIntervalMinutes: 60,
      ttsCacheMaintenanceLockKey: '910021',
    },
    mail: {
      enabled: false,
      host: '',
      port: 0,
      from: '',
      secure: false,
    },
    orchestrator: {
      manifestStore: 'filesystem',
      configProvider: 'local',
    },
    auth: {
      jwtSecret: 'secret',
      jwtExpiresIn: '1h',
      refreshTokenExpiresIn: '1d',
      bcryptRounds: 10,
      refreshCookieName: 'esl_refresh',
      refreshCookieSecure: false,
      refreshCookieSameSite: 'lax',
      refreshCookiePath: '/',
    },
    security: {
      maxFileSize: 0,
      allowedMimeTypes: [],
      uploadRateLimit: 0,
      uploadBurstLimit: 0,
      enableFileValidation: false,
      enableFileSanitization: false,
      enableRateLimiting: false,
      enableSecurityLogging: false,
      corsCredentials: false,
      enableCors: false,
      securityHeadersEnabled: false,
      hstsMaxAge: 0,
      uploadQuotaPerUser: 0,
      jobSubmissionRateLimit: 0,
    },
    storage: {
      provider: 'filesystem',
      presignedUrlExpiresIn: 0,
    },
    generation: {
      targets: {
        draft_generation: { provider: 'openai', model: 'gpt-5.2' },
        lesson_memory: { provider: 'openai', model: 'gpt-5.2' },
        homework_memory: { provider: 'openai', model: 'gpt-5.2' },
        student_memory_snapshot: { provider: 'openai', model: 'gpt-5.2' },
        profile_revision_drafting: { provider: 'openai', model: 'gpt-5.2' },
      },
      quotaSourceMode: 'hybrid',
      safetyMode: 'hard_stop',

      maxOutputTokensHard: 1200,

      models: {
        openai: {
          model: 'gpt-5.2',

          allowed: ['gpt-5.2', 'gpt-5-mini'],
        },
      },
      providers: {
        openai: {
          apiKey: undefined,
          requestTimeoutMs: 240_000,
          retryMax: 1,
          retryBackoffMs: 250,
          dailyTokenBudgets: { efficient: 120_000, larger: 120_000 },
          dailyRequestBudget: 40,
          rpmBudget: 3,
        },
      },
    },
    speechPlanner: {
      enabled: false,
      provider: 'openai',
      model: 'gpt-5.6-luna',
      maxOutputTokens: 2400,
      rpmBudget: 4,
      dailyRequestBudget: 120,
      debugLogPlan: false,
    },
    voiceRanker: {
      enabled: true,
      model: 'gpt-5.6-luna',
      maxOutputTokens: 1200,
      rpmBudget: 12,
      dailyRequestBudget: 1000,
      debugLogPlan: false,
    },
    prompt: {
      templatePath: '',
    },
    drafts: {
      localExport: false,
    },
    jobOptions: {
      allowStaticFallback: false,
    },
    opsControl: {
      enabled: false,
      botSharedSecret: undefined,
      statusCommand: 'echo {}',
      backupCommand: 'echo backup',
      artifactIntegrityCommand: 'echo artifact-integrity',
      actionTimeoutMs: 60_000,
      actionHistoryLimit: 100,
      actionRetentionDays: 30,
    },
    experimental: {
      extendedApiEnabled: false,
    },
  };
}

function createStorageStub(): TranscriptionStorage {
  return {
    async putAudio() {
      return { uri: 'local://recordings/recording.opus', bytes: 10, sha256: 'hash' };
    },
    async putTranscript() {
      return { uri: 'local://transcripts/transcript.txt', bytes: 10, sha256: 'transcript-hash' };
    },
    async putRawResponse() {
      return { uri: 'local://transcripts/transcript.json', bytes: 10, sha256: 'raw-hash' };
    },
    async putPromptPackage() {
      return { uri: 'local://prompt-packages/prompt.txt', bytes: 10, sha256: 'prompt-hash' };
    },
    async putDraft() {
      return { uri: 'local://drafts/draft.md', bytes: 10, sha256: 'draft-hash' };
    },
    async getText() {
      return 'text';
    },
    async getStream() {
      return Readable.from(['audio']);
    },
    async delete() {},
  };
}

function createSttResult(params: {
  provider: SttProviderId;
  model: string;
  language: string;
  text: string;
  segments: SttTranscriptionResult['segments'];
  fallbackUsed?: boolean;
  rawResponse?: unknown | null;
}): SttTranscriptionResult {
  return {
    provider: params.provider,
    model: params.model,
    language: params.language,
    text: params.text,
    segments: params.segments,
    rawResponse:
      params.rawResponse === undefined ? { provider: params.provider } : params.rawResponse,
    fallbackUsed: params.fallbackUsed ?? false,
    summary: {
      provider: params.provider,
      segmentCount: params.segments.length,
    },
  };
}
