# ESL Pipeline Agent Handbook (SSOT)

## Meta

- Audience: maintainers and AI agents implementing or reviewing repo behavior.
- Authority Level: authoritative contracts and invariants.
- Last Verified Against: 2026-09-14 repo state.
- Owner: founder-maintainer + automation agents.
- Review Cadence: monthly and after contract-level changes.
- Status: `reference`.

This is the canonical repo contract. If it conflicts with `AGENTS.md`, router docs, or package READMEs, this document wins.

If approved intent and implementation diverge, report both with evidence. Preserve the decision until explicitly superseded. Use [product direction](../../PRODUCT.md) for tradeoffs and [the task map](../README.md) for owners.

## Ownership Model

### Canonical package boundaries

- `@esl-pipeline/orchestrator`
  - canonical pipeline semantics and manifest behavior
  - library-only surface; no CLI/wizard/path-picker runtime
- `@esl-pipeline/batch-backend`
  - operational HTTP + worker surface
  - persistence, queuing, auth, and workflow orchestration
- `@esl-pipeline/batch-frontend`
  - teacher and learner views over separate backend authorization surfaces
- `@esl-pipeline/telegram-ops-bot`
  - operator control-panel adapter over authenticated `batch-backend` operations
  - no independent pipeline, persistence, or deployment semantics
- supporting implementation packages
  - learner presentation: `learner-handout` (sole native React renderer, deterministic Node static
    documents and local Vite fixtures; html-publisher owns publication identity)
  - domain validation: `contracts` (AssignmentV1)
  - adapters/providers: `html-publisher`, `tts-*`, `stt-*`, `storage-uploader`
  - shared runtime utilities: `provider-runtime`, `shared-infrastructure`, `contracts`

### Source-of-truth rules

- pipeline semantics -> orchestrator
- public DTOs / transport payloads -> `@esl-pipeline/contracts`
- client/server agreement -> `docs/backend-frontend/backend-frontend-alignment.md`
- environment policy -> `docs/reference/env.md`
- generation provider/model policy -> `docs/reference/GENERATION_PROVIDER_POLICY.md`
- operational procedures -> `docs/operations/*`
- development/deployment workflow -> `docs/backend-frontend/DEPLOYMENT.md`

## Non-Negotiable Invariants

### Pipeline and runtime

- Do not bypass orchestrator contracts for pipeline behavior changes.
- Do not silently change stage order or meaning for validate/import/colorize/voice-plan/speech-plan/tts/upload/add-audio/manifest.
- Manifest behavior is contract-level; changes must be coordinated with tests and docs.
- New study-text voice plans emit `ranked`, `deterministic`, or `fallback` resolution modes.
  Manifests containing the older `resolved` token normalize it to `deterministic` when read.
- Authored AssignmentV1 lesson text stays provider-neutral. Provider capability resolution and expressive
  speech rendering happen after TTS provider/model selection.
- Study-text performance mode is orchestrator-owned: authored `dialogue` stays dialogue, authored
  `tts` stays monologue, and `auto` resolves dialogue only for two or more distinct authored
  speakers. Schema-v2 directions merge by dimension into one Inworld instruction; pronunciation
  remains planner-free.
- Rerun family selection is contract-level:
  - unchecked study-text / pronunciation families must preserve prior published artifacts and persisted family defaults
  - checked families must replace the published artifact for that family even when deterministic upload keys or hashes are unchanged
  - pronunciation-family reruns may reuse individual prior clips only when the previous manifest
    proves the clip-level audio identity is unchanged, including the authored delivery direction
    for Gemini. A directed clip records its SHA-256 digest in `tts.deliveryDirectionHash`.
    Legacy clips with no digest can match undirected synthesis. Changed clips in a selected family still
    require replacement upload semantics
- `batch-backend` may orchestrate and persist work, but it must not invent alternate pipeline semantics.
  Its worker entry maps new-assignment and rerun payloads into orchestrator v2 flags, forwarding
  persisted voice/learning-preset options and the selected rerun theme.

### Contracts and compatibility

