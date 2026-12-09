# Design system

The workspace shell, every built-in module and `@owneverything/ui` share one
visual language. [ADR 0071](adr/0071-design-system-cascade-layers.md) records
the decision; this page is the working reference.

## Where the styles live

| File | Layer | Holds |
| --- | --- | --- |
| `packages/host/src/styles/tokens.css` | none | Custom properties for light and dark |
| `packages/host/src/styles/base.css` | `base` | Element defaults: `button`, `input`, `select`, `table`, `dialog`, type |
| `packages/host/src/styles/system.css` | `system` | Shell, page frames, shared components |
| `packages/host/src/styles/legacy.css` | `legacy` | Host screen rules that predate the system. Never add to it |
| `packages/ui/src/styles.css`, `packages/ui/src/editor/editor.css` | none | `.oe-*` primitives and the editor |
| `packages/host/src/<screen>.css` | none | What is specific to one host screen (Catalog, Approvals, Notifications, Audit, Team) |
| `modules/<name>/src/*.css` | none | What is specific to one module |

A later layer beats an earlier one whatever the selector specificity, and
unlayered rules beat every layer. So a system rule always overrides a legacy
rule, and a module stylesheet can always refine a system component.

A module owns its stylesheet and imports it from its web entry
(`import "./notes.css"` in `web.tsx`). Prefix module classes with the module
name (`.notes-…`) and use only the shared classes listed on this page besides.
The host stylesheet holds no module's rules.

Some module and host screen stylesheets end with an `@layer legacy { … }`
block: rules moved unchanged out of the host stylesheet. When a screen adopts the system classes,
delete its rules from that block (or move what is still specific to the screen
above it, unlayered). Delete the block when it is empty.

Node tests that import a web entry preload `@owneverything/testing/css`, which
loads stylesheets as empty modules:
`node --import tsx --import @owneverything/testing/css --test`.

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
  `--row-h` 36; `--gutter` 24 (20 below 1100px, 16 below 700px);
  `--reading-w` 1080.
- **Elevation:** `--shadow-sm`, `--shadow-pop` (menus), `--shadow-modal`,
  `--shadow-panel` (side panels).

## How an app is laid out

The shell is fixed to the viewport: the app rail, the context sidebar and the
top bar (breadcrumb, search, account) never scroll.

Every built-in app is a **workspace page** (`layout: "workspace"` on its
`WebModule`). It has three parts:

1. **Navigation in the context sidebar.** The app's views, saved filters,
   queues, folders or settings pages. Not tabs across the top of the page.
2. **A view header.** The view's title, an optional count, and its actions
   with one primary action at most.
3. **A view body** that scrolls on its own: a full-bleed list, table or board,
   or one centred reading column for settings, dashboards and long text.

An optional toolbar sits between the header and the body for search, filters
and layout switches. An optional footer shows counts and paging.

```tsx
function NotesPage({ actions, navigation, viewState }: ModulePageProps) {
  const view = (viewState?.value["view"] as string | undefined) ?? "all";
  const nav = (
    <nav className="side-nav-group" aria-label="Notes views">
      <p className="side-nav-label">Notes</p>
      <button
        type="button"
        className="side-nav-item"
        aria-current={view === "all" ? "page" : undefined}
        onClick={() => {
          viewState?.replace({ view: "all" });
          navigation?.close();
        }}
      >
        <Notebook size={16} aria-hidden="true" />
        <span>All notes</span>
        <span className="side-nav-count">64</span>
      </button>
      …
    </nav>
  );
  return (
    <section className="module-page" aria-labelledby="notes-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="notes-title">All notes</h1>
          <span className="count">64</span>
        </div>
        <div className="toolbar-actions">
          <button className="quiet">Import</button>
          <button className="primary">New note</button>
        </div>
      </header>
      <div className="view-toolbar">
        <div className="view-toolbar-group">…search…</div>
        <div className="view-toolbar-group">…filters, layout switch…</div>
      </div>
      <div className="view-body">…full-bleed table or board…</div>
      <div className="view-footer">64 notes</div>
    </section>
  );
}
```

- `navigation.render(content)` draws into the sidebar and keeps the page's
  React state. Call `navigation.close()` after a choice so the sidebar closes
  on a phone. `navigation` is absent in the signed-out demo; render the page
  without it.
- Keep the current view in `viewState` so a link or reload returns to it.
- Use `.side-nav-label` for a group heading, `.side-nav-item` for an entry
  (`aria-current="page"` or `selected` on the current one) and
  `.side-nav-count` for a trailing count.
- A settings, dashboard or reading view uses
  `<div className="view-body reading">`: one column up to `--reading-w` wide
  (`reading narrow` for forms, 720px). Divide it with `.module-section`
  blocks.
- `.view-description` adds one muted sentence under the header when a view
  needs explaining. Most do not.

### Standard page

