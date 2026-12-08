import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { migratePlugin } from "@owneverything/core";
import { defineEvent } from "@owneverything/contracts";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { manifest } from "./manifest.js";
export const events = [
  defineEvent("customer-notes.created", z.object({ id: z.string() })),
];
const migrationsFolder = fileURLToPath(new URL("./drizzle", import.meta.url));
export const serverPlugin = {
  manifest,
  migrationsFolder,
  migrate: (db) => migratePlugin(db, manifest.name, migrationsFolder),
  install({ actions, bus }) {
    actions.register(manifest.name, {
      name: "customer-notes.create",
      description: "EXTERNAL_PLUGIN_SERVER_ONLY: create a durable note",
      permission: "customer-notes:write",
      mutation: true,
      input: z.object({ text: z.string().min(1) }),
      output: z.object({ id: z.string(), text: z.string() }),
      async handler(input, ctx) {
        const id = randomUUID();
        await ctx.tx.execute(
          sql`insert into customer_notes (id, organization_id, text) values (${id}, ${ctx.organizationId}, ${input.text})`,
        );
        await bus.publish(
          {
            id: randomUUID(),
            occurredAt: new Date().toISOString(),
            type: events[0].type,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            aggregateId: id,
            payload: { id },
          },
          { tx: ctx.tx },
        );
        return { id, text: input.text };
      },
    });
    actions.register(manifest.name, {
      name: "customer-notes.list",
      description: "List this workspace's notes",
      permission: "customer-notes:read",
      mutation: false,
      input: z.object({}),
      output: z.array(z.object({ id: z.string(), text: z.string() })),
      async handler(_input, ctx) {
        return [
          ...(await ctx.tx.execute(
            sql`select id, text from customer_notes where organization_id = ${ctx.organizationId} order by id`,
          )),
        ];
      },
    });
  },
};
