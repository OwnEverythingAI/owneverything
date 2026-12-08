# 0031. Record draft navigation

- **Status:** Accepted
- **Date:** 2026-10-29
- **Extends:** ADR 0026

## Context

Module-owned record panels can edit persisted work, follow related records and
be closed through browser history. Losing a local draft on dismissal undermines
the shared presentation contract. The host cannot infer unsaved business fields
from the DOM or clear every draft whenever any action succeeds.

## Decision

A record contribution receives an optional `RecordDraftGuard`. It reports the
whole current `{ dirty, pending }` state and calls `confirmDiscard()` before a
local reload or other replacement of its draft. Modules own those flags and
retain their forms, retry keys and validation errors. The host never receives
field contents. Existing contributions remain compatible without the port.

The reference host protects navigation that changes the record identity or the
underlying route, including browser Back, close and Escape. Expansion and other
same-record presentation changes preserve the mounted editor without prompting.
Unsaved work requires an explicit choice inside the existing sidebar. A pending
save prevents dismissal until the result is known; it cannot be discarded by a
second click. Cancelling keeps the editor and its original navigation context.
Browser reloads and external navigation use the browser's native unload prompt,
which cannot be replaced with an application panel.

Successful writes clear only the draft that was saved. Failed writes retain it.
A ticket note and edited ticket fields, or a request note and prepared proposal,
may coexist and must be reported together. Access revocation can remove content
and drafts immediately; the navigation guard is not an authorization boundary.

## Consequences

Native plugins use the same optional guard as built-in editors without importing
the router or host. This is transient presentation state, not autosave or a
persistent draft store. Transient creation forms and full-page module editors
retain their existing lifecycle until separately adapted. Browser tests cover
history cancellation, related records, expansion, pending writes, failures,
reloads and successful saves.
