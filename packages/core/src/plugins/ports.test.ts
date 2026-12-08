import { test } from "node:test";
import assert from "node:assert/strict";
import { definePort, PLUGIN_API_VERSION } from "@owneverything/contracts";
import { PluginRegistry } from "./registry.ts";
import { PortRegistry } from "./ports.ts";

const Greeter = definePort<{ greet(): string }>("example.greet", "experimental");
const manifest = (name: string, provides?: string[]) => ({
  name,
  version: "1.0.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  provides,
});

test("ports resolve the single declared adapter", () => {
  const plugins = new PluginRegistry();
  plugins.register(manifest("adapter", [Greeter.key]));
  const ports = new PortRegistry(plugins);
  assert.equal(ports.get(Greeter), undefined);
  ports.provide("adapter", Greeter, { greet: () => "hello" });
  assert.equal(ports.get(Greeter)?.greet(), "hello");
  assert.deepEqual(ports.describe(), [
    { key: "example.greet", plugin: "adapter" },
  ]);
});

test("ports reject undeclared and duplicate adapters", () => {
  const plugins = new PluginRegistry();
  plugins.register(manifest("first", [Greeter.key]));
  plugins.register(manifest("second", [Greeter.key]));
  plugins.register(manifest("silent"));
  const ports = new PortRegistry(plugins);
  assert.throws(
    () => ports.provide("silent", Greeter, { greet: () => "" }),
    /Undeclared port/,
  );
  ports.provide("first", Greeter, { greet: () => "" });
  assert.throws(
    () => ports.provide("second", Greeter, { greet: () => "" }),
    /already provided by "first"/,
  );
});

test("port keys must be prefixed", () => {
  assert.throws(() => definePort("unprefixed", "stable"), /Invalid port key/);
});
