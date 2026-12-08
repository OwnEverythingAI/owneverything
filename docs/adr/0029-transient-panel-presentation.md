# 0029. Host presentation for transient dialogs

- **Status:** Accepted
- **Date:** 2026-10-29
- **Extends:** ADR 0026 with presentation for creation and other transient forms.

## Context

Record references provide shareable detail panels. Creation forms and conversation
pickers have no saved record to address, but need the same expandable side-panel
presentation. Reimplementing geometry and controls in each module would drift;
making modules import the host would violate module isolation.

## Decision

The optional `ModulePageProps.Dialog` presentation component implements native
React dialog props, including an `HTMLDialogElement` ref. The host supplies it to
module and Home contributions. A module can default to the intrinsic `dialog`
element when hosted elsewhere, retaining its existing standalone behavior.

The host adapter owns right-side geometry, expansion, scroll regions and explicit
expand/close controls. Expansion changes presentation without replacing children.
Closing through the host control requests native cancellation before closing, so
the module's `onCancel` handler retains authority to prevent dismissal or perform
its own cleanup. `aria-busy` disables dismissal during an in-flight operation.
Module-owned labels, focus targets, form validation, mutations and cancel buttons
remain in the module. Native modal focus and Escape behavior are retained.

These transient panels do not invent a record ID or add form contents to URLs.
Saved records continue to use the separate record-navigation port. No business
logic, cross-module dependency or generic form engine is introduced.

## Verification

Browser tests cover create/edit preservation across expansion, focus restoration,
Escape and explicit close, blocked dismissal during writes, successful submission
and mobile geometry. Existing CRM, Projects, Support and Messaging journeys must
continue passing. Module boundary and type checks include standalone fallbacks.
