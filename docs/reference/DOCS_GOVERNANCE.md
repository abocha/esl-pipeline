# Documentation governance

Write for the next agent making a decision. Keep product intent, constraints, reasons and exceptions close to the owner. Let schemas, tests, scripts and CI enforce deterministic rules. Link to them instead of copying their tables. The root README is the human introduction. PR checks compare committed indexes via `node scripts/docs/generate-docs-indexes.mjs --check`.

## Harness Contract

[Configuration](../../scripts/docs/docs-check.config.json) owns scopes, route hints, required authority/status fields and review thresholds. Ordinary guides need no metadata header. Use headings to distinguish implemented behavior, constraints and proposals where readers might confuse them.

- `pnpm docs:check` runs core, operations and non-core checks. Missing configured documents, broken paths, banned literals, missing required fields or routes, malformed verification dates and plan lifecycle errors block. Age alone is advisory in every mode.
- PR CI also checks introduced local links and Markdown anchors against the merge base, including directly affected unchanged consumers. See [syntax and exclusions](../../scripts/docs/pr-markdown-links.mjs) and [commands](TESTING_GUIDELINES.md#docs-only-changes). Existing debt in this additional scope is separate.
- [Scheduled gardening](../../.github/workflows/docs-gardening.yml) runs `pnpm docs:garden`, publishes health, stale-active, lifecycle and issue artifacts and fails on hard findings. Git age, overlap and route counts guide manual investigation. Age alone neither opens nor sustains the rolling issue.
- [Plan lifecycle](../plans/README.md) still requires editable routed plans with status, verification, focus and exit trigger. Promote decisions and procedures before retiring completed work to [Git history](../README.md#historical-recovery). Refresh [generated references](../generated/README.md) through their generators.

## Lifecycle States

- `router`: directs readers to the right authoritative docs.
- `active`: current implementation guidance.
- `reference`: contract or policy source of truth.
- `runbook`: operational procedure.
- `spec`: active design boundary or model.
- `roadmap`: sequenced plan.
- `generated`: machine-produced lookup aid.

## Rolling Issue Policy

- Keep one open rolling issue for docs-gardening findings.
- Update the issue body from the latest structured artifacts.
- Close it only when the latest run has no hard failures, no meaningful warnings, and no active stale candidates.
- Treat it as a queue, not as a changelog.

## Update Rules

- Update core docs when behavior, scope, or contracts change.
- Update this doc when the harness model changes.
- Keep the policy concise here; move operational steps to the playbook.
- For cutovers and completed execution context, apply the playbook's
  [change-driven upkeep](DOCS_GARDENING_PLAYBOOK.md#change-driven-upkeep). Semantic review judges
  whether scoped task routes support sound decisions and preserve intent; structural checks,
  age signals and coverage counts are supporting evidence. Further edits need a material task
  consequence, and KEEP is a valid completed outcome.

## Verification Procedure

Before advancing `Last Verified Against` on an enforced document:

1. Compare its commands, package ownership, runtime assumptions, routes, and linked paths with the
   current repository.
2. Review relevant changes since the previous verified date, including new packages, workflows,
   plans, generated surfaces, and contract changes.
3. Correct or remove stale content, add missing high-signal routes, and keep historical material out
   of active guidance.
4. Run the applicable generated-index command, formatting check, and `pnpm docs:check`.
5. Record the substantive audit in the commit or PR summary. If the content remains correct, state
   what evidence was checked; never advance the date solely to unblock CI.

## Ownership

Linear owns durable planning decisions. Keep approved constraints with their domain, operational steps with the runbook and current mechanical detail in code. Update each affected consumer when moving an owner. Add a local instruction only for an exception agents cannot discover from the ordinary path. Keep the root README for people and AGENTS.md for repository-wide rules.

## Related

- [`docs/reference/DOCS_GARDENING_PLAYBOOK.md`](DOCS_GARDENING_PLAYBOOK.md)
- [`docs/generated/README.md`](../generated/README.md)
