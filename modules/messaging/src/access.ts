import { and, eq, or, sql } from "drizzle-orm";
import {
  ActionError,
  requireWorkspaceMember,
  requireManagedAgentGrant,
  type ActionContext,
} from "@owneverything/core";
import { channels, channelMembers, messages } from "./schema.ts";

export async function member(ctx: ActionContext, write = false) {
  const role = await requireWorkspaceMember(ctx);
  if (
    write &&
    (role === "viewer" || !ctx.permissions.includes("messaging:write"))
  )
    throw new ActionError(
      "FORBIDDEN",
      "Messaging is read-only for this membership",
    );
  return { role };
}
export function visible(ctx: ActionContext) {
  return or(
    eq(channels.visibility, "workspace"),
    sql`exists (select 1 from ${channelMembers} where ${channelMembers.organizationId} = ${channels.organizationId} and ${channelMembers.channelId} = ${channels.id} and ${channelMembers.userId} = ${ctx.actor.id})`,
  );
}
/** Writes serialize with sharing and message sequencing. Reads recheck access on every poll. */
export async function channel(
  id: string,
  ctx: ActionContext,
  write = false,
  manage = false,
) {
  const agent =
    ctx.actor.kind === "agent"
      ? await requireManagedAgentGrant(ctx, "channel", id, write)
      : null;
  if (agent && manage)
    throw new ActionError("FORBIDDEN", "Agents cannot manage channels");
  if (!agent) await member(ctx, write);
  if (write && !ctx.permissions.includes("messaging:write"))
    throw new ActionError("FORBIDDEN", "Messaging write access is required");
  const userId = agent?.ownerUserId ?? ctx.actor.id;
  const query = ctx.tx
    .select()
    .from(channels)
    .where(
      and(eq(channels.organizationId, ctx.organizationId), eq(channels.id, id)),
    );
  const [c] = await (write ? query.for("update") : query);
  if (!c) throw new ActionError("NOT_FOUND", "Channel is unavailable");
  if (c.visibility !== "workspace") {
    const [grant] = await ctx.tx
      .select()
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.organizationId, ctx.organizationId),
          eq(channelMembers.channelId, id),
          eq(channelMembers.userId, userId),
        ),
      );
    if (!grant) throw new ActionError("NOT_FOUND", "Channel is unavailable");
  }
  if (manage && (c.visibility !== "private" || c.ownerId !== ctx.actor.id))
    throw new ActionError(
      "FORBIDDEN",
      "Only the private channel owner can manage members",
    );
  return c;
}
export async function message(
  id: string,
  channelId: string,
  ctx: ActionContext,
) {
  const [m] = await ctx.tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, ctx.organizationId),
        eq(messages.channelId, channelId),
        eq(messages.id, id),
      ),
    );
  if (!m) throw new ActionError("NOT_FOUND", "Message is unavailable");
  return m;
}
