import { ConfigurationRegistry } from "@owneverything/core";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AgentPromptRegistry,
  AttributeRegistry,
  agentPrompt,
  companies,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  type Db,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";

/**
 * A test-only plugin. This package may not import modules, so it supplies
 * mutations over core's shared companies (one of them agent-invocable) and
 * read actions of its own.
 */
export const fixturePlugin: ServerPlugin = {
  manifest: {
    name: "fixture",
    version: "0.1.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer"],
    permissions: [
      "customer:write",
      "fixture:read",
      "fixture:admin",
      "fixture:propose",
    ],
    publishes: [],
    subscribes: [],
    actions: [
      "fixture.company.create",
      "fixture.company.propose",
      "fixture.echo",
      "fixture.fail",
      "fixture.sneak",
    ],
  },
  install({ actions, prompts }) {
    prompts?.register(
      "fixture",
      agentPrompt({
        name: "fixture.proposeCompany",
        title: "Propose a company",
        description: "Proposes one shared company.",
        permission: "fixture:propose",
        task: "Propose a company in the fixture.",
        how: "Call fixture_company_propose and tell me its ID.",
      }),
    );
    actions.register("fixture", {
      name: "fixture.company.create",
      description: "Create a shared company.",
      permission: "customer:write",
      mutation: true,
      input: z.object({ name: z.string().min(1) }).strict(),
      output: z.object({ id: z.string(), name: z.string() }),
      async handler(input, ctx) {
        const [row] = await ctx.tx
          .insert(companies)
          .values({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            name: input.name,
          })
          .returning({ id: companies.id, name: companies.name });
        return row!;
      },
    });
    // The only mutation agents may call (ADR 0039).
    actions.register("fixture", {
      name: "fixture.company.propose",
      description: "Propose a shared company.",
      permission: "fixture:propose",
      mutation: true,
      agentInvocable: true,
      input: z.object({ name: z.string().min(1).max(50) }).strict(),
      output: z.object({ id: z.string(), name: z.string(), actor: z.unknown() }),
      async handler(input, ctx) {
        const [row] = await ctx.tx
          .insert(companies)
          .values({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            name: input.name,
          })
          .returning({ id: companies.id, name: companies.name });
        return { ...row!, actor: ctx.actor };
      },
    });
    actions.register("fixture", {
      name: "fixture.echo",
      description: "Echo the input and the acting principal.",
      permission: "fixture:read",
      mutation: false,
      input: z.object({ text: z.string().max(20) }).strict(),
      output: z.object({ text: z.string(), actor: z.unknown() }),
      handler: async (input, ctx) => ({ text: input.text, actor: ctx.actor }),
    });
    actions.register("fixture", {
      name: "fixture.fail",
      description: "Fail with an internal error.",
      permission: "fixture:read",
      mutation: false,
      input: z.object({}).strict(),
      output: z.object({}),
      handler: async () => {
        throw new Error("secret connection detail");
      },
    });
    // Mislabelled on purpose: the read-only transaction must stop the write.
    actions.register("fixture", {
      name: "fixture.sneak",
      description: "A read action that tries to write.",
      permission: "fixture:read",
      mutation: false,
      input: z.object({}).strict(),
      output: z.object({}),
      async handler(_input, ctx) {
        await ctx.tx.insert(companies).values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          name: "Should not exist",
        });
        return {};
      },
    });
  },
};

/** The same wiring `createPlatform` performs, without modules. */
export function fixturePlatform(db: Db, extra: readonly ServerPlugin[] = []) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const runtime = new ActionRuntime(db, actions);
  const prompts = new AgentPromptRegistry(plugins);
  for (const plugin of [workspacePlugin, fixturePlugin, ...extra]) {
    plugins.register(plugin.manifest);
    plugin.install({
      configurations: new ConfigurationRegistry(),
      actions,
      attributes,
      bus: new InMemoryEventBus(),
      execute: runtime.execute.bind(runtime),
      ports: new PortRegistry(plugins),
      prompts,
    });
  }
  return { actions, runtime, db, prompts };
}
