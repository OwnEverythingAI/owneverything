import { randomUUID } from "node:crypto";
import { and, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ChannelId,
  ChannelRecord,
  ChannelServiceGrant,
  MessageRecord,
  ServiceChannelPage,
  ServiceMessage,
  SetChannelService,
} from "@owneverything/contracts";
import { channel } from "./access.ts";
import { channels, channelServices, messages } from "./schema.ts";

function service(ctx: ActionContext) {
  if (ctx.actor.kind !== "service")
    throw new ActionError("FORBIDDEN", "A service principal is required");
}
async function manage(id: string, ctx: ActionContext, write = false) {
  const row = await channel(id, ctx, write);
  if (row.visibility === "direct" || row.ownerId !== ctx.actor.id)
    throw new ActionError(
      "FORBIDDEN",
      "Only the channel owner can manage service publishers",
    );
  return row;
}
async function activeOwner(
  row: typeof channels.$inferSelect,
  ctx: ActionContext,
) {
  const role = await workspaceRole(ctx.tx, ctx.organizationId, row.ownerId);
  return role === "owner" || role === "editor";
}
async function granted(id: string, ctx: ActionContext, write = false) {
  service(ctx);
  const query = ctx.tx
    .select()
    .from(channels)
    .where(
      and(eq(channels.organizationId, ctx.organizationId), eq(channels.id, id)),
    );
  const [row] = await (write ? query.for("update") : query);
  const [grant] = await ctx.tx
    .select()
    .from(channelServices)
    .where(
      and(
        eq(channelServices.organizationId, ctx.organizationId),
        eq(channelServices.channelId, id),
        eq(channelServices.serviceId, ctx.actor.id),
      ),
    );
  if (
    !row ||
    row.visibility === "direct" ||
    !grant ||
    !(await activeOwner(row, ctx))
  )
    throw new ActionError(
      "NOT_FOUND",
      "Channel is unavailable to this service",
    );
  return row;
}

export function installServices({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("messaging", {
    name: "messaging.channel.services",
    description: "List the channel owner's explicit service publisher grants",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ChannelId,
    output: z.array(ChannelServiceGrant),
    authorize: async (i, c) => {
      await manage(i.channelId, c);
    },
    handler: (i, c) =>
      c.tx
        .select({ serviceId: channelServices.serviceId })
        .from(channelServices)
        .where(
          and(
            eq(channelServices.organizationId, c.organizationId),
            eq(channelServices.channelId, i.channelId),
          ),
        )
        .orderBy(channelServices.serviceId),
  });
  actions.register("messaging", {
    name: "messaging.channel.service.set",
    description:
      "Grant or revoke one service publisher using the channel version",
    permission: "messaging:write",
    mutation: true,
    riskTier: "admin",
    input: SetChannelService,
    output: ChannelRecord,
    authorize: async (i, c) => {
      await manage(i.channelId, c, true);
    },
    handler: async (i, c) => {
      const [row] = await c.tx
        .update(channels)
        .set({ version: i.expectedVersion + 1 })
        .where(
          and(
            eq(channels.organizationId, c.organizationId),
            eq(channels.id, i.channelId),
            eq(channels.version, i.expectedVersion),
          ),
        )
        .returning();
      if (!row) throw new ActionError("CONFLICT", "Channel changed; refresh");
      if (i.add)
        await c.tx
          .insert(channelServices)
          .values({
            organizationId: c.organizationId,
            channelId: i.channelId,
            serviceId: i.serviceId,
          })
          .onConflictDoNothing();
      else
        await c.tx
          .delete(channelServices)
          .where(
            and(
              eq(channelServices.organizationId, c.organizationId),
              eq(channelServices.channelId, i.channelId),
              eq(channelServices.serviceId, i.serviceId),
            ),
          );
      await bus.publish(
        {
          id: randomUUID(),
          type: "messaging.channel.changed",
          aggregateId: i.channelId,
          organizationId: c.organizationId,
          actor: c.actor,
          occurredAt: new Date().toISOString(),
          payload: { id: i.channelId },
        },
        { tx: c.tx },
      );
      return ChannelRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.service.channel",
    description: "Read metadata for one explicitly granted service channel",
    permission: "messaging:automate",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ChannelId,
    output: ChannelRecord,
    authorize: async (i, c) => {
      await granted(i.channelId, c);
    },
    handler: async (i, c) => ChannelRecord.parse(await granted(i.channelId, c)),
  });
  actions.register("messaging", {
    name: "messaging.service.channels",
    description:
      "Page through explicitly granted channels; message history remains human-only",
    permission: "messaging:automate",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ServiceChannelPage,
    output: z.array(ChannelRecord),
    authorize: async (_, c) => {
      service(c);
    },
    handler: async (i, c) => {
      // Scan bounded pages: inactive owners must not hide later active grants.
      const result = [];
      let after = i.after;
      while (result.length < i.limit) {
        const rows = await c.tx
          .select({ channel: channels })
          .from(channels)
          .innerJoin(
            channelServices,
            and(
              eq(channelServices.organizationId, channels.organizationId),
              eq(channelServices.channelId, channels.id),
              eq(channelServices.serviceId, c.actor.id),
            ),
          )
          .where(
            and(
              eq(channels.organizationId, c.organizationId),
              i.channelId ? eq(channels.id, i.channelId) : undefined,
              i.projectId ? eq(channels.projectId, i.projectId) : undefined,
              after ? gt(channels.id, after) : undefined,
            ),
          )
          .orderBy(channels.id)
          .limit(100);
        for (const { channel: row } of rows) {
          if (row.visibility !== "direct" && (await activeOwner(row, c)))
            result.push(ChannelRecord.parse(row));
          if (result.length === i.limit) break;
        }
        if (rows.length < 100) break;
        after = rows.at(-1)!.channel.id;
      }
      return result;
    },
  });
  actions.register("messaging", {
    name: "messaging.service.send",
    description:
      "Post plain text as a granted service, without mentions, document access or impersonation",
    permission: "messaging:automate",
    mutation: true,
    riskTier: "admin",
    input: ServiceMessage,
    output: MessageRecord,
    // The runtime calls this before receipt replay and before customer overrides.
    authorize: async (i, c) => {
      await granted(i.channelId, c, true);
    },
    handler: async (i, c) => {
      const [updated] = await c.tx
        .update(channels)
        .set({ lastSequence: sql`${channels.lastSequence} + 1` })
        .where(
          and(
            eq(channels.organizationId, c.organizationId),
            eq(channels.id, i.channelId),
          ),
        )
        .returning();
      const [row] = await c.tx
        .insert(messages)
        .values({
          ...i,
          organizationId: c.organizationId,
          id: randomUUID(),
          sequence: updated!.lastSequence,
          author: c.actor,
          authorName: `Service: ${c.actor.id}`,
          mentions: [],
          parentId: null,
          documentId: null,
          createdAt: new Date().toISOString(),
        })
        .returning();
      await bus.publish(
        {
          id: randomUUID(),
          type: "messaging.message.created",
          aggregateId: i.channelId,
          organizationId: c.organizationId,
          actor: c.actor,
          occurredAt: row!.createdAt,
          payload: {
            id: row!.id,
            channelId: i.channelId,
            sequence: row!.sequence,
            parentId: null,
          },
        },
        { tx: c.tx },
      );
      return MessageRecord.parse(row);
    },
  });
}
