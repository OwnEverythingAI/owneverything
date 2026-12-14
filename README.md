# OwnEverything

**Software is free now. The open-source, AI-native business OS.**

Frontier models keep leaping ahead, so OwnEverything gives your business the deterministic layer underneath: one Postgres 17 schema (19 built-in apps across CRM, projects, support, docs, capture, outbound, broadcasts, billing, content studio, and structured Business Memory + Declarative Custom Modules), Hybrid MCP actions, delegated agent permissions, an Approvals Inbox, and an audit trail. Run it out of the box in two containers (`app` + `postgres`), via the Tauri Desktop app (Local Postgres 17 mode), or 1-click on Render with Claude, ChatGPT/Codex, Gemini, or any HTTP MCP client—unlocking apps at runtime with zero rebuilds and extending without forking.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/OwnEverythingAI/owneverything)

> **Status: v0.6.0 (Apache 2.0).** Starter installations ship with **Projects**, **Documents**, **Memory**, and **Agents** alongside **Workspace Pulse**, **App Catalog**, **Approvals Inbox**, **Notifications**, **Audit**, **Team**, and **Declarative Custom Modules**. Fifteen additional built-in applications (**CRM**, **Support**, **Capture**, **Outbound**, **Broadcasts**, **Billing**, **Studio**, **Messaging**, **Calendar**, **Inbox**, **GitHub**, **Ops**, **Reports**, **Automations**, and **Remote Plugins**) unlock in one click from `/catalog` at runtime.

---

## Why OwnEverything exists

Lean companies and small businesses routinely spend thousands per month stitching together a CRM, help desk, project tracker, wiki, shared inbox, automation tool, and separate AI sandboxes. Data fractures across vendors, permissions diverge, and you rent your own operating system forever.

OwnEverything consolidates the stack onto **one owned foundation**:

| Capability | Replaces | Built-in in OwnEverything |
| --- | --- | --- |
| **CRM & Pipeline** | HubSpot / Attio | Companies, contacts, deals, custom objects & lists, Kanban stages, forecasts, activity timelines |
| **Projects & Work** | Linear / Asana | Projects, cycles, milestones, triage, saved views, issue comments, dependencies |
| **Support & Inbox** | Zendesk / Help Scout / Front | Ticket queues, SLA timers, merges, customer email replies, Gmail & AgentMail inbox sync with approved sends |
| **Capture, Outbound & Broadcasts** | Typeform / Instantly / Mailchimp | Public lead forms (double opt-in + UTM), safe 1:1 sequences with reply-stop & pacing, bulk newsletters with RFC 8058 one-click unsubscribe |
| **Billing & Content Studio** | Stripe Invoicing / Buffer | Invoices with Stripe payment links & reconciliation, memory-grounded multi-channel drafting, editorial calendar, UTM builder |
| **Docs & Shared Memory** | Notion / Confluence | Collaborative pages, files, structured Business Memory (`fact`, `decision`, `playbook`, `learning`), guided **Interview me** onboarding |
| **Agent OS, Custom Modules & MCP** | Siloed AI bots & glue | Declarative Custom Modules, builtin/webhook/CLI agent runners with USD spend caps, non-blocking **Approvals Inbox**, Hybrid `POST /api/mcp`, and 1-click `app.json` integration packs |

### Core architectural guarantees

- **One runtime, every surface.** Browser UI, embedded worker loops, CLI commands, and `/api/mcp` tools all execute through `ActionRuntime` with server-derived principals, idempotency receipts, and risk-tier policy checks (`read`, `internal_write`, `external_effect`, `admin`).
- **Strict module isolation.** Modules under `modules/*` never import each other—they depend only on `@owneverything/core` and `@owneverything/contracts`, communicating through public actions and a transactional Postgres outbox (`pnpm check:boundaries` enforces this in CI).
- **Human-in-the-loop by default.** Internal reads and writes can run autonomously while external effects pause cleanly in the **Approvals Inbox** for human sign-off.
- **Portable ownership you can test.** Apache 2.0 licensed, Postgres 17 backed, one-command `pnpm backup export` / `restore`, and reproducible end-to-end acceptance proofs (`pnpm test:operating-loop`).

---

## Quickstart

### 1. Local preview (no database required, 60 seconds)

Requires Node 22.18+ (or 24+) and `pnpm` 10:

```sh
pnpm install
pnpm dev
```

Open `http://127.0.0.1:3000` to explore the workspace shell and App Catalog in local demo mode.

### 2. Self-host with Docker Compose (2 containers)

```sh
cp deploy/.env.example deploy/.env
# Set OWNEVERYTHING_PUBLIC_URL, OWNEVERYTHING_AUTH_SECRET (openssl rand -base64 48),
# OWNEVERYTHING_AGENT_ENCRYPTION_KEY (openssl rand -base64 32), and OWNEVERYTHING_PG_PASSWORD.
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs app
```

Copy the one-time setup code from the `app` logs and visit your URL to create the first workspace owner. Boot migrations and the embedded unified worker start automatically. See [`deploy/README.md`](deploy/README.md) for full production setup, backups, and upgrades.

