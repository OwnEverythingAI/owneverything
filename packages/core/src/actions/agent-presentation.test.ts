import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import { PluginRegistry } from "../plugins/registry.ts";
import { ActionRegistry, type ActionDefinition } from "./registry.ts";

const Page = z.object({ rows: z.array(z.object({ id: z.string(), note: z.string() })) });
const Input = z.strictObject({ limit: z.number().int().default(50) });

/** The row's fields in a page schema as `describe()` publishes it. */
const rowFields = (schema: unknown) =>
  (schema as { properties: { rows: { items: { properties: object } } } }).properties.rows
    .items.properties;

function registry() {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "demo",
    version: "1.0.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["demo:read"],
    publishes: [],
    subscribes: [],
    actions: ["demo.item.search", "demo.item.create", "demo.item.detail"],
  });
  return new ActionRegistry(plugins);
}

const read = (
  agent: ActionDefinition<z.infer<typeof Input>, z.infer<typeof Page>>["agent"],
): ActionDefinition<z.infer<typeof Input>, z.infer<typeof Page>> => ({
  name: "demo.item.search",
  description: "Find items.",
  permission: "demo:read",
  mutation: false,
  ...(agent ? { agent } : {}),
  input: Input,
  output: Page,
  handler: async () => ({ rows: [] }),
});

test("an action describes how it is presented to an AI client, apart from its contract", () => {
  const actions = registry();
  actions.register(
    "demo",
    read({
      alwaysLoad: true,
      defaults: { limit: 20 },
      output: z.object({ rows: z.array(z.object({ id: z.string() })) }),
      present: (page) => ({ rows: page.rows.map(({ id }) => ({ id })) }),
    }),
  );
  const [described] = actions.describe();
  assert.deepEqual(described!.agent.defaults, { limit: 20 });
  assert.equal(described!.agent.presents, true);
  assert.equal(described!.agent.alwaysLoad, true);
  assert.deepEqual(
    Object.keys(
      rowFields(described!.agent.outputSchema),
    ),
    ["id"],
  );
  // The action's own schemas are what they were.
  assert.equal(
    (described!.inputSchema as unknown as { properties: { limit: { default: number } } })
      .properties.limit.default,
    50,
  );
  assert.deepEqual(
    Object.keys(
      rowFields(described!.outputSchema),
    ),
    ["id", "note"],
  );
});

test("an action without a presentation describes none", () => {
  const actions = registry();
  actions.register("demo", read(undefined));
  assert.deepEqual(actions.describe()[0]!.agent, {
    defaults: {},
    presents: false,
    outputSchema: null,
    alwaysLoad: false,
  });
});

test("a presentation that cannot be honoured is refused at registration", () => {
  const output = z.object({ rows: z.array(z.object({ id: z.string() })) });
  const present = () => ({ rows: [] });
  // present and output are declared together.
  assert.throws(() => registry().register("demo", read({ present })), /declared together/);
  assert.throws(() => registry().register("demo", read({ output })), /declared together/);
  // A default names an input field.
  assert.throws(
    () =>
      registry().register(
        "demo",
        read({ defaults: { size: 5 } as unknown as { limit: number } }),
      ),
    /agent default size is not an input field/,
  );
  // The tool's own detail argument must not shadow an input field.
  assert.throws(
    () =>
      registry().register("demo", {
        ...read({ present, output }),
        name: "demo.item.detail",
        input: z.strictObject({ detail: z.string().optional() }),
      } as never),
    /without a detail field/,
  );
  // Defaults and presentation shape what a model reads; a change is not a read.
  assert.throws(
    () =>
      registry().register("demo", {
        ...read({ defaults: { limit: 5 } }),
        name: "demo.item.create",
        mutation: true,
      }),
    /apply to read actions/,
  );
  // A mutation may still ask to stay loaded.
  registry().register("demo", {
    ...read({ alwaysLoad: true }),
    name: "demo.item.create",
    mutation: true,
  });
});
