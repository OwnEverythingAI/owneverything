# 0013. Distribution and the customer repository

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

ADR 0003 promises that plugins live in the customer's repository, the platform
is a versioned dependency, and upgrading is a dependency bump plus tests. ADR
0005 adds that a deploy is a build of the customer repository. Before this
decision neither was achievable:

- The composition root (`defaultPlugins`, the role-permission map, and the
  enabled web modules) lived inside `apps/web`.
- The shell, route components, HTTP handlers, platform factory, and operator
  CLIs lived there too, so a customer could only change the composition by
  editing platform source.
- Example customer plugins sat beside platform code.
- Every package is `0.0.0` and unpublished.

A customer who wanted a plugin had to fork the repository, which is the option
ADR 0003 rejected. The first-release goal in the
[proposal](../proposal.md#10-proposed-first-release), one tested upgrade that
preserves or clearly surfaces a conflict with a customization, could not be
demonstrated.

These TanStack Start constraints were checked against the pinned versions
(`@tanstack/react-start` 1.169.4, `@tanstack/start-plugin-core` 1.171.55,
`@tanstack/router-generator` 1.167.46):

1. **File routing is mandatory.** Start's Vite plugin always runs the router
   generator over the application's `routesDirectory` (or a
   `virtualRouteConfig` whose entries are files). The router options have no
   switch that turns generation off. Start builds the browser route tree and
   the server-route manifest from what the generator crawls, and it drops
   server-only routes from the browser tree. A route tree built in code and
   passed to `createRouter` therefore cannot replace generation in a Start
   app.
2. **Route files must declare their own route.** The generator only counts
   `export const Route = createFileRoute('/path')(options)` written in the
   file itself. `export { Route } from 'pkg'` is reported as "does not export
   a Route" and left out of the tree. A route counts as server-only only when
   its options are an inline object literal with a `server` key, and only a
   server-only route stays out of the browser bundle.
3. **The generator writes into route files.** It rewrites route IDs and
   imports in place, and it fills in empty files. Pointing it at files inside
   an installed package would modify `node_modules`, and under pnpm that
   means the shared content-addressed store.
4. **Entries resolve from the app.** `router.entry`, `server.entry`, and
   `start.entry` resolve relative to the application's `srcDirectory`. A
   custom `src/server.ts` can wrap Start's handler with
   `createServerEntry({ fetch })`.
5. **Dependencies can contain server functions.** Start treats any dependency
   with a `@tanstack/react-start` peer dependency as a framework package. It
   excludes that package from browser dependency pre-bundling, marks it
   `ssr.noExternal`, and so runs the server-function compiler over it. A host
   package can therefore ship `createServerFn` code.

## Options considered

1. **The customer forks this repository.** No new packaging work. Upgrades
   become merges, and conflicts grow with every customization. ADR 0003
   already rejected this. It remains the documented escape hatch.
2. **A thin TanStack Start app plus a host package.** The customer repository
   is a small Start app. Each route file is a one-line binding to options the
   host package exports, for example
   `createFileRoute('/$module')(moduleRoute)`, and the customer keeps a
   composition root. This works within constraints 1 to 5. The cost is about a
   dozen fixed framework files in every customer repository, which the host
   package's release notes must keep stable.
3. **A code-based route tree exported by the host**, as ADR 0005 anticipated
   ("route trees are ordinary values"). Start does not allow it (constraint 1).
   Mounting the host's route files through `virtualRouteConfig` or `physical()`
   would let the generator write into the installed package (constraint 3).
   It would also tie paths to the package manager's `node_modules` layout.
4. **A `createApp`/`defineHost` factory that owns the whole app.** For example,
   a Vite plugin that points Start's `srcDirectory` at the installed package
   and injects the customer composition through an alias. This has the same
   write-back and layout problems as option 3, plus hidden configuration that
   is hard to debug and that Start does not document.

## Decision

Option 2. A new package, `@owneverything/host` (`packages/host`), contains the
shell, route options, server handlers, platform factory, and operator CLIs. A
customer repository is a thin Start app with typed composition and its own
plugins; `templates/customer/` is the reference, and `apps/web` consumes the
host the same way.

- **One composition contract, split at the browser boundary.**
  `defineWebHost({ modules })` (`@owneverything/host/web`) and
  `defineServerHost({ plugins, rolePermissions })`
  (`@owneverything/host/server`) are two halves of one contract. They are
  separate because a single object would pull server plugins into the
  browser bundle. The web half reaches host components through router
  context. The server half is recorded by `createServerEntry(serverHost)` in
  the customer's `src/server.ts` before any request is handled. The CLIs and
  tests receive it directly.
- **The customer repository owns the composition root:** the ordered plugin
  list, the ordered web modules, and the role-permission map. The host exports
  only `corePlugins` (team and workspace, which ADR 0014 requires first) and
  never chooses modules; `pnpm check:boundaries` forbids `packages/host` from
  importing `modules/*`. Neither platform packages nor modules may import
  `apps/*` or `templates/*`.
- **Fixed framework files** in a customer repository: `vite.config.ts`,
  `src/router.tsx`, `src/server.ts`, ten route files under `src/routes/`, the
  generated `src/routeTree.gen.ts`, and three operator scripts. Their content
  is a binding, not logic. A host release that changes them must say so in its
  release notes.
- **Versions.** The host declares TanStack Start, TanStack Router, and React
  as exact peer dependencies, so a mismatched framework version produces a
  package-manager warning instead of an obscure build failure. For now the
  template uses `workspace:*`. Once packages are published, the same entries
  become exact pinned versions (for example `"@owneverything/host": "0.4.0"`)
  committed with the lockfile. All `@owneverything/*` packages move together
  as one platform release.

## Consequences

**Upgrading** follows the [plugin upgrade checklist](../plugins.md#upgrade-checklist):

1. Bump every `@owneverything/*` dependency to the new platform release, plus
   any framework peer versions that changed.
2. Rebuild, which regenerates `routeTree.gen.ts`, and run the customer's
   contract tests. An incompatible `apiVersion`, a renamed override target, or
   a changed action contract fails composition or the tests, which surfaces
   the conflict instead of discarding the customization.
3. Run the migration job (`pnpm actions migrate`) once, with writes stopped.
4. Deploy the build.

No customer source merge is involved unless a release changes the fixed
framework files.

**Managed hosts** follow [proposal §7.1](../proposal.md#71-hosted-customization-and-customer-ownership).
A managed installation keeps exactly this repository shape as the exported
source: the pinned dependency manifest and lockfile, the composition root, the
customer plugins and tests, and the fixed framework files. A managed operator
builds that repository unchanged. Materializing a repository from retained
sources and configuration revisions means writing these files from the
installation manifest. Because the framework files are fixed per host release,
the manifest needs to store only the platform version, composition, plugins,
and configuration. Repository synchronization and conflict handling still need
their own design, as §7.1 says.

**Costs.** Host route options are passed by identifier, so TanStack's
automatic per-route code splitting does not apply to them. At this size the
measured browser JavaScript was unchanged: about 620 KB as one chunk, against
about the same total split across six chunks before. Host components read
route context with `useRouteContext({ from: '__root__' })` instead of a
file-bound `Route` object. The CLIs and integration tests import
`@owneverything/host/server`, which has no TanStack Start imports; only
`@owneverything/host/server-entry` does.

**Deferred.** npm publishing (no registry or organization has been chosen),
built JavaScript and type declarations for the packages (they currently export
TypeScript source, which only works inside this workspace), a scaffolding
command that creates a customer repository, and nested or plugin-contributed
routes beyond the single `/$module` page.
