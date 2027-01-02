export * from './assignment-material.js';
export * from './student-settings.js';

import type { AssignmentMaterial } from './assignment-material.js';

export type {
  AdminTemplateRevisionDto,
  TemplateControlPlaneDto,
  TemplateControlPlaneListDto,
} from './template-control-plane.js';

import type { ContractVersionRegistry } from './contract-versions.js';

export * from './learner-notices.js';
export * from './mcp-lesson-history.js';
export * from './mcp-lesson-transcript.js';
export { type McpProfileDto, mcpProfileSchema } from './mcp-profile.js';
export * from './mcp-student-payment.js';
export {
  type FindStudentResultDto,
  type GetStudentTeachingContextResultDto,
  MCP_TEACHING_CONTEXT_VERSION,
  type McpTeachingContextDto,
  type McpTeachingNoteDto,
} from './mcp-teaching-context.js';
export {
  type StudentMemoryAvailability,
  studentMemoryAvailabilitySchema,
} from './student-memory-availability.js';
export * from './student-payment.js';
export * from './teacher-display-name.js';
export * from './teacher-notices.js';

export type JobState = 'queued' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed';

export type TtsStrategy = 'auto' | 'dialogue' | 'tts';
export type TtsStrategyOption = TtsStrategy;
export type TtsProviderId = 'elevenlabs' | 'google' | 'inworld' | 'gemini';
export type ElevenLabsTtsModelId =
  'eleven_v3' | 'eleven_multilingual_v2' | 'eleven_flash_v2_5' | 'eleven_flash_v2';
export type PronunciationChunkTtsProviderId = TtsProviderId;
export type SttProviderId = 'deepgram' | 'elevenlabs' | 'google';
export type TranscriptProviderId = SttProviderId | 'manual';
export type RecordingSourceId = 'upload' | 'manual_transcript';
export type AudioInputTopology = 'mixed_recording' | 'trusted_split_channels';
export type GoogleTtsModel = 'chirp3_hd' | 'studio' | 'neural2' | 'wavenet';
export type InworldTtsModel = 'inworld-tts-2' | 'inworld-tts-1.5-max' | 'inworld-tts-1.5-mini';
export type GeminiTtsModelId = 'gemini-3.8-flash-lite-tts' | 'gemini-3.8-flash-tts';
export type TtsModelId = ElevenLabsTtsModelId | GoogleTtsModel | InworldTtsModel | GeminiTtsModelId;
export type CefrLevel = 'A1' | 'A2' | 'B1' | 'B2' | 'C1' | 'C2';

export type JobUploadOption = 'auto' | 's3' | 'none';
export type UploadOption = JobUploadOption;
export type PublishTarget = 'html';

export type RecordingStatus = 'ingested' | 'queued' | 'transcribing' | 'transcribed' | 'failed';
export type TranscriptionRunState = 'queued' | 'submitting' | 'retry_wait' | 'succeeded' | 'failed';
export type RecordingProductState =
  'checking' | 'waiting' | 'transcribing' | 'retrying' | 'ready' | 'attention';
export type RecordingAudioLifecycle =
  'not_retained' | 'retained' | 'pending' | 'deleting' | 'deleted' | 'delete_failed';
export type RecordingErrorCode =
  | 'file_too_large'
  | 'insufficient_upload_capacity'
  | 'recording_too_long'
  | 'voice_analysis_file_too_large'
  | 'voice_analysis_recording_too_long'
  | 'no_audio'
  | 'corrupt_media'
  | 'unsupported_media'
  | 'multiple_audio_streams'
  | 'preparation_failed'
  | 'speakers_not_separated'
  | 'transcription_provider_account_unavailable'
  | 'transcription_unavailable_after_retries';

export interface RecordingDto {
  recordingId: string;
  status: RecordingStatus;
  productState: RecordingProductState;
  runState: TranscriptionRunState | null;
  transcriptId: string | null;
  error: RecordingErrorCode | null;
  errorCode: RecordingErrorCode | null;
  source: RecordingSourceId;
  studentId: string | null;
  displayName: string;
  durationSec: number | null;
  channels: number | null;
  audioTopology: AudioInputTopology | null;
  audioLifecycle: RecordingAudioLifecycle;
  audioAvailable: boolean;
  bytes: number;
  createdAt: string;
  updatedAt: string;
}

/** Initial product-facing upload guard; backend may be configured more conservatively. */
export const DEFAULT_RECORDING_UPLOAD_MAX_BYTES = 2_147_483_648;
/** Local ingest must leave this much disk space after admitting one maximum-size upload. */
export const DEFAULT_RECORDING_UPLOAD_DISK_RESERVE_BYTES = 10_737_418_240;

export interface VoiceOption {
  id: string;
  name: string;
  accent?: string | null;
  gender?: string | null;
  category?: string | null;
}

// Includes retired providers for historical persisted provenance; fresh LLM requests admit OpenAI only.
export type GenerationProvider = 'openai' | 'google_ai_studio' | 'openrouter';

export type GenerationErrorCategory =
  | 'provider_rate_limit'
  | 'provider_timeout'
  | 'provider_contract_error'
  | 'budget_exceeded'
  /** The provider answered, using tokens, but no usable assignment came out of it. */
  | 'generation_output_unusable';

export type GenerationQuotaSource = 'configured' | 'provider' | 'hybrid';

