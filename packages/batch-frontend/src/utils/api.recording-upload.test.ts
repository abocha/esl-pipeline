import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RecordingUploadPreDispatchError,
  RecordingUploadRejectedError,
  uploadRecording,
} from './api';
import apiClient, { buildApiProxyPath } from './api-client';
import {
  RECORDING_DUPLICATE_SPEAKERS_NOT_SEPARATED_ACTION,
  RECORDING_ERROR_ACTIONS,
} from './recording-state';

vi.mock('./api-client', () => ({
  __esModule: true,
  default: {
    post: vi.fn(),
  },
  buildApiProxyPath: vi.fn((path: string) => `/api${path}`),
  getApiAuthToken: vi.fn(() => null),
  handleApiError: vi.fn(() => 'HTTP error'),
  isAuthError: vi.fn(() => false),
}));

const recording = {
  recordingId: 'recording-1',
  status: 'queued',
  transcriptId: null,
  error: null,
  source: 'upload',
  studentId: 'student-1',
  displayName: 'lesson.mp3',
  durationSec: null,
  channels: null,
  audioTopology: 'mixed_recording',
  bytes: 5,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-01T00:00:00.000Z',
} as const;

function expectRecordingUploadRequest(params: Record<string, string> | undefined): void {
  expect(buildApiProxyPath).toHaveBeenCalledWith('/recordings/upload');
  expect(apiClient.post).toHaveBeenCalledWith(
    '/api/recordings/upload',
    expect.any(FormData),
    expect.objectContaining({
      params,
      headers: expect.objectContaining({
        'Content-Type': 'multipart/form-data',
        'x-upload-operation-id': '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
      }),
      onUploadProgress: expect.any(Function),
      signal: undefined,
    }),
  );
}

describe('utils/api recording upload request', () => {
  beforeEach(() => vi.clearAllMocks());

  it('rejects an oversized File before starting a recording upload request', async () => {
    const file = new File(['small sentinel'], 'oversized.mp3', { type: 'audio/mpeg' });
    Object.defineProperty(file, 'size', { value: 2_147_483_649 });

    await expect(uploadRecording(file, { studentId: 'student-1' })).rejects.toMatchObject(
      new RecordingUploadPreDispatchError(
        'Choose a source file at or below the configured 2 GiB operational upload limit.',
      ),
    );
    expect(apiClient.post).not.toHaveBeenCalled();
  });

  it('omits audioTopology for ordinary recordings while preserving a provider override', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: recording } as never);

    await uploadRecording(new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }), {
      studentId: 'student-1',
      sttProvider: 'elevenlabs',
      uploadOperationId: '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
    });

    expectRecordingUploadRequest({
      studentId: 'student-1',
      sttProvider: 'elevenlabs',
    });
  });

  it('serializes trusted split topology alongside a provider override', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: recording } as never);

    await uploadRecording(new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }), {
      studentId: 'student-1',
      sttProvider: 'deepgram',
      audioTopology: 'trusted_split_channels',
      uploadOperationId: '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
    });

    expectRecordingUploadRequest({
      studentId: 'student-1',
      sttProvider: 'deepgram',
      audioTopology: 'trusted_split_channels',
    });
  });

  it('preserves a supplied transport operation identity for an ambiguous retry', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({ data: recording } as never);

    await uploadRecording(new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }), {
      studentId: 'student-1',
      uploadOperationId: '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
    });

    expect(apiClient.post).toHaveBeenCalledWith(
      '/api/recordings/upload',
      expect.any(FormData),
      expect.objectContaining({
        headers: expect.objectContaining({
          'x-upload-operation-id': '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
        }),
      }),
    );
  });

  it('preserves a canonical assignment resume acquisition outcome', async () => {
    vi.mocked(apiClient.post).mockResolvedValueOnce({
      data: {
        outcome: 'existing_assignment_resumed',
        session: { id: 'assignment-1' },
      },
    } as never);

    await expect(
      uploadRecording(new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }), {
        studentId: 'student-1',
        uploadOperationId: '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
      }),
    ).resolves.toMatchObject({
      outcome: 'existing_assignment_resumed',
      session: { id: 'assignment-1' },
    });
  });

  it('throws a non-retryable rejection with duplicate-abstention copy when same-hash abstention is reused', async () => {
    vi.mocked(apiClient.post).mockRejectedValueOnce({
      isAxiosError: true,
      response: {
        status: 400,
        data: {
          error: 'validation_failed',
          code: 'speakers_not_separated',
          cacheHit: true,
          cacheReason: 'acoustic_abstention_reused',
        },
      },
    });

    const caught = await uploadRecording(
      new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }),
      {
        studentId: 'student-1',
        uploadOperationId: '3a4e8b44-4967-4d3e-b8b5-1b4c434873f7',
      },
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RecordingUploadRejectedError);
    expect(caught).toMatchObject({
      code: 'speakers_not_separated',
      message: RECORDING_DUPLICATE_SPEAKERS_NOT_SEPARATED_ACTION,
    });
  });

  it('throws a non-retryable rejection for ordinary 400 speakers_not_separated and keeps capacity 400 retryable', async () => {
    vi.mocked(apiClient.post)
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 400,
          data: { error: 'validation_failed', code: 'speakers_not_separated' },
        },
      })
      .mockRejectedValueOnce({
        isAxiosError: true,
        response: {
          status: 400,
          data: { error: 'validation_failed', code: 'insufficient_upload_capacity' },
        },
      });

    const rejected = await uploadRecording(
      new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }),
      { studentId: 'student-1' },
    ).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(RecordingUploadRejectedError);
    expect(rejected).toMatchObject({
      code: 'speakers_not_separated',
      message: RECORDING_ERROR_ACTIONS.speakers_not_separated,
    });

    const capacity = await uploadRecording(
      new File(['audio'], 'lesson.mp3', { type: 'audio/mpeg' }),
      { studentId: 'student-1' },
    ).catch((error: unknown) => error);
    expect(capacity).toBeInstanceOf(Error);
    expect(capacity).not.toBeInstanceOf(RecordingUploadRejectedError);
    expect((capacity as Error).message).toBe(RECORDING_ERROR_ACTIONS.insufficient_upload_capacity);
  });
});
