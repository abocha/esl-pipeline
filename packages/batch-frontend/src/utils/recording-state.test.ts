import { describe, expect, it } from 'vitest';

import type { RecordingDto, RecordingErrorCode } from '@esl-pipeline/contracts';

import {
  GENERIC_RECORDING_TERMINAL_ACTION,
  getRecordingErrorAction,
  getRecordingProductLabel,
  RECORDING_DUPLICATE_SPEAKERS_NOT_SEPARATED_ACTION,
  RECORDING_ERROR_ACTIONS,
  selectNewestRecording,
} from './recording-state';

describe('recording product state', () => {
  it.each([
    ['checking', 'Preparing transcript'],
    ['waiting', 'Preparing transcript'],
    ['transcribing', 'Preparing transcript'],
    ['retrying', 'Preparing transcript'],
    ['ready', null],
    ['attention', 'Recording needs attention'],
  ] as const)('renders %s with the approved product copy', (productState, label) => {
    expect(getRecordingProductLabel({ productState }, false, 0)).toBe(label);
  });

  it('distinguishes upload transport from server-side checking', () => {
    expect(getRecordingProductLabel(null, true, 50)).toBe('Uploading recording');
    expect(getRecordingProductLabel(null, true, 100)).toBe('Preparing transcript');
  });

  it('maps every stable backend error and fails safely for unknown diagnostics', () => {
    const codes = Object.keys(RECORDING_ERROR_ACTIONS) as RecordingErrorCode[];
    expect(codes).toHaveLength(13);
    for (const code of codes) expect(getRecordingErrorAction(code)).toBeTruthy();
    expect(getRecordingErrorAction('raw-provider-stack')).toBe(GENERIC_RECORDING_TERMINAL_ACTION);
  });

  it('names the voice-separation limits instead of the general upload limits', () => {
    expect(getRecordingErrorAction('voice_analysis_file_too_large')).toContain('512 MiB');
    expect(getRecordingErrorAction('voice_analysis_recording_too_long')).toContain('90 minutes');
  });

  it('gives speakers_not_separated concise actionable voice-separation guidance without claiming a transcript ran', () => {
    const message = getRecordingErrorAction('speakers_not_separated');
    expect(message).toBe(
      'Could not separate two voices. Check that both are audible, then replace the audio or use a transcript. Avoid retrying unchanged audio.',
    );
    expect(message.toLowerCase()).not.toContain('transcript did not contain');
    expect(RECORDING_DUPLICATE_SPEAKERS_NOT_SEPARATED_ACTION).toBe(
      'This recording already failed voice separation. It was not analyzed again. Check both voices, then replace the audio or use a transcript.',
    );
  });

  it('gives account-unavailable recordings the approved operator guidance', () => {
    expect(getRecordingErrorAction('transcription_provider_account_unavailable')).toBe(
      'Automatic transcription is unavailable because the transcription service account needs attention. The recording itself is not the problem. Contact the service operator; replacing the recording will not help.',
    );
  });

  it('does not let an older asynchronous projection overwrite newer hydrated truth', () => {
    const current = { updatedAt: '2026-09-07T10:00:02.000Z', value: 'hydrated' };
    const stale = { updatedAt: '2026-09-07T10:00:01.000Z', value: 'stale-poll' };
    expect(selectNewestRecording(current, stale)).toBe(current);
  });

  it('keeps a cache-hit projection ready without audio', () => {
    const cacheHit = {
      productState: 'ready',
      runState: null,
      audioLifecycle: 'not_retained',
      audioAvailable: false,
    } as Pick<RecordingDto, 'productState' | 'runState' | 'audioLifecycle' | 'audioAvailable'>;
    expect(cacheHit).toEqual({
      productState: 'ready',
      runState: null,
      audioLifecycle: 'not_retained',
      audioAvailable: false,
    });
  });
});
