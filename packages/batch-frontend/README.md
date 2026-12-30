# @esl-pipeline/batch-frontend

Learning and transcript-processing details consume the shared aggregate availability contract.
Stored-ready history can require explicit repair; repository failure remains unknown rather than
empty. Repair-required copy never suggests that recent observations restore established history.
Optional response fields permit older API responses during coordinated rollout; repair execution
remains operator-owned. See [the memory runbook](../../docs/operations/student-memory-replay-backfill.md#evidence-availability-and-continuity-esl-38).

## Meta

- Audience: maintainers and implementing agents.
- Authority Level: package entrypoint and operational usage guide.
- Last Verified Against: 2026-12-17 learner controls, private booking UI and edge routing (ESL-129).
- Owner: batch-frontend maintainers + automation agents.
- Review Cadence: monthly or after major UI/workflow changes.
- Status: `active`.

React + Vite UI for `@esl-pipeline/batch-backend`.

## Role

This package is the operator-facing frontend for:

- authenticated assignment flow
- recording/transcript/prompt/draft/publish workflow
- student-area directory, overview, learning, history, and schedule/billing views
- student Learning page memory health support details for founder/operator diagnosis
- student Learning page profile-draft change review after approved candidate refresh
- student and business schedule follow-up actions that open lesson-linked assignment context;
  backend session linking completes eligible elapsed lessons and consumes credit
- capability-gated job actions

Canonical behavior and current status live in:

- [`docs/backend-frontend/backend-frontend-alignment.md`](../../docs/backend-frontend/backend-frontend-alignment.md)
- [`docs/PIPELINE_INTEGRATION_VISION.md`](../../docs/PIPELINE_INTEGRATION_VISION.md)

## Runtime Notes

- The integrated Calm Studio v2 presentation is selected with `VITE_CALM_STUDIO_V2=true`
  at build time. The production Dockerfile defaults to v2 and accepts `false` to build v1.
  Local builds without the flag use v1. The selection is embedded in the built frontend.
  V2 uses the authenticated application and real API controllers, with `/` for assignments,
  `/assignments/new` for native authoring, `/day` for the agenda, and separate student
  `/schedule` and `/billing` routes. Existing assignment deep links remain valid. The old
  student `/schedule-billing` URL redirects to Schedule in v2.
- In v2, **Your day** and **Business** answer different questions. Your day is teaching: the agenda,
  Schedule lesson, unfinished lesson follow-ups and Continue working. Business is running the
  practice, in three tabs: `/business/overview` (the month's payments and lessons, students to
  contact, recent payments), `/business/calendar` (the Google connection, its issues and learner
  booking) and `/business/settings` (currency, time zone and lesson defaults). The agenda exists
  only in Your day. `/business/schedule`, `/business/stats` and the Google return address
  `/calendar/connection-result` redirect to their new places. V1 keeps My Schedule, My Stats and
  Settings.
- Schedule and Billing retain one mounted controller and Calendar panel across the sibling
  routes, including independent lesson cursors, form drafts, operation recovery and mutation
  guards. Google remains authoritative for timing and recurrence. In v2 the connection, consent text
  and booking rules live on **Business → Calendar & booking**. The student's Schedule shows the
  connection state with a link there; Your day shows it only when the tutor has to act. Upcoming linked lessons offer **Reschedule in Google** and
  **Cancel lesson**. A cancellation is pending until Calendar confirms it. **Review calendar issues**
  opens Calendar & booking, which lists what needs a decision. **Past issues** shows historical differences and
  lets the tutor open the lesson or keep its existing ESL record.
- In v2, `src/ui/lessons/` owns how a lesson looks and what a tutor can do with it. **Schedule lesson**
  opens the same drawer from Your day (student first) and from the student's Schedule. It starts with
  one lesson and no preset time, saves a changed student email with the same button, and ends with
  **Open lesson**. The lesson drawer holds homework, outcome, notes, charge and calendar actions. The
  lesson stays in the assignment header, and **Continue working** names it. Only a completed lesson
  is shown as charged.
- Scheduled legacy lessons can be hidden from the student’s Schedule list and new-assignment
  suggestions in the current browser. **Show hidden legacy lessons** lets the tutor review and restore
  them. Hiding a lesson follow-up also removes that lesson from new-assignment suggestions until undone.
- Student and Business schedules show the published assignment title for a Calendar lesson when one
  is available. Lessons without a readable published assignment keep their existing title.
- Your day and both schedules open drafts by session and publishing work by job. API 13.3
  identifies the session that owns an interrupted Share. **Resume publishing** opens that
  session so the editor can replay the existing request ID. A failed original Share opens its
  job for review. Retry eligibility stays with the publication workflow. A clearly cancelled
  Share offers new homework again; an uncertain one stays under review. The cancelled assignment
  still owns its source, so new homework needs a different one. Reminders outside the
  loaded calendar check the exact lesson on demand. Roll out the backend first for these states.
  While a lesson is publishing, an open schedule re-reads that lesson every five seconds until its
  homework is ready or has failed.
- The v2 assignment list loads active work, completed history and jobs in pages. Filters and
  search apply to loaded work and stay in the URL; older work remains available through Load
  older assignments. Exact session/job links open the full native editor and publication
  workflow. A succeeded job without a handout URL is not presented as published.
- Use the [switch plan](../../docs/plans/calm-studio-v2-switch.md) for current acceptance and
  coordinated backend/frontend requirements. Mock-auth browser checks establish presentation
  and interaction evidence only; they do not establish persistence or provider execution.

- All tutor-facing clocks use the authenticated workspace Business timezone through
  `WorkspaceTimezoneProvider`. The authenticated scope remounts when the user changes; settings
  load before clock-bearing routes render, with Retry and Logout when unavailable. A successful
  settings save updates the shared clock and reloads calendar-day surfaces. Device/server clocks
  never supply a temporary default. Instants remain UTC in transport; elapsed durations and quota
  windows retain their semantics, and payment dates remain plain dates.
- Business Settings labels the native selector Tutor timezone, with city/region and current UTC
  offset. Supported saved aliases remain represented exactly; equivalent options are deduplicated.
  Locally detected device time only marks its matching choice and never changes saved settings.
  The scope explanation stays behind the keyboard-, hover- and touch-accessible information icon.

- Browser startup configures Zod in `jitless` mode before application schemas load, avoiding
  eval probes under CSP. HTML keeps the resource policy; Vite and frontend nginx supply
  `frame-ancestors 'none'` and `X-Frame-Options: DENY` as response headers. nginx also sends
  `X-Content-Type-Options: nosniff` on the SPA entry response, including fallback routes.
- API traffic goes through `src/utils/api.ts` and `@esl-pipeline/contracts`.
- Base URL resolution uses runtime override first, then Vite env, then `/api`.
- The app assumes the extended backend API is enabled.
- Cache-hit uploads can reuse transcription artifacts without moving another student's recording;
  the returned recording/transcript IDs remain owned by the selected student.
- Lesson source entry supports either a supported recording upload or a tutor-pasted existing transcript. Pasted
  transcripts are persisted through `POST /recordings/transcript-source`, retain explicit
  `manual_transcript`/`manual` provenance, and never enqueue speech-to-text work. Ordinary uploads
  accept the backend's probed direct-audio policy (MP3, PCM16 WAV, AAC/M4A, Ogg/Opus, and
  WebM/Opus). MP4/AAC, MOV/AAC, and WebM/Opus video are convenience inputs only: the backend
  stream-copies and retains their single audio stream without transcoding.
