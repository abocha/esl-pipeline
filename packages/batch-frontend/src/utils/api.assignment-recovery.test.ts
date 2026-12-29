import type { AxiosError } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ArtifactWorkingConflictApiError,
  AssignmentLessonAlreadyActiveApiError,
  AssignmentLessonConflictApiError,
  AssignmentSpeakerRoleMappingRequiredApiError,
  attachAssignmentSource,
  confirmAssignmentSessionStep,
  confirmStudentAssignmentSession,
  fetchAssignmentMaterialTranscript,
  finishTranscriptAssignmentSession,
  listAssignmentSessions,
  publishAssignmentCorrection,
  shareAssignmentSession,
  startHomeworkAssignmentSession,
  updateAssignmentSessionRecovery,
  updateDraft,
  updateRecordingTranscript,
} from './api';
import apiClient from './api-client';

vi.mock('./api-client', () => ({
  __esModule: true,
  default: {
    get: vi.fn(),
    patch: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
  },
  buildApiProxyPath: vi.fn((path: string) => `/api${path}`),
  getApiAuthToken: vi.fn(() => null),
  handleApiError: vi.fn(
    (error: { response?: { status?: number } }) => `HTTP ${error.response?.status ?? 0}`,
  ),
  isAuthError: vi.fn(
    (error: { response?: { status?: number } }) =>
      error.response?.status === 401 || error.response?.status === 403,
  ),
}));

function makeAxiosError(status?: number, data?: unknown): AxiosError {
  return {
    name: 'AxiosError',
    message: 'request failed',
    isAxiosError: true,
    config: {} as AxiosError['config'],
    response:
      status === undefined
        ? undefined
        : ({ status, statusText: String(status), headers: {}, config: {}, data } as never),
    toJSON: () => ({}),
  } as AxiosError;
}

