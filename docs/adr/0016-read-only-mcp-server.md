# 0016. A read-only MCP server started by an operator

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

The platform already has most of what an agent needs to discover and call
actions safely. Actions have typed contracts, and `ActionRegistry.describe()`
returns their JSON Schemas. The runtime enforces permissions, schemas,
read-only transactions for read actions and receipts for mutations. The
`Actor` type has an `agent` kind with an optional run ID. ADR 0007 calls the
discoverable schemas "a future API/MCP surface", and the roadmap names a
read-only MCP surface as an early, narrow agent step before agent
collaboration (proposal, "Next implementation sequence").

Today the only way an agent can act is the operator CLI (`pnpm crm execute`),
which takes its permissions from the environment and can run mutations. That
is full operator trust. Two standing decisions constrain anything narrower:

- ADR 0007: a principal and its permissions come from a trusted identity
  adapter, never from request JSON.
- ADR 0008, decision 5: the browser transport is a same-origin session
  transport, "not a service-token or public MCP API". ADR 0008 also leaves
  agent credential issuance out of scope.

The proposal (§6.6) adds that an agent sees only authorized content, is not a
human account in disguise (ADR 0012, decision 9), and that the tools and actions
it used must be recorded.

## Options considered

1. **MCP over HTTP on the web process with API tokens.** Reaches remote
   clients, but it is the public service-token API that ADR 0008 rules out.
   It would need token issuance, storage, rotation and revocation, which are
   agent identity work the roadmap has not designed yet.
2. **A separate stdio MCP server started by an operator.** The operator runs
   it on a machine they control with an explicit agent principal. It exposes
   read actions only. No network listener, no credential, and no change to
   the web process. Trust is the same as for the operator CLI, but narrower:
   reads only, and only the permissions named.
3. **Wait for the full agent identity system.** Avoids an interim mechanism,
   but agents get nothing until the roadmap's agent collaboration step lands,
   and the discovery contract stays untested by real MCP clients.

## Decision

Option 2. A new package, `@owneverything/mcp`, serves every read action as an
MCP tool over stdio for one agent principal that the operator fixes for the
life of the process. Mutations are not exposed in this release.

1. **An optional package.** `packages/mcp` depends only on
   `@owneverything/core`, `@owneverything/contracts` and the MCP TypeScript
   server SDK (`@modelcontextprotocol/server`, pinned exactly). It is server
   code, not a module, and the host (ADR 0013) does not depend on it. A
   customer repository that wants an MCP surface adds `@owneverything/mcp`
   as a dependency, plus a `scripts/mcp.ts` that passes its platform factory
   to the runner:
   `runMcpCli((url) => createPlatform(url, serverHost.plugins))`. The
   reference app and the customer template do this, and both start it with
   `pnpm --silent mcp`. A repository that leaves the package out ships no MCP
   code or SDK. Dependency-cruiser rules forbid the package from importing
   modules or the host, and forbid modules, core, contracts, the host, and
   application `src/` code from importing it; only `scripts/` entry points do.
2. **Tools are read actions.** Every registered action with `mutation: false`
   becomes a tool with the action's name (such as `crm.company.list`), its
   description, its input JSON Schema exactly as `describe()` publishes it,
   and the annotations `readOnlyHint: true`, `destructiveHint: false`,
   `idempotentHint: true` and `openWorldHint: false`. Calls go through
   `ActionRuntime.execute`, which checks the permission, validates the input,
   runs `authorize` and runs the handler in a read-only Postgres transaction.
   The transport does not validate or transform arguments itself. A call to
   a mutation or unknown name is a protocol error, as if the tool did not exist.
3. **The contract is still discoverable.** One resource,
   `owneverything://actions`, returns the full `describe()` output, including
   mutations, so an agent can read the contract of actions it cannot call.
