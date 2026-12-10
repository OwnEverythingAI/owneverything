# Customer plugins and executable actions

## What works now

The CRM server contribution exposes create, update, and list actions for
companies, contacts, and deals. Records persist in Postgres. The browser is
an explicitly labeled demo unless authentication is configured. Authenticated CRM and Projects use the same runtime as the operator CLI below.

The action registry provides JSON Schema discovery, permission checks,
optimistic versions, transaction rollback, idempotency receipts, and actor
identity. The example approval plugin adds a field and wraps deal writes using
only core and contracts. It imports no CRM implementation.

## Scaffold and test a plugin

A customer change can ship as an [independent plugin package](plugin-packages.md)
installed from a manifest, without an application PR or manual imports. The
following source-local workflow is also supported. A PR is an optional review
process for the source, not a requirement for installation. The steps are the
same for a person and for an agent:

1. **Scaffold.** In the customer repository (or `apps/web`, the reference
   installation) run `pnpm create-plugin <name>`. The name must be lowercase
   and dash-separated, like a manifest name. The command never prompts and
   never overwrites; it writes `src/plugins/<name>/` with:
   - `index.ts`: a `ServerPlugin` whose manifest declares the current plugin
     API as a literal range (for example `apiVersion: "^0.5.0"`), with empty
     `actions`, `permissions`, `publishes` and `subscribes`, and an `install`
     with commented examples of `actions.register`, `actions.override`,
     `attributes.register` and `bus.subscribe` calling an action with an
     event-derived retry key;
   - `<name>.test.ts`: a composition check and a database test that use
     `@owneverything/testing`;
   - `README.md`: how to add the plugin to the composition and role map.
2. **Write the rule.** Uncomment the extension points you need and declare
   what they use in the manifest. Import only `@owneverything/core` and
   `@owneverything/contracts`.
3. **Compose it.** Append the plugin to `plugins` in
   `src/composition/server.ts` after `...corePlugins` and the modules it
   extends, and add any new permission to `rolePermissions`.
4. **Test it** against a disposable database. Replace the placeholder
   assertion in the generated test with calls that exercise the rule, then:

   ```sh
   DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test
   pnpm typecheck
   ```

5. **Review and release** the plugin and its tests. Use a pull request when
   that is your repository's review process.

### The test harness

`@owneverything/testing` holds the setup every integration test needs. It
returns plain helpers and does not import a test runner:

| Helper | Purpose |
| --- | --- |
| `createTestPlatform({ plugins, databaseUrl?, migrate?, organizationId?, outbox? })` | Platform on `DATABASE_URL` with a fresh random workspace ID. Migrates once per process for each database and plugin list. Returns `{ platform, organizationId, close }`. |
| `composePlatform(plugins)` | Installs the plugins without connecting, for composition checks. |
| `createMember(platform, organizationId, role, { name?, rolePermissions? })` | Inserts a user and membership; returns `{ userId, principal }` with that role's permissions. |
| `defaultRolePermissions(manifests)` | The default role map: owners get every declared permission, editors all but `team:manage`, viewers the `*:read` ones. Service-only permissions (`team:accept`, `onboarding:run`) go to no role. |
| `servicePrincipal(organizationId, permissions, id?)`, `agentPrincipal(organizationId, permissions, id?, runId?)` | Principals for subscribers, operators and agents. |
| `call(platform, principal)` | Returns `(action, input, key?) => runtime.execute(...)` with a fresh retry key by default. |
| `expectActionError(promise, code, pattern?)` | Asserts an `ActionError` with that code, such as `FORBIDDEN` or `INVALID_INPUT`. |
| `drainEvents(platform)`, `inspectEvents(platform)` | Deliver pending outbox events now; read pending and failed counts. |
| `skipWithoutDatabase()` | The `{ skip }` option: database tests skip when `DATABASE_URL` is unset. |

Pass your composition's `rolePermissions` to `createMember` so the test checks
the real role map. The harness refuses a database whose name does not contain
`test` or `disposable` unless `OWNEVERYTHING_ALLOW_TEST_DATABASE=1` is set,
because platform tests write rows and some clear shared tables such as the
outbox. Never point it at real records. See
[`packages/testing/README.md`](../packages/testing/README.md).

## Composition and overrides

The customer repository owns the composition root (ADR 0013). Its server half
lists plugins in order, together with the role-permission map they need:

