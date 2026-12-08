import { and, desc, eq, ilike, lt, or } from "drizzle-orm";
import { z } from "zod";
import { ActionError, type ServerPlugin } from "@owneverything/core";
import {
  MessageContext,
  WorkspaceMessageQuery,
  WorkspaceMessageResults,
} from "@owneverything/contracts";
import { member, visible } from "./access.ts";
import { channels, messages } from "./schema.ts";

/** Keep a bounded excerpt around the match, including matches deep in a long message. */
export function messageExcerpt(body: string, query: string) {
  const match = body.toLowerCase().indexOf(query.toLowerCase());
  const start = Math.max(0, match - 80);
  const prefix = start > 0 ? "…" : "";
  const remaining = 400 - prefix.length;
  const truncated = body.length - start > remaining;
  return (
    prefix +
    body.slice(start, start + remaining - (truncated ? 1 : 0)) +
    (truncated ? "…" : "")
  );
}
export function installWorkspaceSearch({
  actions,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("messaging", {
    name: "messaging.message.searchWorkspace",
    description:
      "Search literal message text across currently accessible conversations, including replies. Human members only; private/direct visibility is filtered before newest-first pagination.",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: WorkspaceMessageQuery,
    output: WorkspaceMessageResults,
    authorize: async (_, ctx) => {
      await member(ctx);
    },
    handler: async (input, ctx) => {
      const query = `%${input.query.replace(/[\\%_]/g, "\\$&")}%`;
      const rows = await ctx.tx
        .select({
          id: messages.id,
          channelId: messages.channelId,
          channelName: channels.name,
          visibility: channels.visibility,
          parentId: messages.parentId,
          authorName: messages.authorName,
          body: messages.body,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .innerJoin(
          channels,
          and(
            eq(channels.organizationId, messages.organizationId),
            eq(channels.id, messages.channelId),
          ),
        )
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            visible(ctx),
            ilike(messages.body, query),
            input.cursor
              ? or(
                  lt(messages.createdAt, input.cursor.createdAt),
                  and(
                    eq(messages.createdAt, input.cursor.createdAt),
                    lt(messages.id, input.cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(input.limit + 1);
      const selected = rows.slice(0, input.limit);
      const last = selected.at(-1);
      return WorkspaceMessageResults.parse({
        rows: selected.map(({ body, ...row }) => ({
          ...row,
          excerpt: messageExcerpt(body, input.query),
        })),
        nextCursor:
          rows.length > input.limit && last
            ? { createdAt: last.createdAt, id: last.id }
            : null,
      });
    },
  });
  actions.register("messaging", {
    name: "messaging.message.resolve",
    description:
      "Resolve a message record address through current human membership and conversation visibility. Does not mark the conversation read.",
    permission: "messaging:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: MessageContext,
    authorize: async (_, ctx) => {
      await member(ctx);
    },
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select({ channelId: messages.channelId })
        .from(messages)
        .innerJoin(
          channels,
          and(
            eq(channels.organizationId, messages.organizationId),
            eq(channels.id, messages.channelId),
          ),
        )
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.id, input.id),
            visible(ctx),
          ),
        );
      if (!row) throw new ActionError("NOT_FOUND", "Message is unavailable");
      return MessageContext.parse({
        message: await actions.invoke(
          "messaging.message.get",
          { channelId: row.channelId, id: input.id },
          ctx,
        ),
        channel: await actions.invoke(
          "messaging.channel.get",
          { channelId: row.channelId },
          ctx,
        ),
        access: await actions.invoke(
          "messaging.channel.access",
          { channelId: row.channelId },
          ctx,
        ),
      });
    },
  });
}
