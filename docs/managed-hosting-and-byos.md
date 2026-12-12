# Managed Hosting Topology & Bring-Your-Own-Subscription (BYOS) Autonomy

> **Status:** Updated per [ADR 0082](adr/0082-always-on-fly-machines-and-idle-sleeping-neon.md). Primary single-tenant managed hosting uses **always-on Fly Machines** (per-tenant isolated private network, zero public IPs, stop-on-billing-freeze) paired with **idle-sleeping isolated Neon Postgres** driven by zero-idle-query embedded workers; **Fly.io Sprites** are reserved for on-demand isolated code/script execution sandboxes. Builds on [hosting.md](hosting.md), [agents.md](agents.md), [ADR 0039](adr/0039-remote-agent-credentials.md), [ADR 0061](adr/0061-v05-reset.md), [ADR 0063](adr/0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md), and [ADR 0082](adr/0082-always-on-fly-machines-and-idle-sleeping-neon.md).

---

## 1. Core Isolation Principle: Single-Tenant vs. Shared Multi-Tenant

As established in [hosting.md](hosting.md), self-hosted and managed deployments run the same Node application, Drizzle schema migrations, and plugin contracts—managed hosting must not create a second product fork.

To preserve clean data ownership, per-workspace blast-radius isolation, and straightforward ejection to self-hosting, managed hosting provisions **one always-on single-tenant Fly Machine (on an isolated per-tenant private network with zero public IPs) + one isolated Neon Postgres database per workspace/organization** rather than a multi-tenant shared application server and shared database.

| Topology | Data & Blast-Radius Ownership | Consumer AI Subscription (BYOS) Viability |
|---|---|---|
| **Shared multi-tenant SaaS server** (one app backend serving many organizations) | Shared process/storage boundary; requires strict cross-tenant RLS across every query and plugin | **Prohibited.** Never hold, pool, or proxy consumer OAuth sessions or flat-rate AI subscriptions for multiple organizations on a shared server |
| **Single-tenant managed instance** (one isolated Fly Machine on a dedicated private network + one isolated Neon Postgres DB per workspace) | Dedicated compute, dedicated private network, and dedicated database; straightforward backup/export and self-host handoff | **Supported via workstation/personal MCP or remote worker**; server-side 24/7 automation uses commercial API keys via `builtin` |

---

## 2. Per-Agent Tiered Runner Model (Solving 24/7 Autonomy)

A common misconception is that 24/7 autonomous loops require routing flat-rate personal coding subscriptions continuously on a cloud server. In practice, `modules/agents` assigns an `AgentRunner` adapter **per agent profile**, allowing workloads to be split by what they actually need:

- **24/7 Background Autonomy (`builtin` runner on commercial APIs / managed credits):**
  The default for Managed Cloud and **mandatory for multi-user teams and unattended server loops**. Continuous scheduled jobs, inbox/support triage, CRM updates, research, and monitoring run natively inside the workspace's `builtin` runner using commercial API tiers (customer BYOK keys or operator-managed credits across Google Vertex AI, AWS Bedrock, OpenAI, Anthropic, or OpenAI-compatible open-weight providers). This provides commercial Zero Data Retention (ZDR) / non-training guarantees, predictable metering via `agents_budgets`, zero seat-sharing risk, and full multi-user compliance.
- **Interactive Deep Work (External MCP clients over `POST /api/mcp`):**
  Individual users connect unmodified official desktop or CLI harnesses (such as Anthropic Claude Code, OpenAI Codex CLI, or Google Antigravity / `agy`) directly from their own workstation using scoped `oe_agent_` credentials ([ADR 0039](adr/0039-remote-agent-credentials.md)). Subscription credentials never leave the user's machine.

---

## 3. Paths for 24/7 Autonomy & BYOS (Ranked Cleanest to Most Constrained)

When a user's workstation lid closes, an inbound-only MCP client on that laptop goes offline. To separate Managed Cloud infrastructure from personal subscription-backed CLI execution cleanly, OwnEverything distinguishes three patterns:

