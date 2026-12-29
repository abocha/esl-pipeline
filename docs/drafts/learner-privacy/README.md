# Learner Privacy Policy and Terms drafts

## Meta

- Audience: the operator giving final approval, and whoever publishes the text.
- Authority Level: non-authoritative draft.
- Last Verified Against: 2026-12-29 integrated candidate 57eaeb13, including learner declaration.
- Owner: founder-maintainer.
- Review Cadence: once, before learner access opens beyond the pilot.
- Status: `approved for staged publication; deployment separately gated`.

[Privacy Policy draft](privacy.html) and [Terms draft](terms.html) are the live
[policy](../../../deploy/landing/privacy/index.html) and
[terms](../../../deploy/landing/terms/index.html) with learner text added. They stay here because
`deploy/landing` is mounted into the public site, so a change there goes live with the next deployment.

On 2026-12-29 the operator approved the **direction**: a free, invite-only alpha for participating
teachers; approved learners only; minors only with confirmed parent or guardian permission; teaching
history stays with the tutor after access ends; identifiers and retention are disclosed. This is not
approval of the final text, its publication or wider activation. It is not a legal review.

## Changes from the live pages

**Privacy Policy**

- About: approved learners can use the portal.
- New "Learner portal" section: access, minors, sign-in, notifications and booking.
- Google Calendar: booking also reads busy times from calendars selected for conflict checks. The
  live page says only the selected calendar is used.
- Retention: what remains after turning notifications off, disconnecting Telegram, ending access and
  archiving.
- Contact: learners, parents and guardians can write directly.

**Terms**

- Alpha service: approved learners can use the portal.
- New "Learner access" section: what a workspace must check first, minors, ending access, pending
  bookings and notifications.

Nothing else changed, including the Russia and Vietnam wording. The draft notice, `noindex`, title
prefix and empty date exist only in the drafts.

## Access declaration and rollout gate

The candidate includes the new owner/admin declaration. The standalone exact grant candidate
02109b0a was verified using a real offline browser (unchecked submission refused, confirmed
submission succeeds, regrant resets the checkbox) and isolated PostgreSQL tests, including
migration 0097 preserving legacy grants without inventing a declaration. The server requires the
literal true declaration, stores confirmation time and authenticated actor, and collects no age or
guardian details. Both pages now describe new grants accurately.

Before wider opening, operators must review existing active legacy grants and either revoke them
or obtain a new attested grant after confirming eligibility. Never backfill approval by inference.
Final integrated checks, exact wording approval and deployment are still separate gates.

## Points to read closely before final approval

- **Rules worded here, not in the approved direction:** access must end if a guardian withdraws
  permission; lesson agreements are between the learner and the tutor.
- **What stays after access ends:** the approved email, linked Google and Telegram identifiers, booking
  requests and delivery records. No deletion period is set. Delivery records hold a hash of the email
  or chat identifier; a chat identifier is a short number, so its hash can be guessed.
- **Learner links:** the candidate sign-in screen links both Privacy Policy and Terms. The drafts do not claim an acceptance click.
- **Calendar guests:** the policy says Google can notify guests when a learner moves or cancels a
  lesson. Change it if the separate decision on invited events changes that.
- **Language:** both pages are in English. The portal opens in Russian and labels the policy link as English.

## Where each statement comes from

| Statement                                                  | Source                                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Access by approval; ending access; what remains; code hash | [`portal-access.ts`](../../../packages/batch-backend/src/domain/portal-access.ts)                           |
| Data shown in the portal; first Google sign-in             | [`student-portal-store.ts`](../../../packages/batch-backend/src/domain/student-portal-store.ts)             |
| Google scopes; Gmail or Workspace address; no kept tokens  | [`student-google-sign-in.ts`](../../../packages/batch-backend/src/infrastructure/student-google-sign-in.ts) |
| Email code through Resend; session length; settings        | [`student-account-routes.ts`](../../../packages/batch-backend/src/transport/student-account-routes.ts)      |
| Telegram linking and disconnecting                         | [`student-telegram-routes.ts`](../../../packages/batch-backend/src/transport/student-telegram-routes.ts)    |
| Bot chat identifier; name deleted on confirmation          | [`student-telegram-pairing.ts`](../../../packages/batch-backend/src/transport/student-telegram-pairing.ts)  |
| Unconfirmed name and chat identifier deleted after expiry  | [`worker-runner.ts`](../../../packages/batch-backend/src/transport/worker-runner.ts)                        |
| Homework message, stored hash and status                   | [`homework-email.ts`](../../../packages/batch-backend/src/domain/homework-email.ts)                         |
| Booking message, stored hash and status                    | [`portal-notices.ts`](../../../packages/batch-backend/src/application/portal-notices.ts)                    |
| Booking event title, no invitation                         | [`portal-booking.ts`](../../../packages/batch-backend/src/application/portal-booking.ts)                    |
| Calendars read for free times                              | [`portal-availability.ts`](../../../packages/batch-backend/src/application/portal-availability.ts)          |

## Publication checklist

1. [ ] The declaration checks above pass on the exact commit to be released, and both blocks are settled.
2. [ ] The sources in the table have not changed since `a1ab1375`, or the text matches the change.
3. [ ] The operator approves the exact final text of both pages.
4. [ ] Copy `privacy.html` and `terms.html` over `deploy/landing/privacy/index.html` and
       `deploy/landing/terms/index.html`. Set the same effective date in both.
5. [ ] Remove all draft-only text. This must find nothing:
       `grep -nE 'DRAFT|noindex|class="draft"|data-pending|\[Pending|\[set on' deploy/landing/{privacy,terms}/index.html`
6. [ ] Record the approval and date in [legal readiness](../../operations/google-oauth-legal-readiness.md)
       and delete this folder in the same change.
7. [ ] Pass hosted CI, then deploy with separate authorization.
8. [ ] Signed out, open both public pages and the policy link on the learner sign-in screen.
9. [ ] Only then continue with the [rollout gates](../../operations/learner-pilot.md#4-before-opening-access-beyond-the-pilot).
       Publishing the pages does not authorize opening access.
