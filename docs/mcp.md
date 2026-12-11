# MCP server

`@owneverything/mcp` lets an MCP client — an external assistant, `webhook` / `cli`
agent runner, `app.json` external app, or operator evaluation harness — interact
with one workspace through the same `ActionRuntime` that the browser, CLI, and
plugins use. [ADR 0016](adr/0016-read-only-mcp-server.md) records the
operator-started stdio server. [ADR 0039](adr/0039-remote-agent-credentials.md)
and [ADR 0061](adr/0061-v05-reset.md) add the HTTP transport (`POST /api/mcp`),
`agentInvocable` mutations, risk-tier approval interception, and role-/app-scoped
tool filtering.

## What it is

- A **stdio** process that an operator starts on a machine they control. The
  MCP client launches it as a subprocess and talks to it over stdin and stdout.
  Remote agents, `cli` runners, and `app.json` external apps use the
  [HTTP transport](#http-transport) instead.
- **Reads, plus `agentInvocable` mutations, dynamically scoped.** Every read
  action (`mutation: false`) and every mutation marked `agentInvocable: true`
  (such as `memory.entry.*`, `projects.task.*`, `support.ticket.*`,
  `crm.company.*`, `crm.deal.*`, and `inbox.reply.*`) is exposed when permitted
  by the agent's role, `allowedActions`, autonomy policy, and enabled workspace
  apps (`workspace_apps`). Over `POST /api/mcp`, `tools/list` dynamically filters
  to the agent's permitted tools (typically 10–25 tools, or fewer when tightly
  scoped to specific actions/permissions) rather than exposing disabled apps or
  admin actions. Calls run through `ActionRuntime`; actions configured as
  `approve` in the agent's autonomy policy return `{ status: "pending_approval",
  approvalId }` via `structuredContent` and queue in the Approvals Inbox.
- **One fixed agent principal.** The operator sets the organization, agent ID,
  optional run ID and permissions when starting the process. Every call runs
  as `{ kind: "agent", id, runId }` with those permissions. The MCP client
  cannot change them.
- **Discoverable.** The resource `owneverything://actions` returns the full
  action contract from `describe()`, including mutations, so an agent can read
  what exists even when it cannot call it.

## What it is not

- Not agent authentication, for the stdio process. Whoever starts it with
  database access chooses the agent identity and its permissions, as with
  `pnpm crm`. This is operator trust. Credentials exist only for the HTTP
  transport.
