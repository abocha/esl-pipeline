import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type {
  AssignmentSession,
  AudioInputTopology,
  JobEvent,
  RecordingListItem,
  RecordingSourceAcquisitionResult,
  RecordingStatus,
  RecordingTranscriptResponse,
  SttProvider,
  StudentOption,
} from '../../utils/api';
import {
  ArtifactWorkingConflictApiError,
  createManualTranscriptSource,
  fetchRecordingTranscript,
  fetchStudentOptions,
  getRecording as getRecordingStatus,
  getRecordingUploadOperation,
  setRecordingUploadSelection,
  subscribeToJobEvents,
  updateRecordingTranscript,
} from '../../utils/api';
import { getRecordingErrorAction, selectNewestRecording } from '../../utils/recording-state';
import {
  getNextFallbackPollingDelay,
  getRecordingPollingDecision,
  INITIAL_FALLBACK_POLL_MS,
  isFallbackPollingPaused,
  SSE_STALE_TIMEOUT_MS,
} from './MinimalAssignment.polling';
import {
  isAcquired,
  type RecordingUpload,
  type RecordingUploadRequest,
  startRecordingUpload,
} from './recording-uploads';

const FALLBACK_STT_PROVIDERS: SttProvider[] = ['deepgram', 'elevenlabs', 'google'];
const REMOTE_UPLOAD_POLL_MS = 5000;
const REMOTE_UPLOAD_NOTICE = 'This recording is still being received. It will appear here.';
/** The server cannot tell a lost upload from one that a proxy has not passed on yet. */
const INTERRUPTED_UPLOAD_MESSAGE =
  'This recording did not finish uploading. Unless another tab is still sending it, select it again.';

/** An upload the server still holds for a reopened assignment. */
export type ResumedUpload =
  | { kind: 'here'; upload: RecordingUpload }
  | { kind: 'elsewhere'; operationId: string }
  | { kind: 'interrupted'; operationId: string }
  | { kind: 'acquired'; operationId: string; source: RecordingSourceAcquisitionResult };

export type TranscriptUiStatus = 'idle' | 'loading' | 'processing' | 'ready' | 'failed';

function sortStudentsForPicker(students: StudentOption[]): StudentOption[] {
  return [...students].sort((left, right) => {
    const byName = left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
    if (byName !== 0) return byName;

    return left.id.localeCompare(right.id);
  });
}

export interface SourceHydrationSnapshot {
  recording: RecordingListItem | null;
  recordingStatus: RecordingStatus | null;
  recordingError: string | null;
  selectedFileName: string | null;
  transcript: RecordingTranscriptResponse | null;
  transcriptText: string;
  transcriptStatus: TranscriptUiStatus;
  transcriptError: string | null;
  selectedStudentId: string;
  uploadError: string | null;
  uploadCacheNotice: string | null;
}

export interface SourceResetOptions {
  resetStudent?: boolean;
  nextStudentId?: string;
  preserveRecordingSettings?: boolean;
}

interface UseMinimalAssignmentSourceControllerParams {
  configuredSttProviders: readonly string[] | null | undefined;
  defaultSttProvider: SttProvider | null;
  initialSelectedStudentId?: string | null;
  getAssignmentSessionId: () => string | null;
  onBeforeUploadReset: () => void;
}

export interface SourceController extends SourceHydrationSnapshot {
  canonicalAssignmentResume: AssignmentSession | null;
  consumeCanonicalAssignmentResume: () => void;
  uploading: boolean;
  canRetryUpload: boolean;
  replacingAudio: boolean;
  uploadProgress: number;
  selectedSttProvider: SttProvider;
  sttProviderOverrideActive: boolean;
  selectedAudioTopology: AudioInputTopology;
  transcriptSaving: boolean;
  manualTranscriptSaving: boolean;
  manualTranscriptError: string | null;
  studentOptions: StudentOption[];
  studentOptionsLoading: boolean;
  studentOptionsResolved: boolean;
  studentOptionsError: string | null;
  sttProviders: readonly SttProvider[];
  selectedStudent: StudentOption | null;
  transcriptDirty: boolean;
  transcriptRecoveryConflict: boolean;
  transcriptReady: boolean;
  setTranscriptText: (value: string) => void;
  loadStudentOptions: () => Promise<void>;
  handleStudentSelectionChange: (nextStudentId: string) => void;
  handleSelectedSttProviderChange: (provider: SttProvider | 'auto') => void;
  handleSelectedAudioTopologyChange: (topology: AudioInputTopology) => void;
  handleFiles: (files: File[]) => void;
  beginAudioReplacement: () => void;
  cancelAudioReplacement: () => void;
  handleCancelUpload: () => void;
  retryPendingUpload: () => void;
  loadTranscript: () => Promise<void>;
  refreshTranscriptPreservingLocal: () => Promise<void>;
  reconcileRecordingAndTranscript: () => Promise<void>;
  isCurrentTranscriptSaved: (saved: RecordingTranscriptResponse) => boolean;
  handleSaveTranscript: (speakerRoleMapping?: {
    roles: { speaker: number; role: 'teacher' | 'student' }[];
  }) => Promise<RecordingTranscriptResponse | null>;
  createManualTranscript: (text: string, displayName?: string) => Promise<void>;
  resetSourceFlow: (options?: SourceResetOptions) => void;
  applyHydratedSnapshot: (
    snapshot: SourceHydrationSnapshot,
    resumedUpload?: ResumedUpload | null,
  ) => void;
}

