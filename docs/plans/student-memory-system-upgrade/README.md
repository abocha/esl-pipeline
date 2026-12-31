# Student Memory System Upgrade

## Meta

- Audience: maintainers and student-memory agents.
- Authority Level: active staged roadmap.
- Last Verified Against: 2026-07-14 repo state.
- Owner: founder-maintainer + backend/frontend maintainers.
- Review Cadence: after student-memory implementation PRs.
- Status: `roadmap`.
- Exit Trigger: retire after the canonical student-memory model is shipped and represented in SSOT, prompt/runtime docs, and relevant package READMEs.
- Current Focus: verify reliability and usefulness against source-bound artifacts. Treat reliability questions as planning input.

See [reliability questions](reliability-review.md).

## Implementation to verify

Implemented v1.1 boundaries:

1. Normal lesson/homework-triggered snapshot refresh is incremental or bounded bootstrap by default,
   not a full-history rebuild.
2. Incremental snapshot prompts are preflighted against target/hard budgets before provider calls.
3. Profile-candidate refresh runs only for profile-worthy deltas or explicit manual replay, and
   duplicate/stale candidate inserts are skipped by default.
4. Operator memory health is available from the Learning page support details and
   `GET /students/:id/memory/health`.
5. Manual full rebuild remains CLI-only during Gate B through the snapshot replay/backfill tool.
6. Strategy, coverage, budget, and candidate-refresh metadata remain in typed `generation_notes`;
   no v1.1 schema or contract migration is required.
7. Prompt packages distinguish unavailable canonical memory retrieval from legitimately absent
   memory by carrying explicit unavailable text in the packaged memory block.

## Preserve

Use [schema decisions](../../reference/STUDENT_MEMORY_EXTRACTION_SCHEMA_SPEC.md), [replay gates](../../operations/student-memory-replay-backfill.md) and [profile policy](../../design/FIRST_PROFILE_ONBOARDING.md). Verify same-student lineage, confirmed transcripts and publication order. A prompt package must retain the exact memory it used. Never restore lightweight history or transcript summaries as canonical fallback.

Exercise duplicate delivery, unavailable sources, budget failures and deliberate repair. Validate actual lesson usefulness separately from extraction success. Resolve deployment or backfill needs with the operator before touching historical inputs.
