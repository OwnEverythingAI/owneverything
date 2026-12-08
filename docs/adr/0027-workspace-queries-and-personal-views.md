# 0027. Workspace queries and personal views

- **Status:** Accepted
- **Date:** 2026-10-29
- **Extends:** ADRs 0003, 0013 and 0026.

## Context

A workspace with a year of tasks needs queries over stored work, not filters
over whichever hundred records happen to be loaded. Home should let people
resume work while remaining independent of the modules installed by a customer.
Filters need shareable links and personal saved views without copying records or
creating a second authorization system.

## Decision

1. Modules own search actions and result schemas. Projects supplies a task query
   across projects, with server-side filters and keyset pagination by due date
   then ID, undated last. Every query applies tenant and principal access. Managed
   agents must name one currently granted project; a broad workspace query is
   unavailable to them. Human queries recheck current membership.
2. Saved task views are Projects-owned personal filters. A current member may
   save their own filters with read permission, including viewers. This grants
   no right to edit tasks. Views use expected versions, retry receipts and
   transactional events; results are always queried afresh. Other people and
   tenants cannot inspect or mutate the view. Deleting a view leaves tasks intact.
3. Relative filters such as overdue use a caller-supplied local calendar date.
   Saved filters retain the relative choice, not yesterday's resolved date.
   Pagination is a live view rather than a snapshot: changing due dates may move
   a task between pages; refresh re-evaluates the query.
4. Web modules may contribute one Home view through the same browser contract.
   The host selects among enabled contributions and supplies the ordinary action
   and record-navigation ports. The host contains no Projects or Support queries.
   An installation without Home contributions retains its application directory.
5. A small optional view-state port reads and replaces a module-namespaced JSON
   search parameter. It preserves other modules' state and reserved record-link
   fields. The host validates JSON and bounds its size; each module validates its
   own schema. View state is public link context, never credentials or permission.
   Modules keep working without this optional host adapter.

## Upgrade contract

Browser fields and server actions are additive; existing task list semantics are
unchanged. An append-only Projects migration adds personal views and indexes for
due-date queries. No cached customer data is copied into saved views. Existing
plugins and native-code trust semantics remain unchanged.

## Consequences

Home becomes an actionable module contribution while the same query works from
the module, a future composer, or an authorized client. There is no universal
query language, cross-module SQL layer, notification framework or generic saved
view schema before a second domain needs one.
