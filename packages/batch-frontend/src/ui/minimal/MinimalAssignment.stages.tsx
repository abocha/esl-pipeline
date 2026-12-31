import type { LucideIcon } from 'lucide-react';
import {
  AudioLines,
  BarChart3,
  BookOpenText,
  Check,
  ChevronRight,
  Circle,
  FileText,
  Heart,
  LoaderCircle,
  MessageSquareText,
  NotebookText,
  Star,
  Target,
  TrendingUp,
  TriangleAlert,
} from 'lucide-react';
import React from 'react';
import type { Accept } from 'react-dropzone';
import { Link, useInRouterContext } from 'react-router-dom';

import {
  type AssignmentMaterial,
  type AssignmentValidationContext,
  emptyAssignmentMaterial,
} from '@esl-pipeline/contracts';

import type {
  AssignmentValidationResponse,
  AudioInputTopology,
  JobStatus,
  RecordingListItem,
  RecordingTranscriptResponse,
  SttProvider,
  StudentOption,
} from '../../utils/api';
import { getRecordingProductLabel } from '../../utils/recording-state';
import { HomeworkDelivery, HomeworkNextSteps } from '../assignments/HomeworkDelivery';
import { DropZone } from '../shared/DropZone';
import { UploadProgress } from '../shared/UploadProgress';
import { useStudioV2 } from '../studio-v2/StudioV2Context';
import { LoadingPlaceholder } from '../system/LoadingPlaceholder';
import { ProductButton } from '../system/ProductButton';
import { AssignmentEditor } from './AssignmentEditor';
import { AssignmentMaterialForm } from './AssignmentMaterialForm';
import type { GenerationFailure } from './generation-failure';
import type { HomeworkProgress } from './homework-progress';
import type { RecentAssignmentItem } from './MinimalAssignment.entry-state';
import { getTranscriptUnexpectedCharacterWarnings } from './MinimalAssignment.transcript-warnings';

export type WorkflowStageId = 'start' | 'source' | 'context' | 'assignment' | 'review' | 'advanced';
export type WorkflowStageStatus = 'current' | 'complete' | 'available' | 'locked';
export type StartStageMode = 'idle' | 'resume' | 'start';

export interface WorkflowStage {
  id: WorkflowStageId;
  title: string;
  description: string;
  status: WorkflowStageStatus;
}

export interface CurrentAssignmentCard {
  title: string;
  statusLabel: string;
  statusTone: 'success' | 'progress' | 'warning' | 'neutral';
  meta: string[];
  supportLabel: string;
}

interface WorkflowOverviewProps {
  currentStepTitle: string;
  stages: WorkflowStage[];
}

interface StageSectionProps {
  stage: WorkflowStage;
  actions?: React.ReactNode;
  eyebrow?: string;
  sectionRef?: React.Ref<HTMLElement>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  guidance?: React.ReactNode;
  children: React.ReactNode;
}

interface StartStageSectionProps {
  stage: WorkflowStage;
  sectionRef?: React.Ref<HTMLElement>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  mode: StartStageMode;
  selectedStudentName: string | null;
  onStartNewAssignment: () => void;
  onShowResumeChoice: () => void;
  onResumeSelectedAssignment: () => Promise<void>;
  resumeLoading: boolean;
  selectedResumeJobId: string;
  onSelectedResumeJobIdChange: (value: string) => void;
  resumeJobItems: RecentAssignmentItem[];
  totalResumeJobs: number;
  canToggleResumeJobs: boolean;
  showAllResumeJobs: boolean;
  onToggleShowAllResumeJobs: () => void;
  resumeError: string | null;
  currentJobStatus: JobStatus | null;
  currentAssignmentCard: CurrentAssignmentCard | null;
  publishUrl: string | null | undefined;
  publishLabel: string;
  publishPending: string;
}

interface SourceStageSectionProps {
  stage: WorkflowStage;
  sectionRef?: React.Ref<HTMLElement>;
  studentSelectRef?: React.Ref<HTMLSelectElement>;
  studentOptions: StudentOption[];
  studentOptionsError: string | null;
  selectedStudentId: string;
  onSelectedStudentIdChange: (value: string) => void;
  linkedLessonId?: string | null;
  lessonSuggestions: { id: string; label: string }[];
  lessonSuggestionsError: string | null;
  onSelectLessonSuggestion: (lessonId: string) => void;
  selectedSttProvider: SttProvider;
  sttProviderOverrideActive: boolean;
  selectedAudioTopology: AudioInputTopology;
  onSelectedSttProviderChange: (provider: SttProvider | 'auto') => void;
  onSelectedAudioTopologyChange: (topology: AudioInputTopology) => void;
  sttProviders: readonly SttProvider[];
  formatSttProviderLabel: (provider: SttProvider) => string;
  recordingFileAccept: Accept;
  uploading: boolean;
  replacingAudio: boolean;
  canReplaceAudio: boolean;
  selectedFileName: string | null;
  uploadProgress: number;
  onFiles: (files: File[]) => void;
  onBeginAudioReplacement: () => void;
  onCancelAudioReplacement: () => void;
  onCancelUpload: () => void;
  canRetryUpload: boolean;
  onRetryUpload: () => void;
  uploadError: string | null;
  uploadCacheNotice: string | null;
  recording: RecordingListItem | null;
  transcriptProvider: RecordingTranscriptResponse['sttProvider'] | null;
  recordingError: string | null;
  transcriptStatus: 'idle' | 'loading' | 'processing' | 'ready' | 'failed';
  transcriptError: string | null;
  transcriptReady: boolean;
  transcriptText: string;
  onTranscriptTextChange: (value: string) => void;
  transcriptDirty: boolean;
  transcriptSaving: boolean;
  mixedSpeakerRoles: { speaker: number; role: 'teacher' | 'student' | '' }[];
  onMixedSpeakerRoleChange: (speaker: number, role: 'teacher' | 'student' | '') => void;
  hideStudentSelection?: boolean;
  homeworkChoice?: React.ReactNode;
  readOnly?: boolean;
}

interface ContextStageSectionProps {
  stage: WorkflowStage;
  sectionRef?: React.Ref<HTMLElement>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  studentId: string;
  studentName: string | null;
  selectedProfileId: string;
  profilePreview: {
    studentId: string;
    overallLevel: string | null;
    primaryGoals: string[];
    communicationContexts: string[];
    stableStrengths: string[];
    persistentChallenges: string[];
    studyPreferences: string[];

    interests?: string[];

    durableConstraints?: string[];

    goalsAndContexts: string[];
    strengthsAndChallenges: string[];
    teacherNoteSnippet: string | null;
    updatedAt: string | null;
  } | null;
  profileRevisionError: string | null;
  learnerContext: import('../../utils/api').AssignmentLearnerContext | null;

  material?: AssignmentMaterial;

  onMaterialChange?: (value: AssignmentMaterial) => void;

  sessionId?: string | null;

  active?: boolean;

  materialAttempted?: boolean;

  materialFetchEpoch?: number;

  onRetryContext?: () => void;
  onContinueWithoutAnalysis?: () => void;

  teacherNotes: string;
  onTeacherNotesChange: (value: string) => void;
  readOnly?: boolean;
}

interface ProfileDossierSection {
  id: string;
  title: string;
  icon: LucideIcon;
  items?: string[];
  body?: string | null;
  badge?: string | null;
}

function compactDossierItems(items: readonly string[]): string[] {
  return items.map((item) => item.trim()).filter(Boolean);
}

function getProfileInitials(name: string | null): string {
  const words = name?.trim().split(/\s+/).filter(Boolean) ?? [];
  if (words.length === 0) return 'LP';
  return words
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? '')
    .join('');
}

