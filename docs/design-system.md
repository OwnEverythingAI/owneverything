# Design system

The workspace shell, every built-in module and `@owneverything/ui` share one
visual language. [ADR 0071](adr/0071-design-system-cascade-layers.md) records
the decision; this page is the working reference.

## Where the styles live

| File | Layer | Holds |
| --- | --- | --- |
| `packages/host/src/styles/tokens.css` | none | Custom properties for light and dark |
| `packages/host/src/styles/base.css` | `base` | Element defaults: `button`, `input`, `select`, `table`, `dialog`, type |
| `packages/host/src/styles/legacy.css` | `legacy` | Screen rules that predate the system. Never add to it |
| `packages/host/src/styles/system.css` | `system` | Shell, page frames, shared components |
| `packages/ui/src/styles.css`, `packages/ui/src/editor/editor.css` | none | `.oe-*` primitives and the editor |
| `modules/*/src/*.css` | none | What is specific to one module |

A later layer beats an earlier one whatever the selector specificity, and
unlayered rules beat every layer. So a system rule always overrides a legacy
rule, and a module stylesheet can always refine a system component.

When a screen adopts the system classes, delete its rules from `legacy.css`.

## Tokens

Read tokens; do not hard-code colours, radii or control sizes.

- **Surfaces:** `--bg` (content), `--sidebar` (navigation and quiet bars),
  `--card`, `--raised` (popovers, dialogs), `--hover`, `--press`, `--selected`.
- **Lines:** `--border` (hairlines), `--border-strong` (control outlines).
- **Text:** `--text`, `--muted` (secondary), `--faint` (placeholders, counts,
  icons; not for body copy).
- **Intent:** `--accent`, `--primary` / `--primary-hover` / `--primary-text`,
  `--danger` / `--danger-soft`, `--success` / `--success-soft`,
  `--warn` / `--warn-soft`.
- **Categorical hues:** `--hue-gray`, `--hue-blue`, `--hue-purple`,
  `--hue-amber`, `--hue-green`, `--hue-red` for status dots, labels and avatars.
- **Type:** `--text-xs` 11, `--text-sm` 12, `--text-base` 13, `--text-md` 14,
  `--text-lg` 16, `--text-xl` 20, `--text-2xl` 24; `--font-sans`, `--font-mono`.
- **Geometry:** `--r-sm` 4, `--r-md` 6, `--r-lg` 8, `--r-xl` 12;
  `--control-h` 28 (toolbars), `--control-h-lg` 32 (forms), `--control-h-sm` 24;
  `--row-h` 36; `--gutter` 24 (20 below 1100px, 16 below 700px).
- **Elevation:** `--shadow-sm`, `--shadow-pop` (menus), `--shadow-modal`,
  `--shadow-panel` (side panels).

## Page frames

The shell is fixed to the viewport: the app rail, the context sidebar and the
top bar (breadcrumb, search, account) never scroll.

### Standard page

For settings, inboxes and reading: one centred column, at most `--reading-w`.

```tsx
<section className="module-page" aria-labelledby="notes-title">
  <div className="page-heading">
    <div>
      <h1 id="notes-title">Notes</h1>
      <p>One sentence that says what this page is for.</p>
    </div>
    <div className="toolbar-actions">
      <button className="primary">New note</button>
    </div>
  </div>
  …sections…
</section>
```

### Workspace page

For lists, tables and boards in a module that sets `layout: "workspace"`. The
page fills the viewport and only the body scrolls.

```tsx
<section className="module-page" aria-labelledby="deals-title">
  <header className="view-header">
    <div className="view-header-title">
      <h1 id="deals-title">Deals</h1>
      <span className="count">64</span>
    </div>
    <div className="toolbar-actions">
      <button className="quiet">Import</button>
      <button className="primary">New deal</button>
    </div>
  </header>
  <div className="view-toolbar">
    <div className="view-toolbar-group">…layout switch, search…</div>
    <div className="view-toolbar-group">…filters, display options…</div>
  </div>
  <div className="view-body">…full-bleed table or board…</div>
  <div className="view-footer">64 deals</div>
</section>
```

A workspace page may keep a `.page-heading` instead of a `.view-header`; it and
every other direct child then sit on the gutter automatically. Module
navigation renders into the context sidebar with `.side-nav-label` and
`.side-nav-item` (add `selected` or `aria-current` to the current item).

## Components

| Need | Use |
| --- | --- |
| The one main action on a screen or panel | `button.primary` |
| Secondary actions, Cancel, Refresh | `button.quiet` |
| Destructive action | `button.danger` (with `primary` for the confirming button) |
| Icon-only action | `button.icon-button` with an `aria-label` and `title` |
| Switch what is shown | `.view-tabs` of `.view-tab` (underlined) |
| Switch how it is laid out or filtered | `.segmented` of buttons |
| Search field | `label.search` wrapping an icon and an `input` |
| Filter that reads as a chip | `select.quiet` (add `is-active` when set), or `FilterChipBar` |
| Labelled inline select | `label.select-prefixed` with a `span` and a `select.quiet` |
| Record properties | `.property-list` of `label` rows or `.property-row` |
| Person or organization | `Avatar` from `@owneverything/ui` |
| Workflow status | `.status-dot.status-category-{backlog,unstarted,started,completed,cancelled}` |
| Priority | `.priority-icon` |
| Label or tag | `.label-chip.label-{color}` |
| Kanban | `.board` of `.board-column` with `.column-heading` and `.task-card` |
| Nothing to show | `.empty-state` (icon, `h3`, one sentence, at most one primary action) |
| Menus and popovers | `Popover` / `Combobox` from `@owneverything/ui` |
| Record side panel and transient forms | The host `Dialog` passed to the page; `.dialog-actions` for buttons |

## Rules of thumb

- One control height per row. Toolbars use `--control-h`; forms use
  `--control-h-lg`.
- Sentence case everywhere, including table headers and section labels.
- A table row is one line (`--row-h`); truncate with an ellipsis rather than
  wrapping.
- Show dates with `formatDay` from `@owneverything/core/web`, not raw ISO
  strings.
- A page has one `h1`. Do not stack an eyebrow, a title and a section title
  that all say the same thing.
- Check both themes and a narrow viewport before merging.
