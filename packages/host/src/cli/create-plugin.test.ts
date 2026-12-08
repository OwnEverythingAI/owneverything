import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import { corePlugins } from "../server/host.ts";
import { createPlatform } from "../server/platform.ts";
import { createPlugin, pluginExportName, runCreatePluginCli } from "./create-plugin.ts";

async function scratch() {
  return mkdtemp(join(tmpdir(), "owneverything-create-plugin-"));
}

test("writes a plugin that installs against the current platform API", async () => {
  const root = await scratch();
  try {
    const created = await createPlugin("renewal-policy", {
      root,
      pluginsFile: "src/composition/server.ts",
    });
    const directory = join(root, "src/plugins/renewal-policy");
    assert.equal(created.exportName, "renewalPolicy");
    assert.deepEqual(created.files.sort(), [
      join(directory, "README.md"),
      join(directory, "index.ts"),
      join(directory, "renewal-policy.test.ts"),
    ]);
    const index = await readFile(join(directory, "index.ts"), "utf8");
    assert.ok(index.includes(`apiVersion: "^${PLUGIN_API_VERSION}"`));
    for (const point of [
      "actions.register(",
      "actions.override(",
      "attributes.register(",
      "bus.subscribe(",
      "await execute(",
    ])
      assert.ok(index.includes(point), point);
    const readme = await readFile(join(directory, "README.md"), "utf8");
    assert.ok(readme.includes('from "../plugins/renewal-policy/index.ts"'));
    assert.match(created.nextSteps, /src\/composition\/server\.ts/);

    const module = (await import(
      pathToFileURL(join(directory, "index.ts")).href
    )) as { renewalPolicy: ServerPlugin };
    const platform = createPlatform("postgres://unused:unused@localhost/unused", [
      ...corePlugins,
      module.renewalPolicy,
    ]);
    try {
      assert.equal(
        platform.actions.plugins.get("renewal-policy")?.apiVersion,
        `^${PLUGIN_API_VERSION}`,
      );
    } finally {
      await platform.close();
    }

    await assert.rejects(
      createPlugin("renewal-policy", { root }),
      /already exists/,
    );
    await mkdir(join(root, "src/plugins"), { recursive: true });
    await writeFile(join(root, "src/plugins/single-file.ts"), "");
    await assert.rejects(createPlugin("single-file", { root }), /already exists/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects names the manifest would reject and unknown flags", async () => {
  const root = await scratch();
  try {
    for (const name of ["Deal", "1deal", "deal_policy", "deal policy", ""])
      await assert.rejects(createPlugin(name, { root }), /Invalid plugin name/);
    assert.equal(pluginExportName("a-1b--c"), "a1bC");
    const previous = process.exitCode;
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(...args);
    try {
      await runCreatePluginCli({ root }, ["good-name", "--force"]);
      assert.equal(process.exitCode, 1);
      assert.match(String(errors[0]), /Unknown option --force/);
    } finally {
      console.error = original;
      process.exitCode = previous;
    }
    await runCreatePluginCli({ root }, ["--dir", "plugins", "flagged"]);
    assert.ok(await readFile(join(root, "plugins/flagged/index.ts"), "utf8"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
