# Historical incidents from the hosted MVP

Dated observations only. Use [deployment](../backend-frontend/DEPLOYMENT.md) for current operations.

## 2026-07-23 First-Profile Assignment Incident

The follow-on Create-regeneration and exact-source reconciliation failures are documented in the
focused
[`Assignment reconciliation incident`](incidents/2026-07-22-assignment-reconciliation.md). That
record preserves the full two-day sequence and the resulting canonical assignment-state decision.

An alpha tutor's assignment stalled at Teaching context and later returned HTTP 400 when confirming
Create. The assignment, prompt package, draft, confirmed source, confirmed Context snapshot, and
active profile revision remained valid. The failure was fail-closed: no assignment was published
against mismatched lineage.

Observed sequence:

1. the tutor had already populated and approved a structured learner profile;
2. returning focus exposed a brief alternate Teaching context state;
3. after the first containment release, a hard refresh incorrectly displayed `Populate first
profile from lesson`;
4. the tutor followed that instruction, creating and activating a second profile revision while the
   previous revision was preserved as deprecated history;
5. Teaching context then confirmed and assignment generation succeeded; and
6. Create confirmation rejected the session because mutable recovery profile fields were null while
   the durable confirmed Context snapshot contained a complete profile id/revision/hash triple.

Production inspection established that the student-profile binding and structured active revision
had existed when the refreshed UI claimed no profile was available. The refreshed client hydrated
profile selection from the asynchronously loaded student-options list instead of the assignment
session. Before that list resolved, the client represented the learner as having no profile and the
pre-v10 first-profile helper treated that loading gap as a real empty-profile state. Clicking the
helper also re-enabled recovery persistence while the client still held incomplete profile state.

Containment was split deliberately:

- v10.2.1 stopped partial profile lineage from being saved or confirmed, adopted the activated
  revision immediately, and surfaced confirmation errors beside the primary action;
- v10.2.2 made Create recovery atomically restore the durable confirmed Context snapshot before
  confirmation; and
- the follow-up safety patch documented with this incident makes assignment-session lineage
  authoritative during refresh and keeps first-profile actions unavailable while profile authority
  is unresolved.

The incident exposed a larger product mismatch: the first-profile helper predated the v10 assignment
session and confirmation model and exposed profile drafting/activation mechanics inside the teaching
flow. The approved long-term replacement is documented in
[`First-profile onboarding`](../design/FIRST_PROFILE_ONBOARDING.md). Initial evidence enrichment will
be automatic, bound to the exact confirmed lesson, editable through the Student Learning page, and
free of assignment-level profile workflow choices.

## 2026-07-16 Release Publication Incident and Recovery

The [`v9.11.0` release workflow](https://github.com/abocha/esl-pipeline/actions/runs/29495264990)
failed twice after successfully pushing the frontend image. The GHA Buildx cache exporter returned
`error writing layer blob: failed to reserve cache`, which stopped the job before unchanged backend
and Telegram bot manifests were retagged. The release bundle was incomplete, so it was not deployed;
the running production environment was unaffected.

Recovery and prevention landed in
[`PR #139`](https://github.com/abocha/esl-pipeline/pull/139) with `release:none`:

- GHA cache export is now best-effort via `ignore-error=true`; image publication and unchanged-image
  reuse remain fatal.
- `Recover Release Image Bundle` provides a manual, fail-closed recovery path. It validates the
  existing release tag/SHA, copies only explicitly selected unchanged images with
  `--prefer-index=false`, and verifies matching SHA/version-tag digests for all three images.
- The [recovery run](https://github.com/abocha/esl-pipeline/actions/runs/29497139651) copied backend
  and Telegram bot manifests from `v9.10.5`, retained the already-published frontend, and verified:
  - `batch-backend`: `sha256:20b0b3c3fa551c27e195bcab0c9401e5bb106ed756623da8c755b14c310f5e26`
  - `batch-frontend`: `sha256:725fb7d38858dfbffda1a7ecd9ef237a12a06833d31d7f82687f85c0b3e545e9`
  - `telegram-ops-bot`: `sha256:ec3af5d9e0205bf7e5397248551a9ebc8b300168baf7c9b9fcbec1e32824e8b3`

The subsequent VPS deploy correctly planned `backend_changed=false`, `frontend_changed=true`,
`bot_changed=false`, and `database_work=false`. It recreated the frontend and Caddy edge, passed the
bounded health/smoke checks after two transient connection-reset retries, recorded the successful
deployment state, and removed superseded custom images.