| Path | Where the Official CLI Runs | Credentials & Egress IP Ownership | Team Support | ToS / Platform Risk Profile |
|---|---|---|---|---|
| **A. Managed Cloud + Customer-Owned Paired / Remote Runner** | Customer's own workstation (when paired/online) or personal always-on machine | 100% customer-owned | Control plane supports teams; personal local runner bound 1:1 to its human owner | **Lowest.** Cleanest managed option; zero consumer credentials on vendor servers |
| **B. Full Self-Hosting** | Customer's own Docker Compose, Render, or personal VPS | 100% customer-owned | Customer manages own deployment and seat boundaries | **Lowest.** Standard single-owner self-hosted pattern ([agents.md](agents.md)) |
| **C. Hosted Unattended Runtimes & Sandboxes (Commercial API Keys Only)** | Hosted Fly Machine (`builtin` runner) or Fly.io Sprite sandbox using commercial API keys / BYOK | Commercial API keys / managed credits; consumer subscriptions prohibited on hosted servers | Full multi-user team support | **Compliant.** Commercial terms & ZDR; personal CLI logins stay strictly on the user's paired workstation or interactive self-hosted session via MCP |

### Path A — Managed Cloud Control Plane + Customer-Owned Paired / Remote Runner
- The user runs OwnEverything on Managed Cloud (always-on Fly Machine + isolated Neon Postgres) for 24/7 web/MCP availability, database backups, `builtin` background agents, and team collaboration.
- For tasks bound to an individual user's own workstation and official local CLI (`claude`, `codex`, `gemini`, `ollama`), the paired desktop or personal worker connects outbound over HTTPS to `POST /api/mcp`, claims work scoped to that user's identity, and spawns the locally installed, unmodified CLI using the user's own interactive workstation login.
- Consumer OAuth credentials, `$HOME` session state, and local file access stay completely outside Managed Cloud infrastructure.

### Path B — Full Self-Hosting (Docker Compose / Render / User-Owned Cloud)
- The customer deploys OwnEverything onto infrastructure they control (such as `deploy/docker-compose.yml` or their own Render/Fly service) with persistent `$HOME` storage for interactive personal sessions connected via MCP.
- Unattended 24/7 or multi-user self-hosted automation belongs on commercial API keys via the `builtin` runner ([agents.md](agents.md)).

### Path C — Hosted Unattended Runtimes & Sandboxes (Commercial API Keys Only)
- Consumer/personal CLI logins (`claude`, `codex`, `agy` / `gemini`) are **not** run on hosted servers or in unattended server loops; they run only on the user's own paired workstation or an interactive self-hosted session connecting over **HTTP MCP** (`POST /api/mcp`).
- All hosted unattended automation—whether running inside a workspace's `builtin` runner or an isolated Fly.io Sprite sandbox—uses **commercial API keys** (customer BYOK keys or operator-managed provider credentials):
  1. **No hosted consumer subscriptions or token extraction:** Never extract consumer OAuth/session tokens, bypass vendor auth, or run consumer-subscription CLI loops on managed cloud servers.
  2. **Commercial APIs / BYOK for unattended & team loops:** Scheduled jobs, background triage, and multi-user server workflows run via `builtin` (or commercial-keyed sandboxes) with explicit `agents_budgets` caps and commercial data-handling terms.
  3. **Strict 1:1 personal CLI boundary:** Individual consumer logins remain strictly on the user's own workstation or interactive self-hosted session via MCP.

---

## 4. Frontier Lab Compliance Guardrails

Across Google (Antigravity Additional Terms of Service, Section 6), OpenAI (Codex / ChatGPT Terms), and Anthropic (Claude Code Commercial & Consumer Terms), architecture and product controls must preserve four standing invariants:

1. **Unmodified harnesses via supported interfaces only:** Connect to OwnEverything via standard MCP (`POST /api/mcp`), Agent Client Protocol (ACP), documented headless CLI invocations (such as `agy -p`), or official subagent calls using unmodified vendor binaries.
2. **No token extraction or raw API proxying:** Never extract consumer OAuth or long-lived session tokens for hosted/unattended loops, modify vendor binaries, or repurpose a CLI harness as a general-purpose inference proxy.
3. **Strict 1:1 individual-seat boundaries:** Never pool consumer subscriptions across multiple humans in a workspace, and never design or encourage multi-account rotation/cycling to circumvent usage caps or rolling rate limits.
4. **Commercial APIs / cloud platforms for teams and heavy SaaS loops:** Multi-member organizations, workloads requiring commercial ZDR/non-training agreements, and unattended high-frequency background automation belong on commercial API keys, Google Cloud Vertex AI, or AWS Bedrock via the `builtin` runner.

---

## 5. Reference Managed Topology: Always-On Fly Machines + Idle-Sleeping Neon Postgres