function buildCurrentProfileDossierSections(
  profilePreview: NonNullable<ContextStageSectionProps['profilePreview']>,
): ProfileDossierSection[] {
  return [
    {
      id: 'level',
      title: 'Level',
      icon: BarChart3,
      body: profilePreview.overallLevel ? 'Current profile level' : 'Not set yet',
      badge: profilePreview.overallLevel ?? 'Not set',
    },
    {
      id: 'goals',
      title: 'Goals',
      icon: Target,
      items: compactDossierItems(profilePreview.primaryGoals),
    },
    {
      id: 'communication-contexts',
      title: 'Communication contexts',
      icon: MessageSquareText,
      items: compactDossierItems(profilePreview.communicationContexts),
    },
    {
      id: 'strengths',
      title: 'Strengths',
      icon: Star,
      items: compactDossierItems(profilePreview.stableStrengths),
    },
    {
      id: 'challenges',
      title: 'Challenges',
      icon: TrendingUp,
      items: compactDossierItems(profilePreview.persistentChallenges),
    },
    {
      id: 'study-preferences',
      title: 'Study preferences',
      icon: BookOpenText,
      items: compactDossierItems(profilePreview.studyPreferences),
    },

    {
      id: 'interests',
      title: 'Interests',
      icon: Heart,
      items: compactDossierItems(profilePreview.interests ?? []),
    },

    {
      id: 'constraints',
      title: 'Durable constraints',
      icon: BookOpenText,
      items: compactDossierItems(profilePreview.durableConstraints ?? []),
    },

    {
      id: 'teacher-note',
      title: 'Teacher note',
      icon: NotebookText,
      body: profilePreview.teacherNoteSnippet,
    },
  ];
}

interface AssignmentStageSectionProps {
  onEditorContinue?: () => void;
  editorContinueDisabled?: boolean;
  editorSessionKey?: number;
  editorValidationContext?: AssignmentValidationContext;
  savingDraft?: boolean;
  draftConflict?: boolean;
  savedDraftText?: string;
  onRetrySave?: () => void;
  onReconcileDraft?: (choice: 'local' | 'saved') => void;
  stage: WorkflowStage;
  sectionRef?: React.Ref<HTMLElement>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  generateDraftButtonRef?: React.Ref<HTMLButtonElement>;
  transcriptReady: boolean;
  promptLoading: boolean;
  promptOptionsReady: boolean;
  promptError: string | null;
  validating: boolean;
  draftDirty: boolean;
  generationOptionsAvailable: boolean;
  onGenerateAssignment: () => void;
  onRestoreDraft?: () => void;
  generatingDraft: boolean;
  generationProgress?: HomeworkProgress | null;
  generationBlockedByQuota: boolean;
  generationQuotaBlockedReason: string | null;
  generationError: GenerationFailure | null;
  generationSuccess: string | null;
  draftText: string;
  onDraftTextChange: (value: string) => void;
  validation: AssignmentValidationResponse | null;
  validationError: string | null;
  draftError: string | null;
  structuredDraft?: boolean;
  readOnly?: boolean;
  allowGenerate?: boolean;
}

interface ReviewStageSectionProps {
  stage: WorkflowStage;
  sectionRef?: React.Ref<HTMLElement>;
  headingRef?: React.Ref<HTMLHeadingElement>;
  previewButtonRef?: React.Ref<HTMLButtonElement>;
  onPublish: () => void;
  shareAvailable: boolean;
  onCancelJob: () => void;
  canPublishWithPreview: boolean;
  cancelEnabled: boolean;
  actionBusy: 'rerun' | 'cancel' | null;
  publishing: boolean;
  previewing: boolean;
  onPreviewDraft: () => void;
  draftHasContent: boolean;
  previewReadyForCurrentDraft: boolean;
  previewError: string | null;
  previewHtml: string | null;
  publishError: string | null;
  jobActionFeedback?: string | null;
  currentJobStatus: JobStatus | null;
  jobFailureReason: string | null;
  jobReady: boolean;
  publishUrl: string | null | undefined;
  completedReferenceMode?: boolean;
  historicalReadOnly?: boolean;
  correctionAvailable?: boolean;
  publicationRecoveryAvailable?: boolean;
  correctionMode?: boolean;
  correctionPublishing?: boolean;
  correctionError?: string | null;
  correctionCanPublish?: boolean;
  savedUnpublishedChanges?: boolean;
  onCopyPublishedUrl?: (url: string) => void;
  onEnterCorrection?: () => void;
  onRetryPublication?: () => void;
  onCheckPublication?: () => void;
  onExitCorrection?: () => void;
  onPublishCorrection?: () => void;
  studentName?: string | null;
  /** The lesson this homework belongs to, when it has one. */
  lessonPath?: string;
}

function formatWorkflowStageStatusLabel(status: WorkflowStageStatus): string {
  if (status === 'complete') return 'Done';
  if (status === 'current') return 'Now';
  if (status === 'available') return 'Available';
  return 'Locked';
}