export interface GenerationModelOption {
  provider: GenerationProvider;
  id: string;
  label?: string;
  defaultSelected?: boolean;
  enabled?: boolean;
}

export interface GenerationQuotaView {
  dailyTokenGroup?: 'efficient' | 'larger';
  reservedTokensToday?: number | null;
  actualTokensToday?: number | null;
  groupReservedTokensToday?: number | null;
  groupActualTokensToday?: number | null;
  unclassifiedReservedTokensToday?: number | null;
  source: GenerationQuotaSource;
  lastUpdatedAt: string;
  dashboardUrl?: string;
  requestsPerMinute?: number | null;
  tokensPerMinute?: number | null;
  requestsPerDay?: number | null;
  dailyTokenBudget?: number | null;
  usedRequestsToday?: number | null;
  usedTokensToday?: number | null;
  dailyRequestBudget?: number | null;
  dailyRequestUsed?: number | null;
  dailyRequestRemaining?: number | null;
  dailyTokenUsed?: number | null;
  dailyTokenRemaining?: number | null;
  rpmBudget?: number | null;
  rpmUsed?: number | null;
  rpmRemaining?: number | null;
}

export interface GenerationOptionsPayload {
  providers: GenerationProvider[];
  defaultProvider: GenerationProvider;
  modelOptions: GenerationModelOption[];
  defaultModelByProvider?: Partial<Record<GenerationProvider, string>>;
  quota: GenerationQuotaView;
}

export const HOMEWORK_MODELS = ['gpt-6.3-astra', 'gpt-6.1-sol', 'gpt-5.6-luna'] as const;
export type HomeworkModel = (typeof HOMEWORK_MODELS)[number];

export interface HomeworkGeneration {
  id: string;
  startedAt: string;
  durationMs: number;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted' | 'checking';
  requestedModel: HomeworkModel;
  actualModel: string | null;
  promptVersion: string;
  tokens: number | null;
  responseId: string | null;
  failureCode?: 'generation_output_unusable' | null;
}

export interface HomeworkAdminOverview {
  model: HomeworkModel;
  recent: HomeworkGeneration[];
}

export interface OrganizationQuota {
  asOf: string;
  status: 'reported' | 'unavailable' | 'unconfigured' | 'incomplete';
  larger: number | null;
  efficient: number | null;
}

export interface DraftGenerationStatus {
  status: HomeworkGeneration['status'];
  durationMs: number;
  failureCode?: HomeworkGeneration['failureCode'];
  result?: GenerateDraftResponse;
  delivery?: GeneratedDraftDelivery;
}

/**
 * What the server did with the draft of a generation started for an assignment.
 * - `pending`: the answer is stored and still has to be attached. Never generate again for it.
 * - `attached`: it is the assignment's current draft.
 * - `set_aside`: the assignment or its draft changed meanwhile, so it was saved next to them.
 */
export interface GeneratedDraftDelivery {
  state: 'pending' | 'attached' | 'set_aside';
  draftId: string | null;
}

/**
 * A generation that still needs attention: one that the server has to settle, whatever the assignment
 * points at now, or else the newest one of its current prompt or draft.
 */
export interface AssignmentGenerationSummary {
  runId: string;
  /** The prompt of this run. It can differ from the assignment's current one. */
  promptPackageId: string;
  /** `answered` has a stored answer that is not attached yet; rejoin the run to attach it. */
  status: 'running' | 'checking' | 'answered' | 'set_aside' | 'failed' | 'interrupted';
}

/** What a tab can safely do when it opens an assignment. */
export interface AssignmentGenerationRecovery {
  /** Running, or answered but not attached. Rejoin it instead of paying for another. */
  runId: string | null;
  /** The prompt of that run. */
  runPromptPackageId?: string;
  /**
   * A saved draft of the same lesson and context, or the version that a generation could not put in
   * place of the attached draft. Offer it; never attach it unasked.
   */
  draft: { id: string; promptPackageId: string } | null;
}

/** What the server lets the tutor do with an earlier version. Send back the one that was shown. */
export type AssignmentDraftVersionAction = 'restore' | 'use_as_basis';

/** One earlier version of an assignment's draft. Generations without an answer are not versions. */
export interface AssignmentDraftVersion {
  /** Opaque and safe in a URL. */
  id: string;
  /** Place in the whole history, counted from the oldest, so a newer version does not renumber it. */
  number: number;
  /** `saved` is a working draft that was replaced or left behind. It can hold the tutor's edits. */
  origin: 'generated' | 'saved';
  /** When the answer finished, or when the draft was last saved. */
  createdAt: string;
  /** The model that the provider reported, if it was recorded. */
  model: string | null;
  /** The working draft holds exactly this version. */
  current: boolean;
  /** False when the content was not kept. */
  available: boolean;
  /**
   * The lesson it was made from, compared with the current one.
   * - `unverified`: the same transcript, but its text at that time was not recorded.
   * - `changed`: the same transcript, edited since.
   * - `different`: another lesson source. Its content is not shown.
   */
  source: 'same' | 'unverified' | 'changed' | 'different';
  /**
   * Its notes, profile, material and lesson link, compared with the confirmed ones. `unconfirmed`
   * while the lesson or the context waits for confirmation.
   */
  context: 'same' | 'changed' | 'unconfirmed';
  canPreview: boolean;
  action: AssignmentDraftVersionAction | null;
}

