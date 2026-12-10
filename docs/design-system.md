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
| `packages/ui/src/styles.css`, `packages/ui/src/editor/editor.css` | none | `.oe-*` primitives and the editor |
| `packages/host/src/<screen>.css`, `packages/host/src/routes/<screen>.css` | none | What is specific to one host screen (Catalog, Approvals, Notifications, Audit, Team, Home, sign-in) |
| `modules/<name>/src/*.css` | none | What is specific to one module |

The `system` layer beats the `base` layer whatever the selector specificity,
and unlayered rules beat both. So a system rule always overrides an element
default, and a module stylesheet can always refine a system component.

That also means a module rule on a shared class replaces the system's rule
for the same property however specific the system's selector is. Set only
what the module means to change: cell padding on `.list-table`, for example,
also removes the flush edges the system gives a table in a reading view.

A module owns its stylesheet and imports it from its web entry
(`import "./notes.css"` in `web.tsx`). Prefix module classes with the module
name (`.notes-…`) and use only the shared classes listed on this page besides.
The host stylesheet holds no module's rules.

The `legacy` layer that [ADR 0071](adr/0071-design-system-cascade-layers.md)
describes is retired: no stylesheet declares it, and none may add an
`@layer legacy` block.

Node tests that import a web entry preload `@owneverything/testing/css`, which
loads stylesheets as empty modules:
`node --import tsx --import @owneverything/testing/css --test`.

## Tokens

Read tokens; do not hard-code colours, radii or control sizes.

- **Surfaces:** `--bg` (content), `--sidebar` (navigation and quiet bars),
  `--card`, `--raised` (popovers, dialogs), `--hover`, `--press`, `--selected`.
  On a `--raised` surface use `--press` for the hovered or active row:
  `--hover` is too close to `--raised` to show, most of all in dark.
- **Lines:** `--border` (hairlines), `--border-strong` (control outlines).
- **Text:** `--text`, `--muted` (secondary), `--faint` (placeholders, counts,
  icons; not for body copy). On a filled surface, such as the current sidebar
  entry, `--faint` is too light to read: use `--muted` there.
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
and layout switches. An optional footer shows counts and paging: on the left
the count with its noun (`64 notes`, or `50+ notes` when more can be loaded)
and then any hint, with keys in `kbd`; on the right one `button.quiet`
labelled Load more.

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
  (`aria-current="page"` or `selected` on the current one),
  `.side-nav-count` for a trailing count, and `button.side-nav-add` for the
  small + at the end of a label that adds to its group.
- A settings, dashboard or reading view uses
  `<div className="view-body reading">`: one column up to `--reading-w` wide
  (`reading narrow` for forms, 720px). Divide it with `.module-section`
  blocks. The column is centred when the view is wide enough for that to
  read as centring; otherwise it runs from gutter to gutter, in line with the
  header. A table inside it keeps its text on the column's edges.
- `.view-description` adds one muted sentence under the header when a view
  needs explaining. Most do not. It wraps; add `truncate` when the text is
  something a member wrote, such as a project's description.
- `.view-header-meta` holds a few quiet facts beside the title. It gives way
  first, then the title, and only then do the header's actions wrap under
  it, so keep action labels short. On a phone a labelled primary action drops
  its icon, and the actions wrap as soon as they do not fit beside the whole
  title.
- Refresh is a `button.quiet` labelled Refresh, first in the header's
  `.toolbar-actions`. A Home tab has no header, so it puts Refresh first
  among its own actions. The toolbar is for search, filters and layout
  switches.
- A `.notice` between the header and the body sits on the gutter, 12px under
  the header. A `p.module-status` in a full-bleed body starts on the gutter.
- A view's `label.search` in the toolbar is 220px wide in every app.
- On a record's own page (`presentation="full"`), the record's title is the
  page's `h1` and its sections are `h2`; sections the host adds are `h2` there
  too. The page is one column of the reading width, and the sidebar offers
  one link back to the app.
- A record opens with its title, and its meta line (`p.record-caption`) sits
  directly under the title, as a view's description sits under its header.
- A record contribution's `title` names the kind of record alone: Task,
  Ticket, Deal. It is the panel's heading, the breadcrumb and the tab title.
- When a record cannot be shown (it does not exist, or the member cannot read
  it), its view calls `onUnavailable()`. The host then leaves out the sections
  other modules add, so the page holds the one message and nothing else.
  Decide with `isUnavailable(cause)` from `@owneverything/core/web` on the
  error the load threw, never by reading the server's sentence.

### Standard page

For a page outside an app (Home, a not-found page) and for a simple plugin
page: one centred column that scrolls with the window.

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

### Outside the shell

Sign-in, first-owner setup and invitations render without the shell: one
centred panel (`.auth-page` and `.auth-panel` in `routes/auth.css`) with a
`fieldset.record-fields`, one primary button, and a `.form-error` with
`role="alert"` when something fails.

A not-found or error page is a `.module-page` holding one
`.empty-state.page-message` whose title is the page's `h1`.

## Components

