import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { AudioInputTopology, SttProviderId } from '@esl-pipeline/contracts';
import {
  formatSpeakerLabel,
  formatTranscriptFromSegments,
  type SttTranscriptionResult,
  transcribeAudio,
} from '@esl-pipeline/stt-core';

import type { BatchBackendConfig } from '../config/env.js';
import { loadConfig } from '../config/env.js';
import { TRANSCRIPTION_RESULT_PENDING } from '../domain/acoustic-job-profile.js';
import { publishRecordingEvent } from '../domain/recording-events.js';
import { getRecordingByIdForWorker } from '../domain/recording-repository.js';
import { type TranscriptRecord } from '../domain/transcript-model.js';
import {
  getTranscriptByRecordingIdForWorker,
  insertTranscript,
} from '../domain/transcript-repository.js';
import {
  claimTranscriptionRun,
  completeTranscriptionRun,
  failTranscriptionRun,
  getTranscriptionRunById,
  getTranscriptionRunCheckpoint,
  markTranscriptionRunRetryWait,
  renewTranscriptionRunLease,
  reserveTranscriptionSubmissionSlot,
  saveTranscriptionRunCheckpoint,
  type TranscriptionRun,
} from '../domain/transcription-run-repository.js';
import { createJobLogger } from '../infrastructure/logger.js';
import type { TranscribeQueuePayload } from '../infrastructure/transcribe-queue.js';
import type { TranscriptionStorage } from '../infrastructure/transcription-storage.js';
import {
  createTranscriptionStorage,
  createTranscriptionStorageForUri,
} from '../infrastructure/transcription-storage.js';
import { analyzeLocalVoices, type VoicePlan } from '../infrastructure/voice-lab.js';
import {
  AcousticAnalysisDeferredError,
  AcousticAnalysisError,
  analyzeJobVoices,
} from './acoustic-job-analysis.js';
import { alignMixedDialogue } from './align-mixed-dialogue.js';
import { ensureSttProvidersRegistered } from './stt-provider-registry.js';
import {
  type ClassifiedTranscriptionFailure,
  classifyTranscriptionFailure,
  createTranscriptionDispatchGuard,
  malformedProviderResultError,
  mayHaveBeenProcessed,
  readStructuralValidationDiagnostics,
  TranscriptionExecutionLostError,
  validateTranscriptionResult,
} from './transcription-execution.js';
import {
  ACOUSTIC_ELEVENLABS_PROFILE,
  ACOUSTIC_JOB_ELEVENLABS_PROFILE,
  resolveTranscriptionRoute,
} from './transcription-routing.js';

/** A delivery of an older Job run starts no paid step. A paid result it already has is finished. */
const ACOUSTIC_RUN_MAX_AGE_MS = 24 * 60 * 60_000;
/**
 * How long a received Scribe result may wait for its transcript to be stored. This limit replaces
 * the submission slots, which count provider requests only. It also bounds a worker that keeps
 * crashing, and the time that lesson text stays in the checkpoint. It covers a weekend outage.
 */
const RECEIVED_RESULT_MAX_AGE_MS = 72 * 60 * 60_000;
/** Pauses between attempts to checkpoint a received result. The default lease outlives them. */
const CHECKPOINT_RETRY_MS = [1_000, 5_000, 15_000, 30_000];

export interface TranscribeDependencies {
  config: BatchBackendConfig;
  storage: TranscriptionStorage;
  recordings: {
    getById: typeof getRecordingByIdForWorker;
    updateStatus: (params: {
      id: string;
      status: import('../domain/recording-model.js').RecordingStatus;
      error?: string | null;
    }) => Promise<import('../domain/recording-model.js').RecordingRecord | null>;
  };
  transcripts: {
    getByRecordingId: typeof getTranscriptByRecordingIdForWorker;
    insert: typeof insertTranscript;
  };
  publishEvent: typeof publishRecordingEvent;
  sttTranscribe: typeof transcribeAudio;
  analyzeVoices: typeof analyzeLocalVoices;
  analyzeJobVoices: typeof analyzeJobVoices;
  sleep: (ms: number) => Promise<unknown>;
}

/**
 * A received Scribe result could not be stored as a transcript. Deliberately has no `status` or
 * `code`: a storage or database failure says nothing about the provider request.
 */
