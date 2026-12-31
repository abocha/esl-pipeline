# Voice Alignment V2 Runbook

## Meta

- Audience: maintainers and operators managing voice-alignment rollout.
- Read Time: 5 minutes.
- Authority Level: operations runbook.
- Last Verified Against: 2026-05-17 repo state.
- Owner: backend/ops maintainers + automation agents.
- Review Cadence: monthly or after voice-alignment workflow changes.
- Status: `runbook`.

## Purpose

Operational guide for rolling out and maintaining voice-alignment v2 safely across prompting,
validation, and TTS execution.

## Preconditions

- Node `24.15.0+`
- `pnpm` installed
- `ESL_TTS_PROVIDER_ELEVENLABS_API_KEY` configured
- Voice catalog path available (`ESL_TTS_PROVIDER_ELEVENLABS_VOICES_PATH` or default
  `packages/orchestrator/configs/elevenlabs.voices.json`)

## 1) Refresh Voice Catalog

1. With explicit provider authorization, sync voices:
   - One-time refresh: `pnpm voices:sync`
   - Long-running local refresher: `pnpm voices:sync:watch`
   - The watcher defaults to every 24 hours. Override with
     `ESL_ELEVENLABS_VOICES_SYNC_INTERVAL_HOURS=<hours>` or
     `pnpm voices:sync -- --watch --interval-hours <hours>`.
   - Both commands load canonical `.env` without overriding shell variables.
2. Confirm catalog was written:
   - Check `generatedAt` and `voices` in `packages/orchestrator/configs/elevenlabs.voices.json`
3. The default catalog is Git-ignored. Verify the runtime mount and configured path. Do not commit a provider catalog or credentials.

## 2) Verify Catalog Freshness

1. Validate JSON shape:
   - Top-level `voices[]`
   - Provider voice metadata required for runtime matching
2. Confirm catalog recency:
   - Compare `generatedAt` with expected refresh cadence.
3. Validate speech planning:
   - Confirm AssignmentV1 speakers stay provider-neutral. Check the manifest for voice and speech planning before synthesis. Verify [model capabilities](../../packages/tts-core/src/descriptors.ts) rather than inferring steering from voice tags. Inworld TTS-2 uses validated annotation spans. Gemini receives directions separately.

## 3) Validation Progression Playbook

[ElevenLabs assignment](../../packages/tts-provider-elevenlabs/src/speakerAssignment.ts) applies the minimum score to eligible heuristic picks when both `VOICE_ALIGNMENT_V2_ENABLED` and `VOICE_ALIGNMENT_V2_STRICT_VALIDATION` are true. Compare the same approved canary with strict validation off and on. Review mismatches and explicit overrides. Missing required matches can still fail with strictness off. These flags do not activate a prompt, control other providers or guarantee shadow telemetry.

For rollback disable strict validation first, then restore the prior enabled setting if needed. Keep the approved prompt revision stable.

## 4) Monitoring and Readiness Checks

The backend `/metrics/readiness` response currently includes these job-derived readiness fields:

- `voiceAlignment.validationFailures`
- `voiceAlignment.strictMismatches`
- `voiceAlignment.providerErrors`
- `voiceAlignment.providerErrorBreakdown`
- `voiceAlignment.fallbackSelections` and `reuseSelections` (nullable until persisted)

The validation, strict-mismatch and provider-error values are classified from failed-job records;
fallback/reuse selections remain null because selection telemetry is not persisted in the jobs table.
They are readiness API fields, not a promise that identically named metrics are exported.

The orchestrator emits these selection telemetry names when a metrics adapter is supplied:
`esl.voice_alignment.selection_total`, `esl.voice_alignment.fallback_selections`, and
`esl.voice_alignment.reuse_selections`. It also emits `esl.voice_alignment.provider_error` on
provider failure. The current metrics facade is a no-op by default, so code emission does not prove
that a deployed metrics backend receives or exposes these streams.

Check [readiness projection](../../packages/batch-backend/src/application/readiness-metrics.ts) and the deployed metrics adapter before configuring alerts. Neither a nullable count nor absent shadow telemetry establishes a zero failure rate.

## 5) Common Failures and Remediation

### Invalid voice override (`invalid_voice_id`)

1. Check explicit operator voice overrides in `voices.yml`, job flags, or provider settings.
2. Confirm the voice exists by id or catalog name in the current synced catalog.
3. Re-sync the catalog if the voice was recently changed in provider.

### Unsupported accent (`unsupported_voice_capability`)

1. Compare requested `accent` with the provider catalog selected at TTS preparation time.
2. Update stable profile metadata or operator routing configuration.
3. Re-run study-text TTS to produce fresh plan provenance.

### Strict quality guard no-match

1. Review speaker profiles for over-constrained attributes.
2. Relax style/accent/age where possible.
3. Optionally add explicit operator voice overrides for deterministic routing.

### Provider rate limit / timeout

1. Retry after cooldown.
2. Reduce concurrency/chunk size where feasible.
3. Monitor provider incident status before re-enabling strict rollout gates.

## 6) Deployment Checklist

1. Confirm successful hosted PR CI and `CI gate` for the target commit.
2. With separate provider authorization compare the two canary results under the same model and catalog.
3. Verify readiness and the actual logs available for that runtime.
4. Document rollout decision and rollback condition in deployment notes.
