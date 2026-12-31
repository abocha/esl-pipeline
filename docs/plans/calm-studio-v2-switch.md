# Calm Studio v2 integrated frontend

## Meta

- Status: active
- Last Verified Against: 2026-11-11 release preparation and isolated PostgreSQL verification
- Exit Trigger: retire after the integrated frontend delivery is merged and switch acceptance is recorded
- Current Focus: verify hosted and operator switch evidence for the intended release before closing
- Execution: [ESL-95](https://linear.app/abocha/issue/ESL-95/integrate-calm-studio-v2-frontend-and-prepare-verified-switch)

The maintainer authorized finishing the v2 frontend and preparing it for replacement of the active UI. Deployment and the final production switch remain separate actions. The local prototype is design evidence, not a production state owner.

## Delivery boundary

Keep both presentations on the authenticated controllers, with the same deep links, workspace timezone, account/admin/legal checks and dirty navigation protection. Keep a single mounted controller across sibling Schedule and Billing routes and support the old combined URL. Never convert real data into prototype models.

- Verify assignment pagination against real session ownership. Live offset pages can move when other sessions change. Preserve [resume and confirmation](../design/CANONICAL_ASSIGNMENT_STATE.md), corrections and reruns.
- Verify [profile maintenance and selective undo](../design/FIRST_PROFILE_ONBOARDING.md) alongside manual candidate review. Preserve active-head checks and tutor edits across both presentations.
- Preserve [Google timing, ESL identity and charge review](../reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md). No simulated success in real routes.

## Switch acceptance criteria

- Reject fixture imports or simulated responses in integrated routes.

- Real route loading/empty/error/retry, archive/restore, paging/timezones, credit/payment isolation, profile drafts and navigation guards pass focused checks.
- Full native assignment source-to-share/recovery behavior remains available and validated.
- Approved design differences have concrete delivered behavior or explicit blockers; no missing work is hidden by a broad readiness percentage.
- Package typecheck/build, focused regressions, integrated browser acceptance and independent review have inspectable evidence.
- Hosted CI, production/provider acceptance and deployment evidence are reported separately. Local success is not a deployment claim.

## Release preparation

V2 is selected by the `VITE_CALM_STUDIO_V2=true` frontend build environment or Docker build
argument. The flag changes presentation and routes, never authorization. The standard
[release workflow](../../.github/workflows/release-on-merge.yml) uses the Dockerfile default
of `true` unless explicitly overridden. The build embeds the setting in the frontend bundle.

Use a presentation fallback only after verifying compatibility with the actual migrated schema and API. Do not assume an earlier bundle remains safe. Follow [coordinated recovery](../backend-frontend/DEPLOYMENT.md#schema-compatibility-and-recovery). Build selection is independent of authorization and database recovery.

## Evidence to locate or obtain before switch acceptance

- Complete the screen-reader and detailed zoom interaction pass for inventory CS2-207.
- Run hosted PR checks for the paired release. Verify the specific image and served build.
- Perform authenticated provider and production smoke acceptance under the existing release procedure. No live Google/provider mutation or production migration was performed here.
- Authorize and execute the coordinated incompatible cutover separately. Presentation selection can return to v1, but an old backend image cannot safely be rolled back over new durable writes without the established compatible database recovery procedure.
