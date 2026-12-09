# Managed Hosting Topology & Bring-Your-Own-Subscription (BYOS) Autonomy

> **Status:** Proposed architecture direction (pre-ADR). Captures the target single-tenant managed hosting direction (Fly.io Sprites + isolated Neon Postgres) and compliant 24/7 Bring-Your-Own-Subscription (BYOS) autonomy model. Builds on [hosting.md](hosting.md), [agents.md](agents.md), [ADR 0039](adr/0039-remote-agent-credentials.md), and [ADR 0061](adr/0061-v05-reset.md).

---

## 1. Core Isolation Principle: Single-Tenant vs. Shared Multi-Tenant

As established in [hosting.md](hosting.md), self-hosted and managed deployments run the same Node application, Drizzle schema migrations, and plugin contracts—managed hosting must not create a second product fork.

To preserve clean data ownership, per-workspace blast-radius isolation, and straightforward ejection to self-hosting, the managed hosting direction evaluates **one isolated Fly.io Sprite + one isolated Neon Postgres database per workspace/organization** rather than a multi-tenant shared application server and shared database.

| Topology | Data & Blast-Radius Ownership | Consumer AI Subscription (BYOS) Viability |
|---|---|---|
| **Shared multi-tenant SaaS server** (one app backend serving many organizations) | Shared process/storage boundary; requires strict cross-tenant RLS across every query and plugin | **Prohibited.** Never hold, pool, or proxy consumer OAuth sessions or flat-rate AI subscriptions for multiple organizations on a shared server |
| **Single-tenant managed instance** (one isolated Fly.io Sprite + one isolated Neon Postgres DB per workspace) | Dedicated compute + dedicated database; straightforward backup/export and self-host handoff | **Supported via MCP / remote worker**, with an optional **single-user-only** local CLI mode under strict vendor-compliance guardrails |

---

## 2. Per-Agent Tiered Runner Model (Solving 24/7 Autonomy)

A common misconception is that 24/7 autonomous loops require routing flat-rate personal coding subscriptions continuously on a cloud server. In practice, `modules/agents` assigns an `AgentRunner` adapter **per agent profile**, allowing workloads to be split by what they actually need:

- **24/7 Background Autonomy (`builtin` runner on commercial APIs / managed credits):**
  The default for Managed Cloud and **mandatory for multi-user teams**. Continuous scheduled heartbeats, inbox/support triage, CRM updates, research, and monitoring run natively inside the workspace's `builtin` runner using economical commercial API tiers (customer BYOK keys or operator-managed credits across Google Vertex AI, AWS Bedrock, OpenAI, Anthropic, or OpenAI-compatible open-weight providers). This provides commercial Zero Data Retention (ZDR) / non-training guarantees, predictable metering via `agents_budgets`, zero seat-sharing risk, and full multi-user compliance.
- **Interactive Deep Work (External MCP clients over `POST /api/mcp`):**
  Individual users connect unmodified official desktop or CLI harnesses (such as Google Antigravity / `agy`, OpenAI Codex CLI, or Anthropic Claude Code) directly from their own workstation using scoped `oe_agent_` credentials ([ADR 0039](adr/0039-remote-agent-credentials.md)). Subscription credentials never leave the user's machine.

---

## 3. Three Paths for 24/7 BYOS Autonomy (Ranked Cleanest to Most Constrained)

When a user's workstation lid closes, an inbound-only MCP client on that laptop goes offline. To provide true 24/7 execution backed by personal AI subscriptions cleanly, OwnEverything separates Managed Cloud infrastructure from subscription-backed CLI execution across three paths:

| Path | Where the Official CLI Runs | Credentials & Egress IP Ownership | Team Support | ToS / Platform Risk Profile |
|---|---|---|---|---|
| **A. Managed Cloud + Customer-Owned Remote Worker** | Customer's own always-on machine (home server, desktop, or personal VPS) | 100% customer-owned | Control plane supports teams; remote worker bound 1:1 to its human owner | **Lowest.** Cleanest managed option; zero consumer credentials on vendor servers |
| **B. Full Self-Hosting** | Customer's own Docker Compose, Render, or cloud container | 100% customer-owned | Customer manages own deployment and seat boundaries | **Lowest.** Standard single-owner self-hosted pattern ([agents.md](agents.md)) |
| **C. Dedicated Single-User Managed Sandbox (Fly.io Sprite)** | Workspace's isolated Fly.io Sprite (`cli` runner) | Managed host runtime & shared cloud egress | **Strictly single-user workspaces only** | **Highest.** Requires strict guardrails; vulnerable to cloud egress heuristics or vendor policy shifts |

