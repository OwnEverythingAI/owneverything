# 0070. Open integration packs (`app.json` v2), federated external tools, and generic inbound webhooks

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0003 (Plugins are the customization contract), ADR 0004 (Postgres outbox for events), ADR 0016 (MCP server), ADR 0023 (Capability ports and adapter plugins), ADR 0039 (Remote agent credentials and HTTP MCP transport), ADR 0043 (Typed automations as configuration), ADR 0044 (Remote plugins and execution gateway), ADR 0061 (v0.5 reset), ADR 0062 (Personal AI Connections and operational authority boundaries), ADR 0063 (Bridge-first Slack notifications and scale-to-zero control plane boundaries), ADR 0064 (MCP-safe tool names)

## Context

External open-source and third-party tools across business operations (e-signatures, scheduling, product analytics, newsletters, surveys, workflow engines) will not ship bespoke OwnEverything npm plugins or host custom `/app.json` v1 callback services, and single-image managed workspaces cannot rebuild containers to install build-time `ServerPlugin` or `WebModule` packages.

Today, `ExternalAppManifest` (`app.json` v1) only pushes outbound event webhooks to an external service that calls back into `POST /api/mcp`. Meanwhile:

- `ConnectionKind: "mcp"` in `workspace_connections` is declared but unwired, so neither Autonomous Agents nor Personal AI Connections can invoke tools on external systems.
- `workspace_approvals` invokes static `ActionRegistry` actions synchronously inside a Postgres transaction, which cannot safely execute external HTTP/MCP calls without violating transaction boundaries and risking double-sends on retries.
- Inbound webhooks are hard-coded per vendor (`/api/github/events`, `/api/slack/events`, `/api/ops/alerts/$source`) rather than configurable per integration.
- `modules/automations` `buildCatalog()` accepts only static `PluginManifest.publishes` events with flat top-level fields.
- `WebModule` UI slots (`recordSections`, `commands`, `home`) require build-time React modules, leaving runtime apps without declarative record links or side-panel cards.

## Options considered

1. **Build-time `ServerPlugin` and Capability Port adapter per vendor.** Provides full flexibility, but requires container rebuilds, blocks runtime installation on single-image managed workspaces, and creates an unbounded per-vendor maintenance burden.
2. **MCP-only external federation.** Keeps a single protocol for outbound tool discovery and invocation, but leaves out the majority of open-source business tools that expose REST APIs without remote Streamable HTTP MCP servers (or ship only local stdio binaries unsafe to spawn in multi-tenant runtimes).
3. **Runtime `app.json` v2 Open Integration Packs with unified MCP + declarative HTTP tools, generic inbound webhooks, declarative record links, and a reserved `deploy` seam (chosen).** Works identically on self-hosted and managed deployments with zero container rebuilds, covers both MCP-native and REST-only tools safely, and cleanly separates runtime integration from optional companion-app deployment.

## Decision

Option 3:

1. **Backwards-compatible `app.json` v2 (`ExternalAppManifest` `schemaVersion: 2`):** Extend `ExternalAppManifest` with additive, optional sections alongside existing v1 `subscribes` and `requestedActions`:
   - `instance`: `defaultBaseUrl`, `baseUrlEditable`, and `healthCheck` (`method`, `path`).
   - `connection`: reuses `workspace_connections` (`api_key`, `basic`, `oauth2`, `mcp`, or `none`) with declarative `authInjection` (`header`, `basic`, or `query`) and typed configuration/secret `fields`.
   - `outbound`: supports both `mcpServer` (a Streamable HTTP MCP client wiring `ConnectionKind: "mcp"` with `tools/list` discovery) and declarative `httpTools[]` (`name`, `description`, `riskTier`, JSON Schema `inputSchema`, HTTP `request` template, bounded `response.pick` projection, and optional `link` creation/update).
   - `inbound.webhooks[]`: declares a verifier preset (`hmac_sha256_hex`, `standard_webhooks_svix`, `hmac_timestamp_v1`, `header_secret`, `bearer_token`), `deliveryIdPath`, `eventTypePath`, a safe dot/index `extract` flattening map, and optional `updateLink`.
   - `ui`: optional `navLink` and `recordCards[]` targeting `{ module, type }` rendered natively by the host without running third-party JavaScript.
   - `starterRecipes`: disabled-by-default Automation and Autonomous Agent role templates bundled with the pack.
   - `deploy?`: reserved optional companion deployment metadata (pinned OCI digest `image@sha256:...`, SPDX license allowlist, resource/Postgres/object-storage requirements, environment templates, and headless bootstrap hook) ignored by Stage 1 runtime execution and consumed by Stages 2 and 3.

