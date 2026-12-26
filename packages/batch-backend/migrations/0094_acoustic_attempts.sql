-- ESL-145: durable ownership of acoustic Cloud Run Job attempts and of a received Scribe result.
--
-- transcription_run_id deliberately has no foreign key. Deleting a recording cascades to its runs,
-- but an attempt still describes a private cloud copy and possibly a running GPU task.
CREATE TABLE acoustic_attempts (
  id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{40}$'),
  transcription_run_id uuid NOT NULL,
  attempt_number smallint NOT NULL CHECK (attempt_number >= 1),
  -- Every later cloud call uses this stored address, never the current configuration.
  target jsonb NOT NULL,
  audio_sha256 text CHECK (audio_sha256 ~ '^[0-9a-f]{64}$'),
  -- Random, so it also identifies the process that created this row.
  input_object text NOT NULL UNIQUE CHECK (input_object ~ '^[0-9a-f]{32}$'),
  upload_started_at timestamptz,
  audio_bytes bigint CHECK (audio_bytes > 0 AND audio_bytes <= 536870912),
  input_generation text CHECK (input_generation ~ '^[1-9][0-9]*$'),
  -- The single decision whether the paid request may be sent.
  dispatch text CHECK (dispatch IN ('authorized', 'refused')),
  dispatch_token uuid,
  dispatch_reason text,
  dispatched_at timestamptz,
  launch jsonb,
  execution_name text,
  execution_drift jsonb,
  terminal jsonb,
  verdict text CHECK (verdict IN ('succeeded', 'abstained', 'failed', 'lost', 'cancelled')),
  verdict_reason text,
  plan jsonb,
  timings jsonb,
  cancel_requested_at timestamptz,
  input_removed_at timestamptz,
  slot_released_at timestamptz,
  -- Set when the run is finished: the plan and the audio hash are gone, the spend record stays.
  metadata_purged_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transcription_run_id, attempt_number),
  CHECK ((audio_bytes IS NULL) = (input_generation IS NULL)),
  CHECK ((dispatch IS NOT DISTINCT FROM 'authorized') = (dispatched_at IS NOT NULL)),
  CHECK (dispatched_at IS NULL OR input_generation IS NOT NULL),
  CHECK ((audio_sha256 IS NULL) = (metadata_purged_at IS NOT NULL)),
  CHECK (metadata_purged_at IS NULL OR (plan IS NULL AND slot_released_at IS NOT NULL)),
  CHECK (
    verdict IS DISTINCT FROM 'succeeded' OR plan IS NOT NULL OR metadata_purged_at IS NOT NULL
  )
);

-- One GPU slot for the whole installation. Only a recorded fact releases it, never a clock.
CREATE UNIQUE INDEX idx_acoustic_attempts_one_open_slot
  ON acoustic_attempts ((true)) WHERE slot_released_at IS NULL;
CREATE INDEX idx_acoustic_attempts_dispatched_at
  ON acoustic_attempts (dispatched_at) WHERE dispatched_at IS NOT NULL;

-- A paid Scribe result that was received but is not a transcript yet. json, not jsonb: provider
-- text is kept as received. The row is removed when its run finishes.
CREATE TABLE transcription_run_checkpoints (
  run_id uuid PRIMARY KEY REFERENCES transcription_runs(id) ON DELETE CASCADE,
  provider_result json NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
