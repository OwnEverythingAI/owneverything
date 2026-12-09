# Audit

Every change in a workspace leaves a receipt: which action ran, who ran it,
when, and with what outcome. Refused and failed attempts are recorded too, and
every change publishes events. The audit surface lets owners browse all of it
and lets anyone who can read a record see that record's activity, without ever
showing the content of a change. See [ADR 0060](adr/0060-audit-surface.md).

## Browse the audit trail

1. Sign in as a workspace owner and open **Audit** from the left rail. Other
   roles see a short explanation instead; their records still show their own
   audit trail.
2. **Actions** in the sidebar lists committed changes and refused or failed
   attempts, newest first. Each row shows the action name (for example
   `support.ticket.update`), the actor, the time, the outcome, links to the
   records the action touched (labelled by type and short ID, such as
   `Ticket 5625faa3…`) and the first 12 characters of the retry key's hash.
   Hover a time to see it to the second.
3. **Events** lists published events with their type, the actor, the time,
   whether they were delivered and the ID of the record (aggregate) they are
   about.
4. Both lists open on what people did. Background services record an action
   every few seconds, so choose **Agents**, **Background services** or
   **Everyone** under **Actor** to include them.
5. Filter by action or event-type prefix (such as `support.` or `crm.deal.`),
   outcome or delivery state, and date range. Choose **Load more** to load the
   next page.
6. Choose an actor's name to see only what that member, agent or service did.
   Agent rows include the agent run when there was one. Choose the × beside
   the name in the toolbar to clear it.

Filters stay as you set them while you move between **Actions**, **Events**
and **Retention**.

In a narrow window the lists keep the name, actor, time and outcome. The retry
key and attempts drop out first, then the record links; on a phone the time
and the actor move under the name.

Rows never include inputs, results, event contents, error messages or raw retry
keys. A record link opens the record through its module, which checks your
access again.

## Record activity

Tasks, tickets, deals, companies, documents and knowledge entries show an
**Audit trail** section in the record panel. It lists the actions that touched
the record and the events the record's module published about it. You see it
only if you can already read the record: the server first calls the module's
own `get` action for you and refuses with the module's own error if that
fails. A company's activity includes deals and tickets created for it, but
never links to those other records.

## Retention

By default nothing is ever deleted. To limit how long rows are kept, open
**Retention** in the Audit sidebar (you need `configuration:publish`), enter a
number of days (at least 30) for receipts and failed attempts, for delivered
events, or both, and choose **Save retention**. An hourly job deletes up to
1,000 rows per table per run beyond each window and leaves its own receipt.
Pending and stopped (dead-lettered) events are never deleted.

Deleting a receipt also ends retry protection for its key: a client that
retries with that key after the window runs the change again. The 30-day
minimum keeps that far beyond any realistic retry.

## For plugin authors

- Read actions: `workspace.audit.list` and `workspace.audit.events`
  (`audit:read`), `workspace.audit.forRecord` (`record-activity:read`) and
  `workspace.audit.configuration.get`. People only: agents and services are
  refused, so none of this is reachable through an MCP credential.
- To make your records' activity visible, declare what a mutation touched:

  ```ts
  actions.register("my-plugin", {
    name: "my-plugin.widget.update",
    // ...
    touches: (_input, widget) => [
      { module: "my-plugin", type: "widget", id: widget.id },
    ],
  });
  ```

  Or call `touchRecord(ctx, reference)` from a handler. References are stored
  on the enclosing mutation's receipt, including from nested invocations. Your
  record needs a `<module>.<type>.get` read action taking `{ id }` for
  `forRecord` to check access; use the record ID as your events' aggregate ID
  for events to appear in its activity.
- `audit:read` is owner-only in the reference role maps; grant `record-activity:read`
  to every role that should see record activity.
