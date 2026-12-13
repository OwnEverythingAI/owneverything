# Deploying OwnEverything

This directory holds everything needed to run OwnEverything from a release image
or from this checkout:

| File                 | Purpose                                                                     |
| -------------------- | --------------------------------------------------------------------------- |
| `Dockerfile`         | Multi-stage image build. Build context is the repository root.              |
| `docker-compose.yml` | 2-container self-hosted stack (`app` + `postgres`), and `postgres` for development. |
| `.env.example`       | Every setting the Compose stack reads, with comments. Copy to `deploy/.env`. |

Managed hosting and self-hosting run the same image, migrations and procedure
(ADR 0007, ADR 0008). This guide uses Docker Compose on one host with two
containers (`app` and `postgres`).

## Images

Each release publishes two images, built from the same commit and lockfile:

| Tag                                  | Target    | Contains                                                         |
| ------------------------------------ | --------- | ---------------------------------------------------------------- |
| `ghcr.io/<owner>/<repo>:vX.Y.Z`       | `runtime` | Node 22, the bundled server output (`.output/`), bundled boot migrations (`migrate.mjs`), and SQL migrations (`/app/migrations`). Runs `node entrypoint.mjs` as the `node` user. |
| `ghcr.io/<owner>/<repo>:vX.Y.Z-tools` | `tools`   | Workspace source, all dependencies and pnpm. Runs `pnpm auth …`, `pnpm crm …`, `pnpm mcp`, and `pnpm worker` as the `node` user. |

Immutable `:sha-<commit>` and `:sha-<commit>-tools` tags are published too.
There is no `latest` tag: pin an exact version. Releases of this repository
publish to `ghcr.io/owneverythingai/owneverything`; a fork publishes under
its own name.

**How `runtime` and `tools` work together.** The `runtime` image runs boot
migrations under a PostgreSQL advisory lock before starting the Nitro server
(and embedded unified worker), so a standard self-hosted installation needs only
`app` and `postgres` containers. The `tools` target keeps the full workspace
source and `tsx` CLI tools so optional standalone workers (`pnpm worker`) or
one-off operator commands (`pnpm auth`, `pnpm crm`, `pnpm mcp`) run with the
same code and lockfile. Always pin both tags to the same version.

The runtime image honours `PORT` (default `3000`) and `HOST` (default
`0.0.0.0`), runs boot migrations unless `OWNEVERYTHING_SKIP_MIGRATIONS=1` is
set (or `DATABASE_URL` is unset for demo mode), and has a `HEALTHCHECK` against
`/api/health`. Build locally with:

```sh
docker build -f deploy/Dockerfile -t owneverything:local .
docker build -f deploy/Dockerfile --target tools -t owneverything:local-tools .
```

## Health endpoint

`GET /api/health` needs no authentication, is never cached
(`Cache-Control: no-store`), and returns only:

| Situation                                   | Status | Body                                                    |
| ------------------------------------------- | ------ | ------------------------------------------------------- |
| No authentication configured (demo)         | 200    | `{"status":"ok","mode":"demo"}`                         |
| Configured and `select 1` succeeds          | 200    | `{"status":"ok","mode":"local","database":"ok"}`        |
| Configured and the database is unreachable  | 503    | `{"status":"unavailable","mode":"local","database":"unavailable"}` |
| Partial or invalid authentication settings  | 503    | `{"status":"unavailable","mode":"misconfigured"}`       |

`mode` is `local`, `oidc` or `both` when configured. The database check times
out after two seconds. Use it for load balancer and orchestrator readiness. In
authenticated mode the embedded unified worker starts on the first workspace
request (such as the container `HEALTHCHECK`), so outbox delivery, scheduled
jobs, and enabled-app background loops start promptly after boot.

## First install

Requirements: Docker with Compose v2.24 or newer, a host with outbound access to
`ghcr.io`, and an HTTPS reverse proxy you control. Run every command from the
repository root (or from any directory holding a copy of `deploy/`).

