import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function loadPostgresDriver(repoRoot) {
  const corePkgJson = path.join(repoRoot, "packages/core/package.json");
  const req = createRequire(corePkgJson);
  return req("postgres");
}

export function assertDisposableDatabaseUrl(databaseUrl) {
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is required in isolated test mode (must reference a test/disposable database or set OWNEVERYTHING_ALLOW_TEST_DATABASE=1).",
    );
  }
  const parsed = new URL(databaseUrl);
  const dbName = parsed.pathname.replace(/^\//, "");
  const allowOverride =
    process.env["OWNEVERYTHING_ALLOW_TEST_DATABASE"] === "1";
  if (!allowOverride && !/test|disposable/i.test(dbName)) {
    throw new Error(
      `Refusing to create/drop disposable databases against non-test DATABASE_URL database "${dbName}". Name must match /test|disposable/i or set OWNEVERYTHING_ALLOW_TEST_DATABASE=1.`,
    );
  }
  return parsed;
}

export function withDatabaseName(databaseUrl, dbName) {
  const url = new URL(databaseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function quoteIdent(ident) {
  if (!/^[A-Za-z0-9_]+$/.test(ident)) {
    throw new Error(`Invalid SQL identifier: ${ident}`);
  }
  return `"${ident}"`;
}

export async function runSqlAdmin(repoRoot, adminUrl, statement) {
  try {
    const postgres = loadPostgresDriver(repoRoot);
    const sql = postgres(adminUrl, { max: 1, onnotice: () => {} });
    try {
      await sql.unsafe(statement);
    } finally {
      await sql.end({ timeout: 5 });
    }
    return;
  } catch (err) {
    // Fallback to psql if available
    if (err?.code === "MODULE_NOT_FOUND") {
      await execFileAsync(
        "psql",
        [adminUrl, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", statement],
        { timeout: 20_000 },
      );
      return;
    }
    throw err;
  }
}

export async function runBootMigrate(repoRoot, targetDatabaseUrl) {
  await execFileAsync(
    "pnpm",
    ["--silent", "--filter", "@owneverything/web", "exec", "node", "--import", "tsx", "scripts/boot-migrate.ts"],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        DATABASE_URL: targetDatabaseUrl,
      },
      timeout: 60_000,
    },
  );
}

export async function createDisposableDatabase(
  repoRoot,
  baseDatabaseUrl,
  { templateDbName = null, prefix = "v05_e2e" } = {},
) {
  assertDisposableDatabaseUrl(baseDatabaseUrl);
  const dbName = `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const adminUrl = baseDatabaseUrl;
  const targetUrl = withDatabaseName(baseDatabaseUrl, dbName);

  if (templateDbName) {
    try {
      await runSqlAdmin(
        repoRoot,
        adminUrl,
        `CREATE DATABASE ${quoteIdent(dbName)} TEMPLATE ${quoteIdent(templateDbName)}`,
      );
      return {
        dbName,
        databaseUrl: targetUrl,
        async drop() {
          await dropDisposableDatabase(repoRoot, adminUrl, dbName);
        },
      };
    } catch {
      // Fallback to clean create + migrate if template clone was busy
    }
  }

  await runSqlAdmin(repoRoot, adminUrl, `CREATE DATABASE ${quoteIdent(dbName)}`);
  try {
    await runBootMigrate(repoRoot, targetUrl);
  } catch (err) {
    await dropDisposableDatabase(repoRoot, adminUrl, dbName).catch(() => {});
    throw err;
  }

  return {
    dbName,
    databaseUrl: targetUrl,
    async drop() {
      await dropDisposableDatabase(repoRoot, adminUrl, dbName);
    },
  };
}

export async function dropDisposableDatabase(repoRoot, adminUrl, dbName) {
  await runSqlAdmin(
    repoRoot,
    adminUrl,
    `DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE)`,
  );
}

/**
 * Read-only Postgres inspection helpers for opaque-box security/audit checks
 * (verifying ciphertext at rest, non-leakage in receipts/failures/outbox/workspace_apps, and schema invariants).
 */
export function createDbInspector(repoRoot, databaseUrl) {
  const postgres = loadPostgresDriver(repoRoot);
  const sql = postgres(databaseUrl, { max: 2, onnotice: () => {} });

  return {
    async query(statement, params = []) {
      return sql.unsafe(statement, params);
    },
    async getWorkspaceAppRow(organizationId, appId) {
      const rows = await sql`
        SELECT organization_id, app_id, enabled, config_json, encrypted_secrets, secret_keys, version, configured_at
        FROM workspace_apps
        WHERE organization_id = ${organizationId} AND app_id = ${appId}
        LIMIT 1
      `;
      return rows[0] ?? null;
    },
    async countOutboxEvents(organizationId, eventType) {
      const rows = await sql`
        SELECT count(*)::int AS cnt
        FROM outbox
        WHERE organization_id = ${organizationId} AND type = ${eventType}
      `;
      return rows[0]?.cnt ?? 0;
    },
    async findSecretLeakInCoreTables(secretNeedle) {
      const tables = [
        { table: "outbox", cols: ["type", "actor", "payload", "last_error"] },
        { table: "action_receipts", cols: ["result", "actor", "touched"] },
        { table: "action_failures", cols: ["action", "actor", "outcome", "key_hash"] },
        { table: "workspace_apps", cols: ["config_json", "encrypted_secrets", "secret_keys"] },
      ];
      const hits = [];
      for (const t of tables) {
        const expr = t.cols.map((c) => `COALESCE(${c}::text, '')`).join(" || ' ' || ");
        const rows = await sql.unsafe(
          `SELECT count(*)::int AS cnt FROM ${t.table} WHERE strpos((${expr}), $1) > 0`,
          [secretNeedle],
        );
        if ((rows[0]?.cnt ?? 0) > 0) hits.push(t.table);
      }
      return hits;
    },
    async listPendingOutboxEvents(organizationId) {
      return sql`
        SELECT id, type, attempts, next_attempt_at, delivered_at, dead_lettered_at, last_error
        FROM outbox
        WHERE organization_id = ${organizationId}
          AND delivered_at IS NULL
          AND dead_lettered_at IS NULL
        ORDER BY occurred_at DESC
        LIMIT 50
      `;
    },
    async insertDeadLetterTestEvent(organizationId, type = "workspace.e2e.deadletter") {
      const id = randomUUID();
      await sql`
        INSERT INTO outbox (
          id,
          organization_id,
          aggregate_id,
          type,
          occurred_at,
          actor,
          payload,
          attempts,
          next_attempt_at,
          delivered_at,
          dead_lettered_at,
          last_error
        )
        VALUES (
          ${id},
          ${organizationId},
          ${id},
          ${type},
          NOW(),
          ${JSON.stringify({ kind: "service", id: "e2e-test" })}::jsonb,
          ${JSON.stringify({ id })}::jsonb,
          5,
          NOW(),
          NULL,
          NOW(),
          'Simulated dead-letter event for retry test'
        )
      `;
      return id;
    },
    async close() {
      await sql.end({ timeout: 5 });
    },
  };
}
