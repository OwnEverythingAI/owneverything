# Operating loop design and v0.5 Hero Loop proof

**Status:** updated for **v0.5.0** ([ADR 0061](adr/0061-v05-reset.md)). Earlier
v0.4 sections referencing `deploy/pulumi/`, OpenTelemetry/ClickHouse, `Customize`,
and the source workspace were superseded by ADR 0061; the historical release is
preserved at git tag `archive/v0.4`.

## Thesis

A company should be able to run its operations and AI team in one self-hosted
system without stitching together disconnected SaaS tools or handing unrestricted
credentials to autonomous models:

1. Start with a lean workspace (**Projects**, **Documents**, **Memory**, **Agents**)
   and unlock additional capabilities (**CRM**, **Support**, **Inbox**, etc.) in
   one click from the runtime **App Catalog** — zero rebuilds.
2. Instantiate agents from data-driven **Role Templates** with explicit USD
   budgets, rate limits, and risk-tier autonomy policies (`read` / `internal_write`
   = `auto`, `external_effect` = `approve`, `admin` = `deny`).
3. Wake agents on transactional outbox events, heartbeats, or `@mentions`; let
   them search and update **Hermes Shared Business Memory** and internal records
   autonomously (with partial-patch `.update` safety).
4. Intercept any `external_effect` action cleanly into the **Approvals Inbox**
   without blocking the agent turn, execute it atomically when a human approves,
   and record full actor + `runId` attribution in **Audit**.
5. Export and restore the entire workspace cleanly via `pnpm backup`.

## Acceptance proof (`pnpm test:operating-loop`)

`pnpm test:operating-loop` ([`tests/operating-loop/`](../tests/operating-loop/))
runs the **v0.5 Hero Loop** end to end against two uniquely named PostgreSQL 17
databases and the unmodified production server
(`apps/web/.output/server/index.mjs`) with embedded workers enabled
(`OWNEVERYTHING_EMBEDDED_WORKER=1`). Only external interfaces run as local
`127.0.0.1` HTTP servers (an OpenAI-compatible LLM endpoint and a signed webhook
receiver); `ActionRuntime`, `PostgresOutboxEventBus`, `workspace_apps`,
`workspace_approvals`, `POST /api/mcp`, and embedded worker loops run live.

| Step | What it proves |
| --- | --- |
| 1 | Starter defaults: `projects`, `documents`, `memory`, `agents` enabled; `/crm`, `/support`, `/inbox` return `404` and their actions return `403`. |
| 2 | 1-click runtime enable: `workspace.app.enable` unlocks `crm`, `support`, and `inbox` on the live server with zero rebuilds; routes immediately return `200` and actions succeed. |
| 3 | Role Templates, budgets & policy: validates a local `openai_compatible` connection via the embedded worker, instantiates `support-triager` (`builtin`) and an observer (`webhook`) with monthly USD cap, rate limits, and tiered autonomy policy. |
| 4 | Event wakeup & scoped `POST /api/mcp`: `support.ticket.create` publishes `support.ticket.created`, waking both agents via the embedded outbox; `POST /api/mcp` `tools/list` exposes only role-/app-scoped tools (excluding disabled apps and `admin` actions). |
| 5 | Hermes Shared Business Memory: agent searches seeded playbook (`memory.entry.search`), creates and updates entries (`memory.entry.create`, `.update`), recording `createdByKind: "agent"`, `createdRunId`, and version revisions. |
| 6 | Autonomous internal writes & partial-patch `.update`: agent executes `crm.company.update`, `crm.deal.update`, `support.ticket.update`, `support.note.create`, `projects.task.create`/`.update`, and `inbox.reply.save`, preserving all omitted fields. |
| 7 | Non-blocking Approvals Inbox pause: agent calls `inbox.reply.approve` (`riskTier: "external_effect"`), receiving `{ status: "pending_approval", approvalId }` while completing the run cleanly (`status: "completed"`); reply stays `"draft"`. |
| 8 | Atomic human approval: owner calls `workspace.approval.approve`, executing `inbox.reply.approve` atomically (`approval:<id>`), queueing the reply, and emitting `workspace.approval.resolved`. |
| 9 | Full attribution & secret hygiene: `workspace.audit.list` and `workspace.audit.events` record agent + `runId` vs human actors; DB tables, responses, and server logs contain zero plaintext secrets. |
| 10 | Backup/restore & live MCP revocation: `pnpm backup export` and `restore` preserve enabled apps, memory, approvals, audit, and `oe_agent_` MCP reads; disabling `crm` immediately revokes `crm.*` tools over MCP and returns `404` on `/crm`. |

Run it locally as described in [CONTRIBUTING](../CONTRIBUTING.md#operating-loop-proof),
or via **Actions → Extended acceptance → Run workflow**.
