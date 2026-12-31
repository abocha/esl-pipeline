# Product North Star and Readiness Scaffold (Private SaaS)

## Meta

- Audience: Founder, maintainers, product and engineering collaborators.
- Read Time: 10 minutes.
- Authority Level: Product direction and readiness scaffold.
- Last Verified Against: 2026-06-23 alpha-readiness planning state.
- Owner: founder-maintainer + product/engineering collaborators.
- Review Cadence: monthly or after product-surface milestone changes.
- Status: `reference`.

## Purpose

- Keep this project grounded in business reality.
- Prevent drift into "interesting engineering" that does not help tutors.
- Define objective readiness gates before broader launch.

## Non-Negotiable Context

- This product is intended to be a managed SaaS, not self-host software.
- Target users (solo ESL tutors) are mostly non-technical.
- V1 should be generalized and normalized first; deep tutor customization comes later.
- Architecture must support future customization additively, without rewrites.
- Third-party API keys and provider management remain centralized in the service.

## North Star

> A solo ESL tutor can create and publish a useful homework assignment in under 12 minutes, without technical setup, and can reliably track lesson-package balance for each student.

## Product Success Definition

The product is successful when it consistently does all three:

1. Saves tutor time every week.
2. Improves tutor operational clarity (who has paid, who has lessons left).
3. Feels reliable and simple enough that non-technical tutors can keep using it.

## V1 Product Scope (Generalized First)

### In Scope

- End-to-end assignment flow in one guided UX:
  - recording or transcript -> confirmed source -> optional draft -> preview -> teacher-controlled Share.
- Preset plumbing MVP:
  - learning preset model (`prompt + metadata + output contract`),
  - Prompt Workspace foundations,
  - one trusted shipped preset content track: `general-english`,
  - canonical baseline prompt:
    `packages/batch-backend/prompt-assets/templates/hw_prompt_assignment_v1.md`.
- Direct LLM generation through backend API and guided assignment UX.
- Give tutors predictable spend through quotas, per-tutor limits and budget hard stops. This direction does not imply all controls are enforced today. See [generation admission](GENERATION_PROVIDER_POLICY.md).
- A low-cost TTS option alongside premium providers. Switching providers requires an explicit choice.
- Basic CRM-lite ledger:
  - student package purchase tracking,
  - lesson consumption tracking,
  - remaining paid lessons dashboard.

### Out of Scope (V1)

- Full accounting/tax engine.
- Complex invoice automation.
- Tutor-facing advanced customization studio.
- Broad marketplace-like feature set.

## How to use these targets

The time target above and thresholds below are planning assumptions. Confirm them with the owner before gating a launch. Record the cohort, measurement window, evidence and gaps. A repository implementation or synthetic run cannot establish tutor adoption. For current behavior see [the application boundaries](../backend-frontend/backend-frontend-alignment.md) and [the learner rollout](../operations/learner-pilot.md).

## Objective Readiness Scorecard (Grounding Scaffold)

This scorecard is a product measurement rubric, not a current metrics record. It contains no
verified cohort, usage, release-readiness, or live-activation evidence. Product and founder decisions
must use current observed evidence; repository implementation does not satisfy these gates by itself.

Track weekly. Do not rely on intuition alone.

### 1) Product Utility

- Median time to first published assignment.
  - Green: <= 12 min
  - Yellow: 12-20 min
  - Red: > 20 min
- Percent of assignments completed without manual fallback.
  - Green: >= 80%
  - Yellow: 60-79%
  - Red: < 60%

### 2) Reliability

- End-to-end assignment success rate.
  - Green: >= 97%
  - Yellow: 93-96.9%
  - Red: < 93%
- Failed run recovery success (rerun/resume path).
  - Green: >= 90%
  - Yellow: 75-89%
  - Red: < 75%

### 3) Usability (Non-Technical Tutor Fit)

- New tutor first-session success (publishes at least one assignment).
  - Green: >= 80%
  - Yellow: 60-79%
  - Red: < 60%
- Support burden (manual interventions per active tutor per week).
  - Green: <= 0.3
  - Yellow: 0.31-0.7
  - Red: > 0.7

### 4) Business Viability

- Weekly active tutors retained for 4+ weeks.
  - Green: >= 60%
  - Yellow: 40-59%
  - Red: < 40%
- Tutor-reported weekly time saved.
  - Green: >= 2.0 hours
  - Yellow: 1.0-1.9 hours
  - Red: < 1.0 hour

## Evidence Rules (Anti-Delusion Guardrails)

- "Demand exists" is only valid if real tutors repeatedly use the product, not just praise demos.
- "Ready to broaden beta" requires scorecard mostly green for at least 2 consecutive weeks.
- "Ready for paid plans" requires:
  - stable reliability,
  - clear weekly value delivered,
  - acceptable support load.
- New major features should be paused if reliability or first-session success drops into red.

## Weekly Operating Rhythm

Use the [weekly review](../playbooks/WEEKLY_PRODUCT_REVIEW_TEMPLATE.md) to record evidence and decisions.

1. Update the scorecard metrics.
2. Review the top 3 tutor pain points from calls/messages.
3. Pick one reliability fix, one usability fix, one value improvement.
4. Confirm roadmap phase priorities still match tutor evidence.
5. Record decisions and rejected ideas with reasons.

## Stage Gates

### Gate A: Founder-Operator Stability

- You can run the flow repeatedly with low failure and no setup surprises.

### Gate B: Pre-Alpha (1 Tutor)

- One real tutor can complete the core flow repeatedly with bounded support.
- Use each session to remove a concrete reliability or usability blocker before admitting the
  closed-alpha cohort.

### Gate C: Closed Alpha (3-5 Tutors)

- Most tutors can complete the core flow with minimal hand-holding.
- Keep the cohort supervised and prioritize only observed tutor blockers.

### Gate D: Closed Beta (6-10 Tutors)

- Reliability, support load, and time-saved metrics sustain at acceptable levels.

### Gate E: v1 Production Readiness

- Product utility, reliability, support load, and business viability are mostly green for at least
  two consecutive weeks.
- This is an explicit founder decision after beta evidence; it is not implied by reaching a cohort
  count alone.

## Related

- `docs/backend-frontend/backend-frontend-alignment.md`
- `docs/reference/PRESET_V2_SPEC.md`
- `docs/reference/STUDENT_SYSTEM_ROADMAP.md`
- `packages/orchestrator/README.md`
- `packages/batch-backend/README.md`
- `packages/batch-frontend/README.md`