4. **The principal comes from the operator.** At start-up the operator
   supplies the organization ID, agent ID, optional run ID and an explicit
   permission list (`OWNEVERYTHING_ORGANIZATION_ID`, `OWNEVERYTHING_AGENT_ID`,
   `OWNEVERYTHING_AGENT_RUN_ID`, `OWNEVERYTHING_PERMISSIONS`). The actor is
   `{ kind: "agent", id, runId }`. Nothing the MCP client sends can change the
   principal. The requested permissions are intersected with the permissions
   that read actions require. The server refuses to start without an explicit
   list, when a permission is known to the composition but guards no read
   action (for example `customer:write`), or when nothing remains after the
   intersection. A permission that no installed plugin declares is ignored and
   reported in the start-up log line, so one configuration can serve
   compositions with different plugins.
5. **Audit on stderr.** stdout is reserved for the MCP transport. Every tool
   call writes one JSON line to stderr with the time, organization ID, agent
   ID, run ID, tool, input size in bytes, outcome (`ok`, an `ActionError` code,
   `INVALID_INPUT`, `ERROR` or `UNKNOWN_TOOL`) and duration. A start-up line
   records the principal and the tool count; resource reads are logged too.
   Action receipts cover mutations only, so for reads this log is the only
   record. Keeping it is the operator's responsibility.
6. **Errors mirror the browser transport.** An `ActionError` is returned as a
   tool error with its code and message, invalid input as `INVALID_INPUT:
   Check the submitted fields`, and any other error as `Unable to complete the
   action`, as `actionErrorResponse` does in the web app.

## Trust boundary

This is still operator trust, not agent identity. Whoever can start the
process with database access chooses the agent ID and permissions, exactly as
with the operator CLI. The server issues no credentials, authenticates no one
and listens on no network port. Agent identities with a responsible human
owner, credential issuance, scoped resource grants, run records and approvals
remain roadmap work (proposal §6.6 and the agent collaboration step), and a
remote MCP transport needs its own decision once they exist.

Agents are not given human memberships (ADR 0012, decision 9). Actions that
require a live workspace member, such as Documents, Messaging and team
administration, therefore answer `FORBIDDEN` to an agent even when the
permission is granted. Extending those checks to agents needs the explicit
resource-access design the proposal calls for.

Write access is deliberately absent. It needs the approval model from the
roadmap's agent collaboration step: proposals a human reviews, permission
checks at execution time, and retry and takeover rules. A later ADR will
decide how mutations are exposed.

## Consequences

An operator can give a local agent, such as a coding assistant or an
evaluation harness, read access to one workspace without new credentials or
a public endpoint. MCP clients exercise the same contract that the browser,
CLI and plugins use, so gaps in descriptions or schemas become visible early.

The package is one more supported surface. Tool names, input schemas and the
resource follow the action contract and change with `PLUGIN_API_VERSION`; an
action rename is a breaking change for MCP clients too. Some clients
normalize characters such as `.` in tool names; the server publishes the
action name unchanged.

Every read action is listed, including ones the agent lacks permission for,
which return `FORBIDDEN`. Read-only policy actions guarded by write-named
permissions (`support.intake.*` uses `support:write`) are exposed like any
other read action. Granting that permission here allows only those reads; the
read-only transaction prevents writes even from a mislabelled action.

The audit log has no retention, shipping or tamper protection of its own; it
belongs with the operator's other process logs. The server uses the v2 SDK
line (`@modelcontextprotocol/server`; tests use `@modelcontextprotocol/client`).
`serveStdio` negotiates the protocol revision per connection, so 2025-era
clients and 2026-07-28 clients are both served. Tools use the SDK's low-level
`tools/list` and `tools/call` handlers because `registerTool` converts schemas
and validates arguments itself; that keeps the published schemas and the
runtime as the single validator, at the cost of following the SDK's
low-level contract (such as `projectCallToolResult`) across upgrades. SDK
upgrades stay contained in `packages/mcp`.
