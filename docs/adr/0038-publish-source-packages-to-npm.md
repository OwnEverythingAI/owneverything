# 0038. Publish platform source packages to the public npm registry

- **Status:** Accepted; publishing is gated until the npm organization and token exist.
- **Date:** 2026-10-31
- **Extends:** ADR 0013, which deferred npm publishing because no registry or
  organization had been chosen, and ADR 0018, which left public registry
  publication as separate work. Their package model is unchanged.

## Context

A customer repository (ADR 0013) depends on `@owneverything/*` packages. Today
those resolve with `workspace:*` inside this monorepo, or from tarballs that
`pnpm package:installation` writes into `vendor/`. An installation repository
that lives on its own should pin a version from a registry, so that upgrading
is a dependency bump and a lockfile change.

Every package exports TypeScript source. The supported consumers, tsx for the
operator scripts and tests and Vite for the web build, compile it. Drizzle
migrations ship as files that each package locates with `import.meta.url`.

## Options considered

1. **GitHub Packages.** Its npm registry requires the package scope to equal
   the repository owner, so `@owneverything/*` cannot be published there
   without renaming every package. It also requires authentication to install.
2. **The public npm registry under an `owneverything` organization.** Free for
   public packages, installable without credentials, and the scope matches the
   existing package names.
3. **Keep vendored tarballs only.** No registry account, but every installation
   carries the platform's archives and upgrades copy files instead of bumping
   versions.

## Decision

Option 2. Every package under `packages/` and `modules/` is publishable to
npmjs.com with `publishConfig.access: "public"`, the Apache 2.0 `LICENSE` and
`NOTICE`, a README and repository metadata. `apps/*`, `templates/*`,
`examples/*` and `deploy/` stay private. All packages keep sharing one version
and are published together from a release tag.

- **Source packages.** Packages keep shipping TypeScript source. A compile step,
  JavaScript output and type declarations remain deferred.
- **Tarball contents are tested.** `pnpm test:package-tarballs` packs every
  publishable package with `pnpm pack` and fails when a tarball is missing an
  `exports` target, a file a shipped module imports, a Drizzle journal or one
  of its migrations, or the license files, or when it ships a test file or an
  unresolved `workspace:` range. CI runs it on every change.
- **Publishing is gated.** The release workflow's `publish-npm` job always runs
  the tarball test and a publish dry run. It publishes only when the repository
  variable `NPM_PUBLISH` is `true`, and fails if the `NPM_TOKEN` secret is then
  missing.
- **Pinning.** Installation repositories replace `workspace:*` with the exact
  platform version, for example `"@owneverything/host": "0.1.2"`, and commit the
  lockfile, as ADR 0013 already required.

## Consequences

An installation repository can live outside this monorepo and upgrade by
changing one version. Vendored tarballs remain supported for offline and
pre-release installations through `pnpm package:installation`.

Because the packages ship source, consumers must use a toolchain that compiles
TypeScript inside `node_modules` (tsx and Vite do; Node's built-in type
stripping refuses `node_modules`). This is the same constraint ADR 0018 records.

The repository owner must create the `owneverything` npm organization, add an
automation token as `NPM_TOKEN`, and set `NPM_PUBLISH` before the first
publish. A published version cannot be replaced, so a broken release is fixed
with a new patch version, not a republish.
