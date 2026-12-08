# 0071. Design system: tokens, cascade layers, and two page frames

- **Status:** Accepted
- **Date:** 2026-12-07
- **Extends:** ADR 0002 (Module isolation), ADR 0065 (Shared UI primitives, command palette, full-page/peek routing, and scale-to-zero SSE sync)

## Context

The workspace shell grew one screen at a time. `packages/host/src/styles.css`
reached about 5,000 lines of per-screen rules, and each module stylesheet
restated buttons, inputs, tabs, tables and toolbars with its own sizes. Screens
disagreed on control height, type scale, tab style, page gutters and where a
page's title, actions and filters sit. Full-height modules lost their gutter
and overflowed the viewport. Later rules won only by specificity or source
order, so fixing one screen regularly shifted another.

ADR 0065 added `@owneverything/ui` for behaviour (popovers, tables, the
editor) but kept the existing visual tokens and left layout to each screen.

## Options considered

1. **Keep per-screen rules and fix screens individually.** No structural
   change, but nothing stops the next screen from drifting again.
2. **Adopt a utility-CSS framework or a third-party component library.**
   Consistent, but replaces every class in fourteen modules at once and adds a
   build-time dependency that customer repositories would also need.
3. **Tokens plus cascade layers plus two documented page frames (chosen).**
   Plain CSS, no new dependency, and existing screens keep working while they
   adopt the shared frame.

## Decision

Option 3:

1. **Tokens.** `packages/host/src/styles/tokens.css` defines every colour,
   type size, radius, control height, gutter, shell dimension and shadow as a
   custom property, for light and dark. Screens, modules and
   `@owneverything/ui` read tokens and never hard-code these values.
2. **Cascade layers.** `packages/host/src/styles.css` declares
   `@layer base, legacy, system` and imports one file into each:
   - `base`: element defaults, so a bare `button`, `input`, `select`, `table`
     or `dialog` already matches the product.
   - `legacy`: the screen rules that predate this decision, unchanged.
   - `system`: the shell, the page frames and the shared components.
   A later layer wins whatever the selector specificity. Module stylesheets and
   `@owneverything/ui` stay unlayered, so a module can still refine a shared
   component for its own screen.
3. **Two page frames.** A standard page is a `.module-page` that scrolls in
   one centred column under a `.page-heading`. A module with
   `layout: "workspace"` fills the viewport: `.view-header` (title and
   actions), `.view-toolbar` (tabs and filters), a `.view-body` that scrolls on
   its own, and an optional `.view-footer` status bar. The shell is fixed to
   the viewport for both; only `main` or a `.view-body` scrolls.
4. **One control language.** Controls share `--control-h` (28px; 32px in
   forms), one radius and one focus ring. `primary` appears once per screen or
   panel, `quiet` is for secondary actions and `danger` for destructive ones.
   Underlined `.view-tabs` switch what is shown; a `.segmented` control
   switches how it is laid out. Record properties use `.property-list`, and
   people and organizations use the `Avatar` primitive from
   `@owneverything/ui`.
5. **Migration rule.** When a screen adopts system classes, its rules move out
   of `legacy.css` into the owning module's stylesheet or are deleted. New
   rules are never added to `legacy.css`.

`docs/design-system.md` is the working reference for the tokens, frames and
components.

## Consequences

- A new screen gets the product's look from element defaults and the frame
  classes before writing any CSS of its own.
- System rules cannot be overridden by legacy specificity, so shared changes
  apply everywhere at once. The cost is that a legacy screen can no longer
  opt out of a system component by being more specific; it has to move its
  rule into the module stylesheet.
- `legacy.css` is debt with a defined exit: it shrinks as screens migrate and
  is deleted when empty.
- Customer repositories that compose `@owneverything/host` receive the same
  stylesheet entry point (`styles.css`); the internal split is not part of the
  public contract.
- Cascade layers require browsers released since early 2022.