1. **Configure.** Copy the example and fill in every uncommented value:

   ```sh
   cp deploy/.env.example deploy/.env
   chmod 600 deploy/.env
   ```

   Set `OWNEVERYTHING_IMAGE` and `OWNEVERYTHING_TOOLS_IMAGE` to the same release
   tag, a strong `OWNEVERYTHING_PG_PASSWORD`, `OWNEVERYTHING_PUBLIC_URL` (the
   HTTPS origin users visit), a 32+ character `OWNEVERYTHING_AUTH_SECRET`
   (`openssl rand -base64 48`), and `OWNEVERYTHING_ORGANIZATION_ID`. For company
   sign-in, set the OIDC values and `OWNEVERYTHING_AUTH_MODE` as described in
   [authentication](../docs/authentication.md). Leave the image lines unset to
   build from this checkout instead. `app` fails closed on startup if
   `OWNEVERYTHING_AUTH_SECRET` is missing or shorter than 32 characters. If
   `OWNEVERYTHING_PG_PASSWORD` is empty, the development password
   `owneverything` is used; do not do that outside a throwaway environment.

2. **Start the 2-container stack.**

   ```sh
   docker compose -f deploy/docker-compose.yml pull
   docker compose -f deploy/docker-compose.yml up -d --no-build
   ```

   To build from this checkout instead of pulling a release, leave the image
   lines unset and run `docker compose -f deploy/docker-compose.yml up -d --build`.

   Compose starts `postgres` and `app`. `app` waits for Postgres to be healthy,
   validates authentication configuration, runs core and plugin migrations under
   an advisory lock, and starts the web server with the unified embedded worker
   enabled (`OWNEVERYTHING_EMBEDDED_WORKER=1`). Check it:

   ```sh
   docker compose -f deploy/docker-compose.yml ps
   docker compose -f deploy/docker-compose.yml logs app
   curl -s http://127.0.0.1:3000/api/health
   ```

3. **Create the first owner in your browser.** For `local` or `both` sign-in,
   open the configured public URL. A fresh workspace shows a setup form. Read
   the one-time setup code from the app logs:

   ```sh
   docker compose -f deploy/docker-compose.yml logs app
   ```

   Enter that code, your name, email and a password of at least 12 characters.
   The form creates your owner account and then takes you to normal sign-in.
   Setup closes permanently when the account is created; restarts and removing
   members do not reopen it. Existing workspaces continue to show sign-in.
   Treat the code and startup logs as credentials until setup completes.

   OIDC-only installations keep operator provisioning: create/bind the company
   identity and grant its membership through the [authentication CLI](../docs/authentication.md).
   The CLI also remains available for recovery. Further teammates can be invited
   from the Team page; see [team access](../docs/team-access.md).