/** Newest first. */
export interface AssignmentDraftVersionPage {
  versions: AssignmentDraftVersion[];
  nextCursor: string | null;
}

export interface AssignmentDraftVersionPreview {
  version: AssignmentDraftVersion;
  assignment: import('./assignment-v1.js').AssignmentV1;
  validationContext: import('./assignment-v1.js').AssignmentValidationContext;
}

export interface RestoreAssignmentDraftVersionRequest {
  action: AssignmentDraftVersionAction;
  expectedRevision: number;
  /** The working draft exactly as the tutor sees it. It is kept as a version. */
  expectedDraft: { id: string; workingVersion: number } | null;
  /** For `use_as_basis`: the prompt of the confirmed context, if it is not the assignment's yet. */
  promptPackageId?: string;
}

/** The restored version is the working draft, and Create has to be confirmed again. */
export interface RestoreAssignmentDraftVersionResponse {
  session: AssignmentSessionDto;
  draft: import('./assignment-artifact.js').AssignmentDraftDto;
}

export interface GenerateDraftRequest {
  runId?: string;
  promptPackageId: string;
  provider?: GenerationProvider;
  model?: string;
  maxOutputTokens?: number;
  stream?: boolean;
  /**
   * Makes the server save the draft and attach it to this assignment. Without it the client saves
   * the answer itself. Nothing is sent to the AI unless the assignment still matches. A draft that
   * is being replaced stays attached, with its own prompt, until the new one is ready.
   */
  assignment?: {
    sessionId: string;
    /** The exact draft that the tutor agreed to replace, or null when the assignment has none. */
    replaces: { draftId: string; workingVersion: number } | null;
  };
}

export interface GenerateDraftUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface GenerateDraftResponse {
  text: string;
  format?: import('./assignment-artifact.js').AssignmentFormat;
  assignment?: import('./assignment-v1.js').AssignmentV1;
  validationContext?: import('./assignment-v1.js').AssignmentValidationContext;
  provider: GenerationProvider;
  model: string;
  quota: GenerationQuotaView;
  usage?: GenerateDraftUsage;
  providerRequestId?: string;
  errorCategory?: GenerationErrorCategory;
  /** Present when the server saves the draft. The client must not save it again. */
  delivery?: GeneratedDraftDelivery;
}

export interface JobOptionsPayload {
  presets: string[];
  voiceAccents: string[];
  voices: VoiceOption[];
  uploadOptions: UploadOption[];
  ttsStrategies: TtsStrategyOption[];
  sttProviders?: SttProviderId[];
  defaultSttProvider?: SttProviderId;
  sttModelOptionsByProvider?: Partial<Record<SttProviderId, string[]>>;
  defaultSttModelByProvider?: Partial<Record<SttProviderId, string>>;
  ttsProviders?: TtsProviderId[];
  ttsModelOptionsByProvider?: Partial<Record<TtsProviderId, string[]>>;
  defaultTtsProvider?: TtsProviderId;
  defaultTtsModelByProvider?: Partial<Record<TtsProviderId, string>>;
  cefrLevels?: CefrLevel[];
  cefrDefault?: CefrLevel;
  generation?: GenerationOptionsPayload;
}

export interface LearningPresetProvenance {
  learningPresetId?: string | null;
  learningPresetVersion?: string | null;
  promptSnapshotVersion?: string | null;
  promptAlias?: string | null;
}

export interface SubmitJobRequest {
  md: string;
  learningPresetId?: string;
  withTts?: boolean;
  forceTts?: boolean;
  publishTarget?: PublishTarget;
  upload?: JobUploadOption;
  ttsStrategy?: TtsStrategy;
  ttsProvider?: TtsProviderId;
  ttsModel?: TtsModelId;
  voiceId?: string;
  voiceAccent?: string;
  autoPublish?: boolean;
}

export interface JobConfigOverrides {
  learningPresetId?: string;
  publishTarget?: PublishTarget;
  withTts?: boolean;
  forceTts?: boolean;
  ttsStrategy?: TtsStrategy;
  ttsProvider?: TtsProviderId;
  ttsModel?: TtsModelId | null;
  upload?: JobUploadOption;
  voiceId?: string;
  voiceAccent?: string;
  autoPublish?: boolean;
}

export type AssignmentConfirmedStep = 'student' | 'source' | 'context' | 'create' | 'share';

export type AssignmentInvalidatedArtifact = 'transcript' | 'prompt' | 'draft' | 'preview';

export interface ArtifactWorkingContentDto {
  workingVersion: number;
  contentHash: string;
}

export interface AssignmentConfirmedSnapshot {
  student: { studentId: string };
  source: {
    lessonId: string | null;
    recordingId: string;
    transcriptId: string;
    transcriptWorkingVersion: number;
    transcriptStorageUri: string;
    transcriptHash: string;
    sourceIdentityKind?: 'audio' | 'manual_transcript';
    sourceFingerprintScheme?: string;
    sourceFingerprint?: string;
  } | null;
  context: {
    teacherNotes: string | null;
    material?: AssignmentMaterial;
    /** Legacy provenance only; new confirmations omit standalone identity. */
    profileId?: string | null;
    profileRevisionId: string | null;
    profileRevisionHash: string | null;
  } | null;
  create: {
    promptPackageId: string;
    draftId: string;
    draftWorkingVersion: number;
    draftStorageUri: string;
    draftHash: string;
    artifact?: import('./assignment-artifact.js').AssignmentArtifactReference;
  } | null;
}

