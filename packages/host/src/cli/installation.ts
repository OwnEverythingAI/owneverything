import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { z } from "zod";
import { PluginManifest, type EventDefinition } from "@owneverything/contracts";
import {
  createDb,
  migrationPlan,
  readAppliedMigrations,
  type MigrationEntry,
} from "@owneverything/core";
import { createPlatform } from "../server/platform.ts";
import type { ServerHost } from "../server/host.ts";
import { buildApiSurface, canonical, type ApiSurface } from "./api-surface.ts";
import { compareSurfaces } from "./api-compare.ts";

const semver = z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const journal = z.record(
  z.string(),
  z.array(
    z.strictObject({
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      timestamp: z.number().int().nonnegative(),
    }),
  ),
);
const surface = z.object({
  $comment: z.string(),
  pluginApiVersion: semver,
  plugins: z.record(
    z.string(),
    z.object({
      entities: z.array(z.string()),
      permissions: z.array(z.string()),
      publishes: z.array(z.string()),
      subscribes: z.array(z.string()),
      actions: z.array(z.string()),
      provides: z.array(z.string()).optional(),
    }),
  ),
  actions: z.record(
    z.string(),
    z.object({
      permission: z.string(),
      mutation: z.boolean(),
      input: z.unknown(),
      output: z.unknown(),
    }),
  ),
  attributes: z.record(
    z.string(),
    z.object({ entity: z.string(), name: z.string(), schema: z.unknown() }),
  ),
  configurations: z
    .record(
      z.string(),
      z.object({
        schemaVersion: z.number().int().positive(),
        schema: z.unknown(),
      }),
    )
    .optional(),
  events: z.record(z.string(), z.object({ payload: z.unknown() })),
});
export const InstallationManifest = z.strictObject({
  formatVersion: z.literal(1),
  hostVersion: semver,
  enabledModules: z
    .array(z.string().regex(/^[a-z][a-z0-9-]*$/))
    .refine(
      (names) => new Set(names).size === names.length,
      "Duplicate enabled module",
    ),
  plugins: z
    .array(PluginManifest)
    .refine(
      (plugins) => new Set(plugins.map((p) => p.name)).size === plugins.length,
      "Duplicate installed plugin",
    ),
  overrides: z.record(z.string(), z.string()).default({}),
  rolePermissions: z.object({
    owner: z.array(z.string()),
    editor: z.array(z.string()),
    viewer: z.array(z.string()),
  }),
  appliedMigrations: journal,
  api: surface,
});
export type InstallationManifest = z.infer<typeof InstallationManifest>;
export interface InstallationOptions {
  enabledModules: readonly string[];
  events?: readonly EventDefinition[];
}
function validateOptions(host: ServerHost, options: InstallationOptions) {
  if (new Set(options.enabledModules).size !== options.enabledModules.length)
    throw new Error("Duplicate enabled module");
  for (const name of options.enabledModules)
    if (!host.plugins.some((p) => p.manifest.name === name))
      throw new Error(`Enabled module has no server plugin: ${name}`);
}
export async function hostVersion() {
  return semver.parse(
    JSON.parse(
      await readFile(new URL("../../package.json", import.meta.url), "utf8"),
    ).version,
  );
}
async function overrides(host: ServerHost) {
  const platform = createPlatform(
    "postgres://unused:unused@localhost/unused",
    host.plugins,
  );
  try {
    return Object.fromEntries(
      platform.actions
        .describe()
        .filter((a) => a.override)
        .map((a) => [a.name, a.override!]),
    );
  } finally {
    await platform.close();
  }
}
const same = (a: unknown, b: unknown) =>
  JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

export function checkMigrationHistory(
  applied: Record<string, MigrationEntry[]>,
  target: Record<string, MigrationEntry[]>,
) {
  const errors: string[] = [];
  for (const [table, entries] of Object.entries(applied)) {
    if (!target[table])
      errors.push(
        `Migration owner removed: ${table}; retained data needs an explicit retirement plan`,
      );
    else if (entries.some((entry, i) => !same(entry, target[table]![i])))
      errors.push(`Migration history mismatch: ${table}`);
  }
  return errors;
}

/** Capture with the installed build before changing dependencies. No secrets or business rows. */
export async function captureInstallation(
  host: ServerHost,
  options: InstallationOptions,
  databaseUrl: string,
): Promise<InstallationManifest> {
  validateOptions(host, options);
  const api = await buildApiSurface({
    plugins: host.plugins,
    events: options.events ?? [],
  });
  const connection = createDb(databaseUrl);
  try {
    const appliedMigrations = await connection.db.transaction(
      readAppliedMigrations,
      { accessMode: "read only", isolationLevel: "repeatable read" },
    );
    const planned = migrationPlan(host.plugins);
    const active = Object.fromEntries(
      Object.entries(appliedMigrations).filter(([name]) => name in planned),
    );
    const errors = checkMigrationHistory(active, planned);
    for (const [name, entries] of Object.entries(planned))
      if (entries.length !== (appliedMigrations[name]?.length ?? 0))
        errors.push(
          `Pending migrations for ${name}; capture with the installed, fully migrated build`,
        );
    if (errors.length) throw new Error(errors.join("\n"));
    return InstallationManifest.parse({
      formatVersion: 1,
      hostVersion: await hostVersion(),
      enabledModules: options.enabledModules,
      plugins: host.plugins.map((p) => p.manifest),
      overrides: await overrides(host),
      rolePermissions: host.rolePermissions,
      appliedMigrations,
      api,
    });
  } finally {
    await connection.close();
  }
}

