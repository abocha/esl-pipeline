# @esl-pipeline/batch-frontend

For UI work start with the [offline sandbox](#local-rehearsal) and [focused checks](#validation). For learner-facing changes check the [private portal](#private-learner-portal) separately from teacher controls.

## Runtime Notes

- The integrated Calm Studio v2 presentation is selected with `VITE_CALM_STUDIO_V2=true`
  at build time. The production Dockerfile defaults to v2 and accepts `false` to build v1.
  Local builds without the flag use v1. The selection is embedded in the built frontend.

Build flags alone do not establish which version is served. Keep both presentations on the same backend permissions, durable actions and recovery path. Start with [UI decisions](../../docs/design/PRODUCT_UI_PREFERENCES.md) and the [client/server boundary](../../docs/backend-frontend/backend-frontend-alignment.md).

## Student workspace

Open the learner’s actions menu → Student settings. The display name and optional aliases
support teacher search, including ChatGPT Tutor. The display name also appears in Schedule
and Business. If another tab saved changes, copy any edits to keep before reloading.
The original name stays searchable and continues to seed Calendar invitations. On Overview, all-time payments are recorded receipts
by currency, separate from credit balance. See [backend rules](../batch-backend/README.md#teacher-names-and-search).

- The workspace timezone is the sole tutor clock for day boundaries, lesson lookup and review. Learner display timezone is independent. Never infer debt, renewal or payment from a credit balance.
- Clear the previous learner's data and ignore late responses on scope changes, including failures, back navigation and sign-out. Keep loading, unavailable and confirmed empty distinct.
- Recheck the active profile head when saving or activating. Keep edits and offer review on conflict. Never replace a stale revision ID with the latest to bypass a conflict. Respect [teacher control of profile changes](../../docs/design/FIRST_PROFILE_ONBOARDING.md).

Learning and transcript-processing details consume the shared aggregate availability contract.
Stored-ready history can require explicit repair; repository failure remains unknown rather than
empty. Repair-required copy never suggests that recent observations restore established history.
Optional response fields permit older API responses during coordinated rollout; repair execution
remains operator-owned. See [the memory runbook](../../docs/operations/student-memory-replay-backfill.md#evidence-availability-and-continuity-esl-38).

## Lesson completion and charge review

Schedule and Business offer manual completion once a lesson starts. A scheduled lesson's saved
planned charge controls its completion cost; No-show costs zero. Legacy lessons with unknown intent
ask for an explicit one-credit or No charge choice before the native lesson entry or completion.
The charge editor writes planned intent for scheduled lessons and the existing recorded-charge
correction for completed outcomes. Payments remain independent of lesson credits.

The v2 assignment action is Add homework before a lesson ends and after it is completed; starting
there leaves the lesson as it is. An ended lesson that is still scheduled offers Complete & add
homework. Homework started before the lesson's end completes the lesson with its planned charge on
the first progress save after that end; the source step and the workflow header say so. These enter
the existing native assignment flow,
where durable session linking owns automatic completion. Native requests carry the reviewed charge
and status. If another writer changes them, the saved link remains available, no credit is consumed,
and a fresh review is required before retry. The request ID/revision recovery path is preserved.

For [billing and Calendar](../../docs/reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md), keep the same request ID and payload when resolving an uncertain payment or adjustment. Check authoritative history before entering a new operation. Surface scheduling conflicts and require explicit override. Never create another Google event to clear uncertainty.

## Assignment Recovery and Confirmation

Follow [canonical state](../../docs/design/CANONICAL_ASSIGNMENT_STATE.md). Back and resume preserve work. Autosave and navigation cannot confirm a step. Flush safe pending writes before confirming. On stale authority keep current edits, block unsafe advancement and recover with the same request ID for the same intent. Protect unsaved edits on exit. A new lesson context must never inherit a different learner's draft.

Use the workbook for AssignmentV1. Keep the selected section across saves. Validate the actual edited object and block preview or publication of invalid changes. Teacher-only rationale must stay out of learner output, including serialized state. Only explicit Share can publish. Reconcile ambiguous outcomes with [the backend](../batch-backend/README.md#share-recovery).

## Assignment editor (Step 4)

Create has one “Generate” action. The backend selects the model. The session URL and prompt
link are saved before dispatch. Refresh in the same tab resumes by the run ID in session storage,
scoped to the package and draft version. The timer uses server elapsed time on resume, and the
long-running message after three minutes requires current server confirmation. Recovery does
not resubmit the generation. While a replacement is running or awaiting a status check, the
previous draft cannot autosave into the new prompt.
An assignment whose current prompt has no attached draft asks the server what is recoverable, so a
refresh or a new tab needs no local record. A running or answered run is rejoined and its result is
attached without another AI call. **History** appears in the top bar of Create once the assignment
has a version, also while a changed context leaves no current draft. It lists numbered earlier
generations and displaced saved drafts. Opening a preview never changes the assignment. Only an explicit choice restores an
editable copy and clears Create confirmation. Changed teaching context requires **Use as basis for
current notes** and may need a fresh prompt package. This does not run generation or share the draft.
Restore uses the displayed session revision and draft version. Pending generation, unsaved edits
and conflicts block replacement. The server decides which versions can be previewed and restored.
Failures state whether nothing was sent or the attempt may be charged, and carry the run reference shown in
Administration → Homework. When the status cannot be read, the action becomes **Check status**,
which rejoins the same run instead of starting another. Generate stops with a request to refresh when
another tab is generating this assignment or has saved a draft that this tab never showed.

## Historical assignment access (ESL-7)

AssignmentV1 is the only editable/executable assignment format. Historical Markdown jobs, drafts,
and prompt-backed sessions open as read-only evidence with original text and produced output links.
Correction, regeneration, preview rendering, retry/recovery, rerun and autosave are unavailable for
these records. The backend rejects legacy processing even when an old client requests it; no
conversion is attempted. See [AssignmentV1 retirement](../../docs/reference/ASSIGNMENT_V1.md).

## Admin prompt control plane

The backend enforces admin access. Compare the active database revision with the shipped asset by exact hash. [Import and activation](../../docs/operations/prompt-gallery-bootstrap.md) are separate. Do not silently repin saved packages. Confirm a global model switch with its scope visible, reread on lost response and distinguish missing usage from zero. Running requests retain the model they started with.

## Private learner portal

Use the [pilot gates](../../docs/operations/learner-pilot.md) and [backend isolation checks](../batch-backend/README.md#student-portal-pilot). Owner/admin grants require a fresh unchecked adult or guardian confirmation each time. Share the address separately. Booking has its own grant. Marking a late request handled changes neither the lesson nor billing. Preserve the separate learner entry without third-party fonts.

The isolated learner shell (`dist/learner.html`) exposes an installable PWA manifest (`/portal.webmanifest`, scoped to `/portal`) and static brand icons without linking them from the teacher `index.html`. No service worker or offline data cache is registered: private learner responses stay `private, no-store`, offline state shows a concise notice without persisting learner data, and reconnecting revalidates access against the server.

The [booking calendar](src/ui/BookingCalendar.tsx) presents supplied times. The teacher preview can use unsaved rules but cannot know live conflicts. A learner must receive server-authorized availability. Keep the calendar timezone aligned with learner Settings.

The booking service must use the same teacher-local :00/:30 grid as the preview (ESL-172).

Schedule keeps the submitted booking request in memory across portal navigation and access
checks while a previously visible lesson still identifies the same learner. No request is
automatically replayed. With no prior lesson, returning requires reviewing the same offered time
again to reuse its key. Reloading the document clears this state. Settings checks pending Telegram
pairing with the server on return. A replacement link invalidates the previous one and delivery
still requires confirmation of the named account.

Notification choices apply across devices. Settings shows each edit immediately and saves only that
field, in order. Portal navigation waits for pending saves. After a session recheck, inspect the
current account before trying an interrupted edit again.

Attachments are visible immediately. On an uncertain add preserve draft, file and `Idempotency-Key` in page memory across dialog close. Reuse them only for an explicit retry. Warn before replacement or navigation. After leaving or signing out, check the list before adding again. Release the [compatible writer](../batch-backend/README.md#private-student-materials) first and keep it available.

## Local rehearsal

- `pnpm sandbox` opens one fictional tutoring business for the whole product, with no backend. The
  tutor starts at `http://127.0.0.1:5175/day` and the learner at `/portal`. Set `SANDBOX_PORT` to
  serve a second checkout beside it.
  - Both roles share one state in this browser's local storage, so a booking, a new material or a
    shared worksheet shows on the other side and survives a reload. A second tab works as well.
  - The round **Sandbox** button switches role, moves time forward, and starts problems: Google
    Calendar does not answer or refuses changes, a reply is lost after the change was stored, or
    the connection is slow. File buttons can
    take a built-in sample, so no file is needed. It also lists every email, calendar change and link that would have
    left the app. **Reset…** starts again with two learners or as a new tutor.
    **Disable learner booking** simulates a workspace with booking turned off. Reload after
    toggling it. Portal access and saved booking permissions stay intact.
  - Google sign-in, consent and Calendar are local pages under `/sandbox/`. Sign-in codes appear in
    the panel. An event moved or deleted in the simulated Calendar reaches the lesson within a minute.
    The account has two lesson calendars, so Business → Calendar & booking can switch between them.
  - Nothing leaves the page: there is no `/api` proxy, the content policy allows only this origin,
    the interface uses system fonts, and other requests, links and pop-ups are stopped and listed. An unknown
    `/api` route answers 404. The sandbox gate stays closed in production builds.
  - Homework runs from an ended lesson to the learner's worksheet. Generation always returns the
    same sample. Learning memory still uses the older fixtures, Telegram stays off, and files over
    400 KB keep only their record.
  - Confirming the first lesson of a new student starts a pretend profile analysis of about twenty
    seconds, with the backend's own states. It survives a reload and leaving the page. No model runs:
    the findings are sentences picked from the transcript. The panel can make it fail.
  - `pnpm --filter @esl-pipeline/batch-frontend sandbox:build [folder]` writes a static copy.
  - Code: `src/dev/offline`. It answers on top of `src/dev/frontend-sandbox-api.ts`. Assignment
    requests go to that adapter first, and only the ones it does not implement are answered here.
- Narrower UI states can use the Vite mock-auth sandbox scenarios:
  - PowerShell:
    ` $env:VITE_BATCH_FRONTEND_SANDBOX='mock-auth'; pnpm --filter @esl-pipeline/batch-frontend dev -- --host 127.0.0.1 --port 5173`
  - POSIX:
    `VITE_BATCH_FRONTEND_SANDBOX=mock-auth pnpm --filter @esl-pipeline/batch-frontend dev -- --host 127.0.0.1 --port 5173`
  - The sandbox is dev-only, marks the UI with `Mock data`, bypasses frontend auth only, and uses
    seeded mock API responses for the assignment builder, Business routes and Student History.
  - Add student accepts a fresh structured starter profile in memory. In the same tab, start a new
    assignment for that student, paste an existing transcript, and confirm the source to review
    Teaching context. Lesson guidance and context confirmation remain in memory; reloading resets
    these students and sessions. This walkthrough does not exercise backend persistence or generation.
  - `http://localhost:5173/?sandboxScenario=assignment-editor&sessionId=session-editor` opens a
    focused current-format editor with fictional material and the real authoring hooks. Saves stay
    in that sandbox instance's memory; reload resets the fixture. This is editor walkthrough
    evidence, not backend persistence, provider or publication evidence.
  - After changing shared-package export paths during local development, rebuild the owning package
    and restart Vite so its resolver picks up the updated exports.
  - Open `http://localhost:5173/students/student-alex/history` for fictional recorded transitions,
    transcript/homework outcomes, reversals and older-page loading. These are preview examples,
    not evidence of production action recording or authorization.
  - Open `http://localhost:5173/business` for a fictional, in-memory Business preview. In v1 it opens
    My Schedule, where status changes and reminder hide/undo affect only that sandbox instance.
  - Open `http://localhost:5173/students/student-alex/materials` for a fictional loaded library.
    Search, add and lesson-link edits work in memory and follow the backend's file, link and lesson
    checks. `/students/student-cora/materials` is empty. Add `?sandboxScenario=materials-errors` to
    rehearse, in order: a failed load; a save that is stored but whose response and next list load
    are lost; a save that gets no answer and is stored only after the next list load; and a save
    followed by a failed refresh. A repeated add from the same dialog does not create a second copy.
    `step-one-slow` shows the loading state. The sandbox does not cover the learner portal
    (use the separate portal preview below), storage or authorization.

For an isolated journey with v2 and mock auth use `/day?sandboxScenario=lesson-workflow`. Transcription, generation and sharing are simulated.

For a local synthetic learner, run `pnpm --filter @esl-pipeline/batch-frontend exec node scripts/portal-preview.mjs`
and open `http://127.0.0.1:5174/portal`. This separate Vite server has no backend proxy. It uses
the real portal routes with a delayed home response, a local worksheet and bot, and a booking
acknowledgement that does not update the calendar. Restart the server to reset pairing and sign-out.
Provider sign-in, billing writes and real delivery are outside this preview.

## Validation

Keep [legal links](../../docs/operations/google-oauth-legal-readiness.md) in separate tabs so recovery survives navigation. Check learner and teacher origins independently. Select [focused evidence](../../docs/reference/TESTING_GUIDELINES.md#choose-the-evidence-route) first. Package commands

```bash
pnpm --filter @esl-pipeline/batch-frontend build
pnpm --filter @esl-pipeline/batch-frontend test
```
