import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ActionRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
} from "@owneverything/core";
import { serverPlugin as projects } from "./server.ts";

test("projects.workflow.publish and projects.workflow.revert declare destructive governanceCategories", () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();

  plugins.register(projects.manifest);
  projects.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: async () => {
      throw new Error("not used");
    },
    ports: new PortRegistry(plugins),
  });

  assert.deepEqual(
    actions.get("projects.workflow.publish").governanceCategories,
    ["destructive"],
  );
  assert.deepEqual(
    actions.get("projects.workflow.revert").governanceCategories,
    ["destructive"],
  );
});
