import assert from "node:assert/strict";
import test from "node:test";
import {
  ActionRegistry,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  agentCallableActionsForPrincipal,
  personalAiCallableActionsForPrincipal,
  type Principal,
} from "@owneverything/core";
import { serverPlugin as documents } from "./server.ts";

test("documents.space.create is exposed for Personal AI Connections and blocked for autonomous managed agents and viewers", () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();

  plugins.register(documents.manifest);
  documents.install({
    actions,
    configurations: new ConfigurationRegistry(),
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: async () => {
      throw new Error("not used");
    },
    ports: new PortRegistry(plugins),
  });

  const def = actions.get("documents.space.create");
  assert.ok(def);
  assert.equal(def.riskTier, "internal_write");
  assert.equal(def.agentInvocable, true);
  assert.equal(def.managedAgentCallable, false);
  assert.equal(def.personalAiCallable, true);
  assert.equal(def.permission, "documents:write");

  const editorPersonalAi: Principal = {
    organizationId: "org-1",
    actor: {
      kind: "user",
      id: "user-editor",
      personalAi: { tokenId: "tok-1", name: "Personal AI", authMethod: "oauth" },
    },
    permissions: ["documents:read", "documents:write"],
  };
  const viewerPersonalAi: Principal = {
    organizationId: "org-1",
    actor: {
      kind: "user",
      id: "user-viewer",
      personalAi: { tokenId: "tok-2", name: "Viewer AI", authMethod: "token" },
    },
    permissions: ["documents:read"],
  };
  const managedAgent: Principal = {
    organizationId: "org-1",
    actor: { kind: "agent", id: "agent:writer", runId: "run-1" },
    permissions: ["documents:read", "documents:write"],
    managedAgent: true,
  };

  assert.ok(
    personalAiCallableActionsForPrincipal(actions, editorPersonalAi).some(
      (a) => a.name === "documents.space.create",
    ),
  );
  assert.ok(
    !personalAiCallableActionsForPrincipal(actions, viewerPersonalAi).some(
      (a) => a.name === "documents.space.create",
    ),
  );
  assert.ok(
    !agentCallableActionsForPrincipal(actions, managedAgent).some(
      (a) => a.name === "documents.space.create",
    ),
  );
  assert.deepEqual(actions.get("documents.space.share").governanceCategories, [
    "compliance",
  ]);
  assert.deepEqual(
    actions.get("documents.revision.restore").governanceCategories,
    ["destructive"],
  );
});
