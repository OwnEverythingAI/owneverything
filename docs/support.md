# Support

Support is a workspace helpdesk: create a ticket or let a customer's email open
one, link a company and optional project, track its status, assign an owner,
reply to the customer by email and keep internal notes.
It uses the same authenticated actions and Postgres deployment as CRM and Projects.
The unconfigured web app shows a clearly labeled, read-only fictional preview.

Tickets open in a right-hand panel with an optional expanded view. Its URL can
reopen the ticket after a reload; every action still checks current access.
Closing the panel returns to the inbox's current search and filter. A linked
project can open its own record view, then a task, without navigating away from
Support. Disabled apps show an unavailable view rather than being loaded
implicitly.

## Workflow

- Create a ticket with a subject, optional description, company, and project.
- The template action sets its description and initial priority. Routing selects
  a queue; assignment selects a current workspace member or leaves it unassigned.
- The default is normal priority, the General queue, and no assignee. A blank
  description gets a short troubleshooting template; supplied context is preserved.
- Edit status (from the queue's workflow; by default open, in progress, waiting,
  resolved and closed), priority, queue, assignee, description and links.
  Reopening is an ordinary status edit or a recorded customer reply.
- Reply to the customer by email from the ticket once the
  [email channel](#email-channel-adr-0080) is set up.
- Add internal notes. A note is never sent and never notifies a customer. Author
  identity comes from the authenticated principal, not the submitted note.
- Search subject/description and combine status, priority, assignment, queue and
  company filters on the server. Lists use explicit pagination. Notes are
  displayed chronologically; API cursors use stable IDs.

## Working through a large inbox

The sidebar lists the ticket views: **All tickets**, **My tickets** and
**Unassigned**. Each is a compact table: a priority icon, the subject, company,
status, SLA state, queue, assignee and the last update in your time zone. Open
a subject to inspect the description and notes in the shared record panel. A
narrow list gives up columns so the subject stays readable: below 860px of
list width it keeps the priority, subject, status and SLA state, and on a
phone the priority, subject and status.

The SLA badge carries the risk: red when a target is breached or was missed,
amber when one falls due within the hour, and neutral when the ticket is on
track, paused or met its targets.

The tabs above the list choose a status category (open, pending, resolved,
closed; a category appears when a configured workflow uses it). The toolbar
searches and filters by status, SLA state, priority, queue and company.
Filters apply before the 50-row page is selected. Queue matching uses the
exact queue label. Search treats percent signs and underscores literally.
**Load more** retains the same filters and ID cursor; the displayed count
describes loaded records, not a workspace-wide estimate. A saved ticket edit
refreshes the list and may remove the ticket from that view if it no longer
matches. **Clear filters** resets the search and filters and keeps the view
and tab.

The view, tab and filters live in the module's URL state and survive reloads
and record-panel navigation. These URLs contain public link context, not
access grants; avoid putting secrets in search text. On a shared link, **My
tickets** refers to the receiving member. The action checks current human
membership, and this assignment choice is unavailable to service or agent
principals. There is no separate saved-ticket-view database in this slice.

Company and member directories are optional presentation data. A custom role
with Support access can read the inbox and ticket panels without permission to
enumerate those directories; existing links retain neutral labels. Existing
write rules still apply to linked projects and assignees. Run the new Support
migration to add assignment, priority, queue and company pagination indexes.

Verify with `DATABASE_URL=<disposable database> pnpm check`, then `pnpm build`
and `pnpm --filter @owneverything/web test:e2e:auth support-inbox.spec.ts`.

## Reviewed bulk triage

Members with `support:write` can select up to 50 loaded tickets and choose
**Edit**. The header checkbox selects at most the first 50
loaded rows; it never selects an unseen matching result. Changing filters,
refreshing or saving a record clears the selection. Viewers have no selection
or bulk-write controls.

The expandable review panel names each selected ticket and its version. Choose
status, priority, queue or assignee; unchosen fields keep their individual values.
A blank queue means keep the current queue, while **Unassigned** explicitly
clears assignments. Apply is a deliberate action after reviewing the selection.

`support.ticket.bulkUpdate` accepts 1–50 unique IDs with expected versions. It
requires current human membership, including before replaying a receipt. Every
item invokes the existing `support.ticket.update` action in one transaction, so
customer update policies, project-link checks and assignee validation still run.
Original intake policy, descriptions and links remain intact. One conflict or
policy failure rolls back the complete batch and its outbox events. Refresh and
select again after a conflict; the panel never silently substitutes newer versions.

An unchanged retry after a lost response reuses the same key. Only successfully
acknowledged writes clear the selection. This action does not send customer
messages, rerun intake routing or introduce background processing.

`bulk-tickets.test.ts` covers boundaries, policies, rollback, permissions and
retry receipts. `bulk-tickets.spec.ts` covers review, expansion, lost responses,
conflicts and viewer controls; the inbox browser test verifies the 50-row cap.

Queues are short text labels, not separately administered teams. No customer
portal, unread tracking, attachments, automatic escalation, deletion or
per-ticket ACL is included.

## Desk policies (ADR 0053)

Added in plugin API 0.4.18.

Owners configure the desk under **Support → Desk settings**: one typed,
revisioned configuration (`support.desk`, ADR 0015) edited as validated JSON.
**Preview** validates it and shows which tickets would move;
**Publish** appends an immutable revision; **History** reverts by
publishing earlier content again. Publishing needs `configuration:publish` and
current membership. Without a revision the built-in defaults apply: the four
original statuses plus Closed, Monday–Friday 09:00–17:00 UTC, no SLA targets
and no assignment rules. Plugin overrides of the intake actions still win.

**Workflows.** Each queue may have its own ordered statuses; others use the
default workflow. A status has a key, a name and a category: `new`, `open`,
`pending`, `resolved` or `closed`. The default status starts new tickets and
the reopen status receives a recorded customer reply on a pending or resolved
ticket. Every workflow needs a closed status, used for merged tickets. Ticket
writes reject a `status` outside the ticket's queue workflow, including when
the queue changes. Removing a status that still holds tickets requires a mapping
per queue (`{ queue, from, to }`); the mapped tickets move in the publishing
transaction, each with its own version and `support.ticket.changed` event.
Category tabs (New, Open, Pending, Resolved, Closed) replace the old status
tabs; the status filter lists every configured status. On `support.ticket.list`
and bulk edits, `status` filters or sets by exact workflow key and
`statusCategory` filters by workflow category.

**Finding tickets.** `support.ticket.search` takes the list's filters (words
in the subject or description, status, status category, priority, queue,
assignment, SLA state, company, project) and returns the most recently changed
tickets first, or the newest with `sort: "created"`: 20 unless you pass
`limit`, the `total` that match, and `nextOffset` for the next page. A row is
the ticket's own facts with the assignee's and company's names and the SLA
state at request time, without the desk policy and SLA calendar a full record
carries; read those with `support.ticket.get`. The company's name is null for
a caller who cannot read companies. Over MCP the tool returns concise rows
unless it is called with `detail: "detailed"`, and it is the one way a
member's AI client finds tickets ([ADR 0076](adr/0076-tools-presented-for-a-model.md)).
Paging is by offset, so a ticket that changes between pages can appear twice
or be skipped; use `support.ticket.list` to walk every ticket once.

