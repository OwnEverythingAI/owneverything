# Typed automations

An automation is a small rule published as configuration
([ADR 0043](adr/0043-typed-automations.md)): **when** one typed event happens,
**if** every condition on its payload matches, **then** call one public action
with an input built from payload fields and fixed values. Publishing a rule
needs no build or deploy. There is no expression language, branching, chaining,
scheduling or templating; anything more is a [plugin](plugins.md).

## Example

"When a project is created for a customer, add a kickoff task to it":

```json
{
  "id": "6f1c3a52-6a0e-4c4f-9a43-0f8d1f6f2d10",
  "name": "Kickoff task for customer projects",
  "enabled": true,
  "event": "projects.project.created",
  "conditions": [{ "field": "customerId", "operator": "notEquals", "value": null }],
  "action": "projects.task.create",
  "input": [
    { "property": "projectId", "field": "projectId" },
    { "property": "title", "value": "Schedule the kickoff call" }
  ]
}
```

The Automations app at `/automations` builds this from pickers; you do not
write JSON by hand. The event and the action are chosen from searchable lists:
type part of a name, such as `ticket`. The sidebar includes these views.

- **Published automations** lists the rules in the current revision: the event
  and action, the responsible member, runs and failures in this revision, and
  whether the rule is enabled. Search by rule name, event or action. The **All**,
  **Enabled** and **Disabled** counts reflect your search. Filtering changes only
  the list you see. Members who can publish open a rule to edit it,
  enable or disable it from its row, and add one with **New automation**.
  Other members open a rule to read its conditions, input and last error.
- **Run log** shows the 50 most recent runs with their outcome, attempts and
  error. Open a run to read its error in full.
- **Publication history** lists each revision with who published it and when,
  and reverts to an earlier one.

In the editor, **Validate** checks the rule once it has an event and an
action, and turns on **Publish**. Every rule is checked together, so a rule
whose event or action is no longer available blocks publishing until it is
fixed or removed; the editor names it.

A **Starter recipes** view appears when an enabled integration pack ships
automation templates. A recipe opens in the editor, or is added disabled when
it is complete. A pack author writes a recipe's `config` with the same keys as
a rule: `event`, `action`, `input`, and optionally `conditions` and `name`.
Other keys are not read. A recipe can leave a required input that depends on
the workspace, such as the project a task goes in, for the member to choose in
the editor. Every bundled pack's recipes are tested against the actions of
the default composition.

## Build one with your AI

The first way to make a rule is to describe it
([ADR 0074](adr/0074-agent-first-surfaces.md),
[ADR 0075](adr/0075-personal-ai-publishes-automations.md)). **New
automation**, and the page while it has no rules, open with **Ask your AI to
build it**: say what should happen, choose **Copy prompt** and paste it into an
AI client connected through a [Personal AI Connection](mcp.md). A client that
lists MCP prompts offers the same text as `automations_createAutomation`. The
block says whether you have a connection and links to **Connect your AI** when
you do not. It calls no model and sends nothing anywhere.

The client then works with three tools:

1. `automations.event.list` returns the events and the fields each carries.
2. `automations.action.search` finds the action by words from its name or
   description, such as `create task`, with its input properties.
3. `automations.automation.create` publishes the rule. The server assigns its
   ID. An invalid rule is refused with every problem named.

`automations.automation.list` returns the published rules and the current
revision; `automations.automation.update` and `automations.automation.delete`
take that revision as `expectedRevision`. `update` changes only the fields
sent, so `{ id, expectedRevision, enabled: false }` turns a rule off.

A rule published this way runs with **your** permissions, like one you publish
yourself, and appears in the open page without a reload. You get a
notification naming the connection and the rule, which opens the rule
read-only; Publication history holds the revision to revert to. To look before
a rule runs, ask for it disabled and enable it from its row.

Autonomous Agents cannot publish automations.

## What a rule can contain

- **Event:** one event type that a composed plugin declares in `publishes` and
  whose typed payload the composition passes to the module (each module's
  `events` export). The module's own events are excluded.
- **Conditions (optional, up to 10, all must match):** one top-level payload
  field compared with `equals` or `notEquals` (a string, number, boolean or
  `null`), `greaterThan` or `lessThan` (a number), or `in` (a list of strings or
  numbers). A missing field compares as `null`; lists and objects never match.
- **Action:** one registered public action whose input is an object, mutation
  or read. The module's own actions are excluded.
- **Input (up to 30 mappings):** each top-level input property comes from one
  payload field or one fixed JSON value. Every required property must be
  mapped. Payload fields that are missing on an event are left out, so the
  action's defaults apply.
- **Enabled flag** and a **responsible member**, assigned by the server.

Up to 50 rules live in one revision of the `automations.rules` configuration.

## Whose permissions a rule uses

Each rule runs as its **responsible member**, with that person's *current*
role permissions from the host role map, and only while they are still a
workspace member. When you publish, every new or changed rule (including one
you re-enable) becomes your responsibility, and you must hold the permission of
each enabled rule's action. Rules you leave unchanged, or only disable, keep
their responsible member.

If the responsible member leaves the workspace or loses the action's
permission, the rule stops taking effect: each matching event records a failed
run explaining why, and the action is not called. Re-publish the rule under a
member who has access to restore it.

Publishing, previewing and reverting require `configuration:publish` and live
membership. A member publishes in the browser, or one rule at a time through
their own Personal AI Connection (ADR 0075). Autonomous Agents, services and
automations cannot publish. Viewing rules, the catalog and the run log requires
`automations:read`.

