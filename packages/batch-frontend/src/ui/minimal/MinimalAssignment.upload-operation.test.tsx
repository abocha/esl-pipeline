// biome-ignore-all assist/source/organizeImports: the test harness must register API mocks before the controller module loads.
import { act, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  testApi as api,
  createMinimalUser,
  makeAssignmentSession,
  makeRecording,
  makeTranscript,
  renderMinimalAssignment,
  testScreen as screen,
  setupMinimalAssignmentTest,
  startNewAssignmentForLearner,
  testVi as vi,
  testWaitFor as waitFor,
} from './MinimalAssignment.test-harness';
import { useMinimalAssignmentSourceController } from './MinimalAssignment.source';
import {
  findAssignmentUpload,
  forgetRecordingUploads,
  startRecordingUpload,
} from './recording-uploads';

describe('MinimalAssignment upload operation ownership', () => {
  afterEach(() => {
    globalThis.history.replaceState(null, '', '/');
  });

  it('reconciles an uncertain upload before retrying the same browser-owned operation UUID', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    vi.mocked(api.uploadRecording)
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({
        recordingId: 'recording-1',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'lesson.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      });

    renderMinimalAssignment();
    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await screen.findByText(/Network Error/i);
    fireEvent.click(screen.getByRole('button', { name: /Retry upload/i }));

    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(2));
    const firstOperationId = vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId;
    const secondOperationId = vi.mocked(api.uploadRecording).mock.calls[1]?.[1]?.uploadOperationId;
    expect(firstOperationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(secondOperationId).toBe(firstOperationId);
    expect(api.getRecordingUploadOperation).toHaveBeenCalledWith(firstOperationId);
  });

  it('treats a new file-selection event as a fresh logical upload after an ambiguous failure', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    vi.mocked(api.uploadRecording)
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({
        recordingId: 'recording-2',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'replacement.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      });

    renderMinimalAssignment();
    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await screen.findByText(/Network Error/i);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));

    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(2));
    const firstOperationId = vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId;
    const secondOperationId = vi.mocked(api.uploadRecording).mock.calls[1]?.[1]?.uploadOperationId;
    expect(secondOperationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(secondOperationId).not.toBe(firstOperationId);
    expect(api.getRecordingUploadOperation).not.toHaveBeenCalledWith(firstOperationId);
  });

  it('uses a fresh operation for an explicit replacement action', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    vi.mocked(api.uploadRecording)
      .mockResolvedValueOnce({
        recordingId: 'recording-original',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'original.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        recordingId: 'recording-replacement',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'replacement.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      });

    renderMinimalAssignment();
    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await screen.findByText(/original\.mp3/i);
    fireEvent.click(screen.getByRole('button', { name: /Replace audio/i }));
    fireEvent.click(screen.getByRole('button', { name: /Drop replacement audio/i }));

    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.uploadRecording).mock.calls[1]?.[1]?.uploadOperationId).not.toBe(
      vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId,
    );
  });

  it('keeps an explicitly canceled in-flight request retryable because dispatch may have occurred', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    vi.mocked(api.uploadRecording)
      .mockImplementationOnce(
        async (_file, options) =>
          await new Promise<never>((_resolve, reject) => {
            options?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Canceled', 'AbortError')),
              { once: true },
            );
          }),
      )
      .mockResolvedValueOnce({
        recordingId: 'recording-after-cancel',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'lesson.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      });

    renderMinimalAssignment();
    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await screen.findByRole('button', { name: /^Cancel$/i });
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
    await screen.findByText(/Upload canceled/i);
    fireEvent.click(screen.getByRole('button', { name: /Retry upload/i }));

    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.uploadRecording).mock.calls[1]?.[1]?.uploadOperationId).toBe(
      vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId,
    );
  });

  it('does not create pending upload state while client preconditions keep source selection locked', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    renderMinimalAssignment();

    await screen.findByRole('button', { name: /Start new assignment/i });
    expect(screen.queryByRole('button', { name: /Drop audio file/i })).toBeNull();
    expect(api.uploadRecording).not.toHaveBeenCalled();

    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(1));
    expect(vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId).toMatch(
      /^[0-9a-f-]{36}$/i,
    );
  });

  it('retires a locally rejected upload operation so the next genuine upload gets a fresh UUID', async () => {
    setupMinimalAssignmentTest();
    const user = createMinimalUser();
    vi.mocked(api.uploadRecording)
      .mockRejectedValueOnce(
        new api.RecordingUploadPreDispatchError(
          'Choose a source file at or below the configured 2 GiB operational upload limit.',
        ),
      )
      .mockResolvedValueOnce({
        recordingId: 'recording-after-local-rejection',
        status: 'queued',
        productState: 'waiting',
        runState: 'queued',
        errorCode: null,
        audioLifecycle: 'retained',
        audioAvailable: true,
        transcriptId: null,
        error: null,
        source: 'upload',
        studentId: 'student-alex',
        displayName: 'lesson.mp3',
        durationSec: null,
        channels: null,
        audioTopology: 'mixed_recording',
        bytes: 5,
        createdAt: '2026-09-05T00:00:00.000Z',
        updatedAt: '2026-09-05T00:00:00.000Z',
      });

    renderMinimalAssignment();
    await startNewAssignmentForLearner(user);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));
    await screen.findByText(/Choose a source file at or below the configured 2 GiB/i);
    fireEvent.click(screen.getByRole('button', { name: /Drop audio file/i }));

    await waitFor(() => expect(api.uploadRecording).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.uploadRecording).mock.calls[1]?.[1]?.uploadOperationId).not.toBe(
      vi.mocked(api.uploadRecording).mock.calls[0]?.[1]?.uploadOperationId,
    );
    expect(api.getRecordingUploadOperation).not.toHaveBeenCalled();
  });

  describe('leaving and reopening the assignment', () => {
    const sessionId = 'session-left';
    const reopen = (overrides: Parameters<typeof makeAssignmentSession>[0] = {}) => {
      const session = makeAssignmentSession({
        id: sessionId,
        studentId: 'student-alex',
        confirmedStep: 'student',
        recordingId: null,
        transcriptId: null,
        ...overrides,
      });
      vi.mocked(api.listAssignmentSessions).mockResolvedValue({
        sessions: [session],
        total: 1,
        limit: 20,
      });
      vi.mocked(api.fetchAssignmentSession).mockResolvedValue(session);
      globalThis.history.replaceState(null, '', `/?sessionId=${sessionId}`);
      return renderMinimalAssignment();
    };

    it('keeps sending the file and shows the same upload on return', async () => {
      setupMinimalAssignmentTest();
      let finish: ((recording: ReturnType<typeof makeRecording>) => void) | undefined;
      vi.mocked(api.uploadRecording).mockImplementationOnce((_file, options) => {
        queueMicrotask(() => options?.onProgress?.(15, 15, 100));
        return new Promise((resolve) => {
          finish = resolve;
        });
      });

      const first = reopen();
      fireEvent.click(await screen.findByRole('button', { name: /Drop audio file/i }));
      await screen.findAllByText(/15%/);
      const options = vi.mocked(api.uploadRecording).mock.calls[0]?.[1];
      expect(options?.assignmentSessionId).toBe(sessionId);
      first.unmount();
      expect(options?.signal?.aborted).toBe(false);

      reopen({ pendingSourceUploadId: options?.uploadOperationId ?? null });
      await screen.findAllByText(/15%/);
      finish?.(makeRecording({ displayName: 'left-behind.mp3', status: 'queued' }));

      await screen.findAllByText(/left-behind\.mp3/i);
      expect(api.uploadRecording).toHaveBeenCalledTimes(1);
    });

    it('attaches the source that arrived meanwhile instead of the one it replaces', async () => {
      setupMinimalAssignmentTest();
      vi.mocked(api.getRecordingUploadOperation).mockResolvedValue(
        makeRecording({
          recordingId: 'recording-new',
          transcriptId: 'transcript-new',
          displayName: 'replacement.mp3',
          status: 'transcribed',
        }),
      );
      vi.mocked(api.fetchRecordingTranscript).mockImplementation(async (recordingId) =>
        makeTranscript({ recordingId, transcriptId: 'transcript-new' }),
      );

      reopen({
        recordingId: 'recording-old',
        transcriptId: 'transcript-old',
        pendingSourceUploadId: '33333333-3333-4333-8333-333333333333',
      });

      await waitFor(() =>
        expect(api.attachAssignmentSource).toHaveBeenCalledWith(
          sessionId,
          expect.objectContaining({
            recordingId: 'recording-new',
            transcriptId: 'transcript-new',
          }),
        ),
      );
      expect(api.getRecording).not.toHaveBeenCalledWith('recording-old');
      expect(api.uploadRecording).not.toHaveBeenCalled();
    });

    it('asks for the file again when it never fully arrived, until the tutor keeps the old one', async () => {
      setupMinimalAssignmentTest();
      const operationId = '33333333-3333-4333-8333-333333333333';
      vi.mocked(api.getRecordingUploadOperation).mockResolvedValue({
        operationId,
        recordingId: 'recording-partial',
        status: 'reclaimable',
      });

      reopen({
        recordingId: 'recording-old',
        transcriptId: 'transcript-old',
        pendingSourceUploadId: operationId,
      });

      await screen.findByText(/did not finish uploading/i);
      fireEvent.click(screen.getByRole('button', { name: /Cancel replacement/i }));
      await waitFor(() =>
        expect(api.setRecordingUploadSelection).toHaveBeenCalledWith(operationId, false),
      );
      expect(screen.queryByText(/did not finish uploading/i)).toBeNull();
    });
  });

  it('sends a file only after its choice is recorded, and withdraws a canceled one after that', async () => {
    setupMinimalAssignmentTest();
    let recorded: (() => void) | undefined;
    vi.mocked(api.reserveRecordingUpload).mockImplementationOnce(
      () => new Promise((resolve) => (recorded = resolve)),
    );
    vi.mocked(api.uploadRecording).mockRejectedValue(new Error('Network Error'));
    const choose = (operationId: string) =>
      startRecordingUpload({
        operationId,
        assignmentSessionId: 'session-order',
        studentId: 'student-alex',
        sttProvider: null,
        audioTopology: 'mixed_recording',
        file: new File(['a'], 'lesson.mp3'),
      });
    const first = choose('operation-first');
    first.cancel();
    const second = choose('operation-second');
    await act(async () => undefined);
    expect(api.reserveRecordingUpload).toHaveBeenCalledTimes(1);
    expect(api.uploadRecording).not.toHaveBeenCalled();
    expect(api.setRecordingUploadSelection).not.toHaveBeenCalled();

    recorded?.();
    expect(await first.outcome).toMatchObject({ kind: 'canceled' });
    expect(await second.outcome).toMatchObject({ kind: 'failed' });
    expect(vi.mocked(api.reserveRecordingUpload).mock.calls.map(([id]) => id)).toEqual([
      'operation-first',
      'operation-second',
    ]);
    expect(api.setRecordingUploadSelection).toHaveBeenCalledWith('operation-first', false);

    expect(findAssignmentUpload('session-order')).toBe(second);
    forgetRecordingUploads();
    expect(findAssignmentUpload('session-order')).toBeNull();
  });

  it('does not show an upload in the assignment opened after it', async () => {
    setupMinimalAssignmentTest();
    let finish: ((recording: ReturnType<typeof makeRecording>) => void) | undefined;
    vi.mocked(api.uploadRecording).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );

    function TwoAssignmentsHarness() {
      const source = useMinimalAssignmentSourceController({
        configuredSttProviders: ['deepgram'],
        defaultSttProvider: 'deepgram',
        initialSelectedStudentId: 'student-alex',
        getAssignmentSessionId: () => 'session-first',
        onBeforeUploadReset: () => undefined,
      });
      return (
        <div>
          <button type="button" onClick={() => source.handleFiles([new File(['a'], 'first.mp3')])}>
            Select audio
          </button>
          <button type="button" onClick={() => source.resetSourceFlow()}>
            Open another assignment
          </button>
          <span>{source.uploading ? 'uploading' : 'idle'}</span>
          <span>{source.recording?.displayName ?? 'no recording'}</span>
        </div>
      );
    }

    render(<TwoAssignmentsHarness />);
    fireEvent.click(screen.getByRole('button', { name: /Select audio/i }));
    await screen.findByText('uploading');
    fireEvent.click(screen.getByRole('button', { name: /Open another assignment/i }));
    await screen.findByText('idle');
    await act(async () => finish?.(makeRecording({ displayName: 'first.mp3' })));

    expect(screen.getByText('no recording')).toBeTruthy();
  });
});
