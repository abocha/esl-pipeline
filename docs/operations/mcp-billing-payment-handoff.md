# MCP billing to Finance Journal pilot

This is a manual, read-only export from ESL Pipeline with an operator-confirmed
journal entry. It does not send money, adjust credits, or create a payment in ESL.
The Tutor app does not need billing access.

## Verify OAuth consent with a fictional workspace

Keep billing disabled on ordinary deployment. For a controlled pilot, use an
isolated workspace with fictional records. This workspace can be on production
if the connector is restricted to the pilot operator and consent is limited to
that workspace. Pin its connector-specific OAuth client in
`MCP_OAUTH_BILLING_CLIENT_ID` and verify that ChatGPT requests
`teaching_context.read billing.read` and displays a workspace owner/admin
consent screen that names payments and balances. The standard protected-resource
metadata remains teaching-only. The billing tool's authorization challenge
links to billing metadata. Confirm that teaching-only credentials and users
without the required role cannot read billing. Keep real-data authorization
off until this check passes.

## Preview and post once

Before the first dated entry, deploy the Finance Journal version that supports
`occurred_on` and confirm the connected `record_cash_flow` tool advertises that
field. A dated entry requires a Journal reader that supports it, including
during rollback.

1. Find the learner in the connected workspace and call `get_student_billing`
   with the workspace-local cutover date as `receivedFrom`. Confirm the selected
   record is a real received payment, not a credit grant or a lesson debit.
2. Do not export transfers already included in opening balances or linked to an
   existing journal entry. If eligibility, date, account, or currency is
   uncertain, resolve it before writing. If `hasMore` is true, do not present
   the result as a complete reconciliation.
3. Show the operator the amount, currency, actual payment date, and destination
   account. Only after confirmation call `record_cash_flow` with settled income,
   copied minor units and currency, `occurred_on = occurredOn`, and
   `idempotency_key = esl-payment:<paymentId>`. No currency conversion or date
   inference happens at this boundary.
4. Verify receipt and posting. On an uncertain response, replay the exact same
   request with the same key; the journal must return the same receipt without
   another posting. Do not fall back to a new key on a conflict. If a posted
   payment is later corrected, reconcile it explicitly instead of auto-posting
   a second entry.

For the pilot, read a fictional ESL payment through the connector, preview it,
write it once to a disposable journal, then replay it. Verify the journal
records the original payment day independently of the insert timestamp and
applies exactly one balance change.
