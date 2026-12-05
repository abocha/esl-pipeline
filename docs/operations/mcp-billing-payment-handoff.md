# MCP billing to Finance Journal pilot

This is a manual, read-only export from ESL Pipeline with an operator-confirmed
journal entry. It does not send money, adjust credits, or create a payment in ESL.
The Tutor app does not need billing access.

## Verify OAuth consent with a fictional workspace

Keep billing disabled on ordinary deployment. For a controlled pilot, use an
isolated workspace with fictional records. This workspace can be on production
if the connector is restricted to the pilot operator and consent is limited to
that workspace. Configure the dedicated v3 client using the
[MCP OAuth environment settings](../reference/env.md#batch-backend-service).
Use the exact callback shown by the actual connection setup. Supply the secret
through the connection setup and server configuration.

Configure v3 as a provided OAuth client with `client_secret_basic`,
`baseScopes: ["teaching_context.read"]`, and `defaultScopes: []`. Confirm the
first connection requests teaching access and all teaching tools work. Confirm
that calling the billing tool asks ChatGPT to reauthorize and requests
`teaching_context.read billing.read`. The workspace owner or admin consent
screen must name payments and balances. Confirm that teaching-only credentials
and users without the required role cannot read billing. Keep real-data
authorization off until the actual ChatGPT flow passes.

Keep v2 and the Tutor app on their existing teaching connection during the
pilot. V3 is intended to replace v2 after the verified cutover.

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