- The browser rejects files larger than 2 GiB before making a request; backend byte, temp-capacity,
  media-integrity, and 100-minute checks remain authoritative. Lesson source shows cancellable upload
  progress, then a single **Preparing transcript** panel through checking, queueing, transcription
  and automatic retries. The editor and any required speaker choices take its place when ready. Normal tutors cannot retry
  successful STT; terminal recovery is a new or replacement recording upload. A provider-account
  terminal state instead tells the tutor to contact the service operator because replacing the recording
  will not help.
- A same-workspace transcript-cache hit owns independent recording/transcript lineage, creates no
  transcription run, retains no audio, and opens the transcript editor with `audioLifecycle=not_retained` and no
  audio control.
- An uploaded recording can be replaced in place while its assignment remains unfinished. The
  replacement retains the assignment session and scheduled lesson link; confirming the new Source
  supersedes the old lesson-memory lineage before later assignment generation can continue. On
  resume, replacement remains available for an eligible unfinished session; opening it counts as a
  user edit, while passive rehydration does not persist assignment-session changes.
- The authenticated Calm Studio shell uses a persistent workspace rail and a focused five-step
  assignment flow: Student, Lesson source, Teaching context, Create, and Review & share. Back and
  completed-step navigation are user-owned and keep the current assignment state instead of
  redirecting as readiness updates. Step 2 keeps the prepared source visible and asks which of two
  anonymous speakers is the tutor; unusual speaker counts retain explicit role pickers. Step 3
  starts with material choice, optional lesson guidance and a compact learner reference. Step 4 centers generation when empty.
  Step 5 requires a current preview before Share, keeps queued/running publication distinct from a
  succeeded handout with a URL, and offers Start another assignment only after that handout exists.
  Advanced rerun and republish actions appear only for a succeeded handout with a URL; technical
  settings are nested there, while provenance and diagnostics live under Support details.
- In Calm Studio v2, opening `/assignments/new` directly keeps the Resume/New choice.
  **Start assignment** in the list opens `/assignments/new?intent=new` at the learner picker.
  Student links preselect a known learner. Lesson links require the exact learner and lesson to
  match before showing the time in the tutor's workspace, status and completion consequences.
  A lesson link opens at Lesson source with the student already chosen. Opening a link never
  confirms a new assignment. Choosing a recording or transcript rechecks the lesson, runs the
  existing charge review when needed, and starts the assignment. **Back** returns to the page
  that opened the lesson link, and the Student step opens the learner picker. A lesson that already
  has an assignment links to it instead.
  Saved session and job links take precedence over new-work hints. A confirmed start replaces the
  entry link with its session link, so a refresh reopens the saved work. If the response is lost,
  choosing a source again repeats the same request, and leaving asks first because the work may be saved.
- Step 1 shows four recent assignment lineages initially. Reruns are collapsed only when an existing
  `sourceJobId` relationship proves the lineage, while every exact version remains selectable.
  Older lineages are revealed progressively through the existing job and assignment-session APIs;
  this is a short recovery/reference surface, not a searchable assignment archive.
- The Business area uses flat day-grouped lesson rows and bounded unfinished follow-up, with
  booking/credit suggestions and recent payments behind disclosures. Stats focuses on recorded
  payments and taught lessons/hours; default-rate monetary estimates are not displayed. Student
  routes retain their existing content designs.
- Monthly recorded payments include archived students' non-voided history in the selected
  currency, with other currencies reported separately. Lesson/workload facts and the recent-payment
  list remain scoped to non-archived students. Business top-up drafts offer a discussion based on
  credit balance; they do not assert debt or renewal.
- Student pages show scheduling/payment facts and review actions without profile-coverage,
  reminder-total, recent-memory-total, or open-thread metric cards. Candidate review counts sit
  beside the relevant controls; snapshot source counts and technical memory diagnostics remain
  under Memory support details. Candidate confidence labels are not displayed to tutors.
