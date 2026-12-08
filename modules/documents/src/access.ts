import { and, eq, or, sql } from "drizzle-orm";
import {
  ActionError,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import { documents, grants, spaces } from "./schema.ts";

export async function member(ctx: ActionContext) {
  return { role: await requireWorkspaceMember(ctx) };
}

/** Load a space after checking live membership, grants and, optionally, write or owner access (ADR 0011). */
export async function space(
  id: string,
  ctx: ActionContext,
  write = false,
  manage = false,
) {
  const agent =
    ctx.actor.kind === "agent"
      ? await requireManagedAgentGrant(ctx, "document-space", id, write)
      : null;
  if (agent && manage)
    throw new ActionError("FORBIDDEN", "Agents cannot manage spaces");
  const m = agent ? { role: agent.role } : await member(ctx);
  const userId = agent?.ownerUserId ?? ctx.actor.id;
  const [s] = await ctx.tx
    .select()
    .from(spaces)
    .where(and(eq(spaces.organizationId, ctx.organizationId), eq(spaces.id, id)));
  const [g] = await ctx.tx
    .select()
    .from(grants)
    .where(
      and(
        eq(grants.organizationId, ctx.organizationId),
        eq(grants.spaceId, id),
        eq(grants.userId, userId),
      ),
    );
  if (!s || (s.visibility === "private" && s.ownerId !== userId && !g))
    throw new ActionError("NOT_FOUND", "Space is unavailable");
  if (manage && s.ownerId !== userId)
    throw new ActionError("FORBIDDEN", "Only the space owner can change sharing");
  if (
    write &&
    (m.role === "viewer" ||
      !ctx.permissions.includes("documents:write") ||
      (s.visibility === "private" && s.ownerId !== userId && g?.role !== "editor"))
  )
    throw new ActionError("FORBIDDEN", "This space is read-only");
  return s;
}

export async function document(id: string, ctx: ActionContext, write = false) {
  return (await documentWithSpace(id, ctx, write)).document;
}

export async function documentWithSpace(
  id: string,
  ctx: ActionContext,
  write = false,
) {
  const [d] = await ctx.tx
    .select()
    .from(documents)
    .where(
      and(eq(documents.organizationId, ctx.organizationId), eq(documents.id, id)),
    );
  if (!d) throw new ActionError("NOT_FOUND", "Document is unavailable");
  return { document: d, space: await space(d.spaceId, ctx, write) };
}

/** SQL condition: the person can read the joined space row (owner, grant or workspace visibility). */
export function readableSpace(userId: string) {
  return or(
    eq(spaces.visibility, "workspace"),
    eq(spaces.ownerId, userId),
    sql`exists (select 1 from ${grants} where ${grants.organizationId} = ${spaces.organizationId} and ${grants.spaceId} = ${spaces.id} and ${grants.userId} = ${userId})`,
  );
}

/** Whether another current member can read a space now. Membership is checked live. */
export async function canRead(
  tx: DbExecutor,
  organizationId: string,
  s: typeof spaces.$inferSelect,
  userId: string,
) {
  if (!(await workspaceRole(tx, organizationId, userId))) return false;
  if (s.visibility === "workspace" || s.ownerId === userId) return true;
  const [g] = await tx
    .select({ userId: grants.userId })
    .from(grants)
    .where(
      and(
        eq(grants.organizationId, organizationId),
        eq(grants.spaceId, s.id),
        eq(grants.userId, userId),
      ),
    );
  return Boolean(g);
}
