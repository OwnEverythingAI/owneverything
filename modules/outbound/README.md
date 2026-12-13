# `@owneverything/mod-outbound`

Approval-gated 1:1 outbound email sequences, multi-mailbox pool pacing, deliverability circuit breakers, paginated CRM list targeting, and deterministic stop-on-reply handling.

## Architecture

- All 1:1 outbound sends route through `@owneverything/core`'s outbound email dispatch chokepoint on the `outbound_1to1` mail lane with plain-text bodies only.
- Cross-module CRM reads (`crm.list.get`, `crm.listEntry.list`, `crm.contact.get`) execute outside database transactions using a restricted `outbound.targeting` service principal.
- Stop-on-reply handling listens to `inbox.message.received`, ignores consumer domains and automated system senders for optional domain-level matching, and locks candidate enrollments in canonical order to prevent deadlocks.
- Deliverability feedback (`hard_bounce`, `complaint`) evaluates both cumulative-since-reset and bounded 7-day rolling windows before tripping domain/mailbox circuit breakers.
