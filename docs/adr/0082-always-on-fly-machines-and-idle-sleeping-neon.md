# 0082. Always-on Fly Machines and idle-sleeping Neon Postgres

- **Status:** Accepted
- **Date:** 2026-12-12
- **Supersedes:** The scale-to-zero Fly Sprites workspace runtime hosting model and Control Plane heartbeat-ticker polling design of [ADR 0063](0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md) (Decision 4's scale-to-zero hosting clauses). ADR 0063's bridge-first Slack notifications, explicit-intent Slack interactions, team-delegated Approvals Inbox (`editor` with `approval:manage`), vendor-agnostic capability ports (`notifications.delivery`, `email.outbound`, `connections.oauth-broker`, `payments.provider`, `scm.client`), and standard Node + Postgres 17 self-host/BYOC portability remain in force.
- **Extends:** ADR 0004 (Postgres outbox for events), ADR 0023 (Capability ports and adapter plugins), ADR 0061 (v0.5 reset), ADR 0063 (Bridge-first Slack notifications and team approvals)

## Context

[ADR 0063](0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md) originally modeled managed single-tenant workspace runtimes as scale-to-zero Fly.io Sprites with `OWNEVERYTHING_EMBEDDED_WORKER=0`, driven by an external Control Plane heartbeat ticker calling `POST /api/internal/tick`.

In practice, running primary workspace runtimes as scale-to-zero Sprites introduces four operational and security problems:

1. **Cold-start latency and transient 502s.** Sleeping primary runtimes incur wake delays on inbound HTTP, SSE, webhook, and `/api/mcp` requests and can surface transient `502` responses or client timeouts during wake transitions.
2. **Public endpoint bypass risk.** Sprite URLs with public HTTP access can bypass Edge Router enforcement (including `402` billing-freeze gating) unless traffic is strictly isolated to private networking and frozen compute is stopped.
3. **Control Plane wake-ticker complexity.** Relying on `OWNEVERYTHING_EMBEDDED_WORKER=0` forces an external scheduler to poll and wake workspaces over HTTPS on fixed intervals rather than letting each runtime manage its own schedules accurately.
4. **Idle-polling embedded workers keep serverless Postgres awake.** Simply moving to always-on application containers with the existing embedded worker keeps serverless Postgres (Neon Postgres 17) active continuously: `PostgresOutboxEventBus` polled `outbox` every 500 ms, host job/worker loops polled `workspace_apps` and module tables every 500 ms–15 s, and HTTP `/api/health` checks executed `SELECT 1` continuously, preventing Postgres compute from auto-suspending during idle periods.

Meanwhile, Fly.io Sprites remain a strong primitive for **on-demand, isolated code and script execution sandboxes**, separate from primary always-on workspace hosting.

## Options considered

1. **Keep scale-to-zero Fly Sprites for primary workspace hosting with `OWNEVERYTHING_EMBEDDED_WORKER=0` and external `POST /api/internal/tick` polling.** Minimizes idle compute on the application VM, but leaves browser, webhook, and MCP clients exposed to cold-wake latency and transient `502` failures while requiring central Control Plane tick orchestration.
2. **Always-on single-tenant Fly Machines with the existing polling embedded worker.** Eliminates cold starts and external wake tickers, but keeps serverless Postgres compute running continuously even when workspaces are completely idle.
3. **Always-on single-tenant Fly Machines + idle-sleeping serverless Postgres via event-driven outbox and in-memory `nextWakeAt` scheduling (chosen).** Eliminates application cold starts and wake-ticker complexity while allowing serverless Postgres compute to auto-suspend during idle periods, enforces strict per-tenant network isolation and stop-on-billing-freeze, pairs OCI image and Neon branch rollback, and reserves Fly Sprites for on-demand isolated execution sandboxes.

## Decision

Option 3. OwnEverything and its managed Control Plane adopt four coordinated architectural boundaries:

1. **Always-on single-tenant Fly Machines for primary workspace hosting:**
   - **Always-on runtime:** Each managed workspace runs on an always-on single-tenant Fly Machine (`autostop: "off"`, `autostart: true`) with `OWNEVERYTHING_EMBEDDED_WORKER=1`, providing instant HTTP, SSE, webhook, and `/api/mcp` responsiveness with zero cold-start `502`s.
   - **Per-tenant private network isolation and zero public IPs:** Because workspaces run trusted Node plugins ([ADR 0003](0003-plugins-are-the-customization-contract.md)), each tenant workspace is provisioned as its own Fly app on a dedicated, per-tenant custom private network (never `"default"`, and never shared with the Control Plane or other tenants). Tenant Fly apps must have **zero public IPv4 or IPv6 addresses** and allocate only a private Flycast (`private_v6`) address reachable exclusively through the Edge Router.
   - **Zero-DB TCP liveness checks:** Fly service healthchecks use a TCP check on the application port (`3000`) rather than polling `GET /api/health` on an interval, avoiding periodic database queries that would prevent serverless Postgres from suspending. `GET /api/health` remains an explicit deployment/rollout readiness check.
   - **Stop-on-billing-freeze and start-on-resume:** When a workspace is frozen for billing or operator suspension, the Control Plane stops the tenant Fly Machine in addition to returning `402` at the Edge Router; unfreezing starts the Machine again.
   - **Paired Neon branch + OCI image rollback:** Release rollouts snapshot a Neon copy-on-write database branch and record the previous OCI image reference (no Sprite filesystem checkpoint). On rollout failure or manual rollback, the Control Plane **restores the Neon branch first before reverting the Fly Machine's OCI image reference**, ensuring an older container image's boot migration check never fails against newer applied migration rows.
   - **Fly Sprites reserved for sandboxes:** The Fly Sprites provider is preserved for legacy compatibility and on-demand isolated code/script execution sandboxes rather than primary always-on workspace hosting.

2. **Zero-idle-query embedded runtime in core OwnEverything:**
   - **Event-driven `PostgresOutboxEventBus`:** In embedded-worker mode (`mode: "event-driven"`), the outbox drains once on boot, wakes immediately in memory on `publish()`, `retryFailed()`, and post-commit `ActionRuntime` notifications (`EventBus.notify()`), and arms at most one clamped one-shot retry timer strictly when pending undelivered, non-dead-lettered rows have a future `nextAttemptAt`. When the outbox is empty, it issues **zero database queries**.
   - **Single-writer assumption for `"event-driven"` mode:** Embedded `"event-driven"` mode assumes a single application process originates workspace mutations so in-memory `notify()` and `onMutationCommitted` hooks observe every commit. It is enabled only when `OWNEVERYTHING_EMBEDDED_WORKER=1` (as set by Managed Cloud and `deploy/docker-compose.yml`) or `OWNEVERYTHING_OUTBOX_MODE=event-driven` (and `OWNEVERYTHING_EMBEDDED_WORKER !== "0"` and `OWNEVERYTHING_OUTBOX_MODE !== "poll"`). Bare self-hosted Node processes with both `OWNEVERYTHING_EMBEDDED_WORKER` and `OWNEVERYTHING_OUTBOX_MODE` unset default to `"poll"` mode so concurrent CLI writers (`pnpm crm`, `pnpm mcp`, seed scripts) never strand outbox writes. Deployments with multiple web replicas or external CLI writers under Docker/Cloud must set `OWNEVERYTHING_OUTBOX_MODE=poll` or set `OWNEVERYTHING_EMBEDDED_WORKER=0` and run standalone `pnpm worker` in `"poll"` mode.
   - **In-memory `nextWakeAt` predictors and mutation-driven wake routing:** In `"event-driven"` mode, host scheduled-job and worker-loop managers cache `enabledApps` in memory (refreshed on boot and `workspace.app.*` mutations), drain on boot and matching `onMutationCommitted` events (including approved `workspace.approval.approve` / `batchApprove` executions and cross-plugin `wakeActions`), and arm at most one clamped `.unref()` one-shot timer only when a plugin's `nextWakeAt()` returns a future `Date` (or `null` when idle).
   - **Serverless Postgres pooler and direct-migration support:** `createDb` automatically disables server-side prepared statements (`prepare: false`) when connecting to `-pooler` endpoints (or when `DATABASE_POOLER=1`), while `boot-migrate` uses `DATABASE_DIRECT_URL` (falling back to `DATABASE_URL`) for advisory locking and Drizzle migrations.

3. **Heartbeat-ticker exclusion for `fly-machines` tenants:**
   - Because `fly-machines` workspaces run `OWNEVERYTHING_EMBEDDED_WORKER=1` with in-memory `nextWakeAt` timers, the Control Plane skips `heartbeatSchedules` creation and `/api/internal/tick` polling for `fly-machines` tenants so serverless Postgres compute can auto-suspend cleanly after idle periods (for example, five quiet minutes). `POST /api/internal/tick` remains supported in core for self-hosted or scale-to-zero deployments using `OWNEVERYTHING_EMBEDDED_WORKER=0`.

4. **Preserved ADR 0063 and self-hosting boundaries:**
   - Bridge-first Slack notifications, explicit-intent Slack interactions (never passive channel firehose ingestion), team-delegated Approvals Inbox (`editor` with `approval:manage`), vendor-agnostic core capability ports, and identical container portability across self-hosted Docker Compose, managed cloud, and customer-VPC BYOC remain unchanged.

## Consequences

- **Reliable responsiveness with idle database suspension:** Always-on Fly Machines eliminate cold-start `502` errors and MCP wake timeouts while event-driven outbox delivery and in-memory `nextWakeAt` scheduling let Neon Postgres 17 compute suspend to zero during quiet periods.
- **Stronger tenant security boundary:** Per-tenant custom Fly networks, zero public IP assignment, and stop-on-billing-freeze close lateral network exposure and direct-URL billing bypasses.
- **Ongoing discipline on background loops:** Every embedded scheduled job and worker loop in core and modules must provide an accurate `nextWakeAt` predictor and `wakeActions` declaration (or use a coarse interval well above the database auto-suspend window) so new features do not silently reintroduce idle Postgres polling.
- **Single-writer topology constraint:** Embedded `"event-driven"` mode relies on single-process mutation visibility (`OWNEVERYTHING_EMBEDDED_WORKER=1` or `OWNEVERYTHING_OUTBOX_MODE=event-driven`); bare self-hosted processes with both unset default to `"poll"`, and multi-replica deployments or external CLI writers require `OWNEVERYTHING_OUTBOX_MODE=poll` or `OWNEVERYTHING_EMBEDDED_WORKER=0` paired with standalone `pnpm worker` (`"poll"` mode).
- **Strict rollback ordering:** Release automation must always restore the Neon branch before reverting the Fly Machine OCI image tag.
