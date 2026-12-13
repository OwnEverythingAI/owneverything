# Self-hosted and managed deployment path

Both deployment modes use the same application, plugin API, schema migrations,
and customer-owned composition. Hosting does not create a second product fork.

| Concern           | Self-hosted                              | Managed                                           |
| ----------------- | ---------------------------------------- | ------------------------------------------------- |
| Build             | Customer pins platform and plugins       | Operator builds those same pinned inputs          |
| Runtime           | Node process and Postgres                | Same Node process and Postgres                    |
| Initial isolation | One installation/database per customer   | One installation/database per customer            |
| Configuration     | Environment/secrets managed by customer  | Environment/secrets managed by operator           |
| Data ownership    | Customer-controlled backups/export       | Customer-specific backups/export and handover     |
| Upgrade           | Customer runs tested migration procedure | Operator runs the same procedure per installation |
| Customization     | Portable source and plugins on customer storage | Same portable source and plugin contracts, maintained by the operator |

## Deployment model

A deployment is a build of an installation source directory: a thin TanStack Start app
that depends on `@owneverything/host` and holds the composition root, customer
plugins, and their tests ([ADR 0013](adr/0013-distribution-and-customer-repository.md),
[template](../templates/customer/)). Self-hosted and managed operators use
the same source format. Every platform package is ready to publish to the
public npm registry ([ADR 0038](adr/0038-publish-source-packages-to-npm.md)):
the release workflow's `publish-npm` job verifies and dry-runs the publish on
every tag, and publishes once the `owneverything` npm organization, the
`NPM_TOKEN` secret and the `NPM_PUBLISH` repository variable exist. Until then
no version is on the registry, and `pnpm package:installation` produces a
standalone distribution with retained archives in `vendor/`. The [plugin installer](plugin-packages.md) prepares candidates without
manual application imports. Current backup export requires a Git source root;
it does not require a remote Git hosting account.

The web app runs as a plain Node application. Local accounts or company OIDC
protect persistent CRM and Projects actions in the browser; the operator CLI uses the same
runtime. Core and modules have separate migration journals.
The same server composition works without any hosted service dependency.