describe('assignment recovery API', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.mocked(apiClient.post).mockReset();
  });

  it.each(['confirm', 'recovery'] as const)(
    'retains the accepted session on %s lesson-charge conflict without retrying the stale charge',
    async (entry) => {
      const session = {
        id: 'saved-session',
        studentId: 'student-1',
        lessonId: 'lesson-1',
        revision: 2,
      };
      const error = makeAxiosError(409, { code: 'assignment_lesson_changed', session });
      const call = entry === 'confirm' ? vi.mocked(apiClient.post) : vi.mocked(apiClient.patch);
      call.mockReset().mockRejectedValueOnce(error);
      const operation =
        entry === 'confirm'
          ? confirmStudentAssignmentSession({
              requestId: 'request-1',
              studentId: 'student-1',
              lessonId: 'lesson-1',
              expectedLessonPlannedCharge: false,
              expectedLessonStatus: 'scheduled',
            })
          : updateAssignmentSessionRecovery('saved-session', {
              expectedRevision: 1,
              patch: { lessonId: 'lesson-1' },
              expectedLessonPlannedCharge: false,
              expectedLessonStatus: 'scheduled',
            });
      await expect(operation).rejects.toMatchObject({ latestSession: session });
      await expect(operation).rejects.toBeInstanceOf(AssignmentLessonConflictApiError);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [
      'start',
      () =>
        confirmStudentAssignmentSession({
          requestId: 'request-1',
          studentId: 'student-1',
          lessonId: 'lesson-1',
        }),
    ],
    [
      'recovery',
      () =>
        updateAssignmentSessionRecovery('session-2', {
          expectedRevision: 1,
          patch: { lessonId: 'lesson-1' },
        }),
    ],
    [
      'source confirmation',
      () =>
        confirmAssignmentSessionStep('session-2', {
          step: 'source',
          expectedRevision: 1,
          lessonId: 'lesson-1',
          recordingId: 'recording-1',
          transcriptId: 'transcript-1',
          transcriptWorkingVersion: 1,
        }),
    ],
    ['homework start', () => startHomeworkAssignmentSession('session-2', { expectedRevision: 1 })],
  ] as const)("returns the lesson's active assignment from %s without a retry", async (_, run) => {
    const session = { id: 'session-1', lessonId: 'lesson-1', revision: 4 };
    const error = makeAxiosError(409, { code: 'assignment_lesson_already_active', session });
    vi.mocked(apiClient.post).mockReset().mockRejectedValue(error);
    vi.mocked(apiClient.patch).mockReset().mockRejectedValue(error);
    const failure = await run().catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(AssignmentLessonAlreadyActiveApiError);
    expect(failure).toMatchObject({ activeSession: session });
    expect(
      vi.mocked(apiClient.post).mock.calls.length + vi.mocked(apiClient.patch).mock.calls.length,
    ).toBe(1);
    vi.mocked(apiClient.patch).mockReset();
  });

  it('posts explicit material retrieval once and never uses recovery retries', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: { sourceUrl: 'https://youtu.be/abc123XYZ_0', sourceText: 'Caption text.' },
    } as never);
    await expect(
      fetchAssignmentMaterialTranscript('session/1', 'https://youtu.be/abc123XYZ_0'),
    ).resolves.toMatchObject({ sourceText: 'Caption text.' });
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/assignment-sessions/session%2F1/material-transcript',
      { sourceUrl: 'https://youtu.be/abc123XYZ_0' },
    );
    vi.mocked(apiClient.post).mockClear().mockRejectedValueOnce(makeAxiosError(503));
    await expect(
      fetchAssignmentMaterialTranscript('session-1', 'https://youtu.be/abc123XYZ_0'),
    ).rejects.toThrow('HTTP 503');
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('keeps exact finish identity stable across transient retry and sends explicit promotion', async () => {
    vi.useFakeTimers();
    const request = {
      expectedRevision: 5,
      lessonId: null,
      recordingId: 'rec-1',
      transcriptId: 'tx-1',
      transcriptWorkingVersion: 3,
      transcriptHash: 'a'.repeat(64),
    };
    vi.mocked(apiClient.post)
      .mockRejectedValueOnce(makeAxiosError(503))
      .mockResolvedValueOnce({ data: { session: { id: 'session-1' } } } as never);
    const finish = finishTranscriptAssignmentSession('session-1', request);
    await vi.runAllTimersAsync();
    await finish;
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/assignment-sessions/session-1/finish-transcript',
      request,
    );
    expect(vi.mocked(apiClient.post).mock.calls[1]).toEqual(
      vi.mocked(apiClient.post).mock.calls[0],
    );
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: { session: { id: 'session-1' } },
    } as never);
    await startHomeworkAssignmentSession('session-1', { expectedRevision: 6 });
    expect(apiClient.post).toHaveBeenLastCalledWith(
      '/api/assignment-sessions/session-1/start-homework',
      { expectedRevision: 6 },
    );
  });

  it('paginates explicit active and result history without changing the default unfinished list', async () => {
    vi.mocked(apiClient.get).mockResolvedValue({ data: { sessions: [], total: 0, limit: 20 } });
    await listAssignmentSessions();
    expect(apiClient.get).toHaveBeenLastCalledWith('/api/user/assignment-sessions', {
      params: { limit: 20 },
    });
    await listAssignmentSessions(20, 'history', 60);
    expect(apiClient.get).toHaveBeenLastCalledWith('/api/user/assignment-sessions', {
      params: { limit: 20, scope: 'history', offset: 60 },
    });
    await listAssignmentSessions(20, 'active', 40);
    expect(apiClient.get).toHaveBeenLastCalledWith('/api/user/assignment-sessions', {
      params: { limit: 20, scope: 'active', offset: 40 },
    });
  });

  it('preserves the typed transcript working conflict', async () => {
    vi.mocked(apiClient.put).mockRejectedValueOnce(
      makeAxiosError(409, {
        code: 'artifact_working_conflict',
        artifact: { workingVersion: 4, contentHash: 'a'.repeat(64) },
      }),
    );

    await expect(updateRecordingTranscript('rec-1', 'local', 3)).rejects.toMatchObject({
      name: 'ArtifactWorkingConflictApiError',
      latestArtifact: { workingVersion: 4, contentHash: 'a'.repeat(64) },
    });
    expect(apiClient.put).toHaveBeenCalledTimes(1);
  });

  it('posts the authoritative correction payload to the published parent job', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: { job: { jobId: 'child-1' } },
    } as never);

    await expect(
      publishAssignmentCorrection('parent-1', {
        requestId: 'request-1',
        draftId: 'draft-1',
        draftWorkingVersion: 4,
        draftHash: 'a'.repeat(64),
      }),
    ).resolves.toMatchObject({ job: { jobId: 'child-1' } });
    expect(apiClient.post).toHaveBeenCalledWith('/api/jobs/parent-1/publish-correction', {
      requestId: 'request-1',
      draftId: 'draft-1',
      draftWorkingVersion: 4,
      draftHash: 'a'.repeat(64),
    });
  });

  it('retries a transient draft recovery twice with the same CAS request', async () => {
    vi.useFakeTimers();
    vi.mocked(apiClient.put)
      .mockRejectedValueOnce(makeAxiosError(503))
      .mockRejectedValueOnce(makeAxiosError(429))
      .mockResolvedValueOnce({ data: { id: 'draft-1', workingVersion: 2 } } as never);

    const resultPromise = updateDraft('draft-1', 'local', 1);
    await vi.runAllTimersAsync();
    await expect(resultPromise).resolves.toMatchObject({ workingVersion: 2 });
    expect(apiClient.put).toHaveBeenCalledTimes(3);
    expect(vi.mocked(apiClient.put).mock.calls[0]).toEqual(vi.mocked(apiClient.put).mock.calls[2]);
  });

  it('does not retry a session revision conflict', async () => {
    vi.mocked(apiClient.patch).mockRejectedValueOnce(
      makeAxiosError(409, {
        code: 'assignment_session_revision_conflict',
        session: { id: 'session-1', revision: 2 },
      }),
    );

    await expect(
      updateAssignmentSessionRecovery('session-1', { expectedRevision: 1, patch: {} }),
    ).rejects.toMatchObject({ name: 'AssignmentSessionConflictApiError' });
    expect(apiClient.patch).toHaveBeenCalledTimes(1);
  });

  it('posts the explicit source attachment and preserves canonical resume outcomes', async () => {
    const response = {
      outcome: 'existing_assignment_resumed' as const,
      session: { id: 'session-canonical', revision: 7 },
    };
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: response });

    await expect(
      attachAssignmentSource('session-loser', {
        expectedRevision: 1,
        recordingId: 'recording-1',
        transcriptId: 'transcript-1',
      }),
    ).resolves.toEqual(response);
    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/assignment-sessions/session-loser/source-attachment',
      {
        expectedRevision: 1,
        recordingId: 'recording-1',
        transcriptId: 'transcript-1',
      },
    );
  });

  it('preserves the canonical assignment when lesson ownership conflicts', async () => {
    const canonicalSession = { id: 'session-canonical', revision: 7 };
    vi.mocked(apiClient.patch).mockRejectedValueOnce(
      makeAxiosError(409, {
        code: 'assignment_source_already_owned',
        session: canonicalSession,
      }),
    );

    await expect(
      updateAssignmentSessionRecovery('session-duplicate', {
        expectedRevision: 1,
        patch: { recordingId: 'recording-1', transcriptId: 'transcript-1' },
      }),
    ).rejects.toMatchObject({
      name: 'AssignmentSourceOwnershipApiError',
      canonicalSession,
    });
    expect(apiClient.patch).toHaveBeenCalledTimes(1);
  });

  it('preserves a typed artifact conflict from step confirmation', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce(
      makeAxiosError(409, {
        code: 'artifact_working_conflict',
        artifact: { workingVersion: 5, contentHash: 'c'.repeat(64) },
      }),
    );

    await expect(
      confirmAssignmentSessionStep('session-1', {
        step: 'source',
        expectedRevision: 2,
        lessonId: null,
        recordingId: 'recording-1',
        transcriptId: 'transcript-1',
        transcriptWorkingVersion: 4,
      }),
    ).rejects.toMatchObject({
      name: 'ArtifactWorkingConflictApiError',
      latestArtifact: { workingVersion: 5, contentHash: 'c'.repeat(64) },
    });
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('preserves the recoverable speaker-role requirement from Source confirmation', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce(
      makeAxiosError(400, { code: 'assignment_step_speaker_role_mapping_required' }),
    );

    await expect(
      confirmAssignmentSessionStep('session-1', {
        step: 'source',
        expectedRevision: 2,
        lessonId: null,
        recordingId: 'recording-1',
        transcriptId: 'transcript-1',
        transcriptWorkingVersion: 1,
      }),
    ).rejects.toBeInstanceOf(AssignmentSpeakerRoleMappingRequiredApiError);
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'Student',
      () => confirmStudentAssignmentSession({ requestId: 'request-1', studentId: 'student-1' }),
    ],
    [
      'step confirmation',
      () =>
        confirmAssignmentSessionStep('session-1', {
          step: 'context',
          expectedRevision: 2,
          teacherNotes: 'notes',
          profileRevisionId: null,
          profileRevisionHash: null,
        }),
    ],
    [
      'Share',
      () =>
        shareAssignmentSession('session-1', {
          expectedRevision: 3,
          requestId: 'job-1',
        }),
    ],
  ] as const)(
    'retries transient %s mutation failures with the same request',
    async (_label, run) => {
      vi.useFakeTimers();
      vi.mocked(apiClient.post)
        .mockRejectedValueOnce(makeAxiosError(503))
        .mockRejectedValueOnce(makeAxiosError(429))
        .mockResolvedValueOnce({ data: { id: 'result' } } as never);

      const resultPromise = run();
      await vi.runAllTimersAsync();
      await expect(resultPromise).resolves.toBeTruthy();
      expect(apiClient.post).toHaveBeenCalledTimes(3);
      expect(vi.mocked(apiClient.post).mock.calls[0]).toEqual(
        vi.mocked(apiClient.post).mock.calls[2],
      );
    },
  );

  it('stops semantic mutation retry after three total attempts', async () => {
    vi.useFakeTimers();
    vi.mocked(apiClient.post).mockRejectedValue(makeAxiosError(503));

    const resultPromise = confirmStudentAssignmentSession({
      requestId: 'request-1',
      studentId: 'student-1',
    });
    const rejection = resultPromise.catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await rejection).toBeInstanceOf(Error);
    expect(apiClient.post).toHaveBeenCalledTimes(3);
  });

  it('does not retry a semantic session conflict', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce(
      makeAxiosError(409, {
        code: 'assignment_session_revision_conflict',
        session: { id: 'session-1', revision: 4 },
      }),
    );

    await expect(
      shareAssignmentSession('session-1', { expectedRevision: 3, requestId: 'job-1' }),
    ).rejects.toMatchObject({ name: 'AssignmentSessionConflictApiError' });
    expect(apiClient.post).toHaveBeenCalledTimes(1);
  });

  it('exports a concrete artifact conflict error class for UI reconciliation', () => {
    const error = new ArtifactWorkingConflictApiError({
      workingVersion: 2,
      contentHash: 'b'.repeat(64),
    });
    expect(error.latestArtifact.workingVersion).toBe(2);
  });
});