class ResultPublicationError extends Error {
  constructor(cause: unknown) {
    super('A received transcription result could not be stored.', { cause });
    this.name = 'ResultPublicationError';
  }
}

const PUBLICATION_FAILURE: ClassifiedTranscriptionFailure = {
  category: 'permanent',
  errorCode: 'transcription_unavailable_after_retries',
  retryable: false,
};

type ProcessTranscribePayload =
  TranscribeQueuePayload | (Omit<TranscribeQueuePayload, 'runId'> & { runId?: undefined });

export class TranscriptionDeliveryDeferredError extends Error {
  constructor() {
    super('Transcription run remains nonterminal and requires another delivery.');
    this.name = 'TranscriptionDeliveryDeferredError';
  }
}

export function resolveElevenLabsSttApiKey(config: BatchBackendConfig): string {
  return (
    config.stt.providers.elevenlabs.apiKey ??
    config.orchestrator.elevenLabsApiKey ??
    process.env.ESL_STT_PROVIDER_ELEVENLABS_API_KEY ??
    process.env.ESL_STT_PROVIDER_ELEVENLABS_API_TOKEN ??
    process.env.ELEVENLABS_API_KEY ??
    process.env.ELEVENLABS_API_TOKEN ??
    ''
  );
}

export async function processTranscribeJob(
  payload: ProcessTranscribePayload,
  overrides?: Partial<TranscribeDependencies>,
): Promise<TranscriptRecord | null> {
  const executionId = payload.runId ?? payload.recordingId;
  return processTranscribeJobWithinFence(payload, overrides);
}

