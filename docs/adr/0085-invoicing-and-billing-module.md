# 0085. Invoicing and billing module

- **Status:** Accepted
- **Date:** 2026-12-12
- **Extends:** ADR 0002 (Module isolation), ADR 0004 (Postgres outbox), ADR 0023 (Capability ports), ADR 0036 (Send safety), ADR 0062 (Personal AI Connections), ADR 0073 (One app frame), ADR 0076 (Tools presented for a model), ADR 0080 (`email.outbound` port), ADR 0082 (Zero-idle-query workers), ADR 0083 (Safe app defaults and approval-gated app enablement).

## Context

Workspaces track companies and contacts in CRM, deliver work in Projects, and support customers in Support, yet invoicing and payment tracking still required external SaaS tools. A built-in billing module must sit on the same Postgres database and `ActionRuntime` spine without importing payment-provider SDKs into core, without performing outbound HTTP calls inside database transactions, and without exposing credentials or unreviewed customer communications to autonomous agents.

## Options considered

1. **Model invoices as Declarative Custom Modules (ADR 0081).** Zero-build custom records cover simple tracking, but cannot guarantee atomic sequential invoice numbers, integer minor-unit ledger invariants, payment idempotency, worker-leased email or payment-link delivery, or signed webhook settlement.
2. **Build `modules/billing` (`@owneverything/mod-billing`) as an isolated catalog module behind core ports.** Keeps module isolation intact, stores module tables in Postgres, delegates outbound mail and payment links to capability ports (`EmailOutboundPort`, `PaymentsProviderPort`) with direct REST fallback for configured payment provider credentials, and stores workspace secrets in `workspace_apps.encrypted_secrets`.

## Decision

Option 2.

1. **Catalog registration and safe defaults.** Add `"billing"` to `CATALOG_APP_IDS` and `APP_CATALOG` (`category: "revenue"`, `defaultEnabled: false`, permissions `billing:read`, `billing:write`, `billing:send`, `billing:manage`, and service-only `billing:mail`). Per ADR 0083, only `defaultCurrency`, `defaultDueDays`, and `paymentTermsNote` are marked `safeDefault: true` with explicit validation in `validateSafeDefaultValue`; `emailFromAddress`, `emailApiKey`, `providerApiKey`, and `providerWebhookSecret` are excluded from `workspace.app.configureDefaults` and remain restricted to `workspace.app.configure`.
2. **Strict contracts and metadata-only events.** `packages/contracts/src/billing.ts` defines strict Zod schemas for invoice lifecycle states (`draft`, `sent`, `partially_paid`, `paid`, `void`), payment methods (`manual`, `card`, `ach`, `wire`, `other`), integer minor-unit line items (up to 50 items per invoice, exact integer `lineTotalMinor`), full and ADR 0076 concise list views (`BillingInvoiceSummaryView`), payment views (`BillingPaymentView`), optimistic-versioned action inputs (`expectedVersion`), and metadata-only `billingEvents` containing only identifiers, invoice numbers, status, minor-unit totals, currency, method, and version.
3. **Module storage and ledger invariants.** `modules/billing` owns `billing_counters`, `billing_invoices`, and `billing_payments`, referencing core `companies` and `contacts` scoped to `organizationId` without importing other `modules/*` packages. Invoice creation atomically increments `billing_counters` for `INV-1`, `INV-2`, … keys; drafts allow edits, sent/partially paid invoices reject line-item edits, payment recording enforces `amountMinor > 0`, currency match, overpayment bounds, and `externalRef` idempotency, and voiding rejects paid or partially paid invoices.
4. **Transaction-free idle-safe workers and approval gates.** `billing.invoice.send`, `billing.invoice.createPaymentLink`, `billing.invoice.recordPayment`, and `billing.invoice.void` declare `riskTier: "external_effect"`, `alwaysRequireAgentApproval: true`, and `approvalSummary`. Sending and payment-link creation record queued state inside the database transaction and leave outbound calls to leased `billing:email-deliveries` and `billing:payment-links` workers whose `nextWakeAt` returns `null` when idle and whose claim actions (`billing.email.claim`, `billing.paymentLink.claim`) are listed in `NOOP_EMPTY_TOUCHED_ACTIONS`:
   - `billing:payment-links` checks `PaymentsProviderPort` first and falls back to Stripe REST (`/v1/prices` -> `/v1/payment_links` with single-session restriction and a pinned `Stripe-Version` header) when `providerApiKey` is configured, and deactivates stale links upon full payment or voiding.
   - `billing:email-deliveries` uses `EmailOutboundPort` and waits while a payment link is still queued (`paymentLinkStatus !== "queued"`) so initial send emails include the online payment link; `billing.paymentLink.finish` selectively wakes `billing:email-deliveries` only when an invoice email is queued and waiting.
5. **Bounded signed webhook settlement.** The inbound payment webhook bounds bodies at 1 MiB, reads raw bytes before JSON parsing, returns a uniform `401` when the `"billing"` app is disabled or `providerWebhookSecret` is unset, verifies timestamped HMAC-SHA256 signatures with `timingSafeEqual`, handles both native Stripe payment events (`checkout.session.completed`, `payment_intent.succeeded`) and the canonical billing webhook schema, and records payments idempotently via `billing.invoice.recordPayment`.

## Consequences

- Workspaces gain native invoicing, hosted payment links, email delivery, and payment reconciliation on their own Postgres database with full backup portability and zero idle database queries.
- Payments adapters remain optional and decoupled behind `PaymentsProviderPort` with a built-in Stripe REST path; workspaces without configured payment credentials continue running cleanly without boot-time failures.
- All billing credentials stay sealed in `workspace_apps.encrypted_secrets` and are never emitted in action inputs, receipts, events, or live invalidation hints.
