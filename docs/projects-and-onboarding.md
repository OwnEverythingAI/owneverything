# Projects and onboarding

Authenticated workspaces can create projects, add/edit tasks, assign workspace
members and move tasks through each project's workflow (by default Backlog, To
do, In progress, In review, Done and Cancelled). Each task has an
identifier such as `ONB-12`, a priority, labels, an optional estimate,
subtasks and blocking dependencies (see [Issue tracking](#issue-tracking)).
Board and list views use the same saved records. Viewer roles can read; editors and owners
can write. Project status is planned, active, completed or archived. Status does
not lock tasks or trigger additional workflows.

Tasks open in a shared right-hand panel. Expand it for longer edits, close it to
return to the same list, or copy its URL to reopen the authorized record later.
Successful saves refresh the task list; stale versions leave the draft visible
until you explicitly reload the latest task. Project record panels expose their
tasks and can be opened from a Support ticket without leaving the inbox. Plugin
authors use the same [record contribution contract](../apps/web/README.md#shared-record-panels).

## Current work and saved views

When Projects is installed, authenticated Home shows a dense task queue across
projects. Mine, All open, Reviews, Overdue, Unassigned and Completed are starting
filters. Search matches task titles, descriptions and project names on the server,
including records beyond the first page. Assignment, status and due filters can
be combined; the status filter starts at open statuses, and **Any status** adds
completed and cancelled tasks. Due dates sort ascending, undated last, with ID as a stable tie-breaker;
**Load more** continues with the returned cursor. Counts describe loaded results, not an
estimated workspace total. Changing a due date can move a task between pages;
refresh starts a fresh live query.

Save a named personal view, update its filters/name, or delete it without changing
tasks. Viewers may manage their own views but still cannot edit tasks. Saved views
are private to their member and organization; they contain filters, not cached
records or access grants. Relative choices such as Overdue are evaluated against
the viewing browser's current local date. The queue updates that date on focus
and at least once a minute while open.
The queue and portfolio resolve that date after browser hydration; date-based
queries wait for it so a different server timezone cannot cause a text mismatch.

Current filters are encoded in the page URL and survive reloads. URLs are public
link context: do not put secrets in search text. A shared filter link re-runs the
query with the receiving person's access and identity; “Mine” means that person.
The original person's private saved-view metadata remains unavailable to others.

`projects.task.search` accepts the `SearchTasks` contract, including a required
`today` calendar date, optional `sort` and cursor, and up to 100 results. Explicit `status`
and `statusCategory` take precedence over `includeCompleted`. An assignment preset and explicit
`assigneeId` cannot be combined. A managed agent must name one currently granted
project. Personal `projects.taskView.*` actions require a live human membership,
including during receipt replay. Updates and deletion require `expectedVersion`.
Run the Projects migration to add view storage and the due-date indexes.

## Issue tracking

[ADR 0046](adr/0046-issue-tracking-on-projects.md) records the decisions.

**Identifiers.** Every project has a key of 2–10 uppercase letters or digits,
unique in the workspace. New projects derive it from the name (word initials,
for example *Customer onboarding* → `CO`, with `CO2` on a collision) unless you
choose one. You can change the key once; afterwards it is fixed, and the old key
keeps resolving so pasted identifiers never break. Each task receives the next
number in its project and is shown as `KEY-123`. Search for the identifier from
the task queue or workspace search, resolve it with `projects.task.resolve`, or
open it directly with `?recordModule=projects&recordType=task&recordId=KEY-123`.
Upgrading runs an append-only migration that assigns keys and numbers to
existing projects and tasks.

**Workflows.** Each project has an ordered list of statuses. Every status has a
category: backlog, unstarted, started, completed or cancelled. Completed and
cancelled close a task, so it leaves open-work queues and overdue counts. The
workflow also names the default status for new tasks and whether cancelled work
counts as done in progress (completed always does). Until a workflow is
published, the default applies; it keeps the original status keys, so existing
tasks, saved views and plugins need no change.

**Workflow status and category.**
Every task carries its configured workflow status key in `status` and its
category (`backlog`, `unstarted`, `started`, `completed`, or `cancelled`) in
`statusCategory`. On `projects.task.create`, omitting `status` uses the
project workflow's `defaultStatus`. On `projects.task.update`, omitting `status`
keeps the task's current status, and sending `status` validates it against the
project's live workflow. Task filters accept `status` (an exact workflow status
key) and `statusCategory` (portable across projects with different workflows).

Workflows are typed configuration ([ADR 0015](adr/0015-configuration-as-policy-input.md)):
`projects.workflow.preview` validates a draft and reports how many tasks would
move, `projects.workflow.publish` appends an immutable revision with the expected
current revision and a retry key, and `projects.workflow.revert` republishes an
earlier revision. All three require `configuration:publish`; anyone with
`project:read` can read the current workflow with `projects.workflow.get`.
Removing a status that still holds tasks requires a `statusMapping` entry naming
the status those tasks move to. Publication fails, listing the unmapped
statuses and their task counts, rather than orphan a task. Moved tasks change
in the same transaction, each with a new version, an activity entry and a
`projects.task.changed` event.

**Fields.** Priority is none, low, medium, high or urgent. Estimates are whole
points from 0 to 100. Labels are workspace-wide, with a name unique ignoring
case and one of nine palette colors; create and edit them with
`projects.label.create` and `projects.label.update`. Archive a label instead of
deleting it: it stays on existing tasks but cannot be added again.

**Relations.** A task may have one parent in the same project. Subtasks are
one level deep: a subtask cannot have its own subtasks and a parent cannot
become a subtask. A task lists the tasks that block it in `blockedByIds`
(same project); a change that would create a blocking cycle is rejected.
`projects.task.relations` returns the parent, subtasks, blockers and blocked
tasks with identifiers, statuses and status categories.

**Activity.** Each create, update and workflow move records its field-level
changes with the actor and time. `projects.task.activity` lists them newest
first. Description edits are recorded without their content.

**List and board.** A project opens on a board with one column per workflow
status, or a list. The list groups by status, priority, assignee or label (a task
with two labels appears under both) and sorts by priority, due date or newest.
Search (including identifiers), priority, label and status-category filters run
on the server; **Saved views** reuses a personal view's filters inside the
current project. The layout, grouping, sort and filters are kept in the page
address. Editors drag a card to another column to change its status. The card
moves at once and the regular update action saves it with the card's version.
If someone else changed the task first, or the status is no longer valid, the
card returns to its column and a message explains why; refresh to load the
latest version.

**Keyboard.** `j`/`k` move between tasks in on-screen order, `Enter` opens the
focused task, `c` creates a task, and `s`, `p`, `a` and `l` change the focused
task's status, priority, assignee or labels through a small picker that saves
immediately. `?` shows the shortcut panel. Shortcuts are ignored while typing in
a field or while a dialog is open.

**Task panel.** Besides the original fields, the panel edits priority, estimate,
labels, the parent task and blocking tasks, and shows relations (parent,
subtasks, blocked by, blocks), records linked from other modules, and the
activity list. Owners with `configuration:publish` use **Workflow** to rename,
reorder, add or remove statuses, preview the effect and choose where tasks in a
removed status go before publishing, and to load and republish an earlier
revision. Editors use **Labels** to create, rename, recolor or archive labels.
The project dialog sets the key when creating a project and allows the one key
change afterwards.

**Writing tasks.** `status` and the tracking fields are optional inputs to
`projects.task.create` and `projects.task.update`. Create uses the workflow
default status when `status` is omitted and no priority, labels or relations;
update keeps the current `status` and any tracking field you omit. Every update
still needs the expected version. Task search filters by `status`,
`statusCategory`, `priority`, `labelId` and linked `reference`, sorts by `due`,
`priority` or `number`, and returns each row's identifier and status name;
saved personal views store the same filters.

**Triage, cycles and milestones.** **Triage** lists new tasks that wait for a
decision. For editors, each row's menu accepts the task, declines it, marks it
as a duplicate of another task, or snoozes it until a date. **Cycles** lists
the workspace's cycles, active first, with their dates and progress. Select a
cycle to see its tasks underneath and, for editors, to activate or complete
it; completing asks where unfinished tasks go. A project's **Milestones** work
the same way: select one to see its tasks and to edit it, and delete it from
the edit form. Deleting a milestone leaves its tasks in the project. **Views**
shows each saved view as a tab; **Save view** names the current filters.

## Change selected tasks together

The current-work table lets editors select up to 50 explicit tasks across
projects. **Edit selected tasks** opens an expandable review panel with the
selected titles, projects and versions. Change status, priority, assignee or due date
(`changes.status` names a workflow status that every selected task's
workflow must contain); fields left on **Keep** retain each task's own value. An enabled empty due-date
field clears the date. Selection is limited to loaded rows and clears when the
view's filters or refresh changes; it never silently includes every matching
record on the server.

`projects.task.bulkUpdate` validates the bounded selection and expected versions,
then invokes the existing `projects.task.update` action for each task in a
consistent ID order. Customer task-update overrides remain effective. All
changes and their events commit together, or none do. A conflict preserves the
review draft; return to the queue, refresh, and select the current versions to
try again. An unchanged retry after a lost response uses the same retry key and
does not apply the batch twice. Title, description and all unselected fields are
preserved. The bulk operation requires current human membership and write
permission; it does not expand managed-agent or service authority.

Verification includes rollback after a later conflict or customer policy
rejection, outbox atomicity, idempotency, assignment validation, tenant boundaries,
revocation, a 50-task maximum, mobile review and unchanged viewer access. Run
`pnpm --filter @owneverything/web test:e2e:auth bulk-tasks.spec.ts` after a build.

## Deal-won handoff

With CRM and Projects installed, creating a won deal or changing a deal to won
queues `crm.deal.won` in the deal's transaction. The worker creates an onboarding
project and three tasks. Default assignments use the user who won the deal when
that user is still a workspace member. Service/agent-triggered wins and removed
users leave the project and tasks unassigned. A customer plugin can choose other
members. No permission is granted by assigning someone work.

The handoff is asynchronous. Open Projects and refresh to see newly generated
work. The app shows when a project came from a won deal. Reopening and winning
that deal again does **not** create another project, even if the original is
archived. Manual projects are independent and need no company or CRM deal.

Dates use the original event timestamp plus calendar-day offsets, converted to
UTC dates. Retry time does not shift them. There is no business-calendar scheduler.

The original event, triggering actor, template key/version/content and assignment
snapshot are stored with the project. Current project fields and tasks can be
edited afterward; the snapshot remains the record of how onboarding started.
Changing a template or upgrading a plugin affects future handoffs, not prior work.

## Customer plugins

The two intended override points are:

| Action                         | Input                                             | Output                                                                                 |
| ------------------------------ | ------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `projects.onboarding.template` | Won-deal payload, event ID/time, triggering actor | Template key/version, project name/description, tasks with unique keys and due offsets |
| `projects.onboarding.assign`   | Same context plus the selected template           | Owner ID and an assignee ID or null for every task key                                 |

Use `OnboardingInput`, `OnboardingTemplate`, `OnboardingAssignmentInput` and
`OnboardingAssignments` from `@owneverything/contracts`. All task keys must have assignments,
with no missing or extra keys. Assignee IDs must belong to the current workspace.
Templates are bounded to 50 initial tasks. Individual tasks can be added later.

The runnable example is
[`apps/web/src/server/onboarding-plugin.example.ts`](../apps/web/src/server/onboarding-plugin.example.ts).
It adds a success-review task and assigns delivery to a configured member:

```ts
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { onboardingExample } from "./onboarding-plugin.example.ts";

const platform = createPlatform(databaseUrl, [
  crm,
  projects,
  onboardingExample(deliveryOwnerUserId),
]);
```

In a customer repository, make this list the `plugins` passed to
`defineServerHost` in its server composition (`src/composition/server.ts` in
the [template](../templates/customer/)), so the web app, migration commands and
worker load the same plugins. Resolve `deliveryOwnerUserId` from customer configuration;
verify it using the operator user list and workspace membership. Do not put real
customer IDs in upstream source. Install overrides after Projects. Only one plugin
may override each action; combine policies deliberately when needed.

The ordinary `projects.project.create` and `projects.task.create` actions are
also invoked during onboarding, so existing validation overrides apply. A failure
at any step rolls back the entire project and tasks. Plugins must not perform
external side effects inside these transactions.

## Actions for agents and integrations

Use the shared action schemas and `pnpm crm describe` to discover the installed
contracts (the command name is historical; it now includes Projects by default).
The operator CLI trusts deployment credentials; it is not a public agent-auth API.

- `projects.project.create`, `.update`, `.list`
- `projects.task.create`, `.update`, `.list`
- `projects.onboarding.template`, `.assign`, `.create` (service-only permission)

Writes require an idempotency key. Updates require `expectedVersion`. Lists
are ID-ordered, capped at 100, and use the last ID as `after`. Project lists can
filter by `companyId` or `sourceDealId`; task lists require `projectId`. Browser
search covers loaded tasks and offers Load more. Company and member selectors
page through core's `workspace.company.list` and `workspace.member.list`, which
require `customer:read` and `member:read` (ADR 0014).

Those directories are optional for project and task presentation. A customer
role with Project access can still load work without them; existing IDs remain
selected with neutral labels, so saving another field does not silently clear
an assignment or company link. Adding a new selection through the UI requires
access to its directory. Business actions continue to validate submitted links
and current workspace membership.

`project:read` and `project:write` govern all projects in a workspace. There are
no project-specific access lists. Human roles do not receive `onboarding:run`.
The handoff runs as service `projects.onboarding`; its receipt is attributed to
that service while the project snapshot retains the original triggering actor.

## Deployment and worker operations

Run `pnpm auth migrate` once, with writes stopped, before starting the new release.
This applies core, CRM and Projects migrations in order. Use the same pinned build,
plugins, database and auth configuration for self-hosted and managed installations.

The authenticated web process runs the unified worker embedded by default,
draining the outbox, running due scheduled jobs, and polling loops for enabled
apps. For a separate worker, set `OWNEVERYTHING_EMBEDDED_WORKER=0` on the web
process and run:

```sh
DATABASE_URL=postgres://.../workspace pnpm worker
```

Use the same customer composition for every worker attached to a database. Do
not mix builds with different subscribers. Multiple identical workers use row
locks to avoid claiming the same event concurrently. A process may still crash
after an action commits but before delivery is acknowledged; receipts and source
uniqueness make this safe for onboarding.

Operator commands:

```sh
pnpm worker once               # drain currently due events, jobs, and enabled-app loops, then exit
pnpm worker status             # outbox counts/failures, jobs, and enabled/configured worker loop status
pnpm worker retry <event-id>   # requeue a dead-lettered event after repair
```

These commands require `DATABASE_URL`. Run them only as a trusted operator. The
worker does not run migrations. The embedded worker starts lazily on the first
authenticated-mode web request, so use a dedicated worker for processing during
periods with no web traffic. An installation in demo mode starts no worker.

Delivery retries up to eight attempts with backoff. If a customer assignment is
invalid or a plugin rejects a task, inspect the failure, repair the policy or
membership, then retry. No partial project should need cleaning up. Corrected
policies apply on retry when no project committed. If a project already committed,
retries return it without applying new policies. Retain receipts and source IDs;
do not delete them to force regeneration.

Unknown event types are acknowledged with no subscriber work. Enabling Projects
later does not retroactively process wins from when it was disabled. Backfills and
regenerating completed onboarding are explicit future operations, not automatic
upgrade behavior.

## Verify a customer customization

On a disposable database (locally, the Compose `owneverything_test` database), run `pnpm check`, `pnpm build`, `pnpm test:e2e` and
`pnpm test:e2e:auth`. The integration suite covers custom templates and assignment,
concurrent retries, re-won deals, transaction rollback, dead-letter recovery,
workspace isolation, permissions and preservation across policy changes. Browser
tests cover the real deal-won worker flow and saved board/list editing.

## Onboarding template settings

Under **Project portfolio** in Projects, users with `configuration:publish` can
open **Onboarding template settings**, edit the project name, description and ordered
tasks, validate and preview, then publish. Each task has a stable key and an
optional UTC calendar-day offset from the deal-won event. A revert publishes an
earlier template as a new revision. Existing projects and task edits are never
regenerated by publication, revert or upgrades. Closing the settings keeps an
unpublished draft until the page is reloaded; **Reload saved template** discards it.

Only owners receive `configuration:publish` in the reference host. Project write
access does not grant publication authority. Custom hosts must grant the
permission explicitly; the template only installs CRM until Projects is added.
All configuration actions require a live human workspace membership.

The actions are `projects.configuration.get`, `.preview`, `.publish` and
`.revert`. Get returns current configuration, up to 50 historical revisions
(`before` paginates), and the override plugin's name. Publish takes
`{ content, expectedRevision }`; null means no revision exists yet. Revert takes
`{ revisionId, expectedRevision }`. Both require retry keys, serialize competing
publications, and store an actor, timestamp, schema version, receipt key and
outbox event. Invalid content, stale revisions and cross-workspace references
fail without publication. Preview validates only, without writing data.

Precedence is **plugin override > configured built-in > default** (ADR 0015).
An override calling `next()` receives the configured template; replacing the
handler can ignore it. The editor explicitly identifies an override and labels
its preview as the configured template before plugin policy. Configured policy
results carry `{ revisionId, schemaVersion }` in `template.configuration`, also
retained in the project's onboarding snapshot. Older snapshots and replacements
without configuration provenance have no reference (equivalent to null).

The plugin registers its schema in the core configuration registry. Before any
SQL migration, maintenance validates every current configuration of an enabled
plugin. A schema advance requires a pure conversion to the current schema;
missing/failed conversions block the job. Successful conversion appends a new
service-authored revision and receipt; old revisions remain unchanged. Export
materializes all revisions alongside the database, which stays authoritative.

## Project portfolio

Choose **Project portfolio** in Projects to browse saved projects across the
workspace. Search matches names, descriptions and permitted customer names.
Filter by status, your ownership, unassigned ownership or overdue work. Each
page loads 50 projects; **Load more** continues by ID. The displayed
count is the number loaded, not a total estimate.

Progress, overdue counts and next due dates include every task in each project,
not just the tasks loaded in the browser. Completed tasks never count as overdue.
Dates use the viewer's local calendar day, sent explicitly to
`projects.project.search`. Customer and owner names require their corresponding
read permissions. Broad portfolio browsing is unavailable to agents; human
queries require current membership and service queries require project read.

Open a project name in its record panel, or **Open workspace** to edit its work.
Filters and the selected project are preserved in the URL across reloads and
switching views. The workspace can load that selected project even when it is
outside the first dropdown page. Projects also contribute a workspace search
source across all statuses. Search terms in module filters are visible in the
URL; global workspace search terms stay in memory.

Verification: `project-portfolio.test.ts` covers complete counts, filtering,
pagination, literal matching, permission-dependent names and tenant boundaries.
`project-portfolio.spec.ts` covers more than 50 projects, more than 50 tasks in a
project, saved navigation context, record links and mobile scrolling.

## Deadline calendar

Choose **Deadline calendar** in Projects to see task due dates across the
workspace. Search task/project text, select an assignment preset and optionally
include completed work. Month and selected day, together with these filters,
survive reloads in the module URL. The browser calendar covers 1900–2100 and
uses date-only arithmetic, so DST and timezone offsets do not shift deadlines.

Each day's count includes every matching stored task, not a sample from the first
page. The selected-day agenda loads 50 tasks at a time. Open a task to edit its
deadline through the normal versioned action; saving refreshes both counts and
the agenda. Undated tasks remain in Current work. This is a deadline planner;
it does not create meetings, reserve availability, recur events or synchronize
an external calendar.

`projects.task.calendar` accepts the ordinary task filters and a required local
`today`, `from` and `through`, with an inclusive range of at most 62 days. It uses
the same live membership, project grants and tenant predicates as task search.
The additive `dueFrom`/`dueThrough` search fields select a bounded day or range
before cursor pagination. Managed agents must supply a currently granted project.
Day aggregates do not reveal task names or owners from another workspace.

`task-calendar.test.ts` checks complete counts, literal filters, leap-day ranges,
pagination, member revocation and managed-agent grants. `task-calendar.spec.ts`
checks a crowded day, moving a deadline between months, URL context and mobile
layout. `pnpm --filter @owneverything/mod-projects test` checks date arithmetic.
