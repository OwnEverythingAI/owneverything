# 0010. Support intake and optional project links

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

A third application should exercise a list/detail workflow and customer policy
customization without requiring a generic workflow engine or coupling modules.
Support needs company/project context but must remain useful on its own.

## Decision

1. Support owns tickets, append-only internal notes, and its migration journal.
   It uses existing authenticated actions, organization scope, expected versions,
   retry receipts, and transactional events. No email sending or ingestion.
2. Three ordinary policy actions select a versioned template, queue, and assignee
   during creation. Each has a shared input/output contract and an independent
   customer override. Creation validates and snapshots all results atomically.
   Later manual edits do not rerun policies. Queues are simple text labels.
3. Company links use core entities and organization-scoped foreign keys. Project
   links use the public Projects list/get actions, with project read permission.
   Support never imports Projects or knows its tables. Project references are
   optional, validated on writes, and retained if Projects is disabled. The
   operator can re-enable Projects or clear a link; notes remain usable.
4. Projects gains an additive, workspace-scoped `projects.project.get` action.
   This is compatible with API 0.3. No shared project table or new registry layer
   is introduced merely to serve a single lookup. Project deletion is unsupported;
   any later deletion feature must define reference handling explicitly.

## Consequences

The same customer plugins run in self-hosted and managed builds. Defaults are
inspectable and policy changes do not alter old tickets. Company changes on a
linked project require reconciliation on a subsequent ticket edit rather than
silently moving customer context. Permission maps remain explicit at the host.
There is no SLA scheduler, team administration, customer portal, per-ticket ACL,
or unread state until a concrete workflow requires them.
