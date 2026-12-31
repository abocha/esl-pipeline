# First-Profile Onboarding

## Meta

- Audience: product owner, maintainers, frontend/backend agents.
- Authority Level: active product design.
- Last Verified Against: 2026-07-23 product decision and v10.2.2 assignment flow.
- Owner: founder-maintainer + frontend/backend maintainers.
- Review Cadence: after the replacement onboarding flow ships or practical tutor use changes the
  decision.
- Status: `spec`.

## Purpose

Define the long-term tutor experience for establishing learner context before the first eligible
assignment. This document records the approved product behavior and its authority boundaries. It is
not an implementation plan.

## Implementation and Activation Boundary

Current source includes the durable initial-enrichment operation, source-bound profile drafting,
and candidate-review workflow described here. Runtime behavior and recovery details are owned by
the [batch-backend README](../../packages/batch-backend/README.md) and the
[student-profile enrichment contract](../plans/student-profile-enrichment/README.md). Source
presence establishes implementation, not production configuration, successful activation, cohort
readiness, or completion of the student-system roadmap phase. Those statuses require product and
operator evidence.

## Product Decision

Profile drafts, activation, revision identifiers, hashes, and recovery mechanics are internal
system concerns. The assignment flow must not ask a tutor to operate those mechanics.

The intended tutor journey is:

1. Create the student.
2. Optionally enter a few lines of known learner context on the Student Learning page.
3. Start the first eligible assignment and confirm its lesson transcript.
4. Let the system enrich the learner profile automatically from that exact confirmed lesson.
5. Review the resulting profile in Teaching context, correct it on the Student Learning page only
   when necessary, and continue the assignment normally.

There is no assignment-level Populate, Approve, Activate, Skip, or Leave pending decision.

## Eligibility Rule

Automatic initial enrichment occurs when both conditions are true:

1. the learner profile has never completed evidence-based enrichment; and
2. the profile is empty or contains only tutor-authored seed content.

Prior assignment count is not part of the rule. An abandoned assignment, an assignment created
while enrichment was unavailable, or migrated history must not permanently prevent the learner's
first evidence-based enrichment.

Historical Markdown assignment sessions are read-only under ABO-30. They cannot admit or recover
initial-profile enrichment, dispatch a provider request, or publish a recovered profile revision.
Their original seed/evidence/results remain inspectable. This does not disqualify the learner from
initial enrichment through a new eligible native AssignmentV1 workflow. Migration 0064 retires
unfinished historical enrichment after verified provider quiescence.

Eligibility must come from durable profile provenance. It must not be inferred from profile prose,
an asynchronously loaded frontend list, assignment count, or whether a component currently has a
profile preview.

## Tutor Experience

After Lesson source is confirmed, enrichment starts automatically in the background. Teaching
context may open immediately so the tutor can write lesson-specific guidance while the system is
working.

The temporary state uses teaching language:

> Preparing learner context from this lesson...

When complete, Teaching context shows the profile preview and a restrained completion message:

> Learner context updated from this lesson. Review it below, or continue if everything looks right.

The only profile-specific action is an `Edit learner profile` link to the Student Learning page.
The ordinary assignment `Confirm and continue` action means the visible context is suitable for this
assignment; it is not a profile-revision approval control.

If the tutor edits the profile:

1. the Student Learning page saves the correction as normal profile history;
2. returning to the assignment explicitly reloads authoritative profile state;
3. Teaching context displays the corrected profile; and
4. confirmation pins the corrected active revision, not the earlier automatically enriched
   revision.

A manual correction does not erase the durable fact that initial evidence enrichment has already
occurred. The assignment must not start the initial enrichment again.

## Authority and Data Behavior

Tutor-authored seed content is authoritative input. Initial enrichment may fill missing context and
add evidence-backed information, but it must not silently delete or contradict the tutor's seed
content.

The enrichment source is the exact confirmed assignment source, including transcript identity and
content hash, and the canonical ready lesson-memory evidence derived from it. Older ready lesson
memory cannot satisfy readiness for the current assignment.

Dependent student-memory snapshots are usable only while that lesson evidence remains canonical:
the row must still exist, belong to the same student, remain ready, and retain confirmed-source
provenance. Source retirement or replacement must invalidate dependent projections atomically or
make all canonical reads reject them immediately. First-profile onboarding must never use a stored
`ready` snapshot whose source authority has changed.

The assignment and source must first satisfy the lifetime-canonical identity rules in
[`Canonical assignment state`](CANONICAL_ASSIGNMENT_STATE.md). Re-selecting the same source resumes
that assignment; it cannot create a competing enrichment or assignment session.

