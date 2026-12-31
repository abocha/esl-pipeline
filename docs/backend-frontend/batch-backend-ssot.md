# Batch Backend SSOT (Current Architecture)

## Service Role

`@esl-pipeline/batch-backend` is the asynchronous execution and workflow API for batch mode.
It owns:

- Authenticated HTTP surface for recording/transcript/prompt/draft/job workflows.
- Authenticated student-memory inspection and operator health surfaces plus prompt-package
  provenance inspection.
- Queue-backed job orchestration and worker lifecycle.
- Persistence of workflow artifacts in Postgres.
- Integration bridge to orchestrator for final publish execution.

It does not redefine orchestrator pipeline semantics.

## Layered Architecture

- `src/config`: env parsing and runtime config.
- `src/domain`: repositories/models for persistent entities.
- `src/application`: workflow orchestration logic.
- `src/infrastructure`: DB, Redis/BullMQ, storage, external provider adapters.
- `src/transport`: HTTP server routes and worker entrypoints.

Main entrypoints:

- API server: [`src/transport/http-server.ts`](../../packages/batch-backend/src/transport/http-server.ts)
- Worker runner: [`src/transport/worker-runner.ts`](../../packages/batch-backend/src/transport/worker-runner.ts)

## Core Runtime Dependencies

- Postgres (`PG_*`): primary durable store.
- Redis (`REDIS_*`): queue backing via BullMQ.
- Optional object storage / manifest store via orchestrator env/config.
- External provider credentials (ElevenLabs, generation providers) as required by active workflows.

Env reference: [`docs/reference/env.md`](../reference/env.md)

## Selected API Examples

Start at [HTTP registration](../../packages/batch-backend/src/transport/http-server.ts). Check actual handlers and plugin registration before inferring availability or permission. For example, [Markdown validation](../../packages/batch-backend/src/transport/extended-routes/config-routes.ts) returns a historical read-only error. Trace teacher publication from the [session route](../../packages/batch-backend/src/transport/extended-routes/auth-user-routes.ts) into [Share](../../packages/batch-backend/src/application/share-assignment-session.ts). A draft or preview never authorizes delivery.

## Prompt Catalog Model (DB-Canonical)

Prompt templates are runtime-managed from Postgres revisions. Foundational profiles are student-owned
revision histories; see [ABO-12 cutover](../operations/student-profile-revision-cutover.md).

Invariants:

- Catalog options/defaults come from active DB prompt assets.
- Assignment Templates are service-owned global configuration in V1: only admins/operators may
  manage templates and revisions, while ordinary tutors consume the active/default catalog through
  assignment generation. Tutor-owned or workspace-scoped template customization is not currently
  shipped.
- Startup validation fails when configured defaults are not active.
- Bootstrap is required for fresh environments:
  - `pnpm --filter @esl-pipeline/batch-backend run prompt-assets:bootstrap:dry`
  - `pnpm --filter @esl-pipeline/batch-backend run prompt-assets:bootstrap`

Runbook: [`docs/operations/prompt-gallery-bootstrap.md`](../operations/prompt-gallery-bootstrap.md)

## Data and Workflow Invariants

- Artifacts are ID-based (`recording`, `transcript`, `prompt package`, `draft`, `job`), not user-managed filesystem paths.
- New structured assignments persist only validated AssignmentV1 JSON. API/durable references name
  format, schema/serialization version, working version, canonical hash and immutable JSON URI.
  Incomplete workbook state remains local; frozen AssignmentV1 is the native execution input. Historical
  Markdown is read through explicit legacy dispatch. See [AssignmentV1 authority](../reference/ASSIGNMENT_V1.md)
  for confirmation, correction, memory and migration rollback boundaries.
- Approval boundary is explicit: draft materialization precedes publish execution.
- Worker processing is queue-driven and stateful; transitions are persisted.
- Cancellation is cooperative for in-flight jobs.
- SSE may be supplemented by polling fallback in frontend UX.
- Job status endpoint is canonicalized to `GET /jobs/:id`; legacy `/jobs/:id/status` alias is retired.
- Auth middleware and `/auth/*` routes are wired from one `AuthService` instance created from loaded runtime config (no constructor env fallback path).
- Tutor business and student schedule/billing handlers resolve a workspace from the authenticated
  user's membership and pass that identity explicitly through application reads and writes. Foreign
  students, lessons, and mismatched child records are non-enumerating not-found results and cannot be
  mutated. Legacy null-workspace records are compatible only with the default workspace.
- Student timeline type filters accept canonical event types only (for example `job_awaiting_approval`), without legacy aliases.
- Worker manifest execution does not retry with filesystem store when S3 manifest configuration is invalid or missing.

## Migrations and Schema Safety

- Schema changes are managed under:
  - [`packages/batch-backend/migrations`](../../packages/batch-backend/migrations)
- Fresh-install baseline is generated at:
  - [`packages/batch-backend/schema.sql`](../../packages/batch-backend/schema.sql)
- Expected operational commands:
  - `pnpm --filter @esl-pipeline/batch-backend db:status`
  - `pnpm --filter @esl-pipeline/batch-backend db:migrate`
  - `pnpm --filter @esl-pipeline/batch-backend db:verify`
  - `pnpm --filter @esl-pipeline/batch-backend db:generate-baseline`
  - `pnpm --filter @esl-pipeline/batch-backend db:verify-baseline`
- Existing databases upgrade through migrations; brand-new databases may initialize from the generated fresh baseline.
- Baseline generation/verification commands require a Postgres connection that can create and drop temporary databases.
- Runtime legacy schema patching (`ensureJobsSchema`) is retired and rejects all invocations.
- Schema changes must land in versioned migrations; generated baseline verification protects parity.
- CI also verifies that the generated baseline matches the full migrated schema.
- Manual migration mode can be made fail-fast on pending migrations (`PG_FAIL_ON_PENDING_MIGRATIONS`; default enabled in production).
- Inventory mapping of legacy patch groups to migration parity:
  - [`docs/backend-frontend/batch-backend-legacy-schema-inventory.md`](./batch-backend-legacy-schema-inventory.md)

## Local/CI Validation

Select the [backend test project](../../packages/batch-backend/README.md#validation) for the boundary you changed. Use [hosted CI](../../.github/workflows/ci.yml) for the complete gate.

Student-memory repair is described once in
[`docs/operations/student-memory-replay-backfill.md`](../operations/student-memory-replay-backfill.md).
Use its source-checkout or compiled production-container commands; all resulting work is consumed
by `student-memory-worker`. Normal lesson/homework-triggered snapshot refresh is incremental and
budget-guarded; manual full rebuild remains an explicit CLI replay/backfill action.

## Change Policy

Update [client agreements](backend-frontend-alignment.md) and [configuration](../reference/env.md) when their contracts change. Report discrepancies with approved decisions before changing them.

### AssignmentV1 native execution (ESL-6)

Workers use [frozen AssignmentV1](../reference/ASSIGNMENT_V1.md#native-execution-esl-6--slice-3) directly. Preserve integrity checks before typed execution. Historical Markdown and renderer-1 manifests are read-only.
