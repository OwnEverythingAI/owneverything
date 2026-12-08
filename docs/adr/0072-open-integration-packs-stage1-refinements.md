# 0072. Open integration pack Stage 1 refinements: discriminated v2 schema, curated POST reads, approve-by-default tools, MCP tool pinning, and opt-in webhook allowlists

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0070 (Open integration packs, federated external tools, and generic inbound webhooks), ADR 0002 (Module isolation), ADR 0062 (Personal AI Connections and operational authority boundaries), ADR 0064 (MCP-safe tool names)

## Context

Reviewing ADR 0070 against the existing v1 `ExternalAppManifest` contract (`packages/contracts/src/remote-plugins.ts`), ADR 0002 module boundaries, and core operational workflows surfaced five concrete gaps that should be locked before Stage 1 implementation:

1. **Direction inversion between v1 and v2:** `ExternalAppManifest` v1 models a callback server receiving pushed events (`baseUrl` required, `webhookPath` defaulted to `/webhook`). In v2, OwnEverything is primarily the client calling outbound tools and receiving inbound webhooks. Treating v2 as flat optional fields on v1 blurs validation rules.
2. **`POST`-based read APIs vs. the structural risk floor:** Read-only analytics and GraphQL endpoints (for example, PostHog HogQL queries) use HTTP `POST`. A blanket rule classifying every non-`GET`/`HEAD` tool as `external_effect` blocks automated read-only queries. At the same time, remote MCP `tools/list` responses are mutable and can inject prompt text if descriptions or schemas change silently after enablement.
3. **High-blast-radius external writes on Personal AI Connections:** Under ADR 0062 operational equivalence, Personal AI Connections execute mutations directly unless an owner manually opts a tool into `always_approve`. External actions with irreversible blast radius (sending e-signature envelopes, launching bulk newsletters, payments, or destructive deletes) should default to human review out of the box, with explicit workspace-role gating and an execution status readback for queued calls.
4. **Inbound webhook wake budgets and concrete loop suppression:** Enabling every declared inbound webhook automatically invites chatty traffic on scale-to-zero workspaces. In addition, actor markers from ADR 0043 do not survive a round trip through third-party systems without an explicit correlation and short-window suppression rule.
5. **ADR 0002 module ownership:** Core actions (`workspace.externalTool.*`) cannot import from `modules/remote-plugins`, nor can `modules/agents`, `modules/automations`, or `packages/mcp` import from `modules/remote-plugins`.

## Decision

Refine ADR 0070 Stage 1 implementation as follows:

1. **Discriminated union for `schemaVersion: 1 | 2`:** Parse `ExternalAppManifest` as a discriminated union of `ExternalAppManifestV1` (`schemaVersion: 1`, defaulted when omitted) and `OpenIntegrationPackV2` (`schemaVersion: 2`), sharing installation, snapshot, and lifecycle plumbing. Keep `deploy?` optional and ignored by Stage 1 execution until Stage 2 populates Class A self-hosted blueprints.
2. **Curated `verifiedRead` override and MCP tool hash pinning:**
   - Keep the structural risk floor (`non-GET/HEAD >= external_effect`) for all unverified/custom packs.
   - Allow `verifiedRead: true` on `POST` `httpTools[]` **only** for audited `trustTier: "curated"` packs (or explicit owner confirmation during custom pack review) so audited read-only query APIs remain `riskTier: "read"`.
   - When an owner enables or confirms external MCP tools discovered via `tools/list`, persist a SHA-256 digest of each tool's canonical `{ name, description, inputSchema }`. If upstream `tools/list` drifts from the pinned hash, mark the tool as requiring owner re-confirmation before agents or Personal AI Connections may invoke it.
3. **Pack-declared `defaultApproval: "always_approve"`, explicit RBAC, and status readback:**
   - Allow `httpTools[]` and MCP tool declarations to specify `defaultApproval: "always_approve" | "auto"`. Curated packs mark high-blast-radius tools (external sends, broadcasts, payments, deletes) with `defaultApproval: "always_approve"`, seeded into `AgentAutonomyPolicy` on install (and toggleable by workspace owners) and enforced for both Autonomous Agents and Personal AI Connections.
   - Gate external tool access by live workspace role (`viewer` may call `read` tools; `editor` and `owner` may invoke write tools, subject to approval policy).
   - `workspace.externalTool.invoke` returns `{ status: "queued", executionId }` (or `{ status: "pending_approval", approvalId }` when gated). Expose a static read action `workspace.externalTool.status` plus `workspace.external_tool.completed` outbox/SSE invalidation so interactive callers and the UI observe completion deterministically.
4. **Opt-in inbound webhooks, event allowlist, and deterministic loop suppression:**
   - Inbound webhook endpoints (`POST /api/hooks/$hookToken`) start disabled at install until a workspace owner explicitly enables one or more event types in `enabledEvents[]`. Unlisted events return `202` ignored without publishing onto the outbox.
   - Outbound `httpTools[]` requests include `X-OwnEverything-Origin-Workspace` and `X-OwnEverything-Correlation-Id` headers (when compatible with target CORS/API rules) and record a short-TTL suppression fingerprint `(organizationId, appId, externalType, externalId, action)` for 10 seconds. Inbound webhooks drop self-originated echoes via header match, suppression fingerprint match, or hop depth exceeding `maxHops: 2`.
5. **Contract ports for ADR 0002 compliance:**
   - Core defines static actions (`workspace.externalTool.invoke`, `workspace.externalTool.status`, `workspace.externalLink.*`) and delegates storage/execution to `@owneverything/contracts` ports (`ExternalToolPort` alongside `ExternalAppPort`) implemented by `modules/remote-plugins`.
   - `modules/agents`, `modules/automations`, and `packages/mcp` discover and invoke external tools and dynamic webhook event schemas exclusively through those contract ports.

## Consequences

- `POST`-based analytics and GraphQL read tools work smoothly in curated packs without weakening SSRF or untrusted-pack risk floors.
- High-blast-radius external writes pause in the Approvals Inbox by default for both Autonomous Agents and Personal AI Connections until an owner explicitly relaxes the override.
- External MCP tool schema/description pinning closes silent upstream prompt-injection drift.
- Opt-in webhook allowlists and explicit loop-suppression rules protect workspace wake budgets and prevent infinite webhook ping-pong.
- All cross-module interactions remain strictly ADR 0002 compliant and verified by `pnpm check:boundaries`.