async function processTranscribeJobWithinFence(
  payload: ProcessTranscribePayload,
  overrides?: Partial<TranscribeDependencies>,
): Promise<TranscriptRecord | null> {
  // Legacy deliveries without runId cannot locate a durable run in production and
  // therefore no-op at claim time; current enqueue always supplies runId.
  const executionId = payload.runId ?? payload.recordingId;
  const config = overrides?.config ?? loadConfig();
  const log = createJobLogger(executionId);
  const storage = overrides?.storage ?? createTranscriptionStorage();
  const recordings = overrides?.recordings ?? {
    getById: getRecordingByIdForWorker,
    updateStatus: async () => null,
  };
  void overrides?.transcripts;
  const publishEvent = overrides?.publishEvent ?? publishRecordingEvent;
  const sttTranscribe = overrides?.sttTranscribe ?? transcribeAudio;

  ensureSttProvidersRegistered();

  const claimed = await claimTranscriptionRun({
    runId: executionId,
    claimTtlMs: config.transcription.claimTtlMs ?? 10 * 60 * 1000,
  });
  if (!claimed) {
    log.info('Run is terminal or held by another worker; skipping delivery');
    const run = await getTranscriptionRunById(executionId);
    if (run && run.state !== 'succeeded' && run.state !== 'failed') {
      throw new TranscriptionDeliveryDeferredError();
    }
    return null;
  }
  const claimToken = claimed.claimToken;
  if (!claimToken) return null;
  const recording = await recordings.getById(claimed.recordingId);
  if (!recording) {
    await failTranscriptionRun({
      runId: claimed.id,
      claimToken,
      errorCode: 'transcription_permanent_failure',
    });
    log.warn('Recording not found; run terminalized', { event: 'recording_missing' });
    return null;
  }
  // The repository claim transaction owns the production projection. This small
  // compatibility seam keeps injected deterministic tests observable.
  await publishCommittedProjection({
    recordingId: recording.id,
    status: 'transcribing',
    error: null,
    recordings,
    hasInjectedRecordings: Boolean(overrides?.recordings),
    publishEvent,
    run: claimed,
  });

  const mode = config.transcription.mode;
  const jobRun = claimed.requestProfile === ACOUSTIC_JOB_ELEVENLABS_PROFILE;
  // A Job run may store the same result again in a later delivery. The fixed ID makes that replace
  // the files of the failed attempt instead of leaving copies of the lesson text behind.
  const transcriptId = jobRun ? claimed.id : randomUUID();
  const topology: AudioInputTopology = recording.audioTopology ?? 'mixed_recording';
  let sttProvider: SttProviderId = claimed.provider;
  let sttRequestProfile: string | undefined;
  let providerModel: string | undefined;
  let submissionSlot: number | undefined;
  let rawResponseUri: string | null = null;
  // Whether the last Scribe request may have reached the provider.
  let requestSent = false;
  // The paid result of a Job run. `unread`: an earlier owner may have stored one. Other profiles
  // have no checkpoint and stay at `none`.
  let paidResult: 'unread' | 'none' | 'in_memory' | 'stored' = jobRun ? 'unread' : 'none';
  /** Store a part of the transcript. Failures of a Job run lose their storage-specific status. */
  const publish = async <T>(step: string, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (!jobRun) throw error;
      log.error('A received Scribe result is not stored as a transcript yet', {
        event: 'transcription_publication_failed',
        runId: claimed.id,
        step,
        checkpointed: paidResult === 'stored',
        cause: error instanceof Error ? error.name : 'unknown',
      });
      throw new ResultPublicationError(error);
    }
  };
  const closeUnsent = async (outcome: 'known_failure' | 'ambiguous') => {
    const failed = await failTranscriptionRun({
      runId: claimed.id,
      claimToken,
      errorCode: 'transcription_unavailable_after_retries',
      outcome,
    });
    if (failed) {
      await publishCommittedProjection({
        recordingId: recording.id,
        status: 'failed',
        error: 'transcription_unavailable_after_retries',
        recordings,
        hasInjectedRecordings: Boolean(overrides?.recordings),
        publishEvent,
      });
    }
    return null;
  };

  try {
    const route = resolveTranscriptionRoute({
      config,
      topology,
      requestedProvider: claimed.provider,
      pinnedProfile: claimed.requestProfile,
    });
    sttProvider = route.provider;
    sttRequestProfile = route.profile;
    providerModel = configuredSttModel(config, sttProvider);
    if (
      claimed.requestProfile !== route.profile &&
      (claimed.requestProfile.startsWith('mixed-recording-elevenlabs-auto-dialogue-') ||
        route.profile === ACOUSTIC_ELEVENLABS_PROFILE)
    ) {
      throw new Error('The worker and the recording disagree on acoustic analysis.');
    }

    if (!recording.storageUri) {
      throw new Error(`Recording has no retained audio: ${recording.id}`);
    }
    const storageUri = recording.storageUri;
    const readStorage = overrides?.storage ?? createTranscriptionStorageForUri(storageUri);
    const claimTtlMs = config.transcription.claimTtlMs ?? 10 * 60 * 1000;
    const renew = async (submissionSlot?: number) =>
      Boolean(
        await renewTranscriptionRunLease({
          runId: claimed.id,
          claimToken,
          claimTtlMs,
          submissionSlot,
        }),
      );
    let voicePlan: VoicePlan | undefined;
    if (route.profile === ACOUSTIC_ELEVENLABS_PROFILE) {
      if (!recording.sha256 || !config.stt.voiceLabDir)
        throw new Error('Missing audio identity or voice model.');
      // A bad recording or unavailable lab must not consume a paid submission.
      const lease = createTranscriptionDispatchGuard({ claimTtlMs, renew });
      lease.start();
      try {
        voicePlan = await (overrides?.analyzeVoices ?? analyzeLocalVoices)({
          directory: config.stt.voiceLabDir,
          storage: readStorage,
          uri: storageUri,
          sha256: recording.sha256,
          signal: lease.signal,
        });
      } catch (error) {
        if (lease.signal.aborted) throw new TranscriptionExecutionLostError();
        throw error;
      } finally {
        lease.stop();
      }
      if (lease.signal.aborted) throw new TranscriptionExecutionLostError();
    }
    // A paid result that an earlier owner of this run received but could not store.
    let received: SttTranscriptionResult | null = null;
    if (route.profile === ACOUSTIC_JOB_ELEVENLABS_PROFILE) {
      const settings = config.stt.acousticJob;
      const { sha256, bytes } = recording;
      if (!sha256 || !settings) throw new Error('Missing audio identity or acoustic Job settings.');
      const checkpoint = await readReceivedResult(claimed.id);
      paidResult = checkpoint ? 'stored' : 'none';
      if (checkpoint) {
        if (Date.now() - checkpoint.createdAt.getTime() > RECEIVED_RESULT_MAX_AGE_MS) {
          log.error('A received Scribe result was not stored as a transcript in time', {
            event: 'transcription_result_expired',
            runId: claimed.id,
          });
          return await closeUnsent('known_failure');
        }
        received = checkpoint.result as SttTranscriptionResult;
      } else {
        // An earlier owner reserved a Scribe slot and left no answer. That request may be paid.
        const unanswered = claimed.lastSubmissionOutcome === 'ambiguous';
        if (unanswered || isExpired(claimed)) {
          log.warn('The Job run is closed without a new paid step', {
            event: 'transcription_paid_step_refused',
            runId: claimed.id,
            reason: unanswered ? 'scribe_answer_unknown' : 'run_expired',
          });
          return await closeUnsent(unanswered ? 'ambiguous' : 'known_failure');
        }
      }
      const lease = createTranscriptionDispatchGuard({ claimTtlMs, renew });
      lease.start();
      try {
        voicePlan = await (overrides?.analyzeJobVoices ?? analyzeJobVoices)({
          settings,
          runId: claimed.id,
          claimToken,
          storage: readStorage,
          uri: storageUri,
          sha256,
          bytes,
          signal: lease.signal,
          reuseScope: {
            workspaceId: claimed.workspaceId,
            audioTopology: topology,
            mediaPreparationVersion: recording.mediaPreparationVersion ?? null,
            provider: route.provider,
            requestProfile: route.profile,
          },
        });
      } catch (error) {
        if (lease.signal.aborted) throw new TranscriptionExecutionLostError();
        if (error instanceof AcousticAnalysisError) throw error;
        if (error instanceof AcousticAnalysisDeferredError) throw error;
        // Cloud, storage and database trouble decides nothing about the recording.
        log.warn('Acoustic analysis was interrupted', {
          event: 'acoustic_analysis_interrupted',
          error: error instanceof Error ? error.message : String(error),
        });
        throw new AcousticAnalysisDeferredError('interrupted');
      } finally {
        lease.stop();
      }
      if (lease.signal.aborted) throw new TranscriptionExecutionLostError();
    }
    const submit = async (slot: number, elevenLabsApiKey?: string) => {
      submissionSlot = slot;
      const guard = createTranscriptionDispatchGuard({
        claimTtlMs,
        submissionSlot: slot,
        renew,
      });
      guard.start();
      try {
        return await sttTranscribe({
          provider: sttProvider,
          context: {
            recordingId: recording.id,
            storageUri,
            getStream: () => readStorage.getStream(storageUri),
            getSubmissionSource: async () => {
              if (!readStorage.getProviderSubmissionSource) {
                throw new Error(
                  'Transcription storage cannot prepare a provider submission source.',
                );
              }
              return readStorage.getProviderSubmissionSource(storageUri);
            },
            providerTransport: { fetch: guard.fetch, signal: guard.signal },
          },
          configByProvider: buildSttProviderConfig(
            config,
            topology,
            route.profile,
            elevenLabsApiKey,
          ),
        });
      } finally {
        guard.stop();
        requestSent = guard.requestSent;
      }
    };

    const submitWithFallback = async (slot: number): Promise<SttTranscriptionResult> => {
      try {
        return await submit(slot);
      } catch (error) {
        const fallbackApiKey = config.stt.providers.elevenlabs.fallbackApiKey;
        if (
          sttProvider !== 'elevenlabs' ||
          !fallbackApiKey ||
          fallbackApiKey === resolveElevenLabsSttApiKey(config) ||
          classifyTranscriptionFailure(error).errorCode !==
            'transcription_provider_account_unavailable'
        ) {
          throw error;
        }

        const fallbackSlot = await reserveTranscriptionSubmissionSlot({
          runId: claimed.id,
          claimToken,
        });
        if (!fallbackSlot) throw error;

        log.warn('Using the ElevenLabs STT backup credential after a quota rejection', {
          event: 'recording_transcribe_elevenlabs_backup_credential',
        });
        return submit(
          fallbackSlot.currentSubmissionSlot ?? fallbackSlot.submissionSlotsReserved,
          fallbackApiKey,
        );
      }
    };

    let transcription: SttTranscriptionResult;
    if (received) {
      transcription = received;
    } else {
      const reserved = await reserveTranscriptionSubmissionSlot({ runId: claimed.id, claimToken });
      if (!reserved) return await closeUnsent('ambiguous');
      transcription = await submitWithFallback(
        reserved.currentSubmissionSlot ?? reserved.submissionSlotsReserved,
      );
      if (route.profile === ACOUSTIC_JOB_ELEVENLABS_PROFILE) {
        paidResult = 'in_memory';
        const stored = await keepReceivedResult({
          runId: claimed.id,
          claimToken,
          result: config.stt.storeRawResponse
            ? transcription
            : { ...transcription, rawResponse: null },
          log,
          sleep: overrides?.sleep ?? delay,
        });
        if (stored) {
          transcription = stored;
          paidResult = 'stored';
        }
      }
    }
    if (config.stt.storeRawResponse && transcription.rawResponse !== null) {
      const json = transcription.rawResponse;
      const rawStored = await publish('raw_response', () =>
        storage.putRawResponse({ transcriptId, json }),
      );
      rawResponseUri = rawStored.uri;
    }
    if (voicePlan) {
      const words = validateTranscriptionResult(
        transcription,
        topology,
        'before_acoustic_alignment',
      );
      if (!words.valid) throw malformedProviderResultError(words.diagnostics);
      transcription = alignMixedDialogue(transcription, voicePlan);
    }
    const validation = validateTranscriptionResult(transcription, topology);
    if (!validation.valid) throw malformedProviderResultError(validation.diagnostics);

    const transcriptText = formatTranscriptFromSegments(
      transcription.text,
      transcription.segments,
      mode,
      topology,
    );

    const transcriptStored = await publish('transcript', () =>
      storage.putTranscript({ transcriptId, text: transcriptText }),
    );

    const speakerTracks = buildSpeakerTracks(transcription.segments, topology);
    let summaryJson: Record<string, unknown> = {
      ...(transcription.summary ?? undefined),
      provider: transcription.provider,
      segmentCount: transcription.segments.length,
      fallbackUsed: transcription.fallbackUsed,
      audioTopology: topology,
      sttRequestProfile: route.profile,
      ...((recording.mediaPreparationVersion ?? payload.mediaPreparationVersion) === undefined
        ? {}
        : {
            mediaPreparationVersion:
              recording.mediaPreparationVersion ?? payload.mediaPreparationVersion,
          }),
    };

    if (speakerTracks.tracks.length > 0) {
      const speakerTrackTranscripts: {
        speaker: number;
        label: string;
        uri: string;
      }[] = [];
      for (const track of speakerTracks.tracks) {
        const storedTrackText = await publish('speaker_text', () =>
          storage.putTranscript({
            transcriptId: `${transcriptId}-speaker-${track.speaker}`,
            text: track.text,
          }),
        );
        speakerTrackTranscripts.push({
          speaker: track.speaker,
          label: track.label,
          uri: storedTrackText.uri,
        });
      }

      const storedTracks = await publish('speaker_tracks', () =>
        storage.putRawResponse({
          transcriptId: `${transcriptId}-speaker-tracks`,
          json: speakerTracks,
        }),
      );
      summaryJson = {
        ...summaryJson,
        speakerTracks: {
          uri: storedTracks.uri,
          transcripts: speakerTrackTranscripts,
          speakers: speakerTracks.tracks.map((track) => ({
            speaker: track.speaker,
            label: track.label,
            turns: track.turns,
            characters: track.characters,
          })),
        },
      };
    }

    const transcriptParams = {
      id: transcriptId,
      recordingId: recording.id,
      storageUri: transcriptStored.uri,
      workingVersion: 1,
      contentHash: transcriptStored.sha256,
      rawResponseUri,
      mode,
      model: transcription.model,
      language: transcription.language,
      sttProvider: transcription.provider,
      fallbackUsed: transcription.fallbackUsed,
      summaryJson,
    };
    // Deterministic in-process callers retain the legacy persistence seam; the
    // normal worker never supplies it and uses the atomic run transaction below.
    if (overrides?.transcripts) await overrides.transcripts.insert(transcriptParams);
    const completed = await publish('commit', () =>
      completeTranscriptionRun({
        runId: claimed.id,
        claimToken,
        transcript: transcriptParams,
      }),
    );
    if (!completed) {
      const current = await getTranscriptionRunById(claimed.id);
      if (current && current.state !== 'succeeded' && current.state !== 'failed') {
        throw new TranscriptionDeliveryDeferredError();
      }
      return null;
    }
    await publishCommittedProjection({
      recordingId: recording.id,
      status: 'transcribed',
      error: null,
      recordings,
      hasInjectedRecordings: Boolean(overrides?.recordings),
      publishEvent,
      transcriptId: completed.transcriptId,
      run: completed.run,
    });
    const transcriptRecord = {
      ...completed,
      id: completed.transcriptId,
      recordingId: recording.id,
      storageUri: transcriptStored.uri,
      workingVersion: 1,
      contentHash: transcriptStored.sha256,
      rawResponseUri,
      mode,
      model: transcription.model,
      language: transcription.language,
      sttProvider: transcription.provider,
      fallbackUsed: transcription.fallbackUsed,
      summaryJson,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as TranscriptRecord;

    log.info('Recording transcribed', {
      transcriptId: transcriptRecord.id,
      fallbackUsed: transcription.fallbackUsed,
      provider: transcription.provider,
      mode,
    });

    return transcriptRecord;
  } catch (error) {
    if (
      error instanceof TranscriptionExecutionLostError ||
      error instanceof TranscriptionDeliveryDeferredError
    ) {
      throw new TranscriptionDeliveryDeferredError();
    }
    if (error instanceof ResultPublicationError && paidResult === 'stored') {
      // No slot and no provider outcome changes: the next delivery starts from the checkpoint. If
      // this write fails too, the lease ends and the next owner finds the same checkpoint.
      const waiting = await markTranscriptionRunRetryWait({
        runId: claimed.id,
        claimToken,
        errorCode: TRANSCRIPTION_RESULT_PENDING,
      });
      if (waiting) {
        await publishCommittedProjection({
          recordingId: recording.id,
          status: 'transcribing',
          error: null,
          recordings,
          hasInjectedRecordings: Boolean(overrides?.recordings),
          publishEvent,
          run: waiting,
        });
      }
      throw new TranscriptionDeliveryDeferredError();
    }
    if (error instanceof AcousticAnalysisError || error instanceof AcousticAnalysisDeferredError) {
      const waiting = await settleAcousticFailure({
        error,
        claimed,
        claimToken,
        mayHoldResult: paidResult !== 'none',
      });
      await publishCommittedProjection({
        recordingId: recording.id,
        status: waiting.state === 'retry_wait' ? 'transcribing' : 'failed',
        error: waiting.state === 'retry_wait' ? null : waiting.errorCode,
        recordings,
        hasInjectedRecordings: Boolean(overrides?.recordings),
        publishEvent,
        run: waiting,
      });
      const detail = {
        event: 'recording_acoustic_analysis_unfinished',
        runId: claimed.id,
        acousticReason: error.reason,
        state: waiting.state,
      };
      if (waiting.state === 'retry_wait') {
        log.info('Recording waits for acoustic analysis', detail);
        throw new TranscriptionDeliveryDeferredError();
      }
      log.error('Acoustic analysis failed', detail);
      return null;
    }
    const classification =
      error instanceof ResultPublicationError
        ? PUBLICATION_FAILURE
        : classifyTranscriptionFailure(error);
    const structuralDiagnostics = readStructuralValidationDiagnostics(error);
    const current = await getTranscriptionRunById(claimed.id);
    // Only a Job run stops here. The other profiles keep their bounded resubmission.
    // Once Scribe has answered, no later error may repeat the request, whatever status it carries.
    const answered = paidResult === 'in_memory' || paidResult === 'stored';
    // A paid result that no later delivery can find is as uncertain as a lost answer.
    const answerUnknown =
      jobRun &&
      (paidResult === 'in_memory' || (!answered && requestSent && mayHaveBeenProcessed(error)));
    const canRetry =
      classification.retryable &&
      !answered &&
      !answerUnknown &&
      (current?.submissionSlotsReserved ?? 3) < 3;
    const ambiguous = jobRun ? answerUnknown : classification.category === 'ambiguous';
    const outcome = ambiguous ? 'ambiguous' : 'known_failure';
    const transitioned = canRetry
      ? await markTranscriptionRunRetryWait({
          runId: claimed.id,
          claimToken,
          errorCode: classification.errorCode,
          outcome,
          ...(jobRun ? { clearSubmissionSlot: true } : {}),
        })
      : await failTranscriptionRun({
          runId: claimed.id,
          claimToken,
          errorCode: classification.errorCode,
          outcome,
        });
    // Do not project a state this execution did not authoritatively commit.
    // The lease/token condition can fail after a provider outcome is observed.
    if (!transitioned) throw new TranscriptionDeliveryDeferredError();
    await publishCommittedProjection({
      recordingId: recording.id,
      status:
        (transitioned?.state ?? (canRetry ? 'retry_wait' : 'failed')) === 'retry_wait'
          ? 'transcribing'
          : 'failed',
      error:
        (transitioned?.state ?? (canRetry ? 'retry_wait' : 'failed')) === 'retry_wait'
          ? null
          : classification.errorCode,
      recordings,
      hasInjectedRecordings: Boolean(overrides?.recordings),
      publishEvent,
      run: transitioned,
    });

    log.error('Transcription attempt failed', {
      event: 'recording_transcribe_failed',
      provider: sttProvider,
      providerCategory: classification.category,
      errorCode: classification.errorCode,
      ...(classification.providerStatus === undefined
        ? {}
        : { providerStatus: classification.providerStatus }),
      ...(structuralDiagnostics
        ? {
            runId: claimed.id,
            recordingId: recording.id,
            sttRequestProfile,
            providerModel,
            submissionSlot,
            ...(rawResponseUri ? { rawResponseUri } : {}),
            structuralValidation: structuralDiagnostics,
          }
        : {}),
    });

    // A committed terminal state is the durable outcome. A BullMQ throw here
    // would only redeliver a job that cannot dispatch again; retry_wait and
    // authority-loss paths still throw so delivery/reconciliation can continue.
    if (transitioned.state === 'failed') return null;
    throw new Error(classification.errorCode);
  }
}

