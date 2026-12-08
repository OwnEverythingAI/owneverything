import { z } from "zod";
import { PluginManifest } from "@owneverything/contracts";

const names = z.array(z.string().min(1)).default([]);
export const PluginPackages = z.strictObject({
  formatVersion: z.literal(1),
  plugins: z
    .array(
      z.strictObject({
        package: z
          .string()
          .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/)
          .refine(
            (name) => !name.startsWith("@owneverything/"),
            "Platform packages are not customer plugins",
          ),
        name: PluginManifest.shape.name,
        version: z.string().regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
        archive: z.string().regex(/^vendor\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.tgz$/),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        web: z.boolean().default(false),
        grants: z
          .strictObject({ owner: names, editor: names, viewer: names })
          .default({ owner: [], editor: [], viewer: [] }),
      }),
    )
    .superRefine((plugins, ctx) => {
      for (const key of ["package", "name", "archive"] as const) {
        const seen = new Set<string>();
        for (const plugin of plugins) {
          if (seen.has(plugin[key]))
            ctx.addIssue({
              code: "custom",
              message: `Duplicate plugin ${key}: ${plugin[key]}`,
            });
          seen.add(plugin[key]);
        }
      }
    }),
});
export type PluginPackages = z.infer<typeof PluginPackages>;

/** Only these two generated files are imported by the app. The web file never imports server code. */
export function generatePluginComposition(manifest: PluginPackages) {
  const header =
    "// Generated from plugins.json by pnpm plugins prepare. Do not edit.\n";
  const server =
    header +
    'import type { ServerPlugin } from "@owneverything/core";\nimport type { EventDefinition } from "@owneverything/contracts";\n' +
    manifest.plugins
      .map(
        (p, i) =>
          `import { serverPlugin as plugin${i}, events as events${i} } from ${JSON.stringify(`${p.package}/server`)};`,
      )
      .join("\n") +
    `\nexport const installedPlugins: ServerPlugin[] = [${manifest.plugins.map((_, i) => `plugin${i}`).join(", ")}];\n` +
    `export const installedEvents: EventDefinition[] = [${manifest.plugins.map((_, i) => `...events${i}`).join(", ")}];\n` +
    `export const installedModuleNames: string[] = ${JSON.stringify(manifest.plugins.filter((p) => p.web).map((p) => p.name))};\n` +
    `export const installedGrants = ${JSON.stringify(Object.fromEntries(["owner", "editor", "viewer"].map((role) => [role, [...new Set(manifest.plugins.flatMap((p) => p.grants[role as keyof typeof p.grants]))]])), null, 2)};\n`;
  const webPlugins = manifest.plugins
    .map((p, i) => ({ ...p, index: i }))
    .filter((p) => p.web);
  const web =
    header +
    'import type { WebModule } from "@owneverything/core/web";\n' +
    webPlugins
      .map(
        (p) =>
          `import { webModule as module${p.index} } from ${JSON.stringify(`${p.package}/web`)};`,
      )
      .join("\n") +
    `\nexport const installedModules: WebModule[] = [${webPlugins.map((p) => `module${p.index}`).join(", ")}];\n`;
  const checkedWeb =
    web +
    webPlugins
      .map(
        (p) =>
          `if (module${p.index}.manifest.name !== ${JSON.stringify(p.name)} || module${p.index}.manifest.version !== ${JSON.stringify(p.version)}) throw new Error("Plugin web identity/version differs from plugins.json");`,
      )
      .join("\n") +
    "\n";
  return { server, web: checkedWeb };
}

/** Runs in the candidate's dependency graph, so the candidate API decides compatibility. */
export function pluginCheckSource(manifest: PluginPackages) {
  return `import assert from "node:assert/strict";
import { createPlatform } from "@owneverything/host/server";
import { migrationPlan } from "@owneverything/core";
import { serverHost } from "../src/composition/server.ts";
import { installedPlugins, installedEvents } from "../src/composition/plugins.server.ts";
const expected: Array<{ name: string; version: string; grants: Record<string, string[]> }> = ${JSON.stringify(manifest.plugins.map(({ name, version, grants }) => ({ name, version, grants })))};
assert.equal(installedPlugins.length, expected.length);
for (const [i, plugin] of installedPlugins.entries()) {
  const entry = expected[i]!;
  assert.equal(plugin.manifest.name, entry.name, "Plugin identity does not match plugins.json");
  assert.equal(plugin.manifest.version, entry.version, "Plugin version does not match plugins.json");
  assert.ok(serverHost.plugins.includes(plugin), "Plugin is missing from server composition");
  for (const [role, grants] of Object.entries(entry.grants)) {
    for (const permission of grants) {
      assert.ok(plugin.manifest.permissions.includes(permission), "Undeclared plugin grant: " + permission);
      assert.ok(serverHost.rolePermissions[role as keyof typeof serverHost.rolePermissions].includes(permission), "Grant missing from composition");
    }
  }
  for (const event of plugin.manifest.publishes) {
    assert.ok(installedEvents.some(e => e.type === event), "Missing event schema: " + event);
  }
}
const platform = createPlatform("postgres://localhost/unused_plugin_check", serverHost.plugins);
try {
  migrationPlan(serverHost.plugins);
  console.log("Plugin composition, API compatibility, grants and migration files verified");
} finally { await platform.close(); }
`;
}
