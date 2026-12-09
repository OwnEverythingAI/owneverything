# Internal messaging

The Messages app provides workspace/private channels, one-to-one direct
messages, threads, plain-text search, mentions, in-app notifications, durable
unread state, and author edits, deletion and emoji reactions. Conversations refresh every three seconds while the page is
visible. Human teammates and explicitly scoped onboarding agents can participate;
see the [agent guide](agents.md) for the reviewed workflow and resource grants.

## Use the workspace

1. Configure [workspace authentication](authentication.md), run migrations with
   `pnpm auth migrate`, and sign in. New installations include Messaging in the
   default server and browser compositions.
2. Open **Messages** and choose **New channel**. Workspace channels are readable
   by everyone in the workspace; private channels are initially visible only to
   their creator. An optional project reference gives the conversation context.
3. In a private channel, open **Manage private channel members** to add or remove
   current teammates. Invited participants can see its full history. Owners and
   editors can post; workspace viewers remain read-only.
4. Send an update or choose **Reply in thread**. **Mention teammates** selects
   up to 20 participants to notify; typing an `@name` as plain text alone does
   not notify anyone. **New direct message** opens the same private
   conversation for a pair, even if both participants start it concurrently.
5. Use **Link a document** to select a document you can read. Readers need their
   own permission to open it. The preview shows a page as plain text, rechecks
   document access and does not turn private document content into shared
   message content.
6. Hover a message, or tap it on a touch screen, for its actions: add a
   reaction, reply in thread, copy a link, and edit or delete your own message.
   Deleting asks for confirmation in the host's dialog and leaves "This message
   was deleted." in place so thread replies keep their context. A host that
   supplies no confirmation dialog does not offer Delete. Workspace viewers are
   not offered Reply in thread. See [ADR 0045](adr/0045-messaging-interactions.md).
7. Mentions and incoming direct messages appear in
   [Notifications](notifications.md), alongside other apps: open
   **Notifications** from the left rail, or the **Notifications** tab on Home. Choose a
   title to open the message in the side panel, and the check mark at the end
   of its row (**Mark done**) to acknowledge it. A notification stores a short
   title ("Ada mentioned you in #launch-room"), never the message text.
8. In a conversation, **Mark all read** advances the read marker, including
   replies, through the latest observed sequence and clears notifications
   through that point. Newer messages remain unread. Opening a conversation
   alone does not mark it read. Deleting a message clears its notification too.

The composer keeps a failed send's draft and retry key so retrying an unchanged
message cannot duplicate it after a lost response. Drafts are held in the current
composer only; navigation or reload does not persist them. History has **Load
older messages** and search includes thread replies. Text is rendered as text,
without HTML, Markdown execution, or automatic link unfurling; `http` and
`https` addresses become ordinary links that open in a new tab.

## Access and recovery

Workspace owners do not automatically read another person's private channels or
DMs. Membership removal disables all access, including retained private grants,
inbox entries, search, and mutation retries. Reinstating membership can reactivate
retained grants; review those grants when bringing someone back.

Only the creator manages a private channel. Ownership transfer and administrator
impersonation are not implemented. Plan offboarding before removing a private
channel's owner. Use explicit membership recovery through the existing operator
procedures when appropriate; do not bypass content authorization in the browser.

Previously delivered text cannot be recalled. Already-authorized requests may
finish during a concurrent revocation. A later poll or action checks current
access and the browser removes unavailable content. A valid model provider key
never grants messaging access.

## Plugin and deployment contract

The module lives in `modules/messaging`. Its browser and server contributions are
composed independently in the web shell and server platform, just like Documents
and Projects. Removing optional modules does not prevent standalone messaging;
links to those modules require their installed actions and permissions.

The host explicitly grants `messaging:read` to workspace roles and
`messaging:write` to owners/editors. Human membership checks still apply even if
an operator principal carries those permission strings. Use action discovery
(`pnpm crm describe`) to inspect complete input/output schemas:

