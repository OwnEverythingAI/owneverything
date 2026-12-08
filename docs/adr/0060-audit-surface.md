# 0060. Audit surface over receipts and events

- **Status:** Accepted
- **Date:** 2026-10-31
- **Extends:** ADRs 0002, 0003, 0004, 0007, 0014, 0015, 0026, 0039, 0043,
  0044, 0049, 0052 and 0053.
  ADR 0007's "receipts retain original mutation results and actor identity
  indefinitely" stays the default; this ADR adds the retention policy ADR 0007
  said must be chosen before real customer use.

## Context

Every mutation already writes an action receipt (ADR 0007) with its action
name, actor, time and retry key, and every change publishes outbox events
(ADR 0004) with an actor in the envelope. Agents are explicit actors with run
identifiers (ADRs 0022, 0040 and 0044), and the MCP transport writes audit
lines to telemetry (ADRs 0039 and 0052). None of this is visible to the people
who own the workspace: an owner cannot answer "what did this agent do?" or
"who changed this ticket?" without database access.

Three gaps stand in the way:

1. Receipts store the full result body. Showing them would leak record content
   to anyone who can see the receipt, and a receipt does not say which record it
   changed.
2. Mutations that fail roll back their receipt, so refused attempts (such as an
   agent denied a write) leave no trace outside telemetry.
3. Nothing ever deletes a receipt or a delivered event, and ADR 0007 left the
   retention decision open.

## Options considered

1. **Expose receipts and events as stored.** Simple, but returns input-derived
   result bodies and event payloads, which may contain content the reader
   cannot otherwise see.
2. **A separate audit log written by every module.** Duplicates the receipt,
   needs every module to opt in, and can drift from what actually committed.
3. **Read actions over the existing rows that return identifiers and outcomes
   only, plus an optional declaration of touched records (chosen).** No module
   has to change for the list to work; modules that declare touched records get
   per-record activity.

## Decision

1. **Core read actions, identifiers and outcomes only.** The core workspace
   plugin (ADR 0014) registers:
   - `workspace.audit.list` (`audit:read`): receipts and recorded failed
     attempts, newest first, keyset paged by time then ID. Filters: time window,
     actor kind, actor ID, agent run ID, action name prefix, outcome (`ok` or
     `failed`) and touched record reference. Each row has the action name, actor
     (kind, ID, current member name for people, run ID, automation ID), time,
     outcome code, the first 12 hex characters of the SHA-256 of the retry key,
     and the record references the action declared it touched.
   - `workspace.audit.events` (`audit:read`): outbox events with type,
     aggregate ID, actor, time, delivery state (pending, delivered, delivery
     stopped) and attempt count, with the same time and actor filters plus type
     prefix, delivery state and aggregate ID.
   - `workspace.audit.forRecord` (`record-activity:read`): receipts that touched one
     record and events whose aggregate is that record and whose type belongs to
     the record's module, merged newest first. Before any audit row is read, the
     caller must pass the owning module's own read check: the
     `<module>.<type>.get` action must exist, the caller must hold its
     permission, and invoking it through the action registry with `{ id }` must
     return the record. Its error (`FORBIDDEN` or `NOT_FOUND`) is the caller's
     error, so access matches the module exactly. Missing records, unknown
     record types and IDs the module rejects are `NOT_FOUND`. Core reaches the
     module only through the registry (ADR 0002). Rows carry only the requested
     reference, never other records the same action touched.
   None of them ever returns a receipt's input or result body, an event payload,
   a delivery error message or a raw retry key.
2. **People only.** Every audit action requires a person with live membership.
   Agents and services are refused even when a principal lists the permission,
   so no MCP credential can read the audit trail. The read actions are listed
   by MCP like every read action and refuse at call time (as ADR 0054 does).
3. **Permissions.** `audit:read` is granted to owners in the reference app and
   the customer template, and the testing harness's default role map keeps it
   owner-only. `record-activity:read` is granted to every role; it adds nothing on its
   own, because `forRecord` still requires the module's read check. Customer
   role maps that omit either keep working without the corresponding surface.
