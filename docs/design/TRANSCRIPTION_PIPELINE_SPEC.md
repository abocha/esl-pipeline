# Transcription Pipeline Spec (Active)

## Meta

- Audience: AI agents touching recording/transcript/prompt/draft flow.
- Read Time: 8 minutes.
- Authority Level: Active design spec.
- Last Verified Against: 2026-09-09 recording-ingest closeout state.
- Owner: backend/frontend maintainers + automation agents.
- Review Cadence: monthly or after artifact-model changes.
- Status: `spec`.

## Purpose

- Define active artifact model, flow invariants, and integration boundaries for transcription.
- Support implementation decisions without requiring immediate code deep-dive.

## When To Read

- Before editing transcription ingest, transcript handling, prompt assembly, or draft materialization.

## Canonical Sources

1. `docs/reference/agents-ssot.md`
2. `docs/backend-frontend/backend-frontend-alignment.md`
3. `docs/PIPELINE_INTEGRATION_VISION.md`

This is a cross-package design route for the recording/transcription workflow, not an exhaustive
route inventory or proof of deployment or live provider readiness. The repository source contains
the described recording, transcript, and recovery behavior; current details are owned by the
[batch-backend README](../../packages/batch-backend/README.md) and STT package adapters. AssignmentV1
publication and historical Markdown compatibility are owned by
[AssignmentV1](../reference/ASSIGNMENT_V1.md).

## Current State

- Repository source implements bounded upload-based ingestion and durable run/queue-backed
  transcription.
- Repository source implements transcript review/edit, prompt package generation, draft save, and
  materialize+approve.
- Prompt template/profile selection uses active revisions in Postgres as its source contract.
- STT execution is provider-agnostic (`stt-core` + provider adapters); source exposes these adapters:
  - `deepgram`
  - `elevenlabs` (Scribe v3)
  - `google` (Cloud STT V2 with required GCS staging for non-`gs://` inputs)
- Historical staged manual is archived.

## Artifact Model

- `recording`: workspace-owned media lineage, canonical product/run projection, and zero or one
  recording-owned retained-audio object. Cache hits use `not_retained`; physical deletion uses the
  separate `pending`/`deleting`/`delete_failed`/`deleted` lifecycle.
- `transcript`: text artifact + optional raw model response metadata.
  - canonical provider identity is persisted on each row (`transcripts.stt_provider`).
- `transcription run`: durable claim, submission-reservation, outcome, latency, and terminal state.
- `recording upload operation`: workspace-scoped browser operation UUID plus immutable physical
  candidates; candidate reconciliation is distinct from recording-owned retained-audio cleanup.
- `prompt package`: template/profile/notes/transcript assembly output.
- `draft`: typed AssignmentV1 artifact prior to approval. Historical Markdown drafts remain
  read-only under [AssignmentV1](../reference/ASSIGNMENT_V1.md).
- `job`: orchestrator handoff and publish lifecycle.

## Core Invariants

- Users interact with artifact IDs, not file paths.
- Transient, ambiguous, and provider/adapter-malformed outcomes recover automatically within three
  durable provider reservations where their existing policy permits. A response successfully received
  and normalized but rejected by worker deterministic structural validation terminalizes without another
  automatic paid provider submission. BullMQ delivery attempts are not provider reservations.
- Normal users cannot retry active or successful transcription; terminal recovery is a new or
  replacement recording upload.
- Runtime provider selection is explicit (`request override` or configured default); no cross-provider fallback.
- All recording, transcript, cache, retry, retrieval, and deletion authority is workspace scoped.
- Source confirmation makes retained audio unavailable in the same transaction and requests physical
  deletion; failed and abandoned unconfirmed audio expires after seven days by default. Text lineage
  remains durable.
- Draft materialization is the handoff boundary to approval/publish flow.
- Prompt assembly order is deterministic:
  1. template
  2. profile injection
  3. notes block
  4. transcript block

## Active Endpoint Surface

