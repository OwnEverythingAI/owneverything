import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { PLUGIN_API_VERSION, PluginManifest } from "@owneverything/contracts";

/** Where a repository keeps its composition; used only in generated instructions. */
export interface CreatePluginLayout {
  /** Directory the command resolves paths against. Defaults to the current directory. */
  root?: string;
  /** Default parent directory for new plugins, relative to `root`. */
  pluginsDirectory?: string;
  /** File holding the ordered server plugin list, relative to `root`. */
  pluginsFile?: string;
  /** File holding the role-permission map, relative to `root`. */
  rolePermissionsFile?: string;
}

export interface CreatedPlugin {
  name: string;
  exportName: string;
  directory: string;
  files: string[];
  nextSteps: string;
}

const usage =
  "Usage: pnpm create-plugin <name> [--dir <directory>]\n  <name>  lowercase, dash-separated plugin name, for example deal-approval";

/** `deal-approval` becomes `dealApproval`. */
export function pluginExportName(name: string): string {
  return name
    .split("-")
    .filter(Boolean)
    .map((part, index) =>
      index === 0 ? part : part[0]!.toUpperCase() + part.slice(1),
    )
    .join("");
}

async function exists(path: string) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function importPath(fromFile: string, toFile: string) {
  const path = relative(dirname(fromFile), toFile).split(sep).join("/");
  return path.startsWith(".") ? path : `./${path}`;
}

/** Write a new plugin skeleton, its contract test and its README. Never overwrites. */
export async function createPlugin(
  name: string,
  layout: CreatePluginLayout & { directory?: string } = {},
): Promise<CreatedPlugin> {
  if (!PluginManifest.shape.name.safeParse(name).success)
    throw new Error(
      `Invalid plugin name "${name}". Use lowercase letters, digits and dashes, starting with a letter.`,
    );
  const root = resolve(layout.root ?? process.cwd());
  const parent = layout.directory ?? layout.pluginsDirectory ?? "src/plugins";
  const directory = resolve(root, parent, name);
  for (const existing of [directory, `${directory}.ts`])
    if (await exists(existing))
      throw new Error(
        `${relative(root, existing)} already exists; choose another name or remove it first`,
      );

  const exportName = pluginExportName(name);
  const pluginsFile = layout.pluginsFile ?? "src/composition/server.ts";
  const rolePermissionsFile = layout.rolePermissionsFile ?? pluginsFile;
  const indexFile = join(directory, "index.ts");
  const files = {
    [indexFile]: indexSource(name, exportName),
    [join(directory, `${name}.test.ts`)]: testSource(name, exportName),
    [join(directory, "README.md")]: readmeSource(
      name,
      exportName,
      pluginsFile,
      rolePermissionsFile,
      importPath(resolve(root, pluginsFile), indexFile),
    ),
  };
  await mkdir(directory, { recursive: true });
  for (const [path, content] of Object.entries(files))
    await writeFile(path, content, { flag: "wx" });

  const shown = relative(root, directory).split(sep).join("/");
  return {
    name,
    exportName,
    directory,
    files: Object.keys(files),
    nextSteps: [
      `Created ${shown}/ (index.ts, ${name}.test.ts, README.md).`,
      "",
      "Next steps:",
      `  1. Write the rule in ${shown}/index.ts and declare what it uses in the manifest.`,
      `  2. Append ${exportName} to plugins in ${pluginsFile}, after ...corePlugins and the modules it extends.`,
      `  3. Add any permission its actions check to rolePermissions in ${rolePermissionsFile}.`,
      `  4. Exercise the rule in ${shown}/${name}.test.ts, then run it on a disposable database:`,
      "       DATABASE_URL=postgres://.../owneverything_test pnpm test",
      "  5. Run pnpm typecheck; review and release the plugin (a PR is optional).",
    ].join("\n"),
  };
}

/** `pnpm create-plugin <name> [--dir <directory>]`. Flags only; never prompts. */
export async function runCreatePluginCli(
  layout: CreatePluginLayout = {},
  args: readonly string[] = process.argv.slice(2),
) {
  try {
    let name: string | undefined;
    let directory: string | undefined;
    for (let index = 0; index < args.length; index++) {
      const arg = args[index]!;
      if (arg === "--help" || arg === "-h") {
        console.log(usage);
        return;
      } else if (arg === "--dir") {
        directory = args[++index];
        if (!directory) throw new Error("--dir needs a directory");
      } else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
      else if (name) throw new Error("Give exactly one plugin name");
      else name = arg;
    }
    if (!name) throw new Error("Give a plugin name");
    const created = await createPlugin(
      name,
      directory === undefined ? layout : { ...layout, directory },
    );
    console.log(created.nextSteps);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage);
    process.exitCode = 1;
  }
}

