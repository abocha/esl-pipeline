# Telegram Ops Control Panel Hardening Plan

## Meta

- Audience: maintainers and Telegram ops agents.
- Authority Level: active rollout-closeout roadmap.
- Last Verified Against: 2026-05-17 repo state.
- Owner: founder-maintainer + ops maintainers.
- Review Cadence: after Telegram ops bot UX or rollout PRs.
- Status: `roadmap`.
- Exit Trigger: retire after remaining rollout-closeout evidence lands and the live operator procedure is fully represented in the Telegram ops runbook.
- Current Focus: verify the operator bot rollout against the intended release.

Use the [operator runbook](../../operations/telegram-ops-control-panel.md). This plan concerns the operator bot. Learner pairing and consent belong to the [separate pilot](../../operations/learner-pilot.md).

## Current State

- hardening inventory items are implemented
- current remaining work is rollout-readiness closeout and ongoing operator evidence
- rollback remains straightforward:
  - disable mutating actions with `TELEGRAM_OPS_BOT_ENABLE_ACTION_COMMANDS=false`
  - preserve legacy startup behavior only if absolutely required via `TELEGRAM_OPS_BOT_SKIP_PENDING_UPDATES_ON_STARTUP=false`

## Rollout Gates

Confirm successful hosted PR CI and `CI gate` for the target commit. The commands below retain only
Telegram-specific package, Compose, and rollout evidence. Obtain explicit authorization before contacting Telegram or a live installation.

```bash
pnpm --filter @esl-pipeline/telegram-ops-bot test
bash scripts/smoke/run-telegram-ops-compose-smoke.sh
pnpm ops:telegram:preflight --profile=readonly_canary
pnpm ops:telegram:verify
```

Artifacts:

- `tmp/telegram-ops-go-live/preflight.json`
- `tmp/telegram-ops-go-live/verify.json`
