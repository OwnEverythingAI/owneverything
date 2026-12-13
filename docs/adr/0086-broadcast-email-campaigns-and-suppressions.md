# 0086. Broadcast email campaigns and suppressions

- **Status:** Accepted
- **Date:** 2026-12-12
- **Extends:** ADR 0002 (Module isolation), ADR 0004 (Postgres outbox), ADR 0023 (Capability ports), ADR 0036 (Send safety), ADR 0062 (Personal AI Connections), ADR 0073 (One app frame), ADR 0076 (Tools presented for a model), ADR 0080 (`email.outbound` port), ADR 0082 (Zero-idle-query workers), ADR 0083 (Safe app defaults and approval-gated app enablement), ADR 0084 (Send barrier and signed suppression reconciliation).

## Context

Workspaces manage contacts and companies in core tables and handle one-to-one customer mail through Inbox and Support, yet sending scheduled product announcements or newsletter campaigns to contact segments still required external email-marketing tools. A built-in broadcasts module must run on the shared Postgres database and `ActionRuntime` spine without importing `modules/crm` or `modules/inbox`, without making outbound provider calls inside database transactions, without polling Postgres when idle, and without exposing credentials, unreviewed bulk sends, or scanner-triggered unsubscribes.

## Options considered

1. **Model campaigns as Declarative Custom Modules (ADR 0081).** Zero-build custom records cover basic campaign tracking, but cannot enforce transactional audience snapshotting, leased per-recipient delivery queues, send-barrier and replay suppression composition, HMAC-signed RFC 8058 one-click unsubscribe endpoints, or zero-idle-query scheduled dispatch.
2. **Build `modules/broadcasts` (`@owneverything/mod-broadcasts`) as an isolated catalog module behind `EmailOutboundPort` and core safety primitives.** Keeps ADR 0002 module boundaries intact, queries core `contacts` and `companies` directly, composes with `@owneverything/core` send-barrier and replayed suppression controls, and seals workspace credentials in `workspace_apps.encrypted_secrets`.

## Decision

Option 2.

1. **Catalog registration and safe defaults.** Add `"broadcasts"` to `CATALOG_APP_IDS` and `APP_CATALOG` (`category: "communication"`, `defaultEnabled: false`, permissions `broadcasts:read`, `broadcasts:write`, `broadcasts:send`, `broadcasts:manage`, and service-only `broadcasts:mail`). Per ADR 0083, only `defaultFromName` is marked `safeDefault: true` with explicit validation in `validateSafeDefaultValue` (non-empty single-line string up to 120 characters, rejecting control characters, angle brackets, and `@` to prevent display-name header smuggling). `defaultFromEmail`, `replyToEmail`, `emailApiKey`, and `unsubscribeSigningSecret` are excluded from `workspace.app.configureDefaults` and restricted to `workspace.app.configure`.
2. **Strict contracts and metadata-only events.** `packages/contracts/src/broadcasts.ts` defines strict Zod schemas for campaign lifecycle states (`draft`, `scheduled`, `sending`, `paused`, `sent`, `cancelled`), delivery states (`queued`, `sending`, `sent`, `suppressed`, `bounced`, `failed`, `rejected`, `blocked`), suppression reasons (`unsubscribe`, `hard_bounce`, `complaint`, `manual`), `BroadcastAudienceFilter`, full and ADR 0076 concise summary views (`BroadcastCampaignSummaryView`), delivery and suppression views, optimistic-versioned lifecycle inputs, and metadata-only `broadcastsEvents` that never emit email addresses, subjects, or message bodies.
3. **Module storage and composed suppression safety.** `modules/broadcasts` owns `broadcast_campaigns`, `broadcast_deliveries`, and `broadcast_suppressions`, normalizing all email addresses (`trim().toLowerCase()`) and querying core `contacts` and `companies` scoped to `organizationId` without importing sibling `modules/*` packages. Before accepting or dispatching deliveries, sends compose `@owneverything/core`'s runtime send barrier (`isSendBarrierBlocked`), core replayed suppressions (`isRecipientSuppressedByReplay`), and module-local `broadcast_suppressions` so suspended/rolled-back workspaces and opted-out, hard-bounced, or complained recipients are blocked fail-closed. Sending fails closed unless `emailApiKey`, sender address, and `unsubscribeSigningSecret` are configured, and `send`, `schedule`, `pause`, and `cancel` enforce human review for autonomous agents.
4. **DB-transaction-free leased delivery worker and idle-safe scheduling.** The `broadcasts` delivery loop follows the two-transaction `claim -> external EmailOutboundPort.send outside tx -> finish` pattern, keeping `broadcasts.delivery.claim` in `NOOP_EMPTY_TOUCHED_ACTIONS` and `broadcasts.delivery.{claim,finish}` in `WORKER_STEP_ACTIONS`. Its `nextWakeAt` inspects queued/leased deliveries (`nextAttemptAt`, `leaseExpiresAt`) as well as due `scheduledAt` campaigns and returns `null` when nothing is queued, leased, or scheduled, issuing zero Postgres queries when idle.
5. **Read-only `GET` vs. RFC 8058 `POST` one-click unsubscribe.** Public unsubscribe tokens are HMAC-SHA256 signed with `unsubscribeSigningSecret` and verified with `timingSafeEqual` (failing closed when unset or malformed). `POST` handles RFC 8058 `List-Unsubscribe=One-Click` idempotently by upserting normalized addresses into `broadcast_suppressions`, whereas `GET` performs read-only token verification and renders a confirmation form without mutating state so automated email security link scanners cannot silently unsubscribe recipients.

## Consequences

- Workspaces gain native audience campaigns, scheduled dispatch, suppression management, and compliant one-click unsubscribe on their own Postgres database with zero idle database queries.
- Outbound campaign delivery automatically honors platform send barriers and externally replayed suppressions alongside workspace-local unsubscribes and manual suppressions.
- All credentials (`emailApiKey`, `unsubscribeSigningSecret`) remain sealed in `workspace_apps.encrypted_secrets`, and event streams and invalidation hints remain free of recipient email addresses, subjects, and content.
