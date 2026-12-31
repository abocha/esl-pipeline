# Slice 2: Invite Signup to Workspace to First Student

## Meta

- Audience: founder/operator, Codex, implementation agents.
- Status: active.
- Last Verified Against: 2026-07-16 repo state and v9.11.0 deployment evidence; 2026-07-14 manual
  main-flow smoke.
- Exit Trigger: retire or update after the Slice 2 implementation PR/hosted verification lands.
- Current Focus: establish target-release invite and first-student evidence. The original implementation checklist is retired.

Use the [closed-alpha account procedure](../operations/closed-alpha-account-lifecycle.md). Distinguish tutor signup from [individual learner grants](../operations/learner-pilot.md). Verify synthetic account, workspace membership, settings and isolation without manual SQL edits. Record the release and scope of any separately authorized hosted verification.

## Manual Verification Script

Use this as the final Slice 2 checklist:

```text
1. Operator creates invite for tutor email.
2. Tutor opens invite link.
3. Tutor creates account.
4. Tutor logs in or is logged in after signup.
5. Tutor lands in app without manual DB edit.
6. Tutor has exactly one default workspace.
7. Tutor has owner membership in that workspace.
8. Tutor has default user settings.
9. Tutor sees no-students empty state.
10. Tutor creates first student.
11. Student appears in tutor UI.
12. Tutor can start first assignment flow.
13. Non-invited signup attempt fails.
14. Client cannot self-register as admin.
15. Disabled user cannot log in.
```

## Completion Evidence

Slice 2 is done only when this is true:

```text
- account lifecycle is documented
- invite-only or controlled signup is implemented
- signup requires no manual DB intervention
- default workspace is created during signup
- default tutor settings are created during signup
- first student can be created
- first assignment entry path is reachable
- normal tutors cannot self-assign admin role
- tests cover invite/account/workspace creation behavior
- hosted manual verification passes
- auth/invite rate limiting or equivalent abuse protection is added before broader alpha
```

Stop on unintended public signup, partial account creation, role escalation or ambiguous workspace ownership. Resolve recovery policy before widening access.
