# Execution plans

- Status: `router`.

Linear owns priorities and approvals. This directory keeps editable work only. A plan can describe desired behavior or outstanding acceptance. Check current owners and the execution issue before acting.

## Lifecycle Contract

Declare `Status` (active, roadmap, backlog or draft), `Last Verified Against`, `Exit Trigger` and `Current Focus` on each routed plan. Route topic READMEs and standalone work here, keeping detail under its topic. Use [the lifecycle check](../../scripts/docs/plan-lifecycle-lib.mjs) and regenerate [the index](../generated/plans-index.md) with `pnpm docs:generate:plans-index`.

At implementation or supersession, move lasting decisions, open questions and recovery procedures to their owners. Remove finished plans and repair callers in the same change. Preserve the original via [Git history](../README.md#historical-recovery). If an explicit roadmap or verification gate remains, update the plan to name that remaining work. Completed plans may not stay under `docs/plans/`.

## Active Plan Routes

- [`docs/plans/postgres-hardening-offline-migration/README.md`](postgres-hardening-offline-migration/README.md)
- [`docs/plans/stt-multi-provider-refactor/README.md`](stt-multi-provider-refactor/README.md)
- [`docs/plans/telegram-ops-control-panel-hardening/README.md`](telegram-ops-control-panel-hardening/README.md)
- [`docs/plans/student-memory-system-upgrade/README.md`](student-memory-system-upgrade/README.md)
- [`docs/plans/student-profile-enrichment/README.md`](student-profile-enrichment/README.md)
- [`docs/plans/student-area-redesign/README.md`](student-area-redesign/README.md)
- [`docs/plans/stt-multi-provider-refactor/2026-09-01-normal-user-audio-ingest-readiness.md`](stt-multi-provider-refactor/2026-09-01-normal-user-audio-ingest-readiness.md)
- [`docs/plans/2026-05-20-cross-workstream-change-intake.md`](2026-05-20-cross-workstream-change-intake.md)
- [`docs/plans/slice-2-invite-workspace-first-student.md`](slice-2-invite-workspace-first-student.md)
- [`docs/plans/2026-06-23-alpha-readiness.md`](2026-06-23-alpha-readiness.md)
- [`docs/plans/calm-studio-v2-switch.md`](calm-studio-v2-switch.md)