- Recording ingest/status/transcript:
  - `/recordings/upload`
  - `/recordings/:id`
  - `/recordings/:id/transcript` (GET/PUT)
  - `/recordings/:id/audio`
  - `/recordings/:id/transcribe` (backend-only failed-recording recovery seam; not normal-user UI)
- Prompt and draft:
  - `/config/prompts`
  - `/recordings/:id/prompt-package`
  - `/prompt-packages/:id/draft`
  - `/drafts/:id/materialize`
- Publish handoff:
  - `/jobs/:jobId/approve`
  - `/jobs/:jobId`
  - `/jobs/events`

## Failure Modes To Watch

- storage adapter/config mismatch
- 2 GiB source guard, 10 GiB temp-disk reserve, and 100-minute duration enforcement
- corrupt, no-audio, multiple-audio-stream, or unsupported container/codec rejection
- missing FFmpeg/ffprobe or failed stream-copy/re-probe
- provider outages (Deepgram, ElevenLabs, Google Cloud STT, TTS, S3)
- STT provider credential/prerequisite drift (Deepgram token, ElevenLabs key, Google project/staging bucket)
- stale run claims, ambiguous provider outcomes, and exhausted submission reservations
- retained-audio deletion permission or ownership failures
- SSE interruptions requiring polling fallback

## Do / Don't

- Do keep this doc focused on invariants and active interfaces.
- Do move detailed implementation narratives to archive.
- Don't duplicate endpoint status tables from alignment doc.

## Historical Detail

Archived detailed version:

- `docs/archive/pipeline/2026-02/transcription-pipeline-spec-pre-agent-pass2.md`

## Related

- `docs/PIPELINE_INTEGRATION_VISION.md`
- `docs/backend-frontend/BATCH_SYSTEM.md`
- `docs/backend-frontend/backend-frontend-alignment.md`

## Mixed and trusted recording topology

Ordinary uploads persist `mixed_recording` and by default route to the versioned
`mixed-recording-elevenlabs-scribe-v2-v1` request profile with the configured Scribe model
(Scribe v3 by default). Cache reuse checks the model separately from this stable profile ID.
Initial diarized labels are anonymous. Source
confirmation requires a tutor-confirmed Teacher/Student mapping. An explicit
`trusted_split_channels` declaration retains Deepgram multichannel channel 0 tutor / channel 1
student semantics and fails closed if that two-channel contract is not returned. Cache reuse also
matches persisted topology and exact request-profile ID.

Ordinary direct audio supports MP3, PCM16 WAV, AAC/M4A, Ogg/Opus, and WebM/Opus. A single audio
stream may be copied from MP4/AAC, MOV/AAC, or WebM/Opus video; the source video is removed before
remote retention and the audio codec/channels are not changed. Other source families remain
uncertified until representative exports are probed in the production image.

For S3-backed ElevenLabs submissions, storage creates a fresh short-lived presigned URL and the SDK
serializes `sourceUrl` as `source_url`. Filesystem media remains file-backed with its probed MIME and
filename. Neither path collects the whole file into a Buffer; provider SDK retries are disabled.

`STT_PROVIDER` is an all-topology emergency rollback override, not a per-topology selection. In the
current topology set only `deepgram` is valid; per-request support overrides remain topology-scoped.

### Local acoustic profile

In development only, an explicit `ESL_STT_VOICE_LAB_DIR` selects
`mixed-recording-elevenlabs-auto-dialogue-v2` for mixed ElevenLabs jobs. Configure the same
profile on the API and worker. A mismatch stops the run before a provider reservation. This
profile cannot reuse a legacy transcript cache entry. Reopening an existing assignment still
resumes its original recording and transcript.

The worker loads the trusted lab's `.venv`, `Auto/prepare.py`, `Auto/policy.py` and their
existing v3 CPU model and FFmpeg dependencies. The current prototype requires the original
lab layout on its development machine. For non-file storage, the worker streams the retained
audio to a private temporary file and removes it after analysis. No signed URL, transcript or
provider key is passed to Python. The result must match the prepared audio SHA-256 and contain
one unambiguous pair of voices with ordered, disjoint speech and exclusion intervals. Analysis
renews the run lease and precedes reservation. An unusable plan terminates the run without
submitting audio or falling back to the legacy profile.

