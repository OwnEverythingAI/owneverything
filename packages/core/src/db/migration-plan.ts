import { readMigrationFiles } from "drizzle-orm/migrator";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "./index.ts";
import { coreMigrationsFolder, resolveMigrationsFolder } from "./index.ts";
import type { ServerPlugin } from "../plugins/server.ts";

export interface MigrationEntry {
  hash: string;
  timestamp: number;
}

/** Includes disabled-plugin journals: an installation must not forget retained data. */
export async function readAppliedMigrations(
  db: DbExecutor,
): Promise<Record<string, MigrationEntry[]>> {
  const tables = await db.execute(
    sql`select tablename from pg_tables where schemaname = 'drizzle' order by tablename`,
  );
  const result: Record<string, MigrationEntry[]> = {};
  for (const row of tables) {
    const table = String(row["tablename"]);
    if (
      table !== "__drizzle_migrations" &&
      !/^plugin_[a-z0-9_]+_migrations$/.test(table)
    )
      throw new Error(`Unrecognized migration journal: ${table}`);
    const entries = await db.execute(
      sql`select hash, created_at from ${sql.identifier("drizzle")}.${sql.identifier(table)} order by created_at, id`,
    );
    result[table] = entries.map((entry) => ({
      hash: String(entry["hash"]),
      timestamp: Number(entry["created_at"]),
    }));
  }
  return result;
}

/** Reads code only. No plugin migrate callbacks, DDL, or database writes. */
export function migrationPlan(
  plugins: readonly ServerPlugin[],
  options: { allowOpaque?: boolean } = {},
): Record<string, MigrationEntry[]> {
  const folders: Record<string, string> = {
    __drizzle_migrations: resolveMigrationsFolder("core", coreMigrationsFolder),
  };
  for (const plugin of plugins) {
    if (!plugin.migrate) continue;
    if (!plugin.migrationsFolder && options.allowOpaque) continue;
    if (!plugin.migrationsFolder)
      throw new Error(
        `Plugin ${plugin.manifest.name} has migrations but no migrationsFolder; upgrade cannot be checked`,
      );
    const name = plugin.manifest.name;
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
      throw new Error("Invalid migration owner");
    folders[`plugin_${name.replaceAll("-", "_")}_migrations`] =
      resolveMigrationsFolder(name, plugin.migrationsFolder);
  }
  return Object.fromEntries(
    Object.entries(folders).map(([table, migrationsFolder]) => {
      const entries = readMigrationFiles({ migrationsFolder }).map((m) => ({
        hash: m.hash,
        timestamp: m.folderMillis,
      }));
      if (
        entries.some(
          (m, i) => i > 0 && m.timestamp <= entries[i - 1]!.timestamp,
        )
      )
        throw new Error(`Unordered migrations: ${table}`);
      return [table, entries];
    }),
  );
}
