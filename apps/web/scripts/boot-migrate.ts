import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withMigrationAdvisoryLock } from "@owneverything/core";
import { readAuthConfig } from "@owneverything/core/auth";
import { createPlatform } from "@owneverything/host/server";
import { serverHost } from "../src/server/workspace.ts";

const AUTH_ENV_KEYS = [
  "OWNEVERYTHING_AUTH_MODE",
  "OWNEVERYTHING_PUBLIC_URL",
  "OWNEVERYTHING_AUTH_SECRET",
  "OWNEVERYTHING_ORGANIZATION_ID",
  "OWNEVERYTHING_OIDC_DISCOVERY_URL",
  "OWNEVERYTHING_OIDC_CLIENT_ID",
  "OWNEVERYTHING_OIDC_CLIENT_SECRET",
] as const;

export async function bootMigrate(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ migrated: boolean; reason?: "demo" }> {
  const migrationUrl =
    env["DATABASE_DIRECT_URL"]?.trim() || env["DATABASE_URL"]?.trim();
  const hasAuthConfig = AUTH_ENV_KEYS.some((key) => env[key] !== undefined);
  if (hasAuthConfig) {
    try {
      readAuthConfig(env);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Invalid authentication configuration";
      if (message.includes("secret")) {
        throw new Error(
          `${message}. Set OWNEVERYTHING_AUTH_SECRET to at least 32 characters (for example: openssl rand -base64 48).`,
        );
      }
      throw error;
    }
    if (!migrationUrl) {
      throw new Error(
        "DATABASE_URL is required when authentication is configured",
      );
    }
  }

  if (!migrationUrl) {
    return { migrated: false, reason: "demo" };
  }

  const explicitMigrationsDir = env["OWNEVERYTHING_MIGRATIONS_DIR"]?.trim();
  const siblingMigrationsDir = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "migrations",
  );
  const migrationsDir =
    explicitMigrationsDir ||
    (existsSync(join(siblingMigrationsDir, "core", "meta", "_journal.json"))
      ? siblingMigrationsDir
      : undefined);

  await withMigrationAdvisoryLock(migrationUrl, async () => {
    const platform = createPlatform(migrationUrl, serverHost.plugins);
    try {
      await platform.migrate(migrationsDir ? { migrationsDir } : undefined);
    } finally {
      await platform.close();
    }
  });
  console.log("Migrations applied");
  return { migrated: true };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    await bootMigrate();
  } catch (error) {
    console.error(
      "Boot migration failed:",
      error instanceof Error ? error.message : "Unknown migration error",
    );
    process.exitCode = 1;
  }
}
