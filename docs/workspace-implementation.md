# Workspace implementation and next steps

This describes the implemented **v0.5.0** workspace architecture, working
product surfaces, and runtime boundaries. For the v0.5 reset decisions, see
[ADR 0061](adr/0061-v05-reset.md).

## Architecture now in place

The application has explicit ports at the boundaries that need replacement.
Business behavior remains in module-owned actions and unified worker loops. The
reference host composes the same contracts available to a customer installation:

| Boundary | Contract and responsibility |
| --- | --- |
| Business commands and queries | Public actions validate inputs, current authority, app enablement (`workspace_apps`), and outputs. Mutations use retry receipts, expected versions where applicable, and transactional outbox events. |
| Cross-module behavior | Public actions and the event bus; modules do not import each other or read each other's tables. |
| Runtime App Catalog | Postgres-backed `workspace_apps` table gating routes, navigation, actions (`ActionRuntime`), event subscriptions, scheduled jobs, and default permissions at runtime with zero rebuilds. |
| Agent OS & Autonomy | Pluggable `AgentRunner` port (`builtin`, `webhook`, `cli`), Role Templates, risk tiers (`read`, `internal_write`, `external_effect`, `admin`), per-agent autonomy policies (`auto`, `approve`, `deny`), budgets/rate limits, and the non-blocking **Approvals Inbox** (`workspace_approvals`). |
| External providers & apps | Typed capability ports, adapter plugins, and standard **External App Manifests (`app.json`)** with signed outbound webhooks and role-/app-scoped `POST /api/mcp` callbacks. External calls run outside action transactions. |
| Browser records | Modules contribute authorized record views. The host supplies deep links, expandable sidebars, history, focus, and draft-navigation protection. |
| Workspace surfaces | Optional module contributions for Home and search. The host supplies bounded interfaces and module-namespaced URL state. |
| Forms and decisions | Optional host dialog and confirmation adapters provide the common expandable panel presentation without host imports in modules. |

These browser and runtime contracts are aligned to plugin API **0.5.0**,
documented in ADRs 0026–0032, 0060–0061, and
[the reference host guide](../apps/web/README.md). Existing modules can omit
optional contributions. Composition rejects invalid or duplicate extension
points.

Drizzle transactions remain explicit inside modules, as ADR 0023 requires.
Native plugins execute as trusted application code; untrusted external services
connect via `app.json` manifests, signed event webhooks, and scoped `/api/mcp`
credentials.

## Working product surfaces

| Surface | Implemented behavior |
| --- | --- |
| Home / Projects | Cross-project task queue; server-side text, ownership, status, and deadline filters; personal saved views; reviewed atomic bulk edits; project portfolio with complete progress counts; partial-patch `.update` mutations. Starter app (enabled by default). |
| Documents | Compact library, spaces in the shared sidebar, expandable creation and access-management panels, Markdown/revision/file capabilities, comment threads, and backlinks. Starter app. |
| Memory (Hermes) | Shared Business Memory (`fact`, `decision`, `playbook`, `learning`) with Postgres full-text search, workspace/customer/project scopes, optimistic concurrency, revision provenance, and optional Slack capture/replies. Starter app. |
| Agents | Unified Agent OS with Role Templates, `builtin` (Anthropic, OpenAI, OpenAI-compatible, Ollama), `webhook`, and `cli` runners, event/heartbeat/`@mention` triggers, monthly USD budgets, rate limits, risk-tier policies, and credentials (`oe_agent_` / `oe_run_`). Starter app. |
| App Catalog | Searchable catalog at `/catalog` managing starter apps (`projects`, `documents`, `memory`, `agents`), 10 opt-in built-in catalog apps, and 1-click `app.json` external apps. |
| Approvals Inbox | Review queue at `/approvals` for owners, and editors granted approval access ([approvals](approvals.md)), with single/batch approval, rejection notes, payload inspection, and atomic execution of intercepted `approve`-tier actions (`workspace.approval.*`). |
| Audit | Owner Audit page at `/audit` over action receipts, refused/failed attempts, and outbox events with date, actor, `runId`, prefix, outcome, and delivery filters, keyset paging, actor drill-in, per-record Activity panels, and retention windows (ADR 0060). |
| Record panels | Task, project, ticket, customer, contact, deal, document, message, memory entry, and inbox thread views. Related records open without losing the underlying page. |
| Workspace search | Independent Tasks, Tickets, Documents, Messages, and Memory entries sources with server queries, pagination, and current access checks. |
| Catalog Built-ins | Opt-in CRM, Support, Messaging, Calendar, Customer Inbox, GitHub intake, Ops alerts, Reports, Automations, and Remote Plugins / External Apps. |

## Try a substantial workspace

Follow [the populated preview guide](populated-preview.md) to create a dedicated
local database with 64 companies, 60 projects, 734 tasks, 97 tickets, 72 documents,
360 messages, and six calendars. `pnpm preview:seed` automatically enables the
catalog apps it populates via `workspace.app.enable`.

## Upgrade and verify

Use normal backup and [maintenance](maintenance.md) procedures before upgrading
a real installation. Build compatible packages and run `pnpm auth migrate` before
serving the new application. Each module owns append-only migrations. Disabling
an app in `/catalog` or removing a module does not delete its stored data.

Run these against a disposable PG17 database, sequentially where they share it:

```sh
DATABASE_URL=<disposable-postgres-url> pnpm check
pnpm build
pnpm test:e2e
DATABASE_URL=<disposable-postgres-url> pnpm test:e2e:auth
DATABASE_URL=<disposable-postgres-url> pnpm test:e2e:setup
DATABASE_URL=<disposable-postgres-url> pnpm test:plugin-packages
DATABASE_URL=<disposable-postgres-url> pnpm test:agent-management
DATABASE_URL=<disposable-postgres-url> pnpm test:operating-loop
```

See [plugin packages](plugin-packages.md),
[agent management](agent-management.md), and
[the Hero Loop specification](v1-operating-loop.md#acceptance-proof) for their
prerequisites and verification coverage.
