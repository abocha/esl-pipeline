/**
 * Request profile of runs whose voice plan is computed by the Cloud Run Job. Analysis and
 * reconciliation are those of the local acoustic profile. Only these runs use the 0094 tables.
 */
export const ACOUSTIC_JOB_ELEVENLABS_PROFILE = 'mixed-recording-elevenlabs-auto-dialogue-job-v1';

/** Deterministic voice-separation abstention reasons returned by the reviewed worker image. */
export const ACOUSTIC_ABSTENTION_REASONS = [
  'no_pair',
  'weak_dialogue',
  'ambiguous',
  'too_little_left',
] as const;

export type AcousticAbstentionReason = (typeof ACOUSTIC_ABSTENTION_REASONS)[number];

/** Error code of a waiting run whose paid result is checkpointed but not stored as a transcript. */
export const TRANSCRIPTION_RESULT_PENDING = 'transcription_result_pending';
