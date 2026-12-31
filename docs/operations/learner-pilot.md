# Learner host: controlled rollout

## Meta

- Audience: operators and maintainers preparing the learner portal.
- Authority Level: operations runbook.
- Last Verified Against: 2026-12-17 v25.15.0 closed-pilot report and isolated ESL-135–138 verification; no pilot settings changed in this pass.
- Owner: founder-maintainer + automation agents.
- Review Cadence: before any learner rollout or routing change.
- Status: `runbook`.

These gates are independent. A merge, a successful test or a working DNS record does not
authorize opening access to real learners or sending messages. No automatic enrollment.

## 1. One synthetic learner; all outbound delivery off

- Use the production deployment runbook and an immutable CI release. Take a
  verified backup first. Migrations 0090 and 0091 introduce authentication state and booking
  intents. Quiesce old workers for 0091: older workers cannot handle a `move_lesson` operation.
- Prepare a dedicated synthetic student in a test workspace. Never select an existing real student
  or import a learner list. Supply the exact normalized test mailbox and synthetic student UUID as
  `STUDENT_PORTAL_PILOT_EMAIL` and `STUDENT_PORTAL_PILOT_STUDENT_ID`. Keep both values identical
  on backend and worker. Do not set the broader rollout switch. Pilot scope applies to session
  reads, grant UI, booking and notice dispatch.
