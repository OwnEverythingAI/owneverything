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

The delivery worker does, through the `notifications.delivery` port and its
Slack adapter. Nothing is posted until a workspace owner has connected the
workspace's Slack app (below) and the server has a public URL
(`OWNEVERYTHING_PUBLIC_URL`).

1. An agent's call is stored as a pending approval and
   `workspace.approval.requested` is published in the same transaction.
2. The core workspace plugin's subscriber queues one delivery per destination
   in `workspace_notification_deliveries`. It never calls Slack. A redelivered
   event queues nothing twice.
3. The `workspace:notification-delivery` worker loop (in the embedded worker,
   `pnpm worker` or a [tick](hosting.md#scale-to-zero-post-apiinternaltick))
   claims one delivery with a 60-second lease, rechecks it, resolves the
   sending credential and posts the card with `chat.postMessage`, outside any
   transaction.

**Who receives a card**

- One shared channel, if the owner named an approval channel
  (`metadata.approvalChannelId`) on the workspace's Slack connection. Everyone
  in that channel sees the card; only linked members with approval access can
  resolve it.
- Each current member who may resolve approvals (their role holds
  `approval:read` and `approval:manage` in the host's role map; viewers
  never) and has an active linked Slack account in the same Slack workspace
  that no other member also claims. The card arrives as a direct message from
  the app.

Immediately before posting, the worker checks again that the approval is still
pending at the version it was queued for, that the Slack connection is still
active, and that the member still uniquely links that account and may still
resolve approvals. Otherwise the delivery is cancelled and nothing is posted.

**Which token posts it.** Outbound delivery resolves credentials from the
workspace's active workspace-scoped `slack` connection in one of two ways:

1. **OAuth via `OAuthBrokerPort` (preferred):** When `OAuthBrokerPort` is
   provided (for example via `nangoOAuthBrokerPlugin` or a direct OAuth
   broker) and the workspace has an active `oauth2` Slack connection, the
   worker resolves a fresh `accessToken` through `refreshConnectionToken`.
2. **Manual local `botToken`:** For self-hosted workspaces without an OAuth
   app, an owner can store a workspace-scoped `slack` connection with a sealed
   `botToken` (`xoxb-`) secret in the [connections vault](connections.md).

In either case the token is opened for one call, needs only the `chat:write`
scope, is never read from the environment, and is separate from
`OWNEVERYTHING_SLACK_BOT_TOKEN`, which the Memory reply adapter uses.

**What the card shows.** `slackApprovalCard(approval, { inboxUrl })` from
`@owneverything/host/server` builds it: the action name, its risk tier, the
requesting agent and the reason. It never includes the action's input, which
may hold private text. Each button's value is
`{"id":"<approval id>","v":<version>}` and nothing else; the endpoint ignores
every other part of the card.

**Outcomes.** Each delivery ends in one state:

| Status | Meaning |
| --- | --- |
| `sent` | Slack confirmed the post; the message timestamp is recorded. |
| `failed` | Slack answered that it did not post, for example `not_in_channel` or `invalid_auth`. The code is recorded, never Slack's text. |
| `queued` again | Slack rate limited the call (HTTP 429). Nothing was posted, so the delivery waits for Slack's `Retry-After` and is tried again, three calls in all, before it is recorded as `failed`. A `Retry-After` longer than 300 seconds is cut to 300, so the next call can land inside Slack's window and use up one of the three. |
| `uncertain` | The call started and could not be confirmed: a lost response, a timeout, a server error, an unreadable answer, or a worker that stopped mid-call. The card may have been posted, so it is not sent again. |
| `cancelled` | Stopped before the call because it no longer applied. |

Owners, and editors with approval access, read them with
`workspace.notificationDelivery.list` (optionally `{ "subjectId": "<approval id>" }`).
The request stays in the Approvals Inbox whatever happens in Slack. A second
card for the same approval would be harmless, but an unconfirmed post is still
never repeated ([ADR 0036](adr/0036-customer-inbox-and-reviewed-email.md)).
A rate-limited call is the one thing retried, because Slack did not process
it. Delivery rows are kept; there is no retention schedule for them yet.

A card is not updated when its approval is resolved somewhere else. Pressing a
button on it then replaces that copy with the real outcome.

### Connecting the workspace's Slack app

A workspace owner connects Slack once, either through an OAuth-backed Slack
connection (`OAuthBrokerPort`, with `kind: "oauth2"` and `metadata.teamId`) or
manually in **Approvals → Slack → Slack app for this workspace** for
self-hosted deployments:

1. Create a Slack app with the `chat:write` bot scope and install it in your
   Slack workspace (or connect via your OAuth broker).
2. In the Slack app, set **Interactivity & Shortcuts → Request URL** to your
   public URL followed by `/api/slack/interactions`, and set the app's signing
   secret as `OWNEVERYTHING_SLACK_SIGNING_SECRET` on the server.
3. For a manual self-hosted connection, enter the Slack workspace ID (it starts
   with `T`), the app's Bot User OAuth Token (`xoxb-`), and optionally the ID
   of one shared channel for approval cards. Invite the app to that channel.
   For an existing OAuth or manual connection, you can set or clear the shared
   approval channel ID from the same settings page.

Manual setup stores a workspace-scoped `slack` connection with
`metadata.teamId`, optional `metadata.approvalChannelId` and the sealed
`botToken` secret. It does not test the token against Slack; a wrong token
shows up as a `failed` delivery with `invalid_auth`. Everyone in the approval
channel sees every card, whether or not they can resolve it; the view keeps
saying so beside the saved channel. **Disconnect** erases stored secrets,
cancels queued cards and stops new ones. When `OAuthBrokerPort` is configured,
an active `oauth2` workspace connection is preferred over a manual `botToken`
connection.

### Linking a Slack account to a member

A member's linked Slack account is stored as an active `member`-scoped `slack`
connection (`externalAccountId` is the Slack member ID, `metadata.teamId` is
the Slack workspace ID), recorded when the member links Slack via OAuth (where
Slack OAuth proves `(team_id, user_id)` directly).

- Two members claiming the same Slack account resolve to `ambiguous` and fail
  closed: neither can act through it and neither receives direct cards for it.
- The member's role is never stored on the link: it is read from current
  membership on every click and before every card.
- **Approvals → Slack → Your Slack account** shows the member's active linked
  Slack account (if any) and lets them **Unlink** it
  (`workspace.connection.disconnect`).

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

### Another delivery adapter

`notifications.delivery` is an experimental capability port
([ADR 0023](adr/0023-capability-ports-and-adapter-plugins.md)). Core owns the
queue, the recipients and the checks; an adapter only posts one approval card
to one address with the credential the worker hands it, answers `sent` or
`rejected`, and throws when it cannot confirm either. A composition root that
wants a different transport replaces `slackApprovalDeliveryPlugin` with its own
plugin providing the same port. One adapter is installed at a time.

### Behind a forwarding control plane

A scale-to-zero deployment can terminate Slack's webhook on an always-on
router, verify Slack's signature there, acknowledge Slack at once, and forward
the same bytes to the workspace signed with that workspace's own
`OWNEVERYTHING_SLACK_SIGNING_SECRET` in the same `v0` format. The workspace
does not need to answer within Slack's three seconds: visible replies go to
Slack's `response_url`, which is only ever fetched on `hooks.slack.com` or
`hooks.slack-gov.com` over HTTPS. A 5xx answer means the forward may be
retried; the per-click retry key makes that safe.
