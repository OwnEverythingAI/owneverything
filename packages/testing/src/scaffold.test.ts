// The plugin scaffold's output must type-check and its contract test must pass
// with this harness. It is generated inside this package so that
// `@owneverything/testing` and the platform packages resolve as they would in
// a customer repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPlugin } from "@owneverything/host/cli";

const run = promisify(execFile);
function withoutTestContext() {
  const { NODE_TEST_CONTEXT: _nested, ...env } = process.env;
  return env;
}
const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("a scaffolded plugin type-checks and its generated contract test passes", async () => {
  await mkdir(join(packageRoot, ".tmp"), { recursive: true });
  const root = await mkdtemp(join(packageRoot, ".tmp", "scaffold-"));
  try {
    const created = await createPlugin("scaffold-check", { root });
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        extends: "../../../../tsconfig.base.json",
        include: ["src"],
      }),
    );
    await run(
      process.execPath,
      [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "--noEmit", "-p", root],
      { cwd: root },
    ).catch((error: { stdout?: string }) => {
      assert.fail(`Generated plugin does not type-check:\n${error.stdout}`);
    });
    const testFile = created.files.find((file) => file.endsWith(".test.ts"))!;
    const { stdout } = await run(
      process.execPath,
      ["--import", "tsx", "--test", "--test-reporter=tap", testFile],
      // Without NODE_TEST_CONTEXT the child reports as a standalone run.
      { cwd: root, env: withoutTestContext() },
    ).catch((error: { stdout?: string }) =>
      assert.fail(`Generated contract test failed:\n${error.stdout}`),
    );
    assert.match(stdout, /# fail 0/);
    assert.match(stdout, /# pass [12]/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
