# Install independent plugin packages

A plugin can have its own repository and releases. Installing it does not
require a PR to the platform or manual imports in the application. An operator
prepares a build from pinned archives, checks the database upgrade, then deploys
it. The same artifact works for managed and self-hosted installations.

## Create a standalone installation

From a platform release checkout, with Node 22.x (22.18 or newer) or Node 24+,
and pnpm 10 installed:

```sh
pnpm install --frozen-lockfile
pnpm package:installation /absolute/path/to/installation-source
cd /absolute/path/to/installation-source
pnpm install --ignore-scripts
```

The directory contains the thin customer application, `plugins.json`, platform
archives in `vendor/`, and local dependency overrides. It requires no workspace
links or private registry. The first install resolves public third-party packages;
retain the resulting `pnpm-lock.yaml` for subsequent frozen installs. The current
packages ship TypeScript source for tsx and Vite, not a plain-JavaScript SDK.

## Package a plugin

Build and test the plugin in its own repository, then run `pnpm pack`. Its
`package.json` declares an independent name/version, includes migrations and
runtime files, and exposes separate entry points:

```json
{
  "name": "@example/customer-notes",
  "version": "1.0.0",
  "type": "module",
  "files": ["dist", "drizzle"],
  "exports": {
    "./server": "./dist/server.js",
    "./web": "./dist/web.js"
  },
  "peerDependencies": {
    "@owneverything/core": "^0.5.0",
    "@owneverything/contracts": "^0.5.0",
    "react": "19.3.1"
  }
}
```

`/server` exports `serverPlugin: ServerPlugin` and `events: EventDefinition[]`
(an empty array if it publishes no events). `/web` is optional and exports
`webModule: WebModule`. Supply TypeScript declarations for JavaScript exports.
Use the existing [plugin API](plugins.md) for actions, overrides, attributes and
subscriptions. Keep the plugin's literal `apiVersion` range independent of its
package version. Resolve migration folders relative to the package's own
`import.meta.url`; publish append-only SQL and its Drizzle journal.

Do not bundle a second platform runtime or put platform packages in
`dependencies`; use peer dependencies. Import only core/contracts, not another
module's implementation. A web entry must not import its server entry or secrets.
The [acceptance fixture](../tests/plugin-packages/fixture/) is a complete small
example with a page, actions, outbox publication and owned migrations.

## Install from the manifest

Copy the reviewed archive to `vendor/customer-notes.tgz`. Compute its SHA-256
with `shasum -a 256 vendor/customer-notes.tgz` (or `sha256sum` on Linux), then
add it to `plugins.json`:

```json
{
  "formatVersion": 1,
  "plugins": [
    {
      "package": "@example/customer-notes",
      "name": "customer-notes",
      "version": "1.0.0",
      "archive": "vendor/customer-notes.tgz",
      "sha256": "REPLACE_WITH_THE_ARCHIVE_SHA256",
      "web": true,
      "grants": {
        "owner": ["customer-notes:read", "customer-notes:write"],
        "editor": [],
        "viewer": ["customer-notes:read"]
      }
    }
  ]
}
```

Entries run in order after the installation's built-in and source-local plugins.
`name` is the plugin manifest identity, while `package` is the npm package name.
Grants default to empty. Grant only permissions declared by that plugin and
needed by the indicated role. Service-only permissions belong to explicit
service principals, not user roles.

```sh
pnpm plugins prepare /absolute/path/to/candidate
```

The candidate directory must be new and outside the source installation. The
command verifies package identity and checksum, generates imports and grants,
installs with strict peer checks and lifecycle scripts disabled, checks API
compatibility and migration files, runs type checking and application tests,
and builds the production app. It excludes local `.env` files, `.git`, dependency
folders and build outputs. It does not alter or restart the source installation.
Do not hand-edit `src/composition/plugins.server.ts` or `plugins.web.ts`.

Preparation has no `DATABASE_URL`, so database tests that require it skip. Before
deployment, run the candidate's tests and customized workflow against a
disposable database or restored preview, with that database explicitly supplied.
Plugins are trusted code; preparation executes them. It is not a sandbox.

For an existing database, capture its installation manifest **with the installed
build**, stop web/worker writes, then run `pnpm installation check` and
`pnpm installation migrate` **with the candidate build** as described in the
[maintenance runbook](maintenance.md). Supply credentials separately and start
the candidate with `pnpm start` under your process supervisor. Verify health and
the customized workflow before accepting traffic. For a new empty installation,
follow the [authentication setup](authentication.md) to migrate and create its
first owner. Never migrate during a build.

## Upgrade the platform without changing the plugin

From the new platform release checkout:

```sh
pnpm package:installation /absolute/path/to/upgrade-source --from /absolute/path/to/current-installation
cd /absolute/path/to/upgrade-source
pnpm install --ignore-scripts
pnpm plugins prepare /absolute/path/to/upgrade-candidate
```

This copies the existing customer application and plugin archives, updates the
platform dependency pins, and keeps the plugin manifest intact. Preparation
rebuilds against the new API and retains exact plugin versions. Run the existing
database preflight/migration and preview checks before switching deployments.
An incompatible plugin blocks the candidate; it is never silently disabled or
upgraded. Updates to a plugin are a separate manifest/archive change.

Keep archives, source, manifests and the lockfile in the installation's backup
or version control. Source PRs are useful for review but are not the installation
mechanism. Export includes the retained archives, so custom code does not depend
on its original registry staying available. Removing a manifest entry does not
delete data; the upgrade preflight blocks unintended plugin removal. Retirement
and schema cleanup need an explicit maintenance plan.

## Verification

```sh
DATABASE_URL=postgres://.../owneverything_test pnpm test:plugin-packages
```

Run this from the platform repository. It requires PostgreSQL clients and create-
database access on a disposable server. It packages a plugin outside the checkout,
deletes its authoring source, installs and serves its page on platform 0.1.1,
then upgrades the same installation to 0.1.2. It verifies the unchanged archive,
server/browser separation, persisted records, retry receipts, organization
isolation, permissions and migration history. An incompatible package is rejected
without touching either successful deployment. The historical build predates the
installer command, so the current installer bootstraps it; compatibility checks
still execute against each candidate's own platform packages.
