# Backend-Frontend Alignment

## Capability Matrix

These are client/server agreements in source. Verify the served release, configuration and external integrations independently.

| Boundary   | Preserve                                                                                            | Owner                                                                                                               |
| ---------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Lesson     | Teacher chooses homework or transcript-only finish. Navigation confirms nothing.                    | [Canonical state](../design/CANONICAL_ASSIGNMENT_STATE.md)                                                          |
| Generation | Pin the server-selected model and prompt. Never retry on a different provider.                      | [Admission](../reference/GENERATION_PROVIDER_POLICY.md) and [schema](../../packages/contracts/src/assignment-v1.ts) |
| Share      | Publish the reviewed version under a stable request ID. Resolve uncertain publication before retry. | [Reconciliation cases](../../packages/batch-backend/tests/application.reconcile-share-publication.test.ts)          |
| Calendar   | Google controls timing. Preserve ESL teaching and credit history across resync.                     | [Business decisions](../reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md)                                            |
| Profile    | Initial enrichment and evidence-backed additions have different eligibility rules.                  | [Profile policy](../design/FIRST_PROFILE_ONBOARDING.md)                                                             |
| Learner    | No implied enrollment, consent, delivery or booking.                                                | [Pilot](../operations/learner-pilot.md) and [legal readiness](../operations/google-oauth-legal-readiness.md)        |
| Rerun      | Preserve unchecked audio families. Check clip identity before reuse.                                | [Speech](../reference/TTS_SPEECH_PERFORMANCE_SYSTEM.md)                                                             |
| Operations | Keep operator bot commands behind backend authorization.                                            | [Control panel](../operations/telegram-ops-control-panel.md)                                                        |

## Assignment Workflow Boundary

Use [the server transaction](../../packages/batch-backend/README.md#assignment-confirmation-contract) and [client recovery](../../packages/batch-frontend/README.md#assignment-recovery-and-confirmation) together.

1. Bind the student, lesson and source before dependent work. One unfinished session per lesson. Return the existing session on collision. Keep assignment recovery separate from explicit confirmation. A stale reviewed charge retains the link but requires fresh review before debit.
2. Preserve version and request identity across uncertain writes. Never let a delayed read replace newer local edits. A stale source invalidates dependent work. Keep previous saved work available when replacement fails.
3. Rejoin an uncertain generation, including an answered but unattached run, across reload and tabs. Attach through revision checking. Do not resubmit to obtain a cleaner response.
4. Preview and Share the same validated [AssignmentV1](../reference/ASSIGNMENT_V1.md). Freeze the exact artifact. Preserve teacher-only fields in storage and exclude them from learner output. A failed or unknown Share cannot imply permission to republish. Verify publication lineage before correction.

## Calendar and private connectors

Resolve workspace-local days and exact occurrence IDs. Never infer a replacement, debt or attendance from matching calendar text or saved content. Keep one request ID through [financial recovery](../reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md#credit-replay-and-private-booking). For [Tutor](../../packages/batch-backend/README.md#tutor-teaching-reads), use separate consent for each sensitive capability. Only browser confirmation commits a proposed [payment](../operations/tutor-payment-recording.md).

## Learner access and private scheduling (ESL-129)

Treat the learner origin as an independent client. Clear stale data on learner change. Verify grants again on private reads. A public homework link is independent of portal access. Preview rules never guarantee availability. Booking is separately enabled and changes no credits. Release replay-capable writers before clients depend on them.

Learner Settings sends only the edited notification field. Deploy support for partial account
updates before the client. Older clients can still send homework and schedule together.

## Evidence

Rehearse lost responses, concurrent tabs and learner switching in the [sandbox](../../packages/batch-frontend/README.md#local-rehearsal). Use [backend projects](../../packages/batch-backend/README.md#validation) for actual authorization, persistence, contention and worker effects. Check [deployment compatibility](DEPLOYMENT.md) independently of local UI evidence.