function indexSource(name: string, exportName: string) {
  return `import type { ServerPlugin } from "@owneverything/core";
// Uncomment these as the examples below need them:
// import { z } from "zod";
// import { ActionError } from "@owneverything/core";
// import { DealPatchFields } from "@owneverything/contracts";

/**
 * ${name}: describe the business rule this plugin adds.
 *
 * Import only @owneverything/core and @owneverything/contracts, never a
 * module's implementation. See docs/plugins.md for every extension point.
 */
export const ${exportName}: ServerPlugin = {
  manifest: {
    name: "${name}",
    version: "0.1.0",
    // The plugin API range this plugin was written and tested against. Keep
    // it a literal: an incompatible platform upgrade then fails composition.
    apiVersion: "^${PLUGIN_API_VERSION}",
    entities: [],
    // Permissions your actions check, plus the permission of each action you override.
    permissions: [],
    // Actions this plugin registers. Each name starts with "${name}.".
    actions: [],
    // Events this plugin publishes (each starts with "${name}.") and subscribes to.
    publishes: [],
    subscribes: [],
  },
  install({ actions, attributes, bus, execute }) {
    // Every extension point below is optional. Uncomment what you need and
    // declare what it uses in the manifest above.
    //
    // 1. Register an action. Add "${name}.note.create" to \`actions\` and
    //    "${name}:write" to \`permissions\`.
    // actions.register("${name}", {
    //   name: "${name}.note.create",
    //   description: "Explain what the action does for callers and agents",
    //   permission: "${name}:write",
    //   mutation: true,
    //   input: z.object({ eventId: z.string() }),
    //   output: z.object({ recorded: z.boolean() }),
    //   async handler(input, context) {
    //     // Write rows with context.tx. Never call external services here.
    //     return { recorded: true };
    //   },
    // });
    //
    // 2. Override an existing action. Add that action's permission (here
    //    "deal:write") to \`permissions\`. One override per action.
    // actions.override({
    //   plugin: "${name}",
    //   action: "crm.deal.update",
    //   async handler(input, context, next) {
    //     // Read input with a shared schema from @owneverything/contracts.
    //     const deal = DealPatchFields.parse(input);
    //     if (deal.stage === "won" && !deal.attributes?.["${name}.approved"])
    //       throw new ActionError("INVALID_INPUT", "Explain the rule");
    //     return next();
    //   },
    // });
    //
    // 3. Add a typed field to a shared record. Values are stored as
    //    attributes: { "${name}.approved": true }.
    // attributes.register("${name}", "deal", "approved", z.boolean());
    //
    // 4. React to an event after it commits. Add "crm.deal.won" to
    //    \`subscribes\`. Delivery is at least once, so call an action with a
    //    retry key derived from the event ID: a redelivery then does nothing.
    // bus.subscribe("crm.deal.won", async (event) => {
    //   await execute(
    //     "${name}.note.create",
    //     { eventId: event.id },
    //     {
    //       organizationId: event.organizationId,
    //       actor: { kind: "service", id: "${name}" },
    //       permissions: ["${name}:write"],
    //     },
    //     \`${name}:\${event.id}\`,
    //   );
    // });
  },
};
`;
}

function testSource(name: string, exportName: string) {
  return `// Contract test for the ${name} plugin. It runs the real platform runtime.
// Database tests skip without DATABASE_URL; point it at a disposable database:
//   DATABASE_URL=postgres://.../owneverything_test pnpm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { corePlugins } from "@owneverything/host/server";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { ${exportName} } from "./index.ts";

// Use the same order as your server composition: core plugins, the modules
// this plugin extends (for example the CRM server plugin), then this plugin.
const plugins = [...corePlugins, ${exportName}];

test("${name} installs against the current platform API", async () => {
  // Fails on an incompatible apiVersion, an undeclared action or permission,
  // or an override whose target does not exist.
  const platform = composePlatform(plugins);
  try {
    assert.ok(platform.actions.plugins.get("${name}"));
  } finally {
    await platform.close();
  }
});

test(
  "${name} works through real persisted actions",
  skipWithoutDatabase(),
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
    });
    try {
      // Pass your composition's rolePermissions to test the real role map.
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);
      // Replace this with calls that exercise the plugin, for example:
      //   await expectActionError(
      //     asOwner("crm.deal.create", { ... }),
      //     "INVALID_INPUT",
      //     /Explain the rule/,
      //   );
      const members = await asOwner("workspace.member.list", {});
      assert.ok(Array.isArray(members));
    } finally {
      await close();
    }
  },
);
`;
}

function readmeSource(
  name: string,
  exportName: string,
  pluginsFile: string,
  rolePermissionsFile: string,
  importFromComposition: string,
) {
  return `# ${name}

Describe the business rule this plugin adds, who asked for it, and which
actions or events it changes.

## Install

1. Import the plugin in \`${pluginsFile}\` and append it to \`plugins\`, after
   \`...corePlugins\` and the modules it extends:

   \`\`\`ts
   import { ${exportName} } from "${importFromComposition}";

   export const plugins = [...corePlugins, crm, ${exportName}];
   \`\`\`

2. Add every permission this plugin's actions check to the roles that need it
   in \`rolePermissions\` (\`${rolePermissionsFile}\`). Permissions used only by
   event subscribers belong to their service principal, not to a role.

## Test

\`${name}.test.ts\` uses \`@owneverything/testing\`. The composition check runs
without a database. Database tests skip unless \`DATABASE_URL\` is set, and the
harness refuses a database whose name does not contain \`test\` or
\`disposable\`:

\`\`\`sh
DATABASE_URL=postgres://.../owneverything_test pnpm test
\`\`\`

## Upgrades

\`apiVersion\` in \`index.ts\` is the plugin API range this plugin was tested
against. A platform upgrade outside that range fails composition and names this
plugin; review the release notes, update the plugin and its tests, then widen
the range.
`;
}