- Not a network service. The stdio process opens no port. Do not wrap it in an
  HTTP bridge: use the [HTTP transport](#http-transport), which authenticates
  each request with a revocable credential.
- Not general write access. Only mutations a plugin marks `agentInvocable`
  are callable, and only with a permission that guards them.
- Not a human account. Unregistered operator agents cannot read Documents or
  Messaging or administer the team, even when the permission string is granted.
  CRM, Projects, Support and `workspace.*` reads retain their operator trust
  model. Separately registered [managed agents](agents.md) are constrained by
  live resource grants: they can read only their selected project and granted
  page/channel resources. A disabled or cross-workspace managed identity cannot
  fall back to unregistered operator access in Projects. The MCP server does
  not run a model.

## Environment

| Variable | Required | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | yes | The installation's Postgres database. Migrations must already have run. |
| `OWNEVERYTHING_ORGANIZATION_ID` | yes | The workspace to read. Use the same value as the web app. |
| `OWNEVERYTHING_AGENT_ID` | yes | A stable identifier for the agent. It appears in the audit log and in `ctx.actor`. |
| `OWNEVERYTHING_AGENT_RUN_ID` | no | Identifies one run or session of that agent. |
| `OWNEVERYTHING_PERMISSIONS` | yes | Comma-separated read permissions, for example `customer:read,person:read,deal:read`. |

The permission list is intersected with the permissions that read actions and
agent-invocable mutations require. The server refuses to start when the list is
missing or empty, when it contains a permission that guards no such action
(such as `customer:write`), or when nothing remains after the intersection. A permission that no installed
plugin declares is ignored and reported in the start-up log line. The viewer
role's read permissions are a reasonable starting point:
`customer:read,person:read,member:read,deal:read,project:read,support:read`.

The process never runs migrations and never starts the outbox worker. It
closes its database pool on SIGINT, SIGTERM or when the client closes stdin.

## Starting it from a checkout

After `pnpm install --frozen-lockfile`:

```sh
export DATABASE_URL='postgres://owneverything:owneverything@127.0.0.1:5432/owneverything'
export OWNEVERYTHING_ORGANIZATION_ID='local-example'
export OWNEVERYTHING_AGENT_ID='local-reader'
export OWNEVERYTHING_PERMISSIONS='customer:read,person:read,deal:read'
pnpm --silent mcp
```

Always pass `--silent`: pnpm otherwise prints a script header on stdout, which
breaks the MCP stream. Everything else the process prints goes to stderr.

### MCP client configuration

Clients that use an `mcpServers` JSON file (for example Claude Code's
`.mcp.json`) can launch it directly. `--dir` points pnpm at the checkout, so
the client's working directory does not matter:

```json
{
  "mcpServers": {
    "owneverything": {
      "command": "pnpm",
      "args": [
        "--silent",
        "--dir", "/path/to/owneverything",
        "--filter", "@owneverything/web",
        "exec", "tsx", "scripts/mcp.ts"
      ],
      "env": {
        "DATABASE_URL": "postgres://owneverything:owneverything@127.0.0.1:5432/owneverything",
        "OWNEVERYTHING_ORGANIZATION_ID": "local-example",
        "OWNEVERYTHING_AGENT_ID": "local-reader",
        "OWNEVERYTHING_PERMISSIONS": "customer:read,person:read,deal:read"
      }
    }
  }
}
```

Codex reads the same settings from TOML in `~/.codex/config.toml`:

```toml
[mcp_servers.owneverything]
command = "pnpm"
args = ["--silent", "--dir", "/path/to/owneverything", "--filter", "@owneverything/web", "exec", "tsx", "scripts/mcp.ts"]
env = { DATABASE_URL = "postgres://owneverything:owneverything@127.0.0.1:5432/owneverything", OWNEVERYTHING_ORGANIZATION_ID = "local-example", OWNEVERYTHING_AGENT_ID = "local-reader", OWNEVERYTHING_PERMISSIONS = "customer:read,person:read,deal:read" }
```

The database URL contains a password. Keep the configuration file out of
shared repositories, or set the variables in the environment the client
inherits instead.

### From the tools image

The release `tools` image runs operator commands through `pnpm`, so the same
server starts with `--silent mcp`. Keep stdin open (`-i`) and do not allocate
a TTY:

```json
{
  "mcpServers": {
    "owneverything": {
      "command": "docker",
      "args": [
        "run", "-i", "--rm", "--network", "host",
        "-e", "DATABASE_URL",
        "-e", "OWNEVERYTHING_ORGANIZATION_ID",
        "-e", "OWNEVERYTHING_AGENT_ID",
        "-e", "OWNEVERYTHING_PERMISSIONS",
        "ghcr.io/<owner>/<repo>:vX.Y.Z-tools",
        "--silent", "mcp"
      ],
      "env": {
        "DATABASE_URL": "postgres://...",
        "OWNEVERYTHING_ORGANIZATION_ID": "your-workspace-id",
        "OWNEVERYTHING_AGENT_ID": "reporting-agent",
        "OWNEVERYTHING_PERMISSIONS": "customer:read,deal:read"
      }
    }
  }
}
```

With the Compose stack, run the `tools` image on the Compose network (`deploy_default`) with the stack's database and organization settings; see
[deploy/README.md](../deploy/README.md#unified-worker-and-operator-commands).

## Audit log

stdout carries only MCP messages. Each tool call writes one JSON line to
stderr:

```json
{"time":"2026-10-27T12:00:00.000Z","organizationId":"local-example","agentId":"local-reader","runId":null,"transport":"stdio","event":"mcp.tool.call","tool":"crm.company.list","inputBytes":2,"outcome":"ok","durationMs":14}
```

`outcome` is `ok`, an action error code (`FORBIDDEN`, `NOT_FOUND`, `CONFLICT`,
`INVALID_INPUT`), `ERROR` for an unexpected failure, or `UNKNOWN_TOOL` for a
name that is not an exposed tool. Inputs and results are not logged.
A start-up line (`mcp.start`) records the principal, any ignored permissions
and the tool count, and reads of the actions resource are logged as
`mcp.resource.read`.

Action receipts record mutations only, so this log is the only record of what
an agent read. Agent-invocable mutations also get ordinary receipts and events
with the agent as actor. Capture the process's stderr and keep it with your other
operator logs; most MCP clients write a server's stderr to their own log files.

## Errors

A tool error contains the action error's code and message, for example
`FORBIDDEN: Missing permission: member:read`. Invalid input names each
rejected field and what is wrong with it, never a value, so a model can correct
the call: `INVALID_INPUT: conditions.0.operator: Invalid option: expected one
of "equals"|"notEquals"`. Up to eight fields are listed. Any other failure
returns `ERROR: Unable to complete the action` without internal detail, as the
browser transport does. A call to an unmarked mutation or an unknown tool is an
MCP protocol error.

## Tool schemas

A tool's input schema is the action's published JSON Schema with two kinds of
detail removed ([ADR 0074](adr/0074-agent-first-surfaces.md)): a `pattern`
that only restates the `format` beside it, such as the expression for a UUID,
and the safe-integer bounds every JSON integer has. A model cannot use either,
and together they were about a quarter of a default installation's tool list.
The runtime still validates every call against the action's own schema.

## Tools presented for a model

A tool is not always the action exactly as the browser calls it
([ADR 0076](adr/0076-tools-presented-for-a-model.md)). A read action may
declare how it is presented to an AI client:

- **Defaults for AI callers.** `crm_deal_search` returns 20 deals unless you
  pass `limit`, where the action's own default is 50. The tool's schema shows
  the default you get.
- **`detail`.** A presented tool takes `detail`: `"concise"` (the default) or
  `"detailed"`. A concise row holds what most questions need, with names in
  place of IDs and null fields left out, and always the record's `id` and
  `version`, so it can be changed without another read. A detailed row is the
  action's own.
- **A declared result.** A presented tool declares an `outputSchema` and
  returns the same value as text and as structured content. Other tools declare
  none: doing so for every read would add about three quarters to the tool
  list.

`support_ticket_search` and `crm_deal_search` are presented this way. Both
return a page and say when there is more (`nextOffset`, and for deals
`nextCursor`); the ticket search also returns the `total` that match. On a
Personal AI Connection they are the one way to find tickets and deals:
`support.ticket.list` and `crm.deal.list` stay in the browser.

`support_message_list` is presented too: ten messages of a ticket's email
conversation, each with the first 800 characters of its text and `bodyCut`
when there is more ([ADR 0080](adr/0080-support-email-channel.md)).

The action behind a presented tool is unchanged for every other caller, so a
result over MCP can differ from the same action through `/api/actions`.
`owneverything://actions` lists each action's presentation beside its
contract.

## Instructions and tools to start with

The server's instructions are generated for the caller: what the server is,
how tools are named (`<app>_<thing>_<verb>`), which apps the caller has, the
tools to start with, and how reading and changing work. A client that defers
tool definitions reads them to decide when to search for a tool.

A few tools ask to stay loaded in such a client, through
`_meta["anthropic/alwaysLoad"]`, and are named under "Start with":
`memory_entry_search`, `projects_task_search`, `documents_document_search`
and `workspace_member_list`. A client that does not know the key ignores it.

## Hybrid progressive tool disclosure

On a Personal AI Connection with more than 30 permitted tools, `tools/list`
automatically uses **Hybrid mode** ([ADR 0077](adr/0077-hybrid-progressive-mcp-tools.md))
so any MCP client receives a compact tool list (~21 tools, ~31k characters on a
full workspace) without restricting which apps or actions the member can use:

- **Everyday direct tools** (up to 16 common reads and writes across Workspace,
  Memory, Projects, CRM, Support, and Documents, filtered by the member's live
  role and enabled apps) are listed directly for single-call ergonomics.
- **Safety-tiered meta-tools** unlock every other permitted workspace action,
  customer plugin action, and enabled external integration tool on demand:
  - `actions_search`: find permitted actions by keyword, app, or read/write kind.
  - `actions_describe`: inspect lean unwrapped input schemas (and ADR 0076
    `detail`/output schemas) for 1–10 actions.
  - `actions_read`: run any permitted read-only action.
  - `actions_run`: run any permitted non-destructive write with `{ retryKey, input }`
    (omitted for read-only roles).
  - `actions_run_destructive`: run destructive, admin-callable, or external-effect
    writes (omitted when the caller has none).

Direct `tools/call` by underscore or dotted action name continues to work for
every permitted action. Autonomous Agents keep their narrow direct tool list by
default. Over HTTP, callers may explicitly pass `?tools=all` or `?tools=hybrid`
on `POST /api/mcp` to override the automatic threshold.

## Checking the surface

`pnpm test:mcp-surface` measures what a client receives and fails when a
budget is exceeded: the tool list, the instructions, each prompt, and what
every read returns when called with no arguments. It seeds the fictional
[populated preview](populated-preview.md) into a database it creates on a
disposable PostgreSQL server and drops afterwards, connects in process as the
preview's owner, and calls no model:

```sh
DATABASE_URL=postgres://owneverything:owneverything@localhost:<port>/owneverything_test pnpm test:mcp-surface
```

The budgets are in `apps/web/scripts/mcp-surface.ts`. Treat one as a ratchet:
lower it when the surface shrinks, and raise it only with the reason in the
same change.

## Prompts

On a Personal AI Connection the server also offers **prompts**: short,
ready-made starts for common work, such as creating an automation or adding
CRM records. A client that supports MCP prompts lists them as commands. Each
takes one optional argument, `request`: what you want, in your own words.

```json
{ "method": "prompts/get",
  "params": { "name": "automations_createAutomation",
              "arguments": { "request": "When a deal is won, start onboarding." } } }
```

The result is one user message: the task, the request, and the first tools to
call. A prompt grants nothing; the tools it names check your permissions as
usual. You are offered a prompt when you hold its permission and its app is
enabled. Names follow tool names, with `_` for each `.`, and the dotted name
also resolves. Each `prompts/get` writes an `mcp.prompt.get` audit line.

The web app's **Ask your AI** blocks copy exactly this text, so a client
without prompt support loses nothing. Agent credentials are not offered
prompts.

The built-in apps register `automations.createAutomation`,
`calendar.scheduleEvents`, `crm.addRecords`, `documents.writePage`,
`memory.addEntries`, `memory.interview`, `projects.addTasks`,
`projects.planProject`, `support.createTickets` and
`support.writeCannedReplies`. A plugin adds its own through the `prompts`
registry; see [plugins](plugins.md#prompts-for-a-members-ai-client).

## Agent-invocable mutations

A plugin opts a mutation in with `agentInvocable: true` on its action
definition. The flag is recorded in the plugin API snapshot; adding it is
additive and removing it is breaking. Both transports then list the mutation
as a tool whose arguments are:

```json
{ "retryKey": "proposal-2026-10-31-1", "input": { "name": "the action's input" } }
```

`input` follows the action's published input schema. `retryKey` (1-128
characters) is chosen by the client and becomes the action's retry key,
namespaced to the agent: repeating a call with the same key returns the first
result instead of repeating the change, and a different input under the same
key is a `CONFLICT`. The principal still needs the action's permission, and the
action's own `authorize` checks (for example managed resource grants) apply.

## HTTP transport

`POST /api/mcp` serves the same tools and resource to remote agents. It uses
the SDK's stateless HTTP handler, so both 2026-07-28 clients and 2025
streamable HTTP clients work without sessions. Each request carries
`Authorization: Bearer <credential>`; nothing else in the request affects who
the agent is or what it may do.

1. **Create the identity.** Credentials belong to managed agent identities,
   which have a responsible member and explicit resource grants. For an agent
   that is not part of a module workflow, register one (`agent:<slug>`) and
   grant it projects, channels, spaces and briefs; see
   [registered agents](agents.md#registered-agents). The identity must be
   enabled.
2. **Issue a credential.** A signed-in owner with `agent:manage` calls
   `workspace.agentCredential.issue` through `/api/actions`:

   ```json
   { "action": "workspace.agentCredential.issue",
     "idempotencyKey": "<uuid>",
     "input": { "agentId": "agent:support-assistant",
                "permissions": ["customer:read", "project:read"],
                "expiresAt": "2027-01-31T00:00:00Z" } }
   ```

   The result contains `secret` (`oe_agent_...`) exactly once. Only its SHA-256
   hash is stored, and the retry receipt omits it, so a retried request returns
   the credential without the secret. Store it in the agent's secret manager;
   if it is lost, rotate. Each permission must be one you hold and one that
   guards a read action or agent-invocable mutation. `expiresAt` is optional.
3. **Configure the client.** For example, in an `mcpServers` file:

   ```json
   { "mcpServers": { "owneverything": {
       "type": "http",
       "url": "https://workspace.example.com/api/mcp",
       "headers": { "Authorization": "Bearer <credential>" } } } }
   ```

   Keep the credential in the client's secret store or environment, not in a
   shared file.
4. **Rotate and revoke.** `workspace.agentCredential.rotate` takes the agent
   ID and the current `expectedVersion`, issues the next version (optionally
   with new `permissions` or `expiresAt`) and revokes the old one at once.
   `workspace.agentCredential.revoke` erases the stored hash. Both take effect
   on the next request. `workspace.agentCredential.list` shows versions,
   permissions, status, expiry and last use (recorded at most once a minute),
   never secrets. Each change is a receipt and a
   `workspace.agentCredential.changed` event.

Every request rechecks that the credential is unrevoked and unexpired, that
the identity is enabled and that its responsible member is still a workspace
member (an owner or editor for a registered identity). Any failure is a `401` that does not say which check failed. The
stored permission list is intersected with the permissions the installed
plugins currently expose to agents. The actor is `{ kind: "agent", id }`
without a run ID ([run-scoped credentials](#run-scoped-credentials) add one). Requests from a browser origin other than the public URL are
refused, bodies are limited to 64 KiB, and demo installations answer `404`.
Include `/api/mcp` in your proxy rate limits.

Each tool call writes one JSON line to the web process's stdout:

```json
{"time":"2026-10-31T12:00:00.000Z","organizationId":"...","agentId":"support-assistant","runId":null,"transport":"http","credentialVersion":2,"event":"mcp.tool.call","tool":"crm.company.list","inputBytes":2,"outcome":"ok","durationMs":11}
```

Rejected authentication is logged as `mcp.auth.rejected` without the token.
Credentials are part of the ordinary Postgres backup, so a restored copy
accepts the same secrets; rotate every credential after a restore.

A bearer credential is a password for the agent: anyone holding it acts as
that agent until it expires or is revoked. Calls already authorized when a
credential is revoked may finish.

### Run-scoped credentials

Agent runs (`webhook`, `cli`), [remote plugins](remote-plugins.md) (ADR 0044),
and `app.json` external apps use the same `POST /api/mcp` endpoint with a
narrower run-scoped credential. Nobody issues one by hand: the unified worker
gets it from core when claiming a run or delivering an external app webhook. A
run credential:

- starts with `oe_run_`, is stored only as a SHA-256 hash in
  `run_credentials`, and never appears in receipts, events, run records or
  logs;
- is bound to one run of one plugin identity (`remote-plugin:<id>`, a managed
  agent) and expires when the run's lease does; completing, failing,
  cancelling or timing out the run revokes it in the same transaction, and
  disabling the plugin disables its identity, which stops it at once;
- carries the plugin's declared actions whose permissions the responsible
  owner's role grants, plus `remote-plugins.run.complete`. Any other action is
  `FORBIDDEN`, even when its permission is in the list.

The actor is `{ kind: "agent", id: "remote-plugin:<id>", runId }`, so
receipts, events and audit lines (with `"credentialScope": "run"` in place of
`credentialVersion`) carry the run ID. Mutation retry keys are namespaced to
the run as well as the agent. The same unrevoked, unexpired, enabled-identity
and current-member checks apply, with the same uniform `401`.

## Embedding

MCP is optional. The host does not depend on it, and a customer repository
that does not want an agent surface simply leaves it out. To add it, depend on
`@owneverything/mcp` and add a `scripts/mcp.ts` like the one in
`templates/customer/`:

```ts
import { createPlatform } from "@owneverything/host/server";
import { runMcpCli } from "@owneverything/mcp";
import { serverHost } from "../src/composition/server.ts";

await runMcpCli((url) => createPlatform(url, serverHost.plugins));
```

Add `"mcp": "tsx scripts/mcp.ts"` to the repository's scripts and start it
with `pnpm --silent mcp`. Customer plugins' read actions appear as tools
automatically.

For the HTTP transport, add `src/routes/api.mcp.ts` (the reference app and the
customer template include it):

```ts
import { createFileRoute } from "@tanstack/react-router";
import { getWorkspace } from "@owneverything/host/server";
import { mcpHttpHandlers } from "@owneverything/mcp";

export const Route = createFileRoute("/api/mcp")({
  server: { handlers: mcpHttpHandlers(() => getWorkspace()) },
});
```

Dependency rules allow this route file, `scripts/` entry points and tests to
import `@owneverything/mcp`; other application code may not. Grant
`agent:manage` to the owner role in your `rolePermissions`.

`@owneverything/mcp` depends only on core, contracts and
`@modelcontextprotocol/server`. Its lower-level pieces are
`createAgentMcpServer(platform, principal)` (also exported under its ADR 0016
name, `createReadOnlyMcpServer`), `agentTools(actions)`,
`agentPrincipal(actions, config)`, `readAgentConfig(env)`,
`startStdioServer(platform, config)` and
`handleMcpHttpRequest(request, workspace)`. Tests can connect a client through the SDK's
in-memory transport; see `packages/mcp/src/*.test.ts`.

## Reviewed conversation briefs

The optional Memory module adds `memory.brief.list` and `memory.brief.get`.
Grant `memory:read` and have the capture owner publish each brief to the exact
MCP agent ID. A registered agent also needs its `briefs` grant. Raw transcripts and private drafts remain inaccessible to agents.
Source changes, withdrawal and inactive capture owners revoke published access.
See [conversation memory](conversation-memory.md) for setup and limits.