| Action group | Purpose |
| --- | --- |
| `messaging.channel.create/list/get/access` | Conversation metadata, live visibility, effective access, and unread counts. |
| `messaging.channel.members/share` | Participant discovery and versioned private membership changes. |
| `messaging.direct.open` | Unique direct conversations. Teammate discovery uses core's `workspace.member.list` (`member:read`, ADR 0014). |
| `messaging.message.send/list/get/search` | Idempotent sends, threads, bounded history, and text search. |
| `messaging.message.edit/delete` | Author-only changes with `expectedVersion`; deletion leaves a tombstone (ADR 0045). |
| `messaging.message.react` | Add or remove your emoji reaction; repeating a choice changes nothing. |
| `messaging.channel.read` | Monotonic per-user read position and notification acknowledgement through it. |

Sends also create core notifications through `workspace.notification.create`
(kinds `mention` and `direct`, ADR 0054) in the same transaction; see
[Notifications](notifications.md).

`messaging.message.created` publishes message/channel IDs, sequence, and parent
ID in the normal actor/organization envelope. `messaging.message.edited` and
`messaging.message.deleted` publish the message ID and new version;
`messaging.reaction.changed` publishes the message ID, emoji and direction, and
only when something changed. Channel changes and read
acknowledgements also publish events transactionally. Message text, document
content, and copied file bodies are not sent through the event bus. Subscribers
must remain idempotent. Installed plugins are trusted server code; permission
manifests are not a sandbox.

Migrations run through the module's own append-only journal. Backups of Postgres
include all messaging tables; use the [hosting and restore procedures](hosting.md)
and retain a compatible application build. Receipts currently include message
results and the database retains messages and author-name snapshots. Define a
retention policy before relying on deletion or compliance workflows.

## Verify changes

Run `pnpm check` with `DATABASE_URL` pointing to a disposable test database, then
`pnpm build`, `pnpm test:e2e`, and `pnpm test:e2e:auth`. Never use a real workspace
for these tests. Authentication browser fixtures provision their own test users.

The messaging tests cover private and cross-workspace isolation, live revocation,
viewer restrictions, concurrent sends and direct creation, thread boundaries,
search, paginated history, monotonic unread positions, notifications, and document
link access. Browser tests use two independent sessions and simulate a lost send
response to verify retry behavior. `message-interactions.test.ts` covers author-only
edits and deletion, expected versions, receipt replay, tombstones, per-member
reactions, revocation and tenant isolation.

## Remaining work