```ts
// src/composition/server.ts
import { corePlugins, defineServerHost } from "@owneverything/host/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { dealApproval } from "../plugins/deal-approval.ts";

export const plugins = [...corePlugins, crm, dealApproval];
export const serverHost = defineServerHost({ plugins, rolePermissions });
```

`corePlugins` is the team and workspace plugins, which every composition
installs first so modules can invoke `team.*` and `workspace.*` (ADR 0014).
A customer plugin should declare the exact API range it was tested against,
such as `apiVersion: "^0.5.0"`, rather than deriving it from
`PLUGIN_API_VERSION`; then an incompatible platform upgrade fails composition
instead of being accepted silently.

The web server, operator CLIs, worker, and contract tests all read that one
list. Tests build the runtime with `createTestPlatform` from
`@owneverything/testing`, which wraps `createPlatform(databaseUrl, plugins)`
from `@owneverything/host/server`.

Start a customer repository from [`templates/customer/`](../templates/customer/).
It contains this composition, the example approval plugin, and a contract test
that runs it against a disposable database. `apps/web` is the reference
installation and consumes `@owneverything/host` the same way. Packages are not
published to a registry yet, so the template resolves them from this monorepo
with `workspace:*` and pins exact versions once publishing exists. A command
that creates a whole customer repository is still future work; `pnpm
create-plugin` creates plugins inside one.

Each contribution implements `ServerPlugin`. Register actions through
`actions.register(owner, definition)`; action names and permissions must be in
the owner's manifest. Action names start with that owner's namespace.

## Shared entities and permission ownership

Core owns shared companies, people and workspace membership (ADRs 0002 and
0014). Its `workspace` plugin (`@owneverything/core/workspace`) owns the
permission names `customer:read`, `customer:write`, `person:read`,
`person:write` and `member:read`, and registers:

- `workspace.company.list` (`customer:read`): `{ id, name }` company rows.
- `workspace.member.list` (`member:read`): `{ id, name }` rows of current members.

Both are ordered by ID and paginated with `after`. Use them for pickers and
links instead of adding a module-specific copy. CRM's `crm.company.*` and
`crm.contact.*` actions return full records with attributes; CRM lists the
customer and person permissions in its manifest only because the registry
requires an action's owner to declare its permission. A plugin may do the same
for its own actions but must keep core's meaning for those names.

For checks inside your own transaction, import `isWorkspaceMember`,
`workspaceRole`, `requireWorkspaceMember` or `workspaceMemberNames` from
`@owneverything/core`. Plugin and module code must not import
`@owneverything/core/auth*`; `pnpm check:boundaries` rejects it for `modules/`.
Install `team` and `workspace` before modules in the server composition.

An override names its owner and exact target:

```ts
actions.override({
  plugin: "deal-approval",
  action: "crm.deal.update",
  async handler(input, context, next) {
    // Validate a customer business rule using shared contracts.
    return next();
  },
});
```

The target must already exist. Two overrides for one action fail composition;
combine policies deliberately in one customer plugin if necessary. `next` is
single-use. A replacement must satisfy the original output schema and preserve
the target's documented semantics, including any required events. Review and
contract tests enforce semantics; the runtime enforces shape and permissions.

Installed plugins are trusted code, not sandboxed. Never load packages from
request input. Do not perform external calls inside transaction handlers;
publish through the supplied event bus with `tx`, then deliver through an
idempotent outbox subscriber. Transaction retries do not undo external calls.

## Configuration and overrides

