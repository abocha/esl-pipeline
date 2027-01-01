import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Accept } from 'react-dropzone';
import { Link } from 'react-router-dom';

import {
  type AssignmentMaterial,
  effectiveAssignmentMaterial,
  emptyAssignmentMaterial,
} from '@esl-pipeline/contracts';

import { useWorkspaceSettings, useWorkspaceTimezone } from '../../context/WorkspaceTimezoneContext';
import type {
  AssignmentLearnerContext,
  AssignmentSession,
  ConfirmAssignmentSessionStepRequest,
  ConfirmStudentAssignmentSessionRequest,
  FinishTranscriptAssignmentSessionRequest,
  FoundationalProfile,
  GenerationProvider,
  JobEvent,
  JobOptionsResponse,
  JobStatus,
  PromptOptionsResponse,
  SttProvider,
  StudentScheduleBillingSurface,
  UpdateAssignmentSessionRecoveryRequest,
} from '../../utils/api';
import {
  ArtifactWorkingConflictApiError,
  AssignmentGenerationInProgressApiError,
  AssignmentLessonAlreadyActiveApiError,
  AssignmentLessonConflictApiError,
  AssignmentSessionConflictApiError,
  AssignmentSourceOwnershipApiError,
  AssignmentSpeakerRoleMappingRequiredApiError,
  attachAssignmentSource,
  confirmAssignmentSessionStep,
  confirmStudentAssignmentSession,
  fetchAssignmentLearnerContext,
  fetchAssignmentSession,
  fetchDraftVersions,
  fetchGenerationRecovery,
  fetchJobOptions,
  fetchPromptOptions,
  finishTranscriptAssignmentSession,
  getJobStatus,
  getStudentLesson,
  getStudentScheduleBillingSurface,
  publishAssignmentCorrection,
  shareAssignmentSession,
  startHomeworkAssignmentSession,
  subscribeToJobEvents,
  updateAssignmentSessionRecovery,
} from '../../utils/api';
import {
  isLegacyScheduledLesson,
  readHiddenLegacyLessonIds,
} from '../../utils/hidden-legacy-lessons';
import { formatTutorTime } from '../../utils/tutor-time';
import { AssignmentSupport } from '../assignments/AssignmentSupport';
import { AssignmentWorkflow } from '../assignments/AssignmentWorkflow';
import {
  type AssignmentStepId,
  deriveAssignmentWorkflow,
  deriveHistoricalAssignmentOutputWorkflow,
  openEarlierSteps,
} from '../assignments/assignment-workflow';
import {
  AssignmentEntryStep,
  type AssignmentEntrySummary,
} from '../assignments/steps/AssignmentEntryStep';
import { CreateAssignmentStep } from '../assignments/steps/CreateAssignmentStep';
import type { LessonSourceMode } from '../assignments/steps/LessonSourceChoice';
import { LessonSourceStep } from '../assignments/steps/LessonSourceStep';
import { ReviewShareStep } from '../assignments/steps/ReviewShareStep';
import { TeachingContextStep } from '../assignments/steps/TeachingContextStep';
import { useAssignmentNavigationGuard } from '../shell/assignment-navigation-guard';
import { lessonHasEnded, useLessonChargeReview } from '../students/LessonChargeReview';
import { assignmentLink } from '../students/LessonHomeworkAction';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { PageLoading } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { ProductNotice } from '../system/ProductNotice';
import { AssignmentHistory } from './AssignmentHistory';
import { assignmentMaterialErrors } from './AssignmentMaterialForm.validation';
import { type LessonAlreadyActive, LessonAlreadyActiveNotice } from './LessonAlreadyActiveNotice';
import {
  AdvancedActionsStage,
  AssignmentDiagnostics,
  useAdvancedActionsController,
} from './MinimalAssignment.advanced';
import { useMinimalAssignmentAuthoringController } from './MinimalAssignment.authoring';
import {
  canShareAssignment,
  deriveResumeDestination,
  findResumeStep,
  isAssignmentConfirmationApplied,
  shouldGuardAssignmentExit,
} from './MinimalAssignment.confirmation';
import {
  buildProfilePreview,
  useMinimalAssignmentContextController,
} from './MinimalAssignment.context';
import {
  buildAssignmentCorrectionRequest,
  canRetryAssignmentPublication,
  hasSavedUnpublishedDraft,
  isCompletedAssignmentSession,
  isTerminalAssignmentShareFailure,
  isValidAssignmentPublicationParent,
} from './MinimalAssignment.correction';
import { type AssignmentEntryView, isRunningGeneration } from './MinimalAssignment.entry-state';
import {
  isTranscriptFinishApplied,
  isTranscriptOnlyCompleted,
  noHomeworkUnavailableReason,
} from './MinimalAssignment.no-homework';
import {
  getJobPollingDecision,
  getNextFallbackPollingDelay,
  INITIAL_FALLBACK_POLL_MS,
  isActivelyProcessingJobState,
  isFallbackPollingPaused,
  SSE_STALE_TIMEOUT_MS,
} from './MinimalAssignment.polling';
import {
  type HydratedAssignmentSnapshot,
  type HydrationContext,
  type HydrationMode,
  type ResumeOpenSuccess,
  useMinimalAssignmentResume,
  writeResumeTargetToQuery,
} from './MinimalAssignment.resume';
import {
  buildRecentAssignmentItems,
  buildRecentAssignmentLineages,
} from './MinimalAssignment.resume-presentation';
import { useMinimalAssignmentSourceController } from './MinimalAssignment.source';
import {
  AssignmentStageSection,
  ContextStageSection,
  ReviewStageSection,
  SourceStageSection,
  type WorkflowStage,
  type WorkflowStageStatus,
} from './MinimalAssignment.stages';
import { TranscriptReviewResult } from './MinimalAssignment.transcript-result';
import './MinimalAssignment.css';

class AssignmentMutationAmbiguousError extends Error {}

function isUnsafeAssignmentSaveState(state: string): boolean {
  return state === 'ambiguous' || state === 'error' || state === 'conflict';
}

async function getJobStatusWithRecoveryRetry(jobId: string): Promise<JobStatus> {
  const delays = [250, 1_000] as const;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await getJobStatus(jobId);
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined) throw error;
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, delay));
    }
  }
}

const RECORDING_FILE_ACCEPT = {
  'audio/*': ['.aac', '.m4a', '.mp3', '.ogg', '.opus', '.wav', '.webm'],
  'video/mp4': ['.mp4'],
  'video/quicktime': ['.mov'],
  'video/webm': ['.webm'],
} satisfies Accept;
const FOCUSED_STEP_ORDER: AssignmentStepId[] = [
  'student',
  'source',
  'context',
  'assignment',
  'review',
];
const FALLBACK_TTS_PROVIDERS = ['elevenlabs', 'google', 'inworld', 'gemini'] as const;
const FALLBACK_PRONUNCIATION_CHUNK_TTS_PROVIDERS = [
  'google',
  'elevenlabs',
  'inworld',
  'gemini',
] as const;
const FALLBACK_GEMINI_TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts'] as const;
const FALLBACK_GOOGLE_TTS_MODELS = ['chirp3_hd', 'studio', 'neural2', 'wavenet'] as const;
const FALLBACK_INWORLD_TTS_MODELS = [
  'inworld-tts-2',
  'inworld-tts-1.5-max',
  'inworld-tts-1.5-mini',
] as const;
const FALLBACK_ELEVENLABS_MODEL = 'eleven_multilingual_v2';
const FALLBACK_ELEVENLABS_MODELS = [
  'eleven_v3',
  'eleven_multilingual_v2',
  'eleven_flash_v2_5',
  'eleven_flash_v2',
] as const;
const RECENT_LESSON_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const LEARNER_CONTEXT_POLL_MS = 5_000;

type UiTtsProvider = (typeof FALLBACK_TTS_PROVIDERS)[number];
type UiPronunciationChunkTtsProvider = (typeof FALLBACK_PRONUNCIATION_CHUNK_TTS_PROVIDERS)[number];
type UiPublishTtsStrategy = 'auto' | 'dialogue' | 'tts';
type PronunciationMode =
  | 'shadow_sentence'
  | 'connected_speech'
  | 'intonation'
  | 'rhythm_chunking'
  | 'sentence_stress'
  | 'minimal_pair';

function isUiTtsProvider(value: string | null | undefined): value is UiTtsProvider {
  return value === 'elevenlabs' || value === 'google' || value === 'inworld' || value === 'gemini';
}

function isSttProvider(value: string | null | undefined): value is SttProvider {
  return value === 'deepgram' || value === 'elevenlabs' || value === 'google';
}

function formatSttProviderLabel(provider: SttProvider): string {
  if (provider === 'deepgram') return 'Deepgram';
  if (provider === 'elevenlabs') return 'ElevenLabs';
  return 'Google';
}

function isUiPublishTtsStrategy(value: string | null | undefined): value is UiPublishTtsStrategy {
  return value === 'auto' || value === 'dialogue' || value === 'tts';
}

function isGenerationProvider(value: string | null | undefined): value is GenerationProvider {
  return value === 'openai';
}

function buildFirstProfileSourceAuthorityKey(
  session: AssignmentSession | null,
  recordingId: string | null | undefined,
  transcriptId: string | null | undefined,
): string | null {
  const confirmedSource = session?.confirmed.source;
  if (
    !confirmedSource ||
    confirmedSource.recordingId !== recordingId ||
    confirmedSource.transcriptId !== transcriptId
  ) {
    return null;
  }

  return JSON.stringify({
    sessionId: session.id,
    recordingId: confirmedSource.recordingId,
    transcriptId: confirmedSource.transcriptId,
    transcriptHash: confirmedSource.transcriptHash,
  });
}

function buildAssignmentSessionSettingsKey(settings: {
  teacherNotes: string | null;
  selectedGenerationProvider: GenerationProvider | null;
  selectedGenerationModel: string | null;
  publishTarget: string;
  selectedTtsProvider: string;
  selectedTtsStrategy: string;
  selectedTtsModel: string | null;
  selectedPreset: string | null;
}): string {
  return JSON.stringify(settings);
}

function clearAssignmentResumeQuery(): void {
  if (globalThis.window === undefined) return;
  const nextUrl = new URL(globalThis.location.href);
  nextUrl.searchParams.delete('jobId');
  nextUrl.searchParams.delete('sessionId');
  const suffix = `${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`;
  // Keep the router's history index so Back and its navigation guard still work.
  globalThis.history.replaceState(globalThis.history.state, '', suffix);
}

/** After a confirmed start, a refresh must reopen the saved session, not the starting link. */
function replaceEntryQueryWithSession(sessionId: string): void {
  const url = new URL(globalThis.location.href);
  for (const key of ['studentId', 'lessonId', 'intent', 'jobId']) url.searchParams.delete(key);
  url.searchParams.set('sessionId', sessionId);
  globalThis.history.replaceState(globalThis.history.state, '', url);
}

function describeJobFailureReason(
  job: Pick<JobStatus, 'error' | 'lessonId' | 'sourceJobId'>,
): string {
  const reason = job.error?.trim();
  if (!reason) {
    return 'Publishing failed. Check service availability and retry.';
  }
  if (reason.toLowerCase().startsWith('review_required:')) {
    return 'Publication outcome is unknown. Manual review is required because the homework may already be public. Contact support before starting it again.';
  }
  // The job does not say whether publication had begun. The schedule does, by offering a restart.
  if (reason.toLowerCase().startsWith('cancelled') && job.lessonId && !job.sourceJobId) {
    return 'Publishing was cancelled. Start new homework from the lesson in Schedule with a different recording or transcript. The same one reopens this assignment. If new homework is not offered there, the homework may already be public. Contact support.';
  }
  return reason;
}

function formatShortJobId(jobId: string | null | undefined): string {
  return jobId ? jobId.slice(0, 8) : '';
}

function getDefaultPronunciationChunkProviderForMode(
  _mode: PronunciationMode | null,
): UiPronunciationChunkTtsProvider {
  return 'gemini';
}

interface SelectablePresetOption {
  id: string;
  label: string;
  source: 'learning' | 'legacy';
}

type ScheduleLesson = StudentScheduleBillingSurface['lessons'][number];

/**
 * A confirmation whose response was lost may itself have completed the lesson. Completion alone
 * is not evidence of that: the lesson must also have gained an active assignment and carry exactly
 * the charge this request reviewed. Anything else needs a fresh review.
 */
function matchesLostConfirmation(
  request: ConfirmStudentAssignmentSessionRequest,
  shown: ScheduleLesson,
  fresh: ScheduleLesson,
): boolean {
  return (
    shown.status === 'scheduled' &&
    lessonHasEnded(shown) &&
    request.expectedLessonStatus === 'scheduled' &&
    request.expectedLessonPlannedCharge === fresh.plannedCharge &&
    fresh.status === 'completed' &&
    fresh.consumesCredit === (fresh.plannedCharge ?? true) &&
    fresh.homework.status === 'session_in_progress'
  );
}

interface AssignmentLessonSuggestion {
  id: string;
  label: string;
}

function buildSelectablePresetOptions(
  options: Pick<JobOptionsResponse, 'learningPresets' | 'presets'> | null | undefined,
): SelectablePresetOption[] {
  const learningPresets = options?.learningPresets;
  if (learningPresets && learningPresets.length > 0) {
    return learningPresets.map((preset) => ({
      id: preset.id,
      label: preset.title ? `${preset.title} (${preset.id})` : preset.id,
      source: 'learning',
    }));
  }

  return (options?.presets ?? []).map((preset) => ({
    id: preset,
    label: preset,
    source: 'legacy',
  }));
}

function isRecentPassedNoHomeworkLesson(lesson: ScheduleLesson, nowMs: number): boolean {
  if (lesson.homework.status !== 'not_started') return false;
  if (lesson.status === 'canceled') return false;
  const startsAtMs = new Date(lesson.startsAt).getTime();
  if (Number.isNaN(startsAtMs)) return false;
  const endsAtMs = startsAtMs + lesson.durationMinutes * 60 * 1000;
  if (endsAtMs > nowMs) return false;
  return endsAtMs >= nowMs - RECENT_LESSON_LOOKBACK_MS;
}

