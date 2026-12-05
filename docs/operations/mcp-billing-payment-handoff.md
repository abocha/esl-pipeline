# MCP billing to Finance Journal pilot

This is a manual, read-only export from ESL Pipeline with an operator-confirmed
journal entry. It does not send money, adjust credits, or create a payment in ESL.
The Tutor app does not need billing access.

## Stage the connector

Use a disposable workspace with fictional records. Pin the connector-specific
OAuth client in `MCP_OAUTH_BILLING_CLIENT_ID` and verify the real ChatGPT client
requests `teaching_context.read billing.read`. Keep production unset until
verified. The standard protected-resource metadata remains teaching-only; the
billing tool's authorization challenge links to billing metadata. Confirm that
a new workspace owner/admin consent screen names payments and balances. A
teaching-only token and a user without that role must never receive billing data.
Do not reuse a shared ChatGPT client ID as the pin.

## Preview and post once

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

For the stage acceptance check, use a fictional ESL payment read through the
connector, preview it, write it once to a disposable journal, then replay it.
Verify the journal records the original payment day independently of the insert
timestamp and applies exactly one balance change. This test is separate from
live connector activation and from publishing either service.