- Schedule & Billing puts Today, Recent lessons and Upcoming before collapsed schedule/defaults/package
  controls and payment entry. Workspace Business timezone defines the day. Recent starts with ten
  rows and Upcoming with three occurrences, including clearly labeled cancellations; the independent
  next scheduled session card remains. Each list loads ten more with separate loading/retry state.
  Failed pages retain rows; student changes reset state, and refresh/mutations invalidate old pages.
  Refresh obtains a new local-day boundary. Assignment suggestions use Today plus Recent, and an
  exact authorized lesson read preserves linked context outside those windows. Occurrences do not
  establish an authoritative usual weekly schedule, so no recurrence summary is inferred.
  Low-credit and payment-follow-up drafts report the balance and offer an optional top-up
  discussion; zero or negative credits do not establish debt or a decision to buy another package.
- History uses one student-authorized activity feed with server-side category/date filters and
  older-page loading. Recorded transitions, retained outcomes and incomplete earlier records are
  distinguished; practical facts and owner links lead, with technical evidence under Details.
  Workspace timezone controls activity date display; calendar-only payment dates stay unchanged. The URL
  preserves category/date filters, while failed refreshes retain the last loaded page. A learner
  switch cannot retain another learner's data. Recording coverage is not inferred from schema
  installation, and historical transcript finishes do not imply current no-homework completion.
