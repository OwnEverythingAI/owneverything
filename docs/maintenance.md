# Upgrade and handoff

The same commands serve managed and self-hosted installations. Run them from
the customer's repository with its real server composition. The reference app
exposes them at the workspace root; the customer template has the same scripts.
Use absolute paths for artifacts: root scripts execute inside `apps/web`.

When [agents](agents.md) or catalog apps are enabled, stop the web process
(which runs the embedded unified worker by default) and any standalone
`pnpm worker` process before taking a recovery point. Restore includes
identities, grants, profiles, approvals, memory, and applied artifacts.
Reconfigure provider keys separately when rotating deployment encryption keys,
and review interrupted provider attempts before retrying them; lease expiry
never automatically submits another model request.

## Before an upgrade

1. Stop writes from web processes, workers and operator commands. Keep the old
   build and a tested backup. Run one maintenance job for the installation.
2. With the **installed build**, record its state:

   ```sh
   DATABASE_URL=postgres://... pnpm installation capture /secure/install-before.json
   ```

3. Bump the pinned platform dependencies, rebuild, and run customer tests against
   a disposable restored database. In the **candidate build**, check the old
   manifest against the still-unmigrated database:

   ```sh
   DATABASE_URL=postgres://... pnpm installation check /secure/install-before.json
   ```

   This is read-only. JSON output lists pending migrations, API changes and
   blocking errors; incompatibility exits nonzero. Composition failures (for
   example an unsupported plugin API range) also exit nonzero and name the cause.
4. Apply only after the check and customer tests pass:

   ```sh
   DATABASE_URL=postgres://... pnpm installation migrate /secure/install-before.json
   DATABASE_URL=postgres://... pnpm installation capture /secure/install-after.json
   ```

   `migrate` repeats the check before running SQL. Start all processes from the
   same new build. Capture never overwrites a file. A failure can leave already
   committed package migrations applied; keep writes stopped and restore the
   matching backup/build or ship a forward fix. Do not retry using a stale
   baseline or run older code over newer journals.

The manifest records host version, ordered plugins, enabled modules, role grants,
override owners, API/configuration schemas, and applied migration checksums.
Maintain `src/composition/installation.ts` (template) or
`src/server/installation.ts` (reference app) alongside the web composition;
include every module name and every typed `events` export. It is metadata, not
an alternate runtime composition or a business-data export.

A removed module/plugin, reordered existing plugins, changed grants/override
ownership, or breaking API requires an explicit customer migration plan. Do not
edit the manifest to bypass a failure. Review and test composition changes as a
separate deployment, capture that installed state, then upgrade. Previously
disabled plugins' journals remain recorded and their data is never dropped.
For the guarded commands, every migrating plugin must expose a
`migrationsFolder` pointing at its ordinary Drizzle journal/SQL folder. Legacy
low-level migration callbacks still run, but cannot pass installation preflight
until they expose this metadata. Keep applied files append-only.

## Export and restore

Install `git`, `pg_dump` and `pg_restore` on the operator machine. Use PostgreSQL
clients matching the server major version (CI uses 17), and a compatible target
server. These commands run on the source checkout; the minimal runtime image
has no source or PostgreSQL clients. Supply database credentials through the
environment. Stop writers and other maintenance jobs first.

```sh
DATABASE_URL=postgres://... pnpm backup export /secure/handoff /absolute/customer-repository
```

The source argument must be the Git root. While packages use `workspace:*`, use
the complete monorepo, including the customer template, not the template folder
alone. The directory must not already exist and must be outside that repository.
It contains:

- `installation.json`: installed composition and database migration history.
- `database.dump`: all application data, plugin tables, identities, application
  permissions, uploaded files, revisions, receipts and outbox state.
- `source/configuration/exported-revisions.json`: versioned, materialized
  history in the customer repository, including earlier schemas. This reserved
  export file is regenerated from the database snapshot.
- `source/`: tracked and non-ignored files, including uncommitted plugins and tests.
- `checksums.json`: SHA-256 inventory checked before restoration.

Review the source inventory for secrets; `.env` and `.env.*` (except examples)
are excluded, but Git-tracked credentials in other files are not detectable.
Provision auth/environment secrets and PostgreSQL roles separately. Application
ACL rows are preserved; PostgreSQL ownership and grants are not copied.
Incomplete exports have no valid checksum inventory and must not be restored.

Keep the bundle immutable. **Copy** `source/` to a separate working directory,
then install its locked dependencies and run its backup command against a newly
created empty database:

```sh
cd /absolute/copied-source
pnpm install --frozen-lockfile
# For a customized template, run from templates/customer instead.
DATABASE_URL=postgres://.../clean_database pnpm backup restore /secure/handoff
```

Restore verifies all files, rejects a nonempty database, and runs `pg_restore`
in one transaction. Build and start the exported customer composition after
restoration; verify sign-in, plugin tests and access checks. Do not point restored
workers at production integrations until the destination is ready. Database
sessions are included in the dump; rotate/revoke them as part of the handoff
when required. Configuration files are an export, not a second editable source
of truth: use the publication actions to change live configuration.

## Acceptance tests

See [contributing](../CONTRIBUTING.md#automatic-and-on-demand-checks) for on-demand acceptance checks.