const isExpired = (run: TranscriptionRun) =>
  Date.now() - run.createdAt.getTime() > ACOUSTIC_RUN_MAX_AGE_MS;

/** The paid Scribe result that an earlier owner of this run received but could not finish. */
async function readReceivedResult(runId: string): ReturnType<typeof getTranscriptionRunCheckpoint> {
  try {
    return await getTranscriptionRunCheckpoint(runId);
  } catch {
    // Not knowing whether a paid result exists must not lead to another payment.
    throw new AcousticAnalysisDeferredError('checkpoint_unreadable');
  }
}

/** Return the run to the queue without a Scribe slot, or close it when waiting is over. */
async function settleAcousticFailure(params: {
  error: AcousticAnalysisError | AcousticAnalysisDeferredError;
  claimed: TranscriptionRun;
  claimToken: string;
  /** Closing the run deletes its checkpoint, so the run age alone must not close it. */
  mayHoldResult: boolean;
}): Promise<Pick<TranscriptionRun, 'state' | 'errorCode'>> {
  const { error, claimed, claimToken, mayHoldResult } = params;
  const owned = { runId: claimed.id, claimToken };
  const settled =
    error instanceof AcousticAnalysisDeferredError && (mayHoldResult || !isExpired(claimed))
      ? await markTranscriptionRunRetryWait({ ...owned, errorCode: 'acoustic_analysis_pending' })
      : await failTranscriptionRun({ ...owned, errorCode: acousticErrorCode(error) });
  if (!settled) throw new TranscriptionDeliveryDeferredError();
  return settled;
}

