# 0087. Live suppression mirroring, billing reconciliation, and custom module schema evolution

- **Status:** Accepted
- **Date:** 2026-12-13
- **Extends:** ADR 0081 (Declarative Custom Modules), ADR 0084 (Send barrier and signed suppression reconciliation), ADR 0085 (Invoicing and billing module), ADR 0086 (Broadcast email campaigns and suppressions).

## Context

Hardening reviews of Custom Modules, Billing, and Broadcasts identified three operational gaps that matter once real workspaces run continuously on managed hosting:

1. **Live-workspace opt-outs and database rollbacks.** ADR 0084 buffered suppressions while a workspace was frozen and replayed them on unfreeze or rollback via `workspace.suppression.reconcile`. However, an unsubscribe, hard bounce, or complaint recorded while a workspace is awake was persisted only inside the tenant database. A subsequent point-in-time database rollback could revert those rows without the Control Plane having a copy to replay.
2. **Billing payment-link failure and unapplied webhook settlements.** When `billing.invoice.send` requested a hosted payment link and link creation failed, the invoice email worker still sent the email without a payment link. Additionally, if a customer paid a stale or voided link (or overpaid after a manual partial payment), the webhook rejected the settlement with HTTP 409 without storing a reconciliation record, and retrying after a payment-link lease expiry minted a new Stripe idempotency key.
3. **Custom module schema evolution.** Removing a select option, changing a field type, or marking a field required blocked unrelated edits (such as title or status changes) on legacy records, and changing `statusField` left the indexed `status` column stale on existing rows.

## Decision

1. **`SuppressionMirrorPort` and outbox-driven live mirroring.**
   - `@owneverything/contracts` defines the optional `SuppressionMirrorPort` (`"suppressions.mirror"`) and `SuppressionMirrorHttpBody` / `SuppressionMirrorHttpResult` contracts.
   - `workspacePlugin` subscribes to `workspace.suppression.added` (skipping events emitted by `suppression:reconcile` to prevent replay loops). When `SuppressionMirrorPort` is provided, the outbox subscriber reads the `contact_suppressions` record by ID via `workspace.suppression.get` outside any write transaction—preserving zero-PII metadata-only outbox payloads—filters to compliance reasons (`unsubscribe`, `hard_bounce`, `complaint`) on active email suppressions, and forwards them to the port. Transient transport failures automatically retry via outbox backoff.
   - `@owneverything/host/server` provides `createControlPlaneSuppressionMirrorPlugin`, automatically enabled when `OWNEVERYTHING_CONTROL_PLANE_URL` and `OWNEVERYTHING_SUPPRESSION_MIRROR_SECRET` (or `OWNEVERYTHING_TICK_SECRET`) are configured. Requests are signed with domain-separated `v2` timestamped HMAC (`context: "suppression-mirror"`) to `POST /api/internal/suppressions/mirror`, where the Control Plane stores encrypted targets with `replayedAt` populated so they are retained for the rollback window and automatically replayed on any database rollback.
2. **Billing reconciliation, link-failure gating, and deterministic idempotency keys.**
   - `modules/billing` adds `billing_unapplied_payments` (`billing.payment.recordUnapplied`, `billing.unappliedPayment.list`, `billing.unappliedPayment.resolve`, and metadata-only `billing.payment.unapplied`) so verified inbound webhook settlements that conflict with invoice state (`invoice_void`, `invoice_paid`, `invoice_draft`, `invoice_not_found`, `amount_exceeds_balance`, `currency_mismatch`, `external_ref_mismatch`) are durably recorded idempotently instead of dropped on HTTP 409.
   - If an invoice transitions while a Stripe payment link creation call is in flight and `billing.paymentLink.finish` conflicts, the worker immediately deactivates the orphaned Stripe payment link best-effort.
   - Whenever payment-link creation fails (`failed` / `lease_expired` / ineligible) while an invoice email is queued, `emailStatus` transitions atomically to `blocked` (`emailErrorCode: "payment_link_failed"`) and the email worker refuses to send without the requested link until retried or explicitly resent with `createPaymentLink: false`.
   - `billing_invoices.payment_link_generation` plus `buildPaymentLinkRequestKey` derive deterministic Stripe idempotency keys from `(organizationId, invoiceId, balanceDueMinor, currency, generation)`, keeping the exact same key across `lease_expired` retries and incrementing generation only on superseded links or non-ambiguous failures.
3. **Custom module schema evolution.**
   - `validateCustomRecordData` accepts `touchedKeys` so `workspace.customModule.record.update` strictly validates keys modified in the request while preserving untouched legacy values after schema evolution.
   - `workspace.customModule.update` atomically re-syncs `workspace_custom_records.status` across all records in the module whenever `statusField` changes or is cleared.

## Consequences

- Live compliance suppressions survive tenant database rollbacks without adding idle database polling or placing email addresses in outbox payloads.
- Paid Stripe webhooks never disappear silently on ledger conflicts, invoice emails never race past failed payment-link creation, and lease-expiry retries remain idempotent at Stripe.
- Owners can evolve custom module schemas and switch `statusField` without breaking edits or status filters on existing records.