**SLAs.** The calendar is one opening window per weekday in an IANA time zone.
Daylight-saving changes follow the zone; **holidays are not supported**. The
first SLA policy matching the queue (or any queue) and priority (or any)
supplies first-response and resolution targets in business minutes. Due times
are stored on the ticket at creation and recomputed when its priority or queue
changes. Pending statuses pause both clocks, resolved and closed stop them, and
the held business time extends the due times when work resumes. Publishing
new targets does not change existing tickets until their priority or queue
changes. Lists show **Due in …**, **Breached**, **Paused**, **Met** or
**Missed** using wall-clock time to the business-hour due time; the tooltip
gives the due time in your time zone. **Due within 1h** means a target falls
due within one wall-clock hour.

First response is recorded, not inferred. A reply sent through the
[email channel](#email-channel-adr-0080) records it when the mail provider
accepts the message, and a customer's email applies the reopen rule. For a
reply made somewhere else (by phone, or in Inbox), choose **Record first
response** on the ticket or call `support.ticket.recordReply` with
`direction: "agent"`; **Record customer reply** (`direction: "customer"`)
applies the reopen rule. Neither button sends anything. Inbox does not report
its sent replies to Support.

The worker records breaches. `support.sla.sweep` runs about once a minute in
the processes that already deliver the outbox (the embedded web worker, or
`pnpm worker run` with `OWNEVERYTHING_ORGANIZATION_ID` set; `pnpm worker once`
also runs due jobs). It stamps each passed, unrecorded target at most once and
publishes `support.sla.breached` with metadata only, up to 500 tickets per
target per minute. A breach record is never cleared, even if a later priority
change extends the target. With no worker running, lists and dashboards still
show breaches from stored due times; only the events and stamps wait. Each run
leaves an ordinary action receipt, one per workspace per minute.

**Inbox notifications.** The assignee gets an `sla-breach` notification in the
unified [Inbox](notifications.md) (ADR 0054) when the sweep records a breach,
once per ticket and target, and an `assigned` notification when a ticket is
created for them or reassigned to them by someone else, including through
assignment rules and bulk triage. Unassigned tickets notify nobody. The
summary is the ticket subject; opening it goes through normal Support access.

**Assignment rules.** When a ticket is created without an assignee, the first
rule matching its queue (or any queue) applies: `fixed` assigns one member;
`round_robin` rotates through `memberIds` per queue, continuing after whoever
received the previous round-robin ticket in that queue. Former members are
skipped; if nobody qualifies the ticket stays unassigned. Requested assignees
(`assigneeId` on `support.ticket.create`) are kept. There is no load balancing.

## Canned replies, merging and views

**Canned replies** are shared workspace wording under **Support → Canned
replies**. Members with `support:write` create them; only the author, while a
member, can edit or archive theirs, with the expected version. Archived
replies leave the shared picker. `{{customer}}` becomes the linked company
name (only for readers with `customer:read`), `{{ticket}}` the subject and
`{{agent}}` your member name; unavailable placeholders stay in the text and
are named below the editor. In a ticket, **Insert into note** adds the text to
the internal note. With Inbox installed, a **Canned replies** section on Inbox
conversations saves the text through `inbox.reply.save` as an unapproved draft
for the linked ticket; Inbox's review and approval still decide what is sent.

**Merging.** **Merge…** on a ticket (or `m` on the list) moves this
ticket to its queue's closed status, points it at the ticket you keep and adds
an internal note to both. Notes and links stay on the merged ticket and are
listed from the kept one. A merged ticket cannot change status, receive
recorded replies or be a merge target; unmerge it first. **Unmerge** restores
its earlier status, or the default if that status was removed. **Link
ticket** creates a symmetric link (up to 50 per ticket).

**Views.** **Queue overview** counts stored tickets per queue by status and
SLA state at request time, for everyone or for your assignments; each count
opens the matching filtered list. **Canned replies** and **Desk settings**
(owners only) sit under **Manage**. Bulk edits offer only statuses shared by
every selected queue and stay atomic. Keyboard shortcuts follow Projects:
`j`/`k` move, `Enter` opens, `s` status, `a` assignee, `p` priority, `m` merge
and `?` lists them. Shortcuts never fire while typing in a field, and members
who cannot edit tickets get only the ones that move and open.

## Email channel (ADR 0080)

Support can hold the email conversation with the customer itself
([ADR 0080](adr/0080-support-email-channel.md)). Customers write to one inbox.
A message opens a ticket, or joins the ticket it answers and reopens it under
the queue's workflow. Members and agents reply from the ticket. The transport
is the provider-neutral `email.outbound` port
([connections](connections.md#domain-shaped-capability-ports)); AgentMail is
the first adapter.

Bodies are plain text. An HTML-only message keeps its short preview, text
beyond 50,000 characters is cut, and the ticket marks both; attachments and
the HTML stay in the mail provider. There is one inbox per workspace and one
recipient per reply.

### Turn it on

A workspace owner does this in the browser. No environment variable and no
restart are needed.

1. In AgentMail, create the inbox customers will write to and an API key.
2. In the app catalog, choose **Support** and fill in **Email inbox** (with
   AgentMail the inbox ID, which is its address) and **Email provider API
   key**.
3. Open **Support → Desk settings → Email channel** and copy the **Inbound
   webhook URL** (`https://your-workspace.example/api/support/email/agentmail`).
   In AgentMail, add a webhook for the `message.received` event with that
   URL.
4. Paste the webhook's signing secret (it starts with `whsec_`) into **Email
   webhook signing secret** in the catalog.

The signing secret is checked for its format when you paste it. The panel
shows **No mail received yet** once nothing is missing and **Receiving mail**
after the first verified delivery, with the time of the last one: send a test
email to the inbox, and if no ticket appears the URL or the secret is wrong
(the provider's delivery log shows a 401 for a wrong secret). Secrets are stored
encrypted with the app encryption key (`OWNEVERYTHING_APP_ENCRYPTION_KEY`, or
derived from `OWNEVERYTHING_AUTH_SECRET`) and are never shown again or
returned by any action. The webhook URL must be reachable from the internet.
An installation in another AgentMail region sets
`OWNEVERYTHING_AGENTMAIL_API_URL`, for example `https://api.agentmail.eu`.

### The conversation

A ticket's **Conversation** shows the customer's messages, the desk's replies
and its internal notes, oldest first. Under it, **Reply by email** takes a
recipient (the ticket's requester email by default) and plain text, and
**Internal note** is the note form. A canned reply can be inserted into
either.

A reply is saved as a draft first, and the saved version is what is sent:

- **Save draft** stores it. **Send reply** saves it and queues that version.
  Nothing is sent inside the request; the timeline says **Queued to send**.
- A worker claims the queued reply, checks again that the sender may still
  send, calls the provider, and records **Sent** with the provider's message
  ID. The first-response target is met at that moment.
- **Cancel send** works until the worker has claimed the reply. A claimed send
  cannot be recalled.
- If the ticket was merged, the email settings changed or the sender lost
  access before the call, the reply is **Not sent** with the reason. So is a
  reply the provider refused outright, for example for a wrong API key.
  **Edit and send again** starts over from it.
- A timeout, a lost response, a provider failure or an interrupted worker
  leaves the reply **Uncertain**. It is never sent again automatically. A
  member with `support:manage` checks the provider's sent mail and records
  **It was sent**, with the provider's message ID, or **It was not sent**.
  Do not assume an error means the customer received nothing.

A managed agent may draft freely. Its `support.reply.send` is held in the
[Approvals Inbox](approvals.md) under the default autonomy policy and is
queued only when a member who holds `support:send` approves it. The approval
names the reply's version, so a draft edited after the request must be asked
for again. The Approvals Inbox shows what that version is: the ticket and a
button to open it, the recipient, the sending inbox, the message being
answered and the first 1,500 characters of the text, with a warning for
anything that would make approving fail. A reply that answers a message is
threaded by the provider, which sets its subject from that message; a reply
that starts a conversation shows its own subject. A reviewer who does not
hold `support:send` sees none of it. Such a request is opened and approved on
its own: it has no checkbox and **Approve selected** refuses it. A member,
including through a Personal AI Connection, sends directly.

Saving a draft fixes its subject and the message it answers along with its
text and recipient, so mail that arrives afterwards cannot change what is
sent or approved. An agent edits, cancels and asks to send only the replies
it drafted, and not after a member has edited them. Cancelling a queued send
needs a member who holds `support:send`.

### Inbound mail

`POST /api/support/email/agentmail` bounds the request at 1 MiB, verifies the
Svix signature over the exact bytes with the workspace's signing secret and a
five-minute window, and only then parses it. It answers 401 for a missing or
wrong signature and 503 until the inbox and signing secret are set. It accepts
`message.received` and acknowledges every other event type without acting, so
subscribe the webhook to that event alone; spam, blocked and unauthenticated
mail arrive as other types and open nothing. Mail for another inbox and mail
from the desk's own address are dropped. A redelivered message is recorded
once.

A message joins the newest ticket message whose `Message-ID` it names in
`In-Reply-To` or `References`; failing that, the newest message in the same
provider thread. A reply to a merged ticket lands on the ticket that was
kept. A match applies the recorded customer-reply rule and sends the assignee
a `customer-reply` notification. Anything else creates a ticket through
`support.ticket.create` with the sender as `requesterEmail` and `channel:
"email"`, so template, routing and assignment policies run as usual, and
links the company and contact when exactly one contact has that address. A
closed ticket keeps a late reply and notifies the assignee but stays closed:
the reply rule reopens pending and resolved tickets only.

A delivery dropped for the wrong inbox is not remembered. If the inbox
setting was mistyped, correct it and resend the event from the provider.

### What a sender can and cannot do

Mail headers and the sender address are whatever the sender wrote.

- Someone who knows a `Message-ID` from a conversation, or shares its
  provider thread, can add a message to that ticket. It reopens a pending or
  resolved ticket, resumes its SLA clocks and notifies the assignee.
- They cannot redirect the conversation. A message that joins a ticket from
  an address other than its requester is kept, because a colleague or an
  alias may be answering, and is marked **Not the requester** in the
  conversation, in `support.message.list` (`senderMismatch`) and in the
  notification. It never changes the ticket's requester, the default
  recipient of the next reply or the message that reply answers.
- A new ticket is linked to a company and contact on the sender address
  alone. Treat the link as a hint, not as proof of who wrote.
- AgentMail keeps mail it could not authenticate out of `message.received`
  and reports it as other event types, which Support ignores. Subscribe the
  webhook to `message.received` only. A sender address can still be spoofed
  in ways provider authentication does not catch.

### Actions, events and composition

`support.reply.save`, `.cancel` (`support:write`) and `.send`
(`support:send`) are callable by agents; `.send` is an external effect.
`support.reply.reconcile` (`support:manage`) is for people in the browser.
`support.message.list` (`support:read`) returns the newest page of a
conversation, oldest first, with `total` and `nextOffset`; over MCP it
returns ten concise messages unless called with `detail: "detailed"`
([ADR 0076](adr/0076-tools-presented-for-a-model.md)). `support.email.status`
says what is still missing and never returns a secret. Reply mutations return
the reply's ID, version and status, never its text. A member's AI client in
Hybrid mode ([ADR 0077](adr/0077-hybrid-progressive-mcp-tools.md)) finds these
with `actions_search` (try `app: "support"`, `query: "reply"`) and runs
`support.message.list` through `actions_read`, `support.reply.save` through
`actions_run`, and `support.reply.send` and `.cancel` through
`actions_run_destructive`.
`support.message.received` and `support.message.changed` carry IDs, status
and version only.

`support.email.ingest` and the worker's `support.email.pending/claim/
authorize/finish` need the service-only `support:mail`; never grant it to a
browser role. The reference role map grants `support:send` to owners and
editors and `support:manage` to owners.

A customer host composes
`createSupportServerPlugin({ rolePermissions })` with the same trusted role
map its browser principals use, an adapter such as `agentMailPlugin()` from
`@owneverything/mod-support/agentmail`, and mounts
`createAgentMailWebhookHandler` on a public route. The plain `serverPlugin`
export records mail and saves drafts but cannot send, because the worker
cannot check a sender's current grants without the map. Replies are sent by
the unified worker (embedded in the web process by default, or `pnpm worker`).
A replacement adapter provides `email.outbound`, must throw on any outcome it
cannot confirm, and normalizes its own webhook into `InboundEmail`.

Before restoring a backup, stop the worker and reconcile restored queued or
uncertain replies against the provider: an old database cannot know which
sends happened after its snapshot.

`support-email.test.ts` covers the settings round trip, the queued lifecycle,
the pre-call authority check, uncertain sends, agent approval, deduplication
and thread matching. `agentmail.test.ts` runs the adapter against a local
HTTP server and the webhook against recorded payload shapes; no test calls
AgentMail.

## Customer overrides

The three policy actions are independent and use shared schemas exported from
`@owneverything/contracts`:

| Action | Input | Output |
| --- | --- | --- |
| `support.intake.template` | `TicketRequest` | `TicketTemplate` |
| `support.intake.route` | `TicketRoutingInput` (request + template) | `TicketRoute` |
| `support.intake.assign` | `TicketAssignmentInput` (request + template + route) | `TicketAssignment` |

Use the executable [example](../apps/web/src/server/support-plugin.example.ts):

```ts
import { supportExample } from './support-plugin.example.ts';

// In the customer server composition, after the built-in modules:
const contributions = [...defaultPlugins, supportExample(config.onboardingOwnerId)];
const platform = createPlatform(databaseUrl, contributions);
```

The example preserves submitted context, adds a custom blank-description
structure, routes project-linked tickets to Onboarding, sets high priority, and
assigns them to a configured member. Other tickets remain unassigned in General.
Install one override per action; ambiguous overrides fail startup. The sample is
not enabled by default. Customer plugins declare `support:write` and the supported
plugin API range. This addition is compatible with plugin API 0.3.

Policies run once during creation, in the same transaction as the ticket, event,
and retry receipt. Results are validated, and an invalid assignee or policy result
rolls back the transaction. The original template key/version, content, route and
assignment are snapshotted in `TicketRecord.policy`. Subsequent edits and plugin
upgrades do not regenerate tickets or rerun policies. Manual routing/assignment
edits are deliberate overrides; a customer requiring enforcement on every edit
can override `support.ticket.update` using the same validated action contract.

Plugins are trusted server code. Keep network calls out of handlers. Subscribe to
`support.ticket.created`, `support.ticket.changed`, `support.note.created` or
`support.sla.breached` for external effects, using the existing outbox and idempotent subscribers.

## Actions and access

`support.ticket.create/update/get/list` and `support.note.create/list` are the
business surface, with `support.ticket.recordReply`, `.merge`, `.unmerge`,
`.relate`, `.unrelate`, `.relations`, `support.dashboard.get` and
`support.cannedReply.list/create/update/render` (ADR 0053), and the
[email channel](#email-channel-adr-0080)'s `support.reply.*` and
`support.message.list` (ADR 0080). Desk configuration
uses `support.desk.get` (`support:read`) and
`support.desk.history/revision.get/preview/publish/revert`
(`configuration:publish`). `support.sla.sweep` needs the service-only
`support:sla` permission; never grant it to a browser role. `support.project.list` provides project link choices; company
and assignee choices come from core's `workspace.company.list` and
`workspace.member.list`, which require `customer:read` and `member:read`
(ADR 0014). All are discoverable through the operator action CLI
(`pnpm crm describe`).

Owners/editors have `support:read`, `support:write` and `support:send`;
owners also have `support:manage`; viewers have read access only. Hosts explicitly extend the existing role map. Mutation calls require a
retry key, and ticket updates require the expected version. A conflict asks the
user to refresh rather than overwriting another person's work. Receipts, notes,
and intake snapshots retain content; choose a retention policy before real use.

Companies are core-owned; CRM is optional. Support owns its tables and migration
journal. Notes and company links have organization-scoped foreign keys. Assignees
must be current workspace members when written; historical authors and assignments
survive revocation. Reassign a former member before saving a ticket edit.

Projects is optional. When enabled, Support calls `projects.project.list/get`
through the public action registry, requiring `project:read` as well as Support
access. It never imports Projects or queries its tables. A linked project must
exist in the same workspace; if it has a company, the ticket must match it.
Projects has no delete operation in this slice. Project links are soft references
validated on writes; changing a project's company does not silently rewrite
existing tickets. A later ticket edit must reconcile the link.

If Projects is disabled, existing links remain stored and visible as unavailable.
Unlinked Support tickets still work. Remove an unavailable project link to edit
that ticket; internal notes remain usable. Disabling CRM does not remove shared
companies. No module data is deleted when a module is disabled.

## Reports

`support.ticket.stats` (`support:read`, current members only) returns tickets
opened and resolved per UTC week, unresolved tickets by queue, status category
and priority, and first-response and resolution SLA targets met or missed per
week against the stored due times. The [Reports](reports.md) module shows them
with definitions and CSV export (ADR 0055).

## Linked tasks

A ticket panel lists the Projects tasks that link to it, with each task's
identifier (such as `ONB-12`) and current workflow status, and opens a task in
the same panel. **Create linked task** pre-fills the ticket subject, the ticket's
project and a short description; saving creates the task with a record
reference back to the ticket. The task panel shows the link and opens the ticket
again.

Support stores nothing new for this. Tasks hold the `support/ticket` record
reference ([ADR 0046](adr/0046-issue-tracking-on-projects.md)); the panel reads
them through the public `projects.task.search` action with a `reference` filter
and creates them through `projects.task.create`. Listing needs `project:read`
and creating needs `project:write`. If Projects is disabled, the panel says so
and the references stay on the tasks.

## Deployment and validation

Enable Support in the server's `defaultPlugins` and the web's `enabledModules`
(the shipped composition does both). Apply the new Support migration with the
existing maintenance command `pnpm auth migrate` before starting the new app.
Run identical compositions in web, CLI, and worker processes; customer policy
plugins belong in that shared server list. Self-hosted and managed installations
use the same setup. See [hosting](hosting.md) and [worker operations](projects-and-onboarding.md).

Run `pnpm check`, `pnpm build`, `pnpm test:e2e`, and `pnpm test:e2e:auth` sequentially
with a disposable `DATABASE_URL`, such as the local Compose database
`postgres://owneverything:owneverything@localhost:5432/owneverything_test`. Tests cover Support without CRM/Projects,
customer policy overrides, atomic rollback, retries, stale edits, cross-workspace
links, permissions, persistent browser edits and notes, and mobile dark mode.
Never run database integration tests concurrently with the browser fixture setup.

## Connected email

Support's own [email channel](#email-channel-adr-0080) is a shared support
address: every Support member sees its conversation on the ticket.

The optional [Inbox module](inbox.md) is separate. It connects a member's own
Gmail mailbox, private until shared, and can create a reviewed, linked Support
ticket through these public actions. Replies written in Inbox are approved and
delivered by Inbox from that mailbox, and mailbox access stays explicit and
separate from ticket access. Support's internal notes never send email.
