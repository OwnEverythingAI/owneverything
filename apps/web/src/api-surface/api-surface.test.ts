import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  compareSurfaces,
  driftReport,
  isBreakingBump,
  serializeSurface,
  type ApiSurface,
} from "@owneverything/host/cli";
import {
  buildReferenceSurface,
  readSnapshot,
  snapshotCommand,
  snapshotOptions,
  snapshotPath,
} from "./reference.ts";

const report = { snapshotPath, command: snapshotCommand };

test("the committed plugin API snapshot matches the default composition", async () => {
  // No database: createPlatform is lazy and describe() never connects.
  const current = await buildReferenceSurface();
  const drift = driftReport(await readSnapshot(), current, report);
  if (drift) assert.fail(drift);
  // Byte-for-byte too, so the generator stays the only writer.
  assert.ok(
    (await readFile(snapshotOptions.file, "utf8")) === serializeSurface(current),
    `The snapshot is not formatted as the generator writes it. Run \`${snapshotCommand}\`.`,
  );
});

test("the snapshot is deterministic", async () => {
  assert.equal(
    serializeSurface(await buildReferenceSurface()),
    serializeSurface(await buildReferenceSurface()),
  );
});

const object = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: "object", properties, required, additionalProperties: false });
const string = { type: "string" };

function surface(
  version = "0.5.0",
  input: unknown = object({ name: string }, ["name"]),
  output: unknown = object({ id: string }, ["id"]),
): ApiSurface {
  return {
    $comment: "test",
    pluginApiVersion: version,
    plugins: {
      demo: {
        entities: [],
        permissions: ["demo:write"],
        publishes: ["demo.thing.created"],
        subscribes: [],
        actions: ["demo.thing.create"],
      },
    },
    actions: {
      "demo.thing.create": {
        permission: "demo:write",
        mutation: true,
        input,
        output,
      },
    },
    attributes: {},
    events: {
      "demo.thing.created": { payload: object({ id: string }, ["id"]) },
    },
  };
}
const severities = (before: ApiSurface, after: ApiSurface) =>
  compareSurfaces(before, after).map((c) => `${c.severity} ${c.where}: ${c.message}`);

test("additive changes: new action, optional input field, output field, permission, event", () => {
  const base = surface();
  const next = surface(
    "0.5.0",
    object({ name: string, note: string }, ["name"]),
    object({ id: string, createdAt: string }, ["id", "createdAt"]),
  );
  next.plugins.demo!.permissions.push("demo:read");
  next.plugins.demo!.actions.push("demo.thing.list");
  next.plugins.demo!.publishes.push("demo.thing.changed");
  next.actions["demo.thing.list"] = {
    permission: "demo:read",
    mutation: false,
    input: object({}),
    output: { type: "array", items: string },
  };
  next.events["demo.thing.changed"] = { payload: object({}) };
  const changes = compareSurfaces(base, next);
  assert.ok(changes.length >= 7);
  assert.deepEqual(
    changes.filter((c) => c.severity === "breaking"),
    [],
  );
  const report = driftReport(base, next)!;
  assert.match(report, /Additive changes/);
  assert.match(report, /Run `pnpm api:snapshot`/);
  assert.doesNotMatch(report, /Bump PLUGIN_API_VERSION/);
});

test("breaking changes are classified and require a version bump", () => {
  type Mutate = (s: ApiSurface) => void;
  const setInput = (input: unknown): Mutate => (s) => {
    s.actions["demo.thing.create"]!.input = input;
  };
  const cases: [string, Mutate, RegExp, Mutate?][] = [
    ["removed action", (s) => delete s.actions["demo.thing.create"], /action demo.thing.create: removed/],
    ["renamed permission", (s) => (s.plugins.demo!.permissions = ["demo:edit"]), /permissions entry "demo:write" removed/],
    ["removed event", (s) => delete s.events["demo.thing.created"], /event demo.thing.created: removed/],
    ["new required input", setInput(object({ name: string, kind: string }, ["name", "kind"])), /input.kind: required field added/],
    [
      "input made required",
      setInput(object({ name: string, note: string }, ["name", "note"])),
      /input.note: field is now required/,
      setInput(object({ name: string, note: string }, ["name"])),
    ],
    ["input removed", setInput(object({})), /input.name: field removed/],
    ["output removed", (s) => (s.actions["demo.thing.create"]!.output = object({})), /output.id: field removed/],
    ["type changed", setInput(object({ name: { type: "number" } }, ["name"])), /type changed from string to number/],
    ["input enum narrowed", setInput(object({ name: { type: "string", enum: ["a"] } }, ["name"])), /enum restriction added/],
    ["output made nullable", (s) => (s.events["demo.thing.created"]!.payload = object({ id: { type: ["string", "null"] } }, ["id"])), /type widened/],
    ["input limit tightened", setInput(object({ name: { type: "string", maxLength: 10 } }, ["name"])), /maxLength/],
  ];
  for (const [label, mutate, expected, prepare] of cases) {
    const before = surface();
    prepare?.(before);
    const after = structuredClone(before);
    mutate(after);
    const found = severities(before, after).filter((c) => c.startsWith("breaking"));
    assert.ok(found.some((c) => expected.test(c)), `${label}: ${found.join("; ")}`);
    assert.match(driftReport(before, after)!, /Bump PLUGIN_API_VERSION/, label);
    const bumped = { ...after, pluginApiVersion: "0.6.0" };
    assert.doesNotMatch(driftReport(before, bumped)!, /Bump PLUGIN_API_VERSION/, label);
    const patched = { ...after, pluginApiVersion: "0.5.1" };
    assert.match(driftReport(before, patched)!, /Bump PLUGIN_API_VERSION/, label);
  }
});

test("nullable output variants are paired, so a new optional field stays additive", () => {
  const before = surface("0.5.0", undefined, { anyOf: [object({ id: string }, ["id"]), { type: "null" }] });
  const after = surface("0.5.0", undefined, {
    anyOf: [object({ id: string, note: string }, ["id"]), { type: "null" }],
  });
  assert.deepEqual(severities(before, after), [
    "additive action demo.thing.create output anyOf[0].note: field added",
  ]);
});

test("only a minor bump before 1.0, or a major bump after, crosses the breaking boundary", () => {
  assert.equal(isBreakingBump("0.5.0", "0.6.0"), true);
  assert.equal(isBreakingBump("0.5.0", "0.5.1"), false);
  assert.equal(isBreakingBump("0.5.0", "1.0.0"), true);
  assert.equal(isBreakingBump("1.2.0", "1.3.0"), false);
  assert.equal(isBreakingBump("1.2.0", "2.0.0"), true);
});
