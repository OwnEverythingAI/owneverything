# 0043. Typed automations as configuration

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0014, 0015, 0017 and 0020. Adds an
  optional field to the user `Actor` contract (plugin API 0.4.8, additive).

## Context

Plugins are composed at build time (ADR 0003), so even a one-line reaction
such as "when a project is created, add a kickoff task to it" needs a plugin,
a build and a deploy. The example onboarding handoff plugin is that kind of
reaction written by hand: subscribe to one event, build one action input, call
one action with a stable retry key. The V1 operating loop (section 8) asks for
the simple cases as configuration under ADR 0015: an event, a typed condition
over its payload and one public action with a typed input, published as a
revision with preview and revert, run from the outbox worker, and subject to
the same permission check as a person invoking the action. It deliberately
excludes an expression language, branching and a visual workflow builder.

Three questions decide the design. Whose authority does an automation use,
given that it runs later, without a session, from the outbox worker? How do
redelivery (ADR 0004 delivers at least once) and an automation that triggers
itself stay safe? And how does a published rule survive an upgrade that removes
the event or action it names (ADR 0017)?

## Options considered

1. **A dedicated `automation` service principal with configured permissions.**
   Simple to execute, but it is a second, standing identity whose grants an
   owner would choose per rule. It can exceed the authority of the person who
   wrote the rule, outlives that person's access, and most actions that recheck
   live membership (`requireWorkspaceMember`, ADR 0014) reject service actors,
   so many public actions could not be automated at all.
2. **The publisher's authority captured at publish time.** Uses the existing
   member checks, but a permission snapshot goes stale: revoking a member or
   downgrading their role would not stop their rules.
3. **A responsible human member per rule, rechecked at execution.** Each rule
   is bound to one member at publication; each run uses that member's *current*
   role grants and live membership. Revocation disables the rule's effect
   without editing it; receipts name both the rule and the member.

For the rule language: a general expression language or scripting (rejected by
the operating loop and ADR 0015); flat AND-only field comparisons and field or
literal input mapping (chosen); templates or computed inputs (deferred, a
plugin can do it).

## Decision

Option 3, in an optional `automations` module (`@owneverything/mod-automations`).

1. **Configuration, not code.** The module registers the typed configuration
   `automations.rules` (schema version 1, contract schemas in
   `@owneverything/contracts`) and stores it with core's revision store (ADR
   0015). A revision lists up to 50 automations. Each has an ID, a name, an
   enabled flag, one event type, up to 10 conditions, one action, up to 30 input
   mappings and a responsible member. A condition compares one top-level payload
   field with `equals`, `notEquals`, `greaterThan`, `lessThan` (numbers) or
   `in` (a literal list); conditions are joined by AND only. An input mapping
   sets one top-level action input property from one payload field or one JSON
   literal. Missing payload fields are omitted so the action's own defaults
   apply. There are no expressions, branches, chained actions, schedules or
   templates. Anything more is a plugin.
