# 0075. A Personal AI Connection publishes automations, one at a time

- **Status:** Accepted
- **Date:** 2026-12-09
- **Extends:** ADR 0043 (typed automations), ADR 0062 (Personal AI
  Connections), ADR 0074 (agent-first surfaces). Amends ADR 0043's rule that
  only a browser session publishes, for Personal AI Connections only. Adds
  six actions to the `automations` module (additive).

## Context

ADR 0043 let only a signed-in member publish automations, in the browser:
"agents, services and automations themselves cannot publish, preview or
revert". ADR 0062 then drew its own line for a member's AI client: everything
operational is allowed, and only workspace security administration stays in
the browser. Automations fell on the browser side by default, because
publication is an `admin`-tier action.

That left the agent-first path (ADR 0074) unable to finish the one thing a
member most plausibly asks an AI client for here: "when this happens, do
that". The client could read and validate, and then had to hand the member a
link to publish by hand.

The existing actions also suit an editor, not a client. `publish` takes the
whole list of up to 50 rules, so adding one rule means resending the others
exactly. `catalog` returns every action in the installation (ADR 0074 measured
186,000 characters).

A rule is standing authority: it keeps running with its responsible member's
permissions after the session that published it ends, so revoking a connection
does not stop a rule that connection published.

## Options considered

1. **Keep publication in the browser.** The client drafts and the member
   publishes from a link. Nothing persistent happens without a click, at the
   cost of a browser trip for every rule, which is the friction ADR 0062 set
   out to remove.
2. **Open the whole-list actions to Personal AI Connections.** One flag. But a
   client that resends 49 rules to add one can drop or alter them, and the
   catalog stays unreadable.
3. **Single-rule actions for Personal AI Connections.** The client names only
   the rule it adds, changes or removes; the server merges it into the current
   content and publishes the revision. The editor's actions stay as they are.

## Decision

Option 3.

1. **Six actions.** Reads, with `automations:read`: `automations.event.list`
   (the events and their fields), `automations.action.search` (actions whose
   name or description holds every word of a query, changes before reads, ten
   by default) and `automations.automation.list` (the published rules, who each
   runs as, its runs and failures, and the current revision). Mutations, with
   `configuration:publish`: `automations.automation.create`, `.update` and
   `.delete`. Each mutation publishes one immutable revision through the same
   store, validation and `automations.configuration.published` event as
   `publish`.
2. **Authority is unchanged.** The mutations are `admin` tier with
   `personalAiCallable: true` and are not agent-invocable. The caller must be
   a current member who holds `configuration:publish`, becomes the responsible
   member of the rule they create or change, and must hold the permission of
   an enabled rule's action. Autonomous Agents, services and automations still
   cannot publish.
3. **The server assigns a new rule's ID.** `create` appends to the revision it
   reads in the same transaction. `update` and `delete` require the revision
   number `list` returned and answer `CONFLICT` when it is stale. `update`
   changes only the fields sent, so `{ id, expectedRevision, enabled: false }`
   turns a rule off.
4. **An invalid rule is refused with every problem named**, since the caller
   has no editor to show them in. A problem in another rule is reported as a
   conflict naming that rule.
5. **The member is told.** When the actor is a Personal AI Connection, the
   member receives an in-app notification naming the connection and the rule,
   which opens the rule read-only. A rule that a client published without the
   member noticing, for example after reading hostile content, is therefore
   visible where the member works, with the revision in Publication history to
   revert to. The same action from the browser sends none.
6. **The editor's shapes leave the AI surface.** `automations.catalog`,
   `automations.configuration.get` and `automations.configuration.preview`
   become `personalAiCallable: false`: each has a smaller counterpart above.
   `publish` and `revert` remain browser-only. Their contracts do not change.
7. **Reviewing first is a disabled rule.** A member who wants to look before a
   rule runs asks for it disabled and enables it in the app. There is no draft
   link.

## Consequences

- A member's AI client builds an automation end to end: two small reads, one
  write. The request appears in the open Automations page without a reload.
- A prompt-injected client can now leave a rule behind. It can only name
  actions the member may already call, the member is notified, and every
  publication is a revision with its actor and connection in the audit trail.
  Notifications can be muted per source; a member who mutes Automations gives
  up that signal.
- Two ways to publish exist and must stay consistent. Both call the same
  preview and store, and the single-rule actions are tested against the same
  cases.
- The other configuration publications (`projects.workflow`, `crm`
  pipelines, `support.desk`) are still browser-only. Whether they follow is a
  separate decision per configuration.
