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
3. Ask Tutor to clarify incomplete details. For same-name learners, identify the exact ESL learner
   using the learner's record link before preparing a preview. For a complete request, verify the
   link goes to the canonical ESL host. Review the learner, amount, currency, receipt reference,
   date and timezone, and credits. Confirm using the ESL account that granted access. A preview
   expires after ten minutes and needs a new request ID after expiry.
4. Before confirmation, verify that viewing the preview leaves the payment and credit ledgers
   untouched. After confirmation, reopen the same link and confirm the original IDs and balance
   appear. Use the pilot operator's primary Business workspace for the cross-entry checks.
   Record through each entry point and try the same reference in the other one. Verify one
   receipt and its linked credits. Two genuine payments with equal amounts and dates should
   record separately when their references differ.

## Handle uncertain results

If the request times out, reopen the same ESL preview link for its status. A saved receipt shows
its original ledger IDs and balance at confirmation. Retry the same preview while it is valid.
Tutor and Business require the same case-sensitive receipt reference in the pilot workspace.
Reuse the bank transaction or receipt reference across both entry points, including when changing
the learner or credit count after an uncertain result. For cash, use a stable reference from the
tutor's receipt book. Prefix references if two sources issue overlapping identifiers. Tutor
needs the reference from the operator. A reused reference is rejected before any additional
credits are issued, even when the original entry has been voided.

The ledger stores hundredths of the currency unit, including VND. Enter the exact major-unit
amount in Tutor and Business. For example, 12,000 VND is stored as 1,200,000 and shown as
VND 12,000.00. New referenced receipts must use a supported currency and an amount that fits its
precision and the ledger exactly. Existing receipts keep their stored amounts and references.
If an active receipt visible in Business has the same learner, amount, currency and date but
has no reference, both pilot entry points block the new receipt and any linked credits. Reconcile
the prior payment in Business. The pilot does not modify older receipts. Referenced receipts
with the same details can still be recorded separately when their references differ. The
displayed credit balance uses the canonical Business ledger, including legacy unassigned credit
events only in the Default workspace under the existing ownership rules.

The browser page is the only confirmation surface. An MCP request can prepare or replay a preview.
Billing read, lesson transcript and income-report access each keep their own consent.

For a private pilot, verify actual ChatGPT tool discovery, scope escalation and the confirmation
form in the supported browser. Disable the pilot by clearing `MCP_OAUTH_PAYMENT_WRITE_ENABLED`
and revoke the pilot grant. Reconnect with teaching-only access if needed. Disabling the pilot
leaves its confirmed Business records and audit attribution intact.
The receipt-entry controls appear in Business only for the pilot workspace. Saved references
remain visible in billing details. Workspace removal detaches retained receipts and credits
under the existing retention rules, and retained receipts keep their reference.
Migration 0084 preserves earlier grant scopes and Business amounts. Run the pilot on the same
backend version for both Business and Tutor. An earlier backend can still read the receipts,
but its payment form does not enforce receipt references.

Expired previews are ineligible for confirmation and remain in the pilot database. Dispose of
the fictional workspace after the pilot. Retention for expired, unconfirmed previews in real
workspaces remains a rollout decision.
