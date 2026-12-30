import type {
  RecordingDto,
  RecordingErrorCode,
  RecordingProductState,
} from '@esl-pipeline/contracts';

export const RECORDING_ERROR_ACTIONS: Record<RecordingErrorCode, string> = {
  file_too_large: 'Choose a source file at or below the configured 2 GiB operational upload limit.',
  insufficient_upload_capacity:
    'The server is temporarily short of upload capacity. Try again later.',
  recording_too_long: 'Choose a lesson no longer than 100 minutes.',
  voice_analysis_file_too_large:
    'The lesson audio is larger than 512 MiB, the limit for automatic voice separation. Export it as MP3 or M4A and upload it again.',
  voice_analysis_recording_too_long:
    'The recording is longer than 90 minutes, the limit for automatic voice separation. Trim it to 90 minutes or less and upload it again.',
  no_audio: 'This file has no usable audio. Choose the lesson recording with sound.',
  corrupt_media: 'The recording appears damaged. Play or export it again, then re-upload it.',
  unsupported_media:
    'Use MP3, WAV, AAC/M4A, OGG/Opus, supported audio-only WebM, or an allowed MP4/MOV/WebM recording.',
  multiple_audio_streams:
    'Export one mixed lesson audio track or use the advanced trusted-split path.',
  preparation_failed:
    "This video's audio could not be extracted without conversion. Upload an audio export.",
  speakers_not_separated:
    'Could not separate two voices. Check that both are audible, then replace the audio or use a transcript. Avoid retrying unchanged audio.',
  transcription_provider_account_unavailable:
    'Automatic transcription is unavailable because the transcription service account needs attention. The recording itself is not the problem. Contact the service operator; replacing the recording will not help.',
  transcription_unavailable_after_retries:
    'Automatic transcription could not finish. Upload the recording again later.',
};

export const RECORDING_DUPLICATE_SPEAKERS_NOT_SEPARATED_ACTION =
  'This recording already failed voice separation. It was not analyzed again. Check both voices, then replace the audio or use a transcript.';

export const GENERIC_RECORDING_TERMINAL_ACTION =
  'Automatic transcription could not finish. Replace the recording or upload it again later.';

const PRODUCT_STATE_LABELS: Record<RecordingProductState, string | null> = {
  checking: 'Preparing transcript',
  waiting: 'Preparing transcript',
  transcribing: 'Preparing transcript',
  retrying: 'Preparing transcript',
  ready: null,
  attention: 'Recording needs attention',
};

export function getRecordingErrorAction(code: string | null | undefined): string {
  return code && Object.hasOwn(RECORDING_ERROR_ACTIONS, code)
    ? RECORDING_ERROR_ACTIONS[code as RecordingErrorCode]
    : GENERIC_RECORDING_TERMINAL_ACTION;
}

export function getRecordingProductLabel(
  recording: Pick<RecordingDto, 'productState'> | null,
  uploading: boolean,
  uploadProgress: number,
): string | null {
  if (uploading) return uploadProgress >= 100 ? 'Preparing transcript' : 'Uploading recording';
  return recording ? PRODUCT_STATE_LABELS[recording.productState] : null;
}

export function selectNewestRecording<T extends Pick<RecordingDto, 'updatedAt'>>(
  current: T | null,
  incoming: T,
): T {
  if (!current) return incoming;
  const currentAt = Date.parse(current.updatedAt);
  const incomingAt = Date.parse(incoming.updatedAt);
  if (Number.isFinite(currentAt) && Number.isFinite(incomingAt) && incomingAt < currentAt) {
    return current;
  }
  return incoming;
}
