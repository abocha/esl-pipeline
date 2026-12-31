# Ordinary Lesson Recording Ingest Readiness

## Meta

- Audience: maintainers implementing or reviewing ordinary lesson-recording ingest.
- Authority Level: approved Goal Contract execution plan.
- Last Verified Against: 2026-09-09 current `codex/audio-topology` Slice 7 closeout tree and persisted Slice 1–6 validation/review evidence.
- Owner: founder-maintainer + speech-runtime maintainers.
- Review Cadence: before implementation and after any material recording, tenant, retry, or retention contract change.
- Status: `active`.
- Exit Trigger: retire after implementation is merged, production rollout evidence satisfies the Goal Contract, and active runtime/operations docs own the shipped behavior.
- Current Focus: obtain hosted CI and separately authorized deployment/production rollout evidence; local implementation closeout is complete.

This is the execution strategy beneath the maintainer-approved Goal Contract. It may adapt implementation detail as evidence changes, but it must not change the locked product or architecture decisions below without maintainer approval.

## 1. Goal Contract and non-goals

### Goal Contract

A non-technical tutor can select one student and upload a supported 1:1 lesson recording of at most 100 minutes without understanding codecs, channels, topology, STT providers, or retries. ESL Pipeline safely prepares the media, automatically obtains one usable Teacher/Student transcript or terminates with an actionable failure, isolates every tutor's data, and removes lesson audio once it is no longer useful for recovery.

Completion requires evidence that:

1. A normal supported audio upload works end to end.
2. Cheap-demux video works if the feasibility boundary below remains valid in the production FFmpeg image; only its extracted audio is retained remotely and its temporary source video is removed.
3. The browser rejects a file larger than the initial 2 GiB operational upload guard before upload, while the backend independently rejects oversize, disk-capacity-constrained, corrupt, no-audio, and over-duration sources before paid STT.
4. Injected transient, ambiguous, and provider/adapter-malformed STT failures recover automatically within the bounded retry policy; a successfully received and normalized response rejected by worker deterministic structural validation terminalizes without another automatic paid provider submission.
5. Concurrent duplicate enqueue cannot create parallel STT submissions for one recording attempt.
6. Cross-tutor student resolution, recording, transcript, cache, retry, retrieval, and deletion access is denied, including legacy name-based student seams.
7. Source confirmation makes retained lesson audio unavailable and schedules physical deletion.
8. Abandoned and permanently failed audio is cleaned by policy.
9. Successful STT has no normal-user retry path.
10. Refresh/resume remains truthful throughout processing, retry, success, and terminal failure.
11. A valid same-workspace transcript-cache hit creates independent recording/transcript lineage without retaining audio or creating a transcription run, and is reported with truthful `not_retained` audio lifecycle state.

### Non-goals

Do not add or reopen:

1. Provider comparison, automatic cross-provider fallback, or subjective transcript-quality scoring.
2. Automatic topology or role inference, AEC, native recording, realtime STT, or platform-specific integrations.
3. General media transcoding, video decoding, or support for arbitrary container/codec combinations.
4. More than two speakers. The product supports exactly one tutor and one student.
5. A billing, analytics, or generalized media-processing platform.
6. ElevenLabs Zero Retention or exact-once provider billing.

## Remaining acceptance

The dated local campaign cannot establish which migrations, media capabilities, cleanup or provider settings are live. Compare [source ownership and hash reuse](../../design/TRANSCRIPTION_PIPELINE_SPEC.md), the [rollout runbook](../../operations/ordinary-recording-ingest-rollout.md), [recovery](../../operations/unfinished-assignment-recording-stt-recovery.md) and [cleanup](../../operations/recording-audio-cleanup.md) with evidence from the intended release. Use the following gates only where the corresponding cutover remains relevant.

### Migration and rollout

1. Migrations 0049–0053 are additive until their guarded workspace backfill, upload-operation ownership, candidate-cleanup, retained-audio backfill, and constraints are verified. Before deployment, run a production read-only preflight for recordings without resolvable student workspaces, duplicate transcripts, active legacy jobs, storage-key distribution, obsolete upload candidates, and retained-audio cleanup candidates.
2. Rehearse the migration on a current production snapshot/synthetic clone. Do not resolve ambiguous ownership automatically; stop for operator mapping or quarantine.
3. Deploy compatible API and worker images together after migration. Do not let an old unscoped API remain active against the new tenant contract.
4. Confirm runtime FFmpeg/ffprobe availability, writable temp capacity for configured upload concurrency and the 2 GiB source-file operational limit plus the 10 GiB local-disk reserve, S3 Get/Put/Delete permissions, and presigned URL reachability from ElevenLabs.
5. Enable ordinary audio first. Enable cheap video formats only after the exact production-image copy probe passes.
6. Keep cleanup disabled initially, inspect candidate counts, run synthetic deletion, then enable it and verify confirmed audio becomes inaccessible/deleted while transcripts remain.
7. Provider-live smoke and production mutation require separate explicit authorization.

### Rollback

1. Keep migrations 0049–0053 and durable transcript/run data; do not down-migrate or delete evidence.
2. Do not roll back to an API version that permits cross-workspace access. If tenant correctness is uncertain, disable recording intake/worker processing and deploy a forward fix.
3. A media-preparation problem may be rolled back by narrowing the allowlist to direct audio while preserving tenant/run/retention contracts.
4. A provider submission or retry problem may pause worker consumption; it must not switch providers automatically or reset reserved submission slots.