| Need | Use |
| --- | --- |
| The one main action on a screen or panel | `button.primary` |
| Secondary actions, Cancel, Refresh, Load more | `button.quiet` |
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
| A row's checkbox | `td.select-col` holding a `label` around the checkbox; the cell selects the row and is not part of the row's link (`DataTable` does this itself) |
| Columns a narrow list can do without | `col-optional` (leaves when the list is under 860px wide) or `col-secondary` (under 560px) on the column's `th` and `td`; never on the first column. The last cell left in view keeps the gutter |
| Rows selected for a bulk change | `.work-queue-selection` bar above the list |
| A message about the state of a page | `.notice` (add `warn`, `danger` or `success`); `role="status"` or `role="alert"` |
| A state word: Firing, Enabled, Failed | `.badge` (add `success`, `warn`, `danger` or `accent`) |
| A user-defined label or category | `.label-chip.label-{gray,red,orange,yellow,green,teal,blue,purple,pink}` |
| Workflow status | `.status-dot.status-category-{backlog,unstarted,started,completed,cancelled}` |
| Priority | `.priority-icon` |
| A row of figures | `.stat-grid` of `.stat-tile` (`.stat-label`, `.stat-value`, `.stat-detail`) |
| A titled block inside a page | `.module-section` with a `.module-section-heading` (`h2`, one sentence, one action) |
| Record properties you can edit | `.property-list` of `label` rows or `.property-row` |
| Read-only facts about a record | `dl.record-properties` |
| Records linked to a record | `section.task-relations` with a heading and a `ul` of `button.record-related-link` rows. In a row, the title is a `span` and the state a `small` after it; the title truncates. A row may end with one quiet button, such as Unlink |
| A form in a panel or page | `fieldset.record-fields` of `label`s; `.record-field-pair` for two columns; `.checkbox-label`; `.dialog-actions` for the buttons. The fieldset's gap spaces the rows, and a `Combobox` in it is as wide and as tall as the fields |
| A destructive action beside Cancel and Save | `button.danger` as the first child of `.dialog-actions`; it sits apart at the start of the row |
| A message about a form's action | `.notice` or `.form-error` as the last child of `.dialog-actions`; it shows as a row above the buttons |
| A panel's title with its state | `header` holding the `h2` and one `.badge`, first in the panel |
| The line that opens a module's Home tab | `.tab-summary` holding a `p` and a link to the app |
| Person or organization | `Avatar` from `@owneverything/ui` |
| Kanban | `.board` of `.board-column` with `.column-heading` and `.task-card` |
| Nothing to show | `.empty-state` (icon, a heading, one sentence, at most one primary action) |
| Doing something through the member's own AI client | `AskAi` from `@owneverything/ui` ([ADR 0074](adr/0074-agent-first-surfaces.md)): a request field and **Copy prompt**. Render it in full (title, one sentence, example requests) directly after the `.empty-state` of a list a member can add to, and with `compact` as the first thing after the heading of a short create form; a form whose fields need explaining, such as a new automation, takes the full block. Pass the `render` of the module's `AgentPrompt` as `prompt`, so the app copies what the MCP server offers. Only where an AI client can do the work: never on a form whose action is browser-only. The block calls no model. The host says whether the member's AI is connected; a page passes nothing |
| A quiet "nothing here" inside a small section | `p.module-empty` |
| Loading or progress text | `p.module-status` with `role="status"` |
| A keyboard key | `kbd` |
| A hint about keyboard shortcuts | Add `keys-hint` to the hint or its button; it leaves on touch screens and phones |
| A button whose own action is running | `aria-disabled` and `aria-busy` with an early return in the handler, so the button keeps focus. Use `disabled` only when the control cannot be used at all |
| Text for screen readers only | `.sr-only` |
| Menus and popovers | `Popover` / `Combobox` from `@owneverything/ui` |
| Choosing from more options than fit a short list | `Combobox` from `@owneverything/ui` (`onQueryChange` when the server does the searching) |
| Record side panel and transient forms | The host `Dialog` passed to the page |
| Confirm a destructive action | The host `confirm` passed to the page (a small centred dialog), never `window.confirm`. A page that is given no `confirm` does not run the action: `if (!(await confirm?.(…))) return;` |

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

## Words

One name for one act, in every app.

| Act | Word |
| --- | --- |
| Load a failed list or page again | Retry |
| Show the next page of a list | Load more |
| Fetch a list again | Refresh |
| Fetch a record again | Reload, then the noun: Reload ticket |
| Open a create form, and its title | New, then the noun: New ticket |
| Submit a create form | Create, then the noun: Create ticket |
| Submit an edit | Save, then the noun: Save ticket |
| Remove a record for good | Delete |
| Take an item out of a set or a configuration | Remove |
| Reset the filters of a list | Clear filters |
| A built-in or installed program in the workspace | app, not application |
| A built-in app's state | enabled, disabled |
| An integration's state | installed |
| The start page | Home |

- A record that cannot be edited offers Reload as a `button.icon-button` in
  its title row, not in a bar of its own.
- A required field carries `required` and the browser names what is missing.
  Labels do not say "(optional)".

## Dates and times

- A calendar day: `formatDay` from `@owneverything/core/web` (`Nov 7`, or
  `Nov 7, 2027` outside the current year). Pass a day (`2027-11-07`) as it is.
- A moment: `formatDateTime` from `@owneverything/core/web`
  (`Nov 7, 4:28 PM`), in the viewer's time zone, inside a `<time dateTime>`.
- The day a moment falls on: `formatDay(new Date(timestamp))`. The date part
  of an ISO timestamp is its UTC day, which is the wrong day for part of every
  day outside UTC, so never pass a timestamp string to `formatDay`.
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
- An empty view says what will appear and offers one next step. Its title is
  a heading one level below the page's (`h2` under a view's `h1`, `h3` inside
  a section).
- A single key belongs to the app on screen. A command's one-key `shortcut`
  works on its own app's pages and on Home; on another app's page the command
  is still in the palette (⌘K), and the key is that app's to use.
- Keep the shell honest: no control for something that is not implemented.
- Check both themes and a narrow viewport before merging.
