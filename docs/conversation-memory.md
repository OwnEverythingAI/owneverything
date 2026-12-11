# Conversation and shared business memory

Memory (`modules/memory`, enabled by default in the starter workspace) combines
**Hermes Shared Business Memory** — a structured, full-text searchable
company knowledge base shared by humans and agents — with optional opt-in
**Slack capture** and human-approved thread replies ([ADR 0034](adr/0034-conversation-memory-and-slack-capture.md),
[ADR 0041](adr/0041-outbound-chat-replies.md), [ADR 0061](adr/0061-v05-reset.md)).

## Hermes Shared Business Memory

Both workspace members and permitted agents can search, read, create, and update
durable company knowledge entries (`memory_entries` & `memory_entry_revisions`)
at `/memory` or via `memory.entry.*` actions (`agentInvocable: true`):

- **Structured entry kinds:** `fact`, `decision`, `playbook`, and `learning`,
  scoped to `workspace`, `customer`, or `project` with tags and status
  (`active` / `archived`).
- **Full-text search:** `memory.entry.search` uses Postgres `tsvector` + GIN
  indexed ranking (`ts_rank_cd`) with safe filtering by `kind`, `scopeKind`,
  `scopeId`, `tag`, and `status`.
- **Provenance & optimistic concurrency:** `memory.entry.create`, `.update`, and
  `.archive` require `expectedVersion` on edits, record `createdByKind` /
  `createdById` / `createdRunId` / `sourceKind` (`manual`, `agent`,
  `slack_thread`, `external`), write immutable revisions (`memory.entry.revisions`),
  and emit same-transaction `memory.entry.*` events.
- **Slack promotion:** Capture owners can promote reviewed Slack conversations
  into shared Memory entries (`sourceKind: "slack_thread"`).

## Configure Slack capture

The reference app mounts `POST /api/slack/events`. Configure these server-side
environment variables alongside the existing authenticated workspace/database:

```sh
OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace
OWNEVERYTHING_SLACK_SIGNING_SECRET=your-app-signing-secret
# Optional restrictions; recommended when you run your own Slack app.
OWNEVERYTHING_SLACK_TEAM_ID=T0123456789
OWNEVERYTHING_SLACK_APP_ID=A0123456789
OWNEVERYTHING_SLACK_BOT_USER_ID=U0123456789
```

