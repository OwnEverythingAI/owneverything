import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DealSavedView,
  DealViewFields,
  DeleteDealView,
  UpdateDealView,
} from "@owneverything/contracts";
import {
  ActionError,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { dealViews } from "./schema.ts";
import { publishChanged, stale } from "./shared.ts";

/** Personal deal filters with ADR 0027 semantics: owner-only, versioned, queried live. */
export function installDealViews({ actions, bus }: Parameters<ServerPlugin["install"]>[0]) {
  const personal = async (_: unknown, ctx: ActionContext) => {
    await requireWorkspaceMember(ctx);
  };
  const owner = (ctx: ActionContext, id?: string) =>
    and(
      eq(dealViews.organizationId, ctx.organizationId),
      eq(dealViews.userId, ctx.actor.id),
      id ? eq(dealViews.id, id) : undefined,
    );
  const base = { permission: "deal:read", authorize: personal };
  actions.register("crm", {
    ...base,
    name: "crm.dealView.list",
    description: "List your saved deal views. Other people's views are never visible.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: z.array(DealSavedView),
    handler: async (_input, ctx) =>
      z
        .array(DealSavedView)
        .parse(
          await ctx.tx
            .select()
            .from(dealViews)
            .where(owner(ctx))
            .orderBy(asc(dealViews.name), asc(dealViews.id))
            .limit(100),
        ),
  });
  actions.register("crm", {
    ...base,
    name: "crm.dealView.create",
    description: "Save personal deal filters. Results are always queried afresh.",
    mutation: true,
    riskTier: "internal_write",
    input: DealViewFields,
    output: DealSavedView,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .insert(dealViews)
        .values({
          organizationId: ctx.organizationId,
          userId: ctx.actor.id,
          id: randomUUID(),
          ...input,
        })
        .returning();
      await publishChanged(bus, ctx, "dealView", row!);
      return DealSavedView.parse(row);
    },
  });
  actions.register("crm", {
    ...base,
    name: "crm.dealView.update",
    description: "Replace one of your saved deal views using an expected version.",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateDealView,
    output: DealSavedView,
    handler: async ({ id, expectedVersion, ...input }, ctx) => {
      const [row] = await ctx.tx
        .update(dealViews)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.layout !== undefined ? { layout: input.layout } : {}),
          ...(input.filters !== undefined ? { filters: input.filters } : {}),
          version: expectedVersion + 1,
        })
        .where(and(owner(ctx, id), eq(dealViews.version, expectedVersion)))
        .returning();
      if (!row) stale();
      await publishChanged(bus, ctx, "dealView", row);
      return DealSavedView.parse(row);
    },
  });
  actions.register("crm", {
    ...base,
    name: "crm.dealView.delete",
    description: "Delete one of your saved deal views. Deals are unchanged.",
    mutation: true,
    riskTier: "internal_write",
    input: DeleteDealView,
    output: z.object({ id: z.uuid() }),
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .delete(dealViews)
        .where(and(owner(ctx, input.id), eq(dealViews.version, input.expectedVersion)))
        .returning();
      if (!row) {
        const [exists] = await ctx.tx.select().from(dealViews).where(owner(ctx, input.id));
        if (!exists) throw new ActionError("NOT_FOUND", "Saved view is unavailable");
        stale();
      }
      await publishChanged(bus, ctx, "dealView", { id: row.id, version: row.version + 1 }, {
        deleted: true,
      });
      return { id: row.id };
    },
  });
}
