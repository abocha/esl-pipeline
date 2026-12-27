# @esl-pipeline/orchestrator

## Meta

- Audience: maintainers and implementing agents.
- Authority Level: package entrypoint and API usage guide.
- Last Verified Against: 2026-10-04 repository state.
- Owner: orchestrator maintainers + automation agents.
- Review Cadence: monthly or after major API/runtime changes.
- Status: `active`.

Library-only ESL pipeline engine for the monorepo.

## Role

`@esl-pipeline/orchestrator` owns canonical pipeline semantics:

- validate
- import/colorize
- voice-plan
- speech-plan
- tts
- upload
- add-audio
- manifest

Operational execution and workspace-scoped teaching-context reads belong to
`@esl-pipeline/batch-backend`.
Cross-package ownership invariants are maintained in
[`docs/reference/agents-ssot.md`](../../docs/reference/agents-ssot.md); this README owns the
current package API and execution recipe.

## Public API

Primary exports:

- `createPipeline`
- `resolveConfigPaths`
- `loadEnvFiles`
- `resolveManifestPath`
- `newAssignment`
- `rerunAssignment`
- `getAssignmentStatus`
- `planRerunAssignment`

Additive v2 envelopes:

- `executeNewAssignmentV2`
- `executeRerunAssignmentV2`
- `executeGetAssignmentStatusV2`
- `executePlanRerunAssignmentV2`

## Rerun Contract

`rerunAssignment` treats a supplied `preset` as the selected assignment theme and otherwise falls
back to the persisted manifest preset. Batch-backend worker payloads must forward the job preset into
rerun flags so rerun HTML uses the same heading color theme as the original assignment unless the
operator intentionally changes it.

## Speech Plan Manifest Contract

The default `gemini` provider uses Google Cloud Gemini TTS, separately from the existing `google`
Chirp provider. Its lane defaults to Flash-Lite with Flash selectable. Deterministic prebuilt voice
assignment and identity speech plans retain the canonical stages without external ranker/planner
calls. `ESL_TTS_DEFAULT_PROVIDER` can override the default provider. Pronunciation sentences and short clips default to Gemini Flash-Lite. Fresh Gemini study audio shares its selected model and voice with both. Selected rerun families default to Gemini and accept independent provider, model and voice overrides. See the
[adapter README](../tts-provider-gemini/README.md) for ADC, project, limits and cache behavior.

The orchestrator persists schema-v1 and schema-v2 speech plans without inventing provenance for
legacy manifests. Schema v2 records immutable authored text, validated TTS-only synthesis text,
enhancer version, exact returned planner model, immutable annotation policy, and prompt hash.
Pronunciation-only reruns bypass study-text preparation and planning.

Normal schema-v2 logs contain only annotation/segment counts, hashes, enhancer version, and stable
issue codes. Schema-v1 logs retain their historical cue counts. Learner-bearing annotations and
rejected provider text remain behind explicit debug logging.

See
[`docs/reference/TTS_SPEECH_PERFORMANCE_SYSTEM.md`](../../docs/reference/TTS_SPEECH_PERFORMANCE_SYSTEM.md)
and [`docs/reference/pipeline-manifest.md`](../../docs/reference/pipeline-manifest.md).

## Read Next

- [`docs/reference/agents-ssot.md`](../../docs/reference/agents-ssot.md)
- [`docs/PIPELINE_INTEGRATION_VISION.md`](../../docs/PIPELINE_INTEGRATION_VISION.md)
- [`docs/reference/env.md`](../../docs/reference/env.md)

## Validation

Unit tests use the root pure-provider setup before module imports: ambient credentials and env-file
autoload are disabled, external Node requests fail before dispatch, and loopback fixtures remain
available. `test:unit` and `test:unit:prebuilt` also run the poisoned-environment subprocess check
before the regular suite. See the [testing guide](../../docs/reference/TESTING_GUIDELINES.md#local-feedback-ladder)
for the poisoned-environment regression and prebuilt prerequisites.

```bash
pnpm --filter @esl-pipeline/orchestrator build
pnpm --filter @esl-pipeline/orchestrator test
pnpm --filter @esl-pipeline/orchestrator test:integration
```

## Structured AssignmentV1 execution

`newAssignment` and `rerunAssignment` require `assignment` with optional pinned `validationContext`.
They validate before execution, resolve typed study/pronunciation fields directly and publish native
HTML. `md` remains a stable manifest locator; execution never reads or creates that file. Native
schema-6 manifests carry canonical `assignmentHash` and title/icon/audio publication metadata.
Provider cast, speech plans and selected audio-family rerun/upload behavior remain shared.

Initial structured HTML Share supplies `htmlPublicationCheckpoint` to `executeNewAssignmentV2`.
The orchestrator awaits it with the serialized assignment hash before writing a private object or
any HTML page. Standard publication uploads its content-addressed audio earlier. For private homework
it also proposes a random link token and uses the token the hook returns, which on a retry is the
earlier one. A mismatch between the returned token and the bucket configuration fails before HTML is
published; the backend rejects a stored token without a bucket before it starts the pipeline. Audio
and then `index.html` are created once under that token. A retry keeps an existing object only when
it has the same identity (assignment, clip or set of clips) and its S3 checksum matches its recorded
hash. If the kept audio was made with another voice, model or plan, the manifest omits those details
instead of describing the latest synthesis. The backend owns persistence, fencing and recovery.
This hook does not checkpoint TTS or guarantee single execution of audio generation. Corrections
and reruns do not use the hook and get a new link.

Historical Markdown assignments are read-only records. Status and manifest readers preserve source
hash checks, produced output URLs, audio availability and original manifest evidence. New execution,
rerun planning, regeneration and publication reject missing AssignmentV1 or historical manifests;
providing JSON alongside a historical manifest does not convert it. Markdown validation, parsing,
normalization, source discovery, caching, audio-link insertion and publishing are retired. See
[AssignmentV1](../../docs/reference/ASSIGNMENT_V1.md) for the source/hash contract.