export interface AssignmentSessionDto {
  transcriptProcessing?: {
    availability?: import('./student-memory-availability.js').StudentMemoryAvailability;
    lessonMemory: 'not_requested' | 'pending' | 'ready' | 'failed' | 'superseded';
    snapshot: 'not_requested' | 'pending' | 'ready' | 'failed' | 'superseded';
    enrichment:
      | 'not_requested'
      | 'pending'
      | 'ready'
      | 'failed'
      | 'superseded'
      | 'not_eligible'
      | 'uncertain';
  };
  homeworkIntent: 'create' | 'none';
  transcriptCompletedAt: string | null;
  completionKind: 'homework' | 'transcript_only' | null;
  transcriptCompletionHistory: TranscriptCompletionEvent[];
  /** Backend-authoritative history classification; inspection must not trigger processing. */
  historicalReadOnly?: boolean;
  id: string;
  userId: string;
  studentId: string;
  lessonId: string | null;
  recordingId: string | null;
  transcriptId: string | null;
  promptPackageId: string | null;
  draftId: string | null;
  revision: number;
  confirmedStep: AssignmentConfirmedStep;
  confirmed: AssignmentConfirmedSnapshot;
  publishTarget: PublishTarget | null;
  selectedTtsProvider: TtsProviderId | null;
  selectedTtsStrategy: TtsStrategy | null;
  selectedTtsModel: string | null;
  selectedPreset: string | null;
  selectedGenerationProvider: GenerationProvider | null;
  selectedGenerationModel: string | null;
  teacherNotes: string | null;
  material?: AssignmentMaterial;
  selectedProfileId: string | null;
  selectedProfileRevisionId: string | null;
  selectedProfileRevisionHash: string | null;
  shareJobId: string | null;
  /**
   * Operation ID of the newest recording upload selected for this assignment and not attached yet.
   * It takes the place of the current source while it is shown; resolve it with
   * GET /recording-upload-operations/:id.
   */
  pendingSourceUploadId?: string | null;
  generation?: AssignmentGenerationSummary | null;
  createdAt: string;
  updatedAt: string;
}

/** Backend-owned Context authority for one assignment and its confirmed source. */
export interface AssignmentLearnerContextDto {
  assignmentSessionId: string;
  studentId: string;
  source: { recordingId: string; transcriptId: string; transcriptHash: string } | null;
  eligibility: 'eligible' | 'unknown_provenance' | 'already_enriched' | 'no_confirmed_source';
  state: 'not_applicable' | 'preparing' | 'completed' | 'failed';
  operationState:
    | 'waiting_evidence'
    | 'queued'
    | 'submitting'
    | 'result_ready'
    | 'succeeded'
    | 'failed'
    | 'uncertain'
    | 'superseded'
    | null;
  profile: {
    studentId: string;
    revisionId: string;
    revisionHash: string;
    content: string;
    structuredContent: unknown | null;
    updatedAt: string;
  } | null;
  pinned: {
    profileId: string | null;
    revisionId: string | null;
    revisionHash: string | null;
  } | null;
  confirmationAvailable: boolean;
  /** The analysis takes longer than usual: offer to go on without it. */
  analysisOverdue?: boolean;
  warning: 'enrichment_failed' | 'enrichment_uncertain' | null;
}

export interface AssignmentSessionListResponse {
  sessions: AssignmentSessionDto[];
  total: number;
  limit: number;
}

export interface ConfirmStudentAssignmentSessionRequest {
  requestId: string;
  studentId: string;
  lessonId?: string | null;
  expectedLessonPlannedCharge?: boolean | null;
  expectedLessonStatus?: StudentLessonStatus;
}

export interface UpdateAssignmentSessionRecoveryRequest {
  expectedRevision: number;
  expectedLessonPlannedCharge?: boolean | null;
  expectedLessonStatus?: StudentLessonStatus;
  patch: Partial<{
    homeworkIntent: 'create' | 'none';
    lessonId: string | null;
    recordingId: string | null;
    transcriptId: string | null;
    promptPackageId: string | null;
    draftId: string | null;
    publishTarget: PublishTarget | null;
    selectedTtsProvider: TtsProviderId | null;
    selectedTtsStrategy: TtsStrategy | null;
    selectedTtsModel: string | null;
    selectedPreset: string | null;
    selectedGenerationProvider: GenerationProvider | null;
    selectedGenerationModel: string | null;
    teacherNotes: string | null;
    material: AssignmentMaterial;
    selectedProfileRevisionId: string | null;
    selectedProfileRevisionHash: string | null;
  }>;
}

export interface AttachAssignmentSourceRequest {
  expectedRevision: number;
  recordingId: string;
  transcriptId: string;
}

export type AttachAssignmentSourceResponse =
  | { outcome: 'source_attached'; session: AssignmentSessionDto }
  | { outcome: 'existing_assignment_resumed'; session: AssignmentSessionDto };