export function WorkflowOverview({ currentStepTitle, stages }: WorkflowOverviewProps) {
  return (
    <section className="minimal-overview" aria-labelledby="assignment-builder-title">
      <div className="minimal-overview-header">
        <div className="minimal-overview-copy">
          <h1 id="assignment-builder-title">Build and share a lesson assignment</h1>
        </div>
        <div className="minimal-stage-state is-current">Current focus: {currentStepTitle}</div>
      </div>

      <ol className="minimal-stage-list" aria-label="Assignment progress">
        {stages.map((stage, index) => (
          <li key={stage.id} className={`minimal-stage-item is-${stage.status}`}>
            <span className="minimal-stage-step" aria-hidden="true">
              {index + 1}
            </span>
            <div className={`minimal-stage-state is-${stage.status}`}>
              {formatWorkflowStageStatusLabel(stage.status)}
            </div>
            <span className="minimal-stage-name">{stage.title}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

function StageGuidance({ children }: { children: React.ReactNode }) {
  return (
    <div className="minimal-stage-guidance" role="note">
      {children}
    </div>
  );
}

export function StageSection({
  stage,
  actions,
  eyebrow,
  sectionRef,
  headingRef,
  guidance,
  children,
}: StageSectionProps) {
  const isLocked = stage.status === 'locked';
  const showStageChrome = stage.id === 'start' || stage.id === 'advanced';
  const stageActions = isLocked ? null : actions;
  const stageGuidance = isLocked ? null : guidance;
  const stageContent = isLocked ? null : children;

  return (
    <section ref={sectionRef} className={`minimal-section minimal-stage-card is-${stage.status}`}>
      <div className="minimal-stage-header">
        <div className="minimal-stage-header-copy">
          {eyebrow ? <p className="minimal-stage-eyebrow">{eyebrow}</p> : null}
          <h2 ref={headingRef} tabIndex={-1}>
            {stage.title}
          </h2>
          {showStageChrome && stage.description ? <p>{stage.description}</p> : null}
        </div>
        <div className="minimal-stage-header-actions">
          {showStageChrome ? (
            <span className={`minimal-stage-state is-${stage.status}`}>
              {formatWorkflowStageStatusLabel(stage.status)}
            </span>
          ) : null}
          {stageActions}
        </div>
      </div>
      {stageGuidance ? <StageGuidance>{stageGuidance}</StageGuidance> : null}
      {stageContent}
    </section>
  );
}

export function StartStageSection({
  stage,
  sectionRef,
  headingRef,
  mode,
  selectedStudentName,
  onStartNewAssignment,
  onShowResumeChoice,
  onResumeSelectedAssignment,
  resumeLoading,
  selectedResumeJobId,
  onSelectedResumeJobIdChange,
  resumeJobItems,
  totalResumeJobs,
  canToggleResumeJobs,
  showAllResumeJobs,
  onToggleShowAllResumeJobs,
  resumeError,
  currentJobStatus,
  currentAssignmentCard,
  publishUrl,
  publishLabel,
  publishPending,
}: StartStageSectionProps) {
  const showResumePanel = mode === 'resume';
  const [isChangingSetup, setIsChangingSetup] = React.useState(false);
  const setupResolved = mode === 'start' || (mode === 'resume' && Boolean(currentAssignmentCard));
  const showSetupChoices = mode === 'idle' || isChangingSetup || !setupResolved;
  const setupTitle = mode === 'resume' ? 'Resumed assignment' : 'New assignment';
  const setupDescription =
    mode === 'start' && selectedStudentName
      ? `Starting a new assignment for ${selectedStudentName}.`
      : mode === 'start'
        ? 'Starting a new assignment.'
        : 'Continuing saved assignment work.';
  const displayedStage = showSetupChoices
    ? stage
    : { ...stage, title: setupTitle, description: setupDescription };

  React.useEffect(() => {
    if (resumeError && mode === 'resume') {
      setIsChangingSetup(true);
    }
  }, [mode, resumeError]);

  const handleStartNewAssignment = () => {
    onStartNewAssignment();
    setIsChangingSetup(false);
  };

  const handleShowResumeChoice = () => {
    setIsChangingSetup(true);
    onShowResumeChoice();
  };

  const handleResumeSelectedAssignment = async () => {
    await onResumeSelectedAssignment();
    setIsChangingSetup(false);
  };

  return (
    <StageSection
      stage={displayedStage}
      actions={
        showSetupChoices ? null : (
          <button
            type="button"
            className="product-button product-button--quiet"
            onClick={() => setIsChangingSetup(true)}
          >
            Change assignment setup
          </button>
        )
      }
      eyebrow={showSetupChoices ? undefined : 'Assignment setup'}
      sectionRef={sectionRef}
      headingRef={headingRef}
    >
      <div className="minimal-stage-layout">
        {showSetupChoices ? (
          <div className="minimal-stage-panel">
            <div className="minimal-choice-grid" aria-label="Assignment start options">
              <button
                type="button"
                aria-pressed={showResumePanel}
                className={`minimal-choice-card${showResumePanel ? ' is-selected' : ''}`}
                onClick={handleShowResumeChoice}
              >
                <span className="minimal-choice-eyebrow">Resume</span>
                <span className="minimal-choice-title">Resume recent work</span>
              </button>
              <button
                type="button"
                aria-pressed={mode === 'start'}
                className={`minimal-choice-card${mode === 'start' ? ' is-selected' : ''}`}
                onClick={handleStartNewAssignment}
              >
                <span className="minimal-choice-eyebrow">New</span>
                <span className="minimal-choice-title">Start new assignment</span>
              </button>
            </div>

            {showResumePanel ? (
              <div className="minimal-resume-list-block">
                <div className="minimal-stage-panel-header">
                  <div className="minimal-stage-panel-title">
                    <h3>Recent assignments</h3>
                  </div>
                  <div className="minimal-inline">
                    <button
                      type="button"
                      className="minimal-primary minimal-guided-button"
                      onClick={() => void handleResumeSelectedAssignment()}
                      disabled={!selectedResumeJobId || resumeLoading}
                    >
                      {resumeLoading ? 'Opening assignment...' : 'Resume selected assignment'}
                    </button>
                  </div>
                </div>
                {resumeJobItems.length > 0 ? (
                  <>
                    <div className="minimal-list-heading">
                      <span className="minimal-muted">
                        {resumeJobItems.length === totalResumeJobs
                          ? `${totalResumeJobs} ${totalResumeJobs === 1 ? 'assignment' : 'assignments'}`
                          : `${resumeJobItems.length} of ${totalResumeJobs} assignments`}
                      </span>
                    </div>
                    <div
                      className="minimal-resume-list"
                      role="listbox"
                      aria-label="Recent assignments"
                      aria-busy={resumeLoading}
                    >
                      {resumeJobItems.map((job) => (
                        <button
                          key={job.id}
                          type="button"
                          role="option"
                          aria-selected={job.selected}
                          className={`minimal-resume-card minimal-resume-card--${job.statusTone}${
                            job.selected ? ' minimal-resume-card--selected' : ''
                          }`}
                          onClick={() => onSelectedResumeJobIdChange(job.id)}
                        >
                          <span className="minimal-resume-card-leading" aria-hidden="true" />
                          <span className="minimal-resume-card-main">
                            <span className="minimal-resume-card-head">
                              <span className="minimal-resume-card-title">{job.learnerName}</span>
                              <span
                                className={`minimal-status-pill minimal-status-pill--${job.statusTone}`}
                              >
                                {job.statusLabel}
                              </span>
                            </span>
                            <span className="minimal-resume-card-subtitle">
                              {job.activityLabel}
                            </span>
                            <span className="minimal-resume-card-meta">
                              <span>{job.timeLabel}</span>
                              <span>{job.outcomeLabel}</span>
                            </span>
                          </span>
                        </button>
                      ))}
                    </div>
                    {canToggleResumeJobs ? (
                      <button
                        type="button"
                        className="minimal-text-action"
                        onClick={onToggleShowAllResumeJobs}
                      >
                        {showAllResumeJobs ? 'Show fewer assignments' : 'Show more assignments'}
                      </button>
                    ) : null}
                  </>
                ) : (
                  <p className="minimal-muted">No saved assignments yet.</p>
                )}
              </div>
            ) : null}

            {resumeError ? <p className="minimal-error">{resumeError}</p> : null}
          </div>
        ) : null}

        {currentJobStatus?.jobId && currentAssignmentCard ? (
          <div className="minimal-pinned-job">
            <div className="minimal-stage-panel-header">
              <div className="minimal-stage-panel-title">
                <div className="minimal-pinned-job-headline">
                  <h3>{currentAssignmentCard.title}</h3>
                  <span
                    className={`minimal-status-pill minimal-status-pill--${currentAssignmentCard.statusTone}`}
                  >
                    {currentAssignmentCard.statusLabel}
                  </span>
                </div>
              </div>
            </div>
            <div className="minimal-pinned-job-meta">
              {currentAssignmentCard.meta.map((item) => (
                <span key={item}>{item}</span>
              ))}
              <span className="minimal-muted">{currentAssignmentCard.supportLabel}</span>
              {publishUrl ? (
                <a href={publishUrl} target="_blank" rel="noreferrer">
                  {publishLabel}
                </a>
              ) : (
                <span className="minimal-muted">{publishPending}</span>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </StageSection>
  );
}

export function SourceStageSection({
  stage,
  sectionRef,
  studentSelectRef,
  studentOptions,
  studentOptionsError,
  selectedStudentId,
  onSelectedStudentIdChange,
  linkedLessonId,
  lessonSuggestions,
  lessonSuggestionsError,
  onSelectLessonSuggestion,
  selectedSttProvider,
  sttProviderOverrideActive,
  selectedAudioTopology,
  onSelectedSttProviderChange,
  onSelectedAudioTopologyChange,
  sttProviders,
  formatSttProviderLabel,
  recordingFileAccept,
  uploading,
  replacingAudio,
  canReplaceAudio,
  selectedFileName,
  uploadProgress,
  onFiles,
  onBeginAudioReplacement,
  onCancelAudioReplacement,
  onCancelUpload,
  canRetryUpload,
  onRetryUpload,
  uploadError,
  uploadCacheNotice,
  recording,
  transcriptProvider,
  recordingError,
  transcriptStatus,
  transcriptError,
  transcriptReady,
  transcriptText,
  onTranscriptTextChange,
  transcriptDirty,
  transcriptSaving,
  mixedSpeakerRoles,
  onMixedSpeakerRoleChange,
  hideStudentSelection = false,
  homeworkChoice,
  readOnly = false,
}: SourceStageSectionProps) {
  const recordingProductLabel = getRecordingProductLabel(recording, uploading, uploadProgress);
  const ordinaryTwoSpeakerMapping =
    mixedSpeakerRoles.length === 2 &&
    mixedSpeakerRoles[0]?.speaker !== mixedSpeakerRoles[1]?.speaker;
  const unexpectedTranscriptCharacters =
    transcriptReady && transcriptText
      ? getTranscriptUnexpectedCharacterWarnings(transcriptText)
      : [];

  if (stage.status === 'locked') return null;
  const preparing = recordingProductLabel === 'Preparing transcript';
  const needsAttention =
    recordingProductLabel === 'Recording needs attention' || Boolean(recordingError);
  const loadingTranscript =
    !preparing &&
    !needsAttention &&
    !transcriptReady &&
    (transcriptStatus === 'loading' || recording?.productState === 'ready');
  const transcriptLoadFailed = transcriptStatus === 'failed' && !needsAttention;
  const showTranscript = transcriptReady || loadingTranscript || transcriptLoadFailed;

  return (
    <section ref={sectionRef} className="lesson-source-body minimal-block">
      <div className="minimal-block">
        {!hideStudentSelection ? (
          <label className="minimal-select">
            Student
            <select
              ref={studentSelectRef}
              className={
                stage.status === 'current' && !selectedStudentId
                  ? 'minimal-guided-field'
                  : undefined
              }
              value={selectedStudentId}
              onChange={(event) => onSelectedStudentIdChange(event.target.value)}
              disabled={readOnly || Boolean(linkedLessonId) || Boolean(recording)}
            >
              <option value="">Select a student</option>
              {studentOptions.map((student) => (
                <option key={student.id} value={student.id}>
                  {student.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {!linkedLessonId && lessonSuggestions.length > 0 ? (
          <div className="minimal-block" aria-label="Recent lesson suggestions">
            <p className="minimal-help">Recent lessons without homework</p>
            <div className="minimal-inline">
              {lessonSuggestions.map((lesson) => (
                <button
                  key={lesson.id}
                  type="button"
                  className="minimal-secondary"
                  onClick={() => onSelectLessonSuggestion(lesson.id)}
                  disabled={readOnly}
                >
                  {lesson.label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {lessonSuggestionsError ? (
          <p className="minimal-muted">Recent lesson suggestions unavailable.</p>
        ) : null}
        {!hideStudentSelection && studentOptionsError ? (
          <p className="minimal-error">{studentOptionsError}</p>
        ) : null}
        {uploadError ? (
          <div className="lesson-source-status is-warning" role="alert">
            <TriangleAlert aria-hidden="true" />
            <div>
              <strong>Upload needs attention</strong>
              <p>{uploadError}</p>
            </div>
          </div>
        ) : null}
        {!recording && !uploading ? (
          <details className="minimal-details">
            <summary>Recording settings</summary>
            <label className="minimal-select">
              Audio source
              <select
                value={selectedAudioTopology}
                onChange={(event) =>
                  onSelectedAudioTopologyChange(event.target.value as AudioInputTopology)
                }
                disabled={readOnly}
              >
                <option value="mixed_recording">Ordinary recording</option>
                <option value="trusted_split_channels">
                  Trusted OBS split: channel 1 tutor, channel 2 student
                </option>
              </select>
            </label>
            <label className="minimal-select">
              Transcript engine
              <select
                value={sttProviderOverrideActive ? selectedSttProvider : 'auto'}
                onChange={(event) =>
                  onSelectedSttProviderChange(event.target.value as SttProvider | 'auto')
                }
                disabled={readOnly || sttProviders.length === 0}
              >
                <option value="auto">Automatic (recommended)</option>
                {sttProviders.map((provider) => (
                  <option key={provider} value={provider}>
                    {formatSttProviderLabel(provider)}
                  </option>
                ))}
              </select>
            </label>
          </details>
        ) : null}
        {(!recording || replacingAudio) && !uploading ? (
          <div className="minimal-block">
            <div
              className={
                stage.status === 'current' && selectedStudentId
                  ? 'minimal-guided-surface'
                  : undefined
              }
            >
              <DropZone
                title={
                  replacingAudio
                    ? 'Drop replacement audio or click to choose'
                    : 'Drop audio file or click to choose'
                }
                hint="One audio or video file"
                accept={recordingFileAccept}
                multiple={false}
                disabled={readOnly || uploading || !selectedStudentId}
                onFiles={onFiles}
              />
            </div>
            {replacingAudio ? (
              <button
                type="button"
                className="minimal-secondary"
                onClick={onCancelAudioReplacement}
                disabled={readOnly || uploading}
              >
                Cancel replacement
              </button>
            ) : null}
          </div>
        ) : null}
        {recordingProductLabel === 'Uploading recording' ? (
          <UploadProgress
            fileName={selectedFileName}
            progress={uploadProgress}
            onCancel={onCancelUpload}
          />
        ) : null}
        {(needsAttention && !(replacingAudio && uploadError)) ||
        (preparing && !transcriptReady && transcriptStatus !== 'failed') ? (
          <div
            className={`lesson-source-status${needsAttention ? ' is-warning' : ''}`}
            role="status"
          >
            {needsAttention ? (
              <TriangleAlert aria-hidden="true" />
            ) : (
              <LoaderCircle className="lesson-source-spinner" aria-hidden="true" />
            )}
            <div>
              <strong>
                {needsAttention ? 'Recording needs attention' : 'Preparing transcript'}
              </strong>
              {needsAttention ? (
                recordingError && <p>{recordingError}</p>
              ) : (
                <p>Your transcript will appear here automatically.</p>
              )}
            </div>
          </div>
        ) : null}
        {canRetryUpload && !uploading ? (
          <button type="button" className="minimal-secondary" onClick={onRetryUpload}>
            Retry upload
          </button>
        ) : null}
        {uploadCacheNotice ? <p className="minimal-success">{uploadCacheNotice}</p> : null}
        {recording ? (
          <div className="minimal-block">
            <div className="lesson-source-file">
              {transcriptProvider === 'manual' ? (
                <FileText aria-hidden="true" />
              ) : (
                <AudioLines aria-hidden="true" />
              )}
              <span>{recording.displayName || recording.recordingId}</span>
              {canReplaceAudio && !replacingAudio && !readOnly ? (
                <button
                  type="button"
                  className="minimal-secondary"
                  onClick={onBeginAudioReplacement}
                >
                  Replace audio
                </button>
              ) : null}
            </div>
            <details className="lesson-source-details">
              <summary>
                <ChevronRight aria-hidden="true" />
                Recording details
              </summary>
              <div className="minimal-meta">
                {linkedLessonId ? <span>Lesson ID: {linkedLessonId}</span> : null}
                <span>
                  Audio source:{' '}
                  {selectedAudioTopology === 'trusted_split_channels'
                    ? 'Trusted OBS split'
                    : 'Ordinary recording'}
                </span>
                <span>
                  Transcript engine:{' '}
                  {transcriptProvider === 'manual'
                    ? 'Manual transcript'
                    : transcriptProvider
                      ? formatSttProviderLabel(transcriptProvider)
                      : 'Processing'}
                </span>
              </div>
            </details>
          </div>
        ) : null}
      </div>

      {showTranscript ? (
        <div className="lesson-source-transcript minimal-block">
          <h3>Transcript</h3>
          {loadingTranscript && !transcriptLoadFailed ? (
            <p className="minimal-help">Loading transcript...</p>
          ) : null}
          {transcriptLoadFailed ? (
            <div className="minimal-block">
              <p className="minimal-error">{transcriptError ?? 'Transcript failed to load.'}</p>
            </div>
          ) : null}
          {transcriptReady ? (
            <div className="minimal-block">
              {unexpectedTranscriptCharacters.length > 0 ? (
                <div className="minimal-alert warning" role="note">
                  Transcript contains characters outside expected English/Russian text:{' '}
                  <strong>{unexpectedTranscriptCharacters.join(' ')}</strong>. Check these spots
                  before creating the assignment.
                </div>
              ) : null}
              {mixedSpeakerRoles.length > 0 ? (
                <div className="minimal-block">
                  {ordinaryTwoSpeakerMapping ? (
                    <fieldset className="minimal-speaker-choice">
                      <legend>Which one of these is the tutor?</legend>
                      <div className="minimal-speaker-choice-options">
                        {mixedSpeakerRoles.map((item) => (
                          <label
                            className={`minimal-speaker-choice-option${
                              item.role === 'teacher' ? ' is-selected' : ''
                            }`}
                            key={item.speaker}
                          >
                            <input
                              type="radio"
                              name="tutor-speaker"
                              checked={item.role === 'teacher'}
                              onChange={() => {
                                for (const candidate of mixedSpeakerRoles) {
                                  onMixedSpeakerRoleChange(
                                    candidate.speaker,
                                    candidate.speaker === item.speaker ? 'teacher' : 'student',
                                  );
                                }
                              }}
                              disabled={readOnly || transcriptSaving}
                            />
                            <span>Speaker {item.speaker + 1}</span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ) : (
                    <>
                      <p className="minimal-help">
                        Assign every anonymous speaker before confirming this source.
                      </p>
                      {mixedSpeakerRoles.map((item) => (
                        <label className="minimal-select" key={item.speaker}>
                          Speaker {item.speaker + 1}
                          <select
                            value={item.role}
                            onChange={(event) =>
                              onMixedSpeakerRoleChange(
                                item.speaker,
                                event.target.value as 'teacher' | 'student' | '',
                              )
                            }
                            disabled={readOnly || transcriptSaving}
                          >
                            <option value="">Choose role</option>
                            <option value="teacher">Teacher</option>
                            <option value="student">Student</option>
                          </select>
                        </label>
                      ))}
                    </>
                  )}
                </div>
              ) : null}
              <textarea
                aria-label="Transcript text"
                value={transcriptText}
                onChange={(event) => onTranscriptTextChange(event.target.value)}
                readOnly={readOnly}
                rows={10}
              />
              <div className="minimal-inline" role="status" aria-live="polite">
                <span className="minimal-muted">
                  {transcriptSaving
                    ? 'Saving transcript changes…'
                    : transcriptDirty
                      ? 'Transcript changes waiting to save'
                      : 'Transcript changes saved'}
                </span>
              </div>
              {transcriptError ? <p className="minimal-error">{transcriptError}</p> : null}
              {homeworkChoice}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function LearnerContextSection({ section }: { section: ProfileDossierSection }) {
  const contentId = React.useId();
  const contentRef = React.useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = React.useState(false);
  const [textOverflows, setTextOverflows] = React.useState(false);
  const items = section.items ?? [];

  React.useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || expanded || (!section.items?.length && !section.body)) return;
    // Measure the actual two-line preview, including a single very long item.
    // ResizeObserver also catches wrapping changes and sections opened inside details.
    const measure = () => {
      if (!content.isConnected) return;
      setTextOverflows(
        Array.from(content.querySelectorAll('.assignment-learner-preview')).some(
          (item) => item.scrollHeight > item.clientHeight + 1,
        ),
      );
    };
    measure();
    // A webfont can change clipping while the clamped box stays two lines high.
    document.fonts?.ready.then(measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(content);
    return () => observer?.disconnect();
  }, [expanded, section.items, section.body]);

  const canExpand = expanded || items.length > 2 || textOverflows;
  const label = section.title.toLowerCase();
  return (
    <section className="assignment-learner-section">
      <h4>
        <section.icon aria-hidden="true" />
        {section.title}
      </h4>
      <div id={contentId} ref={contentRef}>
        {items.length ? (
          <ul>
            {(expanded ? items : items.slice(0, 2)).map((item, index) => (
              <li key={`${index}-${item}`}>
                <span className={expanded ? undefined : 'assignment-learner-preview'}>{item}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={expanded ? undefined : 'assignment-learner-preview'}>{section.body}</p>
        )}
      </div>
      {canExpand ? (
        <button
          type="button"
          className="minimal-secondary assignment-learner-toggle"
          aria-expanded={expanded}
          aria-controls={contentId}
          aria-label={expanded ? `Show less ${label}` : undefined}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? 'Show less' : `Show all ${label}${items.length ? ` (${items.length})` : ''}`}
        </button>
      ) : null}
    </section>
  );
}

/** Where the analysis of the confirmed lesson stands, in the stages the backend reports. */
function LessonAnalysisStatus({
  context,
  hasProfile,
  onContinueWithoutAnalysis,
}: {
  context: NonNullable<ContextStageSectionProps['learnerContext']>;
  hasProfile: boolean;
  onContinueWithoutAnalysis?: () => void;
}) {
  const { state, operationState } = context;

  if (state === 'preparing') {
    const chosenNotToWait = Boolean(context.pinned);
    const lessonRead = operationState !== null && operationState !== 'waiting_evidence';
    const queued = operationState === 'queued';
    const stages = [
      { label: 'Reading the lesson', status: lessonRead ? 'done' : 'active' },
      {
        label: queued ? 'Waiting to update the learner profile' : 'Updating the learner profile',
        status: lessonRead && !queued ? 'active' : 'next',
      },
    ];
    return (
      <div className="assignment-learner-status" role="status">
        <strong>Preparing learner context from this lesson…</strong>
        <ul>
          {stages.map(({ label, status }) => (
            <li key={label} data-state={status}>
              {status === 'done' ? (
                <Check role="img" aria-label="Done" />
              ) : status === 'active' ? (
                <LoaderCircle className="lesson-source-spinner" aria-hidden="true" />
              ) : (
                <Circle aria-hidden="true" />
              )}
              <span>{label}</span>
            </li>
          ))}
        </ul>
        {chosenNotToWait ? (
          <p>
            You continued without waiting. The profile is still updated if the analysis finishes
            before you share the assignment.
          </p>
        ) : context.analysisOverdue ? (
          <>
            <p>
              This is taking longer than usual. You can continue{' '}
              {hasProfile ? 'with the profile below' : 'without a learner profile'}. The profile is
              still updated if the analysis finishes before you share the assignment.
            </p>
            {onContinueWithoutAnalysis ? (
              <button
                type="button"
                className="minimal-secondary"
                onClick={onContinueWithoutAnalysis}
              >
                Continue without waiting
              </button>
            ) : null}
          </>
        ) : (
          <p>You can write lesson guidance meanwhile. The work continues if you leave this page.</p>
        )}
      </div>
    );
  }

  const message =
    state === 'completed'
      ? context.eligibility === 'eligible'
        ? 'This lesson had nothing new for the learner profile.'
        : 'Learner context updated from this lesson.'
      : state === 'failed'
        ? `Learner context could not be prepared from this lesson. You can continue ${
            hasProfile ? 'with the profile below' : 'without it, or fill it in yourself in Learning'
          }.`
        : operationState === 'superseded'
          ? 'The learner profile changed while this lesson was being read, so the lesson was not added to it.'
          : null;
  if (!message) return null;
  return (
    <p className="assignment-learner-status" data-tone={state} role="status">
      {state === 'completed' ? (
        <Check aria-hidden="true" />
      ) : state === 'failed' ? (
        <TriangleAlert aria-hidden="true" />
      ) : null}
      <span>{message}</span>
    </p>
  );
}

export function ContextStageSection({
  stage,
  sectionRef,
  headingRef,
  studentId,
  studentName,
  profilePreview,
  profileRevisionError,
  learnerContext,
  teacherNotes,
  onTeacherNotesChange,

  material = emptyAssignmentMaterial(),
  onMaterialChange = () => {},
  sessionId = null,

  active = true,
  materialAttempted = false,
  materialFetchEpoch = 0,
  onRetryContext,
  onContinueWithoutAnalysis,
  readOnly = false,
}: ContextStageSectionProps) {
  const isInRouterContext = useInRouterContext();

  const sections = profilePreview
    ? buildCurrentProfileDossierSections(profilePreview).filter(
        (section) => section.items?.length || section.body,
      )
    : [];

  const primary = sections.filter((section) =>
    ['goals', 'challenges', 'interests'].includes(section.id),
  );
  const additional = sections.filter((section) =>
    [
      'communication-contexts',
      'strengths',
      'study-preferences',
      'constraints',
      'teacher-note',
    ].includes(section.id),
  );

  const renderSection = (section: ProfileDossierSection) => (
    <LearnerContextSection section={section} key={section.id} />
  );

  const path = `/students/${encodeURIComponent(studentId)}/learning`;

  return (
    <StageSection
      stage={{ ...stage, title: 'Material & guidance', description: '' }}
      sectionRef={sectionRef}
      headingRef={headingRef}
    >
      <div className="assignment-context-layout">
        <div className="assignment-context-main">
          <AssignmentMaterialForm
            material={material}
            onChange={onMaterialChange}
            sessionId={sessionId}
            active={active}
            attempted={materialAttempted}
            fetchEpoch={materialFetchEpoch}
            readOnly={readOnly}
          />

          <div className="assignment-guidance-label">
            <div>
              <label htmlFor="assignment-lesson-guidance">Lesson guidance</label>{' '}
              <span className="minimal-muted">Optional · This assignment only</span>
            </div>
            <label className="assignment-support-language">
              Support language
              <select
                disabled={readOnly}
                value={material.supportLanguage ?? 'auto'}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  onMaterialChange({
                    ...material,
                    supportLanguage: value === 'en' || value === 'ru' ? value : undefined,
                  });
                }}
              >
                <option value="auto">Auto</option>
                <option value="en">English</option>
                <option value="ru">Russian</option>
              </select>
            </label>
          </div>
          <textarea
            id="assignment-lesson-guidance"
            value={teacherNotes}
            onChange={(event) => onTeacherNotesChange(event.target.value)}
            readOnly={readOnly}
            rows={3}
          />
        </div>

        <aside className="assignment-learner-context" aria-label="Learner context">
          <h3>Learner context</h3>

          <div className="assignment-learner-identity">
            <span className="minimal-profile-dossier-avatar" aria-hidden="true">
              {getProfileInitials(studentName)}
            </span>
            <strong>
              {studentName || 'Learner'}
              {profilePreview?.overallLevel ? ` · ${profilePreview.overallLevel}` : ''}
            </strong>
          </div>

          {profileRevisionError ? (
            <div role="alert">
              <p className="minimal-error">{profileRevisionError}</p>
              {onRetryContext ? (
                <button type="button" className="minimal-secondary" onClick={onRetryContext}>
                  Retry learner context
                </button>
              ) : null}
            </div>
          ) : !learnerContext ? (
            <p role="status" className="minimal-muted">
              Loading learner context…
            </p>
          ) : !profilePreview &&
            learnerContext.state !== 'preparing' &&
            learnerContext.state !== 'failed' ? (
            <p className="minimal-muted">No structured Learning page context is available yet.</p>
          ) : null}

          {learnerContext ? (
            <LessonAnalysisStatus
              context={learnerContext}
              hasProfile={Boolean(profilePreview)}
              onContinueWithoutAnalysis={readOnly ? undefined : onContinueWithoutAnalysis}
            />
          ) : null}

          {!profileRevisionError &&
          learnerContext &&
          profilePreview &&
          sections.some((section) => section.id !== 'level') ? (
            <div
              key={`${studentId}:${sessionId ?? learnerContext.assignmentSessionId}`}
              className="assignment-learner-reading-area"
              role="region"
              aria-label="Learner profile details"
              tabIndex={0}
            >
              {primary.map(renderSection)}
              {/* A short profile without the main sections has nothing to fold under. */}
              {!primary.length ? (
                additional.map(renderSection)
              ) : additional.length ? (
                <details className="assignment-learner-more">
                  <summary>
                    <ChevronRight aria-hidden="true" />
                    More learner context
                  </summary>
                  {additional.map(renderSection)}
                </details>
              ) : null}
            </div>
          ) : null}

          {studentId ? (
            isInRouterContext ? (
              <Link to={path}>Edit in Learning</Link>
            ) : (
              <a href={path}>Edit in Learning</a>
            )
          ) : null}
        </aside>
      </div>
    </StageSection>
  );
}

export function AssignmentStageSection({
  onEditorContinue,
  editorContinueDisabled,
  editorSessionKey,
  editorValidationContext,
  savingDraft = false,
  draftConflict = false,
  savedDraftText,
  onRetrySave,
  onReconcileDraft,
  stage,
  sectionRef,
  headingRef,
  generateDraftButtonRef,
  transcriptReady,
  promptLoading,
  promptOptionsReady,
  promptError,
  validating,
  draftDirty,
  generationOptionsAvailable,
  onGenerateAssignment,
  onRestoreDraft,
  generatingDraft,
  generationProgress,
  generationBlockedByQuota,
  generationQuotaBlockedReason,
  generationError,
  generationSuccess,
  draftText,
  onDraftTextChange,
  validation,
  validationError,
  draftError,
  structuredDraft,
  readOnly = false,
  allowGenerate = true,
}: AssignmentStageSectionProps) {
  const assignmentBusy = promptLoading || generatingDraft;
  const hasDraft = draftText.trim().length > 0;
  const studioV2 = useStudioV2();
  const checkOnly = generationError?.next === 'check';
  // A check sends nothing to the AI, so it needs none of what a new generation needs.
  const canGenerateAssignment =
    !assignmentBusy &&
    !savingDraft &&
    !draftConflict &&
    (checkOnly ||
      (transcriptReady &&
        promptOptionsReady &&
        generationOptionsAvailable &&
        !generationBlockedByQuota));
  const regenerateAction =
    !readOnly && allowGenerate && hasDraft ? (
      <button
        ref={generateDraftButtonRef}
        type="button"
        className="minimal-secondary"
        onClick={() => {
          if (
            checkOnly ||
            globalThis.confirm(
              'Replace this assignment with a newly generated assignment? Local edits and undo history will be replaced.',
            )
          )
            onGenerateAssignment();
        }}
        disabled={!canGenerateAssignment}
      >
        {assignmentBusy
          ? 'Generating…'
          : checkOnly
            ? 'Check status'
            : studioV2
              ? 'Generate again'
              : 'Generate'}
      </button>
    ) : null;
  return (
    <StageSection stage={stage} sectionRef={sectionRef} headingRef={headingRef}>
      <div className="minimal-stage-layout">
        <div className="minimal-stage-panel">
          <div
            className={`minimal-stage-panel-header${structuredDraft && hasDraft ? ' assignment-editor-legacy-header' : ''}`}
          >
            <div className="minimal-stage-panel-title">
              <h3>Assignment draft</h3>
            </div>
            <div className="minimal-inline">
              {!structuredDraft && regenerateAction}
              {!structuredDraft && (
                <span
                  className="minimal-muted assignment-draft-save-status"
                  role="status"
                  aria-live="polite"
                >
                  {readOnly
                    ? 'Current saved draft (reference only)'
                    : validating
                      ? 'Checking draft…'
                      : draftDirty
                        ? 'Draft changes waiting to save'
                        : 'Draft changes saved'}
                </span>
              )}
            </div>
          </div>
          {assignmentBusy && <GenerationTimer progress={generationProgress} />}
          {!generationOptionsAvailable ? (
            <p className="minimal-muted">
              Assignment setup is still loading. It will refresh automatically.
            </p>
          ) : null}
          {generationBlockedByQuota ? (
            <p className="minimal-error">
              {generationQuotaBlockedReason ??
                'Assignment generation is temporarily unavailable. Try again shortly.'}
            </p>
          ) : null}
          {promptError ? <p className="minimal-error">{promptError}</p> : null}
          {generationError ? (
            <p className="minimal-error" role="alert">
              {generationError.message}
            </p>
          ) : null}
          {generationSuccess && hasDraft ? (
            <p className="minimal-success">{generationSuccess}</p>
          ) : null}
          {!readOnly && allowGenerate && hasDraft && onRestoreDraft ? (
            <div className="minimal-alert warning">
              <strong>Two versions are saved.</strong>
              <p>
                The draft was edited while a new version was being generated, so both were kept. You
                can switch between them until you continue to Review.
              </p>
              <button
                type="button"
                className="minimal-secondary"
                onClick={onRestoreDraft}
                disabled={assignmentBusy || draftDirty || savingDraft}
              >
                Open the other version
              </button>
            </div>
          ) : null}
          {!readOnly && allowGenerate && !hasDraft ? (
            <div className="minimal-empty-draft-action">
              {onRestoreDraft && (
                <>
                  <p>This assignment has a saved draft. Restoring it does not use AI.</p>
                  <button
                    type="button"
                    className="minimal-primary"
                    onClick={onRestoreDraft}
                    disabled={assignmentBusy}
                  >
                    Restore saved draft
                  </button>
                </>
              )}
              <button
                ref={generateDraftButtonRef}
                type="button"
                className={
                  onRestoreDraft || generationError?.next === 'again'
                    ? 'minimal-secondary'
                    : 'minimal-primary'
                }
                onClick={onGenerateAssignment}
                disabled={!canGenerateAssignment}
                aria-busy={assignmentBusy || undefined}
              >
                {assignmentBusy
                  ? 'Generating…'
                  : checkOnly
                    ? 'Check status'
                    : generationError?.next === 'again'
                      ? 'Generate again'
                      : 'Generate'}
              </button>
            </div>
          ) : null}
          {structuredDraft ? (
            <>
              {draftConflict && (
                <div className="minimal-alert" role="alert">
                  <strong>Newer saved work found. Your local edits are retained below.</strong>
                  <details>
                    <summary>Inspect saved version</summary>
                    <AssignmentEditor
                      text={savedDraftText ?? ''}
                      onChange={() => {}}
                      readOnly
                      validationContext={editorValidationContext}
                      saveStatus="Server version"
                    />
                  </details>
                  <div className="minimal-inline">
                    <button
                      type="button"
                      onClick={() => onReconcileDraft?.('local')}
                      disabled={savingDraft}
                    >
                      Save my local version
                    </button>
                    <button
                      type="button"
                      onClick={() => onReconcileDraft?.('saved')}
                      disabled={savingDraft}
                    >
                      Use saved version
                    </button>
                  </div>
                </div>
              )}
              <AssignmentEditor
                key={editorSessionKey}
                toolbarActions={regenerateAction}
                onContinue={onEditorContinue}
                continueDisabled={editorContinueDisabled}
                text={draftText}
                onChange={onDraftTextChange}
                validationContext={editorValidationContext}
                readOnly={readOnly}
                disabled={assignmentBusy}
                saveStatus={
                  readOnly
                    ? 'Saved reference'
                    : draftConflict
                      ? 'Conflict · local edits not saved'
                      : savingDraft
                        ? 'Saving…'
                        : studioV2 && assignmentBusy
                          ? ''
                          : draftDirty
                            ? draftError
                              ? 'Changes not saved · retry available'
                              : 'Changes not saved yet'
                            : 'All changes saved'
                }
              />
              {draftDirty && draftError && !draftConflict && onRetrySave && (
                <button
                  type="button"
                  onClick={onRetrySave}
                  disabled={savingDraft || assignmentBusy}
                >
                  Retry save
                </button>
              )}
            </>
          ) : hasDraft ? (
            <p className="minimal-muted">Historical assignments are read-only.</p>
          ) : null}
          {validation?.errors?.length ? (
            <div className="minimal-alert">
              <strong>Validation errors</strong>
              <ul>
                {validation.errors.map((error, index) => (
                  <li key={`${error}-${index}`}>{error}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {validation?.warnings?.length ? (
            <div className="minimal-alert warning">
              <strong>Warnings</strong>
              <ul>
                {validation.warnings.map((warning, index) => (
                  <li key={`${warning}-${index}`}>{warning}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {validationError ? <p className="minimal-error">{validationError}</p> : null}
          {draftDirty && draftError ? <p className="minimal-error">{draftError}</p> : null}
        </div>
      </div>
    </StageSection>
  );
}

export function ReviewStageSection({
  stage,
  sectionRef,
  headingRef,
  previewButtonRef,
  onPublish,
  shareAvailable,
  onCancelJob,
  canPublishWithPreview,
  cancelEnabled,
  actionBusy,
  publishing,
  previewing,
  onPreviewDraft,
  draftHasContent,
  previewReadyForCurrentDraft,
  previewError,
  previewHtml,
  publishError,
  jobActionFeedback,
  currentJobStatus,
  jobFailureReason,
  jobReady,
  publishUrl,
  completedReferenceMode = false,
  historicalReadOnly = false,
  correctionAvailable = false,
  publicationRecoveryAvailable = false,
  correctionMode = false,
  correctionPublishing = false,
  correctionError = null,
  correctionCanPublish = false,
  savedUnpublishedChanges = false,
  onEnterCorrection,
  onRetryPublication,
  onCheckPublication,
  onExitCorrection,
  onPublishCorrection,
  onCopyPublishedUrl,
  studentName,
  lessonPath,
}: ReviewStageSectionProps) {
  const studioV2 = useStudioV2();
  const jobState = currentJobStatus?.state ?? null;
  const hasPublishedArtifact = jobState === 'succeeded' && Boolean(publishUrl?.trim());
  const isPublishing = jobState === 'queued' || jobState === 'running';
  const publicationNeedsAttention = jobState === 'succeeded' && !hasPublishedArtifact;
  const previewBeforeShare = !completedReferenceMode && !jobReady;
  const needsPreview = previewBeforeShare && !previewReadyForCurrentDraft;
  const previewHeading = historicalReadOnly
    ? 'Historical assignment'
    : correctionMode || (hasPublishedArtifact && savedUnpublishedChanges)
      ? 'Preview corrected assignment'
      : hasPublishedArtifact
        ? 'Published assignment'
        : previewBeforeShare
          ? 'Preview before you share'
          : 'Assignment preview';

  const actions = (
    <>
      {completedReferenceMode && !correctionMode && correctionAvailable ? (
        <button
          type="button"
          className="minimal-secondary"
          onClick={onEnterCorrection}
          disabled={!onEnterCorrection}
        >
          Correct published assignment
        </button>
      ) : null}
      {onCheckPublication ? (
        <button type="button" className="minimal-primary" onClick={onCheckPublication}>
          Check publication status
        </button>
      ) : null}
      {completedReferenceMode && !correctionMode && publicationRecoveryAvailable ? (
        <button
          type="button"
          className="minimal-primary"
          onClick={onRetryPublication}
          disabled={!onRetryPublication || publishing}
        >
          {publishing ? 'Retrying publication...' : 'Retry publication'}
        </button>
      ) : null}
      {correctionMode ? (
        <>
          <button
            type="button"
            className="minimal-primary"
            onClick={onPublishCorrection}
            disabled={!correctionCanPublish}
          >
            {correctionPublishing ? 'Publishing corrected version...' : 'Publish corrected version'}
          </button>
          <button type="button" className="minimal-secondary" onClick={onExitCorrection}>
            Exit correction mode
          </button>
        </>
      ) : null}
      {shareAvailable && !completedReferenceMode && !jobReady ? (
        <button
          type="button"
          className={`${previewReadyForCurrentDraft ? 'minimal-primary' : 'minimal-secondary'}${
            stage.status === 'current' && previewReadyForCurrentDraft
              ? ' minimal-guided-button'
              : ''
          }`}
          onClick={onPublish}
          disabled={!canPublishWithPreview || publishing}
        >
          {publishing ? 'Sharing...' : 'Share assignment'}
        </button>
      ) : null}
      {isPublishing && !studioV2 ? (
        <ProductButton
          type="button"
          variant="secondary"
          onClick={onCancelJob}
          disabled={!cancelEnabled}
          busy={actionBusy === 'cancel'}
        >
          {actionBusy === 'cancel' ? 'Cancelling...' : 'Cancel'}
        </ProductButton>
      ) : null}
    </>
  );

  if (studioV2 && !historicalReadOnly) {
    const student = studentName?.trim() || 'your student';
    const sending = isPublishing || (publishing && !jobReady);
    return (
      <StageSection stage={stage} sectionRef={sectionRef} headingRef={headingRef} actions={actions}>
        <div className="assignment-review">
          {[previewError, publishError, correctionError, jobFailureReason]
            .filter(Boolean)
            .map((message) => (
              <p key={message} className="minimal-error" role="alert">
                {message}
              </p>
            ))}
          {jobFailureReason ? (
            <HomeworkNextSteps lessonPath={lessonPath} />
          ) : jobActionFeedback ? (
            <p className="minimal-success" role="status">
              {jobActionFeedback}
            </p>
          ) : null}
          {publicationNeedsAttention ? (
            <p className="minimal-error" role="alert">
              Publication completed but the shared handout link is unavailable. Contact support.
            </p>
          ) : null}
          {sending ? (
            <HomeworkDelivery
              title={`Preparing homework for ${student}…`}
              note={
                isPublishing
                  ? 'You can leave this page. The lesson will show the homework when it is ready.'
                  : undefined
              }
              lessonPath={lessonPath}
              onCancel={isPublishing ? onCancelJob : undefined}
              cancelEnabled={cancelEnabled}
              cancelling={actionBusy === 'cancel'}
              cancelWarning={
                currentJobStatus?.sourceJobId
                  ? 'Cancel this update? The previous version stays available.'
                  : `Cancel sharing? This assignment cannot be shared again.${lessonPath ? ' New homework for the lesson will need a different recording or transcript.' : ''}`
              }
            />
          ) : hasPublishedArtifact ? (
            <HomeworkDelivery
              url={publishUrl}
              outdated={correctionMode || savedUnpublishedChanges}
              title={
                correctionMode
                  ? 'The published version is still available.'
                  : savedUnpublishedChanges
                    ? 'Unpublished changes saved'
                    : `Homework is ready for ${student}`
              }
              note={
                correctionMode
                  ? undefined
                  : savedUnpublishedChanges
                    ? 'The link still opens the previous version.'
                    : `Share this link with ${student}.`
              }
              studentName={studentName}
              lessonPath={lessonPath}
            />
          ) : null}
          <div className="assignment-review__page-heading">
            <h3>
              {correctionMode || (hasPublishedArtifact && savedUnpublishedChanges)
                ? 'Corrected student page'
                : 'Student page'}
            </h3>
            <button
              ref={previewButtonRef}
              type="button"
              className="product-button product-button--quiet"
              onClick={onPreviewDraft}
              disabled={previewing || !draftHasContent}
            >
              {previewing ? 'Refreshing…' : 'Refresh'}
            </button>
          </div>
          {previewHtml ? (
            <iframe
              className="minimal-preview-frame"
              srcDoc={previewHtml}
              title="Student page preview"
            />
          ) : previewing ? (
            <LoadingPlaceholder label="Preparing the student page" kind="lines" count={6} />
          ) : null}
        </div>
      </StageSection>
    );
  }

  return (
    <StageSection stage={stage} sectionRef={sectionRef} headingRef={headingRef} actions={actions}>
      {historicalReadOnly ? (
        <p>
          Read-only historical record. Original sources and already-produced outputs remain
          available; processing is unsupported.
        </p>
      ) : null}
      <div className="minimal-stage-layout">
        <div className="minimal-stage-panel">
          <div className="minimal-stage-panel-header">
            <div className="minimal-stage-panel-title">
              <h3>{previewHeading}</h3>
            </div>
            <div className="minimal-inline">
              <button
                ref={previewButtonRef}
                type="button"
                className={`${
                  needsPreview ? 'minimal-primary minimal-preview-attention' : 'minimal-secondary'
                }${
                  stage.status === 'current' && needsPreview
                    ? ' minimal-guided-button minimal-guided-button--secondary'
                    : ''
                }`}
                onClick={onPreviewDraft}
                disabled={historicalReadOnly || previewing || !draftHasContent}
              >
                {previewing
                  ? 'Rendering preview…'
                  : previewReadyForCurrentDraft
                    ? 'Refresh preview'
                    : 'Preview assignment'}
              </button>
            </div>
          </div>
          {hasPublishedArtifact && publishUrl ? (
            <div className="minimal-publication-success">
              {savedUnpublishedChanges ? null : (
                <p>
                  {correctionMode
                    ? 'The published version is still available.'
                    : 'Share this link with your student.'}
                </p>
              )}
              <a
                className={`${correctionMode ? 'minimal-secondary' : 'minimal-primary'} minimal-link-button`}
                href={publishUrl}
                target="_blank"
                rel="noreferrer"
              >
                {savedUnpublishedChanges
                  ? 'Open previous published version'
                  : 'Open shared assignment'}
              </a>
              <button
                type="button"
                className="minimal-secondary"
                onClick={() => onCopyPublishedUrl?.(publishUrl)}
              >
                Copy link
              </button>
            </div>
          ) : null}
          {previewError ? <p className="minimal-error">{previewError}</p> : null}
          {savedUnpublishedChanges ? (
            <p className="minimal-success" role="status">
              Unpublished changes saved
            </p>
          ) : null}
          {previewHtml ? (
            <details className="minimal-preview" open>
              <summary>Preview panel</summary>
              <iframe
                className="minimal-preview-frame"
                srcDoc={previewHtml}
                title="Draft preview"
              />
            </details>
          ) : null}
          {publishError ? <p className="minimal-error">{publishError}</p> : null}
          {jobActionFeedback ? (
            <p className="minimal-success" role="status">
              {jobActionFeedback}
            </p>
          ) : null}
          {correctionError ? <p className="minimal-error">{correctionError}</p> : null}
          {jobFailureReason ? <p className="minimal-error">{jobFailureReason}</p> : null}
          {isPublishing ? (
            <p className="minimal-help" role="status">
              Publishing assignment… Your preview remains available while the handout is prepared.
            </p>
          ) : null}
          {publicationNeedsAttention ? (
            <p className="minimal-error" role="alert">
              Publication completed but the shared handout link is unavailable. Contact support.
            </p>
          ) : null}
        </div>
      </div>
    </StageSection>
  );
}

function GenerationTimer({ progress }: { progress?: HomeworkProgress | null }) {
  const studioV2 = useStudioV2();
  const [now, setNow] = React.useState(Date.now);
  const [initial] = React.useState(Date.now);
  React.useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  const seconds = Math.max(0, Math.floor((now - (progress?.startedAt ?? initial)) / 1000));
  const confirmed = progress?.confirmedAt && now - progress.confirmedAt < 15000;
  return (
    <p className="minimal-muted assignment-generation-progress">
      <strong>
        Generating ·{' '}
        <span role="timer">
          {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
        </span>
      </strong>
      {' · '}
      <span role="status">
        {seconds < 180
          ? 'Usually takes 1–3 minutes'
          : confirmed
            ? 'Taking longer than usual. Still generating'
            : 'Checking the generation status…'}
      </span>
      {studioV2 && progress ? ' · You can leave this page and come back' : null}
    </p>
  );
}
