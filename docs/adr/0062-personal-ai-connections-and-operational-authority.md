# 0062. Personal AI Connections and operational authority boundaries

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0039 (Remote agent credentials and HTTP MCP transport), ADR 0058 (Workspace-registered agent identities), ADR 0061 (v0.5 reset)

## Context

OwnEverything serves two distinct AI interaction modes on one shared business system of record:

1. **Interactive member work** from external MCP clients (such as Claude, ChatGPT, Codex, and Antigravity) where a person already chats, summarizes, and runs day-to-day operations rather than using a built-in general chat box.
2. **Asynchronous delegated operations** carried out by configured Autonomous Agents (research, proposals, outreach, triage, and workflow jobs) that must run under strict budgets and pause external effects in the Approvals Inbox.

Previously, `POST /api/mcp` authenticated only owner-registered agent credentials (`oe_agent_`) and leased run credentials (`oe_run_`). Members could not self-serve a personal MCP connection inheriting their own role and private resources, and forcing humans to switch back to a browser tab solely to resolve an approval created unnecessary friction for an MCP-first workflow. Conversely, granting unrestricted human equivalence over MCP would allow a prompt injection in external content to permanently take over a workspace (for example, inviting an attacker as an owner or issuing backdoor credentials).

## Options considered

1. **Bounded delegation (browser-only approvals and external effects).** Personal MCP allows only reads and internal writes; external effects and approval resolution require the browser. Maximizes isolation against prompt injection, but breaks the MCP-first experience by forcing a browser trip for every approval.
2. **Full human equivalence.** Personal MCP executes every action the member's role allows, including team membership changes, vault secrets, and credential issuance. Zero friction, but allows a single prompt injection to permanently compromise workspace security boundaries.
3. **Operational human equivalence (chosen).** Separate Personal AI Connections from Autonomous Agents and keep only workspace security-administration mutations browser-only.

## Decision

Option 3. OwnEverything establishes three distinct authority classes over `ActionRuntime`:

1. **Personal AI Connections (Operational Human Equivalence):** Any signed-in member can self-serve a personal MCP connection via either a revocable personal token (`oe_user_`, working identically on local Docker Compose and hosted deployments) or standard MCP OAuth 2.1 (PKCE) backed by the same member-scoped token model. It inherits the member's live role and private resources (private document spaces, private channels, and `member`-scoped connections) and may execute operational `read`, `internal_write`, `external_effect`, `approval:manage` (inspect, edit, approve, reject), and non-admin operational triggers (such as triggering an already-configured Autonomous Agent or refreshing a mailbox sync). High-impact MCP tools carry explicit destructive/open-world hints and require exact `expectedVersion` checks, and every action is audited with both the member identity and the Personal AI Connection channel.
2. **Workspace Security Administration (Browser / CLI Only):** Actions that alter permanent workspace security boundaries — team membership and role changes (`team.*`), workspace connection vault secret writes (`workspace.connection.*`), credential issuance/rotation (`workspace.agentCredential.*`), model provider keys and budget caps (`agents.provider.*`, `agents.budget.*`), and app/external-app installation (`workspace.app.*`, `external-apps.*`) — remain browser- or operator-CLI-only and are never callable through MCP.
3. **Autonomous Agents (Bounded Background Workers):** Configured operational workers (`oe_agent_` / `oe_run_`) remain subject to explicit resource grants, monthly spend caps, and rate limits, pause `external_effect` actions in the Approvals Inbox by default, and can never call `approval:manage` or security-administration actions.
4. **Deterministic Web Control Plane:** Home (`/`) remains a zero-LLM deterministic surface (Workspace Pulse, Approvals Inbox, and enabled apps) rather than competing with external AI clients as a general chat box or LLM daily-digest engine.

## Consequences

- Members can run day-to-day operations — including inspecting, editing, and resolving Approvals Inbox items and delegating work to Autonomous Agents — directly from their preferred MCP client without opening the web app.
- Prompt injection through an external message cannot permanently hijack workspace membership, OAuth/API secrets, or spend limits.
- Implementation work will add member-scoped MCP credentials (`oe_user_`) and MCP OAuth 2.1 to `@owneverything/mcp` and `@owneverything/core`, reclassify `agents.run.trigger` and `inbox.mailbox.sync` out of security-admin/approval-blocked tiers for Personal AI Connections, and add edit-before-approve support on `workspace_approvals`.
