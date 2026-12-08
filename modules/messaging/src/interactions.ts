import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  ActionError,
  resolveNotifications,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  DeleteMessage,
  EditMessage,
  MessageRecord,
  MessageView,
  ReactToMessage,
} from "@owneverything/contracts";
import { channel } from "./access.ts";
import { messages, reactions } from "./schema.ts";
import { reactionSummary, replies } from "./views.ts";

/** Distinct emoji per message; bounds storage and rendering. */
export const MAX_REACTION_KINDS = 24;

type Target = { channelId: string; id: string };

/**
 * ADR 0045: only a current human member with write access may change their own
 * message. Runs in authorize, so revoked members cannot replay receipts.
 */
async function ownMessage(i: Target, c: ActionContext, allowDeleted = false) {
  if (c.actor.kind !== "user")
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace members can change messages",
    );
  await channel(i.channelId, c, true);
  const [m] = await c.tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, c.organizationId),
        eq(messages.channelId, i.channelId),
        eq(messages.id, i.id),
      ),
    )
    .for("update");
  if (!m) throw new ActionError("NOT_FOUND", "Message is unavailable");
  if (m.author.kind !== "user" || m.author.id !== c.actor.id)
    throw new ActionError(
      "FORBIDDEN",
      "Only the author can change this message",
    );
  // A lost delete response must remain retryable through its receipt.
  if (m.deletedAt && !allowDeleted)
    throw new ActionError("INVALID_INPUT", "This message was deleted");
  return m;
}

export function installInteractions({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  async function publish(
    type: string,
    c: ActionContext,
    channelId: string,
    payload: Record<string, unknown>,
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type,
        aggregateId: channelId,
        organizationId: c.organizationId,
        actor: c.actor,
        occurredAt: new Date().toISOString(),
        payload: { channelId, ...payload },
      },
      { tx: c.tx },
    );
  }
  async function change(
    i: Target & { expectedVersion: number },
    c: ActionContext,
    values: Partial<typeof messages.$inferInsert>,
  ) {
    const [row] = await c.tx
      .update(messages)
      .set({ ...values, version: sql`${messages.version} + 1` })
      .where(
        and(
          eq(messages.organizationId, c.organizationId),
          eq(messages.channelId, i.channelId),
          eq(messages.id, i.id),
          eq(messages.version, i.expectedVersion),
        ),
      )
      .returning();
    if (!row)
      throw new ActionError(
        "CONFLICT",
        "This message changed; refresh and try again",
      );
    return row;
  }
  actions.register("messaging", {
    name: "messaging.message.edit",
    description:
      "Replace the text of your own message. Mentions, links and notifications are unchanged.",
    permission: "messaging:write",
    mutation: true,
    riskTier: "internal_write",
    input: EditMessage,
    output: MessageRecord,
    touches: (_, m) => [{ module: "messaging", type: "message", id: m.id }],
    authorize: async (i, c) => {
      await ownMessage(i, c);
    },
    handler: async (i, c) => {
      const row = await change(i, c, {
        body: i.body,
        editedAt: new Date().toISOString(),
      });
      await publish("messaging.message.edited", c, i.channelId, {
        id: row.id,
        version: row.version,
      });
      return MessageRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.message.delete",
    description:
      "Delete your own message, leaving a tombstone so thread replies keep their context",
    permission: "messaging:write",
    mutation: true,
    riskTier: "internal_write",
    input: DeleteMessage,
    output: MessageRecord,
    touches: (_, m) => [{ module: "messaging", type: "message", id: m.id }],
    authorize: async (i, c) => {
      await ownMessage(i, c, true);
    },
    handler: async (i, c) => {
      if ((await ownMessage(i, c, true)).deletedAt)
        throw new ActionError("INVALID_INPUT", "This message was deleted");
      const row = await change(i, c, {
        body: "",
        mentions: [],
        documentId: null,
        deletedAt: new Date().toISOString(),
      });
      await c.tx
        .delete(reactions)
        .where(
          and(
            eq(reactions.organizationId, c.organizationId),
            eq(reactions.messageId, i.id),
          ),
        );
      await resolveNotifications(actions, c, {
        source: "messaging",
        records: [{ module: "messaging", type: "message", id: i.id }],
      });
      await publish("messaging.message.deleted", c, i.channelId, {
        id: row.id,
        version: row.version,
      });
      return MessageRecord.parse(row);
    },
  });
  actions.register("messaging", {
    name: "messaging.message.react",
    description:
      "Add or remove your emoji reaction on a message. Repeating the same choice changes nothing.",
    permission: "messaging:write",
    mutation: true,
    riskTier: "internal_write",
    input: ReactToMessage,
    output: MessageView,
    touches: (_, m) => [{ module: "messaging", type: "message", id: m.id }],
    authorize: async (i, c) => {
      if (c.actor.kind !== "user")
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace members can react to messages",
        );
      // The channel lock serializes reactions with sharing changes and the kind limit.
      await channel(i.channelId, c, true);
      const [m] = await c.tx
        .select({ deletedAt: messages.deletedAt })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, c.organizationId),
            eq(messages.channelId, i.channelId),
            eq(messages.id, i.id),
          ),
        );
      if (!m) throw new ActionError("NOT_FOUND", "Message is unavailable");
      if (m.deletedAt)
        throw new ActionError("INVALID_INPUT", "This message was deleted");
    },
    handler: async (i, c) => {
      const where = and(
        eq(reactions.organizationId, c.organizationId),
        eq(reactions.messageId, i.id),
      );
      let changed = false;
      if (i.add) {
        const [kinds] = await c.tx
          .select({
            known: sql<boolean>`bool_or(${reactions.emoji} = ${i.emoji})`,
            count: sql<number>`count(distinct ${reactions.emoji})`.mapWith(
              Number,
            ),
          })
          .from(reactions)
          .where(where);
        if (!kinds?.known && (kinds?.count ?? 0) >= MAX_REACTION_KINDS)
          throw new ActionError(
            "INVALID_INPUT",
            "This message has the maximum number of different reactions",
          );
        changed =
          (
            await c.tx
              .insert(reactions)
              .values({
                organizationId: c.organizationId,
                channelId: i.channelId,
                messageId: i.id,
                userId: c.actor.id,
                emoji: i.emoji,
                createdAt: new Date().toISOString(),
              })
              .onConflictDoNothing()
              .returning()
          ).length > 0;
      } else
        changed =
          (
            await c.tx
              .delete(reactions)
              .where(
                and(
                  where,
                  eq(reactions.userId, c.actor.id),
                  eq(reactions.emoji, i.emoji),
                ),
              )
              .returning()
          ).length > 0;
      if (changed)
        await publish("messaging.reaction.changed", c, i.channelId, {
          messageId: i.id,
          emoji: i.emoji,
          add: i.add,
        });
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
      return MessageView.parse({
        ...r!.message,
        replies: r!.replies,
        reactions: r!.reactions,
      });
    },
  });
}
