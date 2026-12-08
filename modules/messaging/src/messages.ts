import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, ilike, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  createNotifications,
  workspaceMemberNames,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ChannelId,
  DocumentRecord,
  MessagePage,
  MessageRecord,
  MessageView,
  SendMessage,
} from "@owneverything/contracts";
import { channel, message } from "./access.ts";
import { channels, channelMembers, messages } from "./schema.ts";
import { reactionSummary, replies } from "./views.ts";

export function installMessages({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  async function mentions(
    ids: string[],
    c: import("@owneverything/core").ActionContext,
    row: typeof channels.$inferSelect,
  ) {
    const result: { id: string; name: string }[] = [];
    const unique = [...new Set(ids)];
    const current = new Map(
      (await workspaceMemberNames(c.tx, c.organizationId, unique)).map((p) => [
        p.id,
        p,
      ]),
    );
    for (const id of unique) {
      const person = current.get(id);
      if (!person)
        throw new ActionError(
          "INVALID_INPUT",
          "Mention a current conversation participant",
        );
      if (row.visibility !== "workspace") {
        const [grant] = await c.tx
          .select()
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.organizationId, c.organizationId),
              eq(channelMembers.channelId, row.id),
              eq(channelMembers.userId, id),
            ),
          );
        if (!grant)
          throw new ActionError(
            "INVALID_INPUT",
            "Mention a current conversation participant",
          );
      }
      result.push(person);
    }
    return result;
  }
  actions.register("messaging", {
    name: "messaging.message.send",
    description:
      "Post a plain-text message or reply with optional document context",
    permission: "messaging:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: SendMessage,
    output: MessageRecord,
    touches: (_, m) => [{ module: "messaging", type: "message", id: m.id }],
    authorize: async (i, c) => {
      const row = await channel(i.channelId, c, true);
      await mentions(i.mentionIds, c, row);
      if (i.parentId && (await message(i.parentId, i.channelId, c)).parentId)
        throw new ActionError(
          "INVALID_INPUT",
          "Reply to the thread's original message",
        );
      if (i.documentId)
        DocumentRecord.parse(
          await actions.invoke(
            "documents.document.get",
            { id: i.documentId },
            c,
          ),
        );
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
      const mentioned = await mentions(i.mentionIds, c, updated!);
      const [author] = await workspaceMemberNames(c.tx, c.organizationId, [
        c.actor.id,
      ]);
      const [row] = await c.tx
        .insert(messages)
        .values({
          ...i,
          organizationId: c.organizationId,
          id: randomUUID(),
          sequence: updated!.lastSequence,
          author: c.actor,
          authorName:
            c.actor.kind === "agent"
              ? "Onboarding agent"
              : (author?.name ?? "Workspace member"),
          mentions: mentioned,
          createdAt: new Date().toISOString(),
        })
        .returning();
      const recipients = new Map(
        mentioned
          .filter((p) => p.id !== c.actor.id)
          .map((p) => [p.id, "mention" as "mention" | "direct"]),
      );
      if (updated!.visibility === "direct") {
        const participants = await c.tx
          .select({ id: channelMembers.userId })
          .from(channelMembers)
          .where(
            and(
              eq(channelMembers.organizationId, c.organizationId),
              eq(channelMembers.channelId, i.channelId),
            ),
          );
        const peers = await workspaceMemberNames(
          c.tx,
          c.organizationId,
          participants.map((p) => p.id),
        );
        for (const peer of peers)
          if (peer.id !== c.actor.id && !recipients.has(peer.id))
            recipients.set(peer.id, "direct");
      }
      // The unified Home inbox (ADR 0054) gets a pointer, never the message text.
      const sender = clip(row!.authorName, 60);
      for (const reason of ["mention", "direct"] as const) {
        const ids = [...recipients]
          .filter(([, r]) => r === reason)
          .map(([id]) => id);
        if (ids.length)
          await createNotifications(actions, c, {
            source: "messaging",
            kind: reason,
            recipientIds: ids,
            title:
              reason === "mention"
                ? `${sender} mentioned you in ${updated!.visibility === "direct" ? "a direct message" : `#${clip(updated!.name, 50)}`}`
                : `${sender} sent you a direct message`,
            record: { module: "messaging", type: "message", id: row!.id },
            dedupKey: `message:${row!.id}`,
          });
      }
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
            parentId: i.parentId,
          },
        },
        { tx: c.tx },
      );
      return MessageRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.message.list",
    description:
      "Read a bounded page of channel messages or thread replies, newest page first",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    input: MessagePage,
    output: z.array(MessageView),
    authorize: async (i, c) => {
      await channel(i.channelId, c);
      if (i.parentId) {
        const parent = await message(i.parentId, i.channelId, c);
        if (parent.parentId)
          throw new ActionError("INVALID_INPUT", "Choose a thread root");
      }
    },
    handler: async (i, c) => {
      const rows = await c.tx
        .select({
          message: messages,
          replies,
          reactions: reactionSummary(c.actor.id),
        })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, c.organizationId),
            eq(messages.channelId, i.channelId),
            i.parentId
              ? eq(messages.parentId, i.parentId)
              : isNull(messages.parentId),
            i.before ? lt(messages.sequence, i.before) : undefined,
            i.fromSequence ? gte(messages.sequence, i.fromSequence) : undefined,
          ),
        )
        .orderBy(desc(messages.sequence))
        .limit(i.limit);
      return rows.reverse().map((r) => ({
        ...r.message,
        replies: r.replies,
        reactions: r.reactions,
      }));
    },
  });
  actions.register("messaging", {
    name: "messaging.message.get",
    description: "Read a message in an accessible conversation",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    input: ChannelId.extend({ id: z.uuid() }),
    output: MessageView,
    authorize: async (i, c) => {
      await channel(i.channelId, c);
    },
    handler: async (i, c) => {
      const [r] = await c.tx
        .select({
          message: messages,
          replies,
          reactions: reactionSummary(c.actor.id),
        })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, c.organizationId),
            eq(messages.channelId, i.channelId),
            eq(messages.id, i.id),
          ),
        );
      if (!r) throw new ActionError("NOT_FOUND", "Message is unavailable");
      return {
        ...r.message,
        replies: r.replies,
        reactions: r.reactions,
      };
    },
  });
  actions.register("messaging", {
    name: "messaging.message.search",
    description:
      "Search plain text in an accessible conversation, including replies",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    input: ChannelId.extend({
      query: z.string().trim().min(1).max(200),
      before: z.number().int().positive().optional(),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.array(MessageView),
    authorize: async (i, c) => {
      await channel(i.channelId, c);
    },
    handler: async (i, c) => {
      const query = i.query.replace(/[\\%_]/g, "\\$&");
      const rows = await c.tx
        .select({
          message: messages,
          replies,
          reactions: reactionSummary(c.actor.id),
        })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, c.organizationId),
            eq(messages.channelId, i.channelId),
            ilike(messages.body, `%${query}%`),
            i.before ? lt(messages.sequence, i.before) : undefined,
          ),
        )
        .orderBy(desc(messages.sequence))
        .limit(i.limit);
      return rows.map((r) => ({
        ...r.message,
        replies: r.replies,
        reactions: r.reactions,
      }));
    },
  });
}

/** Shortens untrusted display text for a single-line notification title. */
function clip(value: string, max: number) {
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "A teammate";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
