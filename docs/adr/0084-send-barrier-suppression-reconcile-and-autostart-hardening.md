# 0084. Send barrier, signed suppression reconciliation, and autostart quiescence hardening

- **Status:** Accepted
- **Date:** 2026-12-13
- **Amends:** Amends [ADR 0082](0082-always-on-fly-machines-and-idle-sleeping-neon.md) (`autostart: false` on tenant Fly Machines, fail-closed writer quiescence before Neon branch rollback, and the post-resume/post-rollback send barrier & signed suppression reconciliation contract).

## Context

ADR 0082 established always-on single-tenant Fly Machines (`autostop: "off"`, `autostart: true`), private Flycast networking, and paired Neon branch + OCI image rollback. Operating billing freezes, maintenance stops, and Neon copy-on-write rollbacks safely requires three additional runtime guarantees:

1. **Billing-frozen and maintenance-stopped Machines must never auto-start on proxy traffic:** Setting `autostart: true` lets Fly Proxy wake a frozen or maintenance-stopped Machine implicitly on inbound requests.
2. **Neon branch rollbacks require fail-closed writer quiescence:** Restoring a Neon branch while a previous tenant Machine is still running risks post-restore writes from an un-quiesced writer.
3. **Resumed or rolled-back workspaces must not emit outbound mail against stale suppression state:** A Neon branch snapshot or frozen workspace can lag behind unsubscribes, hard bounces, and complaints recorded externally by the Control Plane while the Machine was stopped or between snapshot and rollback.

## Decision

1. **Explicit Machine lifecycle (`autostart: false`):** Tenant Fly Machines run with `autostop: "off"` and `autostart: false`. The Edge Router proxies inbound traffic to running Flycast instances; frozen or maintenance-stopped Machines stay stopped until explicitly started by the Control Plane.
2. **Fail-closed writer quiescence before Neon restore:** Before restoring a Neon branch during rollout failure or manual rollback, the Control Plane stops and verifies that the tenant Fly Machine is `"stopped"` (aborting fail-closed and retaining `desiredRuntimeState = "maintenance_rollback"` if stop verification fails), and restores the Neon branch before reverting the OCI image reference.
3. **Runtime send barrier (`OWNEVERYTHING_SEND_BARRIER`) & signed suppression reconciliation:**
   - Before booting a Machine after Neon rollback or billing unfreeze, the Control Plane injects `OWNEVERYTHING_SEND_BARRIER=pending_reconciliation:<barrierId>` (failing closed on malformed values).
   - Outbound worker loops declaring `requiresSendBarrierClear` (`inbox:mailbox-sync`, `support:email-replies`) and direct worker entrypoints (`assertSendBarrierCleared`) pause fail-closed while the barrier is active, including across transient barrier-lookup DB failures.
   - `POST /api/internal/suppressions/reconcile` verifies timestamped HMAC signatures (requiring domain-separated `v2` over `v2:suppression-reconcile:<ts>:<body>` when `OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET` or `X-OwnEverything-Signature-Context` is present, with `v1` compatibility for `OWNEVERYTHING_TICK_SECRET` callers) and executes `workspace.suppression.reconcile` inside a single DB transaction.
   - Replayed suppressions are persisted idempotently in `workspace_replayed_suppressions` (rejecting conflicting payloads per `sourceEventId` with `409 Conflict`) and enforced before outbound provider calls in `inbox` and `support`. For transactional 1:1 Inbox and Support replies, explicit `"outbound"` suppressions and `"hard_bounce"` / `"complaint"` suppressions block sends, while `"marketing_all"` / `"broadcast"` `"unsubscribe"` entries do not block 1:1 transactional replies; transient pre-send suppression lookup DB errors defer and release the claim cleanly without marking replies `"uncertain"`. Named barriers validate `barrierId` in `authorize` before receipt lookup and clear only when `finalize === true` and `input.barrierId === activeBarrierId`, recording `send_barrier_resolutions` and waking paused worker loops on commit.
4. **Control Plane OAuth broker & self-host export parity:** `OWNEVERYTHING_OAUTH_BROKER_URL` / `OWNEVERYTHING_OAUTH_BROKER_TOKEN` take precedence over legacy `OWNEVERYTHING_NANGO_*` without cross-pairing, enforce HTTPS and public network targets by default (requiring explicit opt-in for plain HTTP or private networks), and preserve `OWNEVERYTHING_UNSUBSCRIBE_SECRET` (`vN:<base64url>` rings) plus deterministic table-locked `migrate-org` secret re-encryption across self-host exports.

## Consequences

- Frozen or rolled-back tenant Machines cannot wake implicitly or race with Neon restores.
- Outbound email sends remain paused until Control Plane replays buffered suppressions for the active barrier generation, and replayed address/domain suppressions block subsequent sends in `inbox` and `support`.
- ADR 0082 remains preserved untouched as the historical baseline; this ADR records the hardened operational contract.
