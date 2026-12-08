import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import { PluginRegistry } from "../plugins/registry.ts";
import {
  ActionRegistry,
  AttributeRegistry,
  type ActionContext,
} from "./registry.ts";

function setup() {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    actions: ["sample.run"],
    permissions: ["sample:write"],
  });
  plugins.register({
    name: "customer",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    permissions: ["sample:write"],
  });
  const actions = new ActionRegistry(plugins);
  const context = {
    organizationId: "org",
    actor: { kind: "agent", id: "agent-1" },
    permissions: ["sample:write"],
    tx: {},
  } as unknown as ActionContext; // Handler-only tests never access a database.
  let calls = 0;
  actions.register("sample", {
    name: "sample.run",
    description: "A test action",
    permission: "sample:write",
    mutation: true,
    input: z.strictObject({ name: z.string() }),
    output: z.string(),
    handler: async (input) => {
      calls++;
      return input.name;
    },
  });
  return { plugins, actions, context, calls: () => calls };
}

test("discoverable schemas and explicit overrides preserve validation and permissions", async () => {
  const { actions, context, calls } = setup();
  actions.override({
    plugin: "customer",
    action: "sample.run",
    handler: async (_input, _ctx, next) => `${await next()}!`,
  });
  assert.equal(
    await actions.invoke("sample.run", { name: "hello" }, context),
    "hello!",
  );
  await assert.rejects(
    actions.invoke(
      "sample.run",
      { name: "hello" },
      { ...context, permissions: [] },
    ),
    /Missing permission/,
  );
  await assert.rejects(actions.invoke("sample.run", { name: 4 }, context));
  assert.equal(calls(), 1);
  assert.equal(actions.describe()[0]?.override, "customer");
  assert.equal(actions.describe()[0]?.inputSchema.type, "object");
});

test("describe documents input fields of schemas that normalize values", () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    actions: ["sample.invite"],
    permissions: ["sample:write"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.invite",
    description: "Normalizes email before handling",
    permission: "sample:write",
    mutation: true,
    input: z.strictObject({
      email: z.email().transform((v) => v.toLowerCase()),
    }),
    output: z.object({ email: z.string().transform((v) => v.trim()) }),
    handler: async (input) => input,
  });
  const [described] = actions.describe();
  assert.deepEqual(Object.keys(described?.inputSchema.properties ?? {}), [
    "email",
  ]);
  assert.equal(described?.outputSchema.type, "object");
});

test("ambiguous overrides, undeclared registrations, and multiple next calls fail", async () => {
  const { actions, context, calls } = setup();
  actions.override({
    plugin: "customer",
    action: "sample.run",
    handler: async (_input, _ctx, next) => {
      await next();
      return next();
    },
  });
  assert.throws(
    () =>
      actions.override({
        plugin: "customer",
        action: "sample.run",
        handler: async () => "x",
      }),
    /Ambiguous/,
  );
  await assert.rejects(
    actions.invoke("sample.run", { name: "hello" }, context),
    /only once/,
  );
  assert.equal(calls(), 1);
  assert.throws(
    () =>
      actions.register("customer", {
        name: "sample.other",
        description: "",
        permission: "sample:write",
        mutation: false,
        input: z.string(),
        output: z.string(),
        handler: async (x) => x,
      }),
    /Undeclared/,
  );
});

test("override output remains subject to the original action schema", async () => {
  const { actions, context } = setup();
  actions.override({
    plugin: "customer",
    action: "sample.run",
    handler: async () => 42,
  });
  await assert.rejects(
    actions.invoke("sample.run", { name: "hello" }, context),
  );
});

test("namespaced attributes reject unknown fields, invalid values, and duplicates", () => {
  const { plugins } = setup();
  const attributes = new AttributeRegistry(plugins);
  attributes.register("customer", "deal", "approved", z.boolean());
  attributes.validate("deal", { "customer.approved": true });
  assert.throws(() =>
    attributes.validate("deal", { "customer.approved": "yes" }),
  );
  assert.throws(
    () => attributes.validate("company", { "customer.approved": true }),
    /Unknown/,
  );
  assert.throws(
    () => attributes.register("customer", "deal", "approved", z.boolean()),
    /Duplicate/,
  );
  assert.equal(attributes.describe().length, 1);
});
