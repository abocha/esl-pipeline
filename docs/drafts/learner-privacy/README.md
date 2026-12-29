# Learner privacy disclosure for approval

## Meta

- Audience: the operator approving public legal text.
- Authority Level: non-authoritative draft.
- Last Verified Against: 2026-12-29 code on v25.22.1 plus the learner launch safeguards.
- Owner: founder-maintainer.
- Review Cadence: once, before learner access opens beyond the pilot.
- Status: `draft`.

[The draft page](index.html) is the live [Privacy Policy](../../../deploy/landing/privacy/index.html)
with learner text added. It is kept here because `deploy/landing` is mounted into the public site:
a change there would be published by the next deployment.

## What changed

1. One sentence in "About ESL Pipeline" says that approved learners can use the portal.
2. A new "Learner portal" section covers access, Google, email codes, Telegram, notifications,
   booking and sessions.
3. A new paragraph in "Retention and your choices" covers turning notifications off, disconnecting
   Telegram and what remains after access ends.
4. The contact paragraph says that learners can write directly.
5. The Google Calendar section says that booking also reads busy times from calendars selected for
   conflict checks. The live page says only the selected calendar is used.

No other live text changed. The draft notice, `noindex`, title prefix and empty date are draft-only.

## Where each statement comes from

| Statement                                                 | Source                                                                                                      |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Access by approval; ending access; what remains stored    | [`portal-access.ts`](../../../packages/batch-backend/src/domain/portal-access.ts)                           |
| Data shown in the portal; first Google sign-in            | [`student-portal-store.ts`](../../../packages/batch-backend/src/domain/student-portal-store.ts)             |
| Google scopes; Gmail or Workspace address; no kept tokens | [`student-google-sign-in.ts`](../../../packages/batch-backend/src/infrastructure/student-google-sign-in.ts) |
| Email code through Resend; session length; settings       | [`student-account-routes.ts`](../../../packages/batch-backend/src/transport/student-account-routes.ts)      |
| Telegram sign-in scope                                    | [`student-telegram.ts`](../../../packages/batch-backend/src/infrastructure/student-telegram.ts)             |
| Bot chat identifier; name deleted on confirmation         | [`student-telegram-pairing.ts`](../../../packages/batch-backend/src/transport/student-telegram-pairing.ts)  |
| Unconfirmed name and chat identifier deleted after expiry | [`worker-runner.ts`](../../../packages/batch-backend/src/transport/worker-runner.ts)                        |
| Homework message, stored hash and status, expiry          | [`homework-email.ts`](../../../packages/batch-backend/src/domain/homework-email.ts)                         |
| Booking message, stored hash and status, expiry           | [`portal-notices.ts`](../../../packages/batch-backend/src/application/portal-notices.ts)                    |
| Booking event title, no invitation                        | [`portal-booking.ts`](../../../packages/batch-backend/src/application/portal-booking.ts)                    |
| Calendars read for free times                             | [`portal-availability.ts`](../../../packages/batch-backend/src/application/portal-availability.ts)          |

## Decisions for the operator

- **Audience.** The live policy and [Terms](../../../deploy/landing/terms/index.html) describe a free,
  invite-only alpha for tutors in Russia and Vietnam. The draft keeps that. Confirm it still holds
  when the portal opens, or supply new wording for both pages. The Terms do not mention learners.
- **Age.** The code has no age check, and the draft makes no age claim. The current policy leaves
  guardian permission to tutors. Decide whether that is enough when learners sign in themselves.
- **Retention after access ends.** The approved email, linked Google and Telegram identifiers and
  booking history stay, as do delivery records with a hash of the email or chat identifier. A chat
  identifier is a short number, so its hash can be guessed. The draft says what stays. A deletion promise would need new work first.
- **Calendar guests.** The draft says Google can notify guests when a learner moves or cancels a
  lesson. Update it if the separate decision on invited events changes that.
- **Language.** The policy is English only. The portal opens in Russian and labels the link as English.

## Publishing after approval

1. Copy `index.html` over the live page. Set the date and remove the draft notice, `noindex` and
   title prefix.
2. Apply any Terms change in the same release, then record the approval in
   [legal readiness](../../operations/google-oauth-legal-readiness.md).
3. Deploy with separate authorization. Open the page signed out and follow the link from learner sign-in.
4. Delete this folder.
