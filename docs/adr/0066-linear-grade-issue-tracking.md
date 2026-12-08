# 0066. Linear-grade issue tracking: cycles, milestones, triage, threaded comments, and optimistic issue workspace

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0002 (Module isolation), ADR 0004 (Postgres outbox for events), ADR 0046 (Issue tracking on Projects), ADR 0054 (Unified in-app notifications), ADR 0065 (Shared UI primitives, command palette, full-page/peek routing, and scale-to-zero SSE sync)

## Context

ADR 0046 introduced project keys, custom per-project workflows, priorities, labels, sub-issues, blocking dependencies, and activity logs, while ADR 0065 added `@owneverything/ui`, live SSE invalidation, side-peek and full-page routing, and the `Cmd+K` command palette. However, `modules/projects` still lacked sprint time-boxing across projects, project-level delivery checkpoints, an intake review queue, threaded issue discussions with `@member` and `@agent:<slug>` mentions, inline row editing, and an optimistic two-column issue canvas.

## Options considered

1. **Per-project sprints and status-only intake.** Scopes sprints to a single project and uses a workflow status for intake, forcing teams working across projects to coordinate separate calendars and polluting project backlogs with unreviewed intake items.
2. **Workspace-level Cycles, project-scoped Milestones, explicit Triage state, and threaded comments on `modules/projects` (chosen).** Keeps all planning primitives additive inside `modules/projects` (`PLUGIN_API_VERSION = "0.5.0"`), separates intake review (`triageState`) from project workflow statuses, enforces single-active-cycle invariants in Postgres, and upgrades the Projects UI using `@owneverything/ui`.

## Decision

Option 2:

1. **Workspace-level Cycles (`project_cycles`):** Added `projects.cycle.{list,get,create,update,complete}` with a partial unique index (`project_cycles_active_idx`) enforcing at most one active cycle per organization, transactional advisory locks, and atomic rollover of unfinished tasks (evaluated against each project's `doneCategories`) into a target cycle or backlog.
2. **Project-scoped Milestones (`project_milestones`):** Added `projects.milestone.{list,create,update,delete}` with task progress counts, per-project validation on task and bulk updates, and safe deletion that clears task `milestoneId` references while recording activity.
3. **Workspace Triage Queue (`triageState`):** Added optional `triageState` (`pending`, `accepted`, `declined`, `snoozed`) on tasks and `projects.task.triage` (`accept`, `decline`, `duplicate`, `snooze`) so intake sources can submit unreviewed tasks without cluttering active views (`includeTriage: false`), while direct `projects.task.create` continues to default `triageState` to `null`.
4. **Threaded Comments & Mentions (`project_task_comments`):** Added `projects.comment.{list,mentionable,create,update,delete}` with tuple `(createdAt, id)` cursor pagination, author-only edits and tombstone deletions, and `@member` / `@agent:<slug>` mentions that publish `comment-mention` and `agent-mention` notifications via `createNotifications` (and resolve them on deletion).
5. **Linear-style Projects Workspace & Optimistic Two-Column Canvas:**
   - Activated `layout: "workspace"` on authenticated `modules/projects` with a sidebar (`Triage`, `My Issues`, `Active`, `Backlog`, `Cycles`, `Views`, `Project portfolio`, `Deadline calendar`, and collapsible `Projects` tree) while keeping the unauthenticated demo surface unchanged.
   - Added global single-key `WebCommandContribution.shortcut` dispatch in `@owneverything/host` (`C` → `Create issue` with `"Create more"` support).
   - Upgraded `IssueTracker` with inline cell popovers/comboboxes and a floating multi-select bulk bar (`projects.task.bulkUpdate`), and `TaskRecordView` into a two-column canvas (shared Tiptap `MarkdownEditor` description, interactive sub-issues, copy-branch button, chronological comments & activity stream, and sticky property rail) using a sequential per-task FIFO mutation queue for discrete properties and 1200ms debounced saving for text edits.
   - Upgraded `LinkedGitHubSection` in `modules/github` with live PR status pills and `"owneverything:invalidation"` refresh listeners while preserving strict ADR 0002 module isolation.

## Consequences

- Teams gain workspace-wide sprint cadence, per-project milestones, structured intake triage, and `@`-mention discussions without breaking existing workflow configurations, saved views, or `PLUGIN_API_VERSION = "0.5.0"` compatibility.
- Discrete property mutations serialize per task on the client so rapid consecutive edits chain cleanly on the latest `expectedVersion` without triggering false 409 conflicts.
- All Projects and GitHub browser surfaces stay decoupled from `@owneverything/host` internals, reacting to `"owneverything:invalidation"` custom events and passing `pnpm check:boundaries`.
