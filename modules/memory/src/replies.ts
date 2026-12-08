import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  type ActionContext,
  type EventBus,
  type ServerPlugin,
} from "@owneverything/core";
import {
  MemoryReply,
  MemoryReplySave,
  MemoryResult,
  SlackTimestamp,
} from "@owneverything/contracts";
import { MemoryReplyChanged } from "./index.ts";
import { channels, messages, replies, threads } from "./schema.ts";

type Channel = typeof channels.$inferSelect;
type Thread = typeof threads.$inferSelect;
export type Reply = typeof replies.$inferSelect;
export type ReplyStatus = Reply["status"];
export interface MemoryAccess {
  /** Capture-owner access to a thread; `lock` takes the channel row lock first. */
  owned(
    id: string,
    ctx: ActionContext,
    write?: boolean,
    lock?: boolean,
  ): Promise<{ t: Thread; c: Channel }>;
  /** The channel is enabled and its capture owner is a current owner/editor. */
  active(c: Channel, ctx: ActionContext): Promise<boolean>;
}

export const now = () => new Date().toISOString();
export const replyConflict = () =>
  new ActionError(
    "CONFLICT",
    "This reply changed; reload and review before continuing",
  );
const unavailable = () =>
  new ActionError(
    "NOT_FOUND",
    "Reply is unavailable or you no longer have access",
  );
const change = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});

export function messageUrl(c: Channel, t: Thread, messageId: string | null) {
  if (!messageId || !SlackTimestamp.safeParse(messageId).success) return null;
  return `${c.workspaceUrl}/archives/${c.channelId}/p${messageId.replace(".", "")}?thread_ts=${t.rootTs}&cid=${c.channelId}`;
}
export function replyRecord(r: Reply, t: Thread, c: Channel) {
  return MemoryReply.parse({ ...r, messageUrl: messageUrl(c, t, r.messageId) });
}
/** At least one captured source message remains, so the thread still exists as evidence. */
export async function hasSource(t: Thread, ctx: ActionContext) {
  const [row] = await ctx.tx
    .select({ ts: messages.ts })
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, ctx.organizationId),
        eq(messages.threadId, t.id),
        eq(messages.deleted, false),
      ),
    )
    .limit(1);
  return Boolean(row);
}
export async function replyChanged(
  bus: EventBus,
  ctx: ActionContext,
  r: { id: string; threadId: string; status: ReplyStatus; version: number },
) {
  await bus.publish(
    {
      id: randomUUID(),
      type: MemoryReplyChanged.type,
      aggregateId: r.id,
      organizationId: ctx.organizationId,
      occurredAt: now(),
      actor: ctx.actor,
      payload: {
        id: r.id,
        threadId: r.threadId,
        status: r.status,
        version: r.version,
      },
    },
    { tx: ctx.tx },
  );
  return { id: r.id, version: r.version };
}
export async function setReply(
  bus: EventBus,
  ctx: ActionContext,
  r: Reply,
  fields: Partial<Reply> & { status: ReplyStatus },
) {
  const [row] = await ctx.tx
    .update(replies)
    .set({ ...fields, version: r.version + 1 })
    .where(
      and(eq(replies.organizationId, ctx.organizationId), eq(replies.id, r.id)),
    )
    .returning();
  return replyChanged(bus, ctx, row!);
}

