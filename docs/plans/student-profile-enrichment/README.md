# Student Profile Enrichment and Verification

## Meta

- Audience: maintainers, backend/frontend agents, product owner.
- Authority Level: active follow-on plan.
- Last Verified Against: 2026-07-06 repo state.
- Owner: founder-maintainer + backend/frontend maintainers.
- Review Cadence: after each implementation phase.
- Status: `roadmap`.
- Exit Trigger: retire once coordinated rollout and acceptance are evidenced or superseded.
- Current Focus: verify maintenance and first enrichment together. ESL-95 supersedes the earlier manual-only proposal.

See [maintenance and first enrichment](../../design/FIRST_PROFILE_ONBOARDING.md).

## Verification still requires evidence from the target installation

Before any incompatible transition, fence old writers including enrichment workers and use the [deployment protocol](../../backend-frontend/DEPLOYMENT.md). Pair API, workers and revision-aware clients. Do not roll back to a writer that bypasses preconditions. Changing presentation cannot disable backend maintenance.

- Verify missing and stale preconditions (428 and 409) leave the profile untouched. Keep the editor buffer. Exercise save, draft, activate, restore, concurrent teacher edits, navigation and first-profile recovery.
- Check source invalidation, duplicate delivery, exclusion of archived learners, suppression and independent sibling Undo in PostgreSQL. Never replay an old backlog just to populate history.
- Verify [review and promotion](../../../packages/batch-backend/README.md#profiles-and-memory) against the actual activated text. A link alone cannot prove that a fact was retained. Check publication and later profile changes cannot mutate earlier prompt inputs.
- Stop on provenance loss, silent overwrite or changes to filled protected fields (the first analysis may fill empty ones). Preserve evidence and use forward repair. No change to automatic admission or production rollout is authorized by this plan.