/** Use an existing user message only where it is true for this failure. */
function acousticErrorCode(error: AcousticAnalysisError | AcousticAnalysisDeferredError): string {
  if (error instanceof AcousticAnalysisDeferredError || error.reason === 'unresolved') {
    return 'transcription_unavailable_after_retries';
  }
  if (error.reason.startsWith('abstained_')) return 'speakers_not_separated';
  if (error.reason === 'decode_failed') return 'corrupt_media';
  if (error.reason === 'too_large') return 'voice_analysis_file_too_large';
  if (error.reason === 'too_long') return 'voice_analysis_recording_too_long';
  return 'transcription_permanent_failure';
}

/**
 * The stored result, which is the one to use. Losing the lease stops here. Null when no write
 * succeeded: this delivery can still finish with the result in memory, but no later one can.
 */
async function keepReceivedResult(params: {
  runId: string;
  claimToken: string;
  result: SttTranscriptionResult;
  log: ReturnType<typeof createJobLogger>;
  sleep: TranscribeDependencies['sleep'];
}): Promise<SttTranscriptionResult | null> {
  const { log, sleep, ...checkpoint } = params;
  for (const pause of [...CHECKPOINT_RETRY_MS, null]) {
    try {
      const saved = await saveTranscriptionRunCheckpoint(checkpoint);
      if (!saved) throw new TranscriptionExecutionLostError();
      return saved.result as SttTranscriptionResult;
    } catch (error) {
      if (error instanceof TranscriptionExecutionLostError) throw error;
      log.error('The received Scribe result was not checkpointed', {
        event: 'transcription_checkpoint_failed',
        runId: params.runId,
        final: pause === null,
        error: error instanceof Error ? error.message : String(error),
      });
      if (pause !== null) await sleep(pause);
    }
  }
  return null;
}