export type ConfirmAssignmentSessionStepRequest =
  | {
      step: 'source';
      expectedRevision: number;
      lessonId: string | null;
      recordingId: string;
      transcriptId: string;
      transcriptWorkingVersion: number;
    }
  | {
      step: 'context';
      expectedRevision: number;
      teacherNotes: string | null;
      material?: AssignmentMaterial;
      profileRevisionId: string | null;
      profileRevisionHash: string | null;
      /** The tutor chose not to wait for the lesson analysis, which keeps running. */
      continueWithoutAnalysis?: true;
    }
  | {
      step: 'create';
      expectedRevision: number;
      promptPackageId: string;
      draftId: string;
      draftWorkingVersion: number;
    };

export interface ConfirmAssignmentSessionStepResponse {
  session: AssignmentSessionDto;
  invalidated: AssignmentInvalidatedArtifact[];
}

/** Immutable evidence of one exact-source finish operation, separate from current completion. */
export interface TranscriptCompletionEvent {
  completedAt: string;
  expectedRevision: number;
  resultingRevision: number;
  studentId: string;
  source: NonNullable<AssignmentConfirmedSnapshot['source']>;
}

export interface FinishTranscriptAssignmentSessionRequest {
  expectedRevision: number;
  lessonId: string | null;
  recordingId: string;
  transcriptId: string;
  transcriptWorkingVersion: number;
  transcriptHash: string;
}

export interface StartHomeworkAssignmentSessionRequest {
  expectedRevision: number;
}

export interface TranscriptAssignmentSessionResponse {
  session: AssignmentSessionDto;
}

export interface ConfirmAssignmentSessionShareRequest {
  expectedRevision: number;
  requestId: string;
}

export interface ConfirmAssignmentSessionShareResponse {
  session: AssignmentSessionDto;
  job: JobStatusDto;
}

export interface PublishAssignmentCorrectionRequest {
  artifact?: import('./assignment-artifact.js').AssignmentArtifactReference;
  requestId: string;
  draftId: string;
  draftWorkingVersion: number;
  draftHash: string;
}

export interface PublishAssignmentCorrectionResponse {
  job: JobStatusDto;
}

export interface AssignmentSessionConflictResponse {
  code: 'assignment_session_revision_conflict';
  session: AssignmentSessionDto;
}

export interface ArtifactWorkingConflictResponse {
  code: 'artifact_working_conflict';
  artifact: ArtifactWorkingContentDto;
}

export type RecentAssignmentItem =
  { kind: 'session'; session: AssignmentSessionDto } | { kind: 'job'; job: JobStatusDto };

export interface JobStatusDto {
  publication?: import('./assignment-artifact.js').AssignmentPublicationMetadata | null;
  jobId: string;
  assignmentSessionId?: string | null;
  studentId?: string | null;
  studentName?: string | null;
  lessonId?: string | null;
  md: string | null;
  mdStorageUri?: string | null;
  assignmentArtifact?: import('./assignment-artifact.js').AssignmentArtifactReference | null;
  assignmentRendererVersion?: number | null;
  pronunciationMode?:
    | 'shadow_sentence'
    | 'connected_speech'
    | 'intonation'
    | 'rhythm_chunking'
    | 'sentence_stress'
    | 'minimal_pair'
    | null;
  recordingId: string | null;
  transcriptId: string | null;
  promptPackageId: string | null;
  draftId: string | null;
  preset: string | null;
  learningPresetId?: string | null;
  learningPresetVersion?: string | null;
  promptSnapshotVersion?: string | null;
  promptAlias?: string | null;
  withTts: boolean | null;
  voiceId: string | null;
  upload: JobUploadOption | null;
  voiceAccent: string | null;
  forceTts: boolean | null;
  publishTarget: PublishTarget | null;
  ttsStrategy: TtsStrategy | null;
  ttsProvider?: TtsProviderId | null;
  ttsModel?: TtsModelId | null;
  autoPublish: boolean | null;
  htmlUrl: string | null;
  state: JobState;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  sourceJobId?: string | null;
  error: string | null;
  providerError?: VoiceProviderErrorDetails | null;
  manifestPath: string | null;
}

export interface JobListResponse {
  jobs: JobStatusDto[];
  total: number;
  limit: number;
  offset: number;
}

export interface JobSummaryResponse {
  total: number;
  byState: Record<JobState, number>;
  pendingApprovals: number;
  last7Days: {
    total: number;
    succeeded: number;
    failed: number;
  };
  tts: {
    enabled: number;
    succeeded: number;
  };
}

export type OpsHealthState = 'healthy' | 'degraded' | 'critical';

export type OpsActionId = 'backup_upload' | 'restore_drill_download_only';
export type OpsActionState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface OpsStatusResponse {
  checkedAtUtc: string;
  overall: {
    state: OpsHealthState;
    reasons: string[];
  };
  thresholds: {
    backupMaxAgeHours: number | null;
    integrityMaxAgeDays: number | null;
    drillMaxAgeDays: number | null;
  };
  backup: {
    state: OpsHealthState;
    reason: string;
    latestDumpKey: string | null;
    lastModifiedUtc: string | null;
    ageHours: number | null;
  };
  artifactIntegrity: {
    state: OpsHealthState;
    reason: string;
    lastReportUtc: string | null;
    ageDays: number | null;
    reportStatus: string | null;
    remoteDumpKey: string | null;
    result: string | null;
    checksumVerified: boolean;
  };
  restoreDrill: {
    state: OpsHealthState;
    reason: string;
    lastReportUtc: string | null;
    ageDays: number | null;
    reportStatus: string | null;
    remoteDumpKey: string | null;
    result: string | null;
    postgresVersion: string | null;
    restoreVerified: boolean;
    cleanupStatus: string | null;
    publicTableCount: number | null;
    schemaMigrationCount: number | null;
  };
}