### Path A — Managed Cloud Control Plane + Customer-Owned Remote Worker *(Proposed Future Addition)*
- The user runs OwnEverything on Managed Cloud (Fly.io Sprite + Neon Postgres) for always-on hosting, database backups, web shell, `builtin` background agents, and team collaboration.
- For tasks the user specifically wants executed by their own AI subscription while their laptop is closed, a lightweight outbound daemon (working name: `owneverything-worker`) runs on their own always-on hardware (for example, a home mini-server or personal VPS).
- The daemon authenticates outbound over HTTPS to `POST /api/mcp`, claims queued work scoped to that user's registered agent identity (`oe_agent_` / `oe_run_`), and spawns the locally installed, unmodified official CLI (`agy`, `codex`, or `claude`), reporting completion via `agents.run.complete`.
- Consumer OAuth credentials, `$HOME` session state, and network egress stay completely outside Managed Cloud infrastructure.

### Path B — Full Self-Hosting (Docker Compose / Render / User-Owned Cloud)
- The customer deploys OwnEverything onto infrastructure they control (such as `deploy/docker-compose.yml` or their own Render/Fly service) with persistent `$HOME` storage.
- The embedded `cli` runner invokes unmodified official binaries directly inside their own environment while omitting raw API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) so configured CLIs authenticate cleanly against the user's own session ([agents.md](agents.md)).

### Path C — Dedicated Single-User Managed Sandbox (Optional Power-User Mode on Fly.io Sprite)
- Because each Managed Cloud workspace runs inside an isolated Fly.io Sprite rather than a shared multi-tenant app process, a single-user Sprite behaves structurally like a private remote dev box.
- Even with strict single-tenant compute and database isolation, enabling the `cli` runner with consumer subscriptions inside a Managed Cloud Sprite is treated strictly as an optional power-user toggle with three mandatory guardrails:
  1. **Unmodified official binaries & native user auth only:** Run only unmodified official CLIs via documented interactive/device-code flows triggered directly by the user. Never extract raw OAuth tokens, disable built-in auth, or expose an inference proxy.
  2. **Hard-gated to single-user workspaces:** Consumer plans license one individual human. Never enable hosted subscription-backed CLI runners on multi-member workspaces or pool one login across team members.
  3. **Graceful fallback to `builtin` API runners:** Treat this mode as secondary to commercial APIs/credits so shared datacenter egress IP throttling or tighter vendor rules on headless consumer loops cannot break core 24/7 autonomy.

---

## 4. Frontier Lab Compliance Guardrails

Across Google (Antigravity Additional Terms of Service, Section 6), OpenAI (Codex / ChatGPT Terms), and Anthropic (Claude Code Commercial & Consumer Terms), architecture and product controls must preserve four standing invariants:

1. **Unmodified harnesses via supported interfaces only:** Connect to OwnEverything via standard MCP (`POST /api/mcp`), Agent Client Protocol (ACP), documented headless CLI invocations (such as `agy -p`), or official subagent calls using unmodified vendor binaries.
2. **No token extraction or raw API proxying:** Never extract consumer OAuth tokens for direct HTTP calls from custom loops, modify vendor binaries, or repurpose a CLI harness as a general-purpose inference proxy.
3. **Strict 1:1 individual-seat boundaries:** Never pool consumer subscriptions across multiple humans in a workspace, and never design or encourage multi-account rotation/cycling to circumvent usage caps or rolling rate limits.
4. **Commercial APIs / cloud platforms for teams and heavy SaaS loops:** Multi-member organizations, workloads requiring commercial ZDR/non-training agreements, and unattended high-frequency background automation belong on commercial API keys, Google Cloud Vertex AI, or AWS Bedrock via the `builtin` runner.

---

## 5. Reference Managed Topology: Fly.io Sprites + Neon Postgres

Because OwnEverything is already built around one installation and one Postgres database per organization, trusted in-process Node plugins, and full self-host portability, single-tenant managed infrastructure maps cleanly onto a minimal three-piece topology:

