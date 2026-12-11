# Approvals Inbox, team approvals and Slack cards

When an agent calls an action its autonomy policy marks `approve`, the call is
validated, authorized and stored in `workspace_approvals` instead of running
([agents](agents.md)). A person then reviews it at `/approvals`, through a
[Personal AI Connection](mcp.md), or from a Slack approval card, and approves
or rejects it. This page covers who may do that and how the Slack path works
([ADR 0062](adr/0062-personal-ai-connections-and-operational-authority.md),
[ADR 0063](adr/0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md)).

## External tools that always need approval

An integration pack can mark an external tool `always_approve`
([ADR 0072](adr/0072-open-integration-packs-stage1-refinements.md)); an owner
can change that per tool on the installed pack. A call to such a tool waits
here whoever makes it unattended:

| Caller | Shown in the inbox as | What happens |
| --- | --- | --- |
| An Autonomous Agent | the agent's ID | Waits for approval |
| A member's Personal AI Connection | `personal-ai:<connection>` | Waits for approval |
| An [automation](automations.md) | `automation:<rule id>`, with the reason `Automation rule: <name>` | Waits for approval ([ADR 0078](adr/0078-automations-honour-external-tool-approval.md)) |
| A member, by hand in the browser or the CLI | not shown | Runs directly |

A request from an automation can be approved only while the rule that made it
may still act: still published and enabled, unchanged since it asked, and with
a responsible member who is still in the workspace and still allowed to make
the call. Otherwise approval is refused with the reason, and the request stays
pending until someone rejects it.

A member who invokes the tool by hand is present and chose that call, so it is
not paused. An approved call is queued once and runs outside the approval's
transaction; `workspace.externalTool.status` reports its result.

## Who can review and resolve

- **Owners** always can.
- **Editors** can when the host's role map grants them `approval:read` and
  `approval:manage`. The reference app grants both when the operator sets
  `OWNEVERYTHING_TEAM_APPROVALS=1`; a customer host adds the two permissions
  to `editor` in `src/composition/server.ts`. Without the grant, approvals
  stay owner-only, which is the default.
- **Viewers, agents and services** never can, whatever a role map says.

Three checks apply to every list, read, approve, reject and batch approve,
whichever surface the request comes from:

1. The role map must grant the approval permission.
2. The member's role is read again inside the transaction. A member who was
   demoted or removed after signing in is refused on their next call.
3. To approve, the member must also hold the permission of the action being
   approved. Approval access never lets an editor approve something the editor
   role could not do by hand.

An approved action runs as the agent that requested it, with the permissions
and grants that agent had when it asked, and records the approver in
`resolvedBy`. Where the approver's own access to a record matters, the action
checks `approvedBy`: Inbox refuses an approver who cannot use the mailbox the
reply would be sent from. A plugin whose approved actions touch
access-controlled records should do the same.

### Seeing what a request will do

A request stores the action and its input, and an input is often just a
record ID. An action can describe the request for its reviewer
([ADR 0080](adr/0080-support-email-channel.md)): the review panel then shows
**What approving will do**, with the record and a button to open it, a few
facts, the start of any text that leaves the workspace, and a warning when
approving would fail. `support.reply.send` does this for an email reply. The
summary is read when the request is opened, only for a reviewer who holds the
action's own permission, and is never in the list or on a Slack card. A plugin
adds one with `approvalSummary` on its action definition.

Such a request is approved one at a time. It has no checkbox in the list
(`reviewIndividually`), and `workspace.approval.batchApprove` answers it with
"Review this request individually" while approving the rest. When the summary
cannot be built, or the request cannot be read again, the panel says so
(`summaryUnavailable`) and **Approve** stays disabled until the reviewer
confirms having checked the request another way.

A member's Personal AI Connection that holds the action's permission reads
the same summary through `workspace.approval.get`. That is intended: it acts
as the member, who can read the same record through the app's own tools. An
Autonomous Agent cannot read approvals at all.

### Edit before approving

**Edit input before approving** in the review panel, or `input` on
`workspace.approval.approve`, replaces the stored input. The edited input must
pass the action's own schema and validation. The approval keeps the agent's
original input in `originalInput` and the editor in `editedBy`. Because edited
input still runs with the agent's grants, treat approval access as trust to
direct that agent, not only to confirm it.

