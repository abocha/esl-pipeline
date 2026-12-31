# Teacher Business Dashboard Product Draft

## Meta

- Audience: founder-maintainer, product/design collaborators, implementation agents.
- Authority Level: product/design draft.
- Date Captured: 2026-05-07.
- Owner: founder-maintainer + automation agents.
- Review Cadence: before implementing teacher-wide schedule, stats, account-profile, or business
  settings work.
- Status: `draft`.

## Purpose

This document captures the core product direction for the future teacher-wide schedule and stats
surfaces before implementation planning starts.

The original scheduling proposal is superseded by ESL-62's
[Google Calendar cutover](../operations/google-calendar-cutover.md). Google owns timing/recurrence;
ESL keeps the operational ledger. Remaining forecast/product ideas here are draft context.

The dashboard is for a self-employed teaching professional. It should answer:

1. how much have I made this month?
2. how much is likely still coming in?
3. what does next month look like?
4. what have I taught, what is scheduled, and what needs action?
5. which students or operations create risk for cashflow, continuity, or workload?

This is not an accounting system, admin console, or student-profile surface.

## Current Shipped Boundary

The current `/business/*` surface is intentionally narrower than the future direction described
below. For private [Tutor reports](../operations/tutor-income-reporting.md#discovery-and-permissions) check the narrower learner scope before comparing totals.

- `Recorded payments` is the selected-month total of non-voided payment records in the configured
  default currency; other currencies remain visible as excluded-currency information.
- `Completed lesson value` and `Scheduled lesson value` use the workspace default lesson rate as
  bounded lesson-value measures. They are not payment, accounting, or revenue forecasts.
- The planning horizon supports future scheduled workload, chargeable scheduled lesson value, and
  credit watch. Credit watch reflects lesson-credit state and links to student Schedule & Billing.
- Reminder actions are manual copy/follow-up actions, and schedule credit alerts do not claim that a
  payment is due or collectible.
- No risk-adjusted forecast is shown. Persisted correction fields remain part of the compatibility
  contract but are not visible Business settings or a visible metric.

The remainder of this draft preserves future product direction and should not be read as a claim
that those broader forecasting, pricing, risk, or accounting capabilities are currently shipped.

## Product North Star

The teacher business dashboard is a calm command desk for the teaching business.

It should feel like a professional daily operating surface: money, schedule, reminders, workload,
and risk in one place, with enough confidence labeling that the teacher can trust the numbers.

## Information Architecture

Create a top-level teacher/business area, adjacent to the future teacher profile and account model,
rather than embedding this inside any one student page.

Locked MVP pages:

1. `My Schedule`
   - agenda and action surface for all students
   - shows scheduled lessons, reminders, payment follow-ups, and quick operational actions
2. `Stats`
   - business-health surface for income, taught hours, lesson volume, forecast, and risk
3. `Business Settings`
   - owns defaults used by schedule and stats, such as currency, lesson rate, default duration,
     forecast assumptions, and reminder thresholds

The MVP route family is `/business/*`:

1. `/business/schedule`
2. `/business/stats`
3. `/business/settings`

`/business` redirects to `/business/schedule`.

Calm Studio v2 splits these pages differently. The agenda lives only in **Your day** (`/day`), and
Business has `/business/overview`, `/business/calendar` and `/business/settings`. The frontend
README describes both roles.

Student-level schedule and billing pages remain the place for editing a specific student's records.
The teacher-wide pages aggregate across students and link back to those student surfaces for detail
and correction.

## My Schedule Draft

`My Schedule` should be agenda-first, not a full drag-and-drop calendar in the MVP.

Primary sections:

1. Today
   - lessons today
   - urgent reminders
   - payment or credit issues that need action
2. Week agenda
   - scheduled lessons grouped by day
   - student name, time, duration, status, and credit-charge flag
   - completed, canceled, and no-show state visible without opening a detail page
3. Reminder queue
   - no next lesson
   - low or negative credits
   - payment follow-up
   - grouped by urgency and preferred channel
4. Payment and credit alerts
   - students at zero or negative credits
   - students likely to need top-up after upcoming lessons
   - recent payments that may need acknowledgement or reconciliation
5. Quick actions
   - mark lesson completed
   - mark no-show or canceled
   - copy reminder text
   - open student Schedule & Billing

Design preference: dense, clear, operational. Avoid a decorative calendar as the first shipped
experience.

## Stats Draft

`Stats` should frame the teacher's business health, not formal accounting.

Primary month-level metrics:

1. Collected
   - payment records received in the selected month
2. Expected
   - likely incoming value based on scheduled lessons and the configured default lesson rate
3. Forecast
   - projected over the configured rolling horizon, defaulting to 45 days
   - corrected by explicit forecast assumptions such as no-show or cancellation risk
4. Taught
   - completed lessons and completed lesson hours in the selected month

Supporting sections:

1. Cashflow
   - received this month
   - expected remaining this month
   - projected next month
   - outstanding or at-risk amount
2. Workload
   - taught hours
   - scheduled hours
   - completed lessons
   - no-shows and cancellations
   - busiest days or time bands
3. Pipeline
   - students likely to top up soon
   - students at zero or negative balance
   - students with no next lesson
   - upcoming scheduled revenue
4. Risk
   - likely no-shows
   - unconfirmed or stale lessons
   - negative credits
   - students going quiet or missing continuity

## Confidence Model

Stats must distinguish facts from forecasts.

Use clear confidence buckets:

1. Received
   - money already recorded as paid
2. Earned
   - completed chargeable lessons, valued by a configured or inferred lesson rate
3. Scheduled
   - future scheduled lessons
4. Likely
   - forecast based on credit state, package/payment patterns, and upcoming scheduled lessons
5. At risk
   - expected income reduced or flagged because of no-show, cancellation, low-confidence payment,
     or continuity risk

This avoids pretending the product is a bank ledger while still giving the teacher a useful business
forecast.

## Required Business Settings

The current schedule/billing model records operational facts. The teacher-wide stats surface uses a
workspace-owned business-settings layer before forecasts can feel reliable.

Likely MVP settings:

1. default currency
2. default lesson rate
3. default lesson duration
4. forecast horizon
5. expected no-show or cancellation correction
6. payment/top-up expectation threshold, such as "payment likely when credits are at or below N"

Future settings:

1. per-student lesson rate
2. per-student package size and package price
3. per-student payment lag
4. learned no-show/cancellation risk
5. tax/accounting export preferences

## Locked MVP Forecast Decisions

1. Forecasts use the workspace default lesson rate, not package/payment inference.
2. Stats aggregate only the configured default currency.
3. Nonmatching payment currencies are not converted. They must be surfaced as excluded-currency
   warnings so the teacher can see what the reported total omits.
4. If the default lesson rate is zero, money forecasts show a setup-needed state while lesson counts
   and hours still render.
5. Explicit completion/no-show actions remain in ESL. Timing, recurrence and ordinary future
   cancellations open Google after creation.
6. Business timezone settings should be selected from a minimal city-based picker that submits
   canonical IANA timezone identifiers. Offset-like legacy values such as `UTC+7` are normalized
   before schedule and stats calculations.
7. Business schedule/stats read the durable lesson ledger. Calendar projection happens in the
   background; reads never generate recurrence or contact Google.

## Architecture Direction

The teacher-wide dashboard should read from workspace-owned operational records.

Additive backend surfaces:

1. `GET /business/settings`
2. `PUT /business/settings`
3. `GET /business/schedule?from=&to=`
4. `GET /business/stats?month=YYYY-MM`

In the single-workspace bridge, these can aggregate over the default workspace. In the future account
model, they should aggregate over the authenticated user's selected workspace and respect membership
and role constraints.

## Design Principles

1. Agenda-first for schedule.
2. Business-health-first for stats.
3. Confidence labels over false precision.
4. Facts and forecasts shown together, but clearly separated.
5. Student-level edits stay on student Schedule & Billing pages.
6. Teacher-wide pages aggregate, prioritize, and link to the right detail surface.
7. The visual language should be quiet, dense, and professional: metric strip, month selector,
   action queue, agenda list, and readable tables.
8. Avoid a startup KPI dashboard feel and avoid formal accounting claims until accounting features
   exist.

## Explicit Non-Goals For The First Slice

1. tax reporting
2. invoice generation
3. payment collection
4. full double-entry accounting
5. calendar providers beyond Google and extensions beyond the [private booking pilot](../operations/learner-pilot.md)
6. drag-and-drop rescheduling
7. learned forecasting without enough history

## MVP Follow-Up Notes

The first implementation slice intentionally leaves these areas unfinished:

1. Student-specific pricing, package size, payment lag, and risk assumptions are not modeled yet.
2. Forecasting uses explicit workspace defaults only; it does not infer from payment history or
   learned no-show/cancellation behavior.
3. Reminder output is manual copy text and dashboard prioritization; Telegram/email delivery is not
   wired to this surface.
4. Calendar creation/synchronization follows ESL-62; recurring-series identity and live activation
   retain the runbook's separate provider/operator gates. There is no ESL drag-and-drop editor.
5. Billing is still operational tracking. It does not create invoices, collect payments, reconcile
   bank transfers, calculate tax, or export accounting reports.
6. The `/business/*` backend uses the default-workspace bridge while preserving workspace-owned data
   boundaries for the future account model.
7. Schedule/stats use the business timezone for day/month boundaries. Google expands instances in
   each series' IANA timezone. Booking conflict/availability rules remain deferred.
8. Student Schedule & Billing owns creation, invitations and accounting; later timing edits open
   Google. Teacher-wide completion and homework entrypoints remain available.

## Related

- [`docs/reference/SCHEDULE_BILLING_PRODUCT_DECISIONS.md`](SCHEDULE_BILLING_PRODUCT_DECISIONS.md)
- [`docs/reference/STUDENT_SYSTEM_ROADMAP.md`](STUDENT_SYSTEM_ROADMAP.md)
- [`docs/plans/student-area-redesign/README.md`](../plans/student-area-redesign/README.md)