function isSttProvider(value: string | null | undefined): value is SttProvider {
  return value === 'deepgram' || value === 'elevenlabs' || value === 'google';
}

export function useMinimalAssignmentSourceController({
  configuredSttProviders,
  defaultSttProvider,
  initialSelectedStudentId,
  getAssignmentSessionId,
  onBeforeUploadReset,
}: UseMinimalAssignmentSourceControllerParams): SourceController {
  const [recording, setRecording] = useState<RecordingListItem | null>(null);
  const [canonicalAssignmentResume, setCanonicalAssignmentResume] =
    useState<AssignmentSession | null>(null);
  const [recordingStatus, setRecordingStatus] = useState<RecordingStatus | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [replacingAudio, setReplacingAudio] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [selectedSttProvider, setSelectedSttProvider] = useState<SttProvider>('deepgram');
  const [sttProviderOverrideActive, setSttProviderOverrideActive] = useState(false);
  const [selectedAudioTopology, setSelectedAudioTopology] =
    useState<AudioInputTopology>('mixed_recording');
  /** The upload this page shows. Letting go of it never stops the upload itself. */
  const shownUploadRef = useRef<{ cancel?: () => void } | null>(null);
  const [retryableUpload, setRetryableUpload] = useState<RecordingUpload | null>(null);
  /** Selected for this assignment on the server, but not received here. */
  const unresolvedUploadIdRef = useRef<string | null>(null);
  const sttProviderUserChangedRef = useRef(false);
  const [transcript, setTranscript] = useState<RecordingTranscriptResponse | null>(null);
  const [transcriptText, setTranscriptText] = useState('');
  const [transcriptStatus, setTranscriptStatus] = useState<TranscriptUiStatus>('idle');
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [transcriptSaving, setTranscriptSaving] = useState(false);
  const [manualTranscriptSaving, setManualTranscriptSaving] = useState(false);
  const [manualTranscriptError, setManualTranscriptError] = useState<string | null>(null);
  const [studentOptions, setStudentOptions] = useState<StudentOption[]>([]);
  const [studentOptionsLoading, setStudentOptionsLoading] = useState(false);
  const [studentOptionsResolved, setStudentOptionsResolved] = useState(false);
  const [studentOptionsError, setStudentOptionsError] = useState<string | null>(null);
  const [selectedStudentId, setSelectedStudentId] = useState(initialSelectedStudentId ?? '');
  const [uploadCacheNotice, setUploadCacheNotice] = useState<string | null>(null);
  const latestRecordingRef = useRef<RecordingListItem | null>(null);
  const latestTranscriptIdRef = useRef<string | null>(null);
  const latestTranscriptRef = useRef<RecordingTranscriptResponse | null>(null);
  const transcriptTextRef = useRef('');
  const transcriptSaveQueueRef = useRef<Promise<RecordingTranscriptResponse | null>>(
    Promise.resolve(null),
  );
  const pendingTranscriptTextRef = useRef<string | null>(null);
  const transcriptConflictTextRef = useRef<string | null>(null);

  useEffect(() => {
    latestRecordingRef.current = recording;
  }, [recording]);

  useEffect(() => {
    latestTranscriptIdRef.current = transcript?.transcriptId ?? null;
    latestTranscriptRef.current = transcript;
  }, [transcript]);

  useEffect(() => {
    transcriptTextRef.current = transcriptText;
  }, [transcriptText]);

  const sttProviders = useMemo<SttProvider[]>(() => {
    const providers = (configuredSttProviders ?? [])
      .map((provider) => (isSttProvider(provider) ? provider : null))
      .filter((provider): provider is SttProvider => provider !== null);
    const availableProviders =
      providers.length > 0 ? [...new Set(providers)] : FALLBACK_STT_PROVIDERS;
    return selectedAudioTopology === 'trusted_split_channels'
      ? availableProviders.filter((provider) => provider === 'deepgram')
      : availableProviders;
  }, [configuredSttProviders, selectedAudioTopology]);

  const selectedStudent = useMemo(
    () => studentOptions.find((student) => student.id === selectedStudentId) ?? null,
    [selectedStudentId, studentOptions],
  );

  const transcriptDirty = useMemo(() => {
    const original = transcript?.text ?? '';
    return transcriptText.trim() !== original.trim();
  }, [transcript?.text, transcriptText]);

  const transcriptReady = transcriptStatus === 'ready' && transcriptText.trim().length > 0;

  const detachUpload = useCallback(() => {
    shownUploadRef.current = null;
    unresolvedUploadIdRef.current = null;
    setRetryableUpload(null);
    setUploading(false);
    setUploadProgress(0);
  }, []);
  useEffect(
    () => () => {
      shownUploadRef.current = null;
    },
    [],
  );

  const showAcquiredSource = useCallback(
    (operationId: string, acquired: RecordingSourceAcquisitionResult) => {
      unresolvedUploadIdRef.current = null;
      setReplacingAudio(false);
      if ('outcome' in acquired) {
        // The tutor is about to see the assignment that owns this source, so nothing is pending.
        void setRecordingUploadSelection(operationId, false).catch(() => undefined);
        setCanonicalAssignmentResume(acquired.session);
        return;
      }
      latestRecordingRef.current = acquired;
      latestTranscriptIdRef.current = null;
      latestTranscriptRef.current = null;
      transcriptTextRef.current = '';
      pendingTranscriptTextRef.current = null;
      transcriptConflictTextRef.current = null;
      setTranscript(null);
      setTranscriptText('');
      setTranscriptStatus('idle');
      setTranscriptError(null);
      setTranscriptSaving(false);
      setRecording(acquired);
      setRecordingStatus(acquired.status);
      setRecordingError(
        acquired.productState === 'attention' ? getRecordingErrorAction(acquired.errorCode) : null,
      );
      setUploadCacheNotice(
        acquired.cacheHit ? 'Reused an existing transcript for this exact audio file.' : null,
      );
    },
    [],
  );

  const showUpload = useCallback(
    (upload: RecordingUpload) => {
      const shown = { cancel: upload.cancel };
      shownUploadRef.current = shown;
      unresolvedUploadIdRef.current = null;
      setRetryableUpload(null);
      setSelectedFileName(upload.request.file.name);
      setUploadError(null);
      setUploadProgress(upload.progress);
      setUploading(true);
      const unsubscribe = upload.subscribe((progress) => {
        if (shownUploadRef.current === shown) setUploadProgress(progress);
      });
      void upload.outcome.then((outcome) => {
        unsubscribe();
        if (shownUploadRef.current !== shown) return;
        shownUploadRef.current = null;
        setUploading(false);
        if (outcome.kind === 'received') {
          showAcquiredSource(upload.request.operationId, outcome.source);
          return;
        }
        setUploadError(outcome.message);
        if (upload.request.assignmentSessionId) {
          unresolvedUploadIdRef.current = upload.request.operationId;
        }
        if (outcome.kind !== 'rejected') setRetryableUpload(upload);
      });
    },
    [showAcquiredSource],
  );

  /** Another tab, or a request this page no longer holds, is still delivering the recording. */
  const watchRemoteUpload = useCallback(
    (operationId: string) => {
      const shown = {};
      shownUploadRef.current = shown;
      unresolvedUploadIdRef.current = operationId;
      setUploadCacheNotice(REMOTE_UPLOAD_NOTICE);
      const check = async () => {
        if (shownUploadRef.current !== shown) return;
        const known = await getRecordingUploadOperation(operationId).catch(() => undefined);
        if (shownUploadRef.current !== shown) return;
        if (known && isAcquired(known)) {
          shownUploadRef.current = null;
          setUploadCacheNotice(null);
          showAcquiredSource(operationId, known);
        } else if (known === null || known?.status === 'reclaimable') {
          shownUploadRef.current = null;
          setUploadCacheNotice(null);
          setUploadError(INTERRUPTED_UPLOAD_MESSAGE);
        } else setTimeout(() => void check(), REMOTE_UPLOAD_POLL_MS);
      };
      setTimeout(() => void check(), REMOTE_UPLOAD_POLL_MS);
    },
    [showAcquiredSource],
  );

  const resetSourceFlow = useCallback(
    (options?: SourceResetOptions) => {
      detachUpload();
      if (!options?.preserveRecordingSettings) {
        sttProviderUserChangedRef.current = false;
        setSttProviderOverrideActive(false);
        setSelectedAudioTopology('mixed_recording');
      }
      if (options?.nextStudentId !== undefined) {
        setSelectedStudentId(options.nextStudentId);
      } else if (options?.resetStudent) {
        setSelectedStudentId(initialSelectedStudentId ?? '');
      }
      setRecording(null);
      setCanonicalAssignmentResume(null);
      latestRecordingRef.current = null;
      setRecordingStatus(null);
      setRecordingError(null);
      setTranscript(null);
      latestTranscriptIdRef.current = null;
      latestTranscriptRef.current = null;
      setTranscriptText('');
      setTranscriptStatus('idle');
      setTranscriptError(null);
      setTranscriptSaving(false);
      setManualTranscriptSaving(false);
      setManualTranscriptError(null);
      setSelectedFileName(null);
      setUploadError(null);
      setReplacingAudio(false);
      setUploadCacheNotice(null);
    },
    [detachUpload, initialSelectedStudentId],
  );

  const applyHydratedSnapshot = useCallback(
    (snapshot: SourceHydrationSnapshot, resumedUpload: ResumedUpload | null = null) => {
      detachUpload();
      setCanonicalAssignmentResume(null);
      latestRecordingRef.current = snapshot.recording;
      latestTranscriptIdRef.current = snapshot.transcript?.transcriptId ?? null;
      latestTranscriptRef.current = snapshot.transcript;
      setReplacingAudio(false);
      setRecording(snapshot.recording);
      setSelectedAudioTopology(snapshot.recording?.audioTopology ?? 'mixed_recording');
      setRecordingStatus(snapshot.recordingStatus);
      setRecordingError(snapshot.recordingError);
      setSelectedFileName(snapshot.selectedFileName);
      setTranscript(snapshot.transcript);
      setTranscriptText(snapshot.transcriptText);
      setTranscriptStatus(snapshot.transcriptStatus);
      setTranscriptError(snapshot.transcriptError);
      setSelectedStudentId(snapshot.selectedStudentId);
      setUploadError(snapshot.uploadError);
      setUploadCacheNotice(snapshot.uploadCacheNotice);
      if (!resumedUpload) return;
      // The upload stands in for whatever source the assignment had when it was selected.
      if (resumedUpload.kind === 'acquired') {
        if ('outcome' in resumedUpload.source)
          showAcquiredSource(resumedUpload.operationId, resumedUpload.source);
        return;
      }
      setReplacingAudio(snapshot.recording?.source === 'upload');
      if (resumedUpload.kind === 'elsewhere') {
        watchRemoteUpload(resumedUpload.operationId);
      } else if (resumedUpload.kind === 'interrupted') {
        unresolvedUploadIdRef.current = resumedUpload.operationId;
        setUploadError(INTERRUPTED_UPLOAD_MESSAGE);
      } else {
        const { upload } = resumedUpload;
        // A retry must repeat the settings of the upload it continues.
        setSelectedAudioTopology(upload.request.audioTopology);
        if (upload.request.sttProvider) {
          sttProviderUserChangedRef.current = true;
          setSttProviderOverrideActive(true);
          setSelectedSttProvider(upload.request.sttProvider);
        }
        showUpload(upload);
      }
    },
    [detachUpload, showAcquiredSource, showUpload, watchRemoteUpload],
  );

  const loadStudentOptions = useCallback(async () => {
    setStudentOptionsLoading(true);
    try {
      const response = await fetchStudentOptions();
      const sortedStudents = sortStudentsForPicker(response.students ?? []);
      setStudentOptions(sortedStudents);
      setSelectedStudentId((current) => {
        if (current && sortedStudents.some((student) => student.id === current)) {
          return current;
        }
        return '';
      });
      setStudentOptionsResolved(true);
      setStudentOptionsError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to load students.';
      setStudentOptionsError(message);
    } finally {
      setStudentOptionsLoading(false);
    }
  }, []);

  const handleStudentSelectionChange = useCallback(
    (nextStudentId: string) => {
      if (nextStudentId !== selectedStudentId) detachUpload();
      setSelectedStudentId(nextStudentId);
    },
    [detachUpload, selectedStudentId],
  );

  const handleSelectedSttProviderChange = useCallback((provider: SttProvider | 'auto') => {
    if (provider === 'auto') {
      sttProviderUserChangedRef.current = false;
      setSttProviderOverrideActive(false);
      return;
    }
    sttProviderUserChangedRef.current = true;
    setSttProviderOverrideActive(true);
    setSelectedSttProvider(provider);
  }, []);
  const handleSelectedAudioTopologyChange = useCallback(
    (topology: AudioInputTopology) => {
      if (
        topology === 'trusted_split_channels' &&
        sttProviderUserChangedRef.current &&
        selectedSttProvider !== 'deepgram'
      ) {
        sttProviderUserChangedRef.current = false;
        setSttProviderOverrideActive(false);
      }
      setSelectedAudioTopology(topology);
    },
    [selectedSttProvider],
  );

  const beginAudioReplacement = useCallback(() => {
    if (!latestRecordingRef.current || latestRecordingRef.current.source !== 'upload') return;
    setUploadError(null);
    setReplacingAudio(true);
  }, []);

  const cancelAudioReplacement = useCallback(() => {
    if (uploading) return;
    // Keeping the current recording also has to hold the next time this assignment is opened.
    if (unresolvedUploadIdRef.current) {
      void setRecordingUploadSelection(unresolvedUploadIdRef.current, false).catch(() => undefined);
      setUploadCacheNotice(null);
    }
    detachUpload();
    setUploadError(null);
    setReplacingAudio(false);
  }, [detachUpload, uploading]);

  const handleUpload = useCallback(
    (file: File, previous?: RecordingUpload) => {
      if (uploading) return;
      if (!selectedStudentId) {
        setUploadError('Select a student before uploading a recording.');
        return;
      }
      if (!(replacingAudio && latestRecordingRef.current?.source === 'upload')) {
        onBeforeUploadReset();
        resetSourceFlow({ preserveRecordingSettings: true });
      }
      const selected: Omit<RecordingUploadRequest, 'operationId' | 'file'> = {
        assignmentSessionId: getAssignmentSessionId(),
        studentId: selectedStudentId,
        sttProvider: sttProviderUserChangedRef.current ? selectedSttProvider : null,
        audioTopology: selectedAudioTopology,
      };
      const sameUpload =
        previous !== undefined &&
        previous.request.assignmentSessionId === selected.assignmentSessionId &&
        previous.request.studentId === selected.studentId &&
        previous.request.sttProvider === selected.sttProvider &&
        previous.request.audioTopology === selected.audioTopology;
      showUpload(
        sameUpload
          ? startRecordingUpload(previous.request, previous)
          : startRecordingUpload({ ...selected, operationId: crypto.randomUUID(), file }),
      );
    },
    [
      getAssignmentSessionId,
      onBeforeUploadReset,
      replacingAudio,
      resetSourceFlow,
      selectedAudioTopology,
      selectedStudentId,
      selectedSttProvider,
      showUpload,
      uploading,
    ],
  );

  const handleFiles = useCallback(
    (files: File[]) => {
      // A file-selection event is explicit new/replacement intent. Retrying an
      // ambiguous request is a separate UI action and is the only UUID reuse path.
      if (files[0]) handleUpload(files[0]);
    },
    [handleUpload],
  );

  const handleCancelUpload = useCallback(() => shownUploadRef.current?.cancel?.(), []);

  const retryPendingUpload = useCallback(() => {
    if (retryableUpload) handleUpload(retryableUpload.request.file, retryableUpload);
  }, [handleUpload, retryableUpload]);

  const loadTranscriptForRecording = useCallback(
    async (recordingId: string, currentRecordingStatus: RecordingStatus | null) => {
      setTranscriptStatus('loading');
      setTranscriptError(null);

      try {
        const response = await fetchRecordingTranscript(recordingId);
        if (latestRecordingRef.current?.recordingId !== recordingId) return;
        latestTranscriptIdRef.current = response.transcriptId;
        latestTranscriptRef.current = response;
        setTranscript(response);
        setTranscriptText(response.text ?? '');
        setTranscriptStatus('ready');
      } catch (error) {
        if (latestRecordingRef.current?.recordingId !== recordingId) return;
        const message = error instanceof Error ? error.message : 'Unable to load transcript.';
        if (currentRecordingStatus && currentRecordingStatus !== 'transcribed') {
          setTranscriptStatus('processing');
          setTranscriptError(null);
        } else {
          setTranscriptStatus('failed');
          setTranscriptError(message);
        }
      }
    },
    [],
  );

  const loadTranscript = useCallback(async () => {
    if (!recording?.recordingId) return;
    await loadTranscriptForRecording(recording.recordingId, recordingStatus);
  }, [loadTranscriptForRecording, recording?.recordingId, recordingStatus]);

  const refreshTranscriptPreservingLocal = useCallback(async () => {
    if (!recording?.recordingId) return;
    const recordingId = recording.recordingId;
    const durable = latestTranscriptRef.current;
    const localText = transcriptTextRef.current.trim();
    const durableText = durable?.text?.trim() ?? '';
    const preserveLocalText = localText !== durableText;
    try {
      const response = await fetchRecordingTranscript(recordingId);
      if (latestRecordingRef.current?.recordingId !== recordingId) return;
      const remoteText = response.text?.trim() ?? '';
      const remoteChanged =
        durable !== null &&
        (response.workingVersion !== durable.workingVersion ||
          response.contentHash !== durable.contentHash);
      latestTranscriptRef.current = response;
      setTranscript(response);
      if (preserveLocalText && remoteChanged && localText !== remoteText) {
        transcriptConflictTextRef.current = localText;
        setTranscriptError(
          'Newer saved transcript work was found. Review your text before retrying.',
        );
      } else {
        transcriptConflictTextRef.current = null;
        if (!preserveLocalText) setTranscriptText(response.text ?? '');
        setTranscriptError(null);
      }
      setTranscriptStatus('ready');
    } catch (error) {
      if (latestRecordingRef.current?.recordingId !== recordingId) return;
      setTranscriptError(error instanceof Error ? error.message : 'Unable to refresh transcript.');
    }
  }, [recording?.recordingId]);

  const reconcileRecordingAndTranscript = useCallback(async () => {
    const recordingId = latestRecordingRef.current?.recordingId;
    if (!recordingId) return;
    try {
      const updated = await getRecordingStatus(recordingId);
      if (latestRecordingRef.current?.recordingId !== recordingId) return;
      latestRecordingRef.current = updated;
      setRecording(updated);
      setSelectedAudioTopology(updated.audioTopology ?? 'mixed_recording');
      setRecordingStatus(updated.status);
      setRecordingError(
        updated.productState === 'attention' ? getRecordingErrorAction(updated.errorCode) : null,
      );
      await refreshTranscriptPreservingLocal();
    } catch (error) {
      if (latestRecordingRef.current?.recordingId !== recordingId) return;
      setRecordingError(
        error instanceof Error ? error.message : 'Unable to refresh the recording source.',
      );
    }
  }, [refreshTranscriptPreservingLocal]);

  const transcriptRecoveryConflict = transcriptConflictTextRef.current === transcriptText.trim();

  useEffect(() => {
    if (!recording?.recordingId) return;
    const recordingId = recording.recordingId;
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

    const applyRecordingTransition = (updated: RecordingListItem) => {
      if (latestRecordingRef.current?.recordingId !== recordingId) return false;
      const selected = selectNewestRecording(latestRecordingRef.current, updated);
      if (selected !== updated) return true;
      latestRecordingRef.current = selected;
      setRecording(selected);
      setRecordingStatus(selected.status);
      setRecordingError(
        selected.productState === 'attention' ? getRecordingErrorAction(selected.errorCode) : null,
      );
      const decision = getRecordingPollingDecision({
        recording: selected,
        hasTranscriptId: Boolean(latestTranscriptIdRef.current),
      });
      if (decision.shouldLoadTranscript) {
        void loadTranscriptForRecording(recordingId, selected.status);
      }
      if (decision.shouldMarkTranscriptFailed) {
        setTranscriptStatus('failed');
        setTranscriptError(decision.transcriptFailureMessage);
      }
      if (!decision.shouldContinuePolling) {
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
        void pollRecording();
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

    const pollRecording = async (scheduleNext = true) => {
      try {
        const updated = await getRecordingStatus(recordingId);
        if (!active) return;
        const shouldContinue = applyRecordingTransition(updated);
        if (shouldContinue && scheduleNext) {
          fallbackDelay = getNextFallbackPollingDelay(fallbackDelay);
          scheduleFallbackPoll(fallbackDelay);
        }
      } catch (error) {
        if (!active) return;
        const message =
          error instanceof Error ? error.message : 'Unable to refresh recording status.';
        setRecordingError(message);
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

    const applyRecordingEvent = (event: JobEvent) => {
      if (event.type !== 'recording_state_changed') return;
      if (event.recordingId !== recordingId) return;
      if (!active) return;
      const currentRecording = latestRecordingRef.current;
      if (!currentRecording || currentRecording.recordingId !== recordingId) return;
      armSseStaleTimeout();
      const { type: _type, ...updated } = event;
      applyRecordingTransition(updated);
    };

    documentRef?.addEventListener('visibilitychange', handleVisibilityChange);

    try {
      eventSource = subscribeToJobEvents(applyRecordingEvent, {
        recordingIds: [recordingId],
        onOpen: armSseStaleTimeout,
        onError: startFallbackPolling,
      });
      armSseStaleTimeout();
      void pollRecording(false);
    } catch {
      startFallbackPolling();
    }

    return () => {
      stopMonitoring();
      documentRef?.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadTranscriptForRecording, recording?.recordingId]);

  useEffect(() => {
    if (transcriptText.trim()) {
      setTranscriptStatus('ready');
      setTranscriptError(null);
    }
  }, [transcriptText]);

  const handleSaveTranscript = useCallback(
    async (speakerRoleMapping?: {
      roles: { speaker: number; role: 'teacher' | 'student' }[];
    }): Promise<RecordingTranscriptResponse | null> => {
      if (!recording?.recordingId) return null;
      const normalizedText = transcriptText.trim();
      if (pendingTranscriptTextRef.current === normalizedText && !speakerRoleMapping) {
        return transcriptSaveQueueRef.current;
      }
      if (!latestTranscriptRef.current?.workingVersion) {
        setTranscriptError('Reload the transcript before saving this edit.');
        return null;
      }
      setTranscriptSaving(true);
      setTranscriptError(null);
      pendingTranscriptTextRef.current = normalizedText;
      const run = transcriptSaveQueueRef.current
        .catch(() => null)
        .then(async () => {
          const current = latestTranscriptRef.current;
          if (!current?.workingVersion)
            throw new Error('Reload the transcript before saving this edit.');
          const response = await updateRecordingTranscript(
            recording.recordingId,
            normalizedText,
            current.workingVersion,
            speakerRoleMapping,
          );
          latestTranscriptRef.current = response;
          transcriptConflictTextRef.current = null;
          setTranscript(response);
          if (transcriptTextRef.current.trim() === normalizedText) {
            setTranscriptText(response.text ?? normalizedText);
          }
          setTranscriptStatus('ready');
          return response;
        });
      transcriptSaveQueueRef.current = run;
      try {
        return await run;
      } catch (error) {
        if (error instanceof ArtifactWorkingConflictApiError) {
          try {
            const latest = await fetchRecordingTranscript(recording.recordingId);
            latestTranscriptRef.current = latest;
            setTranscript(latest);
            transcriptConflictTextRef.current = normalizedText;
          } catch {
            // Keep the conflict result and local buffer; a later retry can refresh again.
          }
        }
        const message = error instanceof Error ? error.message : 'Unable to save transcript.';
        setTranscriptError(message);
        return null;
      } finally {
        if (pendingTranscriptTextRef.current === normalizedText) {
          pendingTranscriptTextRef.current = null;
        }
        setTranscriptSaving(false);
      }
    },
    [recording?.recordingId, transcriptText],
  );

  useEffect(() => {
    if (!transcriptDirty || !recording?.recordingId || !transcript?.workingVersion) return;
    if (transcriptConflictTextRef.current === transcriptText.trim()) return;
    const timeout = setTimeout(() => {
      void handleSaveTranscript();
    }, 1500);
    return () => clearTimeout(timeout);
  }, [
    handleSaveTranscript,
    recording?.recordingId,
    transcript?.workingVersion,
    transcriptDirty,
    transcriptRecoveryConflict,
    transcriptText,
  ]);

  const createManualTranscript = useCallback(
    async (text: string, displayName = 'Pasted lesson transcript') => {
      const normalizedText = text.trim();
      if (!selectedStudentId) {
        setManualTranscriptError('Select a student before adding an existing transcript.');
        return;
      }
      if (!normalizedText) {
        setManualTranscriptError('Paste the existing transcript before continuing.');
        return;
      }

      setManualTranscriptSaving(true);
      setManualTranscriptError(null);
      setUploadError(null);
      setTranscriptError(null);
      onBeforeUploadReset();
      try {
        const created = await createManualTranscriptSource({
          studentId: selectedStudentId,
          text: normalizedText,
          displayName,
        });
        if ('outcome' in created) {
          const pendingUploadId = created.session.pendingSourceUploadId;
          if (pendingUploadId && created.session.id === getAssignmentSessionId()) {
            // This transcript was already the source. Choosing it again also ends its replacement.
            await setRecordingUploadSelection(pendingUploadId, false);
          }
          setCanonicalAssignmentResume(created.session);
          return;
        }
        detachUpload();
        latestRecordingRef.current = created;
        setRecording(created);
        setRecordingStatus(created.status);
        setRecordingError(
          created.productState === 'attention' ? getRecordingErrorAction(created.errorCode) : null,
        );
        setSelectedFileName(created.displayName || displayName);
        setUploadCacheNotice(null);

        const loaded = await fetchRecordingTranscript(created.recordingId);
        setTranscript(loaded);
        setTranscriptText(loaded.text ?? normalizedText);
        setTranscriptStatus('ready');
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Unable to save the existing transcript.';
        setManualTranscriptError(message);
      } finally {
        setManualTranscriptSaving(false);
      }
    },
    [detachUpload, getAssignmentSessionId, onBeforeUploadReset, selectedStudentId],
  );

  const consumeCanonicalAssignmentResume = useCallback(
    () => setCanonicalAssignmentResume(null),
    [],
  );

  useEffect(() => {
    if (sttProviders.length === 0) return;
    const preferredProvider =
      defaultSttProvider && sttProviders.includes(defaultSttProvider)
        ? defaultSttProvider
        : sttProviders[0];
    if (!preferredProvider) return;
    if (
      defaultSttProvider &&
      sttProviders.includes(defaultSttProvider) &&
      !sttProviderUserChangedRef.current &&
      selectedSttProvider !== defaultSttProvider
    ) {
      setSelectedSttProvider(defaultSttProvider);
      return;
    }

    if (!sttProviders.includes(selectedSttProvider)) {
      setSelectedSttProvider(preferredProvider);
    }
  }, [defaultSttProvider, selectedSttProvider, sttProviders]);

  return {
    canonicalAssignmentResume,
    consumeCanonicalAssignmentResume,
    recording,
    recordingStatus,
    recordingError,
    uploading,
    canRetryUpload: Boolean(retryableUpload) && !uploading,
    replacingAudio,
    uploadProgress,
    uploadError,
    selectedFileName,
    selectedSttProvider,
    sttProviderOverrideActive,
    selectedAudioTopology,
    transcript,
    transcriptText,
    transcriptStatus,
    transcriptError,
    transcriptSaving,
    manualTranscriptSaving,
    manualTranscriptError,
    studentOptions,
    studentOptionsLoading,
    studentOptionsResolved,
    studentOptionsError,
    selectedStudentId,
    uploadCacheNotice,
    sttProviders,
    selectedStudent,
    transcriptDirty,
    transcriptRecoveryConflict,
    transcriptReady,
    setTranscriptText,
    loadStudentOptions,
    handleStudentSelectionChange,
    handleSelectedSttProviderChange,
    handleSelectedAudioTopologyChange,
    handleFiles,
    beginAudioReplacement,
    cancelAudioReplacement,
    handleCancelUpload,
    retryPendingUpload,
    loadTranscript,
    refreshTranscriptPreservingLocal,
    reconcileRecordingAndTranscript,
    isCurrentTranscriptSaved: (saved) =>
      transcriptTextRef.current.trim() === (saved.text ?? '').trim() &&
      latestTranscriptRef.current?.workingVersion === saved.workingVersion &&
      latestTranscriptRef.current?.contentHash === saved.contentHash,
    handleSaveTranscript,
    createManualTranscript,
    resetSourceFlow,
    applyHydratedSnapshot,
  };
}
