import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate as drizzleMigrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { coreSchema } from "./schema.ts";

export type Db = PostgresJsDatabase<typeof coreSchema>;

/**
 * Either the root database or a transaction. Modules pass this into core so
 * that business rows and outbox events land in the same transaction (ADR 0004).
 */
export type DbExecutor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export type CreateDbOptions = NonNullable<Parameters<typeof postgres>[1]>;

function isPoolerConnection(connectionString: string): boolean {
  if (process.env["DATABASE_POOLER"] === "1") {
    return true;
  }
  try {
    return new URL(connectionString).hostname.toLowerCase().includes("-pooler");
  } catch {
    return false;
  }
}

export function createDb(
  connectionString: string,
  options: CreateDbOptions = {},
): {
  db: Db;
  close: () => Promise<void>;
} {
  const resolvedPrepare =
    options.prepare !== undefined
      ? options.prepare
      : isPoolerConnection(connectionString)
        ? false
        : undefined;
  const client = postgres(connectionString, {
    max: 10,
    ...options,
    ...(resolvedPrepare !== undefined ? { prepare: resolvedPrepare } : {}),
  });
  const db = drizzle(client, { schema: coreSchema });
  return { db, close: () => client.end() };
}

export const coreMigrationsFolder = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

const migrationsDirOverride = new AsyncLocalStorage<string>();

/**
 * Runs `fn` with a scoped migrations root directory overriding
 * `OWNEVERYTHING_MIGRATIONS_DIR` without mutating `process.env`.
 */
export function withMigrationsDir<T>(
  migrationsDir: string | undefined,
  fn: () => T,
): T {
  const trimmed = migrationsDir?.trim();
  return trimmed ? migrationsDirOverride.run(trimmed, fn) : fn();
}

/**
 * Resolves a migration folder, honoring scoped `withMigrationsDir` or
 * `OWNEVERYTHING_MIGRATIONS_DIR/<owner>` when set (e.g. inside the bundled
 * container runtime image or standalone migrate bundle).
 */
export function resolveMigrationsFolder(
  owner: string,
  fallback: string,
): string {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(owner))
    throw new Error("Invalid migration owner");
  const override =
    migrationsDirOverride.getStore() ??
    process.env["OWNEVERYTHING_MIGRATIONS_DIR"]?.trim();
  return override ? join(override, owner) : fallback;
}

/** Runs core's own migrations. Modules will register theirs through the same mechanism. */
export async function migrateCore(db: Db): Promise<void> {
  await checkedMigrate(
    db,
    resolveMigrationsFolder("core", coreMigrationsFolder),
    "__drizzle_migrations",
  );
}

/** Each plugin owns a distinct journal; callers migrate core first, then enabled plugins. */
export async function migratePlugin(
  db: Db,
  name: string,
  migrationsFolder: string,
): Promise<void> {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
    throw new Error("Invalid migration owner");
  await checkedMigrate(
    db,
    resolveMigrationsFolder(name, migrationsFolder),
    `plugin_${name.replaceAll("-", "_")}_migrations`,
  );
}

/** Refuse edited history and code downgrades before applying new migrations. Run as one deployment job. */
async function runCheckedMigrateBody(
  targetDb: Db,
  migrations: ReturnType<typeof readMigrationFiles>,
  migrationsFolder: string,
  table: string,
): Promise<void> {
  const [journal] = await targetDb.execute(
    sql`select to_regclass(${`drizzle.${table}`}) as name`,
  );
  if (journal?.["name"]) {
    const applied = await targetDb.execute(
      sql`select hash, created_at from ${sql.identifier("drizzle")}.${sql.identifier(table)} order by created_at`,
    );
    for (const [index, row] of [...applied].entries()) {
      const migration = migrations[index];
      if (
        !migration ||
        migration.folderMillis !== Number(row["created_at"]) ||
        migration.hash !== row["hash"]
      )
        throw new Error(
          `Migration history mismatch for ${table}; restore matching code or add a forward migration`,
        );
    }
  }
  await drizzleMigrate(targetDb, { migrationsFolder, migrationsTable: table });
}

async function checkedMigrate(
  db: Db,
  migrationsFolder: string,
  table: string,
): Promise<void> {
  const migrations = readMigrationFiles({ migrationsFolder });
  const client = (db as unknown as { $client?: postgres.Sql }).$client;
  if (client && typeof client.reserve === "function") {
    const reserved = await client.reserve();
    try {
      await reserved`select pg_advisory_lock(hashtextextended('checkedMigrate', 0))`;
      try {
        // Relies on Drizzle's postgres-js migrator calling begin(cb) + unsafe(...)
        // without nested savepoints or custom transaction options.
        const pinnedClient = new Proxy(reserved, {
          get(target, prop, receiver) {
            if (prop === "options") {
              return (
                client as unknown as { options?: unknown }
              ).options;
            }
            if (prop === "begin") {
              return async <T>(
                cbOrOptions: unknown,
                maybeCb?: (txSql: postgres.TransactionSql) => T | Promise<T>,
              ): Promise<T> => {
                const cb =
                  typeof cbOrOptions === "function"
                    ? (cbOrOptions as (
                        txSql: postgres.TransactionSql,
                      ) => T | Promise<T>)
                    : maybeCb!;
                await reserved.unsafe("BEGIN");
                try {
                  const res = await cb(
                    pinnedClient as unknown as postgres.TransactionSql,
                  );
                  await reserved.unsafe("COMMIT");
                  return res;
                } catch (error) {
                  await reserved.unsafe("ROLLBACK").catch(() => {});
                  throw error;
                }
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }) as unknown as postgres.Sql;
        const pinnedDb = drizzle(pinnedClient, { schema: coreSchema });
        await runCheckedMigrateBody(
          pinnedDb,
          migrations,
          migrationsFolder,
          table,
        );
      } finally {
        await reserved`select pg_advisory_unlock(hashtextextended('checkedMigrate', 0))`.catch(
          () => {},
        );
      }
    } finally {
      reserved.release();
    }
    return;
  }
  await runCheckedMigrateBody(db, migrations, migrationsFolder, table);
}

const TRANSIENT_PG_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "CONNECT_TIMEOUT",
  "57P03",
  "08001",
  "08006",
]);

function isTransientPgError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string" && TRANSIENT_PG_CODES.has(record.code)) {
    return true;
  }
  return isTransientPgError(record.cause);
}

/**
 * Acquires a session-scoped PostgreSQL advisory lock on a single dedicated
 * connection (retrying transient startup errors) before executing `fn`.
 */
export async function withMigrationAdvisoryLock<T>(
  connectionString: string,
  fn: () => Promise<T>,
  options: { retryTimeoutMs?: number; retryDelayMs?: number } = {},
): Promise<T> {
  const retryTimeoutMs = options.retryTimeoutMs ?? 15_000;
  const retryDelayMs = options.retryDelayMs ?? 1000;
  const deadline = Date.now() + retryTimeoutMs;
  const lockClient = postgres(connectionString, {
    max: 1,
    connect_timeout: 5,
  });
  let locked = false;
  try {
    for (;;) {
      try {
        await lockClient`select pg_advisory_lock(hashtextextended('owneverything:migrate', 0))`;
        locked = true;
        break;
      } catch (error) {
        if (!isTransientPgError(error) || Date.now() >= deadline) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    return await fn();
  } finally {
    if (locked) {
      await lockClient`select pg_advisory_unlock(hashtextextended('owneverything:migrate', 0))`.catch(
        () => {},
      );
    }
    await lockClient.end().catch(() => {});
  }
}
