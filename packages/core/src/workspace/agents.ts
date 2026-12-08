import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ActionError, type ActionContext } from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import { workspaceRole, type WorkspaceRole } from "./members.ts";
import { managedAgents, managedAgentGrants } from "./agent-schema.ts";

type Identity = Pick<typeof managedAgents.$inferSelect, "kind" | "ownerUserId">;

/**
 * The responsible member's current role when it lets the identity act, else
 * null. Module identities keep ADR 0022's rule (any current member);
 * registered identities (ADR 0058) need a current owner or editor, so
 * demoting the responsible member to viewer disables access.
 */
export async function responsibleRole(
  tx: DbExecutor,
  organizationId: string,
  identity: Identity,
): Promise<WorkspaceRole | null> {
  const role = await workspaceRole(tx, organizationId, identity.ownerUserId);
  if (identity.kind === "registered" && role === "viewer") return null;
  return role;
}

const Access = z.strictObject({
  agentId: z.string().min(1).max(200),
  ownerUserId: z.string().min(1).max(200),
  enabled: z.boolean(),
  documentSpaceIds: z.array(z.uuid()).max(100),
  channelIds: z.array(z.uuid()).max(100),
  projectIds: z.array(z.uuid()).max(100).default([]),
});
/** Called by the owning module inside its configuration action transaction. */
export async function setManagedAgentAccess(
  ctx: ActionContext,
  input: z.input<typeof Access>,
) {
  const i = Access.parse(input);
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  )
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can configure managed agents",
    );
  if (!(await workspaceRole(ctx.tx, ctx.organizationId, i.ownerUserId)))
    throw new ActionError(
      "INVALID_INPUT",
      "Choose a current responsible workspace member",
    );
  // Upserting the identity serializes concurrent full grant replacements.
  // A module never takes over a workspace-registered identity (ADR 0058).
  const [saved] = await ctx.tx
    .insert(managedAgents)
    .values({
      organizationId: ctx.organizationId,
      agentId: i.agentId,
      ownerUserId: i.ownerUserId,
      enabled: i.enabled,
    })
    .onConflictDoUpdate({
      target: [managedAgents.organizationId, managedAgents.agentId],
      set: { ownerUserId: i.ownerUserId, enabled: i.enabled },
      setWhere: eq(managedAgents.kind, "module"),
    })
    .returning({ agentId: managedAgents.agentId });
  if (!saved)
    throw new ActionError(
      "CONFLICT",
      "This agent ID belongs to a workspace-registered identity",
    );
  await ctx.tx
    .delete(managedAgentGrants)
    .where(
      and(
        eq(managedAgentGrants.organizationId, ctx.organizationId),
        eq(managedAgentGrants.agentId, i.agentId),
      ),
    );
  const grants = [...new Set(i.documentSpaceIds)].map((resourceId) => ({
    organizationId: ctx.organizationId,
    agentId: i.agentId,
    resourceKind: "document-space" as const,
    resourceId,
  }));
  const channels = [...new Set(i.channelIds)].map((resourceId) => ({
    organizationId: ctx.organizationId,
    agentId: i.agentId,
    resourceKind: "channel" as const,
    resourceId,
  }));
  const projects = [...new Set(i.projectIds)].map((resourceId) => ({
    organizationId: ctx.organizationId,
    agentId: i.agentId,
    resourceKind: "project" as const,
    resourceId,
  }));
  if (grants.length + channels.length + projects.length)
    await ctx.tx
      .insert(managedAgentGrants)
      .values([...grants, ...channels, ...projects]);
}

/** The responsible member constrains access; this never substitutes their actor. */
export async function requireManagedAgent(ctx: ActionContext) {
  const [identity] =
    ctx.actor.kind === "agent"
      ? await ctx.tx
          .select()
          .from(managedAgents)
          .where(
            and(
              eq(managedAgents.organizationId, ctx.organizationId),
              eq(managedAgents.agentId, ctx.actor.id),
              eq(managedAgents.enabled, true),
            ),
          )
      : [];
  const role = identity
    ? await responsibleRole(ctx.tx, ctx.organizationId, identity)
    : null;
  if (!identity || !role)
    throw new ActionError(
      "FORBIDDEN",
      "Enabled managed agent and current responsible member are required",
    );
  return {
    ownerUserId: identity.ownerUserId,
    role,
    kind: identity.kind,
    briefs: identity.briefs,
  };
}

/**
 * Every access rechecks grants; receipt replay and overrides run after this check.
 * `write` (true) needs a module grant (ADR 0022);
 * `"propose"` also accepts a registered project propose grant (ADR 0058).
 * Read accepts any grant.
 */
export async function requireManagedAgentGrant(
  ctx: ActionContext,
  kind: "document-space" | "channel" | "project",
  id: string,
  write: boolean | "propose" = false,
) {
  const identity = await requireManagedAgent(ctx);
  const [grant] = await ctx.tx
    .select()
    .from(managedAgentGrants)
    .where(
      and(
        eq(managedAgentGrants.organizationId, ctx.organizationId),
        eq(managedAgentGrants.agentId, ctx.actor.id),
        eq(managedAgentGrants.resourceKind, kind),
        eq(managedAgentGrants.resourceId, id),
      ),
    );
  const allowed =
    !write ||
    grant?.access === "write" ||
    (write === "propose" && grant?.access === "propose");
  if (!grant || !allowed || (write && identity.role === "viewer"))
    throw new ActionError(
      "FORBIDDEN",
      "Managed agent resource grant is unavailable",
    );
  return identity;
}

/**
 * Memory brief reads by a managed identity (ADR 0058). Registered identities
 * need their explicit brief grant; module identities keep ADR 0034's rule that
 * being named on a brief is enough.
 */
export async function requireAgentBriefAccess(ctx: ActionContext) {
  const identity = await requireManagedAgent(ctx);
  if (identity.kind === "registered" && !identity.briefs)
    throw new ActionError(
      "FORBIDDEN",
      "This agent is not granted access to briefs",
    );
  return identity;
}

/**
 * Whether a brief may name this agent ID: false only for a registered
 * identity without its brief grant. Unknown IDs keep ADR 0034's behaviour.
 */
export async function agentMayBeNamedOnBriefs(
  tx: DbExecutor,
  organizationId: string,
  agentId: string,
): Promise<boolean> {
  const [identity] = await tx
    .select({ kind: managedAgents.kind, briefs: managedAgents.briefs })
    .from(managedAgents)
    .where(
      and(
        eq(managedAgents.organizationId, organizationId),
        eq(managedAgents.agentId, agentId),
      ),
    );
  return !identity || identity.kind !== "registered" || identity.briefs;
}

/** Includes disabled identities and other workspaces, so they cannot fall back to operator access. */
export async function isManagedAgent(ctx: ActionContext): Promise<boolean> {
  if (ctx.actor.kind !== "agent") return false;
  const [identity] = await ctx.tx
    .select({ id: managedAgents.agentId })
    .from(managedAgents)
    .where(eq(managedAgents.agentId, ctx.actor.id))
    .limit(1);
  return Boolean(identity);
}
