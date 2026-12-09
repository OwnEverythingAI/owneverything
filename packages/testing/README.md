# @owneverything/testing

A small harness for plugin contract tests and platform integration tests
([ADR 0003](../../docs/adr/0003-plugins-are-the-customization-contract.md)).
It builds the real platform runtime from an explicit plugin list, so a test
exercises the same composition, permissions, retry keys and outbox as
production.

It returns plain helpers and imports no test runner. It uses
`node:assert` for `expectActionError`, which works under any runner. It is
server-only: it imports `@owneverything/host/server`, never browser code.
Production code must not import it; `pnpm check:boundaries` allows it only in
test files under `modules/`, `packages/core`, `packages/contracts` and
`packages/host`, and forbids the harness from importing modules.

## Example

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { CompanyRecord } from "@owneverything/contracts";
import {
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { plugins, rolePermissions } from "../composition/server.ts";

test("viewers cannot create companies", skipWithoutDatabase(), async () => {
  const { platform, organizationId, close } = await createTestPlatform({ plugins });
  try {
    const editor = await createMember(platform, organizationId, "editor", { rolePermissions });
    const viewer = await createMember(platform, organizationId, "viewer", { rolePermissions });
    CompanyRecord.parse(
      await call(platform, editor.principal)("crm.company.create", { name: "Example" }),
    );
    await expectActionError(
      call(platform, viewer.principal)("crm.company.create", { name: "Denied" }),
      "FORBIDDEN",
    );
  } finally {
    await close();
  }
});
```

## API

- `createTestPlatform({ plugins, databaseUrl?, migrate?, organizationId?, outbox? })`
  returns `{ platform, organizationId, close() }`. It uses `DATABASE_URL`
  unless `databaseUrl` is given, and a fresh random workspace ID unless
  `organizationId` is given (pass it to reopen a workspace with a different
  plugin list). Tests isolate from each other by workspace on one shared
  database. Migrations run unless `migrate: false`; they are idempotent, and
  the harness runs them once per process for each database and plugin list.
  `close()` stops the outbox worker and closes the pool.
- `composePlatform(plugins)` installs the plugins without connecting. Use it
  for composition checks that need no database: an incompatible `apiVersion`,
  an undeclared action or permission, a missing override target, or two
  overrides for one action all throw here.
- `createMember(platform, organizationId, role, { name?, rolePermissions? })`
  inserts a `user` row and a workspace membership with `setMembership`, and
  returns `{ userId, principal }`. The principal carries the role's
  permissions from `rolePermissions`, or from `defaultRolePermissions` over
  the installed manifests when none is given. Pass your composition's map to
  test the real one.
- `defaultRolePermissions(manifests)`: owners get every non-service permission,
  editors the same without `team:manage`, `configuration:publish` or `agents:manage`,
  viewers the `*:read` permissions plus `calendar:feed` (`VIEWER_SELF_PERMISSIONS`, which manages only their own subscription links). `SERVICE_ONLY_PERMISSIONS`
  (`team:accept`, `onboarding:run`, `messaging:automate`, `agents:run`, `memory:capture`, `ops:ingest`, `github:ingest`, `calendar:serve`)
  go to no human role; they belong to service principals.
- `servicePrincipal(organizationId, permissions, id = "test-service")` and
  `agentPrincipal(organizationId, permissions, id = "test-agent", runId?)`.
- `call(platform, principal)` returns `(action, input, key?) =>
  platform.runtime.execute(...)`, with a fresh retry key unless one is given.
  Reuse a key to test retries.
- `expectActionError(promise, code, messagePattern?)` asserts the promise
  rejects with an `ActionError` of that code and returns it. Input that fails
  a schema rejects with a validation error instead; use `assert.rejects` for
  that.
- `drainEvents(platform)` delivers pending outbox events now, so subscribers
  run before the next assertion. `inspectEvents(platform)` returns pending
  and failed counts and recent dead-lettered events.
- `skipWithoutDatabase()` returns the `{ skip }` test option: database tests
  skip when `DATABASE_URL` is unset.
- `assertDisposableDatabase(url)` is the guard described below.
- `@owneverything/testing/css` is a preload, not an import. A module's web
  entry imports its stylesheet, which a bundler handles and plain Node does
  not. A Node test that imports a web entry loads stylesheets as empty modules
  with `node --import tsx --import @owneverything/testing/css --test`.

## Disposable databases only

Integration tests write rows, and some platform tests clear shared tables such
as the outbox. `createTestPlatform` therefore refuses a database whose name
does not contain `test` or `disposable` (for example `owneverything_test`),
unless `OWNEVERYTHING_ALLOW_TEST_DATABASE=1` is set. Set that variable only
for a database you are certain is disposable. The local Compose Postgres
creates `owneverything_test` on first initialisation (see
[`deploy/README.md`](../../deploy/README.md#development-use)):

```sh
docker compose -f deploy/docker-compose.yml up -d --wait postgres
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test
```

With several checkouts or worktrees, give each its own Compose project and
port so they do not share a database; see
[Development use](../../deploy/README.md#development-use).