The request keeps word timestamps and diarization, omitting the requested speaker count.
Structural word validation precedes filtering. A positive-duration word fully contained
in one accepted acoustic interval supplies evidence. As an additional veto, a label with at least two seconds
inside listening exercises and at least three times as much speech inside as outside is
withheld even outside them. This conservative heuristic can drop real answers.

Each Scribe label needs at least ten seconds of evidence across three conversational turns,
with at least 90% of its supported time on one voice. Multiple labels may support one voice.
Contradictions with an established label are omitted. Once both voices have established
labels, unconfirmed labels are suppressed even if confidence drops. Otherwise the fallback
requires full containment. Neither path assumes a label number identifies a role.

Only when established labels explain at least 80% of supported word time for **each**
participant may a matching label recover a point inside a single voice, a word at least
half covered by one voice, or a short pause between matching spans (at most 1.5 seconds,
at most 0.75 seconds from either edge). Unknown speech and excluded exercises veto recovery.
Older lab plans without the unknown timeline cannot recover words. The acoustic plan schema
remains `auto-dialogue-v1` with an optional `unknown` list. The request profile version
prevents reuse of previous strict results. Summary diagnostics include `paired`,
`corroboratedLabels`, `conflicts` and `recovered`.

The worker coalesces words after arbitration, rechecks exactly two final tracks and stores only filtered
speech in the transcript and speaker artifacts. Provider audio events are omitted on this
path. The existing optional raw-response archive remains unfiltered and separate.
The summary records aggregate counts under `dialogue` with `providerSpeakerCount`,
`omittedWords` and `excludedIntervals`. No voice profile is stored. The source review still
assigns Teacher and Student. Both lesson-memory inputs exclude the display-only markers.

### Cloud Run Job acoustic profile

`ESL_STT_ACOUSTIC_BACKEND=cloud_run_job` selects
`mixed-recording-elevenlabs-auto-dialogue-job-v1` for new mixed ElevenLabs runs. The order is fixed:
Job, validated voice plan, Scribe, then the reconciliation described above. The algorithm, plan schema
and Scribe request are those of the local acoustic profile; only the place of the analysis differs.
Without a validated plan no Scribe slot is reserved and no other profile is used instead.

The profile stored with a run decides its mode. Selecting or deselecting the backend changes new runs
only. A Job run delivered to a worker without the Job settings fails.

**Ownership.** `acoustic_attempts` is the authority for cloud work. Its facts are written once.

- An attempt has a stable ID made from the run, attempt number, audio SHA-256, image and worker
  profile. The same ID names its cloud paths, so claim and outcome files belong to one attempt.
- A unique index allows one attempt without `slot_released_at` in the whole installation. Other runs
  wait in `retry_wait` without spending a Scribe slot.
- The daily limit counts permissions to launch in the last 24 hours and is checked under the slot.
- Audio is sent to the cloud only after a database check of the live run lease, made after the
  preflight and directly before the upload.
- `dispatch` is the single decision whether the paid request may be sent. Granting it requires the
  live run lease and a stored, verified upload. The request is then sent once. A lost or unclear
  answer is never followed by a second request. A permission that takes more than 10 seconds to
  arrive is not used, and the attempt is closed as not sent.
- A worker that takes over a run refuses an attempt without permission and starts another one. It
  only observes an attempt with permission.

**Slot release.** Only a definite rejection, a connection that was never made, a confirmed end of the
bound execution, or an explicit operator statement releases the slot. Time never does. After 30
minutes without a confirmed result the run fails, and the attempt keeps the slot. The operator
release is refused while a worker owns the run, and for 30 minutes after a permission whose send has
no recorded end. It also requires the statement that the sending process is stopped, because the
code cannot rule out a process that was paused between its last check and the send.

**Identity.** Before a launch the worker compares the Job and bucket with the reviewed settings and
sends the Job etag. It streams the retained audio once, checks its SHA-256, and verifies the stored
size, MD5 and generation. A result is accepted only if execution, request, claim, outcome, audio hash
and platform success all match and the plan passes the same parser as the local profile.