### 3. Deploy to Render (1-click Blueprint)

Click **Deploy to Render** above (backed by [`render.yaml`](render.yaml)) to provision PostgreSQL 17 + the Docker web service with `/api/health` checks, boot migrations, and the embedded worker preconfigured.

---

## First 5 minutes after signing in

1. **Seed business memory (`/memory`):** Click **Interview me** to walk through 6 structured questions about your business, ICP, pricing, tone, priorities, and first workflow—saving reusable `fact`, `decision`, and `playbook` entries immediately.
2. **Unlock the apps you need (`/catalog`):** Enable **CRM**, **Support**, **Inbox**, **Calendar**, **Reports**, or **Automations** in one click with zero rebuilds.
3. **Connect a model provider (`/agents`):** Add **Google Gemini**, **Anthropic**, **OpenAI**, **OpenAI-compatible**, or local **Ollama**—curated models pre-fill exact model IDs and token rate estimates automatically.
4. **Connect your favorite AI assistant via MCP (`/agents → Registered agents`):** Register an agent, click **Select CRM + Memory**, issue a credential, and click **Copy MCP config with credential** to work with your CRM, Projects, and Memory directly from any HTTP MCP client.

---

## Repository layout

```text
apps/web            Reference installation: TanStack Start + React 19 + Nitro server, runtime gating, unified worker.
apps/desktop        Tauri v2 Desktop app: Paired Mode cockpit + embedded Postgres 17 Local Mode + Local-to-Cloud migration.
packages/host       Web shell, Workspace Pulse, App Catalog, Approvals Inbox, Audit, Notifications, Team, Custom Modules, CLI/backup tools.
packages/core       ActionRuntime, PostgresOutboxEventBus, two-tx email dispatch chokepoint, workspace_apps, workspace_approvals, auth, audit.
packages/contracts  Leaf Zod schemas for actions, events, AgentRunner, Business Memory, app.json manifests.
packages/mcp        HTTP (POST /api/mcp) & stdio Hybrid MCP server with progressive tool disclosure (oe_agent_ / oe_run_).
modules/*           Starter: projects, documents, memory, agents.
                    Catalog: crm, support, capture, outbound, broadcasts, billing, studio, messaging, calendar, inbox, github, ops, reports, automations, remote-plugins.
examples/           Reference extensions (examples/reference-external-app/, examples/onboarding-handoff/).
templates/customer  Downstream customer repository template aligned to PLUGIN_API_VERSION 0.5.0.
deploy/             Two-container Docker Compose (app + postgres), Dockerfile, production runbook.
render.yaml         One-click Render Blueprint (Postgres 17 + Docker web service).
docs/               Guides, operational runbooks, and architecture decision records (docs/adr/).
```

---

## Developing & verification

Docker is needed for Postgres integration and end-to-end tests:

```sh
# Start an isolated local Postgres 17 instance
OWNEVERYTHING_PG_PORT=55432 docker compose -p owneverything-dev -f deploy/docker-compose.yml up -d --wait postgres

pnpm typecheck          # TypeScript across all workspaces
pnpm check:boundaries   # Enforce module isolation rules (ADR 0002)
DATABASE_URL=postgres://owneverything:owneverything@localhost:55432/owneverything_test pnpm check
```

Verify the full **v0.5 operating loop** end to end against a fresh Postgres 17 database and production build:

```sh
DATABASE_URL=postgres://owneverything:owneverything@localhost:55432/owneverything_test pnpm test:operating-loop
```

---

## Guides & Architecture

Every significant architectural decision lives in [`docs/adr/`](docs/adr/) (see [ADR 0061](docs/adr/0061-v05-reset.md) for the v0.5 architecture):

- **Agents & Providers:** [Agents guide](docs/agents.md) and [Agent management guide](docs/agent-management.md)
- **Shared Business Memory:** [Memory guide](docs/conversation-memory.md)
- **MCP Transport:** [MCP guide](docs/mcp.md)
- **External Connections & Brokers:** [Connections guide](docs/connections.md)
- **External Apps (`app.json`) & Remote Plugins:** [Remote plugins guide](docs/remote-plugins.md) and [`examples/reference-external-app/`](examples/reference-external-app/)
- **CRM, Projects & Support:** [CRM guide](docs/crm.md), [Projects & onboarding](docs/projects-and-onboarding.md), [Support guide](docs/support.md)
- **Team, Docs, Inbox, Ops & Reports:** [Team access](docs/team-access.md), [Approvals](docs/approvals.md), [Documents](docs/documents.md), [Inbox](docs/inbox.md), [Ops](docs/ops.md), [GitHub](docs/github.md), [Calendar](docs/calendar.md), [Reports](docs/reports.md)
- **Deployment & Maintenance:** [Deploy guide](deploy/README.md), [Maintenance runbook](docs/maintenance.md), [Authentication](docs/authentication.md)

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md). Licensed under the **Apache License 2.0** ([LICENSE](LICENSE), [NOTICE](NOTICE)).
