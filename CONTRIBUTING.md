# Contributing

Thanks for your interest. The project is early; the most useful contributions
right now are review of the ADRs in `docs/adr/` and issues describing real
cross-tool workflows you would want to own.

## Ground rules

- Read the ADRs before proposing architectural changes. Propose a new ADR
  rather than arguing in a PR.
- `pnpm check` must pass (types, module boundaries, and tests). GitHub Actions
  runs these checks on the minimum Node 22.18.0 and current Node 24 with
  Postgres 17, including the outbox integration tests. For local integration
  tests, set `DATABASE_URL` to a
  disposable test database; the test setup resets the outbox and migration schema.
  Write new integration tests with `@owneverything/testing` (`packages/testing`)
  rather than setting up platforms, members and principals by hand.
- Sign off your commits (`git commit -s`). We use the Developer Certificate of
  Origin rather than a CLA.
- Code is licensed under Apache 2.0. By contributing you agree your
  contribution is licensed the same way, including its patent grant.

## Automatic and on-demand checks

Pushes to `main` and pull requests run `pnpm check` with Postgres on Node 22.18.0
and Node 24, build the production app and customer template, and build/smoke-test
the container images. The longer upgrade, export/restore, plugin-installation,
agent-recovery, Hero Loop, and Chromium acceptance tests run only on demand.

Use **Actions → Extended acceptance → Run workflow** and select the branch, or:

```sh
gh workflow run acceptance.yml --ref main
# Replace main with a pushed branch to check a candidate.
gh run list --workflow acceptance.yml --limit 5
gh run watch <run-id> --exit-status
```

The manual workflow uses Node 24 and a disposable Postgres 17 database. It also
runs `pnpm check` and both builds, so it can validate the selected revision on its
own. It does not run automatically on PRs, pushes, or release tags. Existing
local `pnpm test:*` commands remain available for focused checks.

### Operating loop proof

`pnpm test:operating-loop` drives the [v0.5 Hero Loop](docs/v1-operating-loop.md#acceptance-proof)
end to end against the unmodified production build (`apps/web/.output/server/index.mjs`)
with embedded workers enabled (`OWNEVERYTHING_EMBEDDED_WORKER=1`) and two disposable
PostgreSQL 17 databases:

1. Verifies starter defaults (`projects`, `documents`, `memory`, `agents` enabled;
   disabled catalog routes return `404` and actions return `403`).
2. Enables `crm`, `support`, and `inbox` at runtime via `/catalog` (`workspace.app.enable`)
   without rebuilding.
3. Validates a local OpenAI-compatible connection and instantiates agents from
   Role Templates (`support-triager` on `builtin`, plus a signed `webhook` observer)
   with USD budget caps, rate limits, and tiered autonomy policies.
4. Triggers an event wakeup (`support.ticket.created`) and verifies role-/app-scoped
   `POST /api/mcp` tool filtering (`oe_run_` / `oe_agent_`).
5. Exercises Hermes Shared Business Memory (`memory.entry.search`, `.create`,
   `.update`) with agent provenance and revision history.
6. Executes autonomous `internal_write` actions with partial-patch `.update`
   preservation across CRM, Support, Projects, and Inbox drafts.
7. Confirms `external_effect` (`inbox.reply.approve`) pauses non-blockingly in the
   Approvals Inbox (`pending_approval`) while the agent turn completes.
8. Approves the request as workspace owner (`workspace.approval.approve`) and verifies
   atomic execution.
9. Verifies full actor/`runId` attribution in Audit and zero plaintext secrets across
   tables, responses, and logs.
10. Exports and restores via `pnpm backup export` / `pnpm backup restore` and confirms
    continuity plus live MCP tool revocation when disabling an app.

Every external interface (local OpenAI-compatible LLM endpoint and local webhook
receiver) runs on `127.0.0.1` with per-run generated secrets and an isolated `TMPDIR`.
It needs `psql`, `pg_dump`, and `pg_restore` matching the server:

```sh
OWNEVERYTHING_PG_PORT=<free port> docker compose -p owneverything-<checkout> -f deploy/docker-compose.yml up -d --wait postgres
DATABASE_URL=postgres://owneverything:owneverything@localhost:<port>/owneverything_test pnpm test:operating-loop
```

It prints one `PASS` line per step with timings, then a summary, and exits nonzero
on any failure. Set `OPERATING_LOOP_SKIP_BUILD=1` to reuse an existing `pnpm build`,
and `KEEP_OPERATING_LOOP_PROOF=1` to retain the temporary proof directory for
inspection.

## Changing the plugin API

[`docs/api/plugin-api.json`](docs/api/plugin-api.json) records the plugin API
surface of the default composition. `pnpm api:snapshot` regenerates it without
a database; never edit it by hand. A test in `pnpm test`
(`apps/web/src/api-surface/`) fails whenever the surface differs from the
committed file, lists what changed, and classifies each change. The generator
and classifier live in `@owneverything/host/cli` (`runApiSnapshotCli`), so a
customer repository can snapshot its own composition and run
`pnpm api:snapshot check` after an upgrade (see `templates/customer/README.md`).
A new module with `defineEvent` events must also be added to `contractEvents`
in `apps/web/src/server/events.ts`, which the snapshot and the Automations
module share.

The snapshot treats as contract: `PLUGIN_API_VERSION`; each installed
manifest's name, entities, permissions, publishes, subscribes and actions;
each action's permission, mutation flag, `agentInvocable` flag (recorded only
when true) and input and output JSON Schemas;
attribute definitions; configuration schema versions and JSON Schemas; and the payload schemas of events declared with
`defineEvent` (each module lists them in an `events` export from its
`index.ts`). Manifest versions and descriptions, action descriptions, which
plugin overrides an action, the host role map and the order of
`defaultPlugins` are not contract and are left out.

