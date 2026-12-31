# Public legal pages and Google OAuth readiness

## Meta

- Audience: maintainer and production OAuth operator.
- Authority Level: publication handoff and implementation reference.
- Last Verified Against: 2026-10-20 approved alpha copy and current implementation.
- Owner: founder-maintainer.
- Review Cadence: on changes to public disclosures, Google data use or OAuth requirements.
- Status: `active`.

## Approved publication state

The maintainer approved the [Privacy Policy](../../deploy/landing/privacy/index.html) and
[Terms of Service](../../deploy/landing/terms/index.html) for the small free, invite-only alpha,
originally dated 20 October 2026. Both deployment files now carry **29 December 2026** as their effective date.

[ABO-58](https://linear.app/abocha/issue/ABO-58) remains the legal/product decision record.
The bounded PR/CI execution record is [ESL-65](https://linear.app/abocha/issue/ESL-65).

On 29 December 2026 the maintainer approved the exact learner revisions in the linked deployment sources. Verify the served revision separately. Text approval establishes neither deployment nor Google approval nor permission to expand access.

## Publication checklist

For any revision, compare disclosures against [the implementation evidence](#where-each-statement-comes-from), obtain exact wording approval and check matching effective dates, no draft markers or noindex, and hosted CI. Deploy only under separate authorization. Signed out, check the actual public pages and links from learner sign-in. Verify grant enforcement on the released version before the [separate pilot gates](learner-pilot.md#4-before-opening-access-beyond-the-pilot).

## Draft: learner notices (0100–0102)

**Not approved and not published.** The live policy describes homework and booking notices sent to one
place. Recorded payments, lesson reminders, a second place and detailed notices need this wording
approved first, with a new effective date. Proposed replacement for the first paragraph under Notifications:

> Homework, schedule, payment and reminder notifications are optional where offered. We send them to your
> confirmed email through Resend or to your connected Telegram bot, according to your delivery settings.
> You can choose both. The provider receives the destination and the message.
>
> Standard notices identify the event and link to your portal. If you enable Detailed notifications, your
> selected channels may receive dates, times and durations in schedule notices, the published homework
> title and existing icon with the completed lesson date and signed-in portal link in homework notices,
> and payment amounts, currencies and lesson balances. The balance reflects the time the notice was
> prepared. Notices use the notification language and time zone saved to your account. If you have not
> selected a time zone, notices label any dates and times in UTC. We do not include separately stored
> names, homework text, private notes or transcripts.
>
> If a lesson in Google Calendar has invited guests, we keep a hash of their email addresses so that we
> do not repeat a message Google sends to the learner. Google Calendar invitations are sent by Google
> and are not controlled by these settings.

Under Retention and your choices, add:

> Turning off Detailed notifications stops pending detailed deliveries. Messages already sent may still
> be available through your provider.

## Public URLs and hosting

| Purpose              | Production URL                                             |
| -------------------- | ---------------------------------------------------------- |
| OAuth homepage       | `https://eslpipeline.com/`                                 |
| Privacy Policy       | `https://eslpipeline.com/privacy/`                         |
| Terms of Service     | `https://eslpipeline.com/terms/`                           |
| Server-side callback | `https://app.eslpipeline.com/api/google/calendar/callback` |

The existing [Caddy site](../../deploy/caddy/Caddyfile) serves `deploy/landing` as static files
through the read-only [production Compose mount](../../docker-compose.prod.yml). Directory indexes
provide both legal URLs without authentication or JavaScript. Keep trailing slashes consistent in
branding and application links. No routing or hosting configuration changes are needed.

The public landing footer, sign-in screen, authentication dialog and workspace rail link to both
pages. App legal links open another tab to preserve assignment work. The Calendar connection screen
explains background sync, invitation sharing, OpenAI processing, optional ChatGPT context sharing,
and Disconnect behavior before the user proceeds to Google consent. See
[public landing operations](public-landing-page.md).

## Approved alpha boundaries

- ESL Pipeline is an independent unregistered project operated by an individual, using the public
  brand and `hello@eslpipeline.com`. No company, address or governing jurisdiction is invented.
- The original cohort plan was 3–5 tutors in Russia and Vietnam, without EU targeting. Confirm actual participation separately. The free alpha remains invite-only for participating tutors and individually approved learners.
- Tutors authorize submitted learner data and recordings and obtain necessary student/guardian
  permissions. ESL remains responsible for its own processing and safeguards.
- Tutors retain material rights and permit only the processing/sharing needed to operate the
  service. Tutors review AI output. Payment records do not collect money or create a subscription.
- Production source-audio cleanup is enabled, as confirmed by the maintainer. Eligibility and
  deletion timing vary; no universal deadline is promised. Transcripts/history have separate
  retention. The code's disabled default is not a statement about deployed operation.
- [Disconnect](../../packages/batch-backend/src/application/google-calendar-connection.ts) stops
  local scheduling/sync, retaining credentials and history. Google Account revocation is separate.

## Google data and external AI

[Calendar sync](../../packages/batch-backend/src/application/calendar-sync.ts) projects event titles
and timing into lesson records. The [memory repository](../../packages/batch-backend/src/domain/lesson-memory-repository.ts)
attaches completed lesson timing and internal associations and uses chronology for retrieval.

- Assignment prompts and ordinary incremental memory requests contain selected learning evidence;
  selection/order can depend on Calendar-derived timing.
- [Memory rebuilds](../../packages/batch-backend/src/application/student-memory-snapshot-prompt.ts)
  serialize whole lesson-memory records, including `sourceLessonStartedAt` and `sourceLessonId`.
  [Profile refreshes](../../packages/batch-backend/src/application/profile-draft-refresh.ts) can
  serialize the same fields in the memory overview. These can reach
  [OpenAI API](../../packages/batch-backend/src/application/generation-providers.ts).
- Separately authorized ChatGPT connections receive
  [selected learner context](../../packages/batch-backend/src/application/mcp-teaching-context.ts).
  The projection excludes raw Calendar events and Google credentials; it uses generated lesson
  titles/dates, with chronology-dependent selection. Do not claim that no Google-derived data leaves.

The public policy and in-product disclosure now name these uses. Google's Limited Use commitment
is preserved, including derived data and restrictions on training generalized models. The copy
makes no provider guarantee and does not claim control over individual ChatGPT training settings.
Maintainer approval resolves the requested legal-copy publication gate; this is not a certification
of downstream account settings, zero retention or general legal compliance. Do not turn unverified
provider assumptions into additional speculative implementation gates.

## Exact OAuth scopes

[`GOOGLE_CALENDAR_SCOPES`](../../packages/batch-backend/src/infrastructure/google-oauth-client.ts)
requests exactly:

| Scope                                                            | Purpose and minimum-access rationale                                                                                                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `openid`                                                         | Verify the Google identity for the Calendar grant; not ESL login.                                                                                                                                                                    |
| `email`                                                          | Verify/display the connected account; `profile` is not requested.                                                                                                                                                                    |
| `https://www.googleapis.com/auth/calendar.calendarlist.readonly` | Select an existing writable subscribed calendar, without Calendar-list write permission.                                                                                                                                             |
| `https://www.googleapis.com/auth/calendar.events`                | Read/sync and create lesson events/series and optional invitations. Read-only/free-busy cannot create events; `events.owned` excludes supported writer calendars; `app.created` would change the existing-calendar product boundary. |

The broad event grant and the app's selected-calendar use are distinct. No scope change is made.
OAuth requests offline access, explicit consent, PKCE S256, state and nonce; exchange verifies actual
scopes and identity. External Testing refresh tokens for this set expire after seven days.

Sources: [Calendar scope reference](https://developers.google.com/workspace/calendar/api/auth),
[token expiry](https://developers.google.com/identity/protocols/oauth2#expiration),
[Google User Data Policy](https://developers.google.com/terms/api-services-user-data-policy),
[Workspace policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy).

## Before clicking Publish in Google Auth Platform

1. After merge/release, separately authorize deployment of the approved legal files and frontend.
   Verify anonymous HTTPS 200 and readable content at the homepage and both legal URLs, including
   links, the effective date and contextual AI disclosure. This task does not deploy.
2. In the dedicated `esl-pipeline-production` project, use the public landing as homepage and enter
   the exact legal URLs above. Check brand identity/logo, monitored support/developer contacts and
   verified ownership of the authorized domain `eslpipeline.com`. ABO-58 reports Calendar API and
   the requested scopes enabled/added by the maintainer; verify rather than recreate them.
3. Confirm the Web client callback matches the table and the configured app origin. Securely hand
   production credentials to the separately authorized Calendar rollout; never put them in the PR.
4. Complete the Branding verification shown by the Console, then publish the approved brand.
   Branding publication, External audience's **In production** status and scope verification are
   separate actions. Do not assume a Publish button completes all three.
5. Choose the appropriate alpha audience path. Testing requires listed test users and has the
   seven-day refresh limitation. A few personally known users can qualify for Google's personal-use
   verification exception; 3–5 tutors alone do not establish that exception. For broader external
   use, complete sensitive-scope verification with scope justifications and an English demo of
   consent and Calendar/AI features as requested by the Verification Center.

See [branding requirements](https://support.google.com/cloud/answer/15549049),
[verification and exceptions](https://developers.google.com/identity/protocols/oauth2/production-readiness/sensitive-scope-verification),
[audience settings](https://support.google.com/cloud/answer/15549945), and
[production project policy](https://developers.google.com/identity/protocols/oauth2/production-readiness/policy-compliance).
[ABO-56](https://linear.app/abocha/issue/ABO-56) and the
[Calendar cutover runbook](google-calendar-cutover.md) retain the separately authorized deployment
and production activation boundary.

## Focused validation

The publication revision passed frontend typecheck/build and the existing AuthDialog,
CalmStudioShell and CalendarSchedulingPanel suites (18 tests across three files). Explicit-path
formatting, PR-mode documentation/link checking and `git diff --check` passed. Anonymous local
Caddy GET/HEAD checks confirmed the served legal copy, effective date, canonical URLs, internal
links and stylesheet, with no draft notice, `noindex` or session requirement. Existing warning-only
Vite configuration/chunk-size, Calendar effect-dependency and documentation-age findings remain.
Hosted PR CI remains the required merge gate; local evidence does not establish live deployment.

## Where each statement comes from

| Statement                                                  | Source                                                                                                   |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Access by approval; ending access; what remains; code hash | [`portal-access.ts`](../../packages/batch-backend/src/domain/portal-access.ts)                           |
| Data shown in the portal; first Google sign-in             | [`student-portal-store.ts`](../../packages/batch-backend/src/domain/student-portal-store.ts)             |
| Google scopes; Gmail or Workspace address; no kept tokens  | [`student-google-sign-in.ts`](../../packages/batch-backend/src/infrastructure/student-google-sign-in.ts) |
| Email code through Resend; session length; settings        | [`student-account-routes.ts`](../../packages/batch-backend/src/transport/student-account-routes.ts)      |
| Telegram linking and disconnecting                         | [`student-telegram-routes.ts`](../../packages/batch-backend/src/transport/student-telegram-routes.ts)    |
| Bot chat identifier; name deleted on confirmation          | [`student-telegram-pairing.ts`](../../packages/batch-backend/src/transport/student-telegram-pairing.ts)  |
| Unconfirmed name and chat identifier deleted after expiry  | [`worker-runner.ts`](../../packages/batch-backend/src/transport/worker-runner.ts)                        |
| Homework message, stored hash and status                   | [`homework-email.ts`](../../packages/batch-backend/src/domain/homework-email.ts)                         |
| Schedule, payment and reminder messages; hash and status   | [`portal-notices.ts`](../../packages/batch-backend/src/application/portal-notices.ts)                    |
| Booking event title, no invitation                         | [`portal-booking.ts`](../../packages/batch-backend/src/application/portal-booking.ts)                    |
| Calendars read for free times                              | [`portal-availability.ts`](../../packages/batch-backend/src/application/portal-availability.ts)          |

Revocation ends access. It does not establish a deletion deadline for enrollment emails, Google/Telegram links, booking requests or delivery evidence. What retention period should apply? Treat hashes of short identifiers as potentially identifiable. Recheck guest notifications if invited-event policy changes. The operator's offline browser and PostgreSQL proof at `02109b0a` covered the declaration and preserved legacy grants only.
