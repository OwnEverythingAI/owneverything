# 0046. Issue tracking on Projects: identifiers, workflows, priorities, labels and relations

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADR 0009 (Projects owns projects and tasks), ADR 0015 (configuration as policy input), ADR 0027 (queries and personal views)

## Context

Projects tasks have a title, description, assignee, due date and one of four
fixed statuses. Teams that track delivery work expect an issue tracker: a short
identifier they can say aloud and paste into chat, a workflow they can shape,
priority, labels, sub-issues and dependencies, and fast list and board views.
Support tickets (ADR 0010) are a different record with a different lifecycle,
but a ticket often turns into one or more tasks and people need to move
between them.

Four constraints shape the design. Every write goes through the action runtime
with retry keys, expected versions and same-transaction events (ADRs 0004,
0007). Configurable behavior uses typed, revisioned configuration, not a rule
engine (ADR 0015). Modules never import each other (ADR 0002). Plugin API
changes must be additive within the current pre-1.0 line.

## Options considered

1. **A separate `issues` record beside tasks.** Clean semantics, but splits one
   kind of work into two lists, duplicates every query, panel and bulk path,
   and breaks every plugin and agent that already creates tasks.
2. **Extend tasks in place.** Tasks gain identifiers, workflow statuses and
   tracking fields; existing actions keep their names and accept the new fields
   as optional input. Plugins that create tasks keep working.
3. **Generic custom fields.** Maximal flexibility, but untyped, hard to filter
   and index, and outside what ADR 0015 calls supported configuration.

## Decision

Option 2. Projects tasks become issues; Support tickets stay a separate record
linked by record references.

1. **Identifiers.** Each project has an uppercase key of 2–10 letters or digits
   starting with a letter, unique per workspace. It is derived from the name on
   creation (word initials, else the first letters, with a numeric suffix on
   collision) unless supplied, and may be changed **once**. Every key a project
   has used is kept in `project_keys`, so an old identifier keeps resolving and
   no other project can claim it. Each task receives the next per-project
   number from a counter on the project row; the update that increments it
   holds the row lock until commit, so concurrent creates get distinct
   numbers. `KEY-123` is computed on read, never stored, and is searchable in
   task search, resolvable with `projects.task.resolve`, and usable as the ID in a
   record link (`recordModule=projects&recordType=task&recordId=KEY-123`) as
   well as the task's UUID. An append-only
   migration backfills keys and numbers for existing rows.
2. **Workflows as per-project configuration.** A workflow is an ordered list of
   statuses (key, name, category), a default status for new tasks, and the
   closed categories counted as done in progress. Categories are `backlog`,
   `unstarted`, `started`, `completed` and `cancelled`; `completed` and
   `cancelled` close a task. The schema lives in contracts. Revisions use the
   core configuration store with one history per project: core configuration
   definitions gain an additive `instances` flag, and instance revisions are
   stored under `projects.workflow:<projectId>`. Read is `project:read`;
   preview, publish, history and revert require `configuration:publish`, as
   ADR 0015 requires. With no revision, the hard-coded default applies:
   Backlog, To do, In progress, In review, Done, Cancelled, keeping the four
   existing keys so stored statuses, saved views and plugins remain valid.
3. **No orphaned tasks.** Publication and revert lock the project row, compute
   which statuses still hold tasks, and fail unless every removed status in use
   maps to a status in the new workflow. A mapping cannot target a removed
   status or remap one that remains. Mapped tasks move in the same transaction,
   each with a version bump, an activity entry and its own
   `projects.task.changed` event. Task writes take a key-share lock on the
   project before validating a status, so a write cannot slip a removed status
   past a concurrent publication. Revert republishes earlier content as a new
   revision, validated against today's schema and today's tasks. Tasks store
   the status category beside the key, so cross-project filters, counts and
   indexes never parse configuration; the project row caches the done
   categories, written in the publishing transaction.
