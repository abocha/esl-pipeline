# Tutor payment recording pilot

The private Connector v3 pilot records money a tutor has already received. The tutor can record
a cash receipt alone or add a linked package of lesson credits in the same transaction.
The ESL confirmation page displays the payment ID, any credit event ID and the credit balance
verified when the receipt was recorded.

## Enable for a fictional workspace

1. Use an isolated test instance with migration 0084 and fictional learners. Configure the
   [private v3 client and payment write pilot](../reference/env.md#batch-backend-service) for the
   one fictional workspace. Keep connector defaults at `teaching_context.read`.
2. Connect as the fictional workspace owner or admin. Ask Tutor to prepare a fictional payment.
   Verify the separate `payment.write` consent checkbox and the bound workspace. Test the
   teaching-only, billing-read-only and member accounts before granting write consent.
3. Ask Tutor to clarify incomplete details. For a complete request, verify the link goes to the
   canonical ESL host. Review the learner, amount, currency, date and timezone, and credits on
   that page. Confirm using the same ESL account that granted access. A preview expires after
   ten minutes and needs a new request ID after expiry.
4. Before confirmation, verify that viewing the preview leaves the payment and credit ledgers
   untouched. After confirmation, reopen the same link and confirm the original IDs and balance
   appear. Repeat a fictional receipt in a second preview and verify that Business still contains
   one actual receipt and the corresponding credits.

## Handle uncertain results

If the request times out, reopen the same ESL preview link for its status. A saved receipt shows
its original ledger IDs and balance at confirmation. Retry the same preview while it is valid.
Tutor's duplicate check compares the learner, currency, amount and receipt date against active
receipts, including earlier records in Business. When two separate payments share all four
values, review them in Business and record the second there if it is genuinely distinct.

The pilot assumes the tutor finishes each receipt through one entry point. Business still allows
an operator to deliberately enter two separate receipts with identical payment details.
The browser page is the only confirmation surface. An MCP request can prepare or replay a preview.
Billing read, lesson transcript and income-report access each keep their own consent.

For a private pilot, verify actual ChatGPT tool discovery, scope escalation and the confirmation
form in the supported browser. Disable the pilot by clearing `MCP_OAUTH_PAYMENT_WRITE_ENABLED`
and revoke the pilot grant. Reconnect with teaching-only access if needed. Disabling the pilot
leaves its confirmed Business records and audit attribution intact.
Migration 0084 preserves the earlier grant scopes and Business tables. An earlier backend
continues to read the canonical receipts and accepts its existing read grants.

Expired previews are ineligible for confirmation and remain in the pilot database. Dispose of
the fictional workspace after the pilot. Retention for expired, unconfirmed previews in real
workspaces remains a rollout decision.
