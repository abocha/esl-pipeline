# Alpha Readiness Plan

## Meta

- Audience: founder-maintainer and implementation agents.
- Status: `roadmap`.
- Last Verified Against: 2026-07-16 repo state and v9.11.0 deployment; 2026-07-14 manual main-flow
  smoke.
- Exit Trigger: retire after v1 production readiness or replacement by a later evidence-backed launch plan.
- Current Focus: collect clean invite-path evidence, continue supervised tutor feedback intake, and open reliability work only from reproduced evidence.

Use the [readiness scorecard](../reference/PRODUCT_NORTH_STAR_AND_READINESS.md). Cohort sizes are planning gates. Establish live stage and usage from operator evidence. Preserve closed invitation and individual learner access.

## Current Work

### Chunk 14: Tutor-Flow Evidence

Status: active evidence intake.

- Record where real tutors hesitate, fail, or require founder help.
- Preserve exact route, action, visible message, and recovery path.
- Convert only repeated or launch-blocking evidence into implementation work.
- Verify [invite bootstrap](slice-2-invite-workspace-first-student.md) separately from deployment and assignment smoke evidence.

Exit: the pre-alpha tutor can repeatedly complete invite/login, first-student setup, assignment
creation, publish/share, and the expected follow-up flow.

### Chunk 15: Closed-Alpha Reliability Loop

Status: gated until the 3–5 tutor cohort produces enough evidence.

- Track assignment success, latency, support interventions, and repeat weekly value.
- Prioritize the smallest correction to a reproduced failure or high-friction step.
- Keep speculative dashboards, generalized admin tooling, and premature scale work out of scope.

Exit: two consecutive supervised weeks are reliable enough to consider the next cohort.

### Chunk 21: Memory Support Source-Count Verification

Status: investigation on reproduction only.

- Reproduce any mismatch between visible memory-health counts and canonical stored sources.
- Distinguish capped summaries, stale snapshots, and actual persistence/retrieval defects.
- Implement only if the mismatch blocks support diagnosis or affects generated assignments.

Exit: either evidence confirms current behavior is correct and the chunk closes, or a bounded fix
and regression test land.

## Operating Boundaries

- Production deployment remains a separate, explicit operator action.
- Do not infer invite/account bootstrap success from a logged-in main-flow smoke.
- Do not widen closed-alpha evidence work into public signup, billing, team management, or broad
  platform redesign.
- Keep model/provider activation and external-service expansion behind their canonical configuration
  and approval gates.
- Update this roadmap when evidence changes the next action; transfer durable decisions to their owners and retire completed plans.