- **Additive** (something new appears, an input accepts more, or an output
  promises more: a new action, permission, event or optional input field): run
  `pnpm api:snapshot` and commit the result. No version bump is needed.
- **Breaking** (anything removed or renamed, a permission or mutation flag
  changed, an input field added as required or removed, an output field
  removed or made optional, a type, enum, limit, pattern or default changed in
  a way existing callers can notice): bump `PLUGIN_API_VERSION` across the
  breaking boundary (the minor version before 1.0), write a new ADR with an
  "Upgrade contract" section (see ADR 0014), then run `pnpm api:snapshot`.
  The test refuses a breaking change while the version is unchanged.

The classifier is best effort and conservative. If it misreads a change, say
so in the pull request rather than working around it.

## Releases

Releases are cut from `main` only. A maintainer:

1. Moves the `Unreleased` entries in [`CHANGELOG.md`](CHANGELOG.md) under a new
   version heading and sets that version in every workspace `package.json`
   (all packages share one version).
2. Merges that change to `main`, then pushes an annotated tag on the merged
   commit: `git tag -a v0.2.0 -m "v0.2.0"` and `git push origin v0.2.0`.

The [release workflow](.github/workflows/release.yml) refuses a tag that is not
on `main` or does not match `package.json`. It runs `pnpm check` and
`pnpm build`, publishes `ghcr.io/<owner>/<repo>:vX.Y.Z` (web) and
`:vX.Y.Z-tools` (migrations, operator CLI, worker) plus immutable `:sha-…`
tags, and creates a GitHub release with generated notes. There is no `latest`
tag; installations pin an exact version.

The same workflow's `publish-npm` job publishes every package under
`packages/` and `modules/` to the public npm registry under the
`owneverything` organization ([ADR 0038](docs/adr/0038-publish-source-packages-to-npm.md)).
On every tag it runs `pnpm test:package-tarballs`, which packs each package and
checks that its tarball contains every `exports` target, every file its source
imports, its Drizzle migrations and the license files, and then
`pnpm publish:dry-run`. The real `pnpm -r publish` runs only when the
repository variable `NPM_PUBLISH` is `true` and the `NPM_TOKEN` secret holds an
npm automation token; until the organization and token exist, the job stops
after the dry run. Packages already published at that version are skipped, and a
published version can never be replaced, so fix a bad release with a new patch
version. Run both commands locally before tagging if you changed any package's
`exports`, `files` or migrations.

Before 1.0, the **platform version** means:

- **Minor** (`0.5.0` → `0.6.0`): may include new migrations, configuration
  changes or incompatible behaviour. Read the changelog and follow the upgrade
  procedure in [`deploy/README.md`](deploy/README.md).
- **Patch** (`0.5.0` → `0.5.1`): fixes only, no new migrations or configuration.

The **plugin API version** is separate. `PLUGIN_API_VERSION` in
`packages/contracts` changes only when the contract plugins compile against
changes, and plugins declare a compatible `apiVersion` range for it. A platform
release may leave it unchanged, and changing it does not by itself require a
particular platform bump. Module manifest versions are also independent.
