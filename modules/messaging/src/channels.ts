import { randomUUID } from "node:crypto";
import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  isWorkspaceMember,
  resolveNotifications,
  workspaceMemberNames,
  requireManagedAgent,
  requireManagedAgentGrant,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ChannelAccess,
  ChannelId,
  ChannelRecord,
  ChannelSummary,
  CreateChannel,
  MessagingMember,
  MessagingPage,
  ProjectRecord,
} from "@owneverything/contracts";
import {
  channels,
  channelMembers,
  readPositions,
  messages,
} from "./schema.ts";
import { channel, member, visible } from "./access.ts";

type Installation = Parameters<ServerPlugin["install"]>[0];
export function installChannels({ actions, bus }: Installation) {
  async function publish(id: string, ctx: ActionContext) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "messaging.channel.changed",
        aggregateId: id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload: { id },
      },
      { tx: ctx.tx },
    );
  }
  actions.register("messaging", {
    name: "messaging.channel.create",
    description: "Create a workspace or private channel",
    permission: "messaging:write",
    mutation: true,
    riskTier: "admin",
    input: CreateChannel,
    output: ChannelRecord,
    authorize: async (_, c) => {
      await member(c, true);
    },
    handler: async (i, c) => {
      if (i.projectId) {
        if (!actions.plugins.get("projects"))
          throw new ActionError(
            "INVALID_INPUT",
            "Projects is not enabled; remove the project link to save",
          );
        const project = ProjectRecord.nullable().parse(
          await actions.invoke("projects.project.get", { id: i.projectId }, c),
        );
        if (!project)
          throw new ActionError("INVALID_INPUT", "Project is unavailable");
      }
      const [row] = await c.tx
        .insert(channels)
        .values({
          ...i,
          id: randomUUID(),
          organizationId: c.organizationId,
          ownerId: c.actor.id,
          createdAt: new Date().toISOString(),
        })
        .returning();
      await c.tx.insert(channelMembers).values({
        organizationId: c.organizationId,
        channelId: row!.id,
        userId: c.actor.id,
      });
      await publish(row!.id, c);
      return ChannelRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.channel.list",
    description: "List accessible conversations with durable unread counts",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: MessagingPage,
    output: z.array(ChannelSummary),
    authorize: async (_, c) => {
      await member(c);
    },
    handler: async (i, c) => {
      const rows = await c.tx
        .select({
          channel: channels,
          readSequence:
            sql<number>`coalesce(${readPositions.sequence}, 0)`.mapWith(Number),
          unread:
            sql<number>`(select count(*) from ${messages} where ${messages.organizationId} = ${channels.organizationId} and ${messages.channelId} = ${channels.id} and ${messages.sequence} > coalesce(${readPositions.sequence}, 0) and ${messages.deletedAt} is null and not (${messages.author}->>'kind' = 'user' and ${messages.author}->>'id' = ${c.actor.id}))`.mapWith(
              Number,
            ),
        })
        .from(channels)
        .leftJoin(
          readPositions,
          and(
            eq(readPositions.organizationId, channels.organizationId),
            eq(readPositions.channelId, channels.id),
            eq(readPositions.userId, c.actor.id),
          ),
        )
        .where(
          and(
            eq(channels.organizationId, c.organizationId),
            visible(c),
            i.after ? gt(channels.id, i.after) : undefined,
          ),
        )
        .orderBy(channels.id)
        .limit(i.limit);
      return rows.map((r) =>
        ChannelSummary.parse({
          ...r.channel,
          readSequence: r.readSequence,
          unread: r.unread,
        }),
      );
    },
  });
  actions.register("messaging", {
    name: "messaging.channel.get",
    description: "Read channel metadata with current access",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    input: ChannelId,
    output: ChannelRecord,
    authorize: async (i, c) => {
      await channel(i.channelId, c);
    },
    handler: async (i, c) => ChannelRecord.parse(await channel(i.channelId, c)),
  });
  actions.register("messaging", {
    name: "messaging.channel.access",
    description: "Read effective conversation access",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    input: ChannelId,
    output: ChannelAccess,
    authorize: async (i, c) => {
      await channel(i.channelId, c);
    },
    handler: async (i, c) => {
      const row = await channel(i.channelId, c),
        m =
          c.actor.kind === "agent"
            ? await requireManagedAgent(c)
            : await member(c);
      // A read-only agent grant (ADR 0058) reports no write access.
      const granted =
        c.actor.kind !== "agent" ||
        (await requireManagedAgentGrant(c, "channel", i.channelId, true).then(
          () => true,
          () => false,
        ));
      const write =
        granted &&
        m.role !== "viewer" &&
        c.permissions.includes("messaging:write");
      return {
        userId: c.actor.id,
        write,
        manage:
          write &&
          c.actor.kind === "user" &&
          row.visibility === "private" &&
          row.ownerId === c.actor.id,
      };
    },
  });
  actions.register("messaging", {
    name: "messaging.channel.members",
    description:
      "List a private or direct conversation's explicit participants",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ChannelId,
    output: z.array(MessagingMember),
    authorize: async (i, c) => {
      await member(c);
      await channel(i.channelId, c);
    },
    handler: async (i, c) => {
      const row = await channel(i.channelId, c);
      if (row.visibility === "workspace")
        return workspaceMemberNames(c.tx, c.organizationId);
      const participants = await c.tx
        .select({ id: channelMembers.userId })
        .from(channelMembers)
        .where(
          and(
            eq(channelMembers.organizationId, c.organizationId),
            eq(channelMembers.channelId, i.channelId),
          ),
        );
      return workspaceMemberNames(
        c.tx,
        c.organizationId,
        participants.map((p) => p.id),
      );
    },
  });
  actions.register("messaging", {
    name: "messaging.channel.share",
    description:
      "Add or remove private-channel access using an expected version",
    permission: "messaging:write",
    mutation: true,
    riskTier: "admin",
    input: ChannelId.extend({
      userId: z.string().min(1).max(200),
      add: z.boolean(),
      expectedVersion: z.number().int().positive(),
    }),
    output: ChannelRecord,
    authorize: async (i, c) => {
      await channel(i.channelId, c, true, true);
    },
    handler: async (i, c) => {
      const row = await channel(i.channelId, c, true, true);
      if (row.ownerId === i.userId)
        throw new ActionError(
          "INVALID_INPUT",
          "The channel owner cannot be removed",
        );
      if (i.add && !(await isWorkspaceMember(c.tx, c.organizationId, i.userId)))
        throw new ActionError(
          "INVALID_INPUT",
          "Choose a current workspace member",
        );
      const [updated] = await c.tx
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
      if (!updated)
        throw new ActionError(
          "CONFLICT",
          "Channel membership changed; refresh",
        );
      if (i.add)
        await c.tx
          .insert(channelMembers)
          .values({
            organizationId: c.organizationId,
            channelId: i.channelId,
            userId: i.userId,
          })
          .onConflictDoNothing();
      else
        await c.tx
          .delete(channelMembers)
          .where(
            and(
              eq(channelMembers.organizationId, c.organizationId),
              eq(channelMembers.channelId, i.channelId),
              eq(channelMembers.userId, i.userId),
            ),
          );
      await publish(i.channelId, c);
      return ChannelRecord.parse(updated);
    },
  });
  actions.register("messaging", {
    name: "messaging.direct.open",
    description:
      "Open the unique direct conversation between two current members",
    permission: "messaging:write",
    mutation: true,
    riskTier: "internal_write",
    input: z.strictObject({ userId: z.string().min(1).max(200) }),
    output: ChannelRecord,
    authorize: async (i, c) => {
      await member(c, true);
      if (
        i.userId === c.actor.id ||
        !(await isWorkspaceMember(c.tx, c.organizationId, i.userId))
      )
        throw new ActionError(
          "INVALID_INPUT",
          "Choose another current workspace member",
        );
    },
    handler: async (i, c) => {
      const key = JSON.stringify([c.actor.id, i.userId].sort());
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([c.organizationId, "messaging-direct", key])},0))`,
      );
      const [existing] = await c.tx
        .select()
        .from(channels)
        .where(
          and(
            eq(channels.organizationId, c.organizationId),
            eq(channels.directKey, key),
          ),
        );
      if (existing) return ChannelRecord.parse(existing);
      // Name the conversation in a stable order that does not depend on who opened it.
      const peers = (
        await workspaceMemberNames(c.tx, c.organizationId, [
          c.actor.id,
          i.userId,
        ])
      ).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const [row] = await c.tx
        .insert(channels)
        .values({
          organizationId: c.organizationId,
          id: randomUUID(),
          name: peers.map((p) => p.name).join(" & "),
          visibility: "direct",
          ownerId: c.actor.id,
          directKey: key,
          createdAt: new Date().toISOString(),
        })
        .returning();
      await c.tx.insert(channelMembers).values(
        [c.actor.id, i.userId].map((userId) => ({
          organizationId: c.organizationId,
          channelId: row!.id,
          userId,
        })),
      );
      await publish(row!.id, c);
      return ChannelRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.channel.read",
    description:
      "Advance your read position monotonically, including replies, through an observed sequence",
    permission: "messaging:read",
    mutation: true,
    riskTier: "internal_write",
    input: ChannelId.extend({ sequence: z.number().int().nonnegative() }),
    output: z.object({ sequence: z.number().int().nonnegative() }),
    authorize: async (i, c) => {
      await member(c);
      const row = await channel(i.channelId, c);
      if (i.sequence > row.lastSequence)
        throw new ActionError(
          "INVALID_INPUT",
          "Read position is beyond this conversation",
        );
    },
    handler: async (i, c) => {
      const ch = await channel(i.channelId, c);
      const [prev] = await c.tx
        .select({ sequence: readPositions.sequence })
        .from(readPositions)
        .where(
          and(
            eq(readPositions.organizationId, c.organizationId),
            eq(readPositions.channelId, i.channelId),
            eq(readPositions.userId, c.actor.id),
          ),
        );
      const [r] = await c.tx
        .insert(readPositions)
        .values({
          organizationId: c.organizationId,
          channelId: i.channelId,
          userId: c.actor.id,
          sequence: i.sequence,
        })
        .onConflictDoUpdate({
          target: [
            readPositions.organizationId,
            readPositions.channelId,
            readPositions.userId,
          ],
          set: {
            sequence: sql`greatest(${readPositions.sequence}, ${i.sequence})`,
          },
        })
        .returning();
      const cleared =
        i.sequence > (prev?.sequence ?? 0)
          ? await c.tx
              .select({ id: messages.id })
              .from(messages)
              .where(
                and(
                  eq(messages.organizationId, c.organizationId),
                  eq(messages.channelId, i.channelId),
                  gt(messages.sequence, prev?.sequence ?? 0),
                  lte(messages.sequence, i.sequence),
                  isNull(messages.deletedAt),
                  sql`not (${messages.author}->>'kind' = 'user' and ${messages.author}->>'id' = ${c.actor.id})`,
                  ch.visibility === "direct"
                    ? undefined
                    : sql`${messages.mentions} @> ${JSON.stringify([{ id: c.actor.id }])}::jsonb`,
                ),
              )
          : [];
      // Mark all read also clears the matching Home inbox entries (ADR 0054).
      for (let at = 0; at < cleared.length; at += 500)
        await resolveNotifications(actions, c, {
          source: "messaging",
          records: cleared.slice(at, at + 500).map((m) => ({
            module: "messaging",
            type: "message",
            id: m.id,
          })),
          recipientIds: [c.actor.id],
        });
      await bus.publish(
        {
          id: randomUUID(),
          type: "messaging.read.changed",
          aggregateId: i.channelId,
          organizationId: c.organizationId,
          actor: c.actor,
          occurredAt: new Date().toISOString(),
          payload: { channelId: i.channelId, sequence: r!.sequence },
        },
        { tx: c.tx },
      );
      return { sequence: r!.sequence };
    },
  });
}
