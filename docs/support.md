# Support

Support is a small workspace ticket inbox: create a ticket, link a company and
optional project, track its status, assign an owner, and keep internal notes.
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
- Add internal notes. These never send email or notify customers. Author identity
  comes from the authenticated principal, not the submitted note.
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

Queues are short text labels, not separately administered teams. No email
sending from Support, customer portal, unread tracking, attachments, automatic
escalation, deletion or per-ticket ACL is included.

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

First response is recorded, not inferred: choose **Record first response**
on the ticket after replying elsewhere (for example in Inbox), or call
`support.ticket.recordReply` with `direction: "agent"`. **Record customer
reply** (`direction: "customer"`) applies the reopen rule. Neither sends
anything. Inbox does not yet report sent replies to Support.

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
`support.cannedReply.list/create/update/render` (ADR 0053). Desk configuration
uses `support.desk.get` (`support:read`) and
`support.desk.history/revision.get/preview/publish/revert`
(`configuration:publish`). `support.sla.sweep` needs the service-only
`support:sla` permission; never grant it to a browser role. `support.project.list` provides project link choices; company
and assignee choices come from core's `workspace.company.list` and
`workspace.member.list`, which require `customer:read` and `member:read`
(ADR 0014). All are discoverable through the operator action CLI
(`pnpm crm describe`).

Owners/editors have `support:read` and `support:write`; viewers have read access
only. Hosts explicitly extend the existing role map. Mutation calls require a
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

The optional [Inbox module](inbox.md) captures customer mail and can create a reviewed, linked Support ticket using these public actions. Mailbox access remains explicit and separate from ticket access. Reply approval and delivery belong to Inbox; Support internal notes still never send email.