Because OwnEverything is already built around one installation and one Postgres database per organization, trusted in-process Node plugins, and full self-host portability, single-tenant managed infrastructure maps cleanly onto a minimal topology ([ADR 0082](adr/0082-always-on-fly-machines-and-idle-sleeping-neon.md)):

```text
                       +---------------------------------------------------+
                       |            Thin Control Plane + Edge Router       |
                       |  Signup · Billing · Subdomain Flycast Routing     |
                       |  Wave Rollout & Neon Branch Orchestrator          |
                       |  Scoped LLM Proxy · Stop-on-Freeze Enforcement    |
                       +-------------+-----------------------+-------------+
                                     | Private Flycast       | Provision API
                                     v (no public IP)        v
         +---------------------------------------+   +-----------------------------+
         |   Always-On Fly Machine (per org)     |   |   Neon Project (per org)    |
         | - Dedicated Fly app + private network |<->| - Isolated PG 17 database   |
         | - Unmodified OwnEverything Node app   |   | - Direct + -pooler URLs     |
         | - OWNEVERYTHING_EMBEDDED_WORKER=1     |   | - Auto-suspends when idle   |
         | - Zero idle DB queries (event-driven  |   | - Copy-on-write branching   |
         |   outbox + in-memory nextWakeAt)      |   | - PITR & clean pg_dump      |
         | - TCP liveness check (no DB health    |   +-----------------------------+
         |   poll); stopped on billing freeze    |
         +---------------------------------------+
                       |
                       | On-demand isolated code/script execution
                       v
         +---------------------------------------+
         |     Fly.io Sprites (Sandboxes)        |
         | - Ephemeral/on-demand microVM sandbox |
         | - Reserved for isolated scripts/tasks |
         +---------------------------------------+
```

- **Thin Control Plane & Edge Router (outside core OwnEverything):** Owns account onboarding, billing webhooks, custom subdomains, Edge Router traffic forwarding over private Flycast, workspace provisioning, staged rollouts, machine stop/start on billing freeze, and scoped LLM budget proxying. It never stores customer business records or loads third-party plugins, and it does not need to poll `fly-machines` tenants via `/api/internal/tick`.
- **One Always-On Fly Machine per workspace:** A dedicated Fly app on an isolated custom private network (never `"default"` and never shared with the Control Plane or other tenants), with **zero public IPs** and private Flycast routing only. Running always-on with `OWNEVERYTHING_EMBEDDED_WORKER=1` eliminates cold-start `502`s and wake-ticker complexity while keeping Postgres idle between active bursts.
- **One Neon Postgres Project per workspace:** Dedicated project-level database isolation (rather than shared-project tables or schema-per-tenant), separating compute from storage so idle databases auto-suspend compute after quiet periods while supporting copy-on-write branching, point-in-time recovery (PITR), pooled connections, and clean `pg_dump` export.
- **Fly.io Sprites for isolated sandboxes:** Reserved for on-demand isolated code and script execution sandboxes rather than primary web/MCP workspace hosting.

---

## 6. Architectural Wins & Trade-Offs (Pros and Cons)

### Pros / Architectural Wins

1. **Zero cold-start 502s with idle-sleeping Postgres:** Always-on Fly Machines respond immediately to browser tabs, webhooks, and `/api/mcp` clients without cold-wake delays, while event-driven outbox delivery and in-memory `nextWakeAt` scheduling issue zero idle DB queries so Neon Postgres compute suspends during quiet periods.
2. **Defense-in-depth tenant isolation:** Each workspace gets its own Fly app, custom private network, zero public IP addresses, and isolated Neon project—plus the Fly Machine is stopped outright when billing is frozen, eliminating direct-URL freeze bypasses.
3. **Safe community and custom Node plugins on Managed Cloud:** Per [hosting.md](hosting.md), plugins execute trusted Node code with the server process's privileges. On a shared multi-tenant app server, arbitrary third-party plugins cannot safely be enabled. Inside an isolated single-tenant Fly Machine wired to an isolated Neon project, a misbehaving plugin cannot reach other organizations' data or processes.
4. **Paired Neon branch + OCI image rollback:** Before a release rollout, the Control Plane creates a Neon copy-on-write branch and records the previous OCI image ref. On healthcheck failure or manual rollback, restoring the Neon branch **first** and then reverting the OCI image ref gives an atomic, schema-consistent undo point.
5. **Verifiable zero-lock-in ejection:** Exporting out of Managed Cloud does not require untangling shared multi-tenant schemas: a customer receives a `pg_dump` of their dedicated Neon database plus their workspace configuration and files, ready to boot directly in `deploy/docker-compose.yml` ([maintenance.md](maintenance.md)).