/** SHA-256 of a manifest's canonical JSON baseline. */
export function installationManifestChecksum(manifest: InstallationManifest) {
  return createHash("sha256")
    .update(JSON.stringify(canonical(manifest)))
    .digest("hex");
}

/**
 * Capture the installation read-only, exactly as `pnpm installation capture`
 * does, and return its checksum. Fails while migrations are pending.
 */
export async function installationChecksum(
  host: ServerHost,
  options: InstallationOptions,
  databaseUrl: string,
) {
  return installationManifestChecksum(
    await captureInstallation(host, options, databaseUrl),
  );
}

/** Run from the candidate build, against the manifest and the still-unmigrated database. */
export async function checkUpgrade(
  manifestInput: unknown,
  host: ServerHost,
  options: InstallationOptions,
  databaseUrl: string,
) {
  validateOptions(host, options);
  const before = InstallationManifest.parse(manifestInput);
  const errors: string[] = [];
  const version = await hostVersion();
  const numeric = (v: string) => v.split(/[.+-]/).slice(0, 3).map(Number);
  const old = numeric(before.hostVersion),
    next = numeric(version);
  for (let i = 0; i < 3; i++) {
    if (next[i]! < old[i]!) {
      errors.push(
        `Host downgrade refused: ${before.hostVersion} -> ${version}`,
      );
      break;
    }
    if (next[i]! > old[i]!) break;
  }
  if (!same(before.overrides, await overrides(host)))
    errors.push(
      "Action overrides changed; review the customer composition before upgrading",
    );
  const names = host.plugins.map((p) => p.manifest.name);
  if (
    !same(
      before.plugins.map((p) => p.name),
      names.filter((name) => before.plugins.some((p) => p.name === name)),
    )
  )
    errors.push("Installed plugin order changed");
  for (const p of before.plugins)
    if (!names.includes(p.name))
      errors.push(`Installed plugin removed: ${p.name}`);
  for (const name of before.enabledModules)
    if (!options.enabledModules.includes(name))
      errors.push(`Enabled module removed: ${name}`);
  if (!same(before.rolePermissions, host.rolePermissions))
    errors.push(
      "Role permissions changed; review and record the intended composition before upgrading",
    );
  const api = await buildApiSurface({
    plugins: host.plugins,
    events: options.events ?? [],
  });
  const changes = compareSurfaces(before.api as ApiSurface, api);
  for (const change of changes.filter((c) => c.severity === "breaking"))
    errors.push(`API: ${change.where}: ${change.message}`);
  const connection = createDb(databaseUrl);
  try {
    const applied = await connection.db.transaction(readAppliedMigrations, {
      accessMode: "read only",
      isolationLevel: "repeatable read",
    });
    if (!same(applied, before.appliedMigrations))
      errors.push(
        "Database migration history differs from the installation manifest; capture it again with the installed build",
      );
    const platform = createPlatform(databaseUrl, host.plugins);
    try {
      await platform.configurations.plan(connection.db, names);
    } catch (error) {
      errors.push(
        `Configuration: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      await platform.close();
    }
    const planned = migrationPlan(host.plugins);
    // Journals for already-disabled plugins remain in the manifest and database.
    errors.push(
      ...checkMigrationHistory(
        Object.fromEntries(
          Object.entries(applied).filter(([name]) => name in planned),
        ),
        planned,
      ),
    );
    return {
      compatible: errors.length === 0,
      from: before.hostVersion,
      to: version,
      errors,
      changes,
      pendingMigrations: Object.fromEntries(
        Object.entries(planned).map(([name, entries]) => [
          name,
          entries.slice(applied[name]?.length ?? 0),
        ]),
      ),
    };
  } finally {
    await connection.close();
  }
}

export async function runInstallationCli(
  host: ServerHost,
  options: InstallationOptions,
  args = process.argv.slice(2),
) {
  const [command, file = "installation.json", ...rest] = args;
  if (rest.length || !["capture", "check", "migrate"].includes(command ?? ""))
    throw new Error(
      "Usage: pnpm installation capture|check|migrate [installation.json]",
    );
  const url = process.env["DATABASE_URL"];
  if (!url) throw new Error("Set DATABASE_URL to the installation database");
  if (command === "capture") {
    await writeFile(
      file,
      JSON.stringify(await captureInstallation(host, options, url), null, 2) +
        "\n",
      { flag: "wx", mode: 0o600 },
    );
    console.log(`Recorded ${file}`);
  } else {
    const report = await checkUpgrade(
      JSON.parse(await readFile(file, "utf8")),
      host,
      options,
      url,
    );
    console.log(JSON.stringify(report, null, 2));
    if (!report.compatible) process.exitCode = 1;
    else if (command === "migrate") {
      const platform = createPlatform(url, host.plugins);
      try {
        await platform.migrate();
      } finally {
        await platform.close();
      }
      console.log("Migrations applied; capture a new manifest with this build");
    }
  }
}