export interface OpsActionRequest {
  action: OpsActionId;
  label?: string;
}

export interface OpsActionStatus {
  operationId: string;
  action: OpsActionId;
  state: OpsActionState;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  requestedBy: string | null;
  requestedByUserId: string | null;
  message: string | null;
  command: string;
  exitCode: number | null;
  stdoutTail: string | null;
  stderrTail: string | null;
}

export interface OpsActionListResponse {
  actions: OpsActionStatus[];
  total: number;
  limit: number;
  offset: number;
}

export type ReadinessMetricName =
  | 'publishSuccessRate'
  | 'medianPublishLatencyMs'
  | 'firstSessionSuccessProxy'
  | 'voiceValidationFailureRate'
  | 'voiceStrictMismatchRate'
  | 'voiceFallbackRate'
  | 'voiceProviderErrorRate';

export interface ReadinessMetricSource {
  source: string;
  window: string;
  calculation: string;
}

export type ReadinessMetricSourceMap = Record<ReadinessMetricName, ReadinessMetricSource>;

export interface ReadinessMetricsResponse {
  window: {
    from: string;
    to: string;
  };
  publishSuccess: {
    succeeded: number;
    failed: number;
    total: number;
    rate: number | null;
  };
  publishLatencyMs: {
    median: number | null;
    sampleSize: number;
  };
  firstSessionSuccessProxy: {
    successfulUsers: number;
    totalUsers: number;
    rate: number | null;
  };
  voiceAlignment?: {
    validationFailures: number;
    strictMismatches: number;
    providerErrors: number;
    providerErrorBreakdown: Partial<Record<VoiceProviderErrorCategory, number>>;
    fallbackSelections: number | null;
    reuseSelections: number | null;
  };
  sources: ReadinessMetricSourceMap;
}

export interface StudentSummaryResponse {
  items: {
    id: string;
    name: string;
    lastLessonAt: string | null;
    pendingDrafts: number;
  }[];
  total: number;
  limit: number;
  offset: number;
}

export type StudentLessonStatus = 'scheduled' | 'completed' | 'canceled' | 'no_show';
export type StudentCreditEventType = 'credit_added' | 'credit_consumed' | 'credit_adjusted';
export type StudentReminderType =
  'no_next_lesson' | 'low_balance' | 'payment_followup' | 'lesson_followup';
export type StudentReminderChannel = 'manual' | 'telegram' | 'email';
export type StudentReminderActionIntent = 'copy_text' | 'complete_lesson_and_start_assignment';
export type StudentLessonHomeworkStatus =
  | 'not_started'
  | 'not_planned'
  | 'session_in_progress'
  | 'draft_in_progress'
  | 'publication_failed'
  | 'publishing'
  | 'published'
  | 'memory_ready';

export interface StudentLessonHomeworkDto {
  status: StudentLessonHomeworkStatus;
  transcriptResultSessionId: string | null;
  /** Exact unfinished Share owner of the selected publishing job, when recovery is pending. */
  reservedShareSessionId?: string | null;
  assignmentSessionId: string | null;
  promptPackageId: string | null;
  draftId: string | null;
  jobId: string | null;
  homeworkMemoryEntryId: string | null;
  htmlUrl: string | null;
  updatedAt: string | null;
}
export interface StudentLessonPlanDto {
  studentId: string;
  workspaceId: string | null;
  /** Legacy metadata only. Workspace settings own the tutor clock and fresh scheduling. */
  timezone: string;
  defaultDurationMinutes: number;
  schedulingNotes: string | null;
  updatedAt: string | null;
}

export interface UpdateStudentLessonPlanRequest {
  /** @deprecated Compatibility metadata; omitted values preserve existing history. */
  timezone?: string;
  defaultDurationMinutes?: number;
  schedulingNotes?: string | null;
}

export interface StudentLessonDto {
  id: string;
  studentId: string;
  workspaceId: string | null;
  startsAt: string;
  timezone: string;
  durationMinutes: number;
  status: StudentLessonStatus;
  consumesCredit: boolean;
  /** Planned charge for a scheduled lesson; null means legacy intent is unknown. */
  plannedCharge: boolean | null;
  title: string | null;
  notes: string | null;
  creditEventId: string | null;
  historicalScheduleOrigin: Record<string, unknown>;
  schedulingSource: 'calendar' | 'unmanaged';
  calendarEventUrl: string | null;
  homework: StudentLessonHomeworkDto;
  createdAt: string;
  updatedAt: string;
}

export interface UpdateStudentLessonRequest {
  status?: 'completed' | 'no_show';
  consumesCredit?: boolean;
  plannedCharge?: boolean;
  expectedStatus?: StudentLessonStatus;
  expectedPlannedCharge?: boolean | null;
  skipHomeworkFollowup?: boolean;
  notes?: string | null;
}

export interface StudentCreditEventDto {
  id: string;
  studentId: string;
  workspaceId: string | null;
  eventType: StudentCreditEventType;
  quantityDelta: number;
  sourceLessonId: string | null;
  sourcePaymentId: string | null;
  note: string | null;
  voidedAt: string | null;
  createdAt: string;
}

