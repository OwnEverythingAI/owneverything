import assert from "node:assert/strict";
import test from "node:test";
import {
  ActionRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  agentCallableActions,
  personalAiCallableActions,
} from "@owneverything/core";
import { createCaptureServerPlugin, manifest } from "./server.ts";

test("Capture form create/update are Personal-AI-callable while public/service actions stay blocked", () => {
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  const actions = new ActionRegistry(plugins);
  const plugin = createCaptureServerPlugin();
  plugin.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus: new InMemoryEventBus(),
    execute: async () => {
      throw new Error("not executed in unit test");
    },
    ports: new PortRegistry(plugins),
    workers: new WorkerLoopRegistry(plugins),
  });

  const byName = new Map(actions.describe().map((a) => [a.name, a]));
  const personalNames = new Set(personalAiCallableActions(actions).map((a) => a.name));
  const agentNames = new Set(agentCallableActions(actions).map((a) => a.name));

  for (const name of ["capture.form.create", "capture.form.update"]) {
    const desc = byName.get(name);
    assert.ok(desc, `Expected action ${name} to be registered`);
    assert.equal(desc.riskTier, "internal_write", `${name} should be internal_write`);
    assert.equal(desc.permission, "capture:write", `${name} must still require capture:write`);
    assert.equal(personalNames.has(name), true, `${name} should be Personal-AI-callable`);
    assert.equal(agentNames.has(name), false, `${name} must not be agentInvocable`);
  }

  const serviceOnlyActions = [
    "capture.public.form.get",
    "capture.public.submit",
    "capture.public.confirm",
    "capture.doi.claim",
    "capture.doi.finish",
    "capture.submission.getForSync",
    "capture.submission.recordSync",
    "capture.submission.retryCrmSync",
  ];
  for (const name of serviceOnlyActions) {
    assert.equal(
      personalNames.has(name),
      false,
      `${name} must remain off the Personal AI surface`,
    );
  }
});
