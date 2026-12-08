# Managed-agent recovery acceptance proof

Run against a disposable PostgreSQL server with `CREATE DATABASE` access:

```sh
DATABASE_URL=postgres://.../owneverything_test pnpm test:agent-management
```

Install `git`, `psql`, `pg_dump`, and `pg_restore`; PostgreSQL clients must match
the server major version. The manual **Extended acceptance** workflow runs this
on Node 24 with PostgreSQL 17 using the
same client adapter as the maintenance proof. The selected database is never
cleared: the runner creates and removes two randomly named test databases.

The proof uses the actual `runBackupCli` export and restore entry point, including
its complete database snapshot, source inventory, migration manifest, checksum
verification, and empty-target checks. It seeds an encrypted provider connection,
versioned budget, private document spaces, managed agent profiles/grants, a completed
agent run with created artifacts, and an old uncertain attempt. Before restored workers
write anything, it compares every application and migration table, column,
constraint, and index with the source snapshot. It then checks private-access
denials, an original trigger receipt replay, missing/wrong deployment keys,
correct-key revalidation, and absence of automatic inference resubmission.
Finally, explicit owner reconciliation and a fresh run produce a new completed
artifact in a separate process on the restored database. The deterministic
provider makes no network requests or paid calls.

Both processes use the current checkout's composition and dependencies. This
proof verifies the supported backup path and restored agent behavior; rebuilding
from relocated exported source, historical release upgrades, browser sign-in,
and real vendor credentials are covered separately or remain manual checks.
Deployment secrets are supplied through the environment and are not recoverable
from the backup alone. All source/target processes are quiescent during export.

Temporary artifacts are removed by default. Set `KEEP_AGENT_MANAGEMENT_PROOF=1`
to retain the archive and comparison state for inspection; treat those files as
sensitive application data. No real credentials are needed.
