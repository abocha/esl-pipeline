/**
 * Request profile of runs whose voice plan is computed by the Cloud Run Job. Analysis and
 * reconciliation are those of the local acoustic profile. Only these runs use the 0094 tables.
 */
export const ACOUSTIC_JOB_ELEVENLABS_PROFILE = 'mixed-recording-elevenlabs-auto-dialogue-job-v1';

/** Error code of a waiting run whose paid result is checkpointed but not stored as a transcript. */
export const TRANSCRIPTION_RESULT_PENDING = 'transcription_result_pending';
