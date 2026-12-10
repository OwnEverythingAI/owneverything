# 0078. An automation's call to an approve-by-default external tool waits for approval

- **Status:** Accepted
- **Date:** 2026-12-10
- **Extends:** ADR 0043 (typed automations), ADR 0062 (Personal AI
  Connections), ADR 0070 (open integration packs), ADR 0072 (approve-by-default
  tools). Changes how ADR 0043's rule that an automation's action "runs
  through the ordinary action runtime" as its responsible member applies to
  one action, `workspace.externalTool.invoke`. Adds one capability port,
  `automations.approval-standing` (additive). No action, permission or schema
  changes.

## Context

ADR 0072 lets a pack mark a high-blast-radius tool (an external send, a
broadcast, a delete) `defaultApproval: "always_approve"`, "enforced for both
Autonomous Agents and Personal AI Connections". The action runtime enforces it
in two places: an agent's autonomy decision, and a check for a member acting
through a Personal AI Connection.

An automation is neither. ADR 0043 runs a rule's action as
`{ kind: "user", id: <responsible member>, automation: { id, revisionId } }`,
and ADR 0070 exposes external tools to automations as `ext.<app>.<tool>`
actions that route through `workspace.externalTool.invoke`. A user actor with
an automation marker matched neither check, so a rule called an
approve-by-default tool with no review: every matching event queued the
external call at once.

That made a rule a way around the review the tool's author and the workspace
owner asked for. A rule runs unattended, on events that outside systems can
cause (an inbound webhook, a form), for as long as it stays published. It is
the least supervised of the three callers, and ADR 0075 lets a member's AI
client publish one.

## Options considered

1. **Leave it, and document that a published rule is the approval.** The
   member who publishes a rule holds the tool's permission and chose the
   action. But they approved a pattern, not each call with its input, and the
   input comes from an event payload nobody has read. It also makes the pack's
   setting mean something different depending on the caller.
2. **Refuse the call, and refuse to publish such a rule.** Simple and safe,
   but it removes the most useful rules a pack makes possible ("when a deal is
   won, add the contact to the campaign") instead of putting a person in the
   loop.
3. **Pause the call in the Approvals Inbox, as for an agent.** The rule
   requests the call; a person reviews the exact input, may edit it, and
   approves or rejects it. The machinery exists and already handles a
   requester that is not a managed agent.

## Decision

Option 3. When an automation invokes an external tool whose effective approval
setting is `always_approve`, the runtime stores the call in
`workspace_approvals` and publishes `workspace.approval.requested` instead of
queueing it. The request names the rule as `automation:<rule id>` and carries
the reason `Automation rule: <name>`. Approving it queues the external
execution once, keyed to the approval, exactly as for an agent's request.

- **Effective setting.** The pack's `defaultApproval`, or the owner's
  per-tool override in the installed pack. An owner who sets a tool to `auto`
  lets rules call it unreviewed, deliberately.
- **Who may approve.** Anyone who may resolve approvals and holds the tool
  action's own permission (ADR 0063's three checks).
- **A request lives only as long as its rule may act.** A pending request has
  no expiry, and its input came from an event nobody chose, so approval checks
  the rule again. Core asks the Automations module through the
  `automations.approval-standing` port, in the approval's transaction, and
  refuses the approval unless all of this holds:
  - the rule is still published and enabled;
  - the rule is unchanged since it asked: the same event, conditions, action,
    input mapping and responsible member as in the revision that made the
    request (a new name, or a publication that touched other rules, changes
    nothing);
  - the responsible member is still in the workspace, still holds the tool
    action's permission, and still passes that action's own authorization
    (an editor or owner, for an external tool).

  An edited rule's earlier requests are therefore dead: they were built from a
  rule that no longer exists in that form, and a later event asks again under
  the current rule. A rule published again exactly as it was stands again. A
  refused request stays pending, with the reason, until someone rejects it;
  nothing removes it automatically. When no module provides the port, core
  refuses every automation request.
- **What the approved call runs with.** The permissions the rule's responsible
  member had when the rule asked, less any they have lost since, limited to the
  apps still enabled.
- **A person stays direct.** A member who invokes the same tool by hand, in
  the browser or the CLI, is not paused: they are present and chose that call.
  Reads are never paused.
- **The run log.** The run is recorded as succeeded, because the rule did what
  it does: it asked. The call's outcome is on the approval and the external
  tool execution. A redelivered event reuses the rule's retry key and gets the
  same request back.
- **Where a rule is built.** The action list in the editor and
  `automations.action.search` say that an approve-by-default tool's calls wait
  in the Approvals Inbox.

## Consequences

- `always_approve` now means the same thing for every unattended caller. A
  rule that calls such a tool produces one approval per matching event; a
  workspace that wants it unattended sets the tool to `auto`.
- Behaviour changes for any rule already published against an
  approve-by-default tool: its calls stop running on their own and wait. No
  migration is needed; nothing stored changes shape.
- A busy trigger can fill the inbox. Batch approve helps; a rate limit or a
  digest for automation requests is not built.
- The run log cannot yet show "waiting for approval" as its own outcome. That
  needs a new value in the run outcome contract and is left for a later
  change.
- A request from a rule that is gone, disabled or edited, or whose
  responsible member lost the right, cannot be approved into execution. It
  still sits in the inbox until rejected. Cancelling such requests when the
  rule is published, in the same transaction, is not built.
- Core now depends on a port that the Automations module provides. A
  composition that replaces that module must provide the port, or its rules'
  requests can only be rejected.
- Only `workspace.externalTool.invoke` is affected. Other `external_effect`
  actions an automation can call run as before; whether they should also
  pause is a separate decision.
