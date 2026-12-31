# Student Area Redesign Blueprint

## Meta

- Audience: maintainers and frontend/backend agents.
- Authority Level: active product roadmap.
- Last Verified Against: 2026-05-17 repo state.
- Owner: founder-maintainer + frontend/backend maintainers.
- Review Cadence: after student-area implementation PRs.
- Status: `roadmap`.
- Exit Trigger: retire after the student-area page model is shipped and the durable behavior is represented in product/reference docs and package READMEs.
- Current Focus: verify cross-page continuity against the current workspace and activity feed. These are design constraints, not a pending implementation sequence.

See [current workspace](../../../packages/batch-frontend/README.md#student-workspace) and [activity feed](../../../packages/batch-backend/README.md#student-activity).

## Acceptance across the student area

- Keep Overview focused on orientation, quick actions and navigation. Learning owns the structured pedagogical profile and memory. Preserve the selected learner across navigation and prevent stale data crossing learners.
- Identity and relationship, learning, lesson operations, billing and history have separate owners. Do not store balances, reminder state or schedules in the profile. Keep evidence visible and [teacher authority](../../design/FIRST_PROFILE_ONBOARDING.md) easy to exercise.
- Check Google timing against [Calendar identity](../../operations/google-calendar-cutover.md), including resync. Inspect chronology, pagination, empty and unavailable states on narrow screens. Trial optional learner notifications under [pilot permissions](../../operations/learner-pilot.md). A teacher reminder never implies delivery consent.
- Confirm remaining presentation gaps with the tutor before expanding scope. Release acceptance needs separate evidence.