## Slack approval cards

`POST /api/slack/interactions` receives Slack interactivity for one workspace.
It answers 503 until `OWNEVERYTHING_SLACK_SIGNING_SECRET` is set, the same
secret `POST /api/slack/events` uses ([conversation memory](conversation-memory.md)).
In the Slack app, set **Interactivity & Shortcuts → Request URL** to your
public URL followed by `/api/slack/interactions`.

Every request is authenticated against the exact bytes received with Slack's
`v0` signature and a five-minute replay window before anything is parsed.
`OWNEVERYTHING_SLACK_TEAM_ID` and `OWNEVERYTHING_SLACK_APP_ID`, when set, also
restrict the endpoint to that Slack team and app.

**Approve** and **Reject** on a card resolve the approval through
`workspace.approval.approve` or `workspace.approval.reject`:

- as the workspace member who linked the clicking Slack account (below), with
  that member's current role and the three checks above;
- for the approval version the card was posted for, so a card for an approval
  that changed since resolves nothing;
- with one retry key per click. A click delivered twice replays its recorded
  result and resolves nothing twice.

The card is then replaced, for everyone who can see it, with the outcome and
who resolved it. A click on a stale copy of an already resolved card replaces
that copy with the real outcome. Refusals (not linked, no permission, changed,
not found) are shown only to the person who clicked, in fixed wording; action
error text is never sent to Slack. Refused attempts appear in the
[audit trail](audit.md) like any other refused action. **Review or edit** is a
link to the Approvals Inbox, where input can be edited before approving.

### What posts the card

Nothing in the default composition posts approval cards yet. This release
ships the receiving half: the endpoint and the card contract.
`slackApprovalCard(approval, { inboxUrl })` from `@owneverything/host/server`
builds the message a notifier should post with `chat.postMessage`. The card
shows the action name, its risk tier, the requesting agent and the reason. It
never includes the action's input, which may hold private text. Each button's
value is `{"id":"<approval id>","v":<version>}` and nothing else; the endpoint
ignores every other part of the card.

### Linking a Slack account to a member

A Slack account acts for a member only after that member links it. The link
is the member's own active, member-scoped `slack` connection whose
`externalAccountId` is their Slack member ID and whose `metadata.teamId` is the
Slack team ID. There is no screen for this yet; a signed-in member can create
the link from their own browser session:

```js
await fetch("/api/actions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    action: "workspace.connection.create",
    idempotencyKey: crypto.randomUUID(),
    input: {
      domain: "chat",
      provider: "slack",
      label: "My Slack account",
      kind: "custom",
      scope: "member",
      externalAccountId: "U0123456789",
      metadata: { teamId: "T0123456789" },
    },
  }),
});
```

A member-scoped connection always belongs to the member who created it, so
nobody can link a Slack account on another member's behalf. A member who
claims someone else's Slack ID only lets that Slack account act with the
claimant's own access, under the claimant's name. If two members claim the
same Slack account, neither link is honoured until one is disconnected.
Disconnecting the connection, or losing workspace membership, ends the link.
The role is never stored on the link: it is read from current membership on
every click.

### Message shortcuts

A composition root can register handlers for Slack message shortcuts by
`callback_id`:

```ts
handleSlackInteraction(request, getWorkspace(), {
  shortcuts: { save_message: async ({ shortcut, principal, execute }) => … },
});
```

The handler receives the selected message, the linked member's principal and
the runtime's `execute`, and returns text shown only to that member. It runs
only for a linked member. No shortcut handler is registered by default, and an
unregistered shortcut is declined with a private notice.

### Behind a forwarding control plane

A scale-to-zero deployment can terminate Slack's webhook on an always-on
router, verify Slack's signature there, acknowledge Slack at once, and forward
the same bytes to the workspace signed with that workspace's own
`OWNEVERYTHING_SLACK_SIGNING_SECRET` in the same `v0` format. The workspace
does not need to answer within Slack's three seconds: visible replies go to
Slack's `response_url`, which is only ever fetched on `hooks.slack.com` or
`hooks.slack-gov.com` over HTTPS. A 5xx answer means the forward may be
retried; the per-click retry key makes that safe.