export interface AddStudentPackageRequest {
  requestId?: string;
  lessons: number;
  note?: string | null;
  payment?: {
    amountMinor: number;
    currency: string;
    method?: string | null;
    receivedAt?: string;
    externalUrl?: string | null;
    receiptReference?: string;
    note?: string | null;
  } | null;
}

export interface AdjustStudentCreditsRequest {
  requestId?: string;
  quantityDelta: number;
  note?: string | null;
}

export interface StudentPaymentRecordDto {
  id: string;
  studentId: string;
  workspaceId: string | null;
  amountMinor: number;
  currency: string;
  method: string | null;
  receivedAt: string;
  externalUrl: string | null;
  receiptReference?: string;
  note: string | null;
  voidedAt: string | null;
  createdAt: string;
}

export interface RecordStudentPaymentRequest {
  requestId?: string;
  amountMinor: number;
  currency: string;
  method?: string | null;
  receivedAt?: string;
  externalUrl?: string | null;
  receiptReference?: string;
  note?: string | null;
}

export interface StudentCreditSummaryDto {
  purchased: number;
  consumed: number;
  adjustments: number;
  remaining: number;
  lowBalanceThreshold: number;
  isLow: boolean;
  isNegative: boolean;
}

export interface StudentReminderRecommendationDto {
  type: StudentReminderType;
  channel: StudentReminderChannel;
  severity: 'info' | 'attention' | 'urgent';
  actionIntent: StudentReminderActionIntent;
  lessonId?: string | null;
  lessonStatus?: StudentLessonStatus | null;
  lessonConsumesCredit?: boolean | null;
  lessonSummary?: StudentReminderLessonSummaryDto | null;
  title: string;
  message: string;
  copyText: string;
}

export interface StudentReminderLessonSummaryDto {
  lessonId: string;
  startsAt: string | null;
  durationMinutes: number | null;
  title: string | null;
}

export interface StudentLatestHiddenReminderDto {
  type: Extract<StudentReminderType, 'lesson_followup'>;
  lessonId: string;
  hiddenAt: string | null;
  lessonSummary: StudentReminderLessonSummaryDto | null;
}

export type StudentLessonWindow = 'recent' | 'upcoming';

export interface StudentLessonPageResponse {
  items: StudentLessonDto[];
  /** Opaque, student/window/day/timezone-bound keyset cursor. Null means exhausted. */
  nextCursor: string | null;
}

export interface StudentLessonWindowsDto {
  timezone: string;
  /** Workspace-local calendar date; all windows share this initial boundary. */
  date: string;
  today: StudentLessonDto[];
  recent: StudentLessonPageResponse;
  upcoming: StudentLessonPageResponse;
}

export interface StudentScheduleBillingSurfaceResponse {
  studentId: string;
  workspaceId: string | null;
  lessonPlan: StudentLessonPlanDto;
  nextLesson: StudentLessonDto | null;
  /** @deprecated Legacy descending 30-row read, retained unchanged for API compatibility.
   * Use lessonWindows for lesson checks and GET /students/:id/lessons/:lessonId for exact links. */
  lessons: StudentLessonDto[];
  lessonWindows: StudentLessonWindowsDto;
  creditSummary: StudentCreditSummaryDto;
  creditEvents: StudentCreditEventDto[];
  payments: StudentPaymentRecordDto[];
  paymentReferenceRequired?: boolean;
  reminders: StudentReminderRecommendationDto[];
  latestHiddenReminder: StudentLatestHiddenReminderDto | null;
  /** IDs in the initial Today and Recent windows with a hidden lesson follow-up. */
  hiddenLessonFollowupIds?: string[];
}

export interface BusinessSettingsDto {
  workspaceId: string;
  defaultCurrency: string;
  defaultLessonRateMinor: number;
  defaultLessonDurationMinutes: number;
  timezone: string;
  forecastHorizonDays: number;
  noShowRateBasisPoints: number;
  cancellationRateBasisPoints: number;
  topUpThreshold: number;
  teacherDisplayName: string | null;
  updatedAt: string | null;
}

export interface UpdateBusinessSettingsRequest {
  defaultCurrency?: string;
  defaultLessonRateMinor?: number;
  defaultLessonDurationMinutes?: number;
  timezone?: string;
  forecastHorizonDays?: number;
  noShowRateBasisPoints?: number;
  cancellationRateBasisPoints?: number;
  topUpThreshold?: number;
  teacherDisplayName?: string | null;
}

export interface BusinessLessonDto extends StudentLessonDto {
  studentName: string;
  studentScheduleBillingPath: string;
}

export interface BusinessReminderDto extends StudentReminderRecommendationDto {
  studentId: string;
  studentName: string;
  studentScheduleBillingPath: string;
  remainingCredits: number;
}

export interface BusinessLatestHiddenReminderDto extends StudentLatestHiddenReminderDto {
  studentId: string;
  studentName: string;
  studentScheduleBillingPath: string;
}

export interface BusinessCreditAlertDto {
  studentId: string;
  studentName: string;
  studentScheduleBillingPath: string;
  remainingCredits: number;
  lowBalanceThreshold: number;
  severity: 'attention' | 'urgent';
  upcomingChargeableLessons: number;
}

