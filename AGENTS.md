# Agent Handbook

## Meta

- Audience: AI agents and maintainers.
- Authority Level: router + compact operating contract.
- Last Verified Against: 2026-10-01 repository/workflow state.
- Owner: founder-maintainer + automation agents.
- Review Cadence: biweekly or after major workflow/tooling changes.
- Status: `router`.

## Start here

Start with the request and read any linked execution issue in full. For ordinary work, go straight to
the owning package README, code and tests. Use [docs/README.md](docs/README.md) to find an owner
and [the IA map](docs/reference/DOCS_IA_MAP.md) only if the route is unclear.
Current code, configuration and live checks supersede dated plans and archived evidence.

For contracts, persistence, auth, validation policy, production or repository administration,
read the relevant [SSOT](docs/reference/agents-ssot.md) section. It wins product and runtime
conflicts. Preserve orchestrator ownership of pipeline behavior. Make changes to DTOs, manifests,
environment or durable data explicit. Never hardcode secrets.

## Everyday implementation

- Validate unknown external values at their owning boundary; within the same trusted flow, rely on
  established typed/schema guarantees instead of repeating null/type/property guards. Avoid
  preemptive trivial single-use helpers and catches that swallow, obscure, or merely repackage
  failures. Keep checks and failure handling justified by independent trust boundaries, mutable or
  durable state, async revalidation, concurrency, authorization, retries/recovery, or another concrete
  invariant; weigh both the likelihood and consequence of failure.
- Keep interface copy concise, natural, and task-oriented. Omit decorative explanations, redundant
  subtitles, taglines, eyebrow/kicker labels, and descriptions that merely restate controls unless
  they add useful information. Preserve text needed for navigation, instruction, feedback/status,
  accessibility, action consequences (including cost or irreversibility), or necessary context.

## Scope and authority

- Preserve unrelated work. Ordinary local operations within the task are authorized. Keep
  consequential external actions, destructive changes, merge, publication and deployment
  within explicit authorization. Tool access and delegation confer no additional authority.
- Get approval for material design decisions affecting architecture, contracts, privacy,
  persistence, concurrency, migrations or production. Carry existing approval forward within scope.
- Use the lightest approach that resolves the task. Goal-backed orchestration requires opt-in.
  For handoffs, roles or operational risks see [project notes](.codex/PROJECT.md).
  Use Codex Workflow when a specialized procedure helps. Local rules apply without the plugin.

## Evidence and validation

- Start with [focused evidence](docs/reference/TESTING_GUIDELINES.md#choose-the-evidence-route)
  and the package's test recipe. Test the affected user path when possible. Reuse valid results.
  State what ran, what remains unverified and any operational steps still needed.
- For concrete risks to access control, privacy, data integrity or money, assign a second
  agent a focused read-only review of that risk. Otherwise use independent
  review when meaningful uncertainty remains. Respect explicit limits on delegation and report
  any missing review. The primary agent owns integration and the final verdict.
- Keep behavior, tests, owning docs and generated references aligned. Follow the
  [plan lifecycle](docs/plans/README.md) for completed plans.
- Hosted PR CI is the comprehensive gate. All required checks must pass on the reviewed
  revision before merge. Local checks cannot replace them.

## Planning, GitHub, and repository administration

- Linear Abocha owns planning and durable decisions. Create bounded execution work in Linear
  ESL Execution and let it sync to GitHub Issues. Avoid duplicates. See the
  [intake guide](docs/operations/github-issue-intake-and-codex-work-selection.md).
- Use short-lived branches and Conventional Commits. Avoid direct pushes to main.
  For PRs use `pr-ci`, the [template](.github/pull_request_template.md) and
  [versioning policy](docs/reference/VERSIONING_MODEL.md). Apply exactly one allowed release
  label and record only evidence actually obtained.