For a page outside an app (Home, sign-in, a not-found page) and for a simple
plugin page: one centred column that scrolls with the window.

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

## Components

| Need | Use |
| --- | --- |
| The one main action on a screen or panel | `button.primary` |
| Secondary actions, Cancel, Refresh | `button.quiet` |
| Destructive action | `button.danger` (with `primary` for the confirming button) |
| Icon-only action | `button.icon-button` with an `aria-label` and `title` |
| A link that looks like a button | `a.button-link` (add `primary` for the main one) |
| A link in running text | `a.text-link` |
| Switch what is shown inside one view | `.view-tabs` of `.view-tab` (underlined) |
| Switch how it is laid out or filtered | `.segmented` of buttons |
| Search field | `label.search` wrapping an icon and an `input` |
| Filter that reads as a chip | `select.quiet` (add `is-active` when set), or `FilterChipBar` |
| Labelled inline select | `label.select-prefixed` with a `span` and a `select.quiet` |
| A dense list or table | `table.list-table`, or `DataTable` from `@owneverything/ui` for sorting, resizing and column choice |
| A row that opens a record | `button.record-link` in the row's first cell; the whole row becomes the target |
| Rows selected for a bulk change | `.work-queue-selection` bar above the list |
| A message about the state of a page | `.notice` (add `warn`, `danger` or `success`); `role="status"` or `role="alert"` |
| A state word: Firing, Enabled, Failed | `.badge` (add `success`, `warn`, `danger` or `accent`) |
| A user-defined label or category | `.label-chip.label-{gray,red,yellow,green,blue,purple}` |
| Workflow status | `.status-dot.status-category-{backlog,unstarted,started,completed,cancelled}` |
| Priority | `.priority-icon` |
| A row of figures | `.stat-grid` of `.stat-tile` (`.stat-label`, `.stat-value`, `.stat-detail`) |
| A titled block inside a page | `.module-section` with a `.module-section-heading` (`h2`, one sentence, one action) |
| Record properties you can edit | `.property-list` of `label` rows or `.property-row` |
| Read-only facts about a record | `dl.record-properties` |
| A form in a panel or page | `fieldset.record-fields` of `label`s; `.record-field-pair` for two columns; `.checkbox-label`; `.dialog-actions` for the buttons |
| Person or organization | `Avatar` from `@owneverything/ui` |
| Kanban | `.board` of `.board-column` with `.column-heading` and `.task-card` |
| Nothing to show | `.empty-state` (icon, `h3`, one sentence, at most one primary action) |
| A quiet "nothing here" inside a small section | `p.module-empty` |
| Loading or progress text | `p.module-status` with `role="status"` |
| A keyboard key | `kbd` |
| Menus and popovers | `Popover` / `Combobox` from `@owneverything/ui` |
| Record side panel and transient forms | The host `Dialog` passed to the page |
| Confirm a destructive action | The host `confirm` passed to the page, never `window.confirm` |

```tsx
<p className="notice warn" role="status">
  <Warning size={16} aria-hidden="true" />
  <span>Mail is not connected. An owner can connect a mailbox in Settings.</span>
  <button className="quiet">Open settings</button>
</p>

<table className="list-table">
  <thead>
    <tr><th>Alert</th><th>Severity</th><th>Last seen</th></tr>
  </thead>
  <tbody>
    <tr>
      <td><button className="record-link" onClick={open}>Disk usage above 80%</button></td>
      <td><span className="badge warn">Warning</span></td>
      <td><time dateTime={alert.lastSeenAt}>{formatDateTime(alert.lastSeenAt)}</time></td>
    </tr>
  </tbody>
</table>
```

## Dates and times

- A calendar day: `formatDay` from `@owneverything/core/web` (`Nov 7`, or
  `Nov 7, 2027` outside the current year).
- A moment: `formatDateTime` from `@owneverything/core/web`
  (`Nov 7, 4:28 PM`), in the viewer's time zone, inside a `<time dateTime>`.
- Never show a raw ISO string, a UTC suffix or seconds in a list.

## Rules of thumb

- One control height per row. Toolbars use `--control-h`; forms use
  `--control-h-lg`.
- Sentence case everywhere, including table headers and section labels.
- A table row is one line (`--row-h`); truncate with an ellipsis rather than
  wrapping.
- A page has one `h1`. Do not stack an eyebrow, a title and a section title
  that all say the same thing.
- One primary button per screen or panel. Refresh, export and settings are
  quiet.
- State is a `.badge` or a status dot, not coloured body text.
- Do not put a button in every table row. Open the record, or use one quiet
  icon button.
- Borders are hairlines. Cards are for things that are objects (a tile, a
  board card), not for wrapping a section of a page.
- An empty view says what will appear and offers one next step.
- Keep the shell honest: no control for something that is not implemented.
- Check both themes and a narrow viewport before merging.