Releases are tagged from `main` and publish two container images from the same
commit: a `runtime` image (`app`, including bundled boot migrations and the
embedded unified worker) and a `tools` image for standalone `pnpm worker` and
operator commands (`pnpm auth`, `pnpm crm`, `pnpm mcp`). `GET /api/health` is an
unauthenticated, uncached readiness probe that reports the mode and database
reachability only; both the image and Compose use it as their healthcheck.
`deploy/docker-compose.yml` defines the two-container self-hosted stack (`app` +
`postgres`); pass `up -d --wait postgres` when developing locally without the
`app` container. [`deploy/README.md`](../deploy/README.md) documents first
install, first owner, backup and restore, upgrade, and rollback. See
[CONTRIBUTING](../CONTRIBUTING.md#releases) for versioning.

An operator can start an [MCP server](mcp.md) (`pnpm --silent mcp`, or
`--silent mcp` on the `tools` image) over stdio for one agent with explicit
permissions; remote agents and external apps use `POST /api/mcp` with scoped
credentials.

## Required before serving real customer records

- Configure [authentication and workspace access](authentication.md), provision
  memberships and verify sign-in/revocation with the actual company provider.
  Service/agent credential issuance remains future work; browser principals
  already come from server-owned sessions and memberships.
- Verify the deployed composition and its packaging. Standalone source archives
  and external-plugin installation tests exist (ADR 0018); npm publication of
  the TypeScript source packages is gated on the npm organization and token
  (ADR 0038), and built JavaScript/type declarations remain future work. Release
  images cover this repository's default composition. An installation with
  custom plugins still needs its own verified image build and deployment.
- Configure TLS, a private database network, secret injection, backup/restore
  scheduling and monitoring, and alerting on `/api/health`. The image,
  healthcheck, boot migration runner, and unified worker are provided; the
  surrounding infrastructure is the operator's.
- Define receipt/audit retention and sensitive-field handling, and rehearse
  recovery from a failed upgrade.

These are release gates, not completed features. A shared-database SaaS mode
requires another isolation decision and RLS tests; organization filters alone
are not a complete multi-tenant security boundary. Plugins execute trusted code
with the process's privileges. Untrusted plugin execution is not supported.

## Migration operations

Run one maintenance migration job with writes stopped. Core runs first, then
plugins in explicit composition order. Re-running an unchanged build is safe;
modified applied SQL or a database ahead of the supplied code fails preflight.
No automatic down migrations or uninstall deletion. Keep a tested backup/build
pair and prefer forward fixes. See [plugin upgrades](plugins.md#upgrade-checklist).

The web process runs the unified worker (outbox, scheduled jobs, and enabled-app loops) embedded by default unless `OWNEVERYTHING_EMBEDDED_WORKER=0`. Docker Compose (`deploy/docker-compose.yml`) and managed single-tenant Fly Machines set `OWNEVERYTHING_EMBEDDED_WORKER=1`, which enables single-writer `"event-driven"` mode (zero idle DB queries). Bare self-hosted Node processes where both `OWNEVERYTHING_EMBEDDED_WORKER` and `OWNEVERYTHING_OUTBOX_MODE` are unset default to `"poll"` mode so multi-process CLI writers (`pnpm crm`, `pnpm mcp`, seed scripts) never strand outbox writes; set `OWNEVERYTHING_OUTBOX_MODE=poll` to force polling even when `OWNEVERYTHING_EMBEDDED_WORKER=1`, or `OWNEVERYTHING_OUTBOX_MODE=event-driven` to opt in explicitly. For a dedicated worker process, set `OWNEVERYTHING_EMBEDDED_WORKER=0` on the web process and run the same composition with `pnpm worker`. See [worker operations](projects-and-onboarding.md#deployment-and-worker-operations).

Support uses the same app, database, and worker composition. Apply its module-owned
migration before deploying; see the [Support deployment guide](support.md#deployment-and-validation).

### Scale to zero: `POST /api/internal/tick`

A polling worker keeps the process and the database awake. A host that sleeps
both when idle sets `OWNEVERYTHING_EMBEDDED_WORKER=0` and has an external
scheduler call `POST /api/internal/tick` instead
([ADR 0063](adr/0063-bridge-first-slack-notifications-and-scale-to-zero-control-plane.md)).
One tick does what `pnpm worker once` does, repeated until nothing is left or
its time budget is spent: it runs due scheduled jobs, delivers the outbox, and
runs each enabled app's worker loop.

The endpoint answers 503 until `OWNEVERYTHING_TICK_SECRET` (at least 16
characters) is set. Each request carries:

- `X-OwnEverything-Timestamp`: unix seconds, within five minutes of the server's clock;
- `X-OwnEverything-Signature`: `v1=` followed by the hex HMAC-SHA256, keyed
  with the tick secret, of `v1:<timestamp>:<raw body>`.

The body is optional JSON of at most 16 KiB. If it names an `organizationId`,
that must be this installation's `OWNEVERYTHING_ORGANIZATION_ID`; a signed
tick addressed to another workspace is refused with 403.

```sh
body='{"organizationId":"your-local-workspace"}'
ts=$(date +%s)
sig="v1=$(printf 'v1:%s:%s' "$ts" "$body" \
  | openssl dgst -sha256 -hmac "$OWNEVERYTHING_TICK_SECRET" -hex | sed 's/^.* //')"
curl -fsS -X POST "$OWNEVERYTHING_PUBLIC_URL/api/internal/tick" \
  -H "Content-Type: application/json" \
  -H "X-OwnEverything-Timestamp: $ts" \
  -H "X-OwnEverything-Signature: $sig" \
  --data "$body"
```

A successful tick answers 200 with counts and statuses only, never record
content or error text:

```json
{
  "ok": true,
  "outbox": { "processed": 3 },
  "jobs": ["support.sla.sweep"],
  "workers": [{ "plugin": "agents", "id": "managed-agent", "status": "idle", "runs": 1 }],
  "rounds": 3,
  "more": false,
  "durationMs": 412
}
```

- **Repeats are safe.** Outbox rows are claimed with row locks, each scheduled
  job runs at most once per interval, and worker loops lease their own work,
  so a retried tick, two schedulers, or a tick beside an always-on worker do
  nothing twice. Concurrent ticks in one process share one run.
- **The budget bounds the response, not the work.** A tick stops starting new
  rounds after ten seconds (`OWNEVERYTHING_TICK_BUDGET_MS`, 1000 to 600000)
  and reports `"more": true`. It never interrupts a unit of work that has
  started, so one long unit, such as a model call, can outlast the budget. Set
  the scheduler's timeout above the budget, and keep the host awake until the
  response arrives.
- **Latency is the tick interval.** With the embedded worker off, events,
  notifications and agent runs wait for the next tick. Tick more often, or
  right after a webhook wakes the workspace, when that matters.
- A tick that cannot complete answers 503; the next one picks up the same work.

## Installation checks and portable handoff

The [maintenance runbook](maintenance.md) covers the installation manifest,
read-only candidate check, guarded migration, source/data export and empty-database
restore. The commands run from the customer
source checkout with PostgreSQL client tools installed; the runtime image does
not include those tools.

## Managed hosting architecture exploration

For the proposed single-tenant managed hosting direction (one isolated Fly.io
Sprite + one isolated Neon Postgres database per workspace) and compliant 24/7
Bring-Your-Own-Subscription (BYOS) autonomy model, see
[managed-hosting-and-byos.md](managed-hosting-and-byos.md).