**Retries.** A second paid launch follows only a confirmed failed execution without a typed result, and
there is no third. Abstentions and typed failures are final. A delivery that starts more than 24 hours
after the run was created begins no paid step and closes the run, unless a received Scribe result is
stored. That result is still finished.

**Cancellation.** When a run is finished or its recording is deleted, or on an operator request, the
reconciler records the cancellation, asks Cloud Run to stop the execution, and waits for its end. A
lost lease alone does not cancel paid work.

**Data.** The audio copy is deleted by exact generation after the slot is released, whether or not the
result files can be read. If an upload was interrupted, an empty object first closes its create-only
path. The one-day bucket rule removes claim and outcome files. The plan (speech intervals, without
text) and the audio hash stay in the attempt row only while its run can need them. When the run is
finished or deleted, the audio copy is gone and the slot is free, the next reconciler pass removes
both. An ended execution whose result files cannot be read is then closed as `lost`
(`result_unreadable`), so an unreadable result does not keep the hash. While a launch is unresolved
the hash stays, because it is part of the request that identifies the execution. The row keeps IDs,
size, launch, execution, end, verdict and timings as a spend record.

**Limits and duplicate abstentions.** For this profile the upload route rejects prepared audio larger
than 512 MiB (`voice_analysis_file_too_large`) or longer than 90 minutes
(`voice_analysis_recording_too_long`) before it is stored, unless an existing transcript can be
reused. The transcribe worker checks the size again before any cloud call. The Job still rejects
audio whose length the probe did not report. Other profiles keep 2 GiB and 100 minutes.

After canonical assignment resume and transcript-cache lookup, the upload route and worker also
avoid repeating GPU analysis when the same workspace already has a confirmed deterministic acoustic
abstention (`no_pair`, `weak_dialogue`, `ambiguous`, `too_little_left`) for the exact prepared audio
SHA-256, audio topology, media preparation version, provider, request profile, pinned Job image
digest, and worker profile, with zero Scribe submissions and no successful GPU verdict for that
same scope. Matching uploads are rejected before storage with `speakers_not_separated` and
`cacheReason: acoustic_abstention_reused`; concurrent queued duplicates fail before launching a
second GPU execution. Transient, crashed, lost, cancelled, non-abstention worker failures, and
Scribe failures are never reused, and changing workspace, route, preparation version, image digest,
or worker profile re-runs analysis normally.

**Scribe requests.** For this profile a received result is stored in `transcription_run_checkpoints`
before reconciliation, without the raw response unless that archive is enabled. The first stored
result wins, and a later owner of the run reuses it. The row is deleted when the run finishes. A
failed checkpoint is repeated four times within about a minute while the lease lasts.

Storing the transcript is separate from the Scribe request. When storage or the database fails after
the checkpoint, the run returns to `retry_wait` with `transcription_result_pending`. It keeps its
submission count, and later deliveries only store the same result again, under the same file names.
This lasts for at most 72 hours after the result was received, regardless of the run age. Then the
run fails and the checkpoint is deleted. The limit also covers a worker that keeps crashing.
After the quick queue retries the delivery reconciler leaves such a run alone for five minutes at a
time. Files that were written before the failure are not removed when the run expires, because a
delivery cannot know whether another owner still writes or commits them. The
[runbook](../operations/acoustic-cloud-run-job.md#remove-files-of-an-expired-result) has the manual
steps.

After an answer from Scribe no error repeats the request, whatever HTTP status it carries. If the
result could be neither checkpointed nor stored, the run fails as `ambiguous`, because it was paid
for and no later delivery can find it.

Scribe has no idempotency key and no lookup of an earlier request. After a sent request without a
stored result, the run therefore fails as `ambiguous` instead of paying again automatically. This
covers a timeout, a broken connection, HTTP 408 and 5xx, and a worker that stopped after reserving the
slot. HTTP 429, a connection that was never made, and a quota rejection with a backup key are known not
to have been processed and keep the existing limit of three submissions. Other profiles keep their
bounded resubmission after unknown outcomes.