### Cons / Trade-Offs & Mitigations

1. **Disciplined zero-idle-query invariants in embedded workers:** Any background loop or health check that polls Postgres on a short interval keeps Neon awake continuously. *Mitigation:* Enforce event-driven `PostgresOutboxEventBus`, in-memory `nextWakeAt` wake predictors across host jobs and module worker loops, memory-cached `enabledApps`, and TCP-only container liveness checks.
2. **Fleet operations at scale:** Managing upgrades, failed migrations, and health verification across hundreds of isolated runtimes requires disciplined Control Plane tooling. *Mitigation:* Automate wave-based rollouts paired with pre-upgrade Neon branch snapshots, `GET /api/health` rollout gates, and ordered Neon-first rollback.

---

## 7. Critical Design Constraints & Fleet Rollout Mechanics

1. **Zero-idle-query embedded worker & TCP liveness checks (critical):**
   A polling worker or periodic `/api/health` SQL check prevents serverless Postgres compute from ever suspending during idle periods.
   - *Design requirement:* Always-on Fly Machines run `OWNEVERYTHING_EMBEDDED_WORKER=1` in `"event-driven"` mode: `PostgresOutboxEventBus` drains on boot, `publish()`, and `ActionRuntime` commits (arming a single one-shot timer only when failed rows await retry), while host jobs/workers cache `enabledApps` in memory and arm one-shot timers strictly from `nextWakeAt` predictors. Fly service checks use TCP on port `3000` (never HTTP `/api/health` polling). Self-hosted or scale-to-zero deployments that run `OWNEVERYTHING_EMBEDDED_WORKER=0` can still use `pnpm worker` (`"poll"` mode) or HMAC-authenticated `POST /api/internal/tick` ([hosting.md](hosting.md#scale-to-zero-post-apiinternaltick)).
2. **Neon `-pooler` vs. direct connections (`postgres.js` + Drizzle):**
   Neon's PgBouncer `-pooler` endpoint runs transaction pooling and does not preserve session state or default server-side prepared statements.
   - *Design requirement:* `createDb` automatically disables prepared statements (`prepare: false`) when targeting `-pooler` endpoints (or when `DATABASE_POOLER=1`), while `boot-migrate` uses `DATABASE_DIRECT_URL` (falling back to `DATABASE_URL`) for advisory locks, Drizzle boot migrations, and `pg_dump` exports.
3. **Secret isolation for operator-managed LLM credits:**
   Because community or customer plugins execute inside the tenant runtime with access to its environment, never inject platform-wide master API keys (Vertex AI, AWS Bedrock, OpenAI, Anthropic) into tenant Fly Machines.
   - *Design requirement:* Issue each workspace a scoped proxy token tied to hard spend caps enforced externally by a Control Plane LLM Proxy.
4. **Release tagging & safe fleet wave rollouts:**
   Decouple `main` pushes from automatic Managed Cloud and self-hosted upgrades by cutting immutable release tags from `main`:
   - Self-hosted installations pin an image tag in `deploy/docker-compose.yml` and never auto-upgrade unexpectedly.
   - Managed Cloud upgrades workspaces in staged waves:
     1. Snapshot a **Neon copy-on-write database branch** and record the previous OCI `imageRef`.
     2. Update the tenant Fly Machine to the target OCI `imageRef` (which runs Drizzle boot migrations via `DATABASE_DIRECT_URL`).
     3. Verify readiness once via `GET /api/health`.
     4. Promote on success, or **restore the Neon branch first and then revert the OCI `imageRef`** immediately on failure.

---

## 8. Portable Core & Evolution Path

- **Vendor-agnostic core:** Zero-idle-query outbox/scheduler mechanics, `-pooler` `prepare: false`, `DATABASE_DIRECT_URL` migrations, and `POST /api/internal/tick` live in standard Node + Postgres 17 core packages without cloud-vendor lock-in.
- **Managed Control Plane:** Orchestrates per-tenant isolated Fly Machines (no public IPs, Flycast routing, stop-on-freeze), isolated Neon Postgres projects with branch-first rollbacks, and on-demand Fly Sprites for isolated code/script sandboxes.
- **BYOS & Desktop extensions:** Paired desktop/workstation clients and customer-owned workers connect over `POST /api/mcp` with scoped `oe_agent_` credentials so personal subscriptions remain strictly on customer-owned hardware.