- Student availability distinguishes absent memory, repair-required history and repository failure.
  Failed initial Learning loads show an unavailable state with Retry; they do not present an empty
  editable profile or zero-candidate summary. History retains successful sources and previous
  entries on retry failure, names unavailable sources, and separates genuine empty results from
  incomplete history and filters with no matches. These states never initiate memory repair.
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
  - Sandbox scenarios are allow-listed through `sandboxScenario`; unknown values use the default:
    - With `VITE_CALM_STUDIO_V2=true`, open `/day?sandboxScenario=lesson-workflow` to walk one
      fictional teaching week: Schedule lesson, the lesson, its assignment from source to Review &
      share, a correction, and back to the same lesson and day. The editor, review and student page
      are the real components. Transcription, generation and sharing are simulated: assignments come
      from a few prewritten texts chosen by lesson title (authentic text is used as pasted), audio is
      absent and Support details are not implemented. No model, email, Google or backend is called.
      The student link opens only in the same browser, which keeps the last 12 pages in local
      storage; other changes stay in memory and a reload resets them.
      Add `&loseStart=1` to save the first lesson start but lose its response.
      Add `&startElsewhere=1` to have another tab start the lesson just before this tab's request
      (the backend's `assignment_lesson_already_active` 409), or `&startElsewhere=shown` to have it
      start one second after this tab reads the lesson.
    - With `VITE_CALM_STUDIO_V2=true`, open `/students/student-alex/overview?sandboxScenario=profile-review`
      for a learner with eight long goals. Learning has a waiting draft that changes eight of nine
      profile fields. Review, edit, save, activate and restore work in memory; a reload resets them.
      Undo under Automatic updates makes the draft outdated. No model or backend is called.
    - With `VITE_CALM_STUDIO_V2=true`, open `/business/calendar?sandboxScenario=calendar-setup` to
      connect a fictional account, choose a calendar and save booking hours, then schedule a lesson
      from Your day or a student's Schedule. The Connect action returns to the local preview and
      lesson outcomes are simulated. Add `&calendarIssues=1` to `calendar-setup` or
      `lesson-workflow` for one open and one past calendar issue.
    - `http://localhost:5173/?sandboxScenario=calm-studio-v2` opens the isolated Calm Studio v2
      design prototype. `studioView=day`, `overview`, `learning`, `history`, `schedule`, `billing`,
      `assignments`, `editor` or `settings` selects a workspace; `learner=alex`, `maria` or `daniel`
      selects fictional context. The Preview states menu exposes missing/unavailable context,
      disconnected Calendar, partial/failed creation and profile/assignment save failures.
      Navigation, full profile edits/version drafts, separate learner assignments, confirmed source
      and authentic-material entry, editable questions/answers/vocabulary/practice, local handout
      snapshots/HTML downloads, calendar event simulation, recovery, payments and credit packages
      use disposable React state and reset on reload. Teacher notes are excluded from preview/export;
      transcript-only finish is separate from homework and credits. A completed lesson's charge
      and corrections update the mock balance; payments do not create credits. New assignment links
      report reset state after reload instead of opening another learner's work. Recurrence shows each
      series' first occurrence. No backend, Google, invitation, generation or publication operation
      is performed; this is interaction/design evidence, not validation of those contracts.
      Lesson-linked homework previews completion and the one-credit debit before confirmation; canceling and reopening existing homework do not debit. Eligibility is rechecked at confirmation. Calendar details support newly added learners; version restore is blocked while a profile draft is dirty.
      Learning separates the readable profile, background memory and exact teaching sources.
      Daniel previews automatic first-lesson profile enrichment; Alex and Maria show fictional
      automatic profile updates with an optional change log and per-item Undo. Undo keeps unrelated
      updates and prevents the same evidence from reapplying that item; later tutor wording blocks
      blind rollback. This proposes future profile maintenance, not the current backend candidate
      approval behavior. A background profile update preserves an open tutor draft and requires
      field comparison before saving. Preview states can simulate memory refresh/failure/retry;
      failure retains the last ready context. Small state/disclosure transitions respect reduced motion.
      Learning fixtures match the live surface's nine profile fields and denser multiline content,
      with separate lesson memory, homework memory and open threads. Routine candidate approval
      tasks are removed from Learning, Overview and Your day. Maria demonstrates a ready snapshot alongside
      a later processing failure. All example learner facts remain fictional.
      Learning leads with open threads and visible snapshot text; lesson transcripts and teaching notes open on demand. The selected learner level uses an outlined badge.
      The shared sandbox uses a larger reading scale, tighter spacing and a full-width profile editor.
      The same hierarchy and teal action/selection accent continue across Billing, Schedule, Your day,
      Overview, History, settings and the assignment workspace. Both side lists align left. The roster's
      - action adds a disposable student to the directory, assignment and scheduling pickers; a stale
        student URL after reload shows the reset state instead of another learner's records.
        The dev-only lazy entry and scoped styles leave the ordinary UI available for comparison.
    - `http://localhost:5173/?sandboxScenario=default`
    - `http://localhost:5173/?sandboxScenario=step-one-no-recent`
    - `http://localhost:5173/?sandboxScenario=step-one-resume-states`
    - `http://localhost:5173/?sandboxScenario=step-one-resume-error`
    - `http://localhost:5173/?sandboxScenario=step-one-no-learners`
    - `http://localhost:5173/?sandboxScenario=step-one-learner-error`
    - `http://localhost:5173/?sandboxScenario=step-one-slow`
    - `http://localhost:5173/students/student-alex/overview?sandboxScenario=student-availability`
      shows repair-required memory in Overview and unavailable Learning/History requests.
  - Add `jobId` or `sessionId` to any sandbox URL to inspect initial assignment hydration. For
    example, open `http://localhost:5173/?sandboxScenario=default&jobId=job-sandbox` to resume
    the seeded completed assignment with all primary stages unlocked for copy/layout review.
- Student-area pages prefer route-level payloads under `/students/:id/surfaces/*`, with granular student APIs retained as compatibility/fallback paths.
- Students uses a persistent alphabetical roster next to Overview, Learning, History, and
  Schedule & Billing. Learner switches retain the section and roster search; the student page
  remounts before loading the next learner. URLs and browser history remain navigable.
- The main navigation rail can collapse independently of student focus view, with Logout
  available in the compact rail. On phones, list/detail navigation coexists with the workspace
  menu. Student creation retains optional starter notes inside a centered modal.
- Directory name search and 200-record paging use existing server contracts. Status, query and
  page changes scope rows/actions to their own results; stale responses cannot replace them.
  Archive/restore failures remain actionable, and selected-student archive requires confirmation.
- Learning registers its actual editor state and save operation with the shared navigation guard.
  Student/section changes, workspace navigation, creation/archive and logout protect unsaved
  edits. Cancel and failed saves retain the editor; draft saves remain drafts. Candidate-review
  text requires explicit discard or completion in Learning. In-flight writes must finish before
  leaving. This does not redesign student-page content or change backend ownership.
- Add student (`ui/students/CreateStudentDialog`) opens a side panel: name, level and goals, with the
  other profile fields folded. Only the name is required. `/students?add=1` opens it directly. The
  backend allows one student per name, archived ones included, so a taken name offers to open or
  restore that student. When no answer comes, the panel looks the student up by name and opens them
  if the stored profile matches what was typed; otherwise it keeps the entries for another try.
- Closing the profile editor, Add student, a credit adjustment, lesson or lesson-default edits, the
  Materials dialog or Calendar & booking with unsaved booking settings asks **Keep editing** or
  **Discard changes** (`ui/system/DiscardChangesPrompt`). Escape in that prompt keeps editing. A
  material whose save is unclear closes to the refreshed list with a warning instead. An unfinished
  billing entry is kept when its dialog closes; discarding it after an unclear save refreshes billing first.
  A credit adjustment keeps one request ID from its first save until it succeeds or is discarded, so a
  retry cannot apply it twice; discarding it after a save attempt also refreshes billing first.
  Suggestion edits and calendar scheduling drafts are kept when their drawer closes, without
  asking. Discarding profile edits after **Keep my edits** also restores their original version
  baseline, so an older profile cannot be saved over a newer one. `StudioV2Dialog` and
  `StudentDialog` handle Escape themselves because Chrome closes a dialog on repeated Escape
  even when `cancel` is prevented.
- Scheduling requires a connected selected Google Calendar; teaching, history, homework and billing
  remain available without it. Set schedule creates one-offs or several independent weekly series
  in the displayed timezone, with optional Google invitations and per-series outcomes. Later timing
  edits open Google. The shared Calendar panel owns its styles on both Business and Student routes;
  connection management is expandable, and submitted setups show their captured choices for recovery.
  Existing lesson rows stay visible during connection/sync failures. See the
  [Calendar cutover runbook](../../docs/operations/google-calendar-cutover.md) for remaining provider
  identity and operator activation gates.
- The Learning page can read `/students/:id/memory/health` for collapsed operator support details;
  manual full snapshot rebuild remains outside the frontend and CLI-only for v1.1.
- Student IDs are the sole runtime profile root. Profile content and revision actions use
  `/students/:id/profile` and `/students/:id/profile/revisions`; the UI has no global profile
  catalog, manual profile selection, or student-profile binding controls. Historical prompt
  snapshot profile identifiers remain obsolete provenance metadata.
- Ordinary Learning page profile edits save directly as active revisions. Draft review controls
  remain available for candidate-derived drafts. Profile versions offers Restore only for past
  versions; a draft, however old, becomes current only through review and activation.
- Learning lists profile work that needs the tutor under "Waiting for your decision": drafts newer
  than the active version, suggestions to review, and approved suggestions not applied yet. The
  block is absent only when every suggestion was checked and nothing is waiting. The
  page opens with the newest suggestions and then requests up to the latest 200 separately; while
  older ones are loading, left out or unavailable, it says how many of the total are loaded and
  keeps them usable. Automatic updates are already applied and stay out
  of it. Approving a suggestion does not change the profile; activating a draft that contains it
  does.
- Approved-candidate draft refresh opens a review-mediated profile draft with selected approved
  wording preserved in its mapped fields. Generation shows selected/applied/omitted counts and
  omission reasons; activation shows actual linked/promoted/omitted counts and reasons. Facts
  removed or changed during review remain unpromoted. Only IDs reported applied by the backend
  are represented; draft links alone do not establish promotion. Older activation responses without
  promotion metadata are explicitly reported as unverified.
  Candidate details distinguish completed lesson occurrence time from extraction fallback when
  the lesson date is unknown. Existing historical candidate dates are not relabeled.
  The draft review also shows a standalone
  deterministic diff table against the active editor baseline. The table uses shared
  current/proposed headers, field-level change pills, and line-level addition/removal highlights;
  model-generated change classification remains intentionally deferred.
- Lesson follow-up reminders use in-app actions first; Telegram/email delivery remains outside the frontend surface for this slice.
- Job-event SSE subscriptions should target known `jobId` and `recordingId` values; wildcard all-job streams are explicit.

## Assignment editor (Step 4)

Each new editor session opens the first section in the assignment outline (currently Your goal).
Edits and autosaves preserve the tutor's selected section. Below 768px the workbook and learner
preview use the full width; the toolbar's section button names the current section and opens the
same outline on demand. Highlight toggles the selected text:
fully highlighted selections become plain text; plain or mixed selections become highlighted.
Editor highlights share the learner preview's blue fill and border, including answer explanations.
Create has one “Generate” action. The backend selects the model. The session URL and prompt
link are saved before dispatch. Refresh in the same tab resumes by the run ID in session storage,
scoped to the package and draft version. The timer uses server elapsed time on resume, and the
long-running message after three minutes requires current server confirmation. Recovery does
not resubmit the generation. While a replacement is running or awaiting a status check, the
previous draft cannot autosave into the new prompt.
An assignment whose current prompt has no attached draft asks the server what is recoverable, so a
refresh or a new tab needs no local record. A running or answered run is rejoined and its result is
attached without another AI call. If the replacement failed or its result expired, Create offers
**Restore saved draft**, which reattaches the last draft of the same student, lesson and context.
It is never restored automatically.
Failures state whether nothing was sent or the attempt may be charged, and carry the run reference shown in
Administration → Homework. When the status cannot be read, the action becomes **Check status**,
which rejoins the same run instead of starting another. Generate stops with a request to refresh when
another tab is generating this assignment or has saved a draft that this tab never showed.

Admins open Administration → Homework (`/admins`) for the global model switch, recent runs and
organization quota. The prompt editor stays at `/admin/prompts`. The dev-only mock-auth scenario
`/admins?sandboxScenario=homework-admin` uses synthetic data and resets the switch on reload.
Choosing another model opens an inline confirmation that names both models and that the switch
applies to every user's new generations; Cancel has initial focus and Escape closes it. A run
snapshots the model when it starts, so runs already started keep their model. If the switch response is
lost, the page re-reads and shows the model the server saved. Quota groups show «Нет данных» unless
OpenAI reported figures, a failed quota request is reported separately from OpenAI being
unavailable, and a group above its daily limit shows the excess.

## Assignment material (Step 3)

The learner reference keeps identity, current level, context readiness/error messages, Retry and
Edit in Learning outside a single keyboard-scrollable profile reading area on desktop. Goals,
Challenges and Interests preview up to two items and two lines per item, with section-specific
Show all / Show less controls whenever items or text are hidden. More learner context contains
only populated secondary sections, with the same disclosure for long text and teacher notes.
Full source text is retained; disclosures reset when the learner or assignment session changes.
At the 960px stacked-layout breakpoint, the profile has no internal height or scrolling limit.
With the frontend dev server running, `/learner-context-preview.html` renders synthetic short,
long, huge-item, partial, empty, missing and unavailable profiles in the real shell and assignment
workflow components, including the footer. It also supports long names, readiness states, Retry,
learner/session switches and editable guidance. This standalone development entry uses props only;
it makes no API/provider calls and is not backend or full application persistence evidence.

Step 3 offers Auto, English or Russian for Support language in both material modes. Auto follows
the usual guidance and learner evidence. An explicit choice applies to this assignment's instructions
and explanations, while the study text, practice prompts and answers stay in English.

Fresh assignments select Generated. Authentic requires a public HTTP(S) source link and editable
source text; articles use pasted excerpts. YouTube retrieval runs only after Fetch transcript,
through the authenticated backend. Missing configuration or provider failures retain the manual
editor and Get transcript manually link. Source text is separate from the lesson transcript.
The 60,000-character source limit rejects oversized content explicitly; it never truncates it.

Switching modes preserves Authentic draft fields in assignment recovery, while confirmed Generated
inputs omit them from generation. A changed source identity retains the text but requires explicit
reuse or replacement; equivalent YouTube URL variants retain their association. Fetching cannot
overwrite existing text without consent or attach results after newer edits, another session,
material changes or leaving/confirming the step. Save and fetch status remain independent.
Continue to Create saves and confirms without generating. Step 4 uses backend-confirmed material.

In the frontend sandbox, use a fresh fictional student and pasted lesson source. Authentic retrieval
is mocked in memory: `https://www.youtube.com/watch?v=ESL84demo01` succeeds and
`https://www.youtube.com/watch?v=ESL84fail01` demonstrates the manual fallback. These illustrative
IDs are test inputs, not real videos. Reload resets sandbox students/sessions; this demonstrates UI
behavior only, not backend persistence or live provider success.

## Assignment Recovery and Confirmation

- Each primary CTA confirms one semantic boundary. Artifact readiness and navigation never mark a
  step complete. Back is non-destructive; forward navigation cannot bypass an earlier dirty
  boundary.
- Transcript, notes/profile context, draft text, and publishing settings recover automatically.
  Confirmation flushes the latest safe pending write before advancing. Routine Save, Refresh, and
  Reload controls are absent; bounded transient retries run automatically and contextual Retry is
  reserved for exhausted or ambiguous outcomes.
- ESL-83 replaces normal JSON editing with a current-format workbook in step 4.
  `AssignmentEditor` edits the same AssignmentV1 object through the authoring controller.
  A desktop section rail keeps each part focused. Prompts, answers and explanations edit together
  on the page; source, speaker and metadata settings open on demand. Assignment teaching notes are separate from
  step-3 generation guidance and absent from Learner view, including hidden DOM.
  Tutors can edit or clear delivery directions for the study passage and individual pronunciation
  recordings. These directions are visible in the tutor editor and stay out of Learner view.
  The editor covers current grammar/mission/rationale shapes and all six pronunciation modes;
  it does not provide older-format forms, conversions, new speaker sets, new groups or mode pickers.
  It supports contextual drag/menu list operations, selection-based Highlight and session-local
  Undo/Redo. Highlight serializes to existing paired backticks; contenteditable DOM is only a text
  projection, never a stored HTML format. No-op moves do not create history or notifications.
  Autosave acknowledgements retain history; a new assignment, hydration or regeneration starts a
  new edit session. Regeneration explicitly asks before replacing the workbook.
- Incomplete fields stay visible with errors and remain browser-local. Only valid objects may
  autosave, preview, confirm, correct or share. Reload restores the latest valid saved assignment;
  there is no crash-recovery promise. Save status describes the current acknowledged canonical
  object. Autosave, explicit save and reconciliation share one in-flight write, preserve newer
  typing/Undo and retain working-version CAS. A conflict stays latched through further typing;
  inspect the saved version and explicitly choose local or saved content against a fresh version
  check. Failed saves preserve edits and offer Retry. Source identity, supplied URLs and lineage
  remain constrained by the pinned validation context.
- Step-4 Learner view uses `learner-handout` for current valid content. It does not confirm Create
  or satisfy step 5's authoritative preview/share gates. Completed current assignments remain
  read-only until the existing correction entry. Text edits do not imply regenerated audio.
  Preview still submits the validated canonical object with its pinned prompt ID; canonical key
  formatting remains irrelevant to identity. Historical formats retain read-only access.
- Resume loads the newest durable working values, opens the earliest dirty Source, Context, or
  Create boundary, then falls back to the destination derived from `confirmedStep`. Completed
  post-cutover jobs use their retained assignment-session link to reopen every confirmed step for
  reference without permitting session mutations. Pre-cutover jobs have no retained session link
  and remain limited to their historical output and post-share actions.
- Opening an assignment session always re-fetches backend authority rather than hydrating from the
  resume-list copy. A ready upload or pasted transcript is not installed through generic recovery:
  the frontend calls the explicit source-attachment command. If attachment reports existing source
  ownership, including a completed assignment, the UI discards the losing session transition,
  reopens backend authority, and explains `This lesson already has an assignment. We reopened it.`
  If the backend materializes fresh released-source lineage, the UI rehydrates that returned session
  rather than continuing with stale candidate IDs.
- Source Continue waits for the canonical attachment result, persists a linked lesson through
  ordinary session recovery separately, and confirms the attached recording/transcript through the
  Source confirmation endpoint. Generic recovery never reattaches source IDs.
- Lesson source offers a saved, default-unchecked native **No homework for this lesson** checkbox.
  Checked sessions use **Review transcript**, await source text/role/recovery saves and enter
  **Review & finish** with Teaching context/Create skipped. Review and choice save never confirm
  Source or claim completion. **Confirm transcript and finish** submits the exact reviewed
  server version/hash. The result is a read-only transcript with actual lesson/credit status and
  collapsed **Processing details** for lesson notes, student summary, and profile suggestions,
  without handout/Share controls. Pending, failed, unavailable, and inapplicable processing remain
  distinct and never block transcript completion or **Create homework**.
  **Create homework** explicitly promotes the same owner to Context; reselecting none before
  downstream work remains unfinished until another finish. Context/prompt/draft/Share work disables
  opt-out with an explanation. Refresh/resume restores saved intent and completed results. Completed results
  are discoverable through **Lesson transcripts** on the student's **History** page and
  **View transcript** on linked lesson rows. Unlinked transcripts remain accessible through History.
  The student-scoped list filters existing tutor history pages locally and advances by server
  result counts, including mixed homework/transcript pages. Empty partial pages offer older results;
  student changes reset the list and ignore stale responses. Completed transcripts remain separate
  from Step 1's unfinished/resume chooser. Server-side student filtering is deferred unless mixed
  history volume makes browsing materially inefficient.
  Schedule/business **View transcript** uses the nullable result-session reference; only current
  completed no-homework suppresses its lesson follow-up. Linking an elapsed scheduled lesson can
  already complete/charge it before transcript review; finish does not introduce a billing action.
- Prompt and draft recovery is lineage-safe: a generated draft is created against the exact prompt
  returned by that generation operation, prompt/draft IDs recover as a compatible pair, and Create
  navigation plus draft editing stays locked while prompt or draft generation is in flight.
- Teaching context reads assignment-scoped learner authority from the backend on entry, resume,
  return from Student Learning, and focus. Initial profile enrichment runs automatically after
  confirmed Source; the tutor can edit guidance while it prepares and confirm Context against the
  visible profile revision. The assignment has no profile draft or approval controls.
  Once confirmed, a profile refresh alone leaves the assignment's saved selection unchanged.
  Resume takes guidance from the session, including an empty value. Composed prompt notes stay
  separate from the tutor's editable guidance.
- Cross-tab session and artifact conflicts retain the tutor's local buffer, adopt the newest server
  revision only as a compare-and-swap base, and suppress automatic overwrite until the tutor
  explicitly reconciles the visible value. This also protects an autosaved edit if a competing
  save arrives before Create confirmation, even if a focus refresh overlaps the conflict read.
  When Share fails before reservation, recovery checks the draft separately from the session.
  A newer draft invalidates the preview. The tutor can choose the local or saved version, confirm
  Create and preview again without regenerating the assignment.
- Browser unload, router links, Back/Forward, and Logout are guarded only while local work is not
  durably recovered or a mutation outcome is ambiguous. Durable-but-unconfirmed recovery does not
  produce a data-loss warning. Pending debounced recovery is flushed and fully drained before SPA
  navigation proceeds, including edits made while an earlier recovery request is in flight.
- Stable assignment/session, learner, and profile data refresh on entry, focus return, or directly
  related mutation completion. Recording, job, and pending initial profile enrichment states poll
  only while asynchronous work remains and stop at terminal state.
- When the server answers `assignment_lesson_already_active`, the refused request is not retried.
  The tutor is offered the exact assignment from the response. A refused start leaves nothing to
  replay; a refused lesson link keeps the current work on its own lesson, with **Stay here**.
- Share uses one stable request/job ID across automatic retry, remount, focus reconciliation, and
  lost responses. A reservation owned by another request is reported without retrying it.
  Focus, recovery and mutation responses cannot replace a newer revision of the same session.
  If a reservation blocks settings persistence, Share checks the session and resumes only its
  own request. After completion, checking publication status only reads the linked job.
  Job status can advance without a session revision change. A delayed response for the same
  job cannot undo success or remove the handout link. A failed job can still be retried, and
  corrections and reruns select their own jobs.
  Each preview belongs to one render request and saved draft. Invalidated responses cannot
  restore earlier HTML. Share rechecks the previewed prompt, draft, version, hash and storage URI
  against confirmed Create after saving settings, including after a session revision rebase.
  Share is enabled only when confirmed recovery and current artifacts are clean,
  and it drains pending session recovery before reservation; if authoritative recovery is dirty,
  the tutor is returned to the earliest affected step with a concrete reconfirmation action. Once
  Share is confirmed, the session is immutable workflow history; changing the lesson starts a new
  assignment and never revokes the existing handout. Reopening a completed
  session is reference-only. An ordinary queued/running root remains in **Publishing assignment…**;
  a failed root offers **Retry publication** with the retained Share request ID.
  **Correct published assignment** appears only for a succeeded HTML publication
  with a non-empty URL.
  Correction mode edits the current mutable draft without reopening session confirmation, drains
  durable autosave before publishing, and submits the exact saved version/hash through a stable
  correction request. **Republish published version** remains the historical frozen-output action;
  it does not publish mutable draft changes.

Use these for deeper detail:

- [`packages/batch-backend/README.md`](../batch-backend/README.md)
- [`docs/design/CANONICAL_ASSIGNMENT_STATE.md`](../../docs/design/CANONICAL_ASSIGNMENT_STATE.md)
- [`docs/reference/env.md`](../../docs/reference/env.md)

## Admin prompt control plane

Admins use Administration > Prompts at `/admin/prompts`; `/prompts` redirects there for admins.
Users and viewers see only Workspace navigation and are redirected away from either prompt route.
Backend admin authorization protects all template management APIs independently of frontend gating.

On entry, the page selects the effective default returned by the API (including the configured
fallback), then the first visible template if that default is unavailable. Catalog refreshes after
operator actions prefer the explicitly selected template. The retired DB-only, inactive
`hw prompt markdown block.md` entry is hidden only on this page; its stored revisions and API access
are preserved. It remains visible if active, shipped, or selected as the effective default. Other
historical templates remain available.

The page shows the active DB revision beside the deployed template asset, matched by exact content
hash rather than the newest DB revision. It highlights updates awaiting explicit activation and
unimported shipped content. DB-only and archived templates remain inspectable without inventing a
shipped version. An ordered line diff and revision inspection precede activation; revision history,
restore/rollback, archive, and default selection remain available. The editor is collapsed and
explains that saving a manual operator edit activates it immediately. Reads never import or activate.
Unimported shipped content offers **Import & activate** in one click. The backend reads the deployed
asset and performs the import and normal activation. Success refreshes active/shipped state and
history. Failure also refreshes persisted state and shows an actionable error; an imported draft
remains available for explicit activation if only the import completed.
Unsaved editor content is protected by a product dialog (**Keep editing** focused) before template
switching, refresh, create, workspace navigation, router history and logout, and by the browser's
leave prompt on reload or tab close. Activate, Restore, Import & activate, Make default and Archive
change what new prompt packages or new assignments use, so each asks first in one dialog (Cancel
focused) that names the revision or template and notes when unsaved edits would be discarded.
Inspect, Load older revisions and Save do not ask; the editor already states that saving activates.
Create is disabled for an ID already in the loaded catalog, hidden entries included, because saving
the starter to an existing ID would replace its active content. Following the active Prompts link
does not ask, since the page and its draft stay mounted.
The `prompt-editor` sandbox scenario handles Activate and Restore with backend-like history.

## Validation

Public legal disclosures live on the unauthenticated landing host at
`https://eslpipeline.com/privacy/` and `https://eslpipeline.com/terms/`. The sign-in screen,
authentication dialog, workspace rail and Calendar connection screen link to them. Legal links
open a separate tab so assignment recovery/navigation state remains intact. The legal pages are approved for the alpha with an effective date of 20 October 2026; see [OAuth/legal readiness](../../docs/operations/google-oauth-legal-readiness.md).

```bash
pnpm --filter @esl-pipeline/batch-frontend build
pnpm --filter @esl-pipeline/batch-frontend test
```

## Historical assignment access (ESL-7)

AssignmentV1 is the only editable/executable assignment format. Historical Markdown jobs, drafts,
and prompt-backed sessions open as read-only evidence with original text and produced output links.
Correction, regeneration, preview rendering, retry/recovery, rerun and autosave are unavailable for
these records. The backend rejects legacy processing even when an old client requests it; no
conversion is attempted. See [AssignmentV1 retirement](../../docs/reference/ASSIGNMENT_V1.md).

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

## Private learner portal

`/portal` and `/portal/lessons/:lessonId` use student sessions separately from operator routes.
The portal defaults to Russian and the device time zone. Language and time zone overrides are local
to the browser. History filters and material dates use the selected zone. Payment dates remain calendar dates.
See the [backend pilot instructions](../batch-backend/README.md#student-portal-pilot) for the
two-profile preview and access checks.

The desktop sidebar and mobile bottom navigation share the same destinations. On mobile, More
contains Materials, Payments and Progress. Settings keeps the language and time zone in this
browser only. Booking is available only to eligible learners. Notification preferences and optional Telegram
linking live in Settings. Owners and admins grant access in Students → Overview → Learner portal.
Share the displayed portal address separately. No invitation is sent. The learner signs in with
the approved email. Booking requires a separate permission there for each active student.
Select a lesson calendar and save weekly or date-specific hours and conflict calendars in
Business → Calendar & booking. Only the lesson calendar receives writes. Review late requests in
the student's Overview. Marking one handled leaves the lesson and billing unchanged.
Progress and email changes are not implemented. The learner host uses a separate
generated HTML entry with no third-party fonts. See [controlled rollout](../../docs/operations/learner-pilot.md).

Schedule lists upcoming lessons with Move and Cancel, then the booking calendar. The time zone can be
changed under the month, and the choice is the same one as in Settings. After a request the portal
reads the learner's schedule for about two minutes, a fixed number of times, and shows the result
without a refresh. `src/ui/BookingCalendar.tsx` only presents the free times it is given. It makes no
requests and holds no rules. The tutor's **Preview learner booking** in Calendar & booking shows the
same calendar for the settings on screen, saved or not, and says why a day has no starts. It is an
estimate from the rules: it asks no server, saves nothing and does not know busy times.
Starts are every :00 and :30 of the tutor's clock that fits a whole lesson. The preview and the
offline sandbox share `openStarts` in `src/ui/calendar/booking-preview.ts`. The booking service must
use the same grid (ESL-172).

Schedule keeps the submitted booking request in memory across portal navigation and access
checks while a previously visible lesson still identifies the same learner. No request is
automatically replayed. With no prior lesson, returning requires reviewing the same offered time
again to reuse its key. Reloading the document clears this state. Settings checks pending Telegram
pairing with the server on return. A replacement link invalidates the previous one and delivery
still requires confirmation of the named account.

For a local synthetic learner, run `pnpm --filter @esl-pipeline/batch-frontend exec node scripts/portal-preview.mjs`
and open `http://127.0.0.1:5174/portal`. This separate Vite server has no backend proxy. It uses
the real portal routes with a delayed home response, a local worksheet and bot, and a booking
acknowledgement that does not update the calendar. Restart the server to reset pairing and sign-out.
Provider sign-in, billing writes and real delivery are outside this preview.

Teachers use /students/:studentId/materials next to Billing to attach a file or an external HTTPS
link immediately and edit its lesson links. Linked lesson times and date search (YYYY-MM-DD or
DD.MM.YYYY) use the workspace time zone. Tutors search by title, website or linked lesson date,
with the same category, source and order filters as learners, and open external links from the list.
Tutors cannot open an uploaded file, and nobody can rename or remove a material yet. When adding a
material ends without a clear answer, the dialog keeps the draft unchanged and offers Try again; it
never resends by itself. Every request from one open Add material dialog carries the same
`Idempotency-Key`, so trying again stores the material at most once and reports the stored one.
Closing it while the outcome is unknown keeps the draft, file and key in page memory, and Add
material reopens it; while the tutor stays on the page, only Start a new material, after a warning,
replaces it. Leaving the student's Materials page inside the app asks first. Reloading or closing the tab also asks, but the key is never written to browser
storage: if the tutor goes on, or signs out, check the list before adding the item again. This relies
on a backend that honors the key, so deploy migration 0098 and the backend before this frontend, and
do not roll the backend back underneath it. Learners use /portal?tab=materials to search, sort and
filter by category and source.
Each item links to its visible lessons. The synthetic preview gives Anna two lesson PDFs, a
standalone word list and a dictionary link. Boris cannot access them.
External sites control access to their own pages. Worksheets stay in Homework.

Lessons and homework share one list. Old `?tab=history` and `?tab=homework` links open that list
with the appropriate filter. Filtering loaded lessons locally preserves the date when opening
a lesson and returning. Screen changes and returning to a visible tab recheck the student session.
A past lesson starts loading its transcript after the access check. The transcript stays collapsed
by default and is kept only while the lesson is mounted. Learners can retry failed loads in place.
Published worksheets keep their unlisted links. Screen transitions respect reduced motion.
