import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  LabelFields,
  LabelRecord,
  ListLabels,
  UpdateLabel,
} from "@owneverything/contracts";
import {
  ActionError,
  isManagedAgent,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { labels } from "./schema.ts";

/** Workspace-scoped, colored task labels (ADR 0046). */
export function installLabels({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const scope = (ctx: ActionContext) =>
    eq(labels.organizationId, ctx.organizationId);
  async function humansAndOperators(_: unknown, ctx: ActionContext) {
    if (await isManagedAgent(ctx))
      throw new ActionError(
        "FORBIDDEN",
        "Workspace labels are unavailable to managed agents",
      );
  }
  async function changed(ctx: ActionContext, label: z.infer<typeof LabelRecord>) {
    await bus.publish(
      {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        aggregateId: label.id,
        type: "projects.label.changed",
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload: { id: label.id, version: label.version },
      },
      { tx: ctx.tx },
    );
  }
  async function uniqueName(ctx: ActionContext, name: string, id?: string) {
    const [existing] = await ctx.tx
      .select({ id: labels.id })
      .from(labels)
      .where(and(scope(ctx), sql`lower(${labels.name}) = lower(${name})`));
    if (existing && existing.id !== id)
      throw new ActionError(
        "INVALID_INPUT",
        "A label with this name already exists in the workspace",
      );
  }
  actions.register("projects", {
    name: "projects.label.list",
    description:
      "List workspace task labels by ID; archived labels only when requested. Use after to paginate.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ListLabels,
    output: z.array(LabelRecord),
    authorize: async () => {},
    handler: async (input, ctx) =>
      (await ctx.tx
        .select()
        .from(labels)
        .where(
          and(
            scope(ctx),
            input.includeArchived ? undefined : eq(labels.archived, false),
            input.after ? gt(labels.id, input.after) : undefined,
          ),
        )
        .orderBy(labels.id)
        .limit(input.limit)).map((row) => LabelRecord.parse(row)),
  });
  actions.register("projects", {
    name: "projects.label.create",
    description:
      "Create a workspace label with a palette color. Names are unique per workspace, ignoring case.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    input: LabelFields,
    output: LabelRecord,
    authorize: humansAndOperators,
    handler: async (input, ctx) => {
      await ctx.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.label", ctx.organizationId])}, 0))`,
      );
      await uniqueName(ctx, input.name);
      const [row] = await ctx.tx
        .insert(labels)
        .values({ ...input, id: randomUUID(), organizationId: ctx.organizationId })
        .returning();
      const label = LabelRecord.parse(row);
      await changed(ctx, label);
      return label;
    },
  });
  actions.register("projects", {
    name: "projects.label.update",
    description:
      "Rename, recolor, describe or archive a label at the expected version. Archived labels stay on tasks but cannot be newly applied.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateLabel,
    output: LabelRecord,
    authorize: humansAndOperators,
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      await ctx.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.label", ctx.organizationId])}, 0))`,
      );
      if (fields.name !== undefined)
        await uniqueName(ctx, fields.name, id.toLowerCase());
      const [row] = await ctx.tx
        .update(labels)
        .set({
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.color !== undefined ? { color: fields.color } : {}),
          ...(fields.description !== undefined
            ? { description: fields.description }
            : {}),
          ...(fields.archived !== undefined ? { archived: fields.archived } : {}),
          version: sql`${labels.version} + 1`,
        })
        .where(and(scope(ctx), eq(labels.id, id), eq(labels.version, expectedVersion)))
        .returning();
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "Label missing or changed; refresh before saving",
        );
      const label = LabelRecord.parse(row);
      await changed(ctx, label);
      return label;
    },
  });
}
