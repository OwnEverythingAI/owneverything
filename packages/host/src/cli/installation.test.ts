import { test } from "node:test";
import assert from "node:assert/strict";
import { checkMigrationHistory, InstallationManifest } from "./installation.ts";
import { migrationPlan } from "@owneverything/core";
import { compareSurfaces } from "./api-compare.ts";
import type { ApiSurface } from "./api-surface.ts";

const first = { hash: "a".repeat(64), timestamp: 1 };
const second = { hash: "b".repeat(64), timestamp: 2 };
test("installation API metadata retains provided ports for upgrade checks", () => {
  const api = {
    $comment: "test installation",
    pluginApiVersion: "0.5.0",
    plugins: {
      adapter: {
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: ["example.custom-port"],
      },
    },
    actions: {},
    attributes: {},
    events: {},
  };
  const captured = InstallationManifest.shape.api.parse(api);
  const restored = InstallationManifest.shape.api.parse(
    JSON.parse(JSON.stringify(captured)),
  );
  assert.deepEqual(restored.plugins.adapter, api.plugins.adapter);
  const withoutPort = structuredClone(api);
  withoutPort.plugins.adapter.provides = [];
  assert.deepEqual(compareSurfaces(restored as ApiSurface, withoutPort), [
    {
      severity: "breaking",
      where: "plugin adapter",
      message: 'provides entry "example.custom-port" removed',
    },
  ]);
  const { provides: _, ...legacyPlugin } = api.plugins.adapter;
  const legacy = InstallationManifest.shape.api.parse({
    ...api,
    plugins: { adapter: legacyPlugin },
  });
  assert.equal(compareSurfaces(legacy as ApiSurface, api)[0]?.severity, "additive");
  assert.throws(() =>
    InstallationManifest.shape.api.parse({
      ...api,
      plugins: { adapter: { ...legacyPlugin, provides: [123] } },
    }),
  );
});
test("upgrade preflight allows append-only migrations and rejects edits, rollback and missing owners", () => {
  assert.deepEqual(
    checkMigrationHistory({ core: [first] }, { core: [first, second] }),
    [],
  );
  assert.match(
    checkMigrationHistory({ core: [first] }, { core: [second] }).join(),
    /mismatch/,
  );
  assert.match(
    checkMigrationHistory({ core: [first, second] }, { core: [first] }).join(),
    /mismatch/,
  );
  assert.match(
    checkMigrationHistory({ plugin_data: [first] }, {}).join(),
    /owner removed/,
  );
});
test("invalid manifests and uninspectable plugin migrations fail closed", () => {
  assert.throws(() => InstallationManifest.parse({ formatVersion: 99 }));
  assert.throws(
    () =>
      migrationPlan([
        {
          manifest: {
            name: "opaque",
            version: "1.0.0",
            apiVersion: "^0.5.0",
            entities: [],
            actions: [],
            permissions: [],
            publishes: [],
            subscribes: [],
          },
          install() {},
          async migrate() {},
        },
      ]),
    /no migrationsFolder/,
  );
});