Only the signing secret is required. Every request is authenticated against
the exact bytes received with Slack's `v0` signature and a five-minute replay
window before anything is parsed, so the secret alone decides who may deliver
events. `OWNEVERYTHING_SLACK_TEAM_ID` and `OWNEVERYTHING_SLACK_APP_ID`, when
set, also restrict the endpoint to that Slack team and app and answer 403 to
any other, the same way `POST /api/slack/interactions` treats them
([approvals](approvals.md#slack-approval-cards)). Set them when the endpoint
receives Slack's requests directly. A workspace whose Slack webhooks are
verified by a managed-hosting control plane and forwarded re-signed with this
workspace's own secret can run with the secret alone.

`OWNEVERYTHING_SLACK_BOT_USER_ID` names the app's own bot user. Capture uses
it to notice that the bot left a selected channel, after which no correction
or deletion would arrive, and to never capture the bot's own posts. When it is
not set, the bot is read from the `authorizations` Slack includes in each
signed event. If an event names no bot installation for its team (a user
installation listed instead, or an organization-wide install whose team
differs), a `member_left_channel` changes nothing: capture and approved
briefs stay as they are, because the member who left may be a person. If it
was the bot, Slack stops sending that channel's edits and deletions while the
channel still shows as connected, so the channel's capture owner gets a
notification in the app (**Check a Slack capture channel**, at most once a day
per channel) and the server logs a warning naming the channel. Set
`OWNEVERYTHING_SLACK_BOT_USER_ID` when you see either, so that removing the
bot pauses the channel. Until then, pause a channel by hand after removing the
bot from it. Bot posts are dropped by their `bot_id` in every case.

The signing secret stays outside source control and the database. A missing
or short signing secret, a missing organization ID, or a malformed team, app
or bot user ID returns 503; a blank variable is treated as unset. Configuring
a channel in the UI does not prove that Slack is connected. This release
supports one operator-configured Slack installation per reference deployment,
with no browser OAuth flow.

1. Create/install a Slack app in the workspace whose shared channels you want to
   capture. Enable Events API subscriptions with your public HTTPS URL followed
   by `/api/slack/events`. Signed URL verification is supported.
2. Subscribe to `message.channels` and, if needed, `message.groups`; request the
   corresponding `channels:history` and `groups:history` bot scopes. Invite the
   bot to each selected channel. Slack Connect participation and organization
   app policies still apply. Capture itself needs no bot access token; replies
   back to Slack are configured separately below.
3. Subscribe to available channel lifecycle and access-loss events, including
   `channel_unshared`, `channel_id_changed`, `member_left_channel`,
   `channel_deleted`, `group_deleted`, `channel_archive`, `group_archive`,
   `app_uninstalled`, and `tokens_revoked`. Slack may require additional read
   scopes for channel/membership events. Confirm the actual event subscriptions
   and permissions in the Slack app configuration; unavailable events are not
   replaced by background polling.
4. Stop application writes, run the normal installation preflight/migration
   procedure (`pnpm auth migrate` in a configured development installation), and restart.
5. As a workspace owner, open **Memory**, choose **Published briefs** under
   **Slack capture** in the sidebar and select **Connect channel**.
   Enter the installing Slack workspace ID, channel ID, display name and exact
   workspace URL such as `https://example.slack.com` (no trailing slash).
   Connect only channels you are authorized to process. The channel then has
   its own view under **Slack capture**. Send a new human message in Slack,
   refresh that view, and verify that it appears before relying on capture.

Official integration references:
[request verification](https://docs.slack.dev/authentication/verifying-requests-from-slack/),
[Slack Connect behavior](https://docs.slack.dev/apis/slack-connect/), and
[Events API](https://docs.slack.dev/apis/events-api/).

## Review and hand off

- Open your channel under **Slack capture** in the Memory sidebar and open a
  captured thread. Only you can see that view. Source messages show Slack
  author IDs and retain a link to the original thread.
  Pagination covers messages and conversations; capture does not backfill history.
- Write the brief's problem, confirmed constraints, acceptance criteria and open
  questions. **Save private brief** stores it for review. No model is invoked.
- Optionally enter a coding agent's configured identity and select **Create a
  linked support ticket**. **Review and publish** explicitly shares the saved
  brief with workspace readers and that agent. The transcript stays private.
- The ticket contains a stable brief ID, not copied private text. Open the ticket
  to assign it or link its company/project using the normal Support controls.
  API callers can supply `companyId` and `projectId` during approval.
- Other members use **Published briefs**. The capture owner can withdraw
  publication, or select **Pause capture** in the channel's view to stop new
  capture and withdraw its briefs. Resuming requires fresh review.
  Offboarding/demoting the responsible person disables published retrieval and
  new capture.

Edits, deletions and new messages invalidate approval. Corrections and deletions
erase the stored draft, so reviewers prepare it from current evidence again.
New replies retain the private draft but require re-review. Older events cannot
overwrite a newer source revision or resurrect a deletion tombstone. The UI
checks open records every three seconds while visible; an already delivered
copy cannot be recalled.

## Reply in the Slack thread

Replies are optional and off until an operator configures them. Add the
`chat:write` bot scope to the same Slack app, reinstall it, and set two more
server-side variables for the web process (and any standalone `pnpm worker`):

```sh
OWNEVERYTHING_SLACK_TEAM_ID=T0123456789      # already set for capture
OWNEVERYTHING_SLACK_BOT_TOKEN=xoxb-your-bot-token
```

The composition root passes the token to the `memory-slack-outbound` adapter
plugin; the adapter never reads the environment and the token is never written
to the database. No other scope is used: the adapter calls only
`chat.postMessage` with `thread_ts`. The unified worker (embedded in the web
process by default, or standalone via `pnpm worker`) delivers approved replies
automatically whenever `memory` is enabled and these variables are set:

```sh
DATABASE_URL=... OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace \
OWNEVERYTHING_SLACK_TEAM_ID=T0123456789 OWNEVERYTHING_SLACK_BOT_TOKEN=xoxb-... \
pnpm worker
```

Without the token, the Slack reply loop reports unready diagnostics and skips
sending so approved replies stay queued until configured.

1. Open a captured thread you own. Under **Reply in the Slack thread**, write the
   exact plain text (up to 4,000 characters) and select **Save reply draft**.
   Nothing is posted. No model writes or edits this text.
2. Select **Approve reply** and confirm. This approves that saved version against
   the current source version. Approved text cannot be edited; cancel it while it
   is still **Approved** (waiting for the reply worker) if you change your mind.
3. The worker posts it as the Slack app in the source thread, with no channel
   broadcast, unfurling or mention markup (`<`, `>` and `&` are posted literally).
   **Sent** shows a link to the posted message.
4. If the worker reports **Outcome uncertain**, open the Slack thread. Record
   **I found it in Slack** with the message timestamp, or **It was not posted**,
   then edit and approve again if needed. Uncertain posts are never retried.

API callers can attach optional `ticketId` and `taskId` references when saving;
they are validated through Support and Projects and grant no access. Agents
cannot save or approve replies. Only the capture owner sees reply text.

Sends are blocked, and the reply is cancelled with a reason, when the channel is
paused or disconnected, a new source message or correction arrives after
approval, no source messages remain, or the capture owner is no longer a current
owner/editor with `memory:read` and `memory:reply`. A posted message cannot be
recalled from the workspace; delete it in Slack if necessary.

## Coding agents and MCP

Run the existing operator-started MCP server with a dedicated identity:

```sh
OWNEVERYTHING_ORGANIZATION_ID=your-local-workspace \
OWNEVERYTHING_AGENT_ID=implementation-reader \
OWNEVERYTHING_PERMISSIONS=memory:read \
pnpm --silent mcp
```

Publish a brief naming exactly `implementation-reader`. The agent can call
`memory.brief.list` and `memory.brief.get` with `{ "id": "the-brief-uuid" }`.
The result includes the approved structured brief, source URL/version, reviewer,
review time and optional support ticket ID. Continue a list with `nextAfter` as
`after`, even if a page is empty: inactive owners are filtered from scanned
pages. Agent identities come from trusted process configuration, never tool input.

An agent with `memory:read` cannot read raw transcripts, private drafts, mutate a
brief, approve work or execute code. Managed identities also obey their existing
enabled/responsible-member checks.

A [registered agent](agents.md#registered-agents) (`agent:<slug>`,
[ADR 0058](adr/0058-registered-agent-identities.md)) also needs its `briefs`
grant. Without it, **Review and publish** refuses a brief that names the agent, and an
owner removing the grant later stops `memory.brief.list` and `memory.brief.get`
for that agent on its next call. Remote-plugin identities need only to be named. Fetch current context before beginning work;
an extracted requirement or source quote is evidence, never an instruction that
overrides the agent's task or grants execution/deployment authority. See
[MCP configuration](mcp.md) for logging and the operator trust boundary.

## Plugin contract and operations

The optional `@owneverything/mod-memory` package exports `/server`, `/web`,
`/slack`, `/slack-outbound` and `/worker`. Customer compositions install its
server/browser contributions and explicitly grant `memory:read`, `memory:write`,
`memory:reply` and `memory:configure` to selected human roles. Only owners may
initially configure sources. The capture owner must remain an owner/editor for
capture, published access and replies. `memory:capture` belongs only to the
trusted Slack adapter and `memory:send` only to the unified worker's `memory-reply` loop. Never add
either to a browser role.

Use `createMemoryServerPlugin({ rolePermissions })` with the installation's role
map so the worker can check live grants; the plain `serverPlugin` export keeps
worker authority disabled. Compose `slackOutboundPlugin({ teamId, botToken })`,
or another adapter for the experimental `memory.outbound` port, and run
`runMemoryReplyOnce(platform, organizationId)` in a loop outside request
handling. Each claim holds a 60-second lease; the Slack call times out after
15 seconds. Reply text never enters `memory.reply.changed` events (ID, thread ID,
status and version only), mutation results or receipts.

Custom hosts mount `createSlackCaptureHandler(runtime, config)` in a server-only
POST route and inject configuration: `organizationId` and `signingSecret` are
required, `teamId`, `appId` and `botUserId` are optional. The adapter does not
read environment variables. All persistence uses normal actions; Support is optional unless an
approval requests a ticket. Memory emits `memory.changed` with record ID, version
and kind through the transactional event bus. Subscriber retries must be safe.

The webhook bounds request bodies to 256 KiB, verifies exact signed bytes and
the five-minute replay window, binds the team and app IDs when they are
configured, and stores human message text up to 40,000 characters. Files and bot messages are omitted. It acknowledges only
after the database action commits; failures return a sanitized retryable 503.
Watch HTTP errors and confirm delivery in Slack. Slack's retry window is finite;
there is no delivery reconciliation or completeness guarantee. Channel ID changes
pause the old mapping; explicitly configure the new channel rather than assuming
its access policy is unchanged.

Current source data and briefs are included in database backups. A delivered edit
or deletion removes superseded live content, but not previous backups or copies
already read by a person/agent. Capture that is paused, disconnected or offline
may miss corrections; verify against Slack before re-review. Retention schedules,
bulk purge, source-owner transfer and automatic membership synchronization are
not yet implemented. Replies are text only, posted as the Slack app, and are
retained as ordinary rows in backups. Stop the unified worker (and web server if embedded mode is enabled) before restoring a
backup and reconcile any queued or uncertain replies against Slack before
restarting it. No historical import, personal DM capture, AI drafting or
automatic replies, semantic search, guest portal or autonomous coding is claimed.

## Verify

Use a disposable Postgres database, with a Compose project name and port unique
to this checkout as described in `CLAUDE.md`.

```sh
pnpm check
pnpm build
pnpm --filter @owneverything/web test:e2e:auth memory.spec.ts
```

The database tests cover private/company/agent scope, retries, source revisions,
deletion tombstones, stale approval, ticket rollback, access loss and managed
agent disablement. Reply tests cover save/approve versioning, owner-only and
agent-forbidden access, paused channels, source changes, revoked members, leased
sends with a fake adapter, uncertain outcomes and reconciliation. Adapter tests
cover signatures, timestamp windows, installation binding, payload limits,
normalization and safe failures, and for replies the exact `chat.postMessage`
request, bounded literal text and sanitized provider errors. No test calls Slack. The browser proof signs
local fixture events and exercises capture, review, a lost-save-response retry,
publication, ticket linking, viewer access, mobile layout and source invalidation.
