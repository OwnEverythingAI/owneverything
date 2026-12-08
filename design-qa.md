# Web shell design QA

Reviewed: 2026-12-07

## Scope

The workspace uses a narrow app rail, a contextual sidebar, a slim top bar and
one of two page frames (standard and workspace). Light and dark themes follow
system preferences by default, with a saved user override. The visual direction
is quiet surfaces, hairline borders, one control height and restrained type.
[ADR 0071](docs/adr/0071-design-system-cascade-layers.md) records the design
system and [the reference](docs/design-system.md) lists its tokens, frames and
components.

## Review and fixes

- Reviewed every enabled application in the populated preview at 1440 × 900 in
  both themes, plus Projects, CRM, Documents and Home at 820 and 390 pixels
  wide, and the signed-out demo pages.
- Fixed workspace pages that lost their gutter and overflowed the viewport; the
  shell is now fixed and only the page body scrolls.
- Replaced per-screen buttons, inputs, tabs, tables and toolbars with shared
  ones: one control height, one focus ring, underlined tabs for views,
  segmented controls for layout, quiet selects for filters, sentence-case
  headers and 36px rows.
- Rebuilt Projects, Documents and CRM on the workspace frame: a title row with
  one primary action, a toolbar, a full-bleed list, table or board, and a
  status bar. Records show properties as a label/value list.
- Removed stacked eyebrow, title and section headings that repeated each other,
  and Home's application menu and shortcut chips that duplicated the app rail.
- Search opens as a centred command palette. The record breadcrumb lives in the
  top bar.
- Preserved accessible names, visible focus, keyboard navigation and the
  native dialogs used for editing.

## Validation

- Type checking, dependency boundaries and unit tests pass.
- The production build and the browser suites (`pnpm test:e2e`,
  `pnpm test:e2e:auth`) run against the redesigned screens; specs changed only
  where a control deliberately moved.
- Screenshots were compared before and after removing superseded legacy rules.

## Limits

- Support, Messaging, Calendar, Inbox, Ops, Reports, Automations, GitHub and
  Remote Plugins take the shared shell, tokens and element defaults but keep
  their own screen rules in `legacy.css` or their module stylesheet. They have
  not yet moved to the workspace frame.
- On phones, page headers wrap their actions onto extra rows rather than
  collapsing them into a menu.
- Reference screenshots remain local review artifacts; they are not
  application assets or repository content.