- Learner-memory and affected profile generation use one effective request envelope for instructions
  and input. Provider diagnostic text and budget estimation derive from that content; transport
  differences do not own separate teaching policies. Prompt-only initial enrichment stays supported.
  Preserve stored historical request evidence and the separately gated Batch retirement boundary.
  See [generation policy](GENERATION_PROVIDER_POLICY.md#effective-learner-memory-inputs-esl-40).
- ESL-45 OpenAI daily admission shares reserved-token caps across explicit reviewed model groups;
  unknown mappings fail closed. Preserve per-model attribution and UTC-day counters. All writers
  must use compatible group locking at cutover; never erase pre-upgrade same-day reservations.
  See [group quota policy](GENERATION_PROVIDER_POLICY.md#openai-model-group-daily-budgets-esl-45).
- ESL-41 admits only OpenAI for fresh LLM work and maintenance. Retired Google AI Studio/OpenRouter
  targets fail before dispatch; frozen jobs and historical provenance are never silently retargeted.
  Independent STT/TTS and the separately default-off OpenAI Batch lane remain unchanged.

- Public request/response DTO changes must go through `@esl-pipeline/contracts`.
- Do not silently rename or repurpose manifest/config fields.
- Backward compatibility should remain unless a breaking change is explicit, planned, and versioned.
- Legacy compatibility paths should be retired deliberately, never by drift.

### Schema and persistence

Keep canonical data in the database. Filesystem import belongs only in explicitly scoped migration tools. When retiring compatibility, verify both the rejected old path and the surviving behavior. For example [job status](../../packages/batch-backend/tests/transport.http-server.integration.jobs-lifecycle-config.test.ts) rejects the old status alias. [Audio reads](../../packages/orchestrator/src/runtime/audio-artifacts.ts) use `audioArtifacts.studyText` while still handling historical pronunciation shadow audio.

- ESL-62 scheduling uses one selected Google Calendar per workspace. Google owns event timing and
  recurrence; ESL owns lesson identity, completion/no-show/charge decisions, credits and
  homework/history lineage. Google is required only for scheduling. Optional student operational
  email can suggest a new binding for an unambiguous upcoming one-off event on the selected calendar.
  The provider event identity and persisted binding govern subsequent sync. Durable per-series
  operations retain event identity across retries. Recovery cannot resend invitations. Exact provider identities retain lesson IDs. Unused future
  projections may be replaced atomically when Google replaces identities, preserving the visible
  schedule without duplicate/canceled replacement noise; completed, charged, elapsed and linked
  history stays protected from identity replacement and retroactive schedule changes. On an exact
  upcoming uncompleted occurrence, Google can move or cancel the lesson while retaining existing
  preparation links on its lesson ID. ESL can request cancellation of that exact occurrence through
  Google. Verified cancellation keeps the uncharged ESL record in history. Acknowledged past-only
  disparities do not affect schedule health. Registered association plus durable create-request provenance establishes
  student ownership, never an inferred old-to-new occurrence mapping. New references cannot attach
  to hidden superseded projections. Sync and completion use the same lesson locks. Retire local
  recurrence generation and materializing reads, preserve historical snapshots and use reviewed
  hide-only cleanup for unused placeholders. See the
  [Calendar cutover runbook](../operations/google-calendar-cutover.md), including external provider
  continuity and separately authorized production acceptance gates.

- Student is the sole foundational learner-profile ownership root. Profile revisions belong to
  `student_profile_revisions.student_id`; active status plus the partial unique index is canonical.
  Authenticate, resolve workspace, authorize student, then read or mutate its revision. Direct
  global profile IDs, catalogs, sharing and student/profile binding machinery are retired.
- Preserve historical assignment and prompt-package revision/hash/version evidence. Legacy profile
  IDs in snapshots or migration provenance are metadata, never runtime authority. Residual frozen
  tables require the [ABO-12 reconciliation procedure](../operations/student-profile-revision-cutover.md)
  before destructive removal; do not infer student ownership from creators.

- Database changes belong in versioned migrations.
- Runtime schema patching is retired. [ensureJobsSchema](../../packages/batch-backend/src/infrastructure/db.ts) always throws. Upgrade with migrations or initialize an empty database from the generated baseline.
- Durable workflow state, action history, and lineage are backend responsibilities, not frontend inventions.
- Assignment completion has two backend-owned outcomes: confirmed Share for homework, or saved
  `homeworkIntent = 'none'` with a current `transcriptCompletedAt` marker for transcript-only lessons.
  Only explicit finish sets the marker after exact-source confirmation; choice saves remain
  unfinished. Immutable source-bound finish history is separate and never confers current completion.
  Promotion to homework clears the current marker, retains the same canonical owner and finish
  evidence, and requires another explicit finish if no-homework is reselected before downstream work.
  Saved none intent rejects ordinary confirmation and session-bound generation under the same locks
  as mutation. Completed transcript sources are read-only until explicit promotion.
- Transcript-only completion preserves canonical lesson-memory, snapshot and eligible initial
  enrichment processing. Durable delivery reconciliation covers pending extraction and a ready
  extraction with a missing source-linked snapshot obligation; repair reuses extraction and respects
  terminal intent states. Lesson linking retains the existing elapsed-lesson credit boundary;
  transcript finish and promotion have no billing effects.

### Learner access, credits and delegated tools

- [Individual grants](../operations/learner-pilot.md#2-individual-access-and-optional-sign-in-codes) require workspace owner/admin authority and an adult or guardian declaration on every grant. Never infer consent for old enrollments. Revocation, archiving a student and [withdrawing an unlisted worksheet](../operations/homework-share-links.md) are independent. Keep booking and outbound delivery separately gated.
- Preserve [lesson-credit semantics](SCHEDULE_BILLING_PRODUCT_DECISIONS.md#credit-replay-and-private-booking) across clients. Linking an eligible elapsed lesson can debit at Student confirmation. Abandoning homework never unwinds that debit. Preserve negative balances and request identity through uncertain outcomes.
- [OAuth grants](../../packages/batch-backend/src/domain/mcp-oauth-grants.ts) distinguish teaching context from separately consented billing, transcript, income and payment capabilities. The connector may prepare a receipt. Only the [browser confirmation flow](../operations/tutor-payment-recording.md) can commit it. Never infer write permission from a read.

### Security and config

- MCP connection profiles identify one authenticated user/workspace pair using an immutable random
  UUID in `mcp_profile_identities`, independent of OAuth grants, tokens and display metadata.
  Successful grant binding provisions the identity atomically. Membership removal must deny access
  without deleting the identity; reconnecting after membership restoration reuses it. `get_profile`
  only reads the validated grant's profile and fails closed when its identity is missing.
- Never hardcode secrets.
- Prefer canonical namespaced env vars over legacy aliases.
- Fail-safe defaults matter more than convenience defaults for auth, quotas, and mutating operations.

### Development, CI, and production runtime

- Treat the developer laptop as the primary development environment for editing code, installing
  dependencies, running dev servers, debugging, tests, integration checks, and migration tests.
- Treat Git commits plus CI validation as the source of truth for deployable code. Production
  deployments must be reproducible from committed code, not server-local edits.
- Treat the AWS Lightsail VPS as production runtime: pull selected images, apply reviewed
  migrations once, serve traffic, run health checks, keep production data, emit logs, and run
  backup/restore operations.
- Do not use the production VPS as the normal coding, hot-reload, full-test-suite, or repeated image
  build environment. Do not install a self-hosted CI runner there.
- Prefer CI-built Docker images tagged by Git commit SHA for production deployments. Avoid relying
  only on mutable tags such as `latest`; record the deployed Git SHA or image version in deployment
  evidence.
- PR CI owns application readiness. Merge to `main` automatically starts the release workflow,
  which decides versioning and publishes immutable images. Production deployment remains a separate
  operator action. Do not defer required release-blocking evidence to a nightly or post-merge run.
- Every PR to `main` must carry exactly one label from `release:none`, `release:patch`,
  `release:minor`, or `release:major`. `release:none` is valid only when the fail-closed release
  policy classifies the complete PR file set as maintenance-only; deployable and unknown changes
  require a versioned release.
- Production Compose app services must be pull-based. Do not reintroduce production `build:`,
  `:local` app tags, `pull_policy: never`, or `up --build` for backend, frontend, bot, or worker
  services. Keep Docker orchestration and backups host-side rather than mounting `/var/run/docker.sock`
  into the long-running backend.
- Use SSH for deployment, status/log inspection, resource checks, reviewed migrations, backups,
  production-only diagnosis, and emergency recovery. If an emergency server edit is unavoidable,
  reproduce it locally, commit it, and redeploy normally as soon as possible.
- Keep persistent production data outside the application source checkout. Do not manually mutate
  files inside running containers.

## Safe Change Rules

### When changing pipeline behavior

Update together:

- orchestrator code
- affected package tests
- this SSOT if the contract changes
- relevant runbook/reference docs

### When changing backend/frontend workflow behavior

Update together:

- backend or frontend implementation
- `docs/backend-frontend/backend-frontend-alignment.md`
- relevant package README
- `docs/reference/env.md` if config changed

### When changing docs/tooling/governance

Update together:

- `scripts/docs/*` and config
- docs governance/playbook docs
- routers if the doc graph changes

### Agent harness and instruction boundaries

- Root `AGENTS.md` contains durable repo-wide guidance and routes; keep task-specific implementation
  detail in plans or task docs.
- Use nested `AGENTS.md` files only for repeated subtree-specific overrides.
- Reusable procedures belong in skills; deterministic requirements belong in scripts, hooks, or CI.
- Active plans define the outcome, constraints, and verification for plan-backed tasks; explicitly
  approved Goal Contracts define the stable outcome boundary for goal-backed orchestration. After
  implementation lands, current code, contracts, package READMEs, and reference/runbook docs outrank
  either execution handoff.
- A freshness-date change is valid only after content verification under
  `docs/reference/DOCS_GOVERNANCE.md`; date-only CI unblocking is forbidden.

## Runtime and Verification Baseline

- Node.js 24.15.0+
- Use the repo-pinned Node version in `.nvmrc` for local development and CI parity; the engine range
  above remains the compatibility floor.
- pnpm
- system ffmpeg where provider flows require it

Validation contracts (execution and evidence selection are owned by the
[testing guide](TESTING_GUIDELINES.md#choose-the-evidence-route) and package execution recipes):

- Focused local checks are the default. Broad local aggregation requires a concrete plausible wider
  failure to catch before CI, local environment behavior under test, unavailable equivalent hosted
  evidence, or a specific CI failure being reproduced or diagnosed. Diff breadth alone is not a
  reason. Clearly docs-only work may use the documented docs-specific lanes.
- Hosted PR CI is the comprehensive merge gate for the resource-constrained developer laptop. A task
  with focused evidence covering its plausible failure modes may be ready for hosted CI without a
  repository-wide local gate. If hosted CI fails, inspect its logs/artifacts and reproduce that
  job's actual commands, configuration, and prerequisites.
- The committed hosted scope helper preserves name-status parsing, workspace discovery, relevant
  path/package classification, transitive workspace-dependent projection, and hosted CI output and
  summary formatting. It represents explicit repository-maintenance-only paths separately from
  docs-only paths; those paths require repository-policy evidence but do not select application
  evidence lanes. Package impact selects build/unit; explicit ownership independently selects
  integration, DB/worker, Telegram and media. Docs tooling under `scripts/docs/**` stays in repository
  policy. Classifier/workflow/root toolchain changes bootstrap full application evidence independently
  of the edited classifier. This classification is independent of release labels, and unknown or ambiguous
  paths remain fail-closed. The production-image selector shares workspace/dependency impact logic
  and retains transitive dependent coverage. It does not collect local working-tree scope or plan
  local lanes.
- Backend test class is an operational contract, not a filename convention. The executable Vitest
  project model at `packages/batch-backend/vitest.projects.mjs` is the sole prerequisite-membership
  SSOT. It retains the established deterministic HTTP prefix and positively owns PostgreSQL migration,
  PostgreSQL query, PostgreSQL + Redis worker, and real media suites. Unit is the discovered remainder
  and must not import known service bootstrap signals.
- PR CI reuses the production-image scope to select the exact backend release Docker build when
  shared image inputs or the affected workspace graph can change that image. This conditional lane
  is required by `CI gate` when selected and may be skipped only when the production-image scope
  excludes the backend.
- Package-local Vitest project setup establishes the pure environment before test modules load,
  including for direct package entrypoints. It removes ambient PostgreSQL, Redis, Docker endpoint,
  provider, and repository `.env` inputs and sets `VALIDATION_TEST_CLASS=pure`; explicit DB/worker
  projects preserve their constructed service environment.
- An isolated rerun is allowed only to diagnose a specific failure and does not replace the complete
  gate result. Allow at most one isolated diagnostic rerun per unchanged failure. Repeat the complete
  gate only after relevant source, configuration, toolchain, or a diagnosed prerequisite condition
  changed. Stop and report a stable infrastructure or prerequisite failure instead of assembling a
  green cache through reruns.
- Local DB/worker helpers remain narrow reachability, environment-construction and invocation tools
  for concrete diagnostics, not comprehensive local CI wrappers.

The [CI workflow](../../.github/workflows/ci.yml) selects the required jobs. The aggregate `CI gate` requires every selected job to succeed. A missing, cancelled or unexpectedly skipped required job fails the gate.

Docs changes require synchronized generated references, formatting and the applicable documentation
checks from the [docs-only recipe](TESTING_GUIDELINES.md#docs-only-changes).

## Environment and Entrypoints

- Executable entrypoints should bootstrap env through shared `loadCliEnv()` or a thin wrapper around it.
- Do not reintroduce ad-hoc dotenv parsing.
- Host and container runtime contexts are different:
  - Compose-safe defaults stay canonical for containers.
  - Host-side tools should adapt internally instead of forcing env churn.

## Forbidden Shortcuts

- Do not use historical records as current truth.
- Do not move active behavior explanations only into PR text or chat.
- Do not widen mutating operational surfaces without updating the relevant runbook and safety model.
- Do not treat package READMEs as substitutes for canonical contracts.

### AssignmentV1 native execution (ESL-6)

Only [validated AssignmentV1](ASSIGNMENT_V1.md) is executable. Preserve frozen lineage and keep historical Markdown read-only. [Confirmation](../design/CANONICAL_ASSIGNMENT_STATE.md) is distinct from autosave and publication. Keep private teacher content out of the entire learner document.
