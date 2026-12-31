# Student Memory Reliability Review

## Meta

- Audience: founder-maintainer, implementation agents, reviewers.
- Authority Level: planning note.
- Last Verified Against: 2026-07-06 discussion and repo docs.
- Owner: founder-maintainer + automation agents.
- Review Cadence: before student-memory reliability implementation chunks.
- Status: `draft`.
- Exit Trigger: retire when unresolved questions are answered or transferred to the roadmap.
- Current Focus: distinguish pedagogical value from structural correctness and recovery.

## Questions for a future reliability pass

- Can a synthetic trace prove continuity from a confirmed source through memory to an exact frozen package, including unavailable reads, later corrections and replay?
- Which structurally valid results still have little teaching value? Collect synthetic counterexamples before adding model-based grading.
- Does the [change history and Undo](../../design/FIRST_PROFILE_ONBOARDING.md) give sufficient evidence for each addition? Is an additional distinction between refined wording and contradictory evidence useful to teachers?
- Would exact counts, snapshot comparisons or more operator controls prevent a demonstrated failure? Prefer the existing [repair path](../../operations/student-memory-replay-backfill.md) and deterministic comparisons.

The [earlier diff mockup](assets/profile-draft-diff-viewer-reference.png) is design evidence only. Verify actual behavior in the frontend.

## Incident lesson

A manually edited draft once lost candidate links between generation and activation. Preserve validated inheritance for the same student. Prove the approved wording in the actual active revision before reporting a promotion. Test a removed fact, duplicate activation and competing review. [The backend](../../../packages/batch-backend/README.md#profiles-and-memory) owns this decision. Keep the original incident analysis in Git.
