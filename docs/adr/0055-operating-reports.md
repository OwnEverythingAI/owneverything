# 0055. Operating reports

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0007, 0014, 0027, 0042, 0046, 0047, 0050 and 0053.
  Adds plugin API 0.4.22 (additive).

## Context

People running a workspace ask the same questions every week: how much work
came in and went out, what is still open and how old it is, how support and
alerts are trending, what the pipeline holds. The answers already live in the
records each module stores, but only as lists. A report that answers them must
not become a second source of truth, must not let anyone see more than they
could read directly, and must not cross module boundaries (ADR 0002) by
querying other modules' tables.

Reports also invite dishonesty: a zero where nothing was recorded, a forecast
shown as a fact, totals added across currencies, or a "resolved" count built on
a timestamp that does not mean resolution.

## Options considered

1. **Stored aggregates.** A worker maintains weekly counters from events. Fast,
   but it is a second copy that drifts, needs backfill, replays and its own
   authorization, and every new question needs a migration.
2. **A cross-module SQL layer.** One module with read-only views over every
   module's tables. Simple to write, but it couples Reports to every schema,
   bypasses each module's access rules, and breaks module isolation.
3. **Reports as queries over public read actions.** Each owning module exposes
   a bounded aggregate read action with documented semantics; a Reports module
   calls them with the caller's own principal and shapes the result.

## Decision

Option 3: an optional `reports` module (`@owneverything/mod-reports`) that owns
no tables, runs no migrations and publishes no events.

1. **Module-owned stats actions.** Where a module's list actions are
   insufficient, the module adds an aggregate read action, additively, with a
   bounded window (at most 371 days) and documented definitions:
   `projects.task.stats` (optionally one project), `support.ticket.stats`,
   `ops.alert.stats`, `messaging.message.stats` and
   `documents.document.stats`. Sales needs none: it uses CRM's existing
   `crm.pipeline.get`, `crm.deal.summary` and `crm.deal.forecast` (ADR 0047). Each applies its module's tenant scope and
   access rules (readable channels, readable document spaces) and requires a
   current human workspace member; agents and services cannot read
   workspace-wide statistics in this slice. Weeks are ISO weeks in UTC.
2. **Reports compute on request.** `reports.report.get` computes one report for
   a window of 1 to 26 UTC weeks ending with the week containing a chosen date,
   cut off at now, plus the previous window of the same length for comparison.
   It invokes the stats actions through the action registry with the caller's
   principal and transaction, so their permission and `authorize` checks apply
   unchanged. Nothing is cached beyond the request. `reports.catalog` reports
   each report's status (`available`, `not_permitted`, `not_installed`), its
   source modules and the union of the underlying actions' permissions, and
   lists what is deliberately not reported. `reports.report.export` returns the
   rows behind one report as CSV in a fixed long format; `reports.headlines`
   returns up to three tiles for Home. All require `reports:read`, granted to
   every role.
3. **Honesty rules.** Every number carries its definition and window. A week
   that ended before the first record in scope, a median or mean over nothing,
   and a comparison with an empty previous window are "no data" (`null`), never
   zero. Estimates are flagged and labelled. Money is summed per currency in
   minor units and never converted or combined. A report whose module is not
   installed, or whose permission the caller lacks, is hidden with a note.
4. **First reports, and what is omitted.**
   - *Issues:* tasks created and completed per week, open by status category and
     priority, median cycle time and the ten oldest open tasks. Creation time is
     the task's `created` activity entry; completion time is the latest status
     change of a task that is in a completed status now. Tasks created before
     task activity existed (ADR 0046) are counted as open but reported as
     unrecorded.
   - *Support:* tickets opened and resolved per week, using the resolution time
     ADR 0053 records (tickets resolved before it use their last update);
     unresolved by queue and status category, and by priority; and SLA
     attainment: the share of first-response and resolution targets decided in
     the window that were met, against the business-hour due times ADR 0053
     stores. A target is decided when the ticket is answered or resolved, or
     when its breach is recorded. Merged tickets count as opened only.
   - *Sales:* open pipeline by configured stage with counts, totals and
     probabilities per currency; a weighted pipeline and a weighted forecast by
     expected close month (current month and the two after it, plus earlier and
     undated) per currency, **labelled as estimates** from configured
     probabilities; and won and lost to date per currency. It is a snapshot:
     CRM records no stage-change time, so won and lost per month are omitted.
   - *Operations:* new deduplicated alerts per week by severity, mean time from
     first seen to resolved, top five services, and alerts firing now.
   - *Workspace:* messages per readable channel per week (direct conversations
     combined; seven busiest channels listed) and documents created per week.
     Active members per week is omitted: no module exposes a public read of who
     performed actions, and retry receipts are internal to core.
5. **Browser.** A Reports page groups reports by area under one time-window
   selector kept in the link, with stat tiles whose definitions show on hover
   and focus, hand-written SVG line charts, small multiples and horizontal bars
   (no pie charts and no charting dependency), a table view for every chart, a
   CSV download per report through the export action, and a Home contribution
   of up to three headline tiles.

## Upgrade contract

All changes are additive: six read actions in existing modules, new contract
schemas, and a new module with four read actions and one permission. No
migrations are added. Hosts that install Reports grant `reports:read` in their
role maps; a host that leaves a module out simply hides that report.

## Consequences

- Reports are always as current and as private as the underlying records, at
  the cost of computing each report on every request. Windows and top-N lists
  are bounded; a large workspace may need indexes on the timestamps the stats
  actions read, added by the owning module when measurements justify them.
- Each module decides what its numbers mean. When a module later records a
  missing time (a ticket resolution time, a deal stage change), its stats action
  can return an exact figure and the corresponding omission goes away without
  changing Reports' contract, as Support's resolution time (ADR 0053) did.
- There is no report builder, scheduling, email digest or cross-module join.
