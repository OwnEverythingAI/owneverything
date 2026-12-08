# 0064. Underscore-normalized MCP tool names with dotted call compatibility

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0016 (Read-only MCP server), ADR 0039 (Remote agent credentials and an HTTP MCP transport)

## Context

ADR 0016 originally decided that `@owneverything/mcp` would publish OwnEverything's canonical dot-separated action names (such as `memory.entry.search` and `projects.task.list`) unchanged as MCP tool names in `tools/list`, noting that some clients normalize characters like `.` on their side.

In practice, MCP clients that enforce `[A-Za-z0-9_-]+` tool identifiers (including Antigravity) do not normalize dotted names on the client side — they drop parameter schemas (`parameters: null`) and keep every tool disabled. At the same time, existing remote plugins, external apps, and gateway clients (such as `callGatewayTool` in `modules/remote-plugins`) already call `tools/call` with canonical dotted action names.

## Options considered

1. **Keep dotted tool names in `tools/list`.** Preserves literal action names in MCP discovery, but breaks clients that disallow `.` in tool names.
2. **Rename all internal actions to underscores.** Avoids any mapping layer, but breaks the platform-wide `module.entity.verb` action naming contract across core, modules, and plugins.
3. **Publish `[A-Za-z0-9_-]` underscore names in `tools/list` and resolve both forms in `tools/call` (chosen).** Keeps internal action names unchanged while making `tools/list` universally compatible and `tools/call` backward-compatible.

## Decision

Option 3. `@owneverything/mcp` normalizes published MCP tool names at the transport boundary:

1. **Canonical `[A-Za-z0-9_-]` tool names in `tools/list`:** `toMcpToolName(actionName)` replaces any character outside `[A-Za-z0-9_-]` with `_` (for example, `memory.entry.search` becomes `memory_entry_search`). Collision detection rejects compositions where two distinct agent-callable actions map to the same normalized tool name.
2. **Dual resolution in `tools/call`:** `tools/call` resolves both the normalized underscore tool name (`memory_entry_search`) and the canonical dotted action name (`memory.entry.search`) to the underlying action, keeping existing programmatic callers working without change.
3. **Canonical action names everywhere else:** `owneverything://actions`, `ActionRuntime.execute`, idempotency receipts, and MCP JSON audit logs (`tool`) continue to use the canonical dotted action name (with unknown tool rejections auditing the caller-supplied `name`).

## Consequences

- MCP clients that require `[A-Za-z0-9_-]` tool identifiers (such as Antigravity) receive valid schemas and can enable and invoke every scoped OwnEverything tool.
- Existing `tools/call` integrations, external apps, and remote plugins using dotted action names continue to work unchanged.
- Action authors must avoid registering two distinct actions whose names differ only by `.` versus `_` (enforced eagerly when building the MCP tool table).
