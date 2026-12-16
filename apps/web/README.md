# apps/web

The reference installation: TanStack Start, React, and Vite with Nitro's Node
adapter (ADR 0005). It composes `@owneverything/host` (`packages/host`) with
all built-in modules, gated at runtime by the Postgres-backed **App Catalog**
(`workspace_apps`): starter apps (**Projects**, **Documents**, **Memory**,
**Agents**) are enabled by default, while catalog apps (**CRM**, **Support**,
**Messaging**, **Calendar**, **Inbox**, **GitHub**, **Ops**, **Reports**,
**Automations**, **Remote Plugins**) unlock on demand from `/catalog` without
rebuilding. See [`templates/customer/`](../../templates/customer/README.md) for
the minimal downstream composition. The shell runs without a database in demo
mode; configure authentication and Postgres for persistent workspaces.

See the [workspace implementation](../../docs/workspace-implementation.md) for
the current architecture, implemented surfaces and next execution boundary, and
the [populated preview](../../docs/populated-preview.md) for a persistent fictional
workspace large enough to review the dense interfaces.

## Run and verify

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm dev                 # http://127.0.0.1:3000
pnpm check               # types, dependency boundaries, unit tests
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm check   # plus Postgres integration tests
pnpm build               # production Node bundle
pnpm start               # serves the production bundle on port 3000
pnpm --filter @owneverything/web exec playwright install chromium
pnpm test:e2e            # starts its own production server on port 3100
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test:e2e:setup # first-owner browser flow on port 3102
```

Use `PORT=8080 HOST=127.0.0.1 pnpm start` to change the production address.
`pnpm test:e2e:auth` serves on port 3101; set `OWNEVERYTHING_E2E_PORT` and a
separate `DATABASE_URL` to run it beside another checkout or a second run.
Browser tests require a completed build and a free port 3100. They cover
server rendering without JavaScript, client navigation, direct page loads,
404 responses, mobile layout, keyboard access, theme overrides, the
module-owned sidebar and its persistence, and demo editing.

The generated `src/routeTree.gen.ts` is committed so type checking works on
a fresh checkout. Vite regenerates it when routes change; do not edit it by
hand. `pnpm build` also refreshes it before release.

## Module composition

The composition root has two halves. `src/modules/enabled.ts` is the browser
half: `defineWebHost({ modules })` controls the home directory, the app rail, and
available module pages. `src/server/platform.ts` (ordered server plugins) and
`src/server/workspace.ts` (role-permission map and `defineServerHost`) are the
server half, shared by the web server, CLIs, and worker. `src/server.ts` hands
it to the host before any request. Remove a module's
import and list entry to disable it, then rebuild. Other modules continue
to work; the disabled URL returns 404. An empty list is supported.

Built-in and customer modules export the same small `WebModule` contract
from `@owneverything/core/web`:

```tsx
import type { WebModule } from '@owneverything/core/web';
import { manifest } from './index.ts';

export const webModule = {
  manifest,
  title: 'Notes',
  description: 'Shared notes for your team.',
  component: NotesPage,
} satisfies WebModule;

function NotesPage() {
  return <section><h1>Notes</h1><p>Your notes belong here.</p></section>;
}
```

Export that file as `./web` from the module's package, add the package as a
web-app dependency, and add its `webModule` to the `defineWebHost` list. The manifest
name determines its URL (`notes` becomes `/notes`). Duplicate names and
incompatible API versions fail during composition.

This extension point contributes one landing page per module. The app's
standard file route `/$module` resolves only enabled modules. Nested routes remain future work. Authenticated actions enforce permissions on the server. Module
selection is a build-time choice, not an authorization mechanism.

A module may also set `badge` (a label, a declared permission and an async
`count(actions)`) to show a count on its rail icon. The host polls it while the
page is visible and refreshes it when a contribution dispatches
`BADGE_REFRESH_EVENT` from `@owneverything/core/web`. The built-in
`@owneverything/host/notifications` module uses it for unread notifications
(see [Notifications](../../docs/notifications.md)).

A module with mail to set up renders the host's email setup card inline from
`ModulePageProps.EmailSetup` (`{EmailSetup && <EmailSetup focus="notes" />}`)
and offers its own use for a connected mailbox with `emailCapabilities`: an
`id`, a label, a permission, a `status(actions, mailbox)` that reads what is
true and an `enable(actions, mailbox, { confirm })` that creates only what is
missing. The host lists every installed module's uses in one card, so a page
shows another module's setup without importing it (ADR 0089, see
[Connections](../../docs/connections.md#workspace-email-connections)).

The built-in `@owneverything/host/audit` module adds the owner Audit page and
an Activity section on task, ticket, deal, company, document, and memory entry panels
(see [Audit](../../docs/audit.md)).

### Shared record panels

A module can register detail views through `WebModule.records`. The host owns
the right-hand panel, optional expanded presentation, focus and browser history.
The contribution owns its data loading and business actions:

```tsx
import type { ModulePageProps, RecordPageProps, WebModule } from '@owneverything/core/web';

