import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PluginPackages,
  generatePluginComposition,
} from "./plugin-manifest.ts";
import { preparePluginInstallation } from "./plugin-installer.ts";

const entry = {
  package: "@example/notes",
  name: "notes",
  version: "1.0.0",
  archive: "vendor/notes.tgz",
  sha256: "a".repeat(64),
  web: true,
  grants: { owner: ["notes:write"] },
};
test("package manifest rejects ambiguous identities, mutable versions and escaping paths", () => {
  for (const change of [
    { archive: "../notes.tgz" },
    { version: "^1.0.0" },
    { package: "@owneverything/core" },
    { package: 'notes\";process.exit()' },
    { sha256: "bad" },
  ])
    assert.equal(
      PluginPackages.safeParse({
        formatVersion: 1,
        plugins: [{ ...entry, ...change }],
      }).success,
      false,
    );
  assert.equal(
    PluginPackages.safeParse({ formatVersion: 1, plugins: [entry, entry] })
      .success,
    false,
  );
});
test("browser composition cannot reach package server code; grants are explicit", () => {
  const manifest = PluginPackages.parse({ formatVersion: 1, plugins: [entry] });
  const generated = generatePluginComposition(manifest);
  assert.match(generated.server, /@example\/notes\/server/);
  assert.match(generated.web, /@example\/notes\/web/);
  assert.doesNotMatch(generated.web, /\/server|notes:write/);
  assert.deepEqual(manifest.plugins[0]!.grants, {
    owner: ["notes:write"],
    editor: [],
    viewer: [],
  });
});
test("bad checksums and failed preparations leave source and existing destinations intact", async () => {
  const work = await mkdtemp(join(tmpdir(), "plugin-installer-"));
  const source = join(work, "source"),
    candidate = join(work, "candidate");
  await mkdir(join(source, "vendor"), { recursive: true });
  const original = JSON.stringify({ formatVersion: 1, plugins: [entry] });
  await writeFile(join(source, "plugins.json"), original);
  await writeFile(join(source, "vendor/notes.tgz"), "corrupted");
  try {
    await assert.rejects(
      preparePluginInstallation(source, candidate),
      /checksum mismatch/,
    );
    assert.equal(
      await readFile(join(source, "plugins.json"), "utf8"),
      original,
    );
    await assert.rejects(readFile(join(candidate, "package.json")), /ENOENT/);
    await writeFile(
      join(source, "plugins.json"),
      JSON.stringify({ formatVersion: 1, plugins: [] }),
    );
    await mkdir(candidate);
    await writeFile(join(candidate, "keep"), "keep");
    await assert.rejects(
      preparePluginInstallation(source, candidate),
      /EEXIST/,
    );
    assert.equal(await readFile(join(candidate, "keep"), "utf8"), "keep");
    await rm(candidate, { recursive: true });
    await assert.rejects(
      preparePluginInstallation(source, candidate),
      /ENOENT/,
    );
    await assert.rejects(readFile(join(candidate, "plugins.json")), /ENOENT/);
    await assert.rejects(
      preparePluginInstallation(source, join(source, "candidate")),
      /outside/,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