async function publishCommittedProjection(params: {
  recordingId: string;
  status: import('../domain/recording-model.js').RecordingStatus;
  error: string | null;
  recordings: TranscribeDependencies['recordings'];
  hasInjectedRecordings: boolean;
  publishEvent: typeof publishRecordingEvent;
  transcriptId?: string;
  run?: Pick<
    import('../domain/transcription-run-repository.js').TranscriptionRun,
    'state' | 'errorCode'
  >;
}): Promise<void> {
  // Production transitions already committed their recording projection inside
  // the run transaction. Read that authority; never issue a second status write
  // just to obtain an event payload. Injected test seams retain their local view.
  const recording = params.hasInjectedRecordings
    ? await params.recordings.updateStatus({
        id: params.recordingId,
        status: params.status,
        error: params.error,
      })
    : await getRecordingByIdForWorker(params.recordingId);
  if (recording) {
    params.publishEvent({
      type: 'recording_state_changed',
      recording,
      ...(params.transcriptId ? { transcriptId: params.transcriptId } : {}),
      ...(params.run ? { run: params.run } : {}),
    });
  }
}

function buildSttProviderConfig(
  config: BatchBackendConfig,
  topology: AudioInputTopology,
  profile: string,
  elevenLabsApiKey?: string,
): Partial<Record<SttProviderId, Record<string, unknown>>> {
  return {
    deepgram: {
      apiKey: config.stt.providers.deepgram.apiKey,
      accessToken: config.stt.providers.deepgram.accessToken,
      model: config.stt.providers.deepgram.model,
      language: config.stt.providers.deepgram.language,
      trustedSplitChannels: topology === 'trusted_split_channels',
    },
    elevenlabs: {
      apiKey: elevenLabsApiKey ?? resolveElevenLabsSttApiKey(config),
      modelId: config.stt.providers.elevenlabs.model,
      diarization: [ACOUSTIC_ELEVENLABS_PROFILE, ACOUSTIC_JOB_ELEVENLABS_PROFILE].includes(profile)
        ? 'align-words'
        : 'legacy-pair',
    },
    google: {
      projectId: config.stt.providers.google.projectId,
      location: config.stt.providers.google.location,
      recognizer: config.stt.providers.google.recognizer,
      model: config.stt.providers.google.model,
      languageCodes: config.stt.providers.google.languageCodes,
      gcsStagingBucket: config.stt.providers.google.gcsStagingBucket,
      gcsStagingPrefix: config.stt.providers.google.gcsStagingPrefix,
    },
  };
}