4. **Expose it.** Point the HTTPS reverse proxy at `127.0.0.1:3000` (change
   `OWNEVERYTHING_APP_BIND`/`OWNEVERYTHING_APP_PORT` if needed). Follow the
   [deployment boundary](../docs/authentication.md#deployment-boundary): replace
   `X-Real-IP`, allow 7 MiB bodies on `/api/document-files`, and never cache
   authenticated responses.

## Deploy to Render (Blueprint)

The repository root includes [`render.yaml`](../render.yaml) to provision a
managed PostgreSQL 17 database and the OwnEverything Docker web service (with
boot migrations and the embedded unified worker enabled):

1. In Render, choose **New + → Blueprint** and connect this repository.
2. Fill the two prompted environment variables:
   - `OWNEVERYTHING_PUBLIC_URL`: the exact HTTPS origin of the service (for
     example `https://owneverything.onrender.com`, no trailing slash).
   - `OWNEVERYTHING_AGENT_ENCRYPTION_KEY`: 32 base64-encoded random bytes
     generated with `openssl rand -base64 32`.
3. Once `/api/health` is green, open the service **Logs** tab, copy the one-time
   setup code, and visit your service URL to create the first owner account.

## Unified worker and operator commands

By default, `app` runs the unified worker embedded (`OWNEVERYTHING_EMBEDDED_WORKER=1`),
draining the transactional outbox, running due scheduled jobs, and polling loops
only for apps enabled in `workspace_apps` (Agents provider validation when
`OWNEVERYTHING_AGENT_ENCRYPTION_KEY` is configured, Inbox sync/send when enabled
and configured, Memory Slack replies when configured, and Remote Plugins runs
when enabled and configured). Unconfigured optional apps never crash startup.

To run the unified worker as a separate process instead of inside `app`, set
`OWNEVERYTHING_EMBEDDED_WORKER=0` on `app` and run the `tools` image on the
Compose network (`deploy_default`):

```sh
docker run --rm --network deploy_default --env-file deploy/.env \
  -e DATABASE_URL=postgres://owneverything:<pg-password>@postgres:5432/owneverything \
  ghcr.io/<owner>/<repo>:vX.Y.Z-tools worker
```

Run one-off operator commands against the Compose database with the `tools` image:

```sh
docker run --rm -i --network deploy_default --env-file deploy/.env \
  -e DATABASE_URL=postgres://owneverything:<pg-password>@postgres:5432/owneverything \
  ghcr.io/<owner>/<repo>:vX.Y.Z-tools auth users

docker run --rm -i --network deploy_default --env-file deploy/.env \
  -e DATABASE_URL=postgres://owneverything:<pg-password>@postgres:5432/owneverything \
  ghcr.io/<owner>/<repo>:vX.Y.Z-tools worker status

docker run --rm -i --network deploy_default --env-file deploy/.env \
  -e DATABASE_URL=postgres://owneverything:<pg-password>@postgres:5432/owneverything \
  ghcr.io/<owner>/<repo>:vX.Y.Z-tools worker once
```

The same `tools` image runs the [MCP server](../docs/mcp.md) over
stdio (`--silent mcp`) with `OWNEVERYTHING_AGENT_ID` and
`OWNEVERYTHING_PERMISSIONS`. From a checkout, the same commands work as
`pnpm auth migrate`, `pnpm worker status`, `pnpm worker once`, `pnpm worker`,
and `pnpm crm` after `pnpm install --frozen-lockfile`; see
[worker operations](../docs/projects-and-onboarding.md#deployment-and-worker-operations).

> **Multi-process CLI writes alongside Compose:** Because `app` defaults to
> single-writer `"event-driven"` mode under Compose (`OWNEVERYTHING_EMBEDDED_WORKER=1`),
> if you routinely run external CLI writers (`pnpm crm`, `pnpm mcp`, seed
> scripts, or one-off `tools` commands) alongside the web server, set
> `OWNEVERYTHING_OUTBOX_MODE=poll` on `app` (or set `OWNEVERYTHING_EMBEDDED_WORKER=0`
> on `app` with a standalone `worker` container) so outbox writes and live
> invalidation events from other processes are picked up promptly.

For [managed connections and budgets](../docs/agent-management.md), configure
`OWNEVERYTHING_AGENT_ENCRYPTION_KEY` (`openssl rand -base64 32`) on `app` (and
any standalone worker) and retain it separately from database backups. Stop
any external worker together with `app` during upgrades, backup, and restore. A
restored test installation must not start with live provider keys unless
provider requests are intended.

## Companion apps (`pnpm stack`)

Curated Class A open-source companions (Postgres-backed, digest-pinned, and
under MIT, Apache-2.0, or AGPL-3.0-only licenses) can be added alongside the
2-container stack without editing `deploy/docker-compose.yml`:

```sh
pnpm stack list
pnpm stack add listmonk
pnpm stack add umami --dry-run
pnpm stack remove listmonk
```

What `pnpm stack add <app>` does:

1. Validates that the curated pack declares a digest-pinned (`@sha256:...`),
   license-safe `deploy` blueprint.
2. Generates an isolated overlay at `deploy/compose.apps/<app>.yml` with a
   `# owneverything-companion: ...` metadata header so `pnpm backup` discovers
   and backs up companion overlays and databases automatically.
3. Generates random database and application secrets in
   `deploy/compose.apps/<app>.env` (mode `0600`, git-ignored) without placing
   secrets in the YAML overlay.
4. Appends `<app>:<port>` idempotently to `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS`
   in `deploy/.env` so OwnEverything's outbound SSRF guard allows sibling
   container traffic on the Compose network.
5. Ensures `postgres` is healthy, creates the companion's dedicated Postgres
   role and database, runs any declared headless bootstrap command, starts the
   companion container, and waits for its health endpoint.
6. When `DATABASE_URL` is configured and a workspace owner exists, installs and
   enables the pre-wired `app.json` v2 pack in OwnEverything pointing at
   `http://<app>:<port>`.

Useful flags:

- `--dry-run`: preview the generated Compose overlay and environment variable
  keys without writing files or touching Docker.
- `--skip-up`: write `deploy/compose.apps/<app>.yml`, `<app>.env`, and the
  `deploy/.env` allowlist entry without running Docker Compose.
- `--skip-install`: skip automatic `app.json` v2 registration in Postgres.
- `--deploy-dir <dir>`, `--compose-project <name>`, `--pg-port <port>`,
  `--host-port <port>`: target an isolated Compose project or custom ports.
- `pnpm stack remove <app>` stops the companion container, deletes
  `deploy/compose.apps/<app>.yml`, and removes `<app>:<port>` from
  `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` while preserving the companion's
  Postgres database (pass `--purge-db` to drop the database, role, and
  `<app>.env` file).

## Backup and restore

The database holds all records, documents and file revisions (see
[Documents storage, backup and restore](../docs/documents.md#storage-backup-and-restore)).
Back it up together with `deploy/.env`: the auth secret is needed to read
sessions and stored OAuth tokens. Keep backups under the same access controls
as the database.

```sh
mkdir -p backups
docker compose -f deploy/docker-compose.yml exec -T postgres pg_dump -U owneverything --format=custom owneverything > backups/owneverything-$(date +%Y%m%d-%H%M%S).dump
```

Rehearse restores into a new, empty database and verify sign-in and documents
there before relying on a backup:

```sh
docker compose -f deploy/docker-compose.yml exec -T postgres createdb -U owneverything owneverything_restore
docker compose -f deploy/docker-compose.yml exec -T postgres pg_restore -U owneverything --exit-on-error --dbname=owneverything_restore < backups/<file>.dump
```

To serve a restored copy, point `OWNEVERYTHING_DATABASE_URL` at it (for example
`postgres://owneverything:<password>@postgres:5432/owneverything_restore`) with
the release that produced the backup, and restart.

## Upgrade

Upgrades move both images to a new tag and run migrations once, with writes
stopped, before the new application serves traffic (ADR 0007).

1. Read the [changelog](../CHANGELOG.md) between your version and the target.
   Check customer plugins against the target's `PLUGIN_API_VERSION`.
2. Set both `OWNEVERYTHING_IMAGE` and `OWNEVERYTHING_TOOLS_IMAGE` to the new tag
   in `deploy/.env`, then `docker compose -f deploy/docker-compose.yml pull`.
3. Stop writes: `docker compose -f deploy/docker-compose.yml stop app` (and any
   standalone worker container if `OWNEVERYTHING_EMBEDDED_WORKER=0`).
4. Take a backup as above and keep it with the previous tag and `.env`.
5. Migrate and start: `docker compose -f deploy/docker-compose.yml up -d --no-build`.
   `app` runs boot migrations before listening on port `3000`; if migrations fail,
   `app` exits without serving traffic. Inspect `docker compose -f deploy/docker-compose.yml logs app`.
6. Verify `/api/health`, sign-in, and a representative workflow.

Re-running an unchanged release's migrations is safe, so steps 5 and 6 can be
repeated.

## Rollback

Migrations are append-only and there are no down migrations. Once a new release
has migrated the database, the previous release's boot migration check fails
preflight because the database is ahead of the supplied code, and `app` refuses
to start. That is deliberate. To recover:

- **Prefer a forward fix**: a patch release or a corrected customer plugin.
- **If you must go back**, restore the backup taken in upgrade step 4 into an
  empty database and run the previous tag against it. Anything written after
  that backup is lost.

If a migration fails partway, do not edit migration files or the
`drizzle` journal tables. Keep the logs, restore the backup or apply a fix
release, and report the failure.

## Local full-app setup

For the full app on your computer, create `deploy/.env` with:

```dotenv
OWNEVERYTHING_PG_PORT=55432
OWNEVERYTHING_AUTH_MODE=local
OWNEVERYTHING_PUBLIC_URL=http://localhost:3000
OWNEVERYTHING_AUTH_SECRET=<paste the output of openssl rand -base64 48>
OWNEVERYTHING_ORGANIZATION_ID=local
```

Keep any existing database credentials and authentication secret. A volume
created before the project rename retains its original role and database;
set `OWNEVERYTHING_DATABASE_URL` to its existing connection URL using Docker's
`postgres:5432` hostname/port. Changing environment defaults does not rename
an existing database or reset its password.

From the repository root:

```sh
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs app
```

Open `http://localhost:3000` and complete the first-owner form using the setup
code in the logs. `app` runs boot migrations and the embedded unified worker.
If you change the app's published port, update `OWNEVERYTHING_PUBLIC_URL` too.

## Development use

For local development against `pnpm dev` or integration tests without the `app`
container, start Postgres alone:

```sh
docker compose -f deploy/docker-compose.yml up -d --wait postgres
OWNEVERYTHING_PG_PORT=55432 docker compose -f deploy/docker-compose.yml up -d --wait postgres   # if 5432 is taken
```

It publishes on `127.0.0.1` only (set `OWNEVERYTHING_PG_BIND` to change).

Compose names the project after this directory, so every checkout of the
repository shares one `deploy` project: running `up` from a second checkout or
worktree recreates the first one's Postgres, and both use the same volume. When
you work in more than one checkout, or run tests while the full app is running,
give each checkout its own project name and port:

```sh
OWNEVERYTHING_PG_PORT=55440 docker compose -p owneverything-feature-x -f deploy/docker-compose.yml up -d --wait postgres
DATABASE_URL=postgres://owneverything:owneverything@localhost:55440/owneverything_test pnpm test
docker compose -p owneverything-feature-x -f deploy/docker-compose.yml down -v   # remove it and its volume
```

Each project gets its own container, network and volume, including its own
`owneverything_test` database. Use the same `-p` on every later command for
that stack.

On first initialisation of the volume, `postgres-init/create-test-database.sql`
also creates `owneverything_test`, owned by the same `owneverything` role. It is
for development and tests only: run `pnpm test` and the browser tests against
it, never against `owneverything`. The backup commands above dump only
`owneverything`, so the test database is not backed up. An existing volume
created before this script was added has no test database; create it once with
`docker compose -f deploy/docker-compose.yml exec postgres createdb -U owneverything owneverything_test`.

```sh
DATABASE_URL=postgres://owneverything:owneverything@localhost:5432/owneverything_test pnpm test
```

## Not covered yet

TLS termination, secret managers, off-host backup scheduling and monitoring,
log shipping, and a managed-hosting target are outside this Compose stack. See
[hosting requirements](../docs/hosting.md) for the remaining release gates.

## Installation checks and portable handoff

The [maintenance runbook](../docs/maintenance.md) covers the installation manifest,
read-only candidate check, guarded migration, source/data export and empty-database
restore. The commands run from the customer
source checkout with PostgreSQL client tools installed; the runtime image does
not include those tools.
