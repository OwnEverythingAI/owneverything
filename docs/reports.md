# Reports

The optional Reports module (`@owneverything/mod-reports`, [ADR 0055](adr/0055-operating-reports.md))
shows read-only operating reports on tasks, support, sales, operations and the
workspace. Every report is computed when you open it, from the records you can
read. Nothing is cached, stored or forecast.

## Reading a report

Open **Reports**. **All reports** shows every report you can read, one after
the other; choose a report in the sidebar to see it alone. Choose a window of
4, 12 or 26 weeks in the header. Weeks are UTC, Monday to Sunday. The current
window ends now, so its last week is to date; it is compared with the same span
immediately before it. The window and the report on show are kept in the link,
so you can share or reload the same view. Sales is a snapshot of current
totals, so its own view has no window to choose.

Each report has:

- **Stat tiles.** A number with its change against the previous window, or
  "No earlier data" when there is nothing to compare it with. Hover or focus a
  tile to read exactly what it counts. "Now", in the label or under the number,
  marks a current snapshot rather than a windowed number. A tile drops the
  cents from amounts of 10,000 or more and shortens amounts from a million
  (`$1.02M`); its definition then gives the exact amount.
- **Charts.** Weekly lines, small multiples on a shared scale, and horizontal
  bars. Move the pointer over a chart, or focus it and use the left and right
  arrow keys, to read each week. Every weekly chart has a **Show as table** view.
- **Notes.** Bounds, omissions and estimates in plain language.
- **Export CSV.** The rows behind the report, through the same authorized read
  action. The button is beside each report's heading in All reports and in the
  header of a report's own view.

If a report cannot be computed, its section says why and offers **Retry**.

**No data is not zero.** Shaded weeks, "No data" tiles and empty CSV values
mean nothing was recorded yet (the week ended before the first record you can
read) or a median or mean has nothing to average. A zero means records exist and
none matched.

## The reports

| Report | Shows | Source action |
| --- | --- | --- |
| Tasks | Tasks created and completed per week, median cycle time, open by status category and priority, the ten oldest open tasks | `projects.task.stats` |
| Support | Tickets opened and resolved per week, first-response and resolution SLA attainment, unresolved by queue and status category and by priority | `support.ticket.stats` |
| Sales | Open deals, open and weighted pipeline per currency and by stage, weighted forecast by expected close month (estimate), won and lost to date per currency | `crm.pipeline.get`, `crm.deal.summary`, `crm.deal.forecast` |
| Operations | New alerts per week by severity, mean time to resolve, top five services, alerts firing now | `ops.alert.stats` |
| Messages | Messages per week in channels you can read | `messaging.message.stats` |
| Documents | Pages and files created per week in spaces you can read | `documents.document.stats` |

Definitions that matter:

- **Task created and completed.** Creation is the task's recorded `created`
  activity. Completion is the latest status change of a task that is in a
  completed status now; a reopened task is not counted. Tasks created before
  task history existed have neither and are listed as unrecorded. Cycle time is
  creation to completion.
- **Ticket resolved.** The time a ticket entered a resolved or closed status;
  reopening clears it. Tickets resolved before Support recorded resolution
  times use their last update. Merged tickets count as opened, never resolved.
- **SLA met.** Of the first-response (or resolution) targets decided in the
  window, the share that were met. A target is decided when the ticket is first
  answered (or resolved) or when its breach is recorded; it is met if that
  happened by the stored due time, which counts each queue's business hours and
  excludes pending time (see [Support](support.md)). Tickets without a target
  and merged tickets are left out; a week with no decided target is no data.
- **Sales.** CRM stores no stage-change time, so the Sales report is a snapshot
  without a window. Values are summed in each currency's minor units and never
  converted or combined across currencies. Weighted values multiply each open
  deal's value by its own probability or its stage's configured probability
  ([CRM](crm.md)); they are estimates, not commitments.
- **Alerts.** One alert is one deduplicated alert record (source and
  fingerprint), counted in the week it was first seen. Time to resolve runs from
  first seen to the stored resolution; an alert that fires again after
  resolving keeps its first-seen time.
- **Messages and documents.** Only channels and spaces you can read now.
  Messages include replies and exclude deleted messages. Direct conversations
  are combined into one row; the seven busiest channels are listed and the rest
  combined.

## Not reported

These are omitted rather than approximated:

- **Active members per week.** No module exposes a public read of who performed
  actions; retry receipts are internal to core.
- **Deals won and lost per month.** CRM records no stage-change time.

## Permissions and installation

Reports need `reports:read`, which the reference application grants to every
role. Each report also needs the permission of its source action
(`project:read`, `support:read`, `deal:read`, `ops:read`, `messaging:read`,
`documents:read`); `reports.catalog` lists them. A report you cannot read, or
whose app is not enabled in the App Catalog or not part of the installation, is
left out of the sidebar and named under **Hidden reports** with the app it
needs.
Stats and reports are for current human members; agents and services cannot read
workspace-wide statistics.

To install Reports in a customer repository, add
`"@owneverything/mod-reports"` to `package.json`, append `serverPlugin` from
`@owneverything/mod-reports/server` after the modules it reports on in
`src/composition/server.ts`, append `webModule` from
`@owneverything/mod-reports/web` in `src/composition/web.ts`, add `"reports"`
to `src/composition/installation.ts`, and grant `reports:read` to every role.
It has no migrations, events or configuration.

## Actions

| Action | Returns |
| --- | --- |
| `reports.catalog` | Each report's status (`available`, `not_permitted`, or `not_installed` when a source module is absent or its app is not enabled), source modules, required and missing permissions, and the omitted reports with reasons |
| `reports.report.get` | One report (`report`, `weeks` 1 to 26, optional `through` date) with tiles, series, bars, tables, lists and notes |
| `reports.report.export` | The same report as CSV with the columns `report, section, kind, series, period_start, label, value, previous_value, unit, currency, estimate, window_from, window_to, definition` |
| `reports.headlines` | Up to three Home tiles over the last four weeks |

In the CSV, `kind` is `tile`, `week`, `bar`, `cell` or `item`; an empty `value`
means no data; money is in minor units of `currency`; text cells that would be
read as spreadsheet formulas are prefixed with `'`.

The stats actions take `from` and `to` instants (at most 371 days apart) and
return sparse weekly counts plus `since`, the earliest record in scope, so a
caller can tell "no data" from zero. Their schemas are in
`@owneverything/contracts` (`TaskStats`, `TicketStats`, `AlertStats`,
`MessageStats`, `DocumentStats`).

## Performance

Each report runs a few bounded aggregate queries per source, for the current
and the previous window. Windows are at most 26 weeks and lists are top-N. A
very large workspace may need indexes on the timestamps these actions read; the
owning module adds them when measurements justify it.

## Populated preview

The [populated preview](populated-preview.md) creates records with current
timestamps, so weekly charts show activity only in the current week, earlier
weeks show as no data, and cycle and resolution times are minutes. Breakdowns,
the oldest open tasks, pipelines in USD and EUR, alert services and channel
activity are fully populated.
