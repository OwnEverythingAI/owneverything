import { and, asc, eq, inArray } from "drizzle-orm";
import { ActionError, type ActionContext } from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import { memberships, user } from "../auth/schema.ts";

/**
 * Membership helpers for modules (ADR 0014). Modules call these instead of
 * importing core's authentication tables, which remain internal to core.
 */
export type WorkspaceRole = "owner" | "editor" | "viewer";
export interface WorkspaceMemberName {
  id: string;
  name: string;
}

/** The user's current role in the workspace, or null when they are not a member. */
export async function workspaceRole(
  tx: DbExecutor,
  organizationId: string,
  userId: string,
): Promise<WorkspaceRole | null> {
  const [row] = await tx
    .select({ role: memberships.role })
    .from(memberships)
    .where(
      and(
        eq(memberships.organizationId, organizationId),
        eq(memberships.userId, userId),
      ),
    );
  return row?.role ?? null;
}

export async function isWorkspaceMember(
  tx: DbExecutor,
  organizationId: string,
  userId: string,
): Promise<boolean> {
  return (await workspaceRole(tx, organizationId, userId)) !== null;
}

/**
 * Requires the acting principal to be a person with live membership and
 * returns their role. Use it when an action must recheck access inside its
 * transaction; service and agent principals are rejected.
 */
export async function requireWorkspaceMember(
  ctx: ActionContext,
): Promise<WorkspaceRole> {
  const role =
    ctx.actor.kind === "user"
      ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
      : null;
  if (!role)
    throw new ActionError(
      "FORBIDDEN",
      "Current workspace membership is required",
    );
  return role;
}

/**
 * Display names of current members, ordered by name. Pass `userIds` to keep
 * only those users; IDs that are not current members are omitted. Omit it for
 * every current member.
 */
export async function workspaceMemberNames(
  tx: DbExecutor,
  organizationId: string,
  userIds?: readonly string[],
): Promise<WorkspaceMemberName[]> {
  if (userIds && userIds.length === 0) return [];
  return tx
    .select({ id: user.id, name: user.name })
    .from(memberships)
    .innerJoin(user, eq(user.id, memberships.userId))
    .where(
      and(
        eq(memberships.organizationId, organizationId),
        userIds ? inArray(memberships.userId, [...userIds]) : undefined,
      ),
    )
    .orderBy(asc(user.name), asc(user.id));
}

/** Current members holding one of these roles, ordered by name; for example owners to notify (ADR 0054). */
export async function workspaceMembersWithRole(
  tx: DbExecutor,
  organizationId: string,
  roles: readonly WorkspaceRole[],
): Promise<WorkspaceMemberName[]> {
  if (!roles.length) return [];
  return tx
    .select({ id: user.id, name: user.name })
    .from(memberships)
    .innerJoin(user, eq(user.id, memberships.userId))
    .where(
      and(
        eq(memberships.organizationId, organizationId),
        inArray(memberships.role, [...roles]),
      ),
    )
    .orderBy(asc(user.name), asc(user.id));
}
