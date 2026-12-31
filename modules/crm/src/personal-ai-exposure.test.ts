import assert from "node:assert/strict";
import test from "node:test";
import {
  ActionRegistry,
  AttributeRegistry,
  InMemoryEventBus,
  PluginRegistry,
  agentCallableActions,
  personalAiCallableActions,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import { registerCrmActions } from "./server.ts";

test("CRM workspace modeling actions are Personal-AI-callable and blocked for autonomous agents", () => {
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  const actions = new ActionRegistry(plugins);
  registerCrmActions(actions, new AttributeRegistry(plugins), new InMemoryEventBus());

  const byName = new Map(actions.describe().map((a) => [a.name, a]));
  const personalNames = new Set(personalAiCallableActions(actions).map((a) => a.name));
  const agentNames = new Set(agentCallableActions(actions).map((a) => a.name));

  const internalModelingActions = [
    "crm.object.create",
    "crm.object.update",
    "crm.attribute.create",
    "crm.attribute.update",
  ];
  for (const name of internalModelingActions) {
    const desc = byName.get(name);
    assert.ok(desc, `Expected action ${name} to be registered`);
    assert.equal(desc.riskTier, "internal_write", `${name} should be internal_write`);
    assert.equal(desc.permission, "configuration:publish", `${name} must still require configuration:publish`);
    assert.equal(personalNames.has(name), true, `${name} should be Personal-AI-callable`);
    assert.equal(agentNames.has(name), false, `${name} must not be agentInvocable`);
  }

  const adminModelingActions = [
    "crm.object.archive",
    "crm.attribute.archive",
    "crm.configuration.publish",
    "crm.configuration.revert",
  ];
  for (const name of adminModelingActions) {
    const desc = byName.get(name);
    assert.ok(desc, `Expected action ${name} to be registered`);
    assert.equal(desc.riskTier, "admin", `${name} should remain admin riskTier`);
    assert.equal(desc.permission, "configuration:publish", `${name} must still require configuration:publish`);
    assert.equal(personalNames.has(name), true, `${name} should be Personal-AI-callable`);
    assert.equal(agentNames.has(name), false, `${name} must not be agentInvocable`);
  }
});