The operation survives refresh, focus changes, navigation, retries, and ambiguous responses without
creating duplicate drafts or repeating model work. Internal profile revision creation and activation
remain atomic, revisioned, and recoverable, but invisible in the primary tutor workflow.

The assignment session remains the authority for the profile lineage used by that assignment.
Student-option lists and component loading state are discovery aids, not lineage authorities.

## Failure Behavior

Transient failures retry automatically. The tutor may continue writing lesson guidance while
enrichment is pending.

An exhausted enrichment failure must not fabricate readiness or expose revision controls. The
interface gives a concise learner-context warning and uses valid tutor-authored seed content when
available. The assignment may proceed without profile enrichment when no valid enriched profile is
available; it must never pin partial profile lineage.

When the analysis takes longer than usual, currently two minutes, the tutor may continue without
waiting. This is not a decision about the profile: the assignment pins the profile as it stands,
and the analysis keeps running and may still update the profile until the assignment is shared. A draft made meanwhile stays when
only the profile changed; generating again uses the newer profile.

A provider call with an unknown outcome is never repeated for its own lesson. The next confirmed
lesson supersedes it and gets its own analysis; a late answer to the superseded call is dropped.
Editing the unanswered lesson later neither starts a new call nor displaces the later lesson.

Returning from the Student Learning page or refreshing the assignment performs an authoritative
reload. A focus event alone is not treated as proof that profile state is absent or changed.

## Boundary With Ongoing Enrichment

Initial enrichment is a one-time onboarding path. Established profiles have a separate maintenance path (ESL-95). [Candidate refresh](../../packages/batch-backend/src/application/process-student-profile-candidate-refresh-job.ts) calls [reconciliation](../../packages/batch-backend/src/domain/profile-maintenance-repository.ts). Only eligible evidence-backed additions may be automatic. Preserve tutor edits, per-fact undo and provenance. Automatic maintenance must never silently rewrite or delete established facts. See [policy cases](../../packages/batch-backend/tests/application.profile-maintenance-policy.test.ts). Keep later maintenance off the assignment critical path.

The first analysis is the exception to later maintenance field restrictions: it can fill an empty field, including protected fields. Eligible exact facts go first; a field still empty may take the generated value. Never change a level or note written by the tutor, or refill a value the tutor removed, rejected or deferred. An automatic maintenance revision during initial analysis does not end it; any other profile change does. See [`preserveInitialProfileSeed`](../../packages/batch-backend/src/application/profile-initial-enrichment.ts).

[Maintenance policy](../../packages/batch-backend/src/application/profile-maintenance-policy.ts) permits automatic additions only to `communicationContexts`, `interestsAndUsefulThemes`, `studyPreferences` and `stableStrengths`. Protect goals, level, challenges, constraints and teacher notes. A challenge cannot be safely separated from a constraint in the combined section.

- Verify source ownership and eligibility at write time. A single fact requires high confidence, no review flag and matching quoted learner statement or teacher confirmation. Never pool confidence and authority across observations.
- Strengths and inferred patterns require independent evidence in at least two distinct verified completed lessons. Re-extraction or replay of one lesson does not count twice.
- Keep teacher review independent. Never manufacture approval, resurrect rejected, deferred, undone or teacher-removed facts, or rewrite or delete existing values automatically. Preserve evidence and Unicode-safe fact identity. Undo one recorded addition under revision checks. Intervening manual edits to that field must block unsafe undo. Initial generated values without a maintenance record are outside this Undo contract.

## Why This Matters

This product shape removes the pre-v10 first-profile assistant's accidental coupling between:

- asynchronous student/profile discovery;
- assignment recovery state;
- lesson-memory readiness;
- profile drafting and activation; and
- step confirmation.

It prevents a loading state from masquerading as an absent profile, prevents duplicate population
of an existing profile, binds initial enrichment to the confirmed lesson, preserves tutor correction
authority, and keeps internal lineage mechanics out of the teaching workflow.

## Non-Goals

- Exposing profile revision management inside the assignment flow.
- Regenerating or rewriting an established profile after every lesson.
- Replacing the Student Learning page as the profile editing and maintenance surface.
- Defining delivery phases, migrations, endpoint shapes, or an implementation sequence.

## Related

- [`PRODUCT.md`](../../PRODUCT.md)
- [`Product UI preferences`](PRODUCT_UI_PREFERENCES.md)
- [`Canonical assignment state`](CANONICAL_ASSIGNMENT_STATE.md)
- [`Student System Roadmap`](../reference/STUDENT_SYSTEM_ROADMAP.md)
- [`Student Profile Enrichment and Verification`](../plans/student-profile-enrichment/README.md)
- [`Hosted MVP Evidence`](../operations/hosted-mvp-evidence.md)
