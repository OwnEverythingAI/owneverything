# 0073. One app frame, and stylesheets owned by their screens

- **Status:** Accepted
- **Date:** 2026-12-08
- **Extends:** ADR 0002 (Module isolation), ADR 0065 (Shared UI primitives, command palette, full-page/peek routing, and scale-to-zero SSE sync), ADR 0066 (Linear-grade issue tracking), ADR 0071 (Design system: tokens, cascade layers, and two page frames)

## Context

ADR 0071 gave the workspace tokens, cascade layers and two page frames, and
Projects, Documents and CRM moved onto them. Eleven other apps and five host
screens did not.

- Their screen rules stayed in the host's `legacy.css`, about 4,300 lines. The
  host stylesheet named Support, Messaging, GitHub and other modules' classes,
  so module isolation (ADR 0002) held for code but not for styles.
- Those apps used the standard page frame and showed their views as rows of
  tabs inside the page, while the context sidebar beside them held one link.
- Each drew its own banners, state labels, figure tiles and tables.
- Eight module entry files could not import a stylesheet, because a Node test
  imported them and Node cannot load CSS. A test enforced the workaround.
- The responsive values of two tokens (`--gutter`, `--sidebar-w`) were declared
  inside the `system` layer and so never overrode the unlayered tokens.
- A module command's single-key shortcut ran on every page (ADR 0066). With
  each app handling keys on its own page, one key could do two things: `C` in
  the CRM opened a new deal and also started a new task in Projects.

## Options considered

1. **Leave the frame to each app and migrate rules screen by screen.** No
   coordination needed, but `legacy.css` never empties and apps keep
   disagreeing about where navigation lives.
2. **One frame for every app, and each stylesheet owned by its screen
   (chosen).**
3. **Scope styles mechanically with CSS modules or a utility framework.** This
   settles ownership but replaces every class name and adds a build dependency
   that customer repositories would inherit. ADR 0071 rejected it for the same
   reasons.

## Decision

1. **Every built-in app is a workspace page.** Its navigation (views, queues,
   folders, settings pages) lives in the context sidebar through the host's
   navigation slot. Each view has a header with one title and at most one
   primary action, an optional toolbar, and a body that is either a full-bleed
   list, table or board, or one reading column. The standard page remains for
   Home, sign-in and simple plugin pages.
2. **A stylesheet belongs to the screen it styles.** A module imports its
   stylesheet from its web entry. A host screen imports the stylesheet beside
   it. The host stylesheet holds tokens, element defaults, the shell, the
   frames and the shared components, and no module's or screen's rules.
3. **The `legacy` layer is retired.** `legacy.css` is deleted and the layers
   are `base` and `system`. This supersedes the part of ADR 0071 that kept a
   `legacy` layer for older screen rules.
4. **Shared components replace what apps drew for themselves:** `.notice`,
   `.badge`, `.stat-grid`, `table.list-table` with `.record-link` rows,
   `.view-body.reading`, `dl.record-properties`, the linked-records list, and
   `formatDateTime` beside `formatDay`. `docs/design-system.md` lists them.
   A module may use `@owneverything/ui` for people, menus and pickers, as
   ADR 0065 allows.
5. **Tokens that change with the screen width are declared with the tokens**,
   unlayered, so they apply.
6. **Node tests load stylesheets as empty modules.** A test that imports a web
   entry preloads `@owneverything/testing/css`. One test imports the whole
   reference composition in Node.
7. **A single key belongs to the app on screen.** A command's one-key
   `shortcut` runs on its own module's pages and on pages outside any app,
   such as Home. On another module's page the key is that module's, and the
   command is still in the palette. This narrows the global dispatch that
   ADR 0066 introduced.

## Consequences

- An app's navigation is always in the same place, and a new app gets the
  frame and the components before it writes any CSS.
- A module can be removed together with its styles. The host no longer knows
  any module's class names.
- A change to a shared component reaches every app at once. Check both themes
  and a narrow viewport before merging one.
- An app's views are state inside one page, kept in `viewState` and carried in
  the query string, not routes. Nested routes remain future work. On a
  record's own page the sidebar offers one link back to the app.
- The signed-out demo has no navigation slot, so each app keeps a rendering
  that works in the standard frame.
- A customer repository that imports web entries in Node tests adds the
  preload flag once.