export interface BusinessPaymentSummaryDto {
  studentId: string;
  studentName: string;
  studentScheduleBillingPath: string;
  amountMinor: number;
  currency: string;
  receivedAt: string;
  method: string | null;
}

export interface BusinessScheduleSurfaceResponse {
  workspaceId: string;
  from: string;
  to: string;
  generatedAt: string;
  settings: BusinessSettingsDto;
  today: BusinessLessonDto[];
  lessons: BusinessLessonDto[];
  reminders: BusinessReminderDto[];
  latestHiddenReminder: BusinessLatestHiddenReminderDto | null;
  creditAlerts: BusinessCreditAlertDto[];
  recentPayments: BusinessPaymentSummaryDto[];
}

export interface BusinessStatsCurrencyExclusionDto {
  currency: string;
  amountMinor: number;
  paymentCount: number;
}

export interface BusinessStatsPipelineItemDto {
  studentId: string;
  studentName: string;
  studentScheduleBillingPath: string;
  remainingCredits: number;
  upcomingChargeableLessons: number;
  severity: 'attention' | 'urgent';
}

export interface BusinessStatsSurfaceResponse {
  workspaceId: string;
  month: string;
  generatedAt: string;
  settings: BusinessSettingsDto;
  currency: string;
  collectedMinor: number;
  earnedMinor: number;
  scheduledGrossMinor: number;
  forecastMinor: number;
  riskAdjustmentMinor: number;
  completedLessons: number;
  taughtMinutes: number;
  scheduledLessons: number;
  scheduledMinutes: number;
  noShowLessons: number;
  canceledLessons: number;
  forecastFrom: string;
  forecastTo: string;
  excludedCurrencies: BusinessStatsCurrencyExclusionDto[];
  pipeline: BusinessStatsPipelineItemDto[];
  risks: BusinessStatsPipelineItemDto[];
}

export interface StudentProfileDto {
  id: string;
  student: string;
  dbId?: string | null;
  pageParentId?: string | null;
  colorPreset?: string | null;
  voices?: Record<string, string>;
  manifestPreset?: string | null;
  accentPreference?: string | null;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archiveReason?: string | null;
}

export interface StudentProfileListResponse {
  items: StudentProfileDto[];
  total: number;
  limit: number;
  offset: number;
  order: 'asc' | 'desc';
}

export type ContentSource = 'generate' | 'authentic';
export type StudyTextType = 'monologue' | 'dialogue';
export type SpeakerGender = 'male' | 'female' | 'neutral' | 'child';
export type SpeakerAge =
  'child' | 'teen' | 'young' | 'adult' | 'middle_aged' | 'senior' | 'universal';

export interface SpeakerProfile {
  id: string;
  display_name?: string;
  role?: string;
  persona?: string;
  voice_direction?: string;
  gender?: SpeakerGender;
  age?: SpeakerAge;
  accent?: string;
  /** @deprecated Authored profiles should use stable persona text instead. */
  style?: string;
  /** @deprecated Use operator voice routing configuration instead. */
  voice?: string;
  [k: string]: unknown;
}

export interface VoiceSelectionDiagnostics {
  selectionReason: string;
  capabilityMatches?: string[];
  capabilityMismatches?: string[];
}

export type VoiceProviderErrorCategory =
  | 'invalid_voice_id'
  | 'unsupported_voice_capability'
  | 'provider_rate_limit'
  | 'provider_timeout'
  | 'provider_contract_error';

export interface VoiceProviderErrorDetails {
  category: VoiceProviderErrorCategory;
  message: string;
  providerStatus?: number;
  actionableHint?: string;
}

export interface AssignmentValidationResponse {
  ok: boolean;
  errors: string[];
  warnings: string[];
  meta?: Pick<
    import('./assignment-v1.js').AssignmentV1['metadata'],
    'title' | 'student' | 'level' | 'topic'
  >;
}

export type JobEventType = 'job_created' | 'job_state_changed';

export interface JobEventPayload {
  manifestPath?: string | null;
  error?: string | null;
  finishedAt?: string | null;
  ttsStrategy?: TtsStrategy | null;
  learningPresetId?: string | null;
  md?: string | null;
  mdStorageUri?: string | null;
  assignmentArtifact?: import('./assignment-artifact.js').AssignmentArtifactReference | null;
  assignmentRendererVersion?: number | null;
  htmlUrl?: string | null;
  publishTarget?: PublishTarget | null;
  recordingId?: string | null;
  transcriptId?: string | null;
}

export interface JobEventMessage {
  type: JobEventType;
  jobId: string;
  state: JobState;
  payload?: JobEventPayload;
}

export type RecordingEventType = 'recording_state_changed';

export interface RecordingEventMessage extends RecordingDto {
  type: RecordingEventType;
}

export type StreamEventMessage = JobEventMessage | RecordingEventMessage;

export interface VersionMetaResponse {
  repoVersion: string;
  contracts: ContractVersionRegistry & {
    dbMigrationHead: string;
  };
}

export * from './assignment-artifact.js';
export * from './assignment-domain.js';
export * from './assignment-inline.js';
export * from './assignment-projection.js';
export * from './assignment-v1.js';
export * from './calendar.js';
export * from './calendar-connection.js';
export * from './contract-versions.js';
export * from './errors.js';
// Job actions exports
export * from './job-actions.js';
export * from './observability.js';
export * from './student-activity.js';
export * from './student-profile-maintenance.js';
