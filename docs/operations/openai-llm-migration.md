# OpenAI LLM migration (ESL-41)

> This record describes the ESL-41 migration. Do not apply its historical model roster to a new deployment. Check [current admission and budgets](../reference/GENERATION_PROVIDER_POLICY.md), active homework settings and pending pinned jobs before any authorized reconciliation.

## Meta

- Audience: maintainers and deployment operators.
- Authority Level: migration inventory and rollout checklist.
- Last Verified Against: 2026-10-10 main including ESL-38/39/40 and read-only production settings.
- Owner: founder-maintainer + backend maintainers.
- Status: `active`.

## Workload inventory

At the ESL-41 decision, assignment generation already used OpenAI. Memory, profile enrichment, ranking and planning had separate defaults, explicit overrides or historical provider pins. The migration removes Google AI Studio and OpenRouter as LLM choices. It does not retire Google Cloud speech. Consult [workload targets](../reference/GENERATION_PROVIDER_POLICY.md#explicit-workload-targets) for current defaults. Inspect the actual admin selection and frozen job targets independently.

## Alpha model decision

The 2026-10-10 maintainer decision in [ESL-41](https://linear.app/abocha/issue/ESL-41/migrate-all-google-ai-studio-llm-workloads-to-openai)
retains 5.6 Luna for bounded workloads and speech planning, and selects it for migrated voice ranking.
There is no measured quality advantage warranting a Luna 6 upgrade in this migration. The supplied
operating premise is Build data-sharing headroom of 2.5M tokens/day for the 5.6 Luna group versus
250k/day for Luna 6, shared with each group's listed models. This is a temporary alpha decision;
account eligibility, enrollment and actual complimentary usage remain dashboard-verified inputs,
not guaranteed free capacity or hardcoded application budgets.

No organization/project sharing settings or learner-data permissions change here. Sharing learner
transcripts/profiles requires appropriate rights and may be unsuitable for identifiable/sensitive
content. Review project separation and sharing policy before multi-tutor/customer rollout; no
historical provenance or retention change follows from this routing decision.

## Decisions `choice` assessment

[Official Decisions guidance](https://developers.openai.com/api/docs/guides/decisions) on 2026-10-10
specifies `POST /v1/decisions`, Luna 6 only, named `choice` questions, distinct
`choices: [{value, description}]`, and named typed answers with `choice`, confidence and
probabilities, or refusal. JavaScript SDK support starts at 7.30.0; this repository uses raw HTTP
and has no OpenAI SDK. The API is public beta. The reference endpoint's generated TypeScript
example lookup returned no method examples; the official guide supplies the SDK/request contract.

Five small synthetic catalog cases were checked through the actual Responses ranker/catalog
boundary. The Decisions column is a contract comparison, not model-quality or latency evidence:

| Case                                             | Responses / deterministic catalog result   | Decisions consequence                                                          |
| ------------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------ |
| Two speakers with overlapping A/B/C shortlists   | Joint C/A selection; one call              | Independent questions may both select A; no joint constraint                   |
| Both speakers select A despite alternatives      | Reject ranking; deterministic A/B          | Requires the same collision recovery, or dependent sequential requests         |
| Maya explicitly mapped to A                      | Mapping stays A; rank only Leo, yielding B | Still needs application-owned mapping exclusion and collision checks           |
| Provider failure / missing or invalid selections | Existing deterministic A/B recovery        | Refusal, missing named answers and transport failures need equivalent recovery |
| Both speakers have only A                        | Reuse A when exhausted                     | Choice API cannot create a second eligible voice                               |

The guide says dependent questions require separate requests. Keeping Responses preserves one
joint request, existing structured parsing, usage and timeout behavior without a second adapter,
SDK or decision framework. Documented speed/input-only billing is promising but was not measured
here. No demonstrated benefit justifies switching transports in this migration. Live quality,
latency and cost comparisons remain separately authorized; mocks do not establish model quality.

The maintainer's revised alpha target is `gpt-5.6-luna`, which is outside the documented
Decisions model contract. This independently supports keeping Responses; the representative wire,
shortlist, mapping, uniqueness and failure checks use 5.6 Luna without paid evaluation.

## Combined rollout checklist

Use these gates only when reconciling an installation that still spans the ESL-38 through ESL-41 transition. Confirm the actual migration chain and release bundle before applying any historical advice.

1. Save the current immutable image bundle and restricted environment snapshot. Quiesce new
   generation and workers; inspect pending/active targets by metadata only. Drain or disposition
   retired-provider jobs under separate operator authority before removal. Do not mass rewrite
   pending rows, replay historical extraction, or retry source-less candidate jobs. ESL-38 verified
   historical observations remain readable; ESL-39 source-bound candidates keep their review state.
2. Check the [current generation policy](../reference/GENERATION_PROVIDER_POLICY.md) against the intended release. Retain OpenAI credentials and verify each allowed model, workload, frozen target and admin assignment choice. Preserve approved ranker/planner enablement. Keep historical Batch replay disabled.
3. Remove from the operator environment, only under credential-removal authority:
   `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, `OPENROUTER_HTTP_REFERER`, `OPENROUTER_X_TITLE`,
   `GEN_ALLOWED_MODELS_GOOGLE`, `GEN_ALLOWED_MODELS_OPENROUTER`, and all existing
   `GEN_GOOGLE_*` / `GEN_OPENROUTER_*` settings (model, timeout, retry, RPM, daily requests/tokens,
   including obsolete primary/fallback/tertiary variables). Compose still loads the operator `.env`; obsolete variables are ignored by the new runtime.
   Keep Cloud STT/TTS service-account files, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_STT_*`,
   `ESL_STT_*`, `ESL_TTS_PROVIDER_*`, ElevenLabs, Deepgram and Inworld credentials unchanged.
4. Review account capacity, deployment-wide token groups, per-model minute limits and separate planner and ranker budgets. Do not silently raise limits. Account headroom and app-local reservations have different scopes.
5. Validate the production configuration and review the [immutable-image deployment plan](../backend-frontend/DEPLOYMENT.md). Require separate authorization before deployment. Resume workers deliberately.
6. Verify health and `/meta/version` against the intended release, deployed image identities, every worker's targets, OpenAI-only generation choices and retained speech settings. Observe separately authorized normal work: AssignmentV1/schema validation, Luna request IDs/usage, voice selection
   and deterministic recovery, rate-limit same-job deferral and eligible snapshot publication.
   Check ESL-38 availability/continuity and ESL-39 source-bound candidate selection. No backfill or
   paid smoke call is implied. Confirm no new `google_ai_studio`/Gemini/Gemma generation events or
   Google AI Studio dashboard usage after the cutoff; historical rows are not new traffic.

## Rollback checklist

1. Quiesce intake/workers and retain new job/result evidence if quality, schemas, capacity or
   continuity regress. Do not retarget failed/frozen jobs or rewrite completed artifacts.
2. For Luna quality only, explicitly select the previously approved OpenAI model for the affected
   workload; it remains an operator override. The ranker can be disabled to use deterministic
   selection. Google AI Studio cannot be re-enabled on this image.
3. For application rollback, restore the saved previous environment and complete previous image
   bundle together via the standard immutable-SHA deploy procedure. Old images may need the saved
   Gemini/OpenRouter secrets; keep a restricted rollback copy until the rollout is accepted.
   Credential deletion/revocation must account for this window. Check migration compatibility before restoring images. Any data restore needs separate authority and reconciliation.
4. Verify health, image/contract versions, matched env, preserved history and durable queue state
   before reopening intake. Record separately whether runtime rollout and traffic/quality checks
   actually occurred.