function configuredSttModel(
  config: BatchBackendConfig,
  provider: SttProviderId,
): string | undefined {
  if (provider === 'deepgram') return config.stt.providers.deepgram.model;
  if (provider === 'elevenlabs') return config.stt.providers.elevenlabs.model;
  return config.stt.providers.google.model;
}

function buildSpeakerTracks(
  segments: SttTranscriptionResult['segments'],
  topology: AudioInputTopology,
): {
  tracks: {
    speaker: number;
    label: string;
    text: string;
    turns: number;
    characters: number;
  }[];
} {
  if (segments.length === 0) return { tracks: [] };

  const bySpeaker = new Map<number, { lines: string[]; turns: number }>();
  for (const segment of segments) {
    if (segment.kind === 'non_speech') continue;
    const normalizedText = segment.text.trim();
    if (!normalizedText) continue;
    const speaker = segment.speaker ?? 0;
    const existing = bySpeaker.get(speaker) ?? { lines: [], turns: 0 };
    existing.lines.push(normalizedText);
    existing.turns += 1;
    bySpeaker.set(speaker, existing);
  }

  return {
    tracks: [...bySpeaker.entries()]
      .sort((left, right) => left[0] - right[0])
      .map(([speaker, value]) => {
        const text = value.lines.join('\n');
        return {
          speaker,
          label: formatSpeakerLabel(speaker, topology),
          text,
          turns: value.turns,
          characters: text.length,
        };
      }),
  };
}
