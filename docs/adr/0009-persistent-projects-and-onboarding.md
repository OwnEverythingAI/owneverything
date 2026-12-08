# 0009. Persistent Projects and deal-won onboarding

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

Projects must be usable independently and through a CRM handoff. Customers need
their own task templates and assignment policies without modifying either module.
Outbox delivery is at least once; a retry or a second win must not create another
project or reset work already done.

## Decision

1. **Module-owned data.** Projects owns projects, tasks and its migration journal.
   Companies and workspace members remain core-owned. Project/task writes use
   the action runtime, expected versions, permissions, receipts and transactional
   events. Company and project foreign keys include organization ID. Assignees
   must be current members when written; historical assignments survive revocation.
2. **Two policy actions.** `projects.onboarding.template` selects a versioned
   template with stable task keys and due-date offsets. `projects.onboarding.assign`
   chooses the owner and an explicit assignee (or null) for every task key.
   Both use ordinary action overrides with input/output validation. They run in
   the handoff transaction. No new rule engine, workflow DSL or template database.
3. **Atomic instantiation.** A Projects subscriber consumes the shared
   `crm.deal.won` payload and invokes `projects.onboarding.create` with a narrow
   service principal. Humans do not receive `onboarding:run`. This action calls
   the two policy actions, then the regular project/task creation actions, so
   customer overrides apply to generated work too. One transaction contains the
   project, all tasks, events and receipt. External effects belong in subscribers.
4. **Stable source identity.** A transaction lock and database unique index enforce
   one onboarding project per organization/deal. Event-ID retry receipts cover
   repeated delivery; the source index covers distinct win events and concurrent
   retries. Reopening/re-winning a deal returns the original project. Archived
   projects count too. Record the original event, triggering actor, complete
   template and assignment snapshot on the project. Upgrades affect new projects;
   existing tasks and user edits are never silently regenerated.
5. **Simple defaults.** Three tasks cover kickoff, setup and handoff. Assign them
   and the project to the triggering user if still a member; otherwise leave them
   unassigned. Due dates are UTC calendar dates based on the original event time,
   not the worker's processing time. Offsets do not imply business-day scheduling.
6. **One worker implementation.** The authenticated web process starts the existing
   Postgres worker by default. Operators may disable it and run the same composition
   using `pnpm worker`. All workers for a database must use the same enabled plugins
   and versions. Failures retry with backoff, then dead-letter. Operator commands
   expose queue status and retry after repair. Disabling Projects means no handoff;
   enabling it later does not backfill already acknowledged events.

## Compatibility

This advances the pre-1.0 plugin API to **0.3.0**. It replaces Projects' nonfunctional
`register(bus)` placeholder with the executable server contribution, stabilizes
its created-event payload with nullable customer/owner IDs, and adds the server
`execute` capability. Existing ^0.2 plugins fail clearly until reviewed and updated.
CRM action inputs and outputs are unchanged. Customer onboarding policies should
use the shared schemas and declare `onboarding:run`; only a host grants service
principals that permission. Reviewed plugins remain trusted server code.

## Consequences

Projects can run without CRM. A customer can customize task content and assignment
separately, and test those changes against the same runtime used by hosted and
self-hosted installations. Template snapshots and receipts make behavior inspectable
by operators and agents. There is no automatic rescheduling, project deletion,
reconciliation of old plans, per-project ACL, or visual workflow editor in this slice.