```text
                       +-----------------------------------------------+
                       |           Thin Control Plane (1 app)          |
                       |  Signup · Billing · Subdomain Router          |
                       |  Cron Heartbeat Ticker · Scoped LLM Proxy     |
                       |  Wave Rollout & Checkpoint Orchestrator       |
                       +-----------+-----------------------+-----------+
                                   | HTTPS wake / tick     | Provision API
                                   v                       v
         +-----------------------------------+   +---------------------------+
         |      Fly.io Sprite (per org)      |   |  Neon Project (per org)   |
         |  - Firecracker microVM isolation  |<->|  - Isolated Postgres DB   |
         |  - Unmodified OwnEverything app   |   |  - Direct + -pooler URLs  |
         |  - Persistent disk (plugins/files)|   |  - Idle compute -> zero   |
         |  - Warm/Cold sleep (~0s/1-2s wake)|   |  - 1-sec PITR / branching |
         |  - ~1-sec filesystem checkpoints  |   |  - Clean pg_dump export   |
         +-----------------------------------+   +---------------------------+
```

- **Thin Control Plane (outside core OwnEverything):** Owns account onboarding, billing webhooks, custom subdomains, workspace provisioning, fleet rollouts, a central cron heartbeat schedule table, and a scoped LLM budget proxy. It never stores customer business records or loads third-party plugins.
- **One Fly.io Sprite per workspace:** A hardware-isolated Firecracker microVM with its own Linux kernel running the identical OwnEverything Node image, durable volume storage for uploaded files and installed plugins, and a dedicated HTTPS endpoint. When idle, Sprites transition automatically to Warm (~30 seconds idle, ~100–500 ms wake) and Cold (~1–2 second wake on inbound HTTP traffic), dropping active compute charges to zero while asleep.
- **One Neon Postgres Project per workspace:** Dedicated project-level database isolation (rather than shared-project tables or schema-per-tenant), separating compute from storage so idle databases scale compute to zero while supporting copy-on-write branching, point-in-time recovery (PITR), pooled connections, and clean `pg_dump` export.

---

## 6. Architectural Wins & Trade-Offs (Pros and Cons)

### Pros / Architectural Wins

1. **Scale-to-zero economics on both compute and Postgres:** Traditional single-tenant SaaS incurs flat idle compute and database overhead per inactive workspace. Combining Fly.io Sprites with Neon lets idle compute on both tiers drop to zero while retaining durable disk and database storage.
2. **Safe community and custom Node plugins on Managed Cloud:** Per [hosting.md](hosting.md), plugins execute trusted Node code with the server process's privileges. On a shared multi-tenant app server, arbitrary third-party plugins cannot safely be enabled. Inside an isolated Firecracker Sprite wired to an isolated Neon project, a misbehaving plugin cannot reach other organizations' data or processes—avoiding a custom WASM/isolate sandbox rewrite.
3. **~1-second paired rollback for upgrades and plugin installs:** Fly.io Sprites snapshot the full filesystem in roughly one second, and Neon branches Postgres copy-on-write in roughly one second. Paired together before a release rollout or plugin installation, upgrades have an atomic filesystem-and-database undo point.
4. **Verifiable zero-lock-in ejection:** Exporting out of Managed Cloud does not require untangling shared multi-tenant schemas: a customer receives a `pg_dump` of their dedicated Neon database plus an archive of their Sprite's plugin configuration and files, ready to boot directly in `deploy/docker-compose.yml` ([maintenance.md](maintenance.md)).
5. **Fast automated provisioning:** Onboarding webhooks can branch or initialize a golden schema in Neon and boot a Sprite from a pre-warmed application snapshot within seconds.

### Cons / Trade-Offs & Mitigations

1. **Cold wake latency (~1–2 seconds after deep idle):** Workspaces that sit completely idle incur a ~1–2 second wake delay on the first HTTP request or webhook (vs. ~100–500 ms from Warm). *Mitigation:* Acceptable for an internal Business OS, and high-activity workspaces can opt into keeping their Sprite warm during working hours.
2. **Dependency on a newer infrastructure primitive (Fly Sprites):** Relying directly on proprietary platform primitives inside application code would create lock-in. *Mitigation:* Keep OwnEverything core strictly standard Node + standard Postgres (`Dockerfile` + `DATABASE_URL`) and confine Fly Sprites and Neon orchestration to the thin Control Plane, making the underlying host swappable (standard Fly Machines, Render, Railway, or cloud container services).
3. **Fleet operations at scale (100+ workspaces):** Managing upgrades, failed migrations, and health verification across hundreds of isolated runtimes requires disciplined Control Plane tooling. *Mitigation:* Automate wave-based rollouts paired with pre-upgrade snapshots and `/api/health` gates—still far simpler and lower blast-radius than securing multi-tenant RLS across untrusted plugins.

