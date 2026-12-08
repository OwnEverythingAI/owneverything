# 0032. Host confirmation panels

- **Status:** Accepted
- **Date:** 2026-10-29
- **Extends:** ADRs 0026 and 0029

## Context

Documents and agent controls used blocking browser confirmation popups for draft
discard, revision replacement and provider revocation. Those controls need the
same side-panel presentation as other workspace actions, while modules must keep
the decisions and business actions that follow a choice.

## Decision

The optional `confirm` port on module and record props accepts plain text title,
message and button labels, and returns a promise of a boolean. The host renders
an expandable, accessible slide-in dialog. Cancel, Escape, close, navigating away
from the requesting application and host unmount all resolve false. Concurrent
requests are declined rather than queued behind an obsolete operation. Focus
returns to the requesting control when it remains mounted.

Only the explicit confirmation button resolves true. The host does not execute
business actions, infer authorization or retain the prompt. Modules await the
choice, then invoke their existing versioned, authorized actions. Values from an
input event must be captured before awaiting a choice. A native browser confirm
remains a standalone fallback when these modules are rendered without a host.

Browser reload/close warnings remain browser-owned. Record draft confirmations
continue inside their existing record sidebar (ADR 0031); they do not open a
second panel. This port is for explicit module decisions, not a permission grant
or a generic workflow engine.

## Verification

Browser tests cover keeping/discarding document drafts, expanding a confirmation,
agent proposal cancellation with Escape, cancelling provider revocation and
confirming it through the existing action. Existing browser unload protection and
record draft behavior remain covered separately.