export const MinimalAssignment: React.FC = () => {
  const timezone = useWorkspaceTimezone();
  const { reconcileTimezone } = useWorkspaceSettings();
  const studioV2 = useStudioV2();
  const [scheduleFollowupContext, setScheduleFollowupContext] = useState(() => {
    const params = new URLSearchParams(globalThis.location?.search ?? '');
    // A saved session or job owns its learner and lesson, even on a mixed link.
    const resume = studioV2 && (params.has('sessionId') || params.has('jobId'));
    const ambiguous =
      studioV2 && (params.getAll('studentId').length > 1 || params.getAll('lessonId').length > 1);
    const scoped = studioV2 && !resume && (params.has('studentId') || params.has('lessonId'));
    return {
      studentId: resume || ambiguous ? '' : params.get('studentId')?.trim() || '',
      lessonId: resume || ambiguous ? '' : params.get('lessonId')?.trim() || '',
      scoped,
      hasLesson: scoped && params.has('lessonId'),
      startNew: scoped || (studioV2 && !resume && params.get('intent') === 'new'),
    };
  });
  const [promptOptions, setPromptOptions] = useState<PromptOptionsResponse | null>(null);
  const [operatorSelectedTemplateId, setOperatorSelectedTemplateId] = useState('');
  const [linkedLessonId, setLinkedLessonId] = useState(scheduleFollowupContext.lessonId);
  // Looking at the Student step of a lesson link. The lesson stays linked and nothing starts.
  const [reviewingLessonStudent, setReviewingLessonStudent] = useState(false);
  const [scheduleSurface, setScheduleSurface] = useState<StudentScheduleBillingSurface | null>(
    null,
  );
  const [scheduleSurfaceError, setScheduleSurfaceError] = useState<string | null>(null);
  const [scheduleRefresh, setScheduleRefresh] = useState(0);
  const [lessonRetry, setLessonRetry] = useState(0);
  const [exactLinkedLesson, setExactLinkedLesson] = useState<{
    studentId: string;
    lesson: ScheduleLesson | null;
  } | null>(null);
  const [teacherNotes, setTeacherNotes] = useState('');
  const [material, setMaterial] = useState<AssignmentMaterial>(emptyAssignmentMaterial);
  const [materialAttempted, setMaterialAttempted] = useState(false);
  const [materialFetchEpoch, setMaterialFetchEpoch] = useState(0);
  const materialRef = useRef(material);
  materialRef.current = material;
  const teacherNotesRef = useRef(teacherNotes);
  teacherNotesRef.current = teacherNotes;
  const [jobStatus, renderJobStatus] = useState<JobStatus | null>(null);
  const jobStatusRef = useRef<JobStatus | null>(null);
  const setJobStatusState = useCallback((next: JobStatus | null) => {
    const current = jobStatusRef.current;
    // Job progress is independent of the session revision. A failed job can retry
    // under the same ID, but a successful publication cannot go back into the queue.
    if (
      current?.state === 'succeeded' &&
      current.jobId === next?.jobId &&
      (next.state !== 'succeeded' || (current.htmlUrl?.trim() && !next.htmlUrl?.trim()))
    )
      return false;
    jobStatusRef.current = next;
    renderJobStatus(next);
    return true;
  }, []);
  const [publicationParentJob, setPublicationParentJob] = useState<JobStatus | null>(null);
  const [jobOptions, setJobOptions] = useState<JobOptionsResponse | null>(null);
  const [jobOptionsError, setJobOptionsError] = useState<string | null>(null);
  const [entryView, setEntryView] = useState<AssignmentEntryView>(
    scheduleFollowupContext.startNew ? 'new' : 'choice',
  );
  const [entrySummary, setEntrySummary] = useState<AssignmentEntrySummary | null>(null);
  const [sourceStart, setSourceStart] = useState<{ mode: LessonSourceMode } | null>(null);
  const [reviewedTranscript, setReviewedTranscript] = useState<{
    request: FinishTranscriptAssignmentSessionRequest;
    text: string;
  } | null>(null);
  const finishAttemptRef = useRef<FinishTranscriptAssignmentSessionRequest | null>(null);
  const [transcriptWorkflowBusy, setTranscriptWorkflowBusy] = useState(false);
  const [activeStep, setActiveStep] = useState<AssignmentStepId>('student');
  const [assignmentSaveState, setAssignmentSaveState] = useState<
    'idle' | 'saving' | 'saved' | 'error' | 'conflict' | 'ambiguous'
  >('idle');
  const [assignmentDebouncedRecoveryPending, setAssignmentDebouncedRecoveryPending] =
    useState(false);
  const [assignmentConfirmationError, setAssignmentConfirmationError] = useState<string | null>(
    null,
  );
  const [assignmentRecoveryError, setAssignmentRecoveryError] = useState<string | null>(null);
  const [assignmentRecoveryNotice, setAssignmentRecoveryNotice] = useState<string | null>(null);
  const [lessonAlreadyActive, setLessonAlreadyActive] = useState<LessonAlreadyActive | null>(null);
  const [correctionMode, setCorrectionMode] = useState(false);
  const [correctionPublishing, setCorrectionPublishing] = useState(false);
  const [correctionError, setCorrectionError] = useState<string | null>(null);
  const assignmentSaveStateRef = useRef(assignmentSaveState);
  assignmentSaveStateRef.current = assignmentSaveState;
  const [startingAssignment, setStartingAssignment] = useState(false);
  const startingAssignmentRef = useRef(false);
  const [sharingAssignment, setSharingAssignment] = useState(false);
  const [assignmentShareError, setAssignmentShareError] = useState<string | null>(null);
  const [learnerContext, setLearnerContext] = useState<AssignmentLearnerContext | null>(null);
  const [learnerContextError, setLearnerContextError] = useState<string | null>(null);
  const [learnerContextRetry, setLearnerContextRetry] = useState(0);

  const [rerunTargetPronunciationMode, setRerunTargetPronunciationMode] =
    useState<PronunciationMode | null>(null);

  const sourceSectionRef = useRef<HTMLElement | null>(null);
  const sourceStudentSelectRef = useRef<HTMLSelectElement | null>(null);
  const contextSectionRef = useRef<HTMLElement | null>(null);
  const contextHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const assignmentSectionRef = useRef<HTMLElement | null>(null);
  const assignmentHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const assignmentGenerateDraftButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewSectionRef = useRef<HTMLElement | null>(null);
  const reviewHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const reviewPreviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const advancedSectionRef = useRef<HTMLElement | null>(null);
  const advancedHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const assignmentSessionMutationQueueRef = useRef<Promise<AssignmentSession | null>>(
    Promise.resolve(null),
  );
  const assignmentSessionMutationSequenceRef = useRef(0);
  const activeAssignmentSessionRef = useRef<AssignmentSession | null>(null);
  const [activeAssignmentSession, renderAssignmentSession] = useState<AssignmentSession | null>(
    null,
  );
  // Reads and writes can settle between renders. Advance the ref and UI together,
  // and let callers discard any side effects belonging to an obsolete response.
  const setActiveAssignmentSession = useCallback(
    (next: AssignmentSession | null, opening = false) => {
      const current = activeAssignmentSessionRef.current;
      if (next && current && (next.id === current.id ? next.revision < current.revision : !opening))
        return false;
      activeAssignmentSessionRef.current = next;
      renderAssignmentSession(next);
      return true;
    },
    [],
  );
  const sourceAttachmentInFlightRef = useRef<{
    sessionId: string;
    hydrationId: number;
    key: string;
    promise: Promise<boolean>;
  } | null>(null);
  const studentConfirmationRequestRef = useRef<ConfirmStudentAssignmentSessionRequest | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const shareRequestRef = useRef<string | null>(null);
  const shareReconciliationInFlightRef = useRef(false);
  const correctionModeRef = useRef(false);
  const correctionRequestRef = useRef<string | null>(null);
  const correctionPayloadRef = useRef<ReturnType<typeof buildAssignmentCorrectionRequest>>(null);
  const correctionReconciliationRef = useRef(false);
  const autoResumedShareSessionRef = useRef<string | null>(null);
  const assignmentSessionSettingsTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assignmentContextRecoveryTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const assignmentContextConflictKeyRef = useRef<string | null>(null);
  const pendingContextRecoveryRef = useRef<{
    key: string;
    patch: UpdateAssignmentSessionRecoveryRequest['patch'];
  } | null>(null);
  const pendingSettingsRecoveryRef = useRef<UpdateAssignmentSessionRecoveryRequest['patch'] | null>(
    null,
  );
  const pendingSessionRecoveryDrainRef = useRef<Promise<boolean> | null>(null);
  const rejoinedRunRef = useRef<string | null>(null);
  const [openingGeneration, setOpeningGeneration] = useState(false);
  const assignmentSessionMilestoneRef = useRef({
    studentId: '',
    recordingId: '',
    transcriptId: '',
    draftId: '',
    lessonId: linkedLessonId,
  });
  const assignmentSessionSettingsRef = useRef('');
  const hydrationIdRef = useRef(0);
  const assignmentSessionPersistenceSuppressedRef = useRef(false);
  /** Reopening writes nothing by itself, except the source the tutor had already chosen. */
  const followsResumedUploadRef = useRef(false);
  const assignmentSessionUserEditedRef = useRef(false);
  const contextEditedRef = useRef(false);
  const committedTeacherNotesRef = useRef('');

  const generationOptions = jobOptions?.generation ?? null;
  const ttsProviders = useMemo<UiTtsProvider[]>(() => {
    const providers = (jobOptions?.ttsProviders ?? [])
      .map((provider) => (isUiTtsProvider(provider) ? provider : null))
      .filter((provider): provider is UiTtsProvider => provider !== null);
    if (providers.length > 0) {
      return [...new Set(providers)];
    }
    return [...FALLBACK_TTS_PROVIDERS];
  }, [jobOptions?.ttsProviders]);
  const ttsModelOptionsByProvider = useMemo(() => {
    const elevenlabsConfigured = jobOptions?.ttsModelOptionsByProvider?.elevenlabs ?? [];
    const googleConfigured = jobOptions?.ttsModelOptionsByProvider?.google ?? [];
    const inworldConfigured = jobOptions?.ttsModelOptionsByProvider?.inworld ?? [];
    const geminiConfigured = jobOptions?.ttsModelOptionsByProvider?.gemini ?? [];
    const elevenlabsDefault =
      (jobOptions?.defaultTtsModelByProvider?.elevenlabs ?? '').trim() || FALLBACK_ELEVENLABS_MODEL;
    const elevenlabsOptions = [
      ...new Set([...elevenlabsConfigured, elevenlabsDefault].filter(Boolean)),
    ];
    const googleOptions = [
      ...new Set(googleConfigured.length > 0 ? googleConfigured : [...FALLBACK_GOOGLE_TTS_MODELS]),
    ];
    const inworldOptions = [
      ...new Set(
        inworldConfigured.length > 0 ? inworldConfigured : [...FALLBACK_INWORLD_TTS_MODELS],
      ),
    ];

    return {
      elevenlabs: elevenlabsOptions.length > 0 ? elevenlabsOptions : [FALLBACK_ELEVENLABS_MODEL],
      google: googleOptions.length > 0 ? googleOptions : [...FALLBACK_GOOGLE_TTS_MODELS],
      inworld: inworldOptions.length > 0 ? inworldOptions : [...FALLBACK_INWORLD_TTS_MODELS],
      gemini: geminiConfigured.length > 0 ? geminiConfigured : [...FALLBACK_GEMINI_TTS_MODELS],
    };
  }, [jobOptions?.defaultTtsModelByProvider, jobOptions?.ttsModelOptionsByProvider]);
  const elevenlabsModelOptions = useMemo(
    () => ttsModelOptionsByProvider.elevenlabs ?? [...FALLBACK_ELEVENLABS_MODELS],
    [ttsModelOptionsByProvider],
  );
  const elevenlabsStandardModelOptions = useMemo(
    () =>
      elevenlabsModelOptions.filter(
        (model): model is Exclude<(typeof FALLBACK_ELEVENLABS_MODELS)[number], 'eleven_v3'> =>
          model !== 'eleven_v3',
      ),
    [elevenlabsModelOptions],
  );
  const defaultPronunciationChunkProvider = useMemo<UiPronunciationChunkTtsProvider>(
    () => getDefaultPronunciationChunkProviderForMode(rerunTargetPronunciationMode),
    [rerunTargetPronunciationMode],
  );

  const presetOptions = useMemo(() => buildSelectablePresetOptions(jobOptions), [jobOptions]);
  const presetOptionIds = useMemo(() => presetOptions.map((preset) => preset.id), [presetOptions]);
  const learningPresetCatalogEnabled = (jobOptions?.learningPresets?.length ?? 0) > 0;
  const fallbackTemplateId = useMemo(() => {
    if (!promptOptions) return '';
    return promptOptions.defaults.templateId ?? promptOptions.templates?.[0]?.id ?? '';
  }, [promptOptions]);
  const selectedTemplateId = useMemo(() => {
    if (!promptOptions) return '';
    const templateIds = new Set(promptOptions.templates.map((template) => template.id));
    if (operatorSelectedTemplateId && templateIds.has(operatorSelectedTemplateId)) {
      return operatorSelectedTemplateId;
    }
    return fallbackTemplateId;
  }, [fallbackTemplateId, operatorSelectedTemplateId, promptOptions]);

  useEffect(() => {
    if (!promptOptions) return;
    const templateIds = new Set(promptOptions.templates.map((template) => template.id));
    if (!operatorSelectedTemplateId || !templateIds.has(operatorSelectedTemplateId)) {
      setOperatorSelectedTemplateId(fallbackTemplateId);
    }
  }, [fallbackTemplateId, operatorSelectedTemplateId, promptOptions]);

  const resetJobShell = useCallback(() => {
    // Adding a source keeps the saved assignment, so a refresh must still reopen it.
    const sessionId = studioV2 ? activeAssignmentSessionRef.current?.id : undefined;
    if (sessionId) writeResumeTargetToQuery({ sessionId });
    else clearAssignmentResumeQuery();
    setTeacherNotes('');
    setMaterial(emptyAssignmentMaterial());
    setMaterialAttempted(false);
    setJobStatusState(null);
    setRerunTargetPronunciationMode(null);
  }, [setJobStatusState, studioV2]);

  const getActiveAssignmentSessionId = useCallback(
    () => activeAssignmentSessionRef.current?.id ?? null,
    [],
  );
  const source = useMinimalAssignmentSourceController({
    configuredSttProviders: jobOptions?.sttProviders,
    defaultSttProvider: isSttProvider(jobOptions?.defaultSttProvider)
      ? jobOptions.defaultSttProvider
      : null,
    initialSelectedStudentId: scheduleFollowupContext.studentId,
    getAssignmentSessionId: getActiveAssignmentSessionId,
    onBeforeUploadReset: resetJobShell,
  });
  const [mixedSpeakerRoleSelections, setMixedSpeakerRoleSelections] = useState<
    Record<number, 'teacher' | 'student' | ''>
  >({});
  useEffect(() => {
    setMixedSpeakerRoleSelections({});
  }, []);
  const mixedSpeakerRoles = useMemo(() => {
    if (source.recording?.audioTopology !== 'mixed_recording') return [];
    const summary = source.transcript?.summaryJson;
    const mapping = summary?.speakerRoleMapping as
      | {
          provenance?: unknown;
          roles?: unknown;
          confirmedWorkingVersion?: unknown;
          confirmedContentHash?: unknown;
        }
      | undefined;
    const mappingIsCurrent =
      mapping?.provenance === 'tutor_confirmed' &&
      mapping.confirmedWorkingVersion === source.transcript?.workingVersion &&
      mapping.confirmedContentHash === source.transcript?.contentHash;
    if (mappingIsCurrent) return [];
    const priorRoles = new Map(
      Array.isArray(mapping?.roles)
        ? mapping.roles.flatMap((item) => {
            if (
              !item ||
              typeof item !== 'object' ||
              typeof (item as { speaker?: unknown }).speaker !== 'number' ||
              ((item as { role?: unknown }).role !== 'teacher' &&
                (item as { role?: unknown }).role !== 'student')
            ) {
              return [];
            }
            const typed = item as { speaker: number; role: 'teacher' | 'student' };
            return [[typed.speaker, typed.role] as const];
          })
        : [],
    );
    const speakers = (summary?.speakerTracks as { speakers?: unknown } | undefined)?.speakers;
    if (!Array.isArray(speakers)) return [];
    return speakers
      .map((item) =>
        item &&
        typeof item === 'object' &&
        typeof (item as { speaker?: unknown }).speaker === 'number'
          ? (item as { speaker: number }).speaker
          : null,
      )
      .filter((speaker): speaker is number => speaker !== null)
      .map((speaker) => ({
        speaker,
        role: mixedSpeakerRoleSelections[speaker] ?? priorRoles.get(speaker) ?? '',
      }));
  }, [
    mixedSpeakerRoleSelections,
    source.recording?.audioTopology,
    source.transcript?.contentHash,
    source.transcript?.summaryJson,
    source.transcript?.workingVersion,
  ]);

  const context = useMinimalAssignmentContextController({
    selectedStudentId: source.selectedStudentId,
  });
  const {
    resetSourceFlow,
    applyHydratedSnapshot: applySourceHydration,
    loadStudentOptions,
    handleSelectedSttProviderChange,
    handleStudentSelectionChange,
    handleFiles,
    handleCancelUpload,
    setTranscriptText,
  } = source;
  const { reviewLinkedLessonCharge, requireFreshLessonChargeReview, chargeReview } =
    useLessonChargeReview(source.selectedStudentId);
  const { applyHydratedSnapshot: applyContextHydration } = context;

  const authoring = useMinimalAssignmentAuthoringController({
    recordingId: source.recording?.recordingId ?? null,
    getAssignmentSessionId: getActiveAssignmentSessionId,
    transcriptStatus: source.transcriptStatus,
    teacherNotes,
    selectedTemplateId,
    currentJobId: jobStatus?.jobId ?? null,
    learningPresetCatalogEnabled,
    presetOptionIds,
    generationOptions,
    ttsProviders,
    ttsModelOptionsByProvider,
    elevenlabsModelOptions,
    elevenlabsStandardModelOptions,
    defaultTtsProvider: isUiTtsProvider(jobOptions?.defaultTtsProvider)
      ? jobOptions.defaultTtsProvider
      : null,
    defaultTtsModelByProvider: jobOptions?.defaultTtsModelByProvider,
    configuredTtsStrategies: (jobOptions?.ttsStrategies ?? []).filter(isUiPublishTtsStrategy),
    onDraftPronunciationModeDetected: setRerunTargetPronunciationMode,
    onTeacherNotesResolved: (value) => {
      if (!activeAssignmentSessionRef.current?.confirmed.context?.material) setTeacherNotes(value);
    },
    openSavedGeneration: async () => {
      const sessionId = activeAssignmentSessionRef.current?.id;
      if (!sessionId) return false;
      // The page still holds the assignment as it was during the run, so nothing may act on it yet.
      setOpeningGeneration(true);
      try {
        const editedHydrationId = hydrationIdRef.current;
        const editsSaved = await saveStepEdits();
        if (hydrationIdRef.current !== editedHydrationId) return true;
        if (!editsSaved) return false;
        const opening = openAssignmentSession(sessionId);
        const hydrationId = hydrationIdRef.current;
        const opened = await opening;
        if (!opened.ok) return hydrationIdRef.current !== hydrationId;
        if (opened.destination === 'source' || opened.destination === 'context') {
          setActiveStep(opened.destination);
          setAssignmentRecoveryNotice(
            'The lesson changed while the assignment was being generated, so the new draft was not used. Check History in Create after confirming the lesson.',
          );
        } else if (!activeAssignmentSessionRef.current?.draftId) {
          authoring.failGeneration({ code: 'generation_not_used' });
        }
        return true;
      } finally {
        setOpeningGeneration(false);
      }
    },
  });
  const {
    invalidatePendingGeneration: invalidateAuthoringGeneration,
    resetAuthoring,
    setPromptError,
    applyHydrationSnapshot: applyAuthoringHydration,
    setPublishError: setAuthoringPublishError,
  } = authoring;
  const refreshTranscriptPreservingLocal = source.refreshTranscriptPreservingLocal;
  const reconcileRecordingAndTranscript = source.reconcileRecordingAndTranscript;
  const refreshDraftPreservingLocal = authoring.refreshDraftPreservingLocal;

  const markAssignmentUserEdit = useCallback(() => {
    if (correctionModeRef.current) return;
    assignmentSessionUserEditedRef.current = true;
    assignmentSessionPersistenceSuppressedRef.current = false;
    setAssignmentSaveState('idle');
  }, []);
  const createManualTranscript = source.createManualTranscript;

  const handleCreateManualTranscript = useCallback(
    async (text: string, displayName?: string) => {
      markAssignmentUserEdit();
      await createManualTranscript(text, displayName);
    },
    [createManualTranscript, markAssignmentUserEdit],
  );

  const resetPendingSessionRecovery = useCallback(() => {
    if (assignmentContextRecoveryTimeoutRef.current) {
      clearTimeout(assignmentContextRecoveryTimeoutRef.current);
      assignmentContextRecoveryTimeoutRef.current = null;
    }
    if (assignmentSessionSettingsTimeoutRef.current) {
      clearTimeout(assignmentSessionSettingsTimeoutRef.current);
      assignmentSessionSettingsTimeoutRef.current = null;
    }
    pendingContextRecoveryRef.current = null;
    pendingSettingsRecoveryRef.current = null;
    pendingSessionRecoveryDrainRef.current = null;
    setAssignmentDebouncedRecoveryPending(false);
  }, []);

  const beginHydration = useCallback(
    (mode: HydrationMode): HydrationContext => {
      if (mode !== 'new') {
        // A resumed assignment has its own source workflow even when it belongs
        // to the same student. Invalidate before any resume I/O can yield so an
        // older upload-status lookup cannot hydrate the resumed source state.
        resetSourceFlow({ preserveRecordingSettings: true });
      }
      hydrationIdRef.current += 1;
      // Reopening stops a rejoined run, so it may be rejoined again.
      rejoinedRunRef.current = null;
      setLessonAlreadyActive(null);
      assignmentSessionUserEditedRef.current = false;
      contextEditedRef.current = false;
      assignmentSessionPersistenceSuppressedRef.current = mode !== 'new';
      followsResumedUploadRef.current = false;
      resetPendingSessionRecovery();
      return { id: hydrationIdRef.current, mode };
    },
    [resetPendingSessionRecovery, resetSourceFlow],
  );

  const isCurrentHydration = useCallback(
    (context: HydrationContext) => hydrationIdRef.current === context.id,
    [],
  );

  const resetFlow = useCallback(
    (nextStudentId?: string) => {
      beginHydration('new');
      committedTeacherNotesRef.current = '';
      invalidateAuthoringGeneration();
      resetAuthoring();
      resetSourceFlow(nextStudentId === undefined ? { resetStudent: true } : { nextStudentId });
      resetJobShell();
    },
    [beginHydration, invalidateAuthoringGeneration, resetAuthoring, resetJobShell, resetSourceFlow],
  );

  const loadPromptOptions = useCallback(async () => {
    try {
      const response = await fetchPromptOptions();
      setPromptOptions(response);
      setPromptError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load prompt options.';
      setPromptError(message);
    }
  }, [setPromptError]);

  const loadJobOptions = useCallback(async () => {
    try {
      const response = await fetchJobOptions();
      setJobOptions(response);
      setJobOptionsError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load job options.';
      setJobOptionsError(message);
    }
  }, []);

  const applyHydratedSnapshot = useCallback(
    (snapshot: HydratedAssignmentSnapshot) => {
      // A reopened reservation is resumable. A later focus read cannot transfer ownership.
      shareRequestRef.current = snapshot.reservedShareJobId ?? null;
      autoResumedShareSessionRef.current = null;
      const snapshotLessonId =
        snapshot.lessonId ?? (studioV2 ? '' : scheduleFollowupContext.lessonId);
      setLinkedLessonId(snapshotLessonId);
      const { resumedUpload } = snapshot;
      followsResumedUploadRef.current = Boolean(resumedUpload);
      // A resumed upload is not the saved source yet, so its transcript still has to be attached.
      const savedSource = resumedUpload?.kind === 'acquired' ? null : snapshot;
      assignmentSessionMilestoneRef.current = {
        studentId: snapshot.selectedStudentId,
        recordingId: savedSource?.recording?.recordingId ?? '',
        transcriptId: savedSource?.transcript?.transcriptId ?? '',
        draftId: snapshot.authoring.draft?.id ?? '',
        lessonId: snapshotLessonId,
      };
      assignmentSessionSettingsRef.current = buildAssignmentSessionSettingsKey({
        teacherNotes: snapshot.teacherNotes.trim() || null,
        selectedGenerationProvider: isGenerationProvider(
          snapshot.authoring.selectedGenerationProvider,
        )
          ? snapshot.authoring.selectedGenerationProvider
          : null,
        selectedGenerationModel: snapshot.authoring.selectedGenerationModel || null,
        publishTarget: snapshot.authoring.publishTarget,
        selectedTtsProvider: snapshot.authoring.selectedTtsProvider,
        selectedTtsStrategy: snapshot.authoring.selectedTtsStrategy,
        selectedTtsModel: snapshot.authoring.selectedTtsModel || null,
        selectedPreset: snapshot.authoring.selectedPreset || null,
      });
      setJobStatusState(snapshot.jobStatus);
      applySourceHydration(
        {
          recording: snapshot.recording,
          recordingStatus: snapshot.recordingStatus,
          recordingError: snapshot.recordingError,
          selectedFileName: snapshot.selectedFileName,
          transcript: snapshot.transcript,
          transcriptText: snapshot.transcriptText,
          transcriptStatus: snapshot.transcriptStatus,
          transcriptError: snapshot.transcriptError,
          selectedStudentId: snapshot.selectedStudentId,
          uploadError: snapshot.uploadError,
          uploadCacheNotice: snapshot.uploadCacheNotice,
        },
        resumedUpload,
      );
      setTeacherNotes(snapshot.teacherNotes);
      setMaterial(snapshot.material ?? emptyAssignmentMaterial());
      setMaterialAttempted(false);
      committedTeacherNotesRef.current = snapshot.teacherNotes.trim();
      setRerunTargetPronunciationMode(snapshot.rerunTargetPronunciationMode);
      applyContextHydration({
        selectedStudentId: snapshot.selectedStudentId,
        selectedProfileId: snapshot.selectedStudentId,
        selectedProfileRevisionId: snapshot.selectedProfileRevisionId,
        selectedProfileRevisionHash: snapshot.selectedProfileRevisionHash,
        profileAuthorityResolved: snapshot.profileAuthorityResolved,
      });
      applyAuthoringHydration(snapshot.authoring);
      setAssignmentSaveState('saved');
    },
    [
      applyAuthoringHydration,
      applyContextHydration,
      applySourceHydration,
      scheduleFollowupContext.lessonId,
      studioV2,
      setJobStatusState,
    ],
  );

  const applyCurrentJobStatus = useCallback(
    (job: JobStatus, replaceJobId?: string) => {
      const session = activeAssignmentSessionRef.current;
      if (session && job.assignmentSessionId && job.assignmentSessionId !== session.id)
        return false;
      // Only an intentional correction or rerun can switch away from the displayed job.
      const displayedId = jobStatusRef.current?.jobId ?? session?.shareJobId;
      if (displayedId !== (replaceJobId ?? job.jobId)) return false;
      return setJobStatusState(job);
    },
    [setJobStatusState],
  );

  const handleInitialHydrationResolved = useCallback((result: ResumeOpenSuccess) => {
    setEntrySummary({
      learnerName: 'Saved learner',
      state: result.state,
      origin: 'resume',
    });
    setEntryView('summary');
    setActiveStep(result.destination);
  }, []);

  const resume = useMinimalAssignmentResume({
    setActiveAssignmentSession,
    applyHydratedSnapshot,
    applyCurrentJobStatus,
    invalidateDraftGenerationRequests: invalidateAuthoringGeneration,
    beginHydration,
    isCurrentHydration,
    jobOptions,
    presetOptionIds,
    currentPublishTarget: authoring.publishTarget,
    currentSelectedTtsProvider: authoring.selectedTtsProvider,
    currentSelectedTtsStrategy: authoring.selectedTtsStrategy,
    currentSelectedTtsModel: authoring.selectedTtsModel,
    currentSelectedPreset: authoring.selectedPreset,
    currentSelectedStudentId: source.selectedStudentId,
    currentSelectedProfileId: context.selectedProfileId,
    onInitialHydrationResolved: handleInitialHydrationResolved,
  });
  const openAssignmentSession = resume.openAssignmentSession;
  const currentLearnerProfile =
    learnerContext?.assignmentSessionId === activeAssignmentSession?.id &&
    learnerContext?.source?.transcriptId ===
      activeAssignmentSession?.confirmed.source?.transcriptId &&
    learnerContext?.source?.transcriptHash ===
      activeAssignmentSession?.confirmed.source?.transcriptHash
      ? (learnerContext?.profile ?? null)
      : null;
  const durableProfileLineage = useMemo(
    () => ({
      selectedProfileRevisionId: currentLearnerProfile?.revisionId ?? null,
      selectedProfileRevisionHash: currentLearnerProfile?.revisionHash ?? null,
    }),
    [currentLearnerProfile?.revisionId, currentLearnerProfile?.revisionHash],
  );

  useEffect(() => {
    const canonical = source.canonicalAssignmentResume;
    if (!canonical) return;
    source.consumeCanonicalAssignmentResume();
    void (async () => {
      const opened = await openAssignmentSession(canonical.id);
      if (!opened.ok) {
        setAssignmentRecoveryError('The canonical assignment could not be reopened.');
        return;
      }
      setActiveStep(opened.destination);
      setAssignmentRecoveryError(null);
      setAssignmentRecoveryNotice('This lesson already has an assignment. We reopened it.');
    })();
  }, [
    openAssignmentSession,
    source.canonicalAssignmentResume,
    source.consumeCanonicalAssignmentResume,
  ]);

  /** The rejected link changed nothing on the server, so show this assignment's own lesson again. */
  const rejectLessonLink = useCallback((activeSession: AssignmentSession) => {
    const lessonId = activeAssignmentSessionRef.current?.lessonId ?? '';
    setLinkedLessonId(lessonId);
    assignmentSessionMilestoneRef.current.lessonId = lessonId;
    setLessonAlreadyActive({ during: 'link', session: activeSession });
    // Stop suggesting that lesson as one without homework.
    setScheduleRefresh((count) => count + 1);
    setAssignmentRecoveryError(null);
    setAssignmentRecoveryNotice(null);
  }, []);

  const assignmentSessionWritesAllowed = useCallback(
    (followsUpload = false) => {
      const session = activeAssignmentSessionRef.current;
      if (
        session?.shareJobId ||
        isTranscriptOnlyCompleted(session) ||
        session?.historicalReadOnly ||
        (session?.confirmed.create && !session.confirmed.create.artifact) ||
        (jobStatus && !jobStatus.assignmentArtifact) ||
        (authoring.draft && authoring.draft.format !== 'assignment_v1') ||
        (authoring.promptPackage &&
          authoring.promptPackage.requestEnvelope?.promptVersion !== 'assignment_v1')
      )
        return false;
      return (
        !assignmentSessionPersistenceSuppressedRef.current ||
        assignmentSessionUserEditedRef.current ||
        followsUpload
      );
    },
    [jobStatus, authoring.draft, authoring.promptPackage],
  );

  /** Shows what a save did to the lesson without reloading the schedule around it. */
  const showLesson = useCallback((lesson: ScheduleLesson) => {
    const replace = (items: ScheduleLesson[]) =>
      items.map((item) => (item.id === lesson.id ? lesson : item));
    const changed = (item: ScheduleLesson) =>
      item.id === lesson.id && item.status !== lesson.status;
    setExactLinkedLesson((shown) =>
      shown?.lesson && changed(shown.lesson) ? { ...shown, lesson } : shown,
    );
    setScheduleSurface((surface) => {
      if (!surface) return surface;
      const { today, recent, upcoming } = surface.lessonWindows;
      if (![...today, ...recent.items, ...upcoming.items].some(changed)) return surface;
      return {
        ...surface,
        lessonWindows: {
          ...surface.lessonWindows,
          today: replace(today),
          recent: { ...recent, items: replace(recent.items) },
          upcoming: { ...upcoming, items: replace(upcoming.items) },
        },
      };
    });
  }, []);

  // Why the last session change was refused, for the Generate button to explain.
  const sessionRefusalRef = useRef<unknown>(null);
  const saveAssignmentSessionProgress = useCallback(
    async (
      patch: UpdateAssignmentSessionRecoveryRequest['patch'],
    ): Promise<AssignmentSession | null> => {
      const cleaned = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      ) as UpdateAssignmentSessionRecoveryRequest['patch'];
      if (Object.keys(cleaned).length === 0) return activeAssignmentSessionRef.current;
      if (activeAssignmentSessionRef.current?.shareJobId) return null;

      const mutationSequence = assignmentSessionMutationSequenceRef.current + 1;
      const mutationHydrationId = hydrationIdRef.current;
      assignmentSessionMutationSequenceRef.current = mutationSequence;
      setAssignmentSaveState('saving');
      const run = assignmentSessionMutationQueueRef.current
        .catch(() => null)
        .then(async () => {
          if (hydrationIdRef.current !== mutationHydrationId) return null;
          const current = activeAssignmentSessionRef.current;
          if (current?.shareJobId) return null;
          if (!current) return null;
          const nextLessonId = cleaned.lessonId === undefined ? current.lessonId : cleaned.lessonId;
          const reviewedLesson = nextLessonId
            ? await reviewLinkedLessonCharge(current.studentId, nextLessonId)
            : null;
          if (nextLessonId && !reviewedLesson) {
            if (assignmentSessionMutationSequenceRef.current === mutationSequence)
              setAssignmentSaveState('idle');
            return null;
          }
          if (hydrationIdRef.current !== mutationHydrationId) return null;
          let saved: AssignmentSession;
          try {
            saved = await updateAssignmentSessionRecovery(current.id, {
              expectedRevision: current.revision,
              ...(reviewedLesson
                ? {
                    expectedLessonPlannedCharge: reviewedLesson.plannedCharge,
                    expectedLessonStatus: reviewedLesson.status,
                  }
                : {}),
              patch: cleaned,
            });
          } catch (error) {
            if (hydrationIdRef.current !== mutationHydrationId) return null;
            if (!(error instanceof AssignmentSessionConflictApiError)) throw error;
            const latest = error.latestSession;
            if (!setActiveAssignmentSession(latest)) return null;
            // Another tab may have saved exactly this, for example the same generated draft.
            const overlapsRemote = Object.entries(cleaned).some(([key, value]) => {
              const remote = JSON.stringify(latest[key as keyof AssignmentSession]);
              return (
                remote !== JSON.stringify(current[key as keyof AssignmentSession]) &&
                remote !== JSON.stringify(value)
              );
            });
            if (overlapsRemote || latest.shareJobId) throw error;
            saved = await updateAssignmentSessionRecovery(latest.id, {
              expectedRevision: latest.revision,
              ...(reviewedLesson
                ? {
                    expectedLessonPlannedCharge: reviewedLesson.plannedCharge,
                    expectedLessonStatus: reviewedLesson.status,
                  }
                : {}),
              patch: cleaned,
            });
          }
          if (hydrationIdRef.current !== mutationHydrationId) return null;
          if (!setActiveAssignmentSession(saved)) return null;
          // A save after the lesson's end completes it on the server. Read back what it did.
          if (reviewedLesson?.status === 'scheduled' && lessonHasEnded(reviewedLesson))
            void getStudentLesson(reviewedLesson.studentId, reviewedLesson.id)
              .then(showLesson)
              .catch(() => {});
          else if (reviewedLesson) showLesson(reviewedLesson);
          return saved;
        });
      assignmentSessionMutationQueueRef.current = run;
      try {
        const saved = await run;
        if (saved && assignmentSessionMutationSequenceRef.current === mutationSequence) {
          setAssignmentSaveState('saved');
          setAssignmentRecoveryError(null);
          setAssignmentRecoveryNotice(null);
        }
        return saved;
      } catch (error) {
        if (
          hydrationIdRef.current !== mutationHydrationId ||
          activeAssignmentSessionRef.current?.shareJobId
        )
          return null;
        if (error instanceof AssignmentLessonAlreadyActiveApiError) {
          // A settled refusal is not a pending save, so it must not block leaving this assignment.
          if (assignmentSessionMutationQueueRef.current === run)
            assignmentSessionMutationQueueRef.current = Promise.resolve(null);
          rejectLessonLink(error.activeSession);
          if (assignmentSessionMutationSequenceRef.current === mutationSequence) {
            // Only the link was refused. Other fields sent with it were not saved either.
            const linkOnly = Object.keys(cleaned).every((key) => key === 'lessonId');
            setAssignmentSaveState(linkOnly ? 'saved' : 'error');
          }
          return null;
        }
        if (error instanceof AssignmentLessonConflictApiError) {
          if (!setActiveAssignmentSession(error.latestSession)) return null;
          assignmentSessionPersistenceSuppressedRef.current = true;
          assignmentSessionUserEditedRef.current = false;
          resetPendingSessionRecovery();
          if (error.latestSession.lessonId)
            requireFreshLessonChargeReview(error.latestSession.lessonId);
          setAssignmentSaveState('conflict');
          setAssignmentRecoveryError(error.message);
          return null;
        }
        if (error instanceof AssignmentSourceOwnershipApiError) {
          const opened = await openAssignmentSession(error.canonicalSession.id);
          if (opened.ok) {
            setActiveStep(opened.destination);
            setAssignmentSaveState('saved');
            setAssignmentRecoveryError(null);
            setAssignmentRecoveryNotice(
              'This lesson already has an assignment. We reopened the saved assignment.',
            );
          } else {
            setAssignmentSaveState('error');
            setAssignmentRecoveryError(
              'This lesson already has an assignment, but it could not be reopened. Refresh and try again.',
            );
          }
          return null;
        }
        console.warn('Unable to save assignment session progress', error);
        sessionRefusalRef.current = error;
        if (error instanceof AssignmentGenerationInProgressApiError && 'lessonId' in cleaned) {
          const lessonId = activeAssignmentSessionRef.current?.lessonId ?? '';
          setLinkedLessonId(lessonId);
          assignmentSessionMilestoneRef.current.lessonId = lessonId;
        }
        if (assignmentSessionMutationSequenceRef.current === mutationSequence) {
          setAssignmentSaveState(
            error instanceof AssignmentSessionConflictApiError ||
              error instanceof AssignmentGenerationInProgressApiError
              ? 'conflict'
              : 'error',
          );
          setAssignmentRecoveryError(
            error instanceof Error
              ? `Could not save this step: ${error.message}`
              : 'Could not save this step. Try again.',
          );
          setAssignmentRecoveryNotice(null);
        }
        return null;
      }
    },
    [
      openAssignmentSession,
      setActiveAssignmentSession,
      reviewLinkedLessonCharge,
      requireFreshLessonChargeReview,
      resetPendingSessionRecovery,
      rejectLessonLink,
      showLesson,
    ],
  );

  const refreshDebouncedRecoveryPendingState = useCallback(() => {
    setAssignmentDebouncedRecoveryPending(
      pendingContextRecoveryRef.current !== null || pendingSettingsRecoveryRef.current !== null,
    );
  }, []);

  const drainPendingSessionRecovery = useCallback(async (): Promise<boolean> => {
    const drainHydrationId = hydrationIdRef.current;
    for (;;) {
      if (hydrationIdRef.current !== drainHydrationId) return false;
      if (assignmentContextRecoveryTimeoutRef.current) {
        clearTimeout(assignmentContextRecoveryTimeoutRef.current);
        assignmentContextRecoveryTimeoutRef.current = null;
      }
      if (assignmentSessionSettingsTimeoutRef.current) {
        clearTimeout(assignmentSessionSettingsTimeoutRef.current);
        assignmentSessionSettingsTimeoutRef.current = null;
      }
      const contextPending = pendingContextRecoveryRef.current;
      const settingsPending = pendingSettingsRecoveryRef.current;
      if (!contextPending && !settingsPending) {
        setAssignmentDebouncedRecoveryPending(false);
        return true;
      }
      pendingContextRecoveryRef.current = null;
      pendingSettingsRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();
      const saved = await saveAssignmentSessionProgress({
        ...(settingsPending ?? {}),
        ...(contextPending?.patch ?? {}),
      });
      if (hydrationIdRef.current !== drainHydrationId) return false;
      if (!saved) {
        refreshDebouncedRecoveryPendingState();
        return false;
      }
      if (contextPending && assignmentContextConflictKeyRef.current === contextPending.key) {
        assignmentContextConflictKeyRef.current = null;
      }
    }
  }, [refreshDebouncedRecoveryPendingState, saveAssignmentSessionProgress]);

  const flushPendingSessionRecovery = useCallback((): Promise<boolean> => {
    const existing = pendingSessionRecoveryDrainRef.current;
    if (existing) return existing;
    const drain = drainPendingSessionRecovery().finally(() => {
      if (pendingSessionRecoveryDrainRef.current === drain) {
        pendingSessionRecoveryDrainRef.current = null;
      }
    });
    pendingSessionRecoveryDrainRef.current = drain;
    return drain;
  }, [drainPendingSessionRecovery]);

  /** Reopening resets the source and context editors. False keeps the page, with its unsaved text. */
  const saveStepEdits = async (): Promise<boolean> => {
    if (source.transcriptDirty) {
      // Saving over a transcript that changed elsewhere is the tutor's choice.
      if (source.transcriptRecoveryConflict) return false;
      if (!(await source.handleSaveTranscript().catch(() => null))) return false;
    }
    if (!contextEditedRef.current) return true;
    await assignmentSessionMutationQueueRef.current.catch(() => null);
    if (!(await flushPendingSessionRecovery())) return false;
    const session = activeAssignmentSessionRef.current;
    // An autosave that failed or never started leaves nothing pending.
    if (
      !session ||
      (teacherNotes.trim() === (session.teacherNotes ?? '').trim() &&
        JSON.stringify(material) === JSON.stringify(session.material ?? emptyAssignmentMaterial()))
    )
      return true;
    return Boolean(
      await saveAssignmentSessionProgress({ teacherNotes: teacherNotes.trim() || null, material }),
    );
  };

  const confirmAssignmentStep = useCallback(
    async (
      buildRequest: (session: AssignmentSession) => ConfirmAssignmentSessionStepRequest,
    ): Promise<AssignmentSession | null> => {
      const mutationHydrationId = hydrationIdRef.current;
      const mutationSessionId = activeAssignmentSessionRef.current?.id ?? null;
      const isCurrentMutation = () =>
        hydrationIdRef.current === mutationHydrationId &&
        (activeAssignmentSessionRef.current?.id ?? null) === mutationSessionId;
      const mutationSequence = assignmentSessionMutationSequenceRef.current + 1;
      assignmentSessionMutationSequenceRef.current = mutationSequence;
      setAssignmentConfirmationError(null);
      setAssignmentSaveState('saving');
      const run = assignmentSessionMutationQueueRef.current
        .catch(() => null)
        .then(async () => {
          if (!isCurrentMutation()) return null;
          const current = activeAssignmentSessionRef.current;
          if (!current || current.shareJobId) return null;
          const request = buildRequest(current);
          let response;
          try {
            response = await confirmAssignmentSessionStep(current.id, request);
          } catch (error) {
            if (!isCurrentMutation()) return null;
            if (
              error instanceof AssignmentLessonAlreadyActiveApiError ||
              error instanceof AssignmentGenerationInProgressApiError
            )
              throw error;
            if (error instanceof AssignmentSpeakerRoleMappingRequiredApiError) {
              await reconcileRecordingAndTranscript();
              throw error;
            }
            if (error instanceof ArtifactWorkingConflictApiError) {
              if (request.step === 'source') {
                await refreshTranscriptPreservingLocal();
              } else if (request.step === 'create') {
                await refreshDraftPreservingLocal({ forcePreserveLocal: true });
              }
              throw error;
            }
            const serverSession =
              error instanceof AssignmentSessionConflictApiError
                ? error.latestSession
                : await fetchAssignmentSession(current.id).catch(() => null);
            if (!isCurrentMutation()) return null;
            if (!serverSession) {
              throw new AssignmentMutationAmbiguousError(
                'The confirmation response was lost and its outcome could not be checked.',
              );
            }
            if (!setActiveAssignmentSession(serverSession)) {
              // A read older than the acknowledged save cannot settle this confirmation.
              // Surface its failure unless a newer session already superseded the attempt.
              if (activeAssignmentSessionRef.current?.revision !== current.revision) return null;
              throw error;
            }
            if (!isAssignmentConfirmationApplied(serverSession, request)) throw error;
            response = { session: serverSession, invalidated: [] };
          }
          if (!isCurrentMutation()) return null;
          if (!setActiveAssignmentSession(response.session)) return null;
          if (response.invalidated.includes('prompt') || response.invalidated.includes('draft')) {
            invalidateAuthoringGeneration();
            resetAuthoring();
            setJobStatusState(null);
          }
          return response.session;
        });
      assignmentSessionMutationQueueRef.current = run;
      try {
        const confirmed = await run;
        if (!isCurrentMutation()) return null;
        if (confirmed && assignmentSessionMutationSequenceRef.current === mutationSequence) {
          setAssignmentConfirmationError(null);
          setAssignmentSaveState('saved');
        }
        return confirmed;
      } catch (error) {
        if (!isCurrentMutation()) return null;
        if (error instanceof AssignmentLessonAlreadyActiveApiError) {
          // A settled refusal is not a pending save, so it must not block leaving this assignment.
          if (assignmentSessionMutationQueueRef.current === run)
            assignmentSessionMutationQueueRef.current = Promise.resolve(null);
          rejectLessonLink(error.activeSession);
          if (assignmentSessionMutationSequenceRef.current === mutationSequence)
            setAssignmentSaveState('saved');
          return null;
        }
        console.warn('Unable to confirm assignment step', error);
        sessionRefusalRef.current = error;
        if (assignmentSessionMutationSequenceRef.current === mutationSequence) {
          const message = error instanceof Error ? error.message : 'Please try again.';
          setAssignmentConfirmationError(`Could not confirm this step: ${message}`);
          setAssignmentSaveState(
            error instanceof AssignmentSessionConflictApiError ||
              error instanceof AssignmentGenerationInProgressApiError
              ? 'conflict'
              : error instanceof ArtifactWorkingConflictApiError
                ? 'conflict'
                : error instanceof AssignmentMutationAmbiguousError
                  ? 'ambiguous'
                  : 'error',
          );
        }
        return null;
      }
    },
    [
      invalidateAuthoringGeneration,
      reconcileRecordingAndTranscript,
      refreshDraftPreservingLocal,
      refreshTranscriptPreservingLocal,
      rejectLessonLink,
      resetAuthoring,
      setActiveAssignmentSession,
      setJobStatusState,
    ],
  );

  // Saving adopts another tab's newer session. Do not replace a draft this tab never showed.
  const refuseUnseenDraft = useCallback(
    (session: AssignmentSession | null, shownDraftId: string | undefined) => {
      if (!session?.draftId || session.draftId === shownDraftId) return false;
      const conflict = new AssignmentSessionConflictApiError(session);
      sessionRefusalRef.current = conflict;
      setAssignmentSaveState('conflict');
      setAssignmentRecoveryError(conflict.message);
      return true;
    },
    [],
  );

  const handleLinkedLessonSelection = useCallback(
    (lessonId: string) => {
      setLinkedLessonId(lessonId);
      setLessonAlreadyActive(null);
      assignmentSessionMilestoneRef.current.lessonId = lessonId;
      markAssignmentUserEdit();
      if (!assignmentSessionWritesAllowed()) return;
      void saveAssignmentSessionProgress({
        lessonId,
      });
    },
    [assignmentSessionWritesAllowed, markAssignmentUserEdit, saveAssignmentSessionProgress],
  );

  const resetForNewAssignment = useCallback(
    (nextStudentId?: string) => {
      const lessonId = studioV2 && !nextStudentId ? '' : scheduleFollowupContext.lessonId;
      studentConfirmationRequestRef.current = null;
      shareRequestRef.current = null;
      shareReconciliationInFlightRef.current = false;
      correctionModeRef.current = false;
      correctionReconciliationRef.current = false;
      correctionRequestRef.current = null;
      correctionPayloadRef.current = null;
      setCorrectionMode(false);
      setCorrectionError(null);
      autoResumedShareSessionRef.current = null;
      assignmentContextConflictKeyRef.current = null;
      assignmentSessionMutationQueueRef.current = Promise.resolve(null);
      resetPendingSessionRecovery();
      setAssignmentConfirmationError(null);
      assignmentSessionMilestoneRef.current = {
        studentId: '',
        recordingId: '',
        transcriptId: '',
        draftId: '',
        lessonId,
      };
      setLinkedLessonId(lessonId);
      setOperatorSelectedTemplateId(fallbackTemplateId);
      assignmentSessionSettingsRef.current = '';
      setActiveAssignmentSession(null);
      resetFlow(nextStudentId);
    },
    [
      fallbackTemplateId,
      resetFlow,
      studioV2,
      resetPendingSessionRecovery,
      scheduleFollowupContext.lessonId,
      setActiveAssignmentSession,
    ],
  );

  const replaceEntryContext = useCallback((studentId = '') => {
    const url = new URL(window.location.href);
    url.searchParams.delete('studentId');
    url.searchParams.delete('lessonId');
    url.searchParams.delete('intent');
    if (studentId) url.searchParams.set('studentId', studentId);
    else url.pathname = '/assignments/new';
    window.history.replaceState(window.history.state, '', url);
    setScheduleFollowupContext({
      studentId,
      lessonId: '',
      scoped: Boolean(studentId),
      hasLesson: false,
      startNew: false,
    });
  }, []);

  const handleStartNewAssignmentWithSessionReset = useCallback(() => {
    resetForNewAssignment(studioV2 ? '' : undefined);
    if (studioV2) {
      replaceEntryContext();
      setAssignmentSaveState('idle');
    }
    setEntrySummary(null);
    setEntryView('choice');
    setActiveStep('student');
  }, [resetForNewAssignment, studioV2, replaceEntryContext]);

  const commitNewAssignment = useCallback(
    async (
      studentId: string,
      displayed?: { lesson: ScheduleLesson; ended: boolean },
      sourceMode?: LessonSourceMode,
    ) => {
      const learner = source.studentOptions.find((student) => student.id === studentId);
      if (!learner || startingAssignmentRef.current) return;
      startingAssignmentRef.current = true;
      const hydrationId = hydrationIdRef.current;
      setStartingAssignment(true);
      const previous = studentConfirmationRequestRef.current;
      const retry =
        previous?.studentId === studentId && (previous.lessonId ?? '') === linkedLessonId;
      try {
        const accept = (fresh: ScheduleLesson) => {
          if (!displayed) return true;
          if (hydrationIdRef.current !== hydrationId) return false;
          const { lesson, ended } = displayed;
          if (fresh.studentId !== studentId || fresh.id !== linkedLessonId) {
            setExactLinkedLesson({ studentId, lesson: null });
            return false;
          }
          // The existing request may itself have linked this homework or completed the lesson.
          const ownCompletion = retry && matchesLostConfirmation(previous, lesson, fresh);
          if (
            (fresh.status !== lesson.status && !ownCompletion) ||
            fresh.plannedCharge !== lesson.plannedCharge ||
            fresh.startsAt !== lesson.startsAt ||
            fresh.durationMinutes !== lesson.durationMinutes ||
            lessonHasEnded(fresh) !== ended ||
            (!retry && fresh.homework.status !== 'not_started')
          ) {
            setExactLinkedLesson({ studentId, lesson: fresh });
            // The entry already offers existing work; only a restartable lesson needs review.
            setAssignmentRecoveryError(
              !retry && assignmentLink(fresh)
                ? null
                : 'Lesson changed. Review the updated details before continuing.',
            );
            return false;
          }
          return true;
        };
        const reviewedLesson = linkedLessonId
          ? await reviewLinkedLessonCharge(
              studentId,
              linkedLessonId,
              displayed ? accept : undefined,
            )
          : null;
        if (linkedLessonId && !reviewedLesson) return;
        if (hydrationIdRef.current !== hydrationId) return;
        // On a lost response, send the original body again. The server settles it by requestId.
        const request: ConfirmStudentAssignmentSessionRequest =
          retry &&
          displayed &&
          reviewedLesson &&
          matchesLostConfirmation(previous, displayed.lesson, reviewedLesson)
            ? previous
            : {
                requestId: retry ? previous.requestId : globalThis.crypto.randomUUID(),
                studentId,
                lessonId: linkedLessonId || null,
                ...(reviewedLesson
                  ? {
                      expectedLessonPlannedCharge: reviewedLesson.plannedCharge,
                      expectedLessonStatus: reviewedLesson.status,
                    }
                  : {}),
              };
        // Compare a retry with the charge the tutor just reviewed, not the older card.
        if (displayed && reviewedLesson)
          setExactLinkedLesson({ studentId, lesson: reviewedLesson });
        resetForNewAssignment(studentId);
        studentConfirmationRequestRef.current = request;
        setAssignmentSaveState('saving');
        const created = await confirmStudentAssignmentSession(request);
        // The tutor may have left while this was saving. Do not rewrite the next page's URL.
        if (!mountedRef.current) return;
        if (!setActiveAssignmentSession(created)) return;
        // An ended lesson is completed by this start; do not announce it for the next save.
        if (reviewedLesson?.status === 'scheduled' && lessonHasEnded(reviewedLesson))
          showLesson({ ...reviewedLesson, status: 'completed' });
        if (linkedLessonId) {
          // This start may have completed the lesson. Drop what was loaded before it and read again.
          setScheduleSurface(null);
          setScheduleRefresh((count) => count + 1);
          void getStudentLesson(studentId, linkedLessonId)
            .then((lesson) =>
              setExactLinkedLesson((shown) =>
                shown?.lesson?.id === lesson.id ? { studentId, lesson } : shown,
              ),
            )
            .catch(() => {});
        }
        if (studioV2) replaceEntryQueryWithSession(created.id);
        else clearAssignmentResumeQuery();
        setEntrySummary({ learnerName: learner.name, state: 'unfinished', origin: 'new' });
        setEntryView('summary');
        setActiveStep('source');
        setSourceStart(sourceMode ? { mode: sourceMode } : null);
        setAssignmentSaveState('saved');
        setAssignmentRecoveryError(null);
      } catch (error) {
        if (error instanceof AssignmentLessonAlreadyActiveApiError) {
          if (!mountedRef.current) return;
          // The refusal is final: nothing was saved, so there is no request left to replay.
          studentConfirmationRequestRef.current = null;
          setLessonAlreadyActive({ during: 'start', session: error.activeSession });
          setAssignmentRecoveryError(null);
          setAssignmentSaveState('idle');
          // The other start may have completed the lesson since it was shown here.
          setLessonRetry((count) => count + 1);
          return;
        }
        if (error instanceof AssignmentLessonConflictApiError) {
          assignmentSessionPersistenceSuppressedRef.current = true;
          assignmentSessionUserEditedRef.current = false;
          resetPendingSessionRecovery();
          if (!setActiveAssignmentSession(error.latestSession)) return;
          if (error.latestSession.lessonId)
            requireFreshLessonChargeReview(error.latestSession.lessonId);
          setAssignmentRecoveryError(error.message);
          setAssignmentSaveState('conflict');
          return;
        }
        if (displayed && !studentConfirmationRequestRef.current) {
          if (hydrationIdRef.current === hydrationId)
            setExactLinkedLesson({ studentId, lesson: null });
          return;
        }
        console.warn('Unable to start assignment', error);
        setAssignmentSaveState('error');
        if (studioV2)
          setAssignmentRecoveryError(
            'Could not confirm that the assignment was saved. Try again, or check recent work before starting another.',
          );
      } finally {
        startingAssignmentRef.current = false;
        setStartingAssignment(false);
      }
    },
    [
      linkedLessonId,
      resetForNewAssignment,
      setActiveAssignmentSession,
      source.studentOptions,
      studioV2,
      showLesson,
      reviewLinkedLessonCharge,
      requireFreshLessonChargeReview,
      resetPendingSessionRecovery,
    ],
  );

  useEffect(() => {
    const studentId = source.selectedStudentId.trim();
    if (!studentId || assignmentSessionMilestoneRef.current.studentId === studentId) return;
    assignmentSessionMilestoneRef.current.studentId = studentId;
  }, [source.selectedStudentId]);

  useEffect(() => {
    const session = activeAssignmentSessionRef.current;
    if (
      !session ||
      session.homeworkIntent === 'none' ||
      session.confirmedStep === 'share' ||
      (session.confirmed.create && !session.confirmed.create.artifact)
    )
      return;
    const repairingPartialProfileLineage = Boolean(
      session.selectedProfileId &&
        (!session.selectedProfileRevisionId || !session.selectedProfileRevisionHash) &&
        learnerContext?.confirmationAvailable &&
        currentLearnerProfile?.studentId === session.studentId,
    );
    if (!assignmentSessionWritesAllowed() && !repairingPartialProfileLineage) return;
    const recovery: UpdateAssignmentSessionRecoveryRequest['patch'] = {
      teacherNotes: teacherNotes.trim() || null,
      material,
      ...(learnerContext?.confirmationAvailable ? durableProfileLineage : {}),
    };
    const recoveryKey = JSON.stringify(recovery);
    // Once Context is confirmed, a focus read of a newer active profile is
    // informational. Only a tutor edit or explicit confirmation can select it.
    const profileNeedsRecovery =
      !session.confirmed.context &&
      learnerContext?.confirmationAvailable &&
      (session.selectedProfileRevisionId !== recovery.selectedProfileRevisionId ||
        session.selectedProfileRevisionHash !== recovery.selectedProfileRevisionHash);
    if (
      assignmentContextConflictKeyRef.current === recoveryKey ||
      (!profileNeedsRecovery &&
        session.teacherNotes === recovery.teacherNotes &&
        JSON.stringify(session.material ?? emptyAssignmentMaterial()) === JSON.stringify(material))
    ) {
      pendingContextRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();
      return;
    }
    if (assignmentContextRecoveryTimeoutRef.current) {
      clearTimeout(assignmentContextRecoveryTimeoutRef.current);
    }
    pendingContextRecoveryRef.current = { key: recoveryKey, patch: recovery };
    refreshDebouncedRecoveryPendingState();
    assignmentContextRecoveryTimeoutRef.current = setTimeout(() => {
      void flushPendingSessionRecovery();
    }, 1500);
    return () => {
      if (assignmentContextRecoveryTimeoutRef.current) {
        clearTimeout(assignmentContextRecoveryTimeoutRef.current);
        assignmentContextRecoveryTimeoutRef.current = null;
      }
    };
  }, [
    assignmentSessionWritesAllowed,
    learnerContext?.confirmationAvailable,
    currentLearnerProfile?.studentId,
    durableProfileLineage,
    flushPendingSessionRecovery,
    refreshDebouncedRecoveryPendingState,
    teacherNotes,
    material,
  ]);

  const ensureAssignmentSourceAttached = useCallback(
    async (recordingId: string, transcriptId: string): Promise<boolean> => {
      while (true) {
        const current = activeAssignmentSessionRef.current;
        if (!current) return false;
        if (current.recordingId === recordingId && current.transcriptId === transcriptId) {
          return true;
        }

        const hydrationAtStart = hydrationIdRef.current;
        const key = `${current.id}:${recordingId}:${transcriptId}`;
        const inFlight = sourceAttachmentInFlightRef.current;
        if (inFlight?.sessionId === current.id && inFlight.hydrationId === hydrationAtStart) {
          if (inFlight.key === key) return inFlight.promise;
          if (!(await inFlight.promise)) return false;
          continue;
        }

        setAssignmentSaveState('saving');
        const promise = (async (): Promise<boolean> => {
          try {
            let session = current;
            let result: Awaited<ReturnType<typeof attachAssignmentSource>>;
            try {
              result = await attachAssignmentSource(session.id, {
                expectedRevision: session.revision,
                recordingId,
                transcriptId,
              });
            } catch (error) {
              if (!(error instanceof AssignmentSessionConflictApiError)) throw error;
              session = error.latestSession;
              if (
                hydrationIdRef.current !== hydrationAtStart ||
                !setActiveAssignmentSession(session)
              )
                return false;
              result = await attachAssignmentSource(session.id, {
                expectedRevision: session.revision,
                recordingId,
                transcriptId,
              });
            }
            if (hydrationIdRef.current !== hydrationAtStart) return false;

            if (result.outcome === 'existing_assignment_resumed') {
              const opened = await openAssignmentSession(result.session.id);
              if (!opened.ok) throw new Error('The canonical assignment could not be reopened.');
              setActiveStep(opened.destination);
              setAssignmentRecoveryNotice('This lesson already has an assignment. We reopened it.');
            } else if (
              result.session.recordingId !== recordingId ||
              result.session.transcriptId !== transcriptId
            ) {
              const opened = await openAssignmentSession(result.session.id);
              if (!opened.ok) throw new Error('The attached lesson source could not be reopened.');
              setActiveStep(opened.destination);
              setAssignmentRecoveryNotice(null);
            } else {
              if (!setActiveAssignmentSession(result.session)) return false;
              assignmentSessionMilestoneRef.current.recordingId = recordingId;
              assignmentSessionMilestoneRef.current.transcriptId = transcriptId;
              setAssignmentRecoveryNotice(null);
            }
            setAssignmentRecoveryError(null);
            setAssignmentSaveState('saved');
            return (
              result.outcome === 'source_attached' &&
              result.session.recordingId === recordingId &&
              result.session.transcriptId === transcriptId
            );
          } catch (error) {
            if (hydrationIdRef.current !== hydrationAtStart) return false;
            console.warn('Unable to attach assignment source', error);
            setAssignmentSaveState('error');
            setAssignmentRecoveryNotice(null);
            setAssignmentRecoveryError(
              error instanceof Error
                ? `Could not attach this lesson source: ${error.message}`
                : 'Could not attach this lesson source. Try again.',
            );
            return false;
          }
        })();
        const entry = { sessionId: current.id, hydrationId: hydrationAtStart, key, promise };
        sourceAttachmentInFlightRef.current = entry;
        void promise.finally(() => {
          if (sourceAttachmentInFlightRef.current === entry) {
            sourceAttachmentInFlightRef.current = null;
          }
        });
        return promise;
      }
    },
    [openAssignmentSession, setActiveAssignmentSession],
  );

  useEffect(() => {
    const recordingId = source.recording?.recordingId ?? '';
    const transcriptId = source.transcript?.transcriptId ?? '';
    if (
      source.transcriptStatus !== 'ready' ||
      !recordingId ||
      !transcriptId ||
      assignmentSessionMilestoneRef.current.transcriptId === transcriptId
    ) {
      return;
    }
    assignmentSessionMilestoneRef.current.transcriptId = transcriptId;
    assignmentSessionMilestoneRef.current.recordingId = recordingId;
    if (!assignmentSessionWritesAllowed(followsResumedUploadRef.current)) return;
    const session = activeAssignmentSessionRef.current;
    if (
      !session ||
      session.confirmedStep === 'share' ||
      (session.confirmed.create && !session.confirmed.create.artifact)
    )
      return;
    void ensureAssignmentSourceAttached(recordingId, transcriptId);
  }, [
    assignmentSessionWritesAllowed,
    ensureAssignmentSourceAttached,
    source.recording?.recordingId,
    source.transcript?.transcriptId,
    source.transcriptStatus,
  ]);

  const prepareGeneration = useCallback(
    async (promptPackageId: string) => {
      const current = activeAssignmentSessionRef.current;
      if (!current || !assignmentSessionWritesAllowed()) return null;
      // A draft that is being replaced stays attached, with its prompt, until the new one is ready.
      if (!current.draftId && current.promptPackageId !== promptPackageId) {
        const saved = await saveAssignmentSessionProgress({
          promptPackageId,
          draftId: null,
          ...(linkedLessonId ? { lessonId: linkedLessonId } : {}),
          teacherNotes: teacherNotes.trim() || null,
          material,
        });
        if (sessionRefusalRef.current instanceof AssignmentGenerationInProgressApiError)
          throw sessionRefusalRef.current;
        if (saved?.promptPackageId !== promptPackageId) return null;
        assignmentSessionMilestoneRef.current.draftId = '';
      }
      if (activeAssignmentSessionRef.current?.id !== current.id) return null;
      writeResumeTargetToQuery({ sessionId: current.id });
      return current.id;
    },
    [
      assignmentSessionWritesAllowed,
      saveAssignmentSessionProgress,
      linkedLessonId,
      teacherNotes,
      material,
    ],
  );

  useEffect(() => {
    if (!authoring.generatingDraft || correctionModeRef.current) return;
    // Following a run may still have to save its draft, but nothing here is unsaved yet.
    assignmentSessionUserEditedRef.current = true;
    assignmentSessionPersistenceSuppressedRef.current = false;
  }, [authoring.generatingDraft]);

  useEffect(() => {
    const draftId = authoring.draft?.id ?? '';
    if (!draftId || assignmentSessionMilestoneRef.current.draftId === draftId) return;
    if (!assignmentSessionWritesAllowed()) return;
    // Deduplicate attempts only. Replaying a refused patch against a refreshed revision
    // could overwrite another tab's draft. Until the draft is attached, the server refuses a
    // replacement and a reload offers the draft.
    assignmentSessionMilestoneRef.current.draftId = draftId;
    void saveAssignmentSessionProgress({
      promptPackageId: authoring.draft?.promptPackageId,
      draftId,
      ...(linkedLessonId ? { lessonId: linkedLessonId } : {}),
      publishTarget: authoring.publishTarget,
      selectedTtsProvider: authoring.selectedTtsProvider,
      selectedTtsStrategy: authoring.selectedTtsStrategy,
      selectedTtsModel: authoring.selectedTtsModel || null,
      selectedPreset: authoring.selectedPreset || null,
    });
  }, [
    authoring.draft?.id,
    authoring.draft?.promptPackageId,
    authoring.publishTarget,
    authoring.selectedPreset,
    authoring.selectedTtsModel,
    authoring.selectedTtsProvider,
    authoring.selectedTtsStrategy,
    saveAssignmentSessionProgress,
    linkedLessonId,
    assignmentSessionWritesAllowed,
  ]);

  useEffect(() => {
    if (!authoring.promptPackage?.id && !authoring.draft?.id) {
      pendingSettingsRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();
      return;
    }

    const selectedGenerationProvider = isGenerationProvider(authoring.selectedGenerationProvider)
      ? authoring.selectedGenerationProvider
      : null;
    const normalizedTeacherNotes = teacherNotes.trim();
    const teacherNotesForPersistence =
      normalizedTeacherNotes === committedTeacherNotesRef.current
        ? normalizedTeacherNotes
        : committedTeacherNotesRef.current;
    const settingsKey = buildAssignmentSessionSettingsKey({
      teacherNotes: teacherNotesForPersistence || null,
      selectedGenerationProvider,
      selectedGenerationModel: authoring.selectedGenerationModel || null,
      publishTarget: authoring.publishTarget,
      selectedTtsProvider: authoring.selectedTtsProvider,
      selectedTtsStrategy: authoring.selectedTtsStrategy,
      selectedTtsModel: authoring.selectedTtsModel || null,
      selectedPreset: authoring.selectedPreset || null,
    });
    if (assignmentSessionSettingsRef.current === settingsKey) {
      pendingSettingsRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();
      return;
    }
    assignmentSessionSettingsRef.current = settingsKey;
    if (!assignmentSessionWritesAllowed()) {
      pendingSettingsRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();
      return;
    }
    if (assignmentSessionSettingsTimeoutRef.current) {
      clearTimeout(assignmentSessionSettingsTimeoutRef.current);
    }
    pendingSettingsRecoveryRef.current = {
      teacherNotes: committedTeacherNotesRef.current || null,
      selectedGenerationProvider,
      selectedGenerationModel: authoring.selectedGenerationModel || null,
      publishTarget: authoring.publishTarget,
      selectedTtsProvider: authoring.selectedTtsProvider,
      selectedTtsStrategy: authoring.selectedTtsStrategy,
      selectedTtsModel: authoring.selectedTtsModel || null,
      selectedPreset: authoring.selectedPreset || null,
    };
    refreshDebouncedRecoveryPendingState();
    assignmentSessionSettingsTimeoutRef.current = setTimeout(() => {
      void flushPendingSessionRecovery();
    }, 1500);

    return () => {
      if (assignmentSessionSettingsTimeoutRef.current) {
        clearTimeout(assignmentSessionSettingsTimeoutRef.current);
        assignmentSessionSettingsTimeoutRef.current = null;
      }
    };
  }, [
    authoring.draft?.id,
    authoring.promptPackage?.id,
    authoring.publishTarget,
    authoring.selectedGenerationModel,
    authoring.selectedGenerationProvider,
    authoring.selectedPreset,
    authoring.selectedTtsModel,
    authoring.selectedTtsProvider,
    authoring.selectedTtsStrategy,
    flushPendingSessionRecovery,
    refreshDebouncedRecoveryPendingState,
    teacherNotes,
    assignmentSessionWritesAllowed,
  ]);

  const advancedActions = useAdvancedActionsController({
    jobStatus,
    jobOptions,
    selectedTtsProvider: authoring.selectedTtsProvider,
    ttsProviders,
    ttsModelOptionsByProvider,
    elevenlabsStandardModelOptions,
    defaultPronunciationChunkProvider,
    applyJobStatusTransition: resume.applyJobStatusTransition,
    refreshResumeJobs: resume.loadResumeJobs,
  });
  const resumeLoadResumeJobs = resume.loadResumeJobs;
  const resumeSetSelectedResumeJobId = resume.setSelectedResumeJobId;
  useEffect(() => {
    return () => {
      if (assignmentSessionSettingsTimeoutRef.current) {
        clearTimeout(assignmentSessionSettingsTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    void loadPromptOptions();
    void loadJobOptions();
    void loadStudentOptions();
  }, [loadJobOptions, loadPromptOptions, loadStudentOptions]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a confirmed start asks for a fresh schedule.
  useEffect(() => {
    const studentId = source.selectedStudentId.trim();
    if (!studentId) {
      setScheduleSurface(null);
      setScheduleSurfaceError(null);
      return;
    }

    let active = true;
    setScheduleSurface(null);
    setScheduleSurfaceError(null);
    void getStudentScheduleBillingSurface(studentId)
      .then(async (surface) => {
        await reconcileTimezone(surface.lessonWindows.timezone);
        if (!active) return;
        setScheduleSurface(surface);
        setScheduleSurfaceError(null);
      })
      .catch((error) => {
        if (!active) return;
        const message =
          error instanceof Error ? error.message : 'Unable to load recent lesson suggestions.';
        setScheduleSurface(null);
        setScheduleSurfaceError(message);
      });

    return () => {
      active = false;
    };
  }, [source.selectedStudentId, timezone, reconcileTimezone, scheduleRefresh]);

  useEffect(() => {
    if (!jobStatus?.jobId || !isActivelyProcessingJobState(jobStatus.state)) return;
    const jobId = jobStatus.jobId;
    let active = true;
    let fallbackDelay = INITIAL_FALLBACK_POLL_MS;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let staleTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackStarted = false;
    let eventSource: EventSource | null = null;

    const clearFallbackTimer = () => {
      if (fallbackTimer) {
        clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
    };

    const clearStaleTimer = () => {
      if (staleTimer) {
        clearTimeout(staleTimer);
        staleTimer = null;
      }
    };

    const documentRef = globalThis.document;

    const stopMonitoring = () => {
      active = false;
      clearFallbackTimer();
      clearStaleTimer();
      eventSource?.close();
      documentRef?.removeEventListener('visibilitychange', handleVisibilityChange);
    };

    const applyStatusTransition = (refreshed: JobStatus) => {
      if (refreshed.jobId !== jobId) return false;
      if (!applyCurrentJobStatus(refreshed)) return false;
      const decision = getJobPollingDecision(refreshed.state);
      if (!decision.shouldContinuePolling) {
        if (decision.shouldRefreshResumeJobs) {
          void resumeLoadResumeJobs();
        }
        stopMonitoring();
        return false;
      }
      return true;
    };

    const scheduleFallbackPoll = (delayMs = fallbackDelay) => {
      if (!active) return;
      clearFallbackTimer();
      if (isFallbackPollingPaused()) return;
      fallbackTimer = setTimeout(() => {
        void pollFallback();
      }, delayMs);
    };

    const startFallbackPolling = () => {
      if (!active || fallbackStarted) return;
      fallbackStarted = true;
      clearStaleTimer();
      eventSource?.close();
      scheduleFallbackPoll(fallbackDelay);
    };

    const armSseStaleTimeout = () => {
      if (!active || fallbackStarted) return;
      clearStaleTimer();
      staleTimer = setTimeout(() => {
        startFallbackPolling();
      }, SSE_STALE_TIMEOUT_MS);
    };

    const pollFallback = async (scheduleNext = true) => {
      try {
        const refreshed = await getJobStatus(jobId);
        if (!active) return;
        const shouldContinue = applyStatusTransition(refreshed);
        if (shouldContinue && scheduleNext) {
          fallbackDelay = getNextFallbackPollingDelay(fallbackDelay);
          scheduleFallbackPoll(fallbackDelay);
        }
      } catch (error) {
        if (!active) return;
        const message = error instanceof Error ? error.message : 'Unable to refresh job status.';
        setAuthoringPublishError(message);
        if (scheduleNext) {
          fallbackDelay = getNextFallbackPollingDelay(fallbackDelay);
          scheduleFallbackPoll(fallbackDelay);
        }
      }
    };

    function handleVisibilityChange() {
      if (!active || !fallbackStarted) return;
      if (isFallbackPollingPaused()) {
        clearFallbackTimer();
        return;
      }
      scheduleFallbackPoll(0);
    }

    const applyJobEvent = (event: JobEvent) => {
      if (event.type !== 'job_created' && event.type !== 'job_state_changed') return;
      if (event.jobId !== jobId) return;
      if (!active) return;
      armSseStaleTimeout();
      const current = jobStatusRef.current;
      if (!current || current.jobId !== event.jobId) return;
      applyStatusTransition({
        ...current,
        state: event.state,
        error: event.payload?.error ?? current.error,
        finishedAt: event.payload?.finishedAt ?? current.finishedAt,
        htmlUrl: event.payload?.htmlUrl ?? current.htmlUrl,
        manifestPath: event.payload?.manifestPath ?? current.manifestPath,
        md: event.payload?.md ?? current.md,
        mdStorageUri: event.payload?.mdStorageUri ?? current.mdStorageUri,
        publishTarget: event.payload?.publishTarget ?? current.publishTarget,
        recordingId: event.payload?.recordingId ?? current.recordingId,
        transcriptId: event.payload?.transcriptId ?? current.transcriptId,
        ttsStrategy: event.payload?.ttsStrategy ?? current.ttsStrategy,
      });
    };

    documentRef?.addEventListener('visibilitychange', handleVisibilityChange);

    try {
      eventSource = subscribeToJobEvents(applyJobEvent, {
        jobIds: [jobId],
        onOpen: armSseStaleTimeout,
        onError: startFallbackPolling,
      });
      armSseStaleTimeout();
    } catch {
      startFallbackPolling();
    }

    return () => {
      stopMonitoring();
      documentRef?.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [
    applyCurrentJobStatus,
    jobStatus?.jobId,
    jobStatus?.state,
    resumeLoadResumeJobs,
    setAuthoringPublishError,
  ]);

  useEffect(() => {
    if (!jobStatus) return;
    resumeSetSelectedResumeJobId((current) => current || jobStatus.jobId);
    // The job failure message is derived from the displayed job, never copied into the editor.
    setAuthoringPublishError(null);
    if (jobStatus.state === 'succeeded') setAssignmentShareError(null);
  }, [jobStatus, resumeSetSelectedResumeJobId, setAuthoringPublishError]);

  const transcriptReady = source.transcriptReady;
  const learnerContextSourceKey =
    source.replacingAudio || source.uploading
      ? null
      : buildFirstProfileSourceAuthorityKey(
          activeAssignmentSession,
          activeAssignmentSession?.confirmed.source?.recordingId,
          activeAssignmentSession?.confirmed.source?.transcriptId,
        );
  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit retry restarts the authorized learner-context read.
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let refreshSequence = 0;
    let successfulRead = false;
    let preparing = false;
    setLearnerContext(null);
    setLearnerContextError(null);
    if (!learnerContextSourceKey || !activeAssignmentSession?.id) return;
    const sessionId = activeAssignmentSession.id;
    const refresh = async () => {
      const sequence = ++refreshSequence;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        const result = await fetchAssignmentLearnerContext(sessionId);
        if (!active || sequence !== refreshSequence || result.assignmentSessionId !== sessionId)
          return;
        successfulRead = true;
        preparing = result.state === 'preparing';
        setLearnerContext(result);
        setLearnerContextError(null);
        if (preparing) {
          timer = setTimeout(() => void refresh(), LEARNER_CONTEXT_POLL_MS);
        }
      } catch (error) {
        if (!active || sequence !== refreshSequence) return;
        setLearnerContextError(
          error instanceof Error ? error.message : 'Unable to load learner context.',
        );
        if (!successfulRead || preparing) {
          timer = setTimeout(() => void refresh(), LEARNER_CONTEXT_POLL_MS);
        }
      }
    };
    const onFocus = () => {
      if (active && document.visibilityState === 'visible') void refresh();
    };
    window.addEventListener('focus', onFocus);
    void refresh();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener('focus', onFocus);
    };
  }, [learnerContextSourceKey, activeAssignmentSession?.id, learnerContextRetry]);
  useEffect(() => {
    setLearnerContext(null);
    setLearnerContextError(null);
  }, []);

  const jobReady = Boolean(jobStatus?.jobId);
  const hasPublishedHandout =
    jobStatus?.state === 'succeeded' && Boolean(jobStatus.htmlUrl?.trim());
  const historicalReadOnly = Boolean(
    activeAssignmentSession?.historicalReadOnly ||
      (activeAssignmentSession?.confirmed.create &&
        !activeAssignmentSession.confirmed.create.artifact) ||
      (jobStatus && !jobStatus.assignmentArtifact) ||
      (authoring.draft && authoring.draft.format !== 'assignment_v1') ||
      (authoring.promptPackage &&
        authoring.promptPackage.requestEnvelope?.promptVersion !== 'assignment_v1'),
  );
  const completedReferenceMode =
    historicalReadOnly ||
    isCompletedAssignmentSession(activeAssignmentSession) ||
    isTranscriptOnlyCompleted(activeAssignmentSession);
  const noHomework = activeAssignmentSession?.homeworkIntent === 'none';
  const transcriptCompleted = isTranscriptOnlyCompleted(activeAssignmentSession);
  useEffect(() => {
    if (!transcriptCompleted || !activeAssignmentSession) return;
    const status = activeAssignmentSession.transcriptProcessing;
    if (!status || !Object.values(status).includes('pending')) return;
    let cancelled = false;
    const timeout = setInterval(() => {
      void fetchAssignmentSession(activeAssignmentSession.id)
        .then((latest) => {
          if (
            cancelled ||
            activeAssignmentSessionRef.current?.id !== activeAssignmentSession.id ||
            activeAssignmentSessionRef.current?.revision !== activeAssignmentSession.revision
          )
            return;
          if (!setActiveAssignmentSession(latest)) return;
          if (!isTranscriptOnlyCompleted(latest)) {
            setReviewedTranscript(null);
            finishAttemptRef.current = null;
            setActiveStep('source');
          }
        })
        .catch(() => {});
    }, LEARNER_CONTEXT_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timeout);
    };
  }, [activeAssignmentSession, transcriptCompleted, setActiveAssignmentSession]);
  const effectivePublicationParent = isValidAssignmentPublicationParent(
    activeAssignmentSession,
    jobStatus,
  )
    ? jobStatus
    : publicationParentJob;
  const validPublicationParent =
    !historicalReadOnly &&
    isValidAssignmentPublicationParent(activeAssignmentSession, effectivePublicationParent);
  const publicationRecoveryAvailable =
    !historicalReadOnly && canRetryAssignmentPublication(activeAssignmentSession, jobStatus);
  useEffect(() => {
    let cancelled = false;
    if (!completedReferenceMode || !activeAssignmentSession) {
      setPublicationParentJob(null);
      return () => {
        cancelled = true;
      };
    }
    if (isValidAssignmentPublicationParent(activeAssignmentSession, jobStatus)) {
      setPublicationParentJob(jobStatus);
      return () => {
        cancelled = true;
      };
    }
    setPublicationParentJob(null);
    if (!jobStatus?.sourceJobId) {
      return () => {
        cancelled = true;
      };
    }
    void (async () => {
      let parentId: string | null | undefined = jobStatus.sourceJobId;
      const visited = new Set<string>();
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        const parent = await getJobStatus(parentId).catch(() => null);
        if (!parent || cancelled) return;
        if (isValidAssignmentPublicationParent(activeAssignmentSession, parent)) {
          setPublicationParentJob(parent);
          return;
        }
        parentId = parent.sourceJobId;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeAssignmentSession, completedReferenceMode, jobStatus]);
  const savedUnpublishedChanges = hasSavedUnpublishedDraft(
    activeAssignmentSession?.confirmed.create,
    authoring.draft,
    authoring.draftDirty,
    jobStatus?.state === 'succeeded' ? jobStatus.assignmentArtifact : null,
  );
  correctionModeRef.current = correctionMode;
  const hasAssignmentContent = authoring.draftText.trim().length > 0;
  const hasStartedFlow =
    entryView === 'summary' ||
    source.recording !== null ||
    transcriptReady ||
    authoring.promptReady ||
    hasAssignmentContent ||
    jobReady;
  const studentNameById = useMemo(
    () => new Map(source.studentOptions.map((student) => [student.id, student.name])),
    [source.studentOptions],
  );
  const selectedStudentName = source.selectedStudent?.name?.trim() || null;
  useEffect(() => {
    document.title = selectedStudentName ? `${selectedStudentName} · ESL Pipeline` : 'ESL Pipeline';
    return () => {
      document.title = 'ESL Pipeline';
    };
  }, [selectedStudentName]);
  const resolvedEntrySummary = useMemo(() => {
    if (!entrySummary || entrySummary.learnerName !== 'Saved learner') return entrySummary;
    const learnerName = studentNameById.get(source.selectedStudentId);
    return learnerName ? { ...entrySummary, learnerName } : entrySummary;
  }, [entrySummary, source.selectedStudentId, studentNameById]);
  const resumeJobItems = useMemo(() => {
    return buildRecentAssignmentItems(
      resume.assignmentSessions,
      resume.resumeJobs,
      resume.selectedResumeJobId,
      studentNameById,
      timezone,
    );
  }, [
    resume.assignmentSessions,
    resume.resumeJobs,
    resume.selectedResumeJobId,
    studentNameById,
    timezone,
  ]);
  const resumeLineages = useMemo(
    () => buildRecentAssignmentLineages(resumeJobItems),
    [resumeJobItems],
  );
  useEffect(() => {
    if (
      entryView === 'resume' &&
      !resume.resumeLoading &&
      !resume.resumeError &&
      resumeJobItems.length === 0
    ) {
      setEntryView('choice');
    }
  }, [entryView, resume.resumeError, resume.resumeLoading, resumeJobItems.length]);
  const handleOpenRecentAssignment = useCallback(async () => {
    const selectedItem = resumeJobItems.find((item) => item.id === resume.selectedResumeJobId);
    const result = await resume.handleResumeSelectedJob();
    if (!result.ok) return;
    setEntrySummary({
      learnerName: selectedItem?.learnerName ?? 'Saved learner',
      state: result.state,
      origin: 'resume',
    });
    setEntryView('summary');
    setActiveStep(result.destination);
  }, [resume, resumeJobItems]);
  const publishUrl = jobStatus?.htmlUrl;
  const hasTeachingContext = Boolean(
    context.profilePreviewStatus === 'ready' || teacherNotes.trim() || authoring.promptReady,
  );
  const reviewReady =
    hasAssignmentContent &&
    (!authoring.draftPreviewGate.previewRequired || authoring.previewReadyForCurrentDraft);
  const assignmentWorkingArtifacts = useMemo(
    () => ({
      transcript: source.transcript
        ? {
            workingVersion: source.transcript.workingVersion,
            contentHash: source.transcript.contentHash,
          }
        : null,
      draft: authoring.draft
        ? {
            workingVersion: authoring.draft.workingVersion,
            contentHash: authoring.draft.contentHash,
          }
        : null,
    }),
    [authoring.draft, source.transcript],
  );
  const focusedWorkflowSteps = useMemo(() => {
    if (!activeAssignmentSession && jobReady) {
      return deriveHistoricalAssignmentOutputWorkflow();
    }
    const steps = openEarlierSteps(
      deriveAssignmentWorkflow(activeAssignmentSession, assignmentWorkingArtifacts),
      activeStep,
    );
    if (activeAssignmentSession?.homeworkIntent === 'none') {
      return steps.map((step) =>
        step.id === 'review' && reviewedTranscript && !transcriptCompleted
          ? { ...step, status: 'available' as const }
          : step,
      );
    }
    if (!completedReferenceMode || hasPublishedHandout) return steps;
    return steps.map((step) =>
      step.id === 'review' ? { ...step, status: 'available' as const } : step,
    );
  }, [
    activeAssignmentSession,
    activeStep,
    assignmentWorkingArtifacts,
    reviewedTranscript,
    transcriptCompleted,
    completedReferenceMode,
    hasPublishedHandout,
    jobReady,
  ]);
  const competingShare = Boolean(
    activeAssignmentSession?.confirmedStep === 'create' &&
      activeAssignmentSession.shareJobId &&
      activeAssignmentSession.shareJobId !== shareRequestRef.current,
  );
  const canReservePreview = useCallback(
    (session: AssignmentSession) =>
      authoring.canPublishWithPreview &&
      authoring.isPreviewFor(session.confirmed.create) &&
      canShareAssignment(session, assignmentWorkingArtifacts).allowed,
    [authoring, assignmentWorkingArtifacts],
  );
  const activeStepIndex = FOCUSED_STEP_ORDER.indexOf(activeStep);
  // Review opens on the student page itself. Sharing still requires that exact page to be shown.
  const previewOnReview =
    studioV2 &&
    activeStep === 'review' &&
    !noHomework &&
    !historicalReadOnly &&
    authoring.draftValid &&
    hasAssignmentContent &&
    !authoring.draftDirty &&
    !authoring.savingDraft &&
    !authoring.previewReadyForCurrentDraft &&
    !authoring.previewing &&
    !authoring.previewError;
  const previewDraft = authoring.previewDraft;
  useEffect(() => {
    if (previewOnReview) void previewDraft();
  }, [previewOnReview, previewDraft]);
  const [preparingHomework, setPreparingHomework] = useState(false);
  const [restoringVersion, setRestoringVersion] = useState(false);
  const authoringOperationBusy =
    preparingHomework ||
    openingGeneration ||
    restoringVersion ||
    authoring.promptLoading ||
    authoring.generatingDraft;
  // The page reopens the assignment when the run it follows ends.
  const followingGeneration = authoring.generatingDraft || openingGeneration;
  // A confirmed Context during an analysis means that the tutor chose not to wait for it.
  const learnerContextReady = Boolean(
    learnerContext &&
      (learnerContext.confirmationAvailable ||
        (learnerContext.state === 'preparing' && activeAssignmentSession?.confirmed.context)),
  );
  const commitTeacherNotes = useCallback(
    async (withoutAnalysis?: boolean) => {
      if (!learnerContext || (!learnerContextReady && !withoutAnalysis)) return null;
      const contextHydrationId = hydrationIdRef.current;
      const contextSessionId = activeAssignmentSessionRef.current?.id;
      const isCurrentContext = () =>
        hydrationIdRef.current === contextHydrationId &&
        activeAssignmentSessionRef.current?.id === contextSessionId;
      setMaterialAttempted(true);
      const materialErrors = assignmentMaterialErrors(material);
      if (Object.keys(materialErrors).length) {
        document
          .getElementById(
            materialErrors.sourceUrl ? 'assignment-material-url' : 'assignment-material-text',
          )
          ?.focus();
        return null;
      }
      setMaterialFetchEpoch((value) => value + 1);
      const normalizedTeacherNotes = teacherNotes.trim();
      const committedRecovery = {
        teacherNotes: normalizedTeacherNotes || null,
        material,
        ...durableProfileLineage,
      };
      const committedRecoveryKey = JSON.stringify(committedRecovery);
      if (assignmentContextRecoveryTimeoutRef.current) {
        clearTimeout(assignmentContextRecoveryTimeoutRef.current);
        assignmentContextRecoveryTimeoutRef.current = null;
      }
      // Confirmation persists this exact Context snapshot through the mutation queue.
      // An older debounce entry must not replay after Create and make recovery dirty again.
      pendingContextRecoveryRef.current = null;
      refreshDebouncedRecoveryPendingState();

      const saved = await saveAssignmentSessionProgress(committedRecovery);
      if (!saved || !isCurrentContext()) return null;
      if (refuseUnseenDraft(saved, authoring.draft?.id)) return null;

      const hadDownstream = Boolean(
        saved.confirmed.create || saved.promptPackageId || saved.draftId,
      );
      const confirmed = await confirmAssignmentStep((session) => ({
        step: 'context',
        expectedRevision: session.revision,
        teacherNotes: normalizedTeacherNotes || null,
        material,
        profileRevisionId: durableProfileLineage.selectedProfileRevisionId,
        profileRevisionHash: durableProfileLineage.selectedProfileRevisionHash,
        ...(withoutAnalysis ? { continueWithoutAnalysis: true as const } : {}),
      }));
      if (!confirmed || !isCurrentContext()) return null;
      if (
        JSON.stringify(materialRef.current) !== JSON.stringify(material) ||
        teacherNotesRef.current.trim() !== normalizedTeacherNotes
      )
        return null;
      const pendingAfterConfirmation = pendingContextRecoveryRef.current as {
        key: string;
        patch: UpdateAssignmentSessionRecoveryRequest['patch'];
      } | null;
      if (pendingAfterConfirmation?.key === committedRecoveryKey) {
        pendingContextRecoveryRef.current = null;
        refreshDebouncedRecoveryPendingState();
      }
      committedTeacherNotesRef.current = normalizedTeacherNotes;
      return hadDownstream ? 'invalidated' : 'committed';
    },
    [
      authoring.draft?.id,
      confirmAssignmentStep,
      learnerContext,
      learnerContextReady,
      durableProfileLineage,
      refreshDebouncedRecoveryPendingState,
      refuseUnseenDraft,
      saveAssignmentSessionProgress,
      teacherNotes,
      material,
    ],
  );
  // The assignment has a generation that this page did not follow to its end: the page was reloaded,
  // opened in another tab, or the attempt failed. Ask the server what can be opened without paying
  // again. A saved draft stays usable, so only an unfinished or set-aside version asks then.
  const { resumeGeneration } = authoring;
  const [hasSavedAlternative, setHasSavedAlternative] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const generation = activeAssignmentSession?.generation ?? null;
  const followsGeneration = Boolean(generation && generation.status !== 'set_aside');
  const draftDirtyRef = useRef(false);
  draftDirtyRef.current = authoring.draftDirty;
  const recoverySessionId =
    (activeAssignmentSession?.promptPackageId ||
      (activeAssignmentSession && isRunningGeneration(generation))) &&
    !completedReferenceMode &&
    (activeAssignmentSession.draftId || authoring.draftText.trim()
      ? generation && !(followsGeneration && authoring.draftDirty)
      : true) &&
    !authoringOperationBusy &&
    authoring.generationError?.next !== 'check'
      ? activeAssignmentSession.id
      : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new failure asks again.
  useEffect(() => {
    setHasSavedAlternative(false);
    if (!recoverySessionId) return;
    let current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const ask = (retriesLeft: number) =>
      void fetchGenerationRecovery(recoverySessionId).then(
        ({ runId, runPromptPackageId, draft }) => {
          if (!current) return;
          setHasSavedAlternative(Boolean(draft));
          // Empty after the lesson or context changed. An unsettled run is followed even then.
          const shownPackageId = authoring.promptPackage?.id;
          // Following a run that already failed shows why. A run that ended here is not followed again.
          const followed =
            runId ?? (followsGeneration && !authoring.generationError ? generation?.runId : null);
          if (!followed || rejoinedRunRef.current === followed) return;
          // Following locks the editor and then opens the saved version. Saving asks again.
          if (draftDirtyRef.current && activeAssignmentSessionRef.current?.draftId) return;
          // A refused attempt left its own prompt here. Reopen the one that the answer belongs to.
          if (
            shownPackageId &&
            shownPackageId !== activeAssignmentSessionRef.current?.promptPackageId
          ) {
            void openAssignmentSession(recoverySessionId);
            return;
          }
          const followedPackageId =
            runPromptPackageId ??
            (followed === generation?.runId ? generation.promptPackageId : shownPackageId);
          if (!followedPackageId) return;
          rejoinedRunRef.current = followed;
          void resumeGeneration(followed, followedPackageId);
        },
        // Generate stays safe without this answer: the server refuses to replace a saved result.
        () => {
          if (current && retriesLeft > 0) retry = setTimeout(() => ask(retriesLeft - 1), 3000);
        },
      );
    ask(3);
    return () => {
      current = false;
      clearTimeout(retry);
    };
  }, [
    recoverySessionId,
    generation?.runId,
    generation?.promptPackageId,
    generation?.status,
    resumeGeneration,
    openAssignmentSession,
    authoring.generationError,
  ]);
  const handleContinueWithoutAnalysis = useCallback(async () => {
    if (transcriptWorkflowBusy || authoringOperationBusy) return;
    if (await commitTeacherNotes(true)) setActiveStep('assignment');
  }, [authoringOperationBusy, commitTeacherNotes, transcriptWorkflowBusy]);
  const handleGenerateAssignment = useCallback(async () => {
    if (completedReferenceMode || authoringOperationBusy) return;
    if (authoring.generationError?.next === 'check') {
      await authoring.checkGeneration();
      return;
    }
    markAssignmentUserEdit();
    setPreparingHomework(true);
    sessionRefusalRef.current = null;
    try {
      const commitResult = await commitTeacherNotes();
      if (!commitResult) {
        if (sessionRefusalRef.current instanceof AssignmentGenerationInProgressApiError)
          authoring.failGeneration(sessionRefusalRef.current);
        else if (sessionRefusalRef.current instanceof AssignmentSessionConflictApiError)
          authoring.failGeneration({ code: 'generation_superseded' });
        else if (sessionRefusalRef.current)
          authoring.failGeneration({ code: 'assignment_not_saved' });
        return;
      }
      await authoring.generateAssignment({
        forceFreshPrompt: commitResult === 'invalidated',
        // Changed teaching context has already discarded the draft on the server.
        replacesDraft: Boolean(activeAssignmentSessionRef.current?.draftId),
        prepareGeneration,
      });
    } finally {
      setPreparingHomework(false);
    }
  }, [
    authoring,
    authoringOperationBusy,
    commitTeacherNotes,
    completedReferenceMode,
    markAssignmentUserEdit,
    prepareGeneration,
  ]);
  const confirmedContext = activeAssignmentSession?.confirmed.context;
  // Confirming a newer profile discards the draft. A profile can change by itself, for example when
  // a slow lesson analysis ends, so with a draft only the tutor's own edits count here. Generating
  // again takes the newer profile.
  const notesNeedConfirmation =
    !confirmedContext ||
    teacherNotes.trim() !== (confirmedContext.teacherNotes ?? '').trim() ||
    JSON.stringify(effectiveAssignmentMaterial(material)) !==
      JSON.stringify(confirmedContext.material ?? emptyAssignmentMaterial());
  const contextNeedsConfirmation =
    notesNeedConfirmation ||
    (!activeAssignmentSession?.draftId &&
      (context.selectedProfileRevisionId !== confirmedContext.profileRevisionId ||
        context.selectedProfileRevisionHash !== confirmedContext.profileRevisionHash));
  const handleFocusedStepRequest = useCallback(
    async (requestedStep: AssignmentStepId) => {
      if (
        transcriptWorkflowBusy ||
        (noHomework && (requestedStep === 'context' || requestedStep === 'assignment'))
      )
        return;
      if (authoringOperationBusy && requestedStep !== 'student') return;
      if (completedReferenceMode && !correctionMode) {
        setActiveStep(requestedStep);
        return;
      }
      const requested = focusedWorkflowSteps.find((step) => step.id === requestedStep);
      const activeStepHasLocalDirtyWork =
        (activeStep === 'source' && source.transcriptDirty) ||
        (activeStep === 'context' && contextNeedsConfirmation) ||
        (activeStep === 'assignment' && authoring.draftDirty && !correctionMode);
      if (
        FOCUSED_STEP_ORDER.indexOf(requestedStep) > activeStepIndex &&
        (requested?.status === 'locked' || activeStepHasLocalDirtyWork)
      ) {
        return;
      }
      setActiveStep(requestedStep);
    },
    [
      noHomework,
      transcriptWorkflowBusy,
      activeStep,
      activeStepIndex,
      authoring.draftDirty,
      authoringOperationBusy,
      completedReferenceMode,
      contextNeedsConfirmation,
      correctionMode,
      focusedWorkflowSteps,
      source.transcriptDirty,
    ],
  );
  const handleFocusedBack = useCallback(() => {
    if (transcriptWorkflowBusy || authoringOperationBusy || (!activeAssignmentSession && jobReady))
      return;
    if (noHomework && activeStep === 'review') {
      setActiveStep('source');
      return;
    }
    setActiveStep(FOCUSED_STEP_ORDER[Math.max(0, activeStepIndex - 1)] ?? 'student');
  }, [
    noHomework,
    activeStep,
    transcriptWorkflowBusy,
    activeAssignmentSession,
    activeStepIndex,
    authoringOperationBusy,
    jobReady,
  ]);
  const handleFocusedContinue = useCallback(async () => {
    if (transcriptWorkflowBusy || authoringOperationBusy) return;
    if (completedReferenceMode) return;
    if (activeStep === 'source') {
      setTranscriptWorkflowBusy(true);
      try {
        const recordingId = source.recording?.recordingId;
        const requiresSpeakerMapping = mixedSpeakerRoles.length > 0;
        if (requiresSpeakerMapping && mixedSpeakerRoles.some((item) => !item.role)) return;
        const speakerRoleMapping = requiresSpeakerMapping
          ? {
              roles: mixedSpeakerRoles.map((item) => ({
                speaker: item.speaker,
                role: item.role as 'teacher' | 'student',
              })),
            }
          : undefined;
        const transcript =
          source.transcriptDirty || speakerRoleMapping
            ? await source.handleSaveTranscript(speakerRoleMapping)
            : source.transcript;
        if (!recordingId || !transcript?.transcriptId || !transcript.workingVersion) return;
        if (!(await ensureAssignmentSourceAttached(recordingId, transcript.transcriptId))) return;
        const recovered = await saveAssignmentSessionProgress({ lessonId: linkedLessonId || null });
        if (
          !recovered ||
          recovered.recordingId !== recordingId ||
          recovered.transcriptId !== transcript.transcriptId
        ) {
          return;
        }
        if (recovered.homeworkIntent === 'none') {
          if (!source.isCurrentTranscriptSaved(transcript)) return;
          setReviewedTranscript({
            request: {
              expectedRevision: recovered.revision,
              lessonId: recovered.lessonId,
              recordingId,
              transcriptId: transcript.transcriptId,
              transcriptWorkingVersion: transcript.workingVersion,
              transcriptHash: transcript.contentHash,
            },
            text: transcript.text ?? '',
          });
          finishAttemptRef.current = null;
          setAssignmentConfirmationError(null);
          setActiveStep('review');
          return;
        }
        const confirmed = await confirmAssignmentStep((session) => ({
          step: 'source',
          expectedRevision: session.revision,
          lessonId: linkedLessonId || null,
          recordingId,
          transcriptId: transcript.transcriptId,
          transcriptWorkingVersion: transcript.workingVersion,
        }));
        if (!confirmed) return;
        source.cancelAudioReplacement();
        setActiveStep('context');
        return;
      } finally {
        setTranscriptWorkflowBusy(false);
      }
    }
    if (activeStep === 'context') {
      const keepsDraft = activeAssignmentSession?.draftId && !contextNeedsConfirmation;
      if (!keepsDraft && !(await commitTeacherNotes())) return;
      setActiveStep('assignment');
      return;
    }
    if (activeStep === 'assignment') {
      if (!authoring.draftValid || authoring.draftRecoveryConflict) return;
      const promptPackageId = authoring.promptPackage?.id;
      const draft = await authoring.flushDraftAutosave();
      if (!promptPackageId || !draft?.id || !draft.workingVersion) return;
      if (refuseUnseenDraft(activeAssignmentSessionRef.current, draft.id)) return;
      const confirmedContext = activeAssignmentSessionRef.current?.confirmed.context;
      const recovered = await saveAssignmentSessionProgress({
        ...(confirmedContext
          ? {
              teacherNotes: confirmedContext.teacherNotes,
              selectedProfileRevisionId: confirmedContext.profileRevisionId,
              selectedProfileRevisionHash: confirmedContext.profileRevisionHash,
            }
          : {}),
        promptPackageId,
        draftId: draft.id,
        publishTarget: authoring.publishTarget,
        selectedTtsProvider: authoring.selectedTtsProvider,
        selectedTtsStrategy: authoring.selectedTtsStrategy,
        selectedTtsModel: authoring.selectedTtsModel || null,
        selectedPreset: authoring.selectedPreset || null,
      });
      if (!recovered) return;
      if (!authoring.isCurrentDraftSaved(draft)) return;
      const confirmed = await confirmAssignmentStep((session) => {
        if (!authoring.isCurrentDraftSaved(draft))
          throw new Error('Save the current assignment before confirmation.');
        return {
          step: 'create',
          expectedRevision: session.revision,
          promptPackageId,
          draftId: draft.id,
          draftWorkingVersion: draft.workingVersion,
        };
      });
      if (!confirmed) return;
      setAssignmentShareError(null);
      setActiveStep('review');
      return;
    }
    setActiveStep(
      FOCUSED_STEP_ORDER[Math.min(FOCUSED_STEP_ORDER.length - 1, activeStepIndex + 1)] ?? 'review',
    );
  }, [
    activeStep,
    activeStepIndex,
    transcriptWorkflowBusy,
    authoring,
    authoringOperationBusy,
    activeAssignmentSession?.draftId,
    commitTeacherNotes,
    completedReferenceMode,
    confirmAssignmentStep,
    contextNeedsConfirmation,
    ensureAssignmentSourceAttached,
    linkedLessonId,
    refuseUnseenDraft,
    saveAssignmentSessionProgress,
    source,
    mixedSpeakerRoles,
  ]);

  const handleHomeworkIntentChange = useCallback(
    async (checked: boolean) => {
      if (transcriptWorkflowBusy || assignmentSaveStateRef.current === 'ambiguous') return;
      setTranscriptWorkflowBusy(true);
      try {
        if (!(await flushPendingSessionRecovery())) return;
        const saved = await saveAssignmentSessionProgress({
          homeworkIntent: checked ? 'none' : 'create',
        });
        if (!saved) return;
        setReviewedTranscript(null);
        finishAttemptRef.current = null;
        setActiveStep('source');
      } finally {
        setTranscriptWorkflowBusy(false);
      }
    },
    [flushPendingSessionRecovery, saveAssignmentSessionProgress, transcriptWorkflowBusy],
  );

  const handleFinishTranscript = useCallback(async () => {
    const current = activeAssignmentSessionRef.current;
    if (!current || !reviewedTranscript || transcriptWorkflowBusy) return;
    setTranscriptWorkflowBusy(true);
    setAssignmentSaveState('saving');
    setAssignmentConfirmationError(null);
    const request = finishAttemptRef.current ?? reviewedTranscript.request;
    finishAttemptRef.current = request;
    try {
      if (!(await flushPendingSessionRecovery())) return;
      await assignmentSessionMutationQueueRef.current.catch(() => null);
      const response = await finishTranscriptAssignmentSession(current.id, request);
      if (!setActiveAssignmentSession(response.session)) return;
      setAssignmentSaveState('saved');
      setActiveStep('review');
      if (response.session.studentId) {
        void getStudentScheduleBillingSurface(response.session.studentId)
          .then(async (surface) => {
            await reconcileTimezone(surface.lessonWindows.timezone);
            if (activeAssignmentSessionRef.current?.studentId === surface.studentId)
              setScheduleSurface(surface);
          })
          .catch(() => {});
      }
    } catch (error) {
      const latest =
        error instanceof AssignmentSessionConflictApiError
          ? error.latestSession
          : await fetchAssignmentSession(current.id).catch(() => null);
      if (latest && !setActiveAssignmentSession(latest)) return;
      if (latest && isTranscriptFinishApplied(latest, request)) {
        setAssignmentSaveState('saved');
      } else if (
        latest &&
        latest.homeworkIntent === 'none' &&
        !latest.transcriptCompletedAt &&
        latest.revision === request.expectedRevision &&
        latest.lessonId === request.lessonId &&
        latest.recordingId === request.recordingId &&
        latest.transcriptId === request.transcriptId &&
        !(error instanceof ArtifactWorkingConflictApiError) &&
        !(error instanceof AssignmentSpeakerRoleMappingRequiredApiError) &&
        !(error instanceof AssignmentSessionConflictApiError)
      ) {
        setAssignmentSaveState('error');
        setAssignmentConfirmationError(
          `Could not finish this transcript: ${error instanceof Error ? error.message : 'Try again.'}`,
        );
      } else if (latest) {
        setAssignmentSaveState('conflict');
        setAssignmentConfirmationError(
          'The lesson changed. Review the current transcript before finishing.',
        );
        if (!isTranscriptOnlyCompleted(latest)) {
          setReviewedTranscript(null);
          finishAttemptRef.current = null;
          await refreshTranscriptPreservingLocal();
          const destination = deriveResumeDestination(latest);
          setActiveStep(typeof destination === 'string' ? destination : 'review');
        }
      } else {
        setAssignmentSaveState('ambiguous');
        setAssignmentConfirmationError(
          'The finish outcome could not be checked. Retry to check the same operation.',
        );
      }
    } finally {
      setTranscriptWorkflowBusy(false);
    }
  }, [
    flushPendingSessionRecovery,
    refreshTranscriptPreservingLocal,
    reviewedTranscript,
    setActiveAssignmentSession,
    transcriptWorkflowBusy,
  ]);

  const handleStartHomework = useCallback(async () => {
    const current = activeAssignmentSessionRef.current;
    if (!current || !isTranscriptOnlyCompleted(current) || transcriptWorkflowBusy) return;
    const request = { expectedRevision: current.revision };
    setTranscriptWorkflowBusy(true);
    setAssignmentSaveState('saving');
    setAssignmentConfirmationError(null);
    try {
      const response = await startHomeworkAssignmentSession(current.id, request);
      if (!setActiveAssignmentSession(response.session)) return;
      setReviewedTranscript(null);
      finishAttemptRef.current = null;
      setAssignmentSaveState('saved');
      setActiveStep('context');
    } catch (error) {
      if (error instanceof AssignmentLessonAlreadyActiveApiError) {
        // The finished transcript is unchanged. Homework continues in the other assignment.
        setLessonAlreadyActive({ during: 'homework', session: error.activeSession });
        setAssignmentSaveState('saved');
        return;
      }
      const latest =
        error instanceof AssignmentSessionConflictApiError
          ? error.latestSession
          : await fetchAssignmentSession(current.id).catch(() => null);
      if (latest) {
        if (!setActiveAssignmentSession(latest)) return;
        setAssignmentSaveState('saved');
        if (latest.homeworkIntent === 'create') {
          const reopened = await openAssignmentSession(latest.id);
          if (reopened.ok) setActiveStep(reopened.destination);
        } else {
          setAssignmentConfirmationError(
            'The lesson changed. Review its current result before creating homework.',
          );
        }
      } else {
        setAssignmentSaveState('ambiguous');
        setAssignmentConfirmationError(
          'The homework transition could not be checked. Reopen this lesson to reconcile its current state.',
        );
      }
    } finally {
      setTranscriptWorkflowBusy(false);
    }
  }, [openAssignmentSession, setActiveAssignmentSession, transcriptWorkflowBusy]);

  const applyJobStatusTransition = resume.applyJobStatusTransition;
  const loadCompletedShareJob = useCallback(
    async (session: AssignmentSession, jobId = session.shareJobId) => {
      if (!jobId) return;
      const hydration = hydrationIdRef.current;
      const stillCurrent = () =>
        hydration === hydrationIdRef.current &&
        activeAssignmentSessionRef.current?.id === session.id &&
        activeAssignmentSessionRef.current.shareJobId === session.shareJobId &&
        (jobStatusRef.current?.jobId ?? session.shareJobId) === jobId;
      setAssignmentSaveState('saved');
      setAssignmentRecoveryError(null);
      setAssignmentShareError(null);
      try {
        const job = await getJobStatusWithRecoveryRetry(jobId);
        if (stillCurrent() && job.jobId === jobId) applyJobStatusTransition(job);
      } catch {
        if (stillCurrent() && jobStatusRef.current?.state !== 'succeeded')
          setAssignmentShareError('Share was accepted. Publication status is unavailable.');
      }
    },
    [applyJobStatusTransition],
  );

  const handleShareAssignment = useCallback(async () => {
    if (!authoring.draftValid) return;
    const initialSession = activeAssignmentSessionRef.current;
    if (!initialSession || initialSession.confirmedStep !== 'create') return;
    if (
      initialSession.shareJobId === jobStatusRef.current?.jobId &&
      isTerminalAssignmentShareFailure(jobStatusRef.current)
    )
      return;
    if (initialSession.shareJobId && initialSession.shareJobId !== shareRequestRef.current) return;
    const shareHydration = hydrationIdRef.current;
    const isCurrentShare = () =>
      shareHydration === hydrationIdRef.current &&
      activeAssignmentSessionRef.current?.id === initialSession.id;
    if (shareReconciliationInFlightRef.current) return;
    shareReconciliationInFlightRef.current = true;
    setSharingAssignment(true);
    setAssignmentShareError(null);
    setAssignmentSaveState('saving');
    const requestId = shareRequestRef.current ?? globalThis.crypto.randomUUID();
    shareRequestRef.current = requestId;
    const returnToDirtyRecovery = (
      session: AssignmentSession,
      draft = assignmentWorkingArtifacts.draft,
    ): boolean => {
      const artifacts = { ...assignmentWorkingArtifacts, draft };
      const decision = canShareAssignment(session, artifacts);
      if (decision.allowed) return false;
      const dirtyStep = findResumeStep(session, artifacts);
      setAssignmentShareError(`Sharing paused. ${decision.reason}`);
      setAssignmentRecoveryNotice(
        `Review and confirm ${dirtyStep === 'source' ? 'Lesson source' : dirtyStep === 'context' ? 'Teaching context' : 'Create'} before sharing.`,
      );
      setAssignmentSaveState('saved');
      if (dirtyStep) setActiveStep(dirtyStep);
      return true;
    };
    const recoverDraft = async (session: AssignmentSession): Promise<boolean> => {
      // Draft saves are independent of session revisions. Check both the original
      // preview and the working copy in case another editor also confirmed it.
      const draft =
        session.confirmedStep === 'create' && session.draftId === authoring.draft?.id
          ? await authoring.refreshDraftPreservingLocal({ forcePreserveLocal: true })
          : undefined;
      if (!isCurrentShare() || activeAssignmentSessionRef.current?.revision !== session.revision)
        return true;
      if (
        returnToDirtyRecovery(session) ||
        (draft !== undefined && returnToDirtyRecovery(session, draft))
      )
        return true;
      if (canReservePreview(session)) return false;
      setAssignmentSaveState('saved');
      setAssignmentShareError(
        session.draftId === authoring.draft?.id
          ? 'Preview the confirmed draft again before sharing.'
          : 'The confirmed draft changed. Reopen the assignment to review it before sharing.',
      );
      return true;
    };
    const submit = async (session: AssignmentSession) => {
      const response = await shareAssignmentSession(session.id, {
        expectedRevision: session.revision,
        requestId,
      });
      if (!isCurrentShare() || !setActiveAssignmentSession(response.session)) return;
      applyJobStatusTransition(response.job);
      setAssignmentRecoveryError(null);
      setAssignmentShareError(null);
      setAssignmentSaveState(
        isTerminalAssignmentShareFailure(jobStatusRef.current) ? 'error' : 'saved',
      );
      await resumeLoadResumeJobs();
    };
    // A reservation freezes settings before the server even compares revisions.
    // A failed settings drain and a lost Share response therefore need the same read.
    const reconcileShare = async (error?: unknown) => {
      if (!isCurrentShare()) return;
      const current = activeAssignmentSessionRef.current;
      const observed =
        !error && current?.shareJobId
          ? current
          : error instanceof AssignmentSessionConflictApiError
            ? error.latestSession
            : await fetchAssignmentSession(initialSession.id).catch(() => null);
      if (!isCurrentShare()) return;
      if (observed) setActiveAssignmentSession(observed);
      // Focus can see the reservation while this lookup is in flight. Its automatic
      // resume is blocked by this operation, so finish from the winning snapshot.
      const newest = activeAssignmentSessionRef.current;
      if (newest !== observed && newest?.confirmedStep === 'share') return;
      const latest = observed || newest?.shareJobId ? newest : null;
      if (!latest?.shareJobId) {
        if (!error) return; // Keep the settings error when no reservation explains it.
        if (latest && (await recoverDraft(latest))) return;
        const message = error instanceof Error ? error.message : 'Unable to share this assignment.';
        setAssignmentShareError(message);
        setAssignmentSaveState(
          error instanceof AssignmentSessionConflictApiError
            ? 'conflict'
            : latest
              ? 'error'
              : 'ambiguous',
        );
        return;
      }
      setAssignmentRecoveryError(null);
      if (latest.confirmedStep === 'share') {
        await loadCompletedShareJob(latest);
        if (isCurrentShare()) await resumeLoadResumeJobs();
        return;
      }
      if (latest.shareJobId !== requestId) {
        setAssignmentSaveState('saved');
        return;
      }
      try {
        await submit(latest);
      } catch (replayError) {
        // The replay itself may have completed. Check once without another POST.
        const checked = await fetchAssignmentSession(latest.id).catch(() => null);
        if (!isCurrentShare() || (checked && !setActiveAssignmentSession(checked))) return;
        if (checked?.confirmedStep === 'share') {
          await loadCompletedShareJob(checked);
          if (isCurrentShare()) await resumeLoadResumeJobs();
          return;
        }
        if (!checked && activeAssignmentSessionRef.current !== latest) return;
        setAssignmentShareError(
          replayError instanceof Error
            ? replayError.message
            : 'Unable to confirm whether sharing completed.',
        );
        setAssignmentSaveState('ambiguous');
      }
    };
    try {
      if (!initialSession.shareJobId && !(await flushPendingSessionRecovery())) {
        await reconcileShare();
        return;
      }
      const current = activeAssignmentSessionRef.current;
      if (!isCurrentShare() || current?.confirmedStep !== 'create') return;
      if (current.shareJobId && current.shareJobId !== requestId) {
        setAssignmentSaveState('saved');
        return;
      }
      if (!current.shareJobId && !canReservePreview(current)) {
        await recoverDraft(current);
        return;
      }
      const recovered = current.shareJobId
        ? current
        : await saveAssignmentSessionProgress({
            publishTarget: authoring.publishTarget,
            selectedTtsProvider: authoring.selectedTtsProvider,
            selectedTtsStrategy: authoring.selectedTtsStrategy,
            selectedTtsModel: authoring.selectedTtsModel || null,
            selectedPreset: authoring.selectedPreset || null,
          });
      if (!isCurrentShare()) return;
      if (!recovered || activeAssignmentSessionRef.current?.revision !== recovered.revision) {
        await reconcileShare();
        return;
      }
      // Settings can rebase on another confirmation. Reserve only the exact draft
      // that produced the visible preview, using the revision from that same session.
      if (recovered.shareJobId && recovered.shareJobId !== requestId) return;
      if (!recovered.shareJobId && !canReservePreview(recovered)) {
        await recoverDraft(recovered);
        return;
      }
      if (!authoring.isCurrentDraftSaved(authoring.draft)) return;
      await submit(recovered);
    } catch (error) {
      await reconcileShare(error);
    } finally {
      shareReconciliationInFlightRef.current = false;
      setSharingAssignment(false);
    }
  }, [
    assignmentWorkingArtifacts,
    authoring,
    canReservePreview,
    flushPendingSessionRecovery,
    applyJobStatusTransition,
    loadCompletedShareJob,
    resumeLoadResumeJobs,
    saveAssignmentSessionProgress,
    setActiveAssignmentSession,
  ]);

  useEffect(() => {
    if (
      activeAssignmentSession?.confirmedStep !== 'create' ||
      !activeAssignmentSession.shareJobId ||
      activeAssignmentSession.shareJobId !== shareRequestRef.current ||
      autoResumedShareSessionRef.current === activeAssignmentSession.id
    ) {
      return;
    }
    autoResumedShareSessionRef.current = activeAssignmentSession.id;
    void handleShareAssignment();
  }, [
    activeAssignmentSession?.confirmedStep,
    activeAssignmentSession?.id,
    activeAssignmentSession?.shareJobId,
    handleShareAssignment,
  ]);
  const continueDisabled =
    transcriptWorkflowBusy ||
    authoringOperationBusy ||
    (activeStep === 'student'
      ? !hasStartedFlow || !source.selectedStudentId
      : activeStep === 'source'
        ? source.uploading ||
          !transcriptReady ||
          (mixedSpeakerRoles.length > 0 && mixedSpeakerRoles.some((item) => !item.role))
        : activeStep === 'context'
          ? !learnerContextReady
          : activeStep === 'assignment'
            ? !hasAssignmentContent || !authoring.draftValid || authoring.draftRecoveryConflict
            : false);
  const guardAssignmentExit = shouldGuardAssignmentExit({
    recovery:
      source.transcriptDirty ||
      authoring.draftDirty ||
      source.transcriptRecoveryConflict ||
      authoring.draftRecoveryConflict ||
      assignmentDebouncedRecoveryPending ||
      assignmentSaveState === 'saving'
        ? 'pending'
        : assignmentSaveState === 'error'
          ? 'failed'
          : 'saved',
    mutation: assignmentSaveState === 'ambiguous' ? 'ambiguous' : 'settled',
  });
  const sourceTranscriptDirty = source.transcriptDirty;
  const historySession =
    activeStep === 'assignment' &&
    !completedReferenceMode &&
    !noHomework &&
    activeAssignmentSession?.studentId === source.selectedStudentId &&
    !activeAssignmentSession?.shareJobId
      ? activeAssignmentSession
      : null;
  // History appears once the assignment has a version. A version is never taken away, so the answer
  // is remembered and the button stays while a changed context or a refresh empties Create.
  const [versionedSessionId, setVersionedSessionId] = useState<string | null>(null);
  const historyAvailable = Boolean(
    historySession &&
      (historySession.draftId || hasSavedAlternative || versionedSessionId === historySession.id),
  );
  const historyUnknownSessionId =
    historySession && versionedSessionId !== historySession.id ? historySession.id : null;
  const historyDraftId = historySession?.draftId;
  const historyRevision = historySession?.revision;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed assignment asks again.
  useEffect(() => {
    if (!historyUnknownSessionId) return;
    if (historyDraftId) {
      setVersionedSessionId(historyUnknownSessionId);
      return;
    }
    let current = true;
    const remember = () => {
      if (current) setVersionedSessionId(historyUnknownSessionId);
    };
    // After a failed check the button is offered, because the dialog can try again.
    void fetchDraftVersions(historyUnknownSessionId).then(({ versions }) => {
      if (versions.length) remember();
    }, remember);
    return () => {
      current = false;
    };
  }, [historyUnknownSessionId, historyDraftId, historyRevision, generation?.status]);
  // A focus refresh or a finishing generation can replace the work behind the dialog.
  // Discard the preview and its consent whenever that happens.
  const historyKey =
    historySession &&
    JSON.stringify([
      historySession.id,
      historySession.revision,
      historySession.draftId,
      authoring.draft?.id,
      authoring.draft?.workingVersion,
      source.recording?.recordingId,
      source.transcript?.transcriptId,
      source.transcript?.workingVersion,
    ]);
  useEffect(() => {
    if (!historySession) setHistoryOpen(false);
  }, [historySession]);
  const restoreBlocked =
    authoringOperationBusy ||
    isRunningGeneration(generation) ||
    authoring.generationError?.next === 'check'
      ? 'Wait for generation to finish or check its status before restoring.'
      : authoring.draftRecoveryConflict ||
          source.transcriptRecoveryConflict ||
          isUnsafeAssignmentSaveState(assignmentSaveState)
        ? 'Resolve the save problem before restoring.'
        : guardAssignmentExit || authoring.savingDraft || transcriptWorkflowBusy
          ? 'Save pending changes before restoring.'
          : notesNeedConfirmation || !transcriptReady
            ? 'Confirm the source and teaching context before restoring.'
            : historySession?.draftId !== (authoring.draft?.id ?? null) ||
                (historyOpen && authoring.draft && !authoring.isCurrentDraftSaved(authoring.draft))
              ? 'Refresh to check the current saved draft before restoring.'
              : null;
  const saveTranscript = source.handleSaveTranscript;
  const draftDirty = authoring.draftDirty;
  const transcriptRecoveryConflict = source.transcriptRecoveryConflict;
  const draftRecoveryConflict = authoring.draftRecoveryConflict;
  const flushDraftAutosave = authoring.flushDraftAutosave;
  const savingDraft = authoring.savingDraft;
  const refreshSelectedProfile = context.refreshSelectedProfile;

  const enterCorrectionMode = useCallback(() => {
    if (!completedReferenceMode || !validPublicationParent) return;
    correctionModeRef.current = true;
    setCorrectionMode(true);
    setCorrectionError(null);
    setActiveStep('assignment');
  }, [completedReferenceMode, validPublicationParent]);

  const reviewCorrection = async () => {
    const saved = await authoring.flushDraftAutosave();
    if (authoring.isCurrentDraftSaved(saved ?? authoring.draft)) setActiveStep('review');
  };

  const handleRetryPublication = useCallback(async () => {
    const current = activeAssignmentSessionRef.current;
    const retryHydration = hydrationIdRef.current;
    if (
      !current ||
      historicalReadOnly ||
      !canRetryAssignmentPublication(current, jobStatus) ||
      shareReconciliationInFlightRef.current
    ) {
      return;
    }
    shareReconciliationInFlightRef.current = true;
    setSharingAssignment(true);
    setAssignmentShareError(null);
    setAssignmentSaveState('saving');
    shareRequestRef.current = current.shareJobId;
    try {
      const response = await shareAssignmentSession(current.id, {
        expectedRevision: current.revision,
        requestId: current.shareJobId!,
      });
      if (
        retryHydration !== hydrationIdRef.current ||
        !setActiveAssignmentSession(response.session)
      )
        return;
      resume.applyJobStatusTransition(response.job);
      setAssignmentSaveState(
        isTerminalAssignmentShareFailure(jobStatusRef.current) ? 'error' : 'saved',
      );
      await resume.loadResumeJobs();
    } catch (error) {
      const latest = await fetchAssignmentSession(current.id).catch(() => null);
      if (
        retryHydration !== hydrationIdRef.current ||
        (latest && !setActiveAssignmentSession(latest))
      )
        return;
      const latestJob = latest?.shareJobId
        ? await getJobStatusWithRecoveryRetry(latest.shareJobId).catch(() => null)
        : null;
      if (
        retryHydration !== hydrationIdRef.current ||
        activeAssignmentSessionRef.current?.id !== current.id ||
        activeAssignmentSessionRef.current.shareJobId !== current.shareJobId
      )
        return;
      if (latestJob) resume.applyJobStatusTransition(latestJob);
      // Recovery reads can trail a live success or an intentional switch to a child.
      const displayed = jobStatusRef.current;
      if (
        displayed &&
        (displayed.jobId !== current.shareJobId ||
          displayed.state === 'succeeded' ||
          isActivelyProcessingJobState(displayed.state))
      ) {
        setAssignmentSaveState('saved');
        return;
      }
      setAssignmentShareError(
        isTerminalAssignmentShareFailure(displayed)
          ? null
          : error instanceof Error
            ? error.message
            : 'Unable to retry publication.',
      );
      setAssignmentSaveState(
        isTerminalAssignmentShareFailure(displayed) ? 'error' : latestJob ? 'saved' : 'ambiguous',
      );
    } finally {
      shareReconciliationInFlightRef.current = false;
      setSharingAssignment(false);
    }
  }, [jobStatus, resume, setActiveAssignmentSession, historicalReadOnly]);

  const exitCorrectionMode = useCallback(() => {
    correctionModeRef.current = false;
    setCorrectionMode(false);
    setCorrectionError(null);
    setActiveStep('review');
  }, []);

  const handlePublishCorrection = useCallback(async () => {
    if (
      !completedReferenceMode ||
      !validPublicationParent ||
      !correctionMode ||
      !effectivePublicationParent?.jobId
    )
      return;
    if (correctionReconciliationRef.current) return;
    correctionReconciliationRef.current = true;
    setCorrectionPublishing(true);
    setCorrectionError(null);

    try {
      if (!authoring.draftValid)
        throw new Error(
          authoring.assignmentValidationError ?? 'Fix the assignment fields before correction.',
        );
      let payload = correctionPayloadRef.current;
      if (!payload) {
        if (authoring.draftRecoveryConflict) {
          throw new Error('Resolve the saved draft conflict before publishing the correction.');
        }
        const saved = await authoring.flushDraftAutosave();
        if (!authoring.isCurrentDraftValid())
          throw new Error('Fix the assignment fields before correction.');
        if (authoring.draftDirty && !saved)
          throw new Error('Save the valid assignment before correction.');
        const draft = saved ?? authoring.draft;
        if (!authoring.isCurrentDraftSaved(draft))
          throw new Error('Save the current assignment before correction.');
        payload = buildAssignmentCorrectionRequest({
          requestId: correctionRequestRef.current ?? globalThis.crypto.randomUUID(),
          draft,
          confirmedCreate: activeAssignmentSession?.confirmed.create,
        });
        if (!payload) {
          throw new Error('Save the current draft before publishing the correction.');
        }
        correctionRequestRef.current = payload.requestId;
        correctionPayloadRef.current = payload;
      }

      const response = await publishAssignmentCorrection(effectivePublicationParent.jobId, payload);
      if (!resume.applyJobStatusTransition(response.job, jobStatus?.jobId)) return;
      setCorrectionMode(false);
      correctionModeRef.current = false;
      correctionPayloadRef.current = null;
      correctionRequestRef.current = null;
      setCorrectionError(null);
      await resume.loadResumeJobs();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'Unable to publish the corrected version. Try again.';
      if (message.includes('assignment_correction_draft_conflict')) {
        correctionPayloadRef.current = null;
        correctionRequestRef.current = null;
        await authoring.refreshDraftPreservingLocal({ forcePreserveLocal: true });
      } else if (message.includes('assignment_correction_request_conflict')) {
        correctionPayloadRef.current = null;
        correctionRequestRef.current = null;
      }
      setCorrectionError(message);
    } finally {
      correctionReconciliationRef.current = false;
      setCorrectionPublishing(false);
    }
  }, [
    activeAssignmentSession?.confirmed.create,
    authoring,
    completedReferenceMode,
    correctionMode,
    effectivePublicationParent?.jobId,
    jobStatus?.jobId,
    resume,
    validPublicationParent,
  ]);

  useEffect(() => {
    if (!guardAssignmentExit) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    globalThis.addEventListener('beforeunload', handleBeforeUnload);
    return () => globalThis.removeEventListener('beforeunload', handleBeforeUnload);
  }, [guardAssignmentExit]);

  const flushAssignmentRecoveryForNavigation = useCallback(async (): Promise<boolean> => {
    if (restoringVersion) return false;
    const saveState = assignmentSaveStateRef.current;
    if (
      studioV2 &&
      entryView !== 'summary' &&
      studentConfirmationRequestRef.current &&
      (saveState === 'saving' || isUnsafeAssignmentSaveState(saveState))
    ) {
      // Entry holds no local edits. Only the start's outcome is unsettled, so the tutor decides.
      return globalThis.confirm(
        activeAssignmentSessionRef.current
          ? 'The assignment is saved, but its lesson still needs review. Leave now? You can reopen it from Assignments.'
          : 'The assignment may already be saved. Leave now? Check Assignments before starting it again.',
      );
    }
    if (isUnsafeAssignmentSaveState(saveState)) {
      return false;
    }
    if (transcriptRecoveryConflict || draftRecoveryConflict) return false;
    if (!(await flushPendingSessionRecovery())) return false;
    if (sourceTranscriptDirty && !(await saveTranscript())) return false;
    if ((draftDirty || savingDraft) && !(await flushDraftAutosave())) return false;
    const sessionQueueSettled = await assignmentSessionMutationQueueRef.current.then(
      () => true,
      // An authoritative reservation explains a rejected settings write.
      () => Boolean(activeAssignmentSessionRef.current?.shareJobId),
    );
    if (!sessionQueueSettled) return false;
    return !isUnsafeAssignmentSaveState(assignmentSaveStateRef.current);
  }, [
    draftDirty,
    restoringVersion,
    draftRecoveryConflict,
    entryView,
    studioV2,
    flushPendingSessionRecovery,
    flushDraftAutosave,
    savingDraft,
    saveTranscript,
    sourceTranscriptDirty,
    transcriptRecoveryConflict,
  ]);
  useAssignmentNavigationGuard(flushAssignmentRecoveryForNavigation);
  /** Lets go of the linked lesson, which belongs to its own student only. */
  const leaveLesson = async (view: 'new' | 'choice', nextStudentId = '') => {
    if (startingAssignmentRef.current || !(await flushAssignmentRecoveryForNavigation())) return;
    // An unsettled start may have saved work that the loaded list does not show yet.
    if (studentConfirmationRequestRef.current) void resumeLoadResumeJobs();
    resetForNewAssignment('');
    replaceEntryContext(nextStudentId);
    if (nextStudentId) handleStudentSelectionChange(nextStudentId);
    setReviewingLessonStudent(false);
    setAssignmentSaveState('idle');
    setAssignmentRecoveryError(null);
    setEntryView(view);
  };
  const reviewLessonStudent = () => {
    if (!startingAssignmentRef.current) setReviewingLessonStudent(true);
  };
  const leaveLessonEntry = () => {
    if (startingAssignmentRef.current) return;
    // Back to where the lesson was opened. Only a directly opened link has nowhere to return to.
    if (window.history.state?.idx > 0) window.history.back();
    else reviewLessonStudent();
  };

  useEffect(() => {
    const handleFocus = () => {
      // A focus read can see a committed restore before its response arrives.
      if (restoringVersion) return;
      void resumeLoadResumeJobs();
      void loadStudentOptions();
      void (async () => {
        let preserveContextLineage = false;
        const current = activeAssignmentSessionRef.current;
        const focusHydrationId = hydrationIdRef.current;
        const focusSessionId = current?.id ?? null;
        const isCurrentFocus = () =>
          hydrationIdRef.current === focusHydrationId &&
          (activeAssignmentSessionRef.current?.id ?? null) === focusSessionId;
        if (current) {
          try {
            const latest = await fetchAssignmentSession(current.id);
            if (!isCurrentFocus() || !setActiveAssignmentSession(latest)) return;
            if (latest.confirmedStep === 'share' && latest.shareJobId) {
              const historicalJobId = jobStatusRef.current?.jobId ?? latest.shareJobId;
              await loadCompletedShareJob(latest, historicalJobId);
            } else {
              const localContextKey = JSON.stringify({
                teacherNotes: teacherNotesRef.current.trim() || null,
                material: materialRef.current,
                selectedProfileRevisionId: context.selectedProfileRevisionId,
                selectedProfileRevisionHash: context.selectedProfileRevisionHash,
              });
              const durableContextKey = JSON.stringify({
                teacherNotes: current.teacherNotes,
                material: current.material ?? emptyAssignmentMaterial(),
                selectedProfileRevisionId: current.selectedProfileRevisionId,
                selectedProfileRevisionHash: current.selectedProfileRevisionHash,
              });
              const remoteContextKey = JSON.stringify({
                teacherNotes: latest.teacherNotes,
                material: latest.material ?? emptyAssignmentMaterial(),
                selectedProfileRevisionId: latest.selectedProfileRevisionId,
                selectedProfileRevisionHash: latest.selectedProfileRevisionHash,
              });
              const localContextIsClean = localContextKey === durableContextKey;
              const remoteContextChanged = remoteContextKey !== durableContextKey;
              preserveContextLineage = remoteContextChanged;
              if (localContextIsClean && remoteContextChanged) {
                assignmentContextConflictKeyRef.current = null;
                setTeacherNotes(latest.teacherNotes ?? '');
                setMaterial(latest.material ?? emptyAssignmentMaterial());
                applyContextHydration({
                  selectedStudentId: source.selectedStudentId,
                  selectedProfileId: latest.studentId,
                  selectedProfileRevisionId: latest.selectedProfileRevisionId,
                  selectedProfileRevisionHash: latest.selectedProfileRevisionHash,
                  profileAuthorityResolved: true,
                });
                setAssignmentSaveState('saved');
              } else if (
                !localContextIsClean &&
                remoteContextChanged &&
                localContextKey !== remoteContextKey
              ) {
                assignmentContextConflictKeyRef.current = localContextKey;
                setAssignmentSaveState('conflict');
              }
              if (
                latest.homeworkIntent !== current.homeworkIntent ||
                latest.transcriptCompletedAt !== current.transcriptCompletedAt
              ) {
                setReviewedTranscript(null);
                finishAttemptRef.current = null;
                setActiveStep(isTranscriptOnlyCompleted(latest) ? 'review' : 'source');
              }
              if (
                latest.confirmedStep === 'create' &&
                latest.shareJobId &&
                latest.shareJobId === shareRequestRef.current
              ) {
                autoResumedShareSessionRef.current = latest.id;
                void handleShareAssignment();
              }
            }
          } catch {
            // Preserve the visible aggregate and let the next mutation surface a conflict.
          }
        }
        if (!isCurrentFocus()) return;
        await Promise.all([
          refreshTranscriptPreservingLocal(),
          // The editor may already be autosaved when a competing Create or Share read arrives.
          refreshDraftPreservingLocal({
            forcePreserveLocal: Boolean(
              current?.confirmed.context && !current.shareJobId && !current.historicalReadOnly,
            ),
          }),
        ]);
        if (!isCurrentFocus()) return;
        if (!preserveContextLineage) {
          refreshSelectedProfile();
        }
      })();
    };
    globalThis.addEventListener('focus', handleFocus);
    return () => globalThis.removeEventListener('focus', handleFocus);
  }, [
    applyContextHydration,
    restoringVersion,
    loadCompletedShareJob,
    handleShareAssignment,
    loadStudentOptions,
    refreshDraftPreservingLocal,
    refreshSelectedProfile,
    refreshTranscriptPreservingLocal,
    resumeLoadResumeJobs,
    setActiveAssignmentSession,
    source.selectedStudentId,
    context.selectedProfileRevisionHash,
    context.selectedProfileRevisionId,
  ]);
  // A paged window can lag behind the exact lesson selected for confirmation.
  const lessonWindow =
    scheduleFollowupContext.hasLesson && entryView === 'new' ? null : scheduleSurface;
  // biome-ignore lint/correctness/useExhaustiveDependencies: retry the exact lookup on explicit request.
  useEffect(() => {
    const studentId = source.selectedStudentId.trim();
    setExactLinkedLesson(null);
    if (!studentId || !linkedLessonId) return;
    if (
      lessonWindow?.studentId === studentId &&
      [
        ...lessonWindow.lessonWindows.today,
        ...lessonWindow.lessonWindows.recent.items,
        ...lessonWindow.lessonWindows.upcoming.items,
      ].some((lesson) => lesson.id === linkedLessonId)
    )
      return;
    let active = true;
    void getStudentLesson(studentId, linkedLessonId)
      .then((lesson) => {
        if (active) setExactLinkedLesson({ studentId, lesson });
      })
      .catch(() => {
        if (active) setExactLinkedLesson({ studentId, lesson: null });
      });
    return () => {
      active = false;
    };
  }, [source.selectedStudentId, linkedLessonId, lessonWindow, lessonRetry]);
  const linkedLesson =
    (lessonWindow?.studentId === source.selectedStudentId
      ? [
          ...lessonWindow.lessonWindows.today,
          ...lessonWindow.lessonWindows.recent.items,
          ...lessonWindow.lessonWindows.upcoming.items,
        ].find((lesson) => lesson.id === linkedLessonId)
      : null) ??
    (exactLinkedLesson?.studentId === source.selectedStudentId &&
    exactLinkedLesson.lesson?.id === linkedLessonId
      ? exactLinkedLesson.lesson
      : null);
  const lessonSummary = linkedLesson
    ? `${linkedLesson.title?.trim() || 'Untitled lesson'} · ${formatTutorTime(linkedLesson.startsAt, timezone)}`
    : source.selectedStudent?.name;
  const lessonSuggestions = useMemo<AssignmentLessonSuggestion[]>(() => {
    if (!scheduleSurface || scheduleSurface.studentId !== source.selectedStudentId) return [];
    const hiddenLegacyLessonIds = new Set(readHiddenLegacyLessonIds(scheduleSurface.studentId));
    const hiddenFollowupIds = new Set(scheduleSurface.hiddenLessonFollowupIds);
    const nowMs = Date.now();
    return [...scheduleSurface.lessonWindows.today, ...scheduleSurface.lessonWindows.recent.items]
      .filter((lesson) => lesson.id !== linkedLessonId)
      .filter((lesson) => !hiddenFollowupIds.has(lesson.id))
      .filter((lesson) => !isLegacyScheduledLesson(lesson) || !hiddenLegacyLessonIds.has(lesson.id))
      .filter((lesson) => isRecentPassedNoHomeworkLesson(lesson, nowMs))
      .sort((left, right) => new Date(right.startsAt).getTime() - new Date(left.startsAt).getTime())
      .slice(0, 3)
      .map((lesson) => {
        const topic = lesson.title?.trim() ? lesson.title.trim() : 'Untitled lesson';
        return {
          id: lesson.id,
          label: `${formatTutorTime(lesson.startsAt, timezone)} - ${topic}`,
        };
      });
  }, [linkedLessonId, scheduleSurface, source.selectedStudentId, timezone]);
  const workflowStages = useMemo<WorkflowStage[]>(() => {
    const downstreamArtifactReady = authoring.promptReady || hasAssignmentContent || jobReady;
    const startStatus: WorkflowStageStatus = hasStartedFlow ? 'complete' : 'current';
    const sourceStatus: WorkflowStageStatus = !hasStartedFlow
      ? 'locked'
      : transcriptReady || downstreamArtifactReady
        ? 'complete'
        : 'current';
    const contextStatus: WorkflowStageStatus = downstreamArtifactReady
      ? 'complete'
      : !transcriptReady
        ? 'locked'
        : authoring.promptReady
          ? 'complete'
          : 'current';
    const assignmentStatus: WorkflowStageStatus =
      hasAssignmentContent || jobReady
        ? 'complete'
        : !transcriptReady
          ? 'locked'
          : authoring.promptReady
            ? 'current'
            : 'available';
    const reviewStatus: WorkflowStageStatus = hasPublishedHandout
      ? 'complete'
      : jobReady
        ? 'current'
        : hasAssignmentContent
          ? 'current'
          : 'locked';
    const advancedStatus: WorkflowStageStatus = hasPublishedHandout ? 'current' : 'locked';

    return [
      {
        id: 'start',
        title: 'Resume or start',
        description: jobReady
          ? `Working with assignment ${formatShortJobId(jobStatus?.jobId)}.`
          : hasStartedFlow
            ? 'Fresh assignment flow is active.'
            : 'Open recent work or begin a new assignment.',
        status: startStatus,
      },
      {
        id: 'source',
        title: 'Add lesson source',
        description: transcriptReady
          ? 'Transcript ready.'
          : source.recording
            ? 'Audio is uploaded. Finish the transcript before moving on.'
            : source.selectedStudentId
              ? 'Student selected. Recording needed.'
              : 'Student not selected yet.',
        status: sourceStatus,
      },
      {
        id: 'context',
        title: 'Material & guidance',
        description: authoring.promptReady
          ? 'Learner context is ready for the assignment.'
          : transcriptReady
            ? hasTeachingContext
              ? 'Context is ready. Create the assignment when you are happy with it.'
              : "Add lesson guidance or continue with the student's Learning page context."
            : 'Unlocks after the transcript is ready.',
        status: contextStatus,
      },
      {
        id: 'assignment',
        title: 'Create assignment',
        description: hasAssignmentContent
          ? 'Assignment content is ready to review.'
          : authoring.promptReady
            ? 'Generate or edit the assignment content.'
            : transcriptReady
              ? 'Create the assignment after you finish reviewing teaching context.'
              : 'Unlocks after the transcript is ready.',
        status: assignmentStatus,
      },
      {
        id: 'review',
        title: 'Review and share',
        description: jobReady
          ? `Latest share status: ${jobStatus?.state ?? 'unknown'}.`
          : reviewReady
            ? 'Preview is ready. Share when you are happy with it.'
            : hasAssignmentContent
              ? 'Preview the current version before sharing.'
              : 'Unlocks after assignment content exists.',
        status: reviewStatus,
      },
      {
        id: 'advanced',
        title: 'Advanced actions',
        description: hasPublishedHandout ? 'Shared assignment ready.' : 'Available after sharing.',
        status: advancedStatus,
      },
    ];
  }, [
    authoring.promptReady,
    hasAssignmentContent,
    hasStartedFlow,
    hasPublishedHandout,
    jobReady,
    jobStatus?.jobId,
    jobStatus?.state,
    hasTeachingContext,
    source.recording,
    reviewReady,
    source.selectedStudentId,
    transcriptReady,
  ]);

  const startStage = workflowStages[0] ?? workflowStages.at(-1)!;
  const sourceStage = workflowStages[1] ?? startStage;
  const contextStage = workflowStages[2] ?? sourceStage;
  const assignmentStage = workflowStages[3] ?? contextStage;
  const reviewStage = workflowStages[4] ?? assignmentStage;
  const advancedStage = workflowStages[5] ?? reviewStage;

  // A lesson already answers the Student step, so its link opens at the lesson source.
  const opensFromLesson =
    activeStep === 'student' &&
    entryView === 'new' &&
    scheduleFollowupContext.hasLesson &&
    Boolean(linkedLesson) &&
    (lessonAlreadyActive?.during === 'start' ||
      linkedLesson?.homework.status === 'not_started' ||
      Boolean(studentConfirmationRequestRef.current));
  const showsLessonStudent = opensFromLesson && reviewingLessonStudent;
  const startsFromLesson = opensFromLesson && !reviewingLessonStudent;

  // The lesson has no source to choose until its unfinished assignment is opened or finished.
  const startBlockedByActive =
    lessonAlreadyActive?.during === 'start' &&
    scheduleFollowupContext.hasLesson &&
    !showsLessonStudent;

  if (resume.initialResumePending) return <PageLoading label="Opening assignment" />;

  if (studioV2 && resume.initialResumeFailed) {
    return (
      <ProductNotice
        className="assignment-entry-step__notice"
        tone="error"
        title="Could not open this assignment"
      >
        <ProductButton variant="secondary" onClick={() => window.location.reload()}>
          Try again
        </ProductButton>
        <Link to="/">View assignments</Link>
      </ProductNotice>
    );
  }

  return (
    <div className="minimal-assignment">
      <AssignmentWorkflow
        editorActive={
          activeStep === 'assignment' && hasAssignmentContent && Boolean(authoring.structuredDraft)
        }
        steps={
          startsFromLesson
            ? focusedWorkflowSteps.map((step) =>
                step.id === 'student' ? { ...step, status: 'complete' as const } : step,
              )
            : showsLessonStudent
              ? focusedWorkflowSteps.map((step) =>
                  step.id === 'source' ? { ...step, status: 'available' as const } : step,
                )
              : focusedWorkflowSteps
        }
        activeStep={startsFromLesson ? 'source' : activeStep}
        highestAvailableStep={
          [...focusedWorkflowSteps].reverse().find((step) => step.status !== 'locked')?.id ??
          'student'
        }
        saveState={
          (assignmentSaveState === 'idle' &&
            activeStep === 'student' &&
            !hasStartedFlow &&
            !activeAssignmentSession &&
            !assignmentSessionUserEditedRef.current) ||
          // The run is kept on the server, so there is nothing unsaved to warn about.
          (studioV2 &&
            authoring.generatingDraft &&
            (assignmentSaveState === 'idle' || assignmentSaveState === 'saved'))
            ? null
            : assignmentSaveState === 'saved' && assignmentDebouncedRecoveryPending
              ? 'idle'
              : assignmentSaveState
        }
        onRetrySave={
          activeStep === 'context'
            ? () => {
                void saveAssignmentSessionProgress({
                  teacherNotes: teacherNotes.trim() || null,
                  material,
                  ...durableProfileLineage,
                });
              }
            : undefined
        }
        studentName={
          studioV2 && activeStep === 'student' && !hasStartedFlow && !linkedLesson
            ? null
            : selectedStudentName
        }
        lessonOnly={noHomework}
        savesReachLesson={
          Boolean(activeAssignmentSession) &&
          !activeAssignmentSession?.shareJobId &&
          !completedReferenceMode &&
          !startingAssignment
        }
        lesson={
          linkedLesson?.id === linkedLessonId &&
          linkedLesson?.studentId === source.selectedStudentId
            ? linkedLesson
            : undefined
        }
        timezone={timezone}
        onStepRequest={
          startsFromLesson
            ? (step) => {
                if (step === 'student') reviewLessonStudent();
              }
            : showsLessonStudent
              ? (step) => {
                  if (step === 'source') setReviewingLessonStudent(false);
                }
              : handleFocusedStepRequest
        }
        onBack={startsFromLesson ? leaveLessonEntry : handleFocusedBack}
        {...(activeStep === 'review' ||
        activeStep === 'student' ||
        completedReferenceMode ||
        (activeStep === 'assignment' && !hasAssignmentContent)
          ? {}
          : {
              onContinue: handleFocusedContinue,
              continueLabel:
                noHomework && activeStep === 'source'
                  ? 'Review transcript'
                  : activeStep === 'context'
                    ? 'Continue to Create'
                    : 'Confirm and continue',
              continueDisabled,
              continueFeedback:
                followingGeneration && activeStep !== 'assignment' ? (
                  <span role="status">You can continue when the current generation finishes.</span>
                ) : activeStep === 'context' && !learnerContextReady ? (
                  <span role="status">
                    {learnerContextError
                      ? 'Learner context is unavailable.'
                      : 'You can continue when the learner context is ready.'}
                  </span>
                ) : assignmentConfirmationError ? (
                  <span role="alert">{assignmentConfirmationError}</span>
                ) : assignmentRecoveryError ? (
                  <span role="alert">{assignmentRecoveryError}</span>
                ) : assignmentRecoveryNotice ? (
                  <span role="status">{assignmentRecoveryNotice}</span>
                ) : null,
            })}
        {...(activeStep === 'review' && noHomework && !transcriptCompleted
          ? {
              onContinue: handleFinishTranscript,
              continueLabel: 'Confirm transcript and finish',
              continueDisabled: transcriptWorkflowBusy || !reviewedTranscript,
            }
          : {})}
        {...(activeStep === 'review' && hasPublishedHandout
          ? {
              onComplete: handleStartNewAssignmentWithSessionReset,
              completionLabel: 'Start another assignment',
            }
          : {})}
        postFooter={
          hasPublishedHandout && activeStep === 'review' ? (
            <details className="assignment-advanced-disclosure">
              <summary>Advanced actions</summary>
              <AdvancedActionsStage
                stage={{ ...advancedStage, title: 'Republish and recovery' }}
                sectionRef={advancedSectionRef}
                headingRef={advancedHeadingRef}
                jobReady
                controller={advancedActions}
                onRefreshActions={() => void loadJobOptions()}
                jobOptionsError={jobOptionsError}
                ttsProviders={ttsProviders}
                ttsModelOptionsByProvider={ttsModelOptionsByProvider}
                elevenlabsStandardModelOptions={elevenlabsStandardModelOptions}
                pronunciationChunkProviders={FALLBACK_PRONUNCIATION_CHUNK_TTS_PROVIDERS}
                studyTextStrategies={
                  jobOptions?.ttsStrategies?.filter(isUiPublishTtsStrategy) ?? [
                    'auto',
                    'dialogue',
                    'tts',
                  ]
                }
              />
            </details>
          ) : null
        }
        support={
          jobReady ? (
            <AssignmentSupport>
              <AssignmentDiagnostics jobStatus={jobStatus} controller={advancedActions} />
            </AssignmentSupport>
          ) : null
        }
      >
        {chargeReview}
        {lessonAlreadyActive ? (
          <LessonAlreadyActiveNotice
            key={lessonAlreadyActive.session.id}
            {...lessonAlreadyActive}
            timezone={timezone}
            onDismiss={() => setLessonAlreadyActive(null)}
          />
        ) : null}
        {activeStep === 'student' && assignmentRecoveryError ? (
          <p role="alert" className="assignment-workflow__alert">
            {assignmentRecoveryError}
          </p>
        ) : null}
        <div
          className="assignment-workflow__step-mount"
          data-active={activeStep === 'student' ? 'true' : 'false'}
          hidden={activeStep !== 'student' || startBlockedByActive}
          inert={activeStep === 'student' && !startBlockedByActive ? undefined : true}
        >
          <AssignmentEntryStep
            view={entryView}
            recentLoading={resume.resumeLoading}
            recentError={resume.resumeError}
            recentLineages={resumeLineages}
            recentHasMore={resume.resumeHasMore}
            recentLoadingMore={resume.resumeLoadingMore}
            recentLoadMoreError={resume.resumeLoadMoreError}
            selectedRecentId={resume.selectedResumeJobId}
            learners={source.studentOptions}
            learnerLoading={
              source.studentOptionsLoading ||
              (!source.studentOptionsResolved && !source.studentOptionsError)
            }
            context={
              scheduleFollowupContext.scoped
                ? {
                    hasLesson: scheduleFollowupContext.hasLesson,
                    studentId: scheduleFollowupContext.studentId,
                    lessonId: scheduleFollowupContext.lessonId,
                    lesson: linkedLesson,
                    lessonInHeader: true,
                    reviewingStudent: showsLessonStudent,
                    retrying: Boolean(studentConfirmationRequestRef.current),
                    loading: !exactLinkedLesson && !linkedLesson,
                    onRetry: () => setLessonRetry((count) => count + 1),
                  }
                : undefined
            }
            learnerError={source.studentOptionsError}
            selectedLearnerId={source.selectedStudentId}
            opening={resume.resumeLoading && entryView === 'resume'}
            starting={startingAssignment}
            summary={resolvedEntrySummary}
            onEnterResume={() => setEntryView('resume')}
            onEnterNew={() => setEntryView('new')}
            onChangeChoice={() => {
              if (showsLessonStudent) {
                void leaveLesson('choice');
                return;
              }
              if (scheduleFollowupContext.startNew) replaceEntryContext();
              // A start left unsettled may have finished since the list was loaded.
              if (studioV2) void resume.loadResumeJobs();
              setEntryView('choice');
            }}
            onSelectRecent={resume.setSelectedResumeJobId}
            onRetryRecent={resume.loadResumeJobs}
            onLoadMoreRecent={resume.loadMoreResumeJobs}
            onOpenRecent={() => void handleOpenRecentAssignment()}
            onSelectLearner={(id) => {
              if (showsLessonStudent) {
                if (id !== source.selectedStudentId) void leaveLesson('new', id);
                return;
              }
              if (scheduleFollowupContext.scoped) replaceEntryContext(id);
              handleStudentSelectionChange(id);
            }}
            onRetryLearners={() => void loadStudentOptions()}
            onStartNew={(displayed, sourceMode) => {
              // Only choosing a source starts work for a lesson. Its Student step leads back there.
              if (showsLessonStudent) setReviewingLessonStudent(false);
              else void commitNewAssignment(source.selectedStudentId, displayed, sourceMode);
            }}
            onChangeAssignment={handleStartNewAssignmentWithSessionReset}
          />
        </div>

        <div
          className="assignment-workflow__step-mount"
          data-active={activeStep === 'source' ? 'true' : 'false'}
          hidden={activeStep !== 'source'}
          inert={activeStep === 'source' ? undefined : true}
        >
          <LessonSourceStep
            studentSelected={Boolean(source.selectedStudentId)}
            start={sourceStart}
            manualSaving={source.manualTranscriptSaving}
            manualError={source.manualTranscriptError}
            transcriptReady={transcriptReady}
            lessonSummary={studioV2 && linkedLesson ? undefined : lessonSummary}
            manualSource={source.recording?.source === 'manual_transcript'}
            uploading={source.uploading}
            sourcePrepared={Boolean(source.recording || source.transcript)}
            preparedSourceKey={`${source.recording?.recordingId ?? ''}:${source.transcript?.transcriptId ?? ''}`}
            onCreateManualTranscript={handleCreateManualTranscript}
          >
            <SourceStageSection
              hideStudentSelection
              homeworkChoice={
                !historicalReadOnly && !transcriptCompleted ? (
                  <div className="minimal-homework-choice">
                    <label>
                      <input
                        type="checkbox"
                        checked={noHomework}
                        disabled={
                          transcriptWorkflowBusy ||
                          assignmentSaveState === 'ambiguous' ||
                          Boolean(noHomeworkUnavailableReason(activeAssignmentSession))
                        }
                        onChange={(event) => void handleHomeworkIntentChange(event.target.checked)}
                      />{' '}
                      No homework for this lesson
                    </label>
                    {noHomeworkUnavailableReason(activeAssignmentSession) ? (
                      <p className="minimal-muted">
                        {noHomeworkUnavailableReason(activeAssignmentSession)}
                      </p>
                    ) : null}
                  </div>
                ) : null
              }
              stage={sourceStage}
              sectionRef={sourceSectionRef}
              studentSelectRef={sourceStudentSelectRef}
              studentOptions={source.studentOptions}
              studentOptionsError={source.studentOptionsError}
              selectedStudentId={source.selectedStudentId}
              onSelectedStudentIdChange={(value) => {
                if (linkedLessonId) return;
                handleStudentSelectionChange(value);
              }}
              linkedLessonId={linkedLessonId || null}
              lessonSuggestions={lessonSuggestions}
              lessonSuggestionsError={scheduleSurfaceError}
              onSelectLessonSuggestion={handleLinkedLessonSelection}
              selectedSttProvider={source.selectedSttProvider}
              sttProviderOverrideActive={source.sttProviderOverrideActive}
              selectedAudioTopology={source.selectedAudioTopology}
              onSelectedSttProviderChange={(provider) => {
                markAssignmentUserEdit();
                handleSelectedSttProviderChange(provider);
              }}
              onSelectedAudioTopologyChange={(topology) => {
                markAssignmentUserEdit();
                source.handleSelectedAudioTopologyChange(topology);
              }}
              sttProviders={source.sttProviders}
              formatSttProviderLabel={formatSttProviderLabel}
              recordingFileAccept={RECORDING_FILE_ACCEPT}
              uploading={source.uploading}
              replacingAudio={source.replacingAudio}
              canReplaceAudio={Boolean(
                source.recording?.source === 'upload' &&
                  activeAssignmentSession &&
                  !transcriptCompleted &&
                  activeAssignmentSession.confirmedStep !== 'share' &&
                  !activeAssignmentSession.shareJobId,
              )}
              selectedFileName={source.selectedFileName}
              uploadProgress={source.uploadProgress}
              onFiles={(files) => {
                markAssignmentUserEdit();
                handleFiles(files);
              }}
              onBeginAudioReplacement={() => {
                markAssignmentUserEdit();
                source.beginAudioReplacement();
              }}
              onCancelAudioReplacement={source.cancelAudioReplacement}
              onCancelUpload={handleCancelUpload}
              canRetryUpload={source.canRetryUpload}
              onRetryUpload={source.retryPendingUpload}
              uploadError={source.uploadError}
              uploadCacheNotice={source.uploadCacheNotice}
              recording={source.recording}
              transcriptProvider={source.transcript?.sttProvider ?? null}
              recordingError={source.recordingError}
              transcriptStatus={source.transcriptStatus}
              transcriptError={source.transcriptError}
              transcriptReady={transcriptReady}
              transcriptText={source.transcriptText}
              onTranscriptTextChange={(value) => {
                markAssignmentUserEdit();
                setTranscriptText(value);
              }}
              transcriptDirty={source.transcriptDirty}
              transcriptSaving={source.transcriptSaving}
              mixedSpeakerRoles={mixedSpeakerRoles}
              onMixedSpeakerRoleChange={(speaker, role) =>
                setMixedSpeakerRoleSelections((current) => ({ ...current, [speaker]: role }))
              }
              readOnly={completedReferenceMode || transcriptWorkflowBusy || followingGeneration}
            />
          </LessonSourceStep>
        </div>

        <div
          className="assignment-workflow__step-mount"
          data-active={activeStep === 'context' ? 'true' : 'false'}
          hidden={activeStep !== 'context'}
          inert={activeStep === 'context' ? undefined : true}
        >
          <TeachingContextStep>
            <ContextStageSection
              stage={contextStage}
              sectionRef={contextSectionRef}
              headingRef={contextHeadingRef}
              studentId={source.selectedStudentId}
              studentName={source.selectedStudent?.name ?? null}
              selectedProfileId={learnerContext?.profile?.studentId ?? ''}
              profilePreview={
                learnerContext?.profile
                  ? buildProfilePreview(learnerContext.profile.studentId, {
                      structuredContent: learnerContext.profile
                        .structuredContent as FoundationalProfile | null,
                      updatedAt: learnerContext.profile.updatedAt,
                    })
                  : null
              }
              profileRevisionError={learnerContextError}
              learnerContext={learnerContext}
              teacherNotes={teacherNotes}
              material={material}
              sessionId={activeAssignmentSession?.id ?? null}
              active={activeStep === 'context'}
              materialAttempted={materialAttempted}
              materialFetchEpoch={materialFetchEpoch}
              onRetryContext={() => setLearnerContextRetry((value) => value + 1)}
              onContinueWithoutAnalysis={() => void handleContinueWithoutAnalysis()}
              onMaterialChange={(value) => {
                markAssignmentUserEdit();
                contextEditedRef.current = true;
                setMaterial(value);
              }}
              readOnly={completedReferenceMode || followingGeneration}
              onTeacherNotesChange={(value) => {
                markAssignmentUserEdit();
                contextEditedRef.current = true;
                setTeacherNotes(value);
              }}
            />
          </TeachingContextStep>
        </div>

        <div
          className="assignment-workflow__step-mount"
          data-active={activeStep === 'assignment' ? 'true' : 'false'}
          hidden={activeStep !== 'assignment'}
          inert={activeStep === 'assignment' ? undefined : true}
        >
          <CreateAssignmentStep>
            <AssignmentStageSection
              onEditorContinue={
                !completedReferenceMode
                  ? handleFocusedContinue
                  : studioV2 && correctionMode
                    ? () => void reviewCorrection()
                    : undefined
              }
              editorContinueDisabled={
                completedReferenceMode ? !authoring.draftValid : continueDisabled
              }
              editorSessionKey={authoring.editorSessionKey}
              editorValidationContext={authoring.editorValidationContext}
              savingDraft={authoring.savingDraft}
              draftConflict={authoring.draftRecoveryConflict}
              savedDraftText={authoring.draft?.text}
              onRetrySave={() => void authoring.saveDraft()}
              onReconcileDraft={(choice) => void authoring.reconcileDraft(choice)}
              stage={assignmentStage}
              sectionRef={assignmentSectionRef}
              headingRef={assignmentHeadingRef}
              generateDraftButtonRef={assignmentGenerateDraftButtonRef}
              transcriptReady={transcriptReady}
              promptLoading={authoring.promptLoading}
              promptOptionsReady={Boolean(promptOptions)}
              promptError={authoring.promptError}
              validating={authoring.validating}
              draftDirty={authoring.draftDirty}
              generationOptionsAvailable={Boolean(generationOptions)}
              onGenerateAssignment={() => void handleGenerateAssignment()}
              onOpenHistory={historyAvailable ? () => setHistoryOpen(true) : undefined}
              hasSavedAlternative={hasSavedAlternative || generation?.status === 'set_aside'}
              restoringVersion={restoringVersion}
              generatingDraft={authoringOperationBusy}
              generationProgress={authoring.generationProgress}
              generationBlockedByQuota={authoring.generationBlockedByQuota}
              generationQuotaBlockedReason={authoring.generationQuotaBlockedReason}
              generationError={authoring.generationError}
              generationSuccess={authoring.generationSuccess}
              draftText={authoring.draftText}
              onDraftTextChange={(value) => {
                markAssignmentUserEdit();
                authoring.setDraftText(value);
              }}
              validation={authoring.validation}
              validationError={authoring.validationError}
              draftError={authoring.assignmentValidationError ?? authoring.draftError}
              structuredDraft={authoring.structuredDraft}
              readOnly={completedReferenceMode && !correctionMode}
              allowGenerate={!completedReferenceMode}
            />
            {historySession && historyOpen && (
              <AssignmentHistory
                key={historyKey}
                sessionId={historySession.id}
                recordingId={historySession.recordingId}
                templateId={selectedTemplateId}
                busy={restoringVersion}
                setBusy={setRestoringVersion}
                blocked={restoreBlocked}
                base={{
                  expectedRevision: historySession.revision,
                  expectedDraft: authoring.draft
                    ? { id: authoring.draft.id, workingVersion: authoring.draft.workingVersion }
                    : null,
                }}
                onClose={() => setHistoryOpen(false)}
                onRestored={async (result) => {
                  if (
                    activeAssignmentSessionRef.current?.id !== historySession.id ||
                    result.session.id !== historySession.id ||
                    result.session.draftId !== result.draft.id
                  )
                    return;
                  setHistoryOpen(false);
                  const opening = openAssignmentSession(historySession.id, result);
                  const hydrationId = hydrationIdRef.current;
                  const opened = await opening;
                  if (hydrationIdRef.current !== hydrationId) return;
                  if (!opened.ok) {
                    setAssignmentSaveState('conflict');
                    setAssignmentRecoveryError(
                      'Draft restored. Refresh to open the saved version.',
                    );
                  } else {
                    setActiveStep(opened.destination);
                    setAssignmentRecoveryNotice('Draft restored. Review it before confirming.');
                  }
                }}
              />
            )}
          </CreateAssignmentStep>
        </div>

        <div
          className="assignment-workflow__step-mount"
          data-active={activeStep === 'review' ? 'true' : 'false'}
          hidden={activeStep !== 'review'}
          inert={activeStep === 'review' ? undefined : true}
        >
          {noHomework ? (
            <TranscriptReviewResult
              session={activeAssignmentSession}
              transcriptText={
                transcriptCompleted
                  ? source.transcriptText
                  : (reviewedTranscript?.text ?? source.transcriptText)
              }
              studentName={selectedStudentName}
              lesson={linkedLesson}
              lessonLoadingError={scheduleSurfaceError}
              roles={mixedSpeakerRoles}
              completed={transcriptCompleted}
              busy={transcriptWorkflowBusy}
              error={assignmentConfirmationError ?? assignmentRecoveryError}
              onEdit={() => setActiveStep('source')}
              onChoiceChange={handleHomeworkIntentChange}
              onStartHomework={handleStartHomework}
            />
          ) : (
            <ReviewShareStep>
              <ReviewStageSection
                stage={reviewStage}
                sectionRef={reviewSectionRef}
                headingRef={reviewHeadingRef}
                previewButtonRef={reviewPreviewButtonRef}
                onPublish={() => void handleShareAssignment()}
                shareAvailable={
                  !historicalReadOnly &&
                  activeAssignmentSession?.confirmedStep === 'create' &&
                  !(
                    activeAssignmentSession.shareJobId === jobStatus?.jobId &&
                    isTerminalAssignmentShareFailure(jobStatus)
                  )
                }
                onCancelJob={() => void advancedActions.handleCancelJob()}
                canPublishWithPreview={Boolean(
                  activeAssignmentSession &&
                    !competingShare &&
                    canReservePreview(activeAssignmentSession),
                )}
                cancelEnabled={advancedActions.cancelEnabled}
                actionBusy={advancedActions.actionBusy}
                publishing={authoring.publishing || sharingAssignment}
                previewing={authoring.previewing}
                onPreviewDraft={() => void authoring.previewDraft()}
                draftHasContent={authoring.draftValid && authoring.draftText.trim().length > 0}
                previewReadyForCurrentDraft={authoring.previewReadyForCurrentDraft}
                previewError={authoring.previewError}
                previewHtml={authoring.previewHtml}
                publishError={
                  competingShare
                    ? 'Another Share request is in progress. Return here to check its status.'
                    : (assignmentShareError ?? authoring.publishError)
                }
                jobActionFeedback={!hasPublishedHandout ? advancedActions.actionSuccess : null}
                currentJobStatus={jobStatus}
                jobFailureReason={
                  jobStatus?.state === 'failed' && jobStatus.error
                    ? describeJobFailureReason(jobStatus)
                    : null
                }
                jobReady={Boolean(jobReady)}
                publishUrl={publishUrl}
                studentName={selectedStudentName}
                lessonPath={
                  linkedLesson && linkedLesson.id === linkedLessonId
                    ? `/students/${encodeURIComponent(linkedLesson.studentId)}/schedule#lesson-${encodeURIComponent(linkedLesson.id)}`
                    : undefined
                }
                onCopyPublishedUrl={(url) => void navigator.clipboard?.writeText(url)}
                historicalReadOnly={historicalReadOnly}
                completedReferenceMode={completedReferenceMode}
                correctionAvailable={validPublicationParent}
                publicationRecoveryAvailable={
                  publicationRecoveryAvailable && jobStatus?.state === 'failed'
                }
                correctionMode={correctionMode}
                correctionPublishing={correctionPublishing}
                correctionError={correctionError}
                correctionCanPublish={Boolean(
                  correctionMode &&
                    !correctionPublishing &&
                    !correctionReconciliationRef.current &&
                    Boolean(authoring.draft?.id) &&
                    !authoring.draftDirty &&
                    !authoring.draftRecoveryConflict,
                )}
                savedUnpublishedChanges={savedUnpublishedChanges}
                onEnterCorrection={enterCorrectionMode}
                onRetryPublication={() => void handleRetryPublication()}
                onCheckPublication={
                  !jobStatus &&
                  assignmentShareError &&
                  activeAssignmentSession?.confirmedStep === 'share'
                    ? () => void loadCompletedShareJob(activeAssignmentSession)
                    : undefined
                }
                onExitCorrection={exitCorrectionMode}
                onPublishCorrection={() => void handlePublishCorrection()}
              />
            </ReviewShareStep>
          )}
        </div>
      </AssignmentWorkflow>
    </div>
  );
};