Edit history, moderation of other people's messages, retention controls, channel rename/archive and ownership
transfer, group DMs, uploads, presence, typing indicators, per-channel muting, Markdown formatting and
email/push notifications are not implemented. Muting a whole app is a
[notification quiet setting](notifications.md). Event-driven onboarding posts are available
through the [onboarding handoff example plugin](../examples/onboarding-handoff/README.md). See [ADR 0012](adr/0012-internal-messaging.md) for the messaging decisions
and the [collaboration plan](proposal.md#next-implementation-sequence) for the
broader sequence.

## Conversation workspace

Channels and direct messages live in the host's left navigation panel, in
**Channels**, **Project channels** (channels linked to a project) and **Direct
messages** sections. Unread counts come from your stored read position. Collapse
or expand sections and filter conversations by name. **Unread**, at the top of
the sidebar, lists the conversations that have unread messages; it is also what
the page shows with no conversation open. The address keeps the open
conversation, so a reload or a copied link returns to it. **Jump to…** in the
sidebar, or Alt+K (Option+K on a Mac) from anywhere in Messages, opens a
searchable conversation switcher: Enter opens the first match, and the arrow
keys move between the search field and the list. Cmd+K or Ctrl+K opens the
workspace search, as on every page. On a narrow screen, the
sidebar becomes a dismissible drawer and selecting a conversation closes it.
Threads open beside the timeline on wide screens and replace it, under the
conversation's header, on narrow screens; Close or Escape returns to the channel.

Press Enter to send, or Shift+Enter for a new line. Input method composition does
not send a message. The input grows with the draft and retains focus after sending.
Draft text, mentions, document selection, and send retry keys are retained separately
for each conversation and thread while the Messages page stays mounted. They are
memory-only: leaving the page or reloading discards them. A failed send keeps its
draft and reuses the same retry key until the payload changes.

Teammate, mention, membership, and document pickers support search, arrow keys,
Enter to select, and Escape to dismiss. In the reference host, channel creation,
direct-message setup, the conversation switcher, member management, automated
posts, search within a conversation and the shortcut list use expandable side
panels with focus restoration. Standalone hosts can supply the optional dialog
adapter. Visibility remains a native select.
Messages have Today/Yesterday/date separators. Consecutive messages from one
person within five minutes share a single name and avatar; hover shows each time.
A **New** divider marks the first message after your stored read position when
you opened the conversation, and messages that mention you are highlighted.
Loading older history preserves the scroll position. Incoming messages follow the
bottom only when the reader is already there. Otherwise, a New messages button
lets the reader jump down, and **Jump to latest** appears after scrolling far
up. A message from someone else that arrives while the conversation is open is
announced to screen readers. Mark all read remains explicit, including thread replies, as required by
ADR 0012; it also clears the New divider.

The thread panel shows the original message, under its day, above its replies. Edited messages
show "(edited)" with the time in a tooltip. Editing changes only the text: it
does not re-send mentions or notifications. Reaction counts show whether you
reacted, not who else did. Viewers can read reactions but cannot add them.

### Keyboard shortcuts

Press **?** outside a text field, or choose **Keyboard shortcuts** in the
sidebar, for this list. The sidebar entry and the hints about shortcuts are
not shown on touch screens and phones:

| Keys | Action |
| --- | --- |
| Enter / Shift+Enter | Send / new line |
| ↑ in an empty composer | Edit your last message in that conversation or thread |
| Esc | Cancel an edit, close a picker, or close the thread |
| Alt+K | Jump to a conversation |
| Alt+↑ / Alt+↓ | Previous or next conversation in sidebar order |
| Alt+Shift+↑ / Alt+Shift+↓ | Previous or next conversation with unread messages |

## Service publishers

Channel owners with current owner/editor membership can open **Automated posts**
and grant or revoke a service identifier. This works for workspace and private
channels, never DMs. The general actions are `messaging.channel.services` and
`messaging.channel.service.set`; updates require `expectedVersion` and a retry
key. Installed trusted services use `messaging.service.channels`,
`messaging.service.channel` and `messaging.service.send` with
`messaging:automate`, which must not be granted to browser roles. Grants match
the exact organization, channel and service actor ID. Service sends serialize
with revocation and check access before receipt replay. Removed or viewer-only
channel owners suspend their service grants. Review grants before restoring a
membership. Existing posts remain readable to authorized channel participants.

Service publishers receive metadata and plain-text posting only, not human
impersonation, message history, mentions or document access. See ADR 0020 and the
[onboarding handoff example](../examples/onboarding-handoff/README.md).

## Search the message archive

Workspace **Search** includes a Messages source across conversations you can
currently read. It matches literal message text, including replies, and orders
results newest first with an ID tie-breaker. The first page contains 20 results;
**More messages** continues that source. Excerpts are bounded and centered near
the match, so a phrase deep in a long message remains recognizable. Search does
not inspect linked document contents or search other users' private channels.

Opening a result displays its message record in the shared expandable panel.
**Open thread context** shows the original message and paginated replies. Members
with effective write access can reply using the existing composer, retry keys,
mention rules and document-access checks. Expanding the panel keeps the draft.
**Open in Messages** opens the channel with that thread selected. A linked
attachment opens the Documents record panel and checks its current access.

Message record previews do not advance read markers or acknowledge notifications.
They recheck access every three seconds while visible and remove unavailable
content after access is revoked. The new `messaging.message.searchWorkspace` and
`messaging.message.resolve` actions require current human membership; managed
agents retain their existing explicitly scoped channel actions and cannot search
all workspace conversations. Trusted service publishing grants do not permit
human-history search. Private/direct visibility is applied before pagination.

The implementation uses the module's Postgres tables and a chronological history
index. Literal substring matching is not a separate search index or a claim of
unbounded search scale. If measured usage needs full-text indexing, that adapter
must preserve these authorization and pagination semantics.

Additional verification:

```sh
pnpm --filter @owneverything/web test:e2e:auth message-search.spec.ts
```

The integration test covers timestamp ties, private/direct visibility, tenancy,
revocation, literal wildcards, bounded deep-match excerpts, and unchanged read
markers. Browser tests cover pagination, replies, expansion, linked documents,
mobile viewing, and removal of private content after revocation.

Mentions and direct messages are delivered through the unified
[Notifications](notifications.md) inbox; marking a conversation read with
`messaging.channel.read` or deleting a message resolves the matching core
notifications. There are no email or push notifications.