4. **Tracking fields.** Priority (`none`, `low`, `medium`, `high`, `urgent`),
   an optional integer estimate (0–100 points), and workspace-scoped labels
   with a fixed nine-color palette. Labels are archived instead of deleted:
   archived labels stay on tasks and in history but cannot be newly applied.
5. **Relations.** One level of sub-issues: a parent must be in the same
   project and cannot itself be a sub-issue, and a task with sub-issues cannot
   become one. Blocking dependencies are edges from blocker to blocked task in
   the same project, set through the blocked task's `blockedByIds`. A recursive
   query rejects any edge that would close a cycle. Hierarchy and dependency
   edits take a per-project advisory lock so concurrent edits cannot jointly
   create a cycle or a second level.
6. **One write path.** `projects.task.create`, `projects.task.update` and
   `projects.task.bulkUpdate` carry the new fields. They are optional on input:
   create applies defaults (the workflow default status, priority `none`, no
   labels or relations) and update keeps the stored value when a field is
   omitted. Omitting `status` on update now keeps it, where it previously reset
   to `todo`. Board moves call the same update action with the expected
   version. Bulk edits add priority and label additions and removals to the
   existing reviewed, atomic, version-checked path.
7. **Activity.** Every create, update and workflow move appends a row to
   `project_task_activity` in the same transaction: version, actor, time and
   field-level changes (description changes are recorded without content).
   This is cheaper and more precise than reconstructing history from receipts,
   which do not record nested invocations, or from outbox events, which carry
   only IDs. `projects.task.activity` reads it newest first.
8. **Queries.** `TaskQueryFilters`, and therefore saved personal views, gain
   `statusCategory`, `priority`, `labelId` and `reference`, and `status` widens
   to any workflow key. Task search adds `sort` (`due`, `priority`, `number`)
   with a matching cursor, identifier matching in `query`, and returns each
   row's `identifier`, `projectKey` and `statusName`. Open-work filters,
   overdue counts and calendar completion use categories instead of the
   literal `done`.
9. **Support links by reference.** Tasks carry up to ten `RecordReference`s to
   records in other modules. Support never reads Projects tables: its ticket
   panel lists linked tasks through the public `projects.task.search` action
   with a `reference` filter, and creates a task through
   `projects.task.create` with the ticket reference and project prefilled. If
   Projects is disabled, references are retained and the panel says so.
10. **Views.** The project page offers a list grouped by status, priority,
    assignee or label with sorting, filters that reuse saved personal views,
    and a board with one column per workflow status. Dragging a card calls the
    update action with the card's version; the card moves optimistically and
    returns, with an explanation, on conflict or validation failure. Keyboard
    shortcuts (j/k, Enter, c, s, p, a, l, ?) act on the focused row and never
    fire inside form fields.

Cycles (time-boxed iterations) are deferred: they need their own lifecycle,
roll-over rules and reporting, and nothing in this slice depends on them.

## Compatibility

This is additive plugin API **0.4.15**. New actions: `projects.task.resolve`,
`.relations`, `.activity`, `projects.label.list/create/update` and
`projects.workflow.get/history/revision.get/preview/publish/revert`. New event:
`projects.label.changed`. `TaskRecord` and `ProjectRecord` gain fields; input
schemas gain optional fields. `TaskRecord.status` widens from four literals to
a workflow key: code that switches on the old literals should switch on
`statusCategory`. `TaskStatus` remains exported and names the four original
keys. Core `ConfigurationDefinition` gains the optional `instances` flag and
`configurationInstanceKey`; maintenance plans resolve instance keys to their
definition.

## Consequences

Existing projects get keys and numbered tasks on upgrade without user action,
and existing integrations keep working on the default workflow. A team can
rename and reorder statuses with preview, audit and revert, and cannot strand
work in a deleted status. We now maintain the workflow schema and its
migration function as public API, a per-project revision history, an
activity table that grows with every write, and the rule that every new task
field is optional on update. There is no per-status transition policy,
automation, cross-project dependency, multi-level hierarchy, cycle or custom
field in this slice; customers who need transition rules can override
`projects.task.update` with a plugin (ADR 0003).