Typed configuration feeds built-in policy actions (ADR 0015). Precedence is
plugin override > configured built-in > hard-coded default. An override calling
`next()` receives the configured result and may adjust it; a replacement may
ignore configuration. Projects now supports the first schema, with immutable
revisions, validation/preview, publication, audit receipts and revert. See
[onboarding settings](projects-and-onboarding.md#onboarding-template-settings).
Other policy actions keep their hard-coded defaults until their owner registers
a configuration schema. Preserve `template.configuration` when wrapping the
configured handler so project snapshots retain revision provenance.

Before writing a subscriber that only calls one action when one event happens,
check whether a [typed automation](automations.md) (ADR 0043) covers it: one
typed event, AND-only field conditions and one public action, published as
configuration without a build. Write a plugin when you need branching, several
actions, computed values, time or external calls.

## Capability ports and adapters

A port is a capability a built-in module needs but does not implement itself,
such as validating a model provider (ADR 0023). Ports are declared in
`@owneverything/contracts` with `definePort`. To supply a different vendor,
write an adapter plugin: list the port key in the manifest's `provides`, then
call `ports.provide(name, Port, adapter)` from `install`. Take configuration as
a constructor argument; do not read process environment inside the adapter.

```ts
export const myProvider = (config: { apiKey?: string }): ServerPlugin => ({
  manifest: { ...manifest, provides: [AnthropicManagedAgentProviderPort.key] },
  install({ ports }) {
    if (config.apiKey)
      ports.provide(manifest.name, AnthropicManagedAgentProviderPort, createClient(config));
  },
});
```

A port has one adapter per installation. Remove the first-party adapter (for
example `agents-managed-anthropic`) from the composition when you add your own;
providing a port twice fails at startup. Consumers call `ports.get(Port)` when
they need the capability and treat `undefined` as not configured. Call
external services from workers or post-commit subscribers, never from action
handlers. Ports marked `experimental` may change in an additive plugin API
release until a second real adapter has used them.

## Custom fields

Use `attributes.register('deal-approval', 'deal', 'approved', z.boolean())`.
Values are stored as `attributes: { 'deal-approval.approved': true }`.

These fields are optional unless an override requires them. Core validates all
supplied keys against installed definitions; fields are not coerced or silently
removed. Updates replace the complete editable record, including attributes.
A client must preserve attributes it does not render. Removing a plugin with
stored attributes therefore requires a deliberate data/compatibility plan;
uninstall never deletes data automatically. Shape changes require a migration
and compatibility tests. Start with explicit fields, not an object-builder UI.

The sample is a validation policy demonstration, not a secure multi-person
approval workflow: any caller with deal write permission can set its boolean.
A real approval workflow needs a separate approver permission/action.

## Local operator workflow

Use an explicitly selected development database; never run the test suite
against real records. Existing outbox tests clear the outbox.

```sh
export DATABASE_URL='postgres://owneverything:owneverything@127.0.0.1:5432/owneverything'
pnpm crm migrate
pnpm crm describe
export OWNEVERYTHING_ORGANIZATION_ID='local-example'
export OWNEVERYTHING_ACTOR_ID='local-operator'
export OWNEVERYTHING_PERMISSIONS='customer:read,customer:write,person:read,person:write,deal:read,deal:write'
export OWNEVERYTHING_IDEMPOTENCY_KEY='create-example-company-1'
echo '{"name":"Example Company"}' | pnpm crm execute crm.company.create
echo '{}' | pnpm crm execute crm.company.list
```

Use the returned company UUID when creating a contact or deal. Deal input
requires `name`, `companyId`, `valueMinor`, and `currency`. List actions return
at most 100 records; pass `after` equal to the final returned ID for the next
page. IDs define deterministic pagination, not creation order.

For updates send `id`, `expectedVersion`, and all editable fields. Do not send
the output-only `version` field. A stale version fails with CONFLICT. A new
logical mutation needs a new retry key; a transport retry must reuse its key.
Changing action, input, actor, or agent run with the same key fails.

Enable the example with `OWNEVERYTHING_APPROVAL_EXAMPLE=1`. Discovery includes its
attribute schema and the selected override owner for each action.

In a customer repository the same CLI is `pnpm actions`, bound to its server
composition. `pnpm crm` uses the package manager, which prints its own headers. For machine
consumption use `pnpm --silent --filter @owneverything/web exec tsx scripts/crm.ts ...`.
Input is JSON on stdin; success is JSON on stdout. Failures exit nonzero. This
CLI trusts the operator/environment and must not be exposed as a public service.

## Actions for agents

Every read action (`mutation: false`) and every `agentInvocable: true` mutation
a plugin registers can be exposed as an MCP tool in the
[MCP server](mcp.md) (ADR 0016 / ADR 0039), with the same name, description
and input JSON Schema. Write a description an agent can act on: what the action
returns, how to paginate, and which IDs it expects. Keep read actions free of
writes; they run in read-only transactions and a write fails.

The server runs as an agent principal (`ctx.actor.kind === "agent"`) with only
the permissions granted to that agent and enabled workspace apps. If an action
must reject unregistered agents, as Documents and Messaging do through
`requireWorkspaceMember`, do it in `authorize` so the agent receives
`FORBIDDEN`. Unmarked mutations are not exposed to agents, though their
contracts appear in the server's `owneverything://actions` resource.

### Prompts for a member's AI client

A plugin can also say how its work starts
([ADR 0074](adr/0074-agent-first-surfaces.md)). Register an `AgentPrompt`
through the optional `prompts` registry of the install context:

```ts
import { agentPrompt } from "@owneverything/core/prompts";

export const addNotesPrompt = agentPrompt({
  name: "notes.addNotes",            // starts with the plugin's name
  title: "Add notes",
  description: "Saves the notes you describe or paste.",
  permission: "notes:write",         // one the manifest declares
  task: "Add notes in OwnEverything.",
  how: "Check notes_note_search for one that already covers it, then save each with notes_note_create. Tell me what you saved.",
});

install({ actions, prompts }) {
  prompts?.register("notes", addNotesPrompt);
  …
}
```

The MCP server offers it to members who hold the permission, on Personal AI
Connections. Keep the definition in a file the browser can import, and pass
`addNotesPrompt.render` to `AskAi` from `@owneverything/ui` wherever the
module's web page creates the same thing, so the app and the server say the
same words (see the [design system](design-system.md)).

A prompt says where to start, in a sentence or two. What an action takes
belongs in its description and input schema. Name tools as a client sees them,
with `_` for each `.`, and only tools a Personal AI Connection can call.

An action a member's AI client calls should return a bounded result by
default: search a catalog rather than return it whole, and give a list a
default page. When an existing action is shaped for an editor, add a smaller
one and mark the editor's `personalAiCallable: false`.

### Presenting a read for a model

Often the action is right and only its tool is too large. A read action can
say how it is presented to an AI client without changing its contract
([ADR 0076](adr/0076-tools-presented-for-a-model.md)):

```ts
actions.register("notes", {
  name: "notes.note.search",
  …
  agent: {
    // What an AI caller gets when it leaves the field out.
    defaults: { limit: 20 },
    // What it receives: concise unless it asks for detailed.
    present: (page, { detail }) =>
      detail === "detailed"
        ? page
        : { ...page, rows: page.rows.map(({ id, version, title }) => ({ id, version, title })) },
    // Everything `present` returns; detailed-only fields are optional.
    output: NoteSearchPage.extend({
      rows: NoteSearchRow.partial().required({ id: true, version: true, title: true }).array(),
    }),
  },
  input: SearchNotes,
  output: NoteSearchPage,
  handler: …,
});
```

- `present` runs after the action, outside its transaction, so it works from
  the output alone. A name a model needs must already be in the output; adding
  it there is additive.
- Keep `id` and `version` in a concise row, so a record can be changed without
  another read, and return a page that says when there is more.
- `agent.alwaysLoad: true` asks a client that defers tool definitions to keep
  this one. Reserve it for the tool a session in your app usually opens with.
- The browser, the CLI, plugins and `/api/actions` see the action as before.

`pnpm test:mcp-surface` fails when a presented tool returns more than 10,000
characters by default, or any read more than 25,000.

## Upgrade checklist

1. Bump all `@owneverything/*` dependencies to one platform release, plus any
   framework peer versions named in its notes. Commit the lockfile.
2. Review API compatibility and release notes. Rebuild, which regenerates the
   route tree, and run the customer contract tests.
3. Back up the database and rehearse migration/restore on a disposable copy.
4. Stop writes; run core migrations, then enabled plugin migrations, once.
5. Start the new build and smoke-test customer workflows.
6. Roll back code only if its migration history matches. Otherwise restore the
   matching backup/build pair or apply a forward fix.

The plugin API is currently 0.5.0. Earlier pre-1.0 plugins require an explicit compatibility review and range update; see the upgrade contract in ADR 0014.
[`docs/api/plugin-api.json`](api/plugin-api.json) is the authoritative record of the plugin API surface (manifests, actions and their schemas, attributes and typed event payloads); diff it between two platform versions to see exactly which extension points changed.
Migrations are append-only and checksummed. Disabled plugin schemas are kept.

## Onboarding policy overrides

Projects exposes separate template and assignment actions. See [Projects and onboarding](projects-and-onboarding.md) for the sample plugin, snapshot/upgrade behavior, and worker operations.

Support exposes three independent intake policy actions for templates, routing,
and assignment. See [Support customization](support.md#customer-overrides).

## Installation checks and portable handoff

The [maintenance runbook](maintenance.md) covers the installation manifest,
read-only candidate check, guarded migration, source/data export and empty-database
restore. The commands run from the customer
source checkout with PostgreSQL client tools installed; the runtime image does
not include those tools.