- Set the [learner environment](../reference/env.md#learner-portal), leaving code, booking, Telegram
  and notification flags off. A separate Google **web** client must have the only callback
  `https://learner.eslpipeline.com/api/student/auth/google/callback`. No Calendar credential reuse.
- Check the current learner DNS target before cutover. Ensure certificate issuance is possible
  for the new route; do not switch an existing tunnel to an origin without a valid certificate.
  Use the approved edge bootstrap, validate the Caddy file in both modes, and test the origin with
  the learner Host and TLS SNI. Do not disable certificate verification in a production check.
  Check `/portal`, anonymous `/api/student/home` (401), and teacher, admin, OAuth, MCP, preview and
  arbitrary paths (404). Verify the app and homework hosts still work. The independent Redis
  namespaces use the address Caddy observes; behind Cloudflare, clients can share an edge IP.
  Never trust an arbitrary forwarded header. Keep cache bypass on the learner host.
- Change **only** the learner route when the approved origin is ready. Grant the approved
  synthetic address in Student → Overview → Learner portal. Sign in, open a synthetic material
  from its lesson, navigate back and revoke access in another tab. Confirm that refreshing or
  requesting the file directly now fails, while an independently published worksheet still opens.
  Re-grant and make sure the old session cannot be reused. The old pilot's sessions and test
  worksheet tokens are not migrated.

## 2. Individual access and optional sign-in codes

Only workspace owners and admins grant or revoke. For each new grant, including a re-grant,
the owner or admin must confirm that the learner is an adult or that their parent or guardian
has given permission for portal access. If neither condition can be confirmed, leave access
off. The grant does not send an invitation. If guardian permission is withdrawn, revoke access. Archiving the student does not revoke it. Handle [unlisted links](homework-share-links.md) separately.

Check [server admission](../../packages/batch-backend/src/domain/portal-access.ts) and [PostgreSQL cases](../../packages/batch-backend/tests/portal-access.postgres.test.ts) for rejection, actor provenance and session invalidation.

Migration 0097 adds nullable attestation time and actor ID to the enrollment. The API records
both when it creates the grant, and the actor ID is cleared if that user is deleted. The
attestation stays with the enrollment on revocation. The grant stores neither which condition
applies nor any birth dates or guardian details. Stop old grant-serving API instances before
migrating, then start the new API with the updated grant UI. The new API rejects old requests
that omit the declaration. The release classifies 0097 as runtime-incompatible because old
writers can bypass the declaration, so follow the database recovery procedure for rollback.

Keep the existing pilot scope during rollout. Before widening access, an operator must review
all active legacy grants (`revoked_at IS NULL AND access_attested_at IS NULL` in
`student_portal_enrollments`). For each, establish that access is still approved and confirm
eligibility with the responsible owner or admin. If verified, have them revoke and issue a fresh
attested grant before broad opening. Otherwise revoke access. Re-granting requires the learner to
sign in again, and booking or notification preferences on the old grant do not carry over.

Use a new grant, not an in-place mailbox edit. With explicit test-send approval, enable email
codes using a dedicated Resend key and the verified sender `notifications@eslpipeline.com`.
The same browser needs both the short-lived private cookie and the eight-digit code. One
code per minute and five per hour per grant; five guesses and ten minutes per code.
Unknown addresses receive the same HTTP response. Check expiry, replay and revocation.

Leave homework delivery off until a separate approval for the target mailbox. Turn on the
feature, then opt in from the synthetic learner's Settings. Publishing changed homework should
notify once. An unchanged republication, revoked account, or unverified address must not send.
Resend acceptance is not proof of receipt.

Notices do not survive a long pause. Nothing is queued while the portal or the matching notice
switch is off. A notice queued earlier is dropped after 23 hours without an attempt, and a schedule
notice also once its lesson time has passed or the schedule changed again. Anything newer is still
sent on resume. After a first attempt, email retries have their own 23-hour limit.

## 3. Calendar and Telegram

- Use a separate selected **test lesson calendar**. In Business → Calendar & booking,
  set weekly hours, days off or different hours on a date, and booking rules, then save them once:
  learners cannot book before the first save. The settings apply to all eligible learners.
  In the student's Overview, explicitly allow that learner to book. The workspace clock defines
  civil dates; the learner sees times in their own clock. Candidate booking starts use fixed
  30-minute increments anchored to local civil `:00`/`:30` in the workspace timezone, independent of
  lesson length and gap, and each lesson must fit fully within the open window (for example,
  `16:10–21:00` with a 50-minute lesson offers `16:30` through `20:00`). The configured gap applies
  around actual busy events and pending reservations rather than shifting the empty grid. For a
  date, **Closed** replaces the weekly hours with none and **Different hours** replaces them with
  the entered open windows; removing the date brings the weekly hours back. A window crossing an
  ambiguous DST transition is skipped.
- Add other readable calendars under the same settings only if their busy times should block slots.
  The lesson calendar is always checked and is the only place ESL writes. The connected Google
  account must be able to list events on each selected source; a free/busy-only ACL is insufficient
  without another scope. An incomplete read means unknown availability, not an empty calendar.
  Cancellation of an existing eligible lesson does not need these reads. Changing the writable
  calendar requires reviewing saved conflict selections. Use test calendars only for the closed pilot.
- A request key, a connection lock and pending reservations serialize learner claims. Keep the
  pilot closed. For teacher setup, check [overlap warnings](../reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md#credit-replay-and-private-booking). Use **Schedule anyway** only after explicit review. A changed conflict requires fresh confirmation. This leaves the learner booking intact. Check later occurrences of a new weekly series too.
  Google remains an external calendar: its event insertion is not atomic with a free/busy query.
  Check availability at acceptance and again before the write. Unconfirmed work is shown as pending;
  do not create another event to repair a lost response. Reconcile using the operation ID, provider
  event ID and Calendar review UI. A move patches one exact occurrence using its saved ETag; never
  cancel the original first. An external change can require teacher review.
- If Calendar recovery returns an event without a matching scheduled lesson, the booking stays in
  review (`booking_confirmation_unavailable`) and no confirmation is queued. Check the event and
  the lesson together before acting. An attempted write can still reserve the original time
  during review. A retry checks the provider first and can insert again if the event is missing.
- Default self-service cutoff is 12 hours, inclusive. Inside the cutoff, an unchanged lesson and a
  pending teacher request are saved. The teacher arranges the change, uses Schedule/Billing to
  make any separate decision, then marks the request handled. The teacher gets no message: open
  requests, and bookings the calendar refused, are listed under Learner requests in Your day. The
  teacher can dismiss a refused request only when no Calendar write was attempted
  (`write_attempted_at` is empty); anything else stays there for Check again. Neither a late request nor a
  recommendation deducts a credit. The booking flow never writes the billing ledger.
- Configure a **separate** learner bot in [BotFather](https://core.telegram.org/bots/telegram-login)
  for `https://learner.eslpipeline.com` and `https://learner.eslpipeline.com/api/student/auth/telegram/callback`.
  Keep the operations bot untouched. Verify OIDC with a test account first. Check that signed
  nonce, subject and audience match. A verified learner links an identity before Telegram login.
  Connect direct messages separately using [Telegram notification pairing](#telegram-notification-pairing-0093).
  An OIDC subject is not a bot chat ID.
- [Learner notices](#learner-notices-0100) cover homework, schedule changes, recorded payments and
  lesson reminders. Bot sends are not idempotent: persist an attempt before sending and do not retry
  or fall back after an uncertain response. No live bots, Calendar writes or deliveries are tested
  by CI. Retiring the external legacy bot is separate work.

## Telegram OAuth consent diagnosis (v25.16.0)

In the closed pilot, Telegram sign-in and linking succeeded. Four attempts to grant bot
access returned `learner_telegram_callback` with `mode=messages` and
`stage=bot_scope_missing`: the provider explicitly returned scopes without bot access.
The replacement uses the bot chat, not another login. Share only diagnostic mode and stage,
not callback URLs, cookies, codes, tokens, or provider responses.

Migration 0092 adds policy and consent fences; do not switch to an old worker that would ignore
the selected calendars. Preflight rejects duplicate learner feature keys before loading settings,
without printing any values.

## 4. Before opening access beyond the pilot

Each item needs its own evidence or approval. None is implied by a merge or a passing test.

1. The [publication checklist](google-oauth-legal-readiness.md#publication-checklist) for the
   Privacy Policy and Terms is complete, including the check of the adult-or-guardian-permission
   declaration on the released commit. The live policy opens from the learner sign-in screen.
2. The API and every worker run the release with notice expiry **before** any notice switch is
   turned on. An older worker still sends old notices.
3. With notices off, count waiting rows by age. Expect old ones to expire on the first check after
   delivery resumes, and look into any unexpected recent ones before turning a switch on:

   ```sql
   SELECT 'homework' AS queue, count(*), min(due_at) FROM homework_email_outbox WHERE status='pending'
   UNION ALL
   SELECT kind, count(*), min(due_at) FROM learner_notices WHERE status='pending' GROUP BY kind;
   ```

4. Find out which address Caddy sees as `remote_host` for the learner host. Sign-in allows 30
   requests a minute and 10 in five seconds per address; codes allow 12 and 5. If a proxy makes
   learners share one address, they share these limits. Resolve this before inviting a group.
   Telegram status checks have a separate limit of 240 a minute, about 12 learners waiting at once.
5. Two test learners pair Telegram from the same network while a third signs in with Google.
6. Homework delivery, schedule notices, payment notices and lesson reminders are turned on one at a
   time, each after a test send.

## Stop / roll back

Disable the outbound flags first, then disable booking. Check pending Calendar operations before
changing worker versions. Revoke the pilot enrollment, stop the learner listener and restore only
the recorded learner DNS target if still healthy. Do not reverse additive migrations by hand,
re-expose an old session or downgrade a worker across unreviewed booking intents. Keep teacher
login, Calendar OAuth, existing published links and the operations bot independent.

## Learner notices (0100)

Each kind has its own server switch and its own learner choice in Settings. New choices start off,
and the migration keeps the homework and schedule choices made before it. Nothing recorded before a
learner opts in is announced.

| Notice                              | Switch                             | When                                            |
| ----------------------------------- | ---------------------------------- | ----------------------------------------------- |
| Homework published                  | `STUDENT_HOMEWORK_EMAIL_ENABLED`   | On publication                                  |
| Lesson added, moved or canceled     | `STUDENT_BOOKING_NOTICES_ENABLED`  | Two minutes after the lesson list shows it      |
| Payment recorded                    | `STUDENT_PAYMENT_NOTICES_ENABLED`  | When the teacher records it; no amount included |
| Lesson in a day, optionally an hour | `STUDENT_LESSON_REMINDERS_ENABLED` | 22–24 hours ahead; 45–60 minutes ahead          |

- **Place.** One by default: the connected bot, otherwise the verified email. With the bot connected,
  the learner can choose email, or both. The choice applies to every kind. With both, each place has
  its own row, and an unknown bot result never causes an extra email. Disconnecting the bot or
  revoking access clears the choice.
- **Schedule changes** include changes made by the teacher in ESL or Google. A new or moved weekly
  series is one notice, and several series saved together join it. Routine extension is not announced.
- **Google invitations.** Google may write to an invited guest itself, and ESL neither controls nor
  sees that. ESL skips its schedule notice only when the learner's own verified email is a guest of
  every changed lesson. Another guest does not count, an unread guest list does not count, and a
  learner who chose both places still gets the ESL notice. Someone who edits an event in Google can
  choose not to notify guests; then that learner hears from neither.
- **Reminders** are read from the current schedule when due, so a move leaves no old reminder. They
  need a connected calendar synced within the last hour, no open series problem and no unread Google
  change to that series. A worker that was down past the window skips them. A learner told about the lesson time in the last hours before the window gets no day-ahead
  reminder.

Roll out in this order:

1. Turn off every notice switch and wait for pending rows to settle. Rows still pending in
   `portal_booking_notices` are not carried over and are not sent.
2. Stop old workers, apply 0100, then start the new API and workers. An old worker ignores the place
   a learner chose and could send twice.
3. Before enabling reminders for a learner, turn off that learner's reminders in the external legacy
   bot. Otherwise the same lesson is announced twice.
4. Publish the approved [privacy wording](google-oauth-legal-readiness.md#approved-learner-notices-0100-0102)
   before enabling payment notices, reminders or two places.
5. Turn on one switch at a time after a test send.

## Telegram notification pairing (0093)

Telegram sign-in is unchanged. A verified learner with Telegram sign-in linked can
request a single-use Start link. Starting the bot records the responding private Telegram
chat as a pending destination, without enabling notifications. The same signed-in browser
session must confirm the displayed account before it receives learner content. The bot
only returns a generic prompt to finish in the portal. A new link replaces the old one;
links expire after ten minutes. Disconnecting invalidates pending links. The batch worker removes
expired links within about 30 seconds, including the name and chat identifier of an account that
was never confirmed. While no worker runs, they stay until it restarts or another cleanup runs.

Deploy the code and verify the closed learner pilot before configuring inbound Telegram.
Set both `STUDENT_TELEGRAM_BOT_USERNAME` (verified against Bot API getMe by the operator)
and `STUDENT_TELEGRAM_WEBHOOK_SECRET` (generate a dedicated random secret; never use the
bot token). Register `https://learner.eslpipeline.com/api/student/telegram/webhook` with
Telegram Bot API setWebhook using the same secret_token and allowed_updates set to message.
Do not drop pending updates or replace a webhook shared with a different service; inspect
getWebhookInfo first. Without both pairing settings, the portal does not offer new pairing; existing
consents and Telegram login are not removed. Verify an unauthenticated POST receives 404,
then use only the synthetic pilot account to start the bot and confirm the named account.
Never put the bot token, webhook secret, or the Start link in logs or issue comments.
