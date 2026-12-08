# 0053. Support desk policies: workflows, SLAs, assignment, canned replies and merging

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADR 0010 (Support intake), ADR 0015 (configuration as policy input), ADR 0003 (scheduled jobs as an extension point)

## Context

Support (ADR 0010) has four fixed statuses, free-text queues, three intake
policy actions and append-only notes. Teams that run a help desk also expect
per-queue workflows, service-level targets measured in business hours,
automatic assignment, reusable reply wording, and a way to fold duplicate
tickets together. Other modules already create tickets through
`support.ticket.create` (Inbox handoffs, ADR 0036; Memory briefs, ADR 0034; Ops
alerts, ADR 0042) and must keep working unchanged.

The constraints are the usual ones: every write goes through the action
runtime with retry keys, expected versions and same-transaction events (ADRs
0004, 0007); configurable behavior is typed, revisioned configuration with
plugin overrides layered above (ADR 0015); modules never import one another
(ADR 0002); plugin API changes stay additive within 0.4. ADR 0010 explicitly
had no SLA scheduler, and there is no general scheduler today. Replies to
customers belong to Inbox (ADR 0036), which does not tell Support when a
reply is sent.

## Options considered

1. **A rule engine for tickets.** Conditions and actions on ticket events
   covering assignment, escalation and SLA. Flexible, but ADR 0015 rules out a
   visual rules builder, and ADR 0043 already provides typed automations for
   reacting to events.
2. **Separate configuration per concern** (workflow, SLA, assignment), each with
   its own history and actions. Independent publication, but three editors,
   three histories and fifteen actions for one desk.
3. **One typed desk configuration, applied by the built-in handlers, with a
   worker-side SLA sweep on the existing worker.** One revision history, one
   preview/publish/revert path, behavior stays in ordinary actions that plugins
   can override.

## Decision

Option 3.

1. **Desk configuration.** `support.desk` (schema version 1, in contracts) holds
   `workflows` (a default and up to 50 per-queue workflows), `calendar`,
   `slaPolicies` and `assignmentRules`. Read with `support.desk.get`
   (`support:read`); history, revision read, preview, publish and revert need
   `configuration:publish` and current membership, as ADR 0015 requires.
   Without a revision the hard-coded default applies: the four original
   statuses plus Closed, Monday to Friday 09:00–17:00 UTC, no SLA targets and
   no assignment rules, so existing tickets and callers behave as before.
   Ticket policy snapshots record the revision in effect at creation.
2. **Workflows.** A workflow is an ordered list of statuses (key, name and a
   category of `new`, `open`, `pending`, `resolved` or `closed`), a default
   status for new tickets (new or open) and a reopen status (new or open, or
   none). Every workflow needs a closed status for merged tickets. Tickets
   store the status key and its category. Writes validate the status against
   the ticket's queue workflow. Publication and revert lock the desk, count
   tickets per queue and status, and fail unless every removed status that
   still holds tickets maps to a status in that queue's new workflow; mapped and
   recategorized tickets change in the same transaction, each with a version
   bump and its own `support.ticket.changed` event. Ticket writes hold the
   same advisory lock shared, so no write validates against a workflow that a
   concurrent publication removes. A queue workflow is matched by exact queue
   label, consistent with ADR 0010's free-text queues.
3. **SLAs in business hours.** The calendar is one opening window per weekday
   in an IANA time zone, with daylight-saving changes handled by the zone
   rules. Holidays are not modelled in this slice. The first policy whose
   queue (or any) and priority (or any) match supplies first-response and
   resolution targets in business minutes. On creation and on a priority or
   queue change, Support copies the targets and calendar onto the ticket and
   stores due times: each target counted from creation, plus the business
   minutes the ticket has spent paused. Entering a pending status pauses the
   clocks; resolved and closed stop them; leaving either adds the held business
   time and recomputes both due times. Later publications do not change an
   existing ticket's due times until its priority or queue changes.