---

## 7. Critical Design Constraints & Fleet Rollout Mechanics

1. **Embedded worker polling vs. scale-to-zero (critical):**
   Running `OWNEVERYTHING_EMBEDDED_WORKER=1` polls Postgres continuously inside the Node process, which prevents both the Fly.io Sprite and Neon compute from ever suspending to zero.
   - *Design requirement:* Run Managed Cloud Sprites with `OWNEVERYTHING_EMBEDDED_WORKER=0` and call the HMAC-authenticated drain endpoint `POST /api/internal/tick` ([hosting.md](hosting.md#scale-to-zero-post-apiinternaltick)). The Control Plane maintains the global schedule index (`workspace_id`, `next_run_at`); when a scheduled agent heartbeat (`agents_profiles`) is due or an inbound webhook arrives, the Control Plane hits the Sprite over HTTPS, Fly wakes the Sprite, the Sprite wakes Neon, drains due outbox and agent jobs once, and returns so both tiers fall back asleep after idle timeout. Interactive web mutations similarly trigger an inline or short-lived outbox drain without keeping a permanent polling loop alive.
2. **Neon `-pooler` vs. direct connections (`postgres.js` + Drizzle):**
   Neon's PgBouncer `-pooler` endpoint runs transaction pooling and does not preserve session state or default server-side prepared statements.
   - *Design requirement:* Configure `postgres.js` with `prepare: false` when targeting pooled endpoints (`DATABASE_URL`), while supporting a separate `DATABASE_DIRECT_URL` (falling back to `DATABASE_URL`) for Drizzle boot migrations (`entrypoint.mjs`) and `pg_dump` exports.
3. **Secret isolation for operator-managed LLM credits:**
   Because community or customer plugins execute inside the Sprite process with access to its environment, never inject platform-wide master API keys (Vertex AI, AWS Bedrock, OpenAI, Anthropic) into customer Sprites.
   - *Design requirement:* Issue each Sprite a workspace-scoped proxy token tied to hard spend caps enforced externally by a Control Plane LLM Proxy (or Fly Sprite credential connectors).
4. **Release tagging & safe fleet wave rollouts:**
   Decouple `main` pushes from automatic Managed Cloud and self-hosted upgrades by cutting immutable release tags from `main`:
   - Self-hosted installations pin an image tag in `deploy/docker-compose.yml` and never auto-upgrade unexpectedly.
   - Managed Cloud upgrades workspaces in staged waves (**canary -> single-user -> team workspaces**):
     1. Create a paired **Sprite filesystem checkpoint + Neon database branch**.
     2. Pull the target release tag on the Sprite and execute Drizzle migrations via `DATABASE_DIRECT_URL`.
     3. Verify readiness via `GET /api/health`.
     4. Promote on success, or restore the Sprite checkpoint and Neon branch immediately on failure.

---

## 8. Phased Implementation Path & Open Validation Items

- **Phase 1 — Vendor-agnostic core preparation:** The on-demand `POST /api/internal/tick` drain path exists ([hosting.md](hosting.md#scale-to-zero-post-apiinternaltick)); add `DATABASE_DIRECT_URL` / pooler (`prepare: false`) support in core OwnEverything so any scale-to-zero host works without vendor lock-in.
- **Phase 2 — Thin Control Plane MVP (separate package/repo):** Implement provisioning via the Neon and Fly Sprites APIs, custom subdomain routing, the central heartbeat ticker, scoped LLM budget proxying, and staged wave rollouts with pre-upgrade checkpoints.
- **Phase 3 — Ecosystem & BYOS extensions:** Wire 1-click plugin install rollbacks using Sprite checkpoints, and build the lightweight outbound `owneverything-worker` daemon for customers running 24/7 personal subscriptions on their own hardware.

### Open Validation Checklist

- **Neon project vs. branch-from-template limits:** Confirm Neon API rate limits, per-organization project caps, and cold-start timings when provisioning one Neon project per workspace.
- **Networking & `web_fetch` SSRF boundaries:** Verify per-workspace TLS routing and Sprite private-network egress filtering around `web_fetch` and third-party webhook connectors.
- **Remote Worker protocol (`owneverything-worker`):** Specify the outbound claim/heartbeat/completion handshake over `POST /api/mcp`, scoped `oe_agent_` / `oe_run_` tokens, and `agents.run.complete`.
