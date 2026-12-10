# 0077. Hybrid progressive MCP tools for Personal AI Connections

- **Status:** Accepted
- **Date:** 2026-12-10
- **Extends:** ADR 0039 (HTTP MCP), ADR 0062 (Personal AI Connections), ADR 0064 (MCP tool names), ADR 0074 (agent-first surfaces), ADR 0076 (tools presented for a model).

## Context

ADRs 0074 and 0076 tightened individual tool schemas and default read results, but a Personal AI Connection on a workspace with every built-in app enabled still returned 315 tools totaling ~302,000 characters in `tools/list`. Clients that defer tool definitions handle a large catalog, but most MCP clients load every tool definition into every turn—consuming ~75,000 tokens up front or hitting hard client tool-count limits.

Restricting a Personal AI Connection to a subset of apps at connect time shrinks `tools/list`, at the cost of breaking cross-app requests until the member edits connection settings. An all-in-one workspace should let a member's AI client act across every enabled app permitted by their live role on the first turn without dumping hundreds of schemas into context.

## Options considered

1. **Restrict connections to a chosen subset of apps at connect time.** Shrinks `tools/list`, but adds setup friction and forces members back to settings whenever a request crosses into another app.
2. **Expose only generic meta-tools (`search`, `describe`, `call`).** Shrinks `tools/list` to ~4–5 tools, but adds extra round-trips even for the most frequent daily work (searching/creating/updating tasks, deals, tickets, docs, and memory) and blurs read/write/destructive client approval prompts if writes share one generic runner.
3. **Hybrid progressive disclosure: everyday direct tools plus safety-tiered discovery and execution meta-tools (chosen).** Keeps the ~16 highest-frequency tools directly in `tools/list` alongside 3–5 safety-tiered meta-tools (`actions_search`, `actions_describe`, `actions_read`, `actions_run`, `actions_run_destructive`) that expose 100% of permitted workspace and external integration actions on demand.

## Decision

Option 3.

1. **Automatic Hybrid disclosure for Personal AI Connections.** When `toolDisclosure` is `"auto"` (the default), a Personal AI Connection with more than `HYBRID_TOOL_THRESHOLD` (30) callable tools switches to Hybrid mode. Smaller installations, small test fixtures, and least-privilege Autonomous Agents (`oe_agent_`, `oe_run_`, stdio) continue to list their scoped tools directly unless `toolDisclosure: "hybrid"` is requested. Callers may override per HTTP request with `POST /api/mcp?tools=all` or `?tools=hybrid`.
2. **Everyday direct tools stay first-class.** Actions marked `agent.alwaysLoad` plus the built-in everyday set (`workspace.member.list`, `memory.entry.search`, `memory.entry.create`, `projects.project.list`, `projects.task.search`, `projects.task.get`, `projects.task.create`, `projects.task.update`, `crm.company.search`, `crm.deal.search`, `crm.deal.get`, `crm.deal.update`, `support.ticket.search`, `support.ticket.update`, `documents.document.search`, `documents.document.get`) remain directly in `tools/list` whenever the caller's live role and enabled apps permit them.
3. **Safety-tiered progressive discovery meta-tools.** Hybrid mode adds:
   - `actions_search` (`readOnlyHint: true`): searches all permitted workspace and enabled external tools by keyword, `app`, or `kind`, returning compact rows with `callVia` and `requiredFields`.
   - `actions_describe` (`readOnlyHint: true`): returns full descriptions, lean unwrapped input schemas (including ADR 0076 `detail` and AI defaults), optional `outputSchema`, and `callVia` for 1–10 permitted actions.
   - `actions_read` (`readOnlyHint: true`): runs permitted read actions (including ADR 0076 presentation and external read tools) and rejects mutations.
   - `actions_run` (`readOnlyHint: false, destructiveHint: false`): listed only when the caller holds at least one non-destructive mutation; rejects reads and rejects destructive or external-effect mutations.
   - `actions_run_destructive` (`readOnlyHint: false, destructiveHint: true, openWorldHint: true`): listed only when the caller holds at least one destructive, admin-callable, or external-effect mutation (including external write tools); rejects reads.
   Read-only members (such as Viewers) therefore receive only read-only tools and read-only meta-tools.
4. **Identical authority, idempotency, audit, and direct-call compatibility.** Every meta-tool execution flows through `ActionRuntime` with the caller's live principal, `retryKey` receipt scoping, ADR 0076 presentation, and canonical action audit logs (recording `via` alongside the canonical `tool` name). Security-administration actions remain excluded from discovery and execution. Direct `tools/call` by underscore or dotted name continues to work for all permitted actions.
5. **Surface budget ratchet.** On the default full-app workspace, Hybrid mode reduces `tools/list` from ~302,000 characters (315 tools) to ~31,500 characters (21 tools). `apps/web/scripts/mcp-surface.ts` ratchets `BUDGET.toolList` to 40,000 characters while continuing to verify all underlying zero-argument reads against default-result budgets.

## Consequences

- Any MCP client—whether or not it implements client-side tool search—receives a compact ~21-tool surface while retaining immediate access to 100% of permitted workspace apps, customer plugins, and external integration packs.
- Uncommon actions take one discovery/describe step before execution; common daily actions remain single-hop direct calls.
- Client approval prompts stay aligned with safety tiers because reads, internal writes, and destructive/external-effect writes use separate runner tools with accurate MCP annotations.
- Server-side read-only Code Mode remains a clean optional future extension on top of this same discovery layer rather than a prerequisite.
