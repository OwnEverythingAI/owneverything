# 0083. Safe app defaults and approval-gated app enablement over MCP

- **Status:** Accepted
- **Date:** 2026-12-12
- **Supersedes:** Narrowly supersedes the `workspace.app.*` browser/CLI-only clause of ADR 0062 (Personal AI Connections and operational authority boundaries) for app enablement, disablement, and explicitly allowlisted safe non-secret defaults.

## Context

ADR 0062 kept all `workspace.app.*` actions in the browser- or operator-CLI-only `admin` tier. While secret credentials, outbound webhook URLs, integration routing identifiers, and security toggles (`workspace.app.configure`) must remain strictly out of reach of MCP clients and prompt injection, blocking app enablement (`workspace.app.enable`, `workspace.app.disable`) and benign workspace onboarding defaults (such as default project key prefixes, currencies, time zones, or SLA hours) forced workspace owners and onboarding agents out of MCP during routine setup.

## Options considered

1. **Keep all `workspace.app.*` actions browser/CLI-only.** Preserves simplicity, but prevents owner Personal AI Connections and approval-gated agents from enabling built-in apps or setting basic onboarding defaults over MCP.
2. **Expose `workspace.app.configure` directly over MCP.** Unacceptable because `workspace.app.configure` writes sealed secrets, SSRF-sensitive URLs, and security toggles.
3. **Split safe app enablement and allowlisted defaults from `workspace.app.configure` (chosen).** Expose `workspace.app.enable`, `workspace.app.disable`, and a dedicated `workspace.app.configureDefaults` action at `external_effect`, while keeping `workspace.app.configure` strictly `admin` (`agentInvocable: false`, `personalAiCallable: false`).

## Decision

Option 3. `workspace.app.enable`, `workspace.app.disable`, and `workspace.app.configureDefaults` are reclassified to `riskTier: "external_effect"` with `agentInvocable: true`, `managedAgentCallable: true`, `personalAiCallable: true`, `alwaysRequireAgentApproval: true`, and per-request `approvalSummary` (`reviewIndividually: true`).

- **Owner-only authority:** `liveOwnerOrManagedAgent` permits direct execution only for live workspace `"owner"` members (including owner Personal AI Connections) and restricts autonomous agent requests to enabled owner-managed agents (`requireManagedAgent` with `role === "owner"`), re-checking that any approver (`ctx.approvedBy`) is also a live `"owner"`.
- **Mandatory agent approval:** `alwaysRequireAgentApproval: true` forces autonomous agent calls (`actor.kind === "agent"` without `approvedBy`) to pause as `pending_approval` even when an agent's autonomy policy sets `external_effect` or an action override to `"auto"` (while preserving explicit `"deny"`).
- **Allowlisted non-secret defaults:** `workspace.app.configureDefaults` accepts only `APP_CATALOG` fields explicitly marked `safeDefault: true` (validated synchronously for type and semantics before approval queueing) and never writes or alters `encryptedSecrets`, `secretKeys`, or secret AAD `version`. `workspace.app.configure` remains strictly `riskTier: "admin"`, browser/CLI-only.

## Consequences

- Workspace owners can enable/disable catalog apps and configure safe onboarding defaults from a Personal AI Connection, and owner-managed agents can propose those changes into the Approvals Inbox with clear individual summaries.
- Secrets, webhook URLs, routing identifiers, and security toggles remain unreachable through MCP (`workspace.app.configure` stays blocked and `configureDefaults` rejects any non-`safeDefault` or `secret` field).
- Any future addition to `safeDefault: true` in `APP_CATALOG`, or any new consumer of `safeDefault`, must be reviewed for privacy, cost, and SSRF impact.