export function installReplies(
  {
    actions,
    bus,
  }: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "bus">,
  { owned, active }: MemoryAccess,
) {
  async function find(id: string, ctx: ActionContext) {
    const [r] = await ctx.tx
      .select()
      .from(replies)
      .where(
        and(eq(replies.organizationId, ctx.organizationId), eq(replies.id, id)),
      );
    if (!r) throw unavailable();
    return r;
  }
  /** Capture-owner access to a reply. With `lock`, the channel lock is taken before the reply is re-read. */
  async function reply(id: string, ctx: ActionContext, lock = false) {
    const initial = await find(id, ctx);
    const { t, c } = await owned(initial.threadId, ctx, true, lock);
    return { r: lock ? await find(id, ctx) : initial, t, c };
  }
  async function versioned(input: z.infer<typeof change>, ctx: ActionContext) {
    const found = await reply(input.id, ctx, true);
    if (found.r.version !== input.expectedVersion) throw replyConflict();
    return found;
  }
  async function references(
    input: { ticketId: string | null; taskId: string | null },
    previous: Pick<Reply, "ticketId" | "taskId"> | null,
    ctx: ActionContext,
  ) {
    // Linked work is an opaque reference; validate it through public actions only.
    if (input.ticketId && input.ticketId !== previous?.ticketId)
      await actions.invoke("support.ticket.get", { id: input.ticketId }, ctx);
    if (input.taskId && input.taskId !== previous?.taskId)
      await actions.invoke("projects.task.get", { id: input.taskId }, ctx);
  }

  actions.register("memory", {
    name: "memory.reply.list",
    description:
      "List the 50 newest outbound replies for a captured thread you own, newest first. Text is private to the capture owner.",
    permission: "memory:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ threadId: z.uuid() }),
    output: z.array(MemoryReply),
    authorize: async (input, ctx) => {
      await owned(input.threadId, ctx);
    },
    handler: async (input, ctx) => {
      const { t, c } = await owned(input.threadId, ctx);
      const rows = await ctx.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.threadId, t.id),
          ),
        )
        .orderBy(desc(replies.createdAt), desc(replies.id))
        .limit(50);
      return rows.map((r) => replyRecord(r, t, c));
    },
  });
  actions.register("memory", {
    name: "memory.reply.save",
    description:
      "Save exact plain text for a reply in the captured Slack thread, for separate approval. Does not post anything. Editing returns an approved or cancelled reply to draft.",
    permission: "memory:reply",
    mutation: true,
    riskTier: "internal_write",
    input: MemoryReplySave,
    output: MemoryResult,
    authorize: async (input, ctx) => {
      await owned(input.threadId, ctx, true);
      if (input.id) {
        const r = await find(input.id, ctx);
        if (r.threadId !== input.threadId) throw unavailable();
        if (input.expectedVersion === undefined)
          throw new ActionError(
            "INVALID_INPUT",
            "expectedVersion is required when editing a reply",
          );
      }
    },
    handler: async (input, ctx) => {
      const { t } = await owned(input.threadId, ctx, true, true);
      if (input.id) {
        const r = await find(input.id, ctx);
        if (
          r.threadId !== t.id ||
          r.version !== input.expectedVersion ||
          !["draft", "cancelled"].includes(r.status)
        )
          throw replyConflict();
        await references(input, r, ctx);
        return setReply(bus, ctx, r, {
          status: "draft",
          text: input.text,
          ticketId: input.ticketId,
          taskId: input.taskId,
          approvedBy: null,
          approvedAt: null,
          approvedSourceVersion: null,
          error: null,
        });
      }
      await references(input, null, ctx);
      const [row] = await ctx.tx
        .insert(replies)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          threadId: t.id,
          channelId: t.channelId,
          text: input.text,
          ticketId: input.ticketId,
          taskId: input.taskId,
          createdBy: ctx.actor.id,
          createdAt: now(),
        })
        .returning();
      return replyChanged(bus, ctx, row!);
    },
  });
  actions.register("memory", {
    name: "memory.reply.approve",
    description:
      "Approve the exact saved reply version for one post to its source Slack thread. The text is immutable once queued; a source change before sending blocks it.",
    permission: "memory:reply",
    mutation: true,
    riskTier: "external_effect",
    input: change.extend({ sourceVersion: z.number().int().positive() }),
    output: MemoryResult,
    authorize: async (input, ctx) => {
      await reply(input.id, ctx);
    },
    handler: async (input, ctx) => {
      const { r, t, c } = await versioned(input, ctx);
      if (r.status !== "draft" || t.sourceVersion !== input.sourceVersion)
        throw replyConflict();
      if (!(await active(c, ctx)))
        throw new ActionError(
          "CONFLICT",
          "Resume capture on this channel before approving a reply",
        );
      if (!(await hasSource(t, ctx)))
        throw new ActionError(
          "CONFLICT",
          "No remaining source messages to reply to",
        );
      return setReply(bus, ctx, r, {
        status: "queued",
        approvedBy: ctx.actor.id,
        approvedAt: now(),
        approvedSourceVersion: t.sourceVersion,
        error: null,
      });
    },
  });
  actions.register("memory", {
    name: "memory.reply.cancel",
    description:
      "Cancel a draft or queued reply before the worker claims it. A claimed or sent message cannot be recalled.",
    permission: "memory:reply",
    mutation: true,
    riskTier: "internal_write",
    input: change,
    output: MemoryResult,
    authorize: async (input, ctx) => {
      await reply(input.id, ctx);
    },
    handler: async (input, ctx) => {
      const { r } = await versioned(input, ctx);
      if (!["draft", "queued"].includes(r.status)) throw replyConflict();
      return setReply(bus, ctx, r, {
        status: "cancelled",
        error: null,
      });
    },
  });
  actions.register("memory", {
    name: "memory.reply.reconcile",
    description:
      "After checking the Slack thread, record whether an uncertain reply was posted. Uncertain sends are never retried automatically.",
    permission: "memory:reply",
    mutation: true,
    riskTier: "admin",
    input: change.extend({
      sent: z.boolean(),
      messageId: SlackTimestamp.nullable(),
      confirmed: z.literal(true),
    }),
    output: MemoryResult,
    authorize: async (input, ctx) => {
      await reply(input.id, ctx);
    },
    handler: async (input, ctx) => {
      const { r } = await versioned(input, ctx);
      if (r.status !== "uncertain" || r.leaseToken) throw replyConflict();
      if (input.sent && !input.messageId)
        throw new ActionError(
          "INVALID_INPUT",
          "Record the Slack message timestamp for a confirmed post",
        );
      return setReply(bus, ctx, r, {
        status: input.sent ? "sent" : "cancelled",
        messageId: input.sent ? input.messageId : null,
        sentAt: input.sent ? now() : null,
        error: input.sent
          ? null
          : "Reconciled as not posted. Save and approve again to send.",
      });
    },
  });
}