The action runs through the ordinary action runtime as
`{ kind: "user", id: <member>, automation: { id, revisionId } }`, so its retry
receipt, any record that stores the actor, and events it publishes name both
the rule and the member. Events published by an automation's action never
trigger another automation.

### External tools that need approval

A rule can call an external tool of an installed integration pack as
`ext.<app>.<tool>`. When the tool is approve-by-default (`always_approve`, set
by the pack or by an owner on the installed pack), the rule's call does not
run on its own. Each matching event puts one request in the
[Approvals Inbox](approvals.md), named `automation:<rule id>` with the reason
`Automation rule: <name>`. A person reviews the exact input, may edit it, and
approves or rejects it; an approved call is then queued and run
([ADR 0078](adr/0078-automations-honour-external-tool-approval.md)).

A request can be approved only while its rule may still act. Disabling,
deleting or editing the rule (its event, conditions, action or input), or its
responsible member leaving the workspace or losing the permission, makes its
pending requests unapprovable; reject them. Renaming the rule, or publishing
other rules, changes nothing, and a later event asks again under the rule as
it is then.

The action list in the editor and `automations.action.search` mark these
tools with "Needs approval". The Run log records such a run as succeeded once
the request is made; the call's own outcome is on the approval and the
external tool execution. To let a rule call a tool unreviewed, an owner sets
that tool to run automatically on the installed pack.

## Running, retries and failures

The module subscribes through the event bus. The outbox worker (`pnpm worker`)
delivers each committed event after the transaction that published it. For
each enabled rule on that event type whose conditions match, the module calls
the action with the retry key `automation:<rule id>:<revision id>:<event id>`.
A redelivered event reuses that receipt, so it cannot create a second task.

Every run is recorded with its outcome, attempt count and a sanitized error.
Action errors (permission, conflict, validation) are final and are not
retried. Unexpected errors are recorded and handed back to the outbox, which
retries with its own backoff and dead-letters after its maximum attempts. The
module never calls external services itself.

Without a running worker, rules are published but nothing runs. Rules react to
events that happen after publication; past events are not replayed.

## Preview, publish, revert and upgrades

- **Preview** (`automations.configuration.preview`) shows whether the event,
  the action, each condition field and each input mapping resolve, who will be
  responsible and whether they currently have the action's permission. It
  publishes nothing.
- **Publish** (`automations.configuration.publish`) takes the whole rule list
  and the expected current revision, validates it, and appends an immutable
  revision with an audit receipt and an `automations.configuration.published`
  event. Enable, disable and remove are publications too.
- **Revert** (`automations.configuration.revert`) republishes an earlier
  revision as a new one after validating it against today's composition. A
  revision that names an event, action or input the installation no longer has
  cannot be reverted to.
- **Upgrades:** `pnpm installation check` (ADR 0017) blocks an upgrade whose
  candidate composition no longer declares an event, action or input that the
  current published revision references, including disabled rules. Edit or
  remove the rule first, then upgrade.

## Compose the module

Server half (after the plugins whose actions and events rules may use):

```ts
import { createAutomationsPlugin } from "@owneverything/mod-automations/server";

export const plugins = [
  ...corePlugins,
  crm,
  projects,
  createAutomationsPlugin({ rolePermissions, events: [...crmEvents, ...projectsEvents] }),
];
```

Grant `automations:read` to the roles that should see rules and runs (the
reference app grants it to every role), and
`configuration:publish` to the roles that may publish them. `automations:run`
is service-only; never grant it to a role. Add `webModule` from
`@owneverything/mod-automations/web` to the browser composition, and add the
module's `events` to the installation options and API snapshot. The reference
app passes `contractEvents` from `apps/web/src/server/events.ts`.

## Actions

| Action | Permission | Purpose |
| --- | --- | --- |
| `automations.configuration.get` | `automations:read` | Current rules, history, run counts, members, for the editor |
| `automations.catalog` | `automations:read` | Every selectable event and action with its fields, for the editor. Not offered to an AI client |
| `automations.event.list` | `automations:read` | The events and their fields |
| `automations.action.search` | `automations:read` | Actions matching `query`, changes before reads; `limit` 1 to 50, default 10; `total` counts every match |
| `automations.automation.list` | `automations:read` | Published rules with the responsible member's name, runs and failures in the current revision, and `revision` |
| `automations.automation.create` | `configuration:publish` | Publish one new rule; `enabled` defaults to true |
| `automations.automation.update` | `configuration:publish` | Change the fields sent on one rule and publish |
| `automations.automation.delete` | `configuration:publish` | Remove one rule and publish |
| `automations.run.list` | `automations:read` | Recent runs, newest first |
| `automations.configuration.preview` | `configuration:publish` | Validate without publishing |
| `automations.configuration.publish` | `configuration:publish` | Publish a revision |
| `automations.configuration.revert` | `configuration:publish` | Republish an earlier revision |
| `automations.dispatch.match`, `automations.run.record` | `automations:run` | Worker only |

Through a Personal AI Connection the callable actions are `event.list`,
`action.search`, `automation.list`, `automation.create`, `automation.update`,
`automation.delete` and `run.list`. The `configuration.*` actions and
`catalog` are the editor's and stay in the browser.

## Limits

Typed events only; top-level fields only; type checks compare JSON Schema
types and the action's own input schema remains authoritative. No schedules,
manual runs, replays, failure notifications or nested paths. Run rows are kept
per rule and revision and are not pruned yet.