2. **Two-phase external tool execution and unified MCP hub (ADR 0062 / 0064 parity):**
   - Enabled external tools are exposed to Autonomous Agents (`modules/agents`), Automations (`modules/automations`), and Personal AI Connections via `POST /api/mcp` using ADR 0064 MCP-safe tool names (`[A-Za-z0-9_-]`) while retaining canonical dotted names in audit and catalog records.
   - `read` external tools execute inline outside any database transaction with bounded timeouts and a 64 KiB response limit.
   - External write tools never execute inside `workspace_approvals` Postgres transactions. Instead, writes go through a static core action `workspace.externalTool.invoke` that inserts a `queued` row into `remote_external_tool_executions` inside `tx` (keyed by `approval:<id>` or the caller's retry key), and the unified worker executes the external HTTP or MCP call once outside `tx`, recording `succeeded`, `failed`, or `uncertain`, updating any declared external record link, and publishing `workspace.external_tool.completed`.
   - **Structural risk floor:** Any `httpTool` whose HTTP method is not `GET` or `HEAD` (and any unconfirmed external MCP tool) cannot be downgraded to `read` by a pack manifest and enforces at least `external_effect`. Autonomous Agent external writes pause in the Approvals Inbox by default; Personal AI Connections follow ADR 0062 operational equivalence (direct outbox execution with MCP `openWorldHint`/`destructiveHint` metadata and audit attribution) unless a workspace owner marks a specific high-blast-radius external tool as `always_approve`.

3. **Generic inbound webhooks and dynamic Automations catalog:**
   - A single workspace route `POST /api/hooks/<hookToken>` (authenticated by an unguessable 256-bit per-hook token alongside the configured verifier preset) backs inbound integrations with `remote_inbound_webhook_deliveries` idempotent deduplication, per-hook rate limits, cross-direction self-loop suppression, and deterministic `extract` flattening emitted as `ext.<appSlug>.<event>` onto `PostgresOutboxEventBus`.
   - `modules/automations` `buildCatalog()` extends dynamically to include installed integration packs' flat extracted event schemas and enabled external tool actions.
   - Stage 1 handles `POST /api/hooks/<hookToken>` directly on the workspace runtime. Managed scale-to-zero deployments can later insert a hash-only (`sha256(hookToken)`) durable Control Plane `webhook_inbox` and short synchronous pass-through behind the exact same URL without storing vendor webhook secrets or duplicating vendor signature verifiers in the Control Plane.

4. **Generic external record links (`workspace_external_links`):**
   - Core owns a `workspace_external_links` table attaching external objects (`externalAppId`, `externalType`, `externalId`, `title`, `status`, `badgeTone`, `deepLinkUrl`, `metadata`) to any `RecordReference` (`module`, `type`, `id`).
   - A single host-owned `RecordSection` renders linked external cards, status pills, and deep links across CRM, Projects, Support, and other modules without custom per-integration React bundles.

5. **Security and SSRF invariants:**
   - Extend `packages/core/src/security/outbound.ts` with `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS`, an explicit operator-configured `host:port` allowlist for self-hosted Docker Compose sibling containers (never set on managed cloud), while continuing to block link-local, cloud metadata, and internal mesh addresses unconditionally.
   - Enforce `redirect: "error"` on authenticated external tool requests, strict URL-encoding of all interpolated path and query parameters, origin locking against the workspace-configured `baseUrl`, 64 KiB response limits, secret scrubbing in receipts and logs, and untrusted-data framing around external payloads and tool outputs passed to agents.

6. **Lean remote catalog index with offline fallback:**
   - `/catalog` loads curated packs from a static `IntegrationCatalogIndex` (`catalog-index.json`: `id`, `version`, `schemaVersion`, `sha256`, `manifestUrl`, `trustTier`) via optional `OWNEVERYTHING_INTEGRATIONS_CATALOG_URL`, falling back automatically to a pinned bundled snapshot for offline and air-gapped self-hosted installations.
   - Owners may also import custom URL or JSON packs behind an explicit unverified trust review screen showing target hosts, HTTP methods, risk tiers, inbound hooks, and requested actions. Installed manifests are snapshotted in `remote_external_apps.manifest`; upstream catalog updates present an opt-in diff review rather than mutating installed packs silently.

7. **Three-stage rollout and hard declarative boundary:**
   - **Stage 1 (Connect Existing):** Ship `app.json` v2 runtime execution, outbound MCP + declarative HTTP tools, `/api/hooks/<hookToken>`, `workspace_external_links`, and initial curated reference packs (`documenso`, `calcom`, `listmonk`, `posthog`, `formbricks`, `n8n`).
   - **Stage 2 (Self-Hosted 1-Click Proof):** Populate the `deploy` block on license-safe Postgres-only (Class A) packs, add a `stack add` Compose generator that provisions dedicated databases and roles in `postgres:17`, runs headless bootstrap, and auto-wires the `app.json` v2 pack, expose OwnEverything's OAuth server as an OIDC IdP where freely supported upstream, and include companion databases and compose overrides in backup/restore.
   - **Stage 3 (Managed 1-Click Companion Provisioning):** Reuse the same `deploy` seam in the external Control Plane to provision isolated companion databases, runtimes, and subdomains with full-stack eject export. Keep distributed data-plane systems (Class C, such as ClickHouse/Kafka stacks) Connect-Existing only, and keep binary file streaming, complex multi-step orchestration, and stateful batch syncs in external workflow engines (e.g., n8n) or v1 External Apps rather than making `app.json` Turing-complete.

## Consequences

- Self-hosted and managed single-image deployments share one runtime integration contract (`app.json` v2), unlocking external open-source and third-party tools across Autonomous Agents, Automations, and Personal AI Connections without per-vendor TypeScript plugins or container rebuilds.
- Moving external writes behind `workspace.externalTool.invoke` and an outbox worker keeps `workspace_approvals` transactions short and prevents duplicate external side effects across retries, while requiring an explicit worker execution state (`uncertain`) and richer Approvals Inbox payload rendering for external tools.
- Keeping `app.json` strictly declarative avoids an untrusted expression sandbox in core, at the deliberate cost of routing binary uploads and multi-step ETL workflows to external workflow engines or v1 External Apps.
- Curated `deploy` blueprints in Stages 2–3 must remain restricted to license-safe Class A applications pinned by image digest with automated smoke checks so upstream version drift and licensing conflicts stay bounded.
