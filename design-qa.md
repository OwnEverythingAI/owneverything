# Workspace design QA

Reviewed: 2026-12-09

## Scope

Every built-in app, the host screens and the shell, after all of them moved
onto one page frame and one set of shared components
([ADR 0073](docs/adr/0073-one-app-frame-and-owned-stylesheets.md)).
[The reference](docs/design-system.md) lists the tokens, frames and
components this review holds each screen to.

- Apps: Projects, Documents, Memory, Agents, CRM, Support, Messaging,
  Calendar, Inbox, GitHub, Ops, Reports, Automations and Remote Plugins.
- Host screens: Home and its tabs, App Catalog, Approvals, Notifications,
  Audit, Team, sign-in, first-owner setup and invitations.
- The shell: app rail, context sidebar, top bar, account and appearance
  menus, the phone drawer, record panels, transient forms, confirmations and
  the command palette.

## What was reviewed

- 154 views, each at 1440 × 900 in light and in dark, at 820 × 1100
  and at 390 × 844, signed in as an owner in a populated fictional workspace:
  every sidebar view of every app, one record panel and one create form per
  app, eight records on their own page, Home and its tabs, and the command
  palette.
- Each app as a read-only member as well, at desktop and phone widths.
- Twenty of those views in WebKit and in Firefox.
- States the fictional workspace does not hold (failed loads, empty lists,
  long names, a connected mailbox, GitHub deliveries, agent runs, installed
  integrations) through answers faked in the browser. Nothing in the product
  is mocked.
- Heading outline, accessible names, focus order and focus return, by probing
  the rendered page.

## What changed

- **One frame.** An app's views are entries in the context sidebar, not tabs
  across the page. A view has one title, at most one primary action, an
  optional toolbar, and a list, table, board or reading column that scrolls on
  its own. A record's own page shows its title as the page heading, and the
  sidebar links back to the app.
- **One set of components.** Notices, badges, stat tiles, list tables with
  rows that open a record, reading views, record properties, linked-record
  rows, form fields, avatars and pickers are shared. An app's stylesheet holds
  only what is specific to it.
- **One rhythm.** Controls are 28px in toolbars and 32px in forms, in every
  app, for text, select, date, time and search fields. Form fields sit 16px
  apart. Table rows are 36px. The gutter is 24px, 20px below 1100px and 16px
  below 700px, and every title, toolbar, table and column starts on it.
- **Honest states.** A failed load shows a message with Retry in place of an
  empty list or a count of zero. A record that does not exist, or that the
  member cannot read, shows one message and nothing under it. A read-only
  member is not offered actions the role cannot take. Loading says so.
- **Words.** Sentence case everywhere. One word for one act in every app:
  Retry, Load more, Refresh, New and Create. A record panel is named by its
  kind of record, and so are its Reload and Save buttons. Labels do not say
  "(optional)". Dates use `formatDay` and `formatDateTime`; a moment shows in
  the viewer's time zone.
- **Small screens.** No view scrolls the page sideways at 820 or 390. Lists
  give up the columns they can do without instead of being cut, toolbars
  wrap, headers keep the title and one action on a row where they fit, and
  the sidebar is a drawer.
- **Keyboard.** Opening a panel moves focus into it and closing it returns
  focus. A busy button keeps focus. A single key belongs to the app on
  screen.

## Validation

On the final commit:

- **Checks.** `pnpm check` (types, module boundaries and 681 unit tests
  against Postgres 17), the package tarball check, the production build and
  the customer template build pass on Node 22.18.0 and Node 24.8.0, as in CI.
- **Browser suites** against a production build: 135 signed-in, 10
  signed-out demo and 1 first-owner setup test pass.
- **Acceptance suite** (`tests/v05-e2e`): 154 of 156 pass. T2-A8-01 and
  T2-A8-05 (MCP behaviour) fail the same way on the commit this work started
  from.
- **Container images.** The Compose configuration, the tools and runtime
  builds, the demo-mode health check and a two-container boot with
  migrations pass.
- **Screens.** All 154 views load in all four variants, with no page error
  but React error 419 (see Limits). At 820 and at 390 no page scrolls
  sideways, and a list whose last columns leave keeps its last cell on the
  gutter.

## Limits

- **Server render of the editor.** Documents pages, and a task on its own
  page, log React error 419 in a production build and render in the browser:
  the editor bundle cannot be evaluated during server render. This is the
  same on the commit this work started from and is not addressed here.
- **Firefox** draws a bare text field in a toolbar one pixel taller than the
  button beside it, because it does not allow a line height below the font's
  normal. Fields in forms, selects, buttons and search boxes are equal in
  every engine.
- **Integration packs** keep Title Case field labels ("API Key"). Each pack is
  pinned by checksum to a published copy, so its labels cannot change here.
- **A document's body** may hold its own level-one heading, so a document page
  can have a second `h1` in its content.
- **On a phone**, a view header with two text actions, such as Refresh and
  the primary action, puts its actions on a second row. A filter chip keeps
  its 12px text, so iOS may zoom when its picker opens.
- **At 820 with the sidebar open** a list is 552px wide and shows the columns
  it shows on a phone. Closing the sidebar brings the others back.
- **Frames that scroll sideways.** CRM's record tables show the columns a
  member chose, and Reports' tables keep a column for each series, so on a
  narrow screen they scroll sideways inside their own frame. Kanban boards,
  Support's filter chips, the task view switch on Home and the Calendar week
  on a phone do the same. The page itself does not scroll sideways.
- **Not reached in a browser:** single sign-on, the "signed in without access"
  page, the root error view and a record that fails to render. No
  configuration in the review environment produces them.
- **Populated states of Inbox, GitHub, Remote Plugins and Approvals** were
  reviewed with answers faked in the browser, because the review workspace has
  no mailbox, repository, runner or pending request. Their real flows are
  covered by the browser suites.
- Reference screenshots are local review artifacts, not repository content.
