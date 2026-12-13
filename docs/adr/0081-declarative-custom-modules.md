# 0081. Declarative Custom Modules (Zero-Build Workspace Mini-Apps)

- **Status:** Accepted
- **Date:** 2026-12-11
- **Extends:** ADR 0002 (Module isolation), ADR 0003 (Plugin architecture), ADR 0004 (Transactional outbox), ADR 0070 (Open integration packs), ADR 0073 (One app frame), ADR 0074 (Agent-first surfaces), ADR 0076 (Tools presented for a model)

## Context

OwnEverything supports two extension mechanisms today:

1. **Build-time plugins (`ServerPlugin` + `WebModule`)** which have full access to Postgres migrations, custom React views, and `ActionRuntime`, but require authoring TypeScript packages, packing archives, and building a new candidate installation.
2. **External Apps & Integration Packs (`app.json`)** which install at runtime with zero rebuilds and connect external HTTP/MCP services, but cannot declare workspace-owned records, native sidebar views, or bundled Business Memory playbooks.

Teams frequently need lightweight vertical modules—such as an Ideas & Feedback Triage queue, a Recruiting Pipeline, a Requests & Intake queue, a Vendor Renewal Tracker, or a Content Calendar—that live natively in the left app rail, persist structured records in Postgres, expose typed MCP tools to their AI clients and Autonomous Agents, carry a bundled Business Memory playbook, and provide 1-click record-level agent handoff buttons. Requiring a code fork or custom package build for these modules slows down iteration and prevents non-developers or Personal AI Connections from creating them on demand.

## Decision

1. **Core-owned declarative module substrate.** Add two core Postgres tables—`workspace_custom_modules` and `workspace_custom_records`—owned by the `workspace` core plugin and included in standard Postgres backups and restores.
2. **Typed, zero-code module specification (`CustomModuleSpec`).** A custom module is defined purely by validated JSON:
   - Identity & navigation: unique `slug` (checked against reserved built-in app and host route names), `name`, `singularName`, `keyPrefix` (for sequential human-readable keys like `IDEA-1`), `description`, and curated `icon`.
   - Views & schema: `defaultLayout` (`cards` | `board` | `table`), optional `statusField`, and up to 20 typed `fields` (`text`, `longtext`, `select`, `multiselect`, `number`, `boolean`, `url`, `date`).
   - Agent & workflow layer: up to 5 `agentActions` (record-level buttons with prompt templates that trigger an Autonomous Agent or copy a Personal AI prompt), an optional bundled `playbook` (synced to Business Memory on demand), and an optional `automationTemplate`.
3. **Single `ActionRuntime` spine, authority boundaries, and MCP exposure.**
   - All CRUD operations (`workspace.customModule.*` and `workspace.customModule.record.*`) execute through `ActionRuntime` with server-derived principals, RBAC (`app:manage` for module definitions; `custom-module:read` / `custom-module:write` for records), optimistic concurrency (`expectedVersion`), idempotency receipts, audit logs, and same-transaction outbox events (`workspace.customModule.changed`, `workspace.customRecord.changed`).
   - Creating, updating, enabling/disabling modules and managing records are `agentInvocable: true` for Personal AI Connections (`managedAgentCallable: false`), while `workspace.customModule.delete` is strictly `admin` / browser- and CLI-only (`agentInvocable: false`, `personalAiCallable: false`) to prevent AI connections from cascade-deleting module data.
   - Enabled custom modules share the workspace-wide `OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS` limit with enabled non-starter catalog apps under a transactional advisory lock.
   - List reads declare ADR 0076 `agent` presentations (`{ rows: [...] }`) so MCP tool budgets and structured results stay bounded without changing the raw action contract.
4. **Dynamic rail and workspace frame.** Enabled custom modules are returned in `workspaceStatus()` alongside `enabledApps`, appear automatically in the left app rail, mount at `/$module` in the standard workspace page frame (ADR 0073), and toggle on/off live from `/catalog` without rebuilding or restarting the server.
5. **No arbitrary code execution.** Because custom modules are declarative data validated against Zod contracts, they preserve strict security boundaries in both self-hosted and managed cloud workspaces.

## Consequences

- Workspace owners and Personal AI Connections can create, configure, enable, and disable new full-featured vertical modules live at runtime.
- Custom module data remains inside the workspace's owned Postgres database with full backup portability and live SSE invalidation.
- Modules needing custom React rendering, third-party SDK adapters, or custom SQL migrations continue to use the build-time `ServerPlugin` / `WebModule` contract.
