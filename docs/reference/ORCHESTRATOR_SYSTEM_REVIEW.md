# Orchestrator System Review (Current State)

Use [the package guide](../../packages/orchestrator/README.md) for API usage, [the pipeline](../../packages/orchestrator/src/index.ts) for stage events and [the planner](../../packages/orchestrator/src/rerun-planner.ts) for reuse. Preserve observability names and [manifest compatibility](pipeline-manifest.md).

## Current-State Architecture Map

### Stage Flow (Canonical)

- Stage events include historical names. Native import performs no remote fetch and colorization is skipped for static HTML. Do not interpret these markers as text transformations.

- `voice-plan` resolves provider-scoped voice assignments and `speech-plan` resolves the speech
  performance plan before `tts` synthesizes audio. Both stages can be skipped when TTS is disabled
  or the relevant audio family is not requested.
- `rerun` is regeneration-intent driven:
  - `republishOnly` derives `add-audio -> manifest`
  - any regeneration target derives `tts -> upload -> add-audio -> manifest`
  - a study-text `tts` regeneration emits `voice-plan` and `speech-plan` internally before TTS;
    the rerun planner's executable target list remains `tts`, `upload`, and `add-audio`
- Rerun planning is now family-aware, not only stage-aware:
  - study-text audio
  - pronunciation primary/sentence-anchor audio
  - pronunciation item/chunk audio
- Family-aware rerun execution preserves the publish contract:
  - unchecked families reuse prior published artifacts and keep their existing persisted defaults
  - checked families overwrite the published artifact even when deterministic upload keys or semantic hashes are unchanged
  - provider-specific voice identifiers are only reusable when the rerun stays on the same provider family; provider changes must fall back to provider-scoped voice resolution instead of inheriting stale foreign voice IDs
- Batch-backend correction children are deliberately not reruns. They validate the frozen draft's
  AssignmentV1 artifact and invoke `newAssignment` with child-owned manifest/output identity. The
  parent manifest and generated audio are not inherited. A `republishOnly` rerun requires an
  executable schema-6 manifest and reuses its selected audio artifacts while rebuilding publication.
  Historical Markdown manifests remain read-only and cannot be rerun or republished.

## Orchestrator <-> Batch-Backend Overlap Map

The [backend worker](../../packages/batch-backend/README.md#share-recovery) owns process isolation, attempts, cancellation relay, publication leases and persistence. The library owns pipeline execution and emits stage telemetry. Use typed v2 execution envelopes. Keep transitional `*ViaV2` wrappers retired. The [publisher](../../packages/html-publisher/README.md) owns artifact identity and uploads, while [learner-handout](../../packages/learner-handout/README.md) renders the learner document.

## Refactor Constraints

- Preserve orchestrator stage semantics unless an explicit major contract migration is approved.
- Keep orchestrator as a library-only runtime surface (no CLI/wizard/path-picker reintroduction).
- Prefer ownership-driven placement over centralization for its own sake.