export const webModule = {
  manifest, title: 'Notes', description: 'Shared notes', component: NotesPage,
  records: [{ type: 'note', title: 'Note details', component: NoteDetails }],
} satisfies WebModule;

function NotesPage({ records }: ModulePageProps) {
  // In the real list, use the ID returned by the authorized notes action.
  return <button onClick={() => records?.open({ module: 'notes', type: 'note', id: selectedId })}>
    Open selected note
  </button>;
}

function NoteDetails({ reference, actions, records, onChanged }: RecordPageProps) {
  // Load with actions.execute('notes.note.get', { id: reference.id }).
  // After a successful, version-checked save, call onChanged().
  // Supply an explicit demo state when actions is absent.
  return <NoteEditor id={reference.id} actions={actions} onSaved={onChanged} onClose={records.close} />;
}
```

The example's `selectedId` and `NoteEditor` belong to the module. Names are
module-local; duplicate contribution types fail composition. A record reference
is only an address: the server must authorize every read and write. Never pass
record contents or permissions through a link. Links use the reserved search
fields `recordModule`, `recordType`, `recordId`, and optional `recordView=full`.
Unrelated page search fields are preserved. Missing or disabled contributions
show an unavailable state.

Opening a record keeps the underlying page mounted. Successful saves increment
`records.revision`; a list can depend on that value to refetch its own data without
resetting filters. This signal does not subscribe to external changes; retain an
explicit refresh and expected-version checks. Expanding the panel preserves its
mounted form. Closing a panel opened from a list restores focus and returns to
that history entry; closing a direct link clears only the reserved fields.

The port is optional, so standalone hosts can keep module-owned detail views.
Projects tasks/projects and Support tickets provide working examples, including
Support → project → task navigation with no imports between modules. Contributions
are trusted browser code, consistent with native plugins; this is not a sandbox.
See [ADR 0026](../../docs/adr/0026-workspace-record-contributions.md).

A module can also add a section to another module's record panel with
`recordSections: [{ target: { module: 'projects', type: 'task' }, title, component }]`.
The host renders it below that record's own view, with the same props and its
own error boundary, and only when the target contribution is enabled. The
section loads its data through its own actions. The linked pull requests on
task and ticket panels are the first example
([ADR 0049](../../docs/adr/0049-github-intake.md)); Documents adds the pages that
link to a task, ticket, deal or company
([ADR 0051](../../docs/adr/0051-document-comments-backlinks-and-templates.md)).

### Home contributions and filter links

An optional `home: { title, component }` on `WebModule` contributes an actionable
Home view in authenticated workspaces. Its component receives `ModulePageProps`,
including the same action and record-navigation ports. The host selects between
enabled contributions; it does not import their business queries. Demo mode and
installations without Home contributions retain the application directory.
Projects' `WorkQueue` is the first example. An optional numeric `home.order`
(default 0, lower first, ties keep composition order) places a view without
reordering the composition; CRM's next steps use `order: 10`.

`ModulePageProps.viewState` is an optional URL adapter. Read its `value`, validate
it with your module's schema, and call `replace(value)` to persist filters or view
selection. The host stores bounded JSON under `view.<module-name>` and preserves
other query fields, including record-panel links. Empty objects remove that
module's field. This is public, shareable navigation state, not private storage:
never include credentials, full records or permissions. The module owns defaults,
malformed-state recovery and query behavior. Saved private preferences still need
authorized server actions. See [ADR 0027](../../docs/adr/0027-workspace-queries-and-personal-views.md).

### Full-height workspaces and contextual navigation

Every built-in app sets `layout: "workspace"` on its `WebModule`
([ADR 0073](../../docs/adr/0073-one-app-frame-and-owned-stylesheets.md)), and a
module can do the same. In an authenticated workspace the host supplies
`ModulePageProps.navigation`:

```tsx
function NotesPage({ navigation }: ModulePageProps) {
  const list = <nav aria-label="Notebooks">{/* module-owned controls */}</nav>;
  return <section>
    {navigation ? navigation.render(list) : list}
    {/* full-height module content */}
  </section>;
}
```

`navigation.render(content)` portals content into the host sidebar while preserving
the page's React state and context. Call `navigation.close()` after a selection to
close the mobile drawer; desktop navigation stays visible. The slot is optional,
so modules should provide an inline fallback for other hosts. The host owns the app
rail, sidebar collapse controls, and viewport height; the module owns its list and
internal scroll regions. Demo pages retain the standard shell layout. No module
needs to import host code or another module.
[`docs/design-system.md`](../../docs/design-system.md) describes the frame
(sidebar navigation, view header, toolbar, body, footer) and the shared
components that go in it.

A module owns its stylesheet and imports it from its web entry
(`import "./notes.css"` in `web.tsx`). A Node test that imports a web entry
preloads `@owneverything/testing/css`, which loads stylesheets as empty
modules.

## Where to work

Shell code lives in the host package; this app holds composition and tests.

- `packages/host/src/routes/root.tsx`: HTML document, initial theme, sign-in redirect.
- `packages/host/src/shell/workspace-shell.tsx`: app rail (the only list of apps), the active module's sidebar, appearance settings.
- `packages/host/src/routes/home.tsx`: workspace overview.
- `packages/host/src/routes/module.tsx`: enabled-module resolution and 404 handling.
- `packages/host/src/server/`: HTTP handlers, workspace sessions, platform factory.
- `packages/host/src/cli/`: `pnpm crm`, `pnpm auth`, and `pnpm worker` implementations.
- `packages/host/src/styles.css`: the shared stylesheet (tokens, element defaults, the shell, the page frames and the shared components), using locally hosted Inter and plain CSS. A host screen keeps what is specific to it in a stylesheet beside it.
- `src/routes/*`: one-line bindings such as `createFileRoute("/$module")({ ...moduleRoute })`.
  Copy the options: the router writes to the object it is given, and the dev
  server evaluates a route file again after an edit.
  Server routes keep an inline `{ server: { handlers } }` object so the
  generator recognizes them as server-only and leaves them out of the browser bundle.
- `src/modules/`, `src/server/platform.ts`, `src/server/workspace.ts`: composition and its tests.
- `modules/*/src/web.tsx`: module-owned pages and navigation labels.
- `tests/shell.spec.ts`: browser behavior against the production build.

Keep database code out of browser imports. `@owneverything/host/web` and
`@owneverything/host/team` are browser-safe; `@owneverything/host/server`,
`@owneverything/host/server-entry`, and `@owneverything/host/cli` are server
only. `@owneverything/core/plugins` exposes only the manifest registry;
`@owneverything/core/web` is a type-only contract. The main `@owneverything/core`
entry includes server functionality and belongs on the server. Module web
entries must not import another module, the host, or the application.

Framework versions are pinned and the lockfile is committed. Upgrade them
deliberately and verify both the production build and browser tests. The
build follows the official [Start setup](https://tanstack.com/start/latest/docs/framework/react/build-from-scratch)
and [Node hosting](https://tanstack.com/start/latest/docs/framework/react/guide/hosting)
guides; Nitro currently ships its Vite integration as a beta.

## Appearance and demo state

Appearance defaults to the device preference through `prefers-color-scheme`.
The rail's Appearance menu offers System, Light, and Dark. Explicit overrides
are stored in `owneverything.theme`; a small head script applies them before paint.
Each surface has one job: the rail lists the apps, Home describes them, and
the sidebar belongs to the open module (its title, description, and views).
Home has no sidebar. On module pages, sidebar visibility is stored in
`owneverything.sidebar` and defaults to collapsed on narrow screens. Storage
failures are nonfatal.

Modules may contribute an optional `icon` component and `viewLabel`; modules
without these still work. Icons use direct Phosphor imports to keep builds
small and support the repository's NodeNext type resolution.

Fictional fixtures live in each module's `src/demo-data.ts`. Search, stage
filtering, new/edit dialogs, and board/list views work in memory. Navigating
away or refreshing resets edits; no demo data is sent to a server. More sidebar
views should be added only alongside their actual implementation.

## Authenticated workspaces

The default remains a fixture preview. Configure local or company OIDC sign-in
and migrate the database to enable persistent CRM actions. See
[Authentication and workspace access](../../docs/authentication.md) for setup,
operator commands, customer permission composition, and deployment requirements.
Module components may accept an optional `ActionClient`; the host supplies it
only for authenticated workspaces. Browser input never supplies a principal.

Catalog applications such as Support (`/support`) and CRM (`/crm`) remain
registered in the composition and unlock dynamically in `/catalog` via
`workspace.app.enable` with no rebuild required (see
[the Support guide](../../docs/support.md)).

Module and Home contributions also receive an optional `Dialog` component. It
accepts native React dialog props and an `HTMLDialogElement` ref, so existing
`showModal()`, `close()`, `onCancel` and `onClose` behavior stays module-owned.
The host presents it as a right-side panel with an expansion control; children
remain mounted when the panel expands. Use `aria-busy` during writes to disable
host dismissal and retain your module's cancellation guard. A module can default
to `Dialog = "dialog"` when rendered by another host. Creation forms use this
presentation; saved records use the separate record-navigation port. See
[ADR 0029](../../docs/adr/0029-transient-panel-presentation.md).

The top bar composes optional `WebModule.search` providers through their existing
action clients. The host owns search presentation and validates returned record
references; each module owns its query and permissions. See
[Workspace search](../../docs/workspace-search.md) for limits and extension points.