4. **First response and customer replies are recorded explicitly.**
   `support.ticket.recordReply` records that the desk responded (meeting the
   first-response target) or that the customer replied (moving a pending or
   resolved ticket to the queue's reopen status). It never sends anything.
   Inbox owns email and does not yet report sends to Support; until it does,
   members record replies, and Inbox or a plugin can call the same action.
5. **Breaches are recorded once by a scheduled sweep.** Core gains the
   scheduled-jobs extension point ADR 0003 listed: a plugin registers a
   mutation action, an interval of at least one minute and the service
   permissions to run it with. The host runs due jobs every 15 seconds in the
   processes that already deliver the outbox (the embedded web worker and
   `pnpm worker`), for the installation's workspace, with one retry key per
   workspace, job and interval, so concurrent workers run each interval once.
   No new process or infrastructure is introduced. `support.sla.sweep`
   (service-only `support:sla`) runs once a minute: for at most 500 tickets
   per target it sets the breach timestamp where it is still null and
   publishes `support.sla.breached` with metadata only (ticket, target, due and
   breach times, queue, priority). Breaches are therefore recorded within
   about a minute of the due time while a worker runs; lists and dashboards
   compute "due in" and "breached" from stored due times at request time and
   do not wait for the sweep. Breach records are never cleared.
6. **Assignment rules.** The built-in `support.intake.assign` keeps a requested
   assignee (`TicketRequest.assigneeId`, new and optional); otherwise the first
   rule matching the queue (or any) applies: a fixed member, or round-robin
   among listed members per queue, continuing after the member the last
   round-robin ticket in that queue went to. People who are no longer
   workspace members are skipped; if nobody is eligible the ticket stays
   unassigned. Choices serialize per queue with an advisory lock. There are no
   load-based heuristics. Plugin overrides still take precedence (ADR 0015).
7. **Canned replies.** Workspace-scoped templates with a title and body,
   readable with `support:read`. Only their human author, while a current
   member, can edit or archive them, checked before receipt replay as in ADR
   0045; edits require the expected version and keep no history.
   `support.cannedReply.render` fills `{{customer}}` (the linked company, only
   with `customer:read`), `{{ticket}}` (the subject) and `{{agent}}` (the
   reader's member name), leaving unavailable placeholders in the text and
   listing them. The ticket panel inserts the result into the internal note.
   When Inbox is installed, a Support record section on Inbox conversations
   (ADR 0049) saves it through Inbox's public `inbox.reply.save` as an
   unapproved draft, so Inbox's review and approval still govern sending.
8. **Merging and relations.** `support.ticket.merge` moves the source to its
   queue's first closed status with a pointer to the target, records its
   previous status, and appends an internal note to both. Notes and links stay
   on the source and are referenced from the target, so nothing is copied or
   rewritten. Both rows lock in ID order and both expected versions must match.
   A merged ticket cannot be a merge target, cannot change status and cannot
   receive recorded replies; a ticket with merged children cannot itself be
   merged. `support.ticket.unmerge` restores the previous status (or the
   default if it was removed) and clears the pointer. Related-ticket links are
   symmetric rows, idempotent, at most 50 per ticket.
9. **Views.** The Support page gains Tickets, My tickets, Queues, Canned
   replies and (for owners) Desk settings. Category tabs replace the four
   status tabs; status and SLA filters are server-side. The queue dashboard
   counts stored tickets by status, category and SLA state at request time.
   Bulk edits keep the reviewed atomic path and offer only statuses shared by
   every selected queue. Keyboard shortcuts match Projects (ADR 0046): j/k,
   Enter, s, a, p, m (merge) and ?. SLA labels state that times are business
   hours without holidays. Desk settings is a validated JSON editor with
   preview, mappings, publish and revert, not a rules builder.

## Compatibility

Additive plugin API **0.4.18**. New actions: `support.ticket.recordReply`,
`.merge`, `.unmerge`, `.relate`, `.unrelate`, `.relations`,
`support.desk.get/history/revision.get/preview/publish/revert`,
`support.dashboard.get`, `support.sla.sweep` and
`support.cannedReply.list/create/update/render`. New permissions:
`support:sla` (service-only) and `configuration:publish` declared by Support.
New typed events: `support.sla.breached`, `support.ticket.merged`,
`support.ticket.unmerged`, `support.relation.changed` and
`support.cannedReply.changed`. `TicketRecord` gains `statusCategory`, `sla` and
`mergedIntoId`; `TicketRequest` gains optional `assigneeId`; `TicketAssignment`
gains optional `rule`; `TicketPolicy` gains optional `configuration`;
`ListTickets` gains `statusCategory` and `sla`. As in ADR 0046,
`TicketRecord.status` widens from four literals to a workflow key: code that
switches on the old literals should switch on `statusCategory`. `TicketStatus`
remains exported and names the original keys, which the default workflow
keeps. Core's `ServerPlugin.install` context gains an optional `schedules`
registry, and the host platform gains `jobs`. Receipts recorded before the
upgrade for ticket actions replay results without the new fields and fail
validation; retry with a new key.

## Consequences

A help desk can shape statuses per queue, measure first response and
resolution in business hours, rotate new tickets among a team, reuse wording
and fold duplicates together, with preview, audit and revert on every policy
change. Integrations that create tickets keep working on the default
workflow. We now maintain the desk schema and its future migrations as public
API, a once-a-minute job and its receipts (one per workspace per minute),
breach timestamps on every ticket, and the scheduled-jobs contract in core.

Not in this slice: holidays and per-queue calendars, escalation actions on
breach (subscribe to `support.sla.breached` with an automation or plugin),
automatic first-response detection from Inbox, load-based assignment,
per-status transition rules, copying notes on merge, merge chains, ticket
labels (Projects' labels are not exposed for other modules' records), and a
structured configuration editor.
