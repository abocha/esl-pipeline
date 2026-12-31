# Cross-Workstream Product Change Intake

## Meta

- Audience: founder-maintainer and agents preparing later implementation plans.
- Authority Level: active intake backlog.
- Last Verified Against: 2026-05-20 repo state.
- Owner: founder-maintainer + implementation agents.
- Review Cadence: before splitting any ticket into an implementation plan or PR.
- Status: `draft`.
- Exit Trigger: retire after outstanding product choices are resolved or transferred to Linear.
- Current Focus: compare outstanding intent with current owners before proposing work. This intake grants no execution authority.

## Disposition of the original requests

| Request                                                             | Check today                                                                                                                                    | Remaining question                                                                                                                   |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| T1, T10 speech                                                      | [Speech identity and delivery](../reference/TTS_SPEECH_PERFORMANCE_SYSTEM.md)                                                                  | Does a repeated single-speaker text sound like a monologue, and do voice descriptions explain style independently of model branding? |
| T2 prompt selection                                                 | [Activation](../operations/prompt-gallery-bootstrap.md)                                                                                        | Is any per-job template choice still wanted alongside admin defaults? Never override a frozen package.                               |
| T3 rerun identity                                                   | [Handout](../reference/ASSIGNMENT_V1.md)                                                                                                       | Check display name against the frozen student identity on reruns. Never substitute a newly selected student.                         |
| T4–T7 lesson details, reminders, suggestions, artifacts and History | [Lesson decisions](../reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md) and [activity](../../packages/batch-backend/README.md#student-activity) | Verify remaining presentation gaps with the tutor. Hiding a reminder must preserve billing and lesson history.                       |
| T8 profile deduplication                                            | [Maintenance](../design/FIRST_PROFILE_ONBOARDING.md)                                                                                           | Verify whether noisy suggestions remain after evidence filtering and suppression.                                                    |
| T9 Gemini generation allowlist                                      | Superseded by [OpenAI generation policy](../reference/GENERATION_PROVIDER_POLICY.md)                                                           | No Gemini LLM rollout from this intake. TTS selection is independent.                                                                |