4. **Touched records.** Two additive ways to record references on the enclosing
   mutation's receipt, stored in a new `touched` JSON column with a GIN index:
   - an optional `touches(input, output)` on an action definition, applied by
     the registry after every successful invocation, including nested ones, so
     a request applied by Customize also records the task Projects created; and
   - `context.touch(reference)` (and the `touchRecord(ctx, reference)` helper)
     for handlers that know more than their output says.
   Both are no-ops outside a mutation with a receipt. References are validated
   `RecordReference`s, deduplicated, at most 200 per receipt. No action
   contract changes. Wired in this slice: Projects projects, tasks (with their
   project) and bulk task updates; Support tickets (with their company),
   replies, notes, bulk updates, merges and unmerges; CRM companies, contacts
   and deals (with their company); Documents documents, files, revision
   restores, comments and thread resolution (as the document); Messaging send,
   edit, delete and react; Customize request create, note, propose, apply and
   status; Ops alert ingestion and ticket links; Calendar event create, update,
   delete, occurrence changes and attendance. Unwired actions show no
   references. Existing receipts are not backfilled.
5. **Failed attempts.** When a mutation fails, the runtime writes one row to a
   new `action_failures` table after the transaction rolled back: action name,
   actor, outcome code (`FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `INVALID_INPUT` or
   `ERROR`) and the retry key hash. Never the key, input or error message. The
   write is best effort: if it fails, the attempt still fails with its own
   error. Failed reads are not recorded; telemetry already counts them
   (ADR 0052).
6. **Retention as configuration** (ADR 0015). `workspace.audit` holds
   `receiptRetentionDays` and `eventRetentionDays`, each null (keep forever, the
   default and today's behaviour) or 30 to 36,500 days. It is read with
   `workspace.audit.configuration.get` and published with
   `workspace.audit.configuration.publish` (`configuration:publish`, people
   only, version-checked). The service-only `workspace.audit.retention.apply`
   (`audit:retain`) is an hourly core scheduled job (ADR 0053). Each run deletes
   at most one batch (1,000 by default) per table of receipts and failed
   attempts older than the receipt window and delivered events older than the
   event window, and reports whether more remain. Pending and dead-lettered
   events are never deleted. The job's own run leaves an ordinary receipt.
7. **Retention removes replay protection.** A receipt is also what makes a retry
   with the same key return the original result (ADR 0007). Deleting it means a
   retry with that key after the window runs the mutation again. The 30-day
   minimum keeps that far beyond any client's retry horizon, and the default
   keeps everything.
8. **Browser.** A host-owned web contribution, `@owneverything/host/audit`, adds
   an Audit page with Actions and Events views, date, actor, prefix, outcome and
   delivery filters, keyset paging, an actor drill-in ("what did this agent or
   member do") and the retention settings. It also adds an **Activity** record
   section (ADR 0049) on tasks, tickets, deals, companies, documents and
   requests that lists action names, actors, times and outcomes through
   `workspace.audit.forRecord`. Labels say that contents are not shown.

## Upgrade contract

This is additive plugin API **0.4.26**: the `workspace.audit.*` actions, the
`audit:read`, `record-activity:read` and service-only `audit:retain` permissions, the
`workspace.audit` configuration, contract schemas in
`@owneverything/contracts`, the optional `touches` on action definitions,
`ActionContext.touch`, `touchRecord`, `retryKeyHash`, the exported
`actionFailures` table and `@owneverything/host/audit`. An append-only core
migration adds `action_receipts.touched` (default empty), `action_failures`,
and time indexes on receipts, failures and the outbox. Existing plugins keep
working unchanged; their receipts simply carry no references.

## Consequences

Owners can see who did what, when and with what outcome, including refused
agent attempts, without database access and without seeing content. Anyone who
can read a record can see its activity. Self-hosted and managed installations
behave the same: the rows live in the installation's Postgres database (ADR
0007) and backups include them.

Receipts still store result bodies for replay; the audit surface simply never
returns them. A sensitive-field policy for stored bodies, export of the audit
trail, alerting on refused attempts, retention of configuration revisions and
notifications, and audit rows for read actions remain separate decisions.
Action names are shown as registered, not translated. Event activity on a
record relies on the module using the record ID as the event aggregate.