2. **What a rule may name.** An event is selectable when a composed manifest
   declares it in `publishes` and the composition passes its typed payload
   (each module's `events` export) to `createAutomationsPlugin({ events })`.
   An action is any registered public action, mutation or read, whose input
   schema is an object; the module's own events and actions are excluded.
   Publication validates every reference against the live registries: the
   event and action exist, every referenced field and property exists, JSON
   types are compatible, and every required input is mapped.
3. **Authority.** Every rule runs with a responsible member's current
   permissions. Publication assigns responsibility: an unchanged rule, or one
   that is only disabled, keeps its member; a new or otherwise changed rule
   (including re-enabling) becomes the publisher's responsibility. Publishing
   requires `configuration:publish` (the existing owner-only publication
   permission) and live membership, and every enabled rule the publisher
   becomes responsible for must use an action whose permission the publisher's
   role grants. Agents, services and automations themselves cannot publish,
   preview or revert. At execution the worker looks up the member's current
   role and takes that role's permissions from the host role map
   (`rolePermissions`, passed to the plugin as Growth and Inbox already do).
   If the member has left the workspace or lost the action's permission, the
   run is recorded as failed and the action is not called. The action runtime
   then performs its ordinary permission, authorization and membership checks
   for that member.
4. **Attribution.** The principal is `{ kind: "user", id: <member> }` with a
   new optional `automation: { id, revisionId }` field on the user actor. Action
   receipts, records that store the actor and events that copy it name both the
   automation and the member. Existing actor checks (`kind === "user"`, member
   ID equality) are unaffected.
5. **Execution.** The module subscribes through the `EventBus` (ADR 0004) to
   every typed event the composition passes. Post-commit, from the outbox
   worker, it loads the current revision in a read transaction (no in-process
   cache, so a publication applies to the next event in every process),
   evaluates enabled rules for that event type, and calls `ActionRuntime.execute`
   once per matching rule with the retry key
   `automation:<automation id>:<revision id>:<event id>` (hashed beyond 200
   characters). Redelivery reuses the receipt and cannot duplicate the effect; a
   rule already recorded as succeeded for an event is skipped even if a later
   revision carries it. Events whose actor carries an automation marker never
   trigger automations, so rules cannot chain or loop.
6. **Failures.** Each run is one `automation_runs` row per automation,
   revision and event, with outcome, attempt count and a sanitized error (an
   action error code and message or schema paths, never stack traces or
   values). Action and input errors are final and are not retried. Any other
   error is recorded and rethrown, so the outbox's own retry and dead-letter
   policy applies; the module adds no retry loop. The module never calls
   external services: it can only call public actions (ADR 0023).
7. **Preview, publication and revert (ADR 0015).** Preview reports which event,
   action, condition fields and input mappings resolve, who will be
   responsible and whether that member is currently permitted, and publishes
   nothing. Publication appends an immutable revision with the action's retry
   receipt and an `automations.configuration.published` outbox event, guarded by
   the expected current revision. Revert republishes earlier content as a new
   revision after the same validation against today's composition, so a rule
   whose event, action or inputs no longer exist fails the revert; responsibility
   for restored rules that differ from the current revision moves to the
   reverter.
8. **Upgrades (ADR 0017).** The registered configuration schema refines content
   against the live registries, so the existing configuration preflight in
   `installation check` blocks an upgrade whose candidate composition no longer
   declares an event, action or input that the current published revision
   references, disabled rules included.
9. **Browser.** A compact Automations page lists rules with their responsible
   member, run and failure counts for the current revision and the last error;
   an editor with select-driven event, condition and input rows built from the
   catalog; preview; publish; enable and disable (each a publication); revision
   history with revert; and the recent run log. It states that automations react
   to events only.

## Consequences and limits

Owners can add, change, disable and revert small reactions without a build,
and the effects carry the same receipts, permissions and membership checks as
the member doing the work by hand. A plugin remains the answer for anything
with branching, more than one action, computed values, time or external calls.

- **Typed events only.** Event types published without a `defineEvent` payload
  schema (several modules today) cannot be selected until their module exports
  one. The manifest's `subscribes` list stays empty because subscriptions follow
  configuration; the composition's `events` list bounds them.
- **Top-level fields only.** Conditions and mappings address top-level payload
  fields and input properties. Nested paths, string templates and arithmetic are
  out of scope.
- **Type checks are best effort.** Publication compares JSON Schema types; the
  action's own input schema remains authoritative and an invalid mapped value
  fails the run with an `INVALID_INPUT` record.
- **Role map changes.** Execution uses the host role map of the running build.
  A changed role map changes what existing rules may do, as it does for people.
- **One run row per revision.** Run counts are per automation and revision;
  republishing starts new counts. Rows are retained; no pruning or export yet.
- **No cache.** The current revision is read once per delivered event of an
  automatable type. If this becomes a measurable cost, a revision-checked cache
  can be added without changing the contract.
- **Not included:** schedules or time-based triggers, manual "run now", dry runs
  against past events, notifications on failure, agent-proposed automations,
  and synchronizing exported configuration back from the customer repository
  (still deferred by ADR 0015).
