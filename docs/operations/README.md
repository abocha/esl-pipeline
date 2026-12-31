# Operations Router

## Current Procedures

- [Hosting rationale](../alpha-deployment-decisions.md), [tutor account setup](closed-alpha-account-lifecycle.md) and [public landing](public-landing-page.md) cover separate parts of alpha entry.
- For a release, follow [release notes](pr-style-release-notes.md) and [off-host backup](postgres-backup-s3.md). For voice catalogs use [voice alignment](voice-alignment-v2-runbook.md). For local dependency errors see [Rollup recovery](rollup-optional-binary-troubleshooting.md).

- [Learner access and rollback](learner-pilot.md), [legal approval](google-oauth-legal-readiness.md) and [worksheet withdrawal](homework-share-links.md) require independent checks.
- [Production checklist](production-env-checklist.md), [database restore](postgres-backup-restore.md), [health](host-runtime-health.md) and [deployment](../backend-frontend/DEPLOYMENT.md) own operational steps. Check authorization before mutations.

For Google Calendar scheduling, callback/security readiness, provider identity proof and reviewed
retirement of unused internal schedules, use [google-calendar-cutover.md](google-calendar-cutover.md).

For an isolated, no-spend local assignment/UI/API rehearsal, start with
[`local-product-smoke.md`](local-product-smoke.md); stop at the expected generation refusal. Use the separate offline sandbox for workbook interaction.

For the local ESL Tutor income infographic and its synthetic preview, see
[tutor-income-reporting.md](tutor-income-reporting.md).

For a manual [Finance Journal handoff](mcp-billing-payment-handoff.md), keep the connector read-only. For the isolated Connector v3 payment recording pilot, use
[tutor-payment-recording.md](tutor-payment-recording.md).

For a fresh supported Ubuntu host, start with
[production host bootstrap](../backend-frontend/DEPLOYMENT.md#fresh-ubuntu-production-host-bootstrap).
For host loss, use the [replacement-host recovery inventory and disposable rehearsal](replacement-host-recovery.md).

For an existing host with mixed checkout/configuration ownership, use the maintainer-controlled
[production configuration reconciliation](production-config-reconciliation.md). Repository preparation
does not authorize or prove live migration.

For the application and MCP origin cutover to `app.eslpipeline.com`, use
[canonical-domain-migration.md](canonical-domain-migration.md), including DNS-only HTTPS staging,
browser checks, explicit ChatGPT reconnection and same-release environment rollback.

For AssignmentV1 use [compatibility](../reference/ASSIGNMENT_V1.md#required-sections-in-the-provider-schema-esl-174), [prompt activation](prompt-gallery-bootstrap.md) and the [evaluation method](assignment-quality-evaluation.md). Paid calls need separate authorization.

For on-host container, filesystem, CPU/memory-pressure, and public-route checks, see
[`host-runtime-health.md`](host-runtime-health.md). It is separate from PostgreSQL backup health
and does not establish off-host availability or worker job progress.

Ordinary lesson-recording rollout uses
[`ordinary-recording-ingest-rollout.md`](ordinary-recording-ingest-rollout.md) for migrations,
runtime media verification, run/reservation inspection, and staged enablement, plus
[`recording-audio-cleanup.md`](recording-audio-cleanup.md) for the disabled-first deletion rehearsal.

The optional GPU analysis of mixed recordings uses
[`acoustic-cloud-run-job.md`](acoustic-cloud-run-job.md) for prerequisites, enablement, a blocked GPU
slot, and rollback.

Student-owned learner profile migration uses
[student-profile-revision-cutover.md](student-profile-revision-cutover.md), including the preflight
and reconciliation required before removing frozen legacy storage.

Use [memory replay and backfill](student-memory-replay-backfill.md) for evidence gaps, [recording recovery](unfinished-assignment-recording-stt-recovery.md) for unfinished assignments and [payment reconciliation](tutor-payment-recording.md#handle-uncertain-results) for uncertain receipts.

## Dated Evidence and Incidents

Dated evidence records what a bounded run, rehearsal, evaluation, or incident observed. It may
support a decision, but it never replaces a current procedure or proves current production state.
Verify its cited source revision, date, and any current state before relying on it.

Examples include:

- [`hosted-mvp-evidence.md`](hosted-mvp-evidence.md)
- [`incidents/`](incidents/)

Keep evidence near its procedure when that improves discovery; do not move records solely to make a
uniform folder tree. Supersede a run with a new dated record rather than rewriting its observed result.
