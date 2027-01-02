# ESL Pipeline project notes

## Roles and handoffs

Start substantial work with Astra 6.3 Medium when available. Use High for difficult diagnosis
or high-consequence decisions. Follow the caller's model and delegation constraints.
Persistent mode is optional for iterative work with a clear finish line.

- `explorer` traces a specific question read-only. `integration_workhorse` implements an approved
  plan across packages. Both inherit the parent model and effort.
- `ordinary_reviewer` inherits the parent settings. For the sensitive cases in
  [AGENTS.md](../AGENTS.md#evidence-and-validation), use `exceptional_risk_reviewer` with
  the parent model and High effort. Give the reviewer the failure to look for, the revision
  and relevant evidence. Follow up on the fix without restarting unrelated review.
- `bounded_implementer` handles low-risk pattern work. `visual_specialist` handles rendered
  or interactive uncertainty when the required tools are available. UI edits need explicit scope.

Use `test-audit` for questionable fixtures or assertions, `complexity-discipline` for nontrivial
structural choices and `docs-gardening` with the [playbook](../docs/reference/DOCS_GARDENING_PLAYBOOK.md)
for documentation cutovers. Workflow setup is explicit. Keep shared procedures upstream.

## Common ownership boundaries

- Orchestrator/manifest semantics: `packages/orchestrator`; route through
  `packages/orchestrator/README.md`, `docs/reference/ORCHESTRATOR_SYSTEM_REVIEW.md`, and
  `docs/reference/pipeline-manifest.md`; use `docs/reference/agents-ssot.md` for cross-package
  ownership and invariants.
- Public contracts: `packages/contracts` and transport consumers; `@esl-pipeline/contracts`,
  manifest compatibility rules, and the ESL SSOT remain authoritative.
- Backend workflow/persistence: `packages/batch-backend` owns PostgreSQL, Redis, queues, workers,
  auth, operational orchestration, and durable workflow state; start with its README.
- Frontend workflow: `packages/batch-frontend` is the operator UI over backend-owned persisted
  truth; start with its README.
- Provider/runtime adapters: `provider-runtime`, `tts-*`, `stt-*`, shared runtime utilities, and
  provider adapters; route through `docs/reference/GENERATION_PROVIDER_POLICY.md`,
  `docs/reference/env.md`, and orchestrator capability contracts.
- Publishing: `html-publisher`, `storage-uploader`, rendered/stored artifacts, and publication
  consumers; preserve orchestrator, manifest, and backend-persisted publication truth.

## Operational risks

- Check migration compatibility against versioned migrations under `packages/batch-backend/migrations`.
  Use disposable or explicitly approved environments for destructive checks.
- For concurrent writes, examine competing orderings, retries and recovery. For publication,
  verify the artifact against the publication record. For learner reads, check the actor,
  workspace, learner and source together.
- Use `esl-pipeline-validation-evidence` for changes to the validation system or its diagnosis.
  For production deployment surfaces use `esl-pipeline-deployment-change-checklist`, the
  [deployment guide](../docs/backend-frontend/DEPLOYMENT.md) and the applicable operations runbook.
  Lightsail runs immutable images pulled from CI. Keep data outside the checkout, avoid live
  code edits and verify version, rollback readiness, health and workers.
