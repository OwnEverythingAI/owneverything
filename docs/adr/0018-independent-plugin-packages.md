# 0018. Independent plugin packages and prepared installations

- **Status:** Accepted
- **Date:** 2026-10-27
- **Supersedes:** ADR 0003's requirement that all plugin source live inside the customer's application repository, and ADR 0013's requirement to edit the composition root for each customer plugin. Their API, trust, and build-time composition decisions remain in force.

## Context

A customer should install a separately maintained capability without submitting
a PR to the platform or editing application imports. PRs remain an optional
review process for a plugin's source. The upgrade boundary is the versioned
plugin API, not a Git merge.

The existing host supports this boundary but workspace links conceal packaging
mistakes. A real proof must install an archive outside the platform checkout,
serve its UI, retain its data, and keep the exact archive through a host upgrade.

## Decision

1. A plugin is an npm-format tarball with an independent package name and exact
   version. It exports `serverPlugin` and typed `events` from `/server`, and
   optionally a `webModule` from `/web`. Browser exports must not import server
   code. Migrations and any required runtime files ship inside the archive.
   Platform dependencies are peers so a plugin uses the installation's runtime.
2. `plugins.json` records an ordered list of archive paths, SHA-256 checksums,
   package names and versions, plugin identities, web participation, and explicit
   role grants. Archives are retained in `vendor/` with the installation. Neither
   installing a plugin nor declaring a permission automatically grants access.
3. `pnpm plugins prepare <new-directory>` creates an isolated candidate from a
   standalone installation. It verifies archives, installs dependencies without
   lifecycle scripts, generates separate server/browser composition files,
   validates the candidate's API and migration metadata, runs type checks and
   available application tests, and builds the production app. Failure removes
   the candidate; the source deployment is unchanged. The dependency lockfile
   and archives travel with the result. No mutable package tags or remote URL
   downloads are accepted by the plugin manifest.
4. Preparation does not migrate a live database, restart a process, or deploy.
   Operators run the existing installation preflight and guarded migration
   commands with writes stopped, then switch their process/container to the
   prepared build. Database behavior tests use a disposable preview database.
   Those steps can be driven by a managed deployment service later.
5. `pnpm package:installation <directory>` packages the platform and customer
   template as a standalone source distribution with local tarball dependencies.
   `--from <installation>` retains customer source, configuration, plugin archives,
   and manifest while replacing platform dependency pins. It does not merge
   platform application source into customer code. Packages currently export
   TypeScript source consumed by the supported tsx/Vite toolchain; standalone
   compiled JavaScript SDK distribution and public registry publication remain
   separate work.
6. The proof installs one externally packed plugin on historical platform 0.1.1,
   upgrades that installation to 0.1.2, and checks its production page, actions,
   data, retry receipts, permissions and migration history. Its archive and
   generated composition remain unchanged. A deliberately incompatible API
   range must fail preparation without changing the previous deployment.

## Consequences

Installation no longer requires an application PR. Plugin authors can keep their
own repositories and release cadence. Compatible host updates retain installed
plugin packages; incompatible changes still need deliberate plugin repair.

This is build-time installation, not hot loading or an untrusted-code sandbox.
An operator must trust the installed package before preparation imports it or
builds its web contribution. Checksums identify reviewed bytes and detect
corruption; they do not authenticate publishers. Dependency lifecycle scripts
are disabled, but plugin code and application build/test scripts execute normally.

Removal and data retirement remain explicit maintenance work. No marketplace,
background update service, browser installation UI, plugin signing authority,
or automatic rollback across database migrations is introduced.
