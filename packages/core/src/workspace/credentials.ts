import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import {
  AgentAutonomyPolicy,
  AgentCredential,
  AgentCredentialSecret,
  IssueAgentCredential,
  IssuedAgentCredential,
  ListAgentCredentials,
  RevokeAgentCredential,
  RotateAgentCredential,
} from "@owneverything/contracts";
import { z } from "zod";
import {
  ActionError,
  agentCallablePermissions,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { agentCredentials, managedAgents } from "./agent-schema.ts";
import { workspaceRole } from "./members.ts";
import { responsibleRole } from "./agents.ts";

/** The stored form of a credential secret. The secret itself is never stored. */
export const agentCredentialHash = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

/** 32 random bytes, prefixed so that secret scanners can recognise a leak. */
function newSecret() {
  return `oe_agent_${randomBytes(32).toString("base64url")}`;
}

type Row = typeof agentCredentials.$inferSelect;
function view(row: Row): z.infer<typeof AgentCredential> {
  const now = Date.now();
  return {
    agentId: row.agentId,
    version: row.version,
    permissions: row.permissions,
    status: row.revokedAt
      ? "revoked"
      : row.expiresAt && row.expiresAt.getTime() <= now
        ? "expired"
        : "active",
    createdBy: row.createdBy,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedBy: row.revokedBy,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

/** Credential administration needs a person with live owner membership. */
async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  )
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage agent credentials",
    );
}

/** Locks the identity row and requires it to be enabled with a current responsible member. */
async function lockUsableIdentity(ctx: ActionContext, agentId: string) {
  const [identity] = await ctx.tx
    .select()
    .from(managedAgents)
    .where(
      and(
        eq(managedAgents.organizationId, ctx.organizationId),
        eq(managedAgents.agentId, agentId),
      ),
    )
    .for("update");
  if (
    !identity?.enabled ||
    !(await responsibleRole(ctx.tx, ctx.organizationId, identity))
  )
    throw new ActionError(
      "INVALID_INPUT",
      "Choose an enabled managed agent with a current responsible member",
    );
}

function expiry(value: string | null) {
  if (value === null) return null;
  const at = new Date(value);
  if (at.getTime() <= Date.now())
    throw new ActionError("INVALID_INPUT", "Choose an expiry in the future");
  return at;
}

/**
 * Registers `workspace.agentCredential.*` (ADR 0039). Called by the core
 * workspace plugin; the registry is consulted at call time, so permissions are
 * checked against every installed plugin's agent-callable actions.
 */
export function registerAgentCredentialActions(
  actions: ActionRegistry,
  bus: EventBus,
) {
  function grantable(ctx: ActionContext, requested: readonly string[]) {
    const callable = agentCallablePermissions(actions);
    const permissions = [...new Set(requested)].sort();
    const refused = permissions.filter(
      (p) => !ctx.permissions.includes(p) || !callable.has(p),
    );
    if (refused.length)
      throw new ActionError(
        "INVALID_INPUT",
        `Not grantable to an agent credential: ${refused.join(", ")}. Grant permissions you hold that guard an agent-callable action.`,
      );
    return permissions;
  }
  /** Rotation keeps what is still grantable, so a removed plugin cannot block it. */
  function carriedOver(ctx: ActionContext, previous: readonly string[]) {
    const callable = agentCallablePermissions(actions);
    const kept = previous.filter(
      (p) => ctx.permissions.includes(p) && callable.has(p),
    );
    if (!kept.length)
      throw new ActionError(
        "INVALID_INPUT",
        "None of the current permissions is still grantable; choose new permissions",
      );
    return kept;
  }
  async function changed(
    ctx: ActionContext,
    row: Row,
    change: "issued" | "rotated" | "revoked",
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.agentCredential.changed",
        aggregateId: row.agentId,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload: { agentId: row.agentId, version: row.version, change },
      },
      { tx: ctx.tx },
    );
  }
  async function insert(
    ctx: ActionContext,
    values: {
      agentId: string;
      version: number;
      permissions: string[];
      expiresAt: Date | null;
    },
  ) {
    const secret = newSecret();
    const [row] = await ctx.tx
      .insert(agentCredentials)
      .values({
        organizationId: ctx.organizationId,
        ...values,
        secretHash: agentCredentialHash(secret),
        createdBy: ctx.actor.id,
      })
      .returning();
    return { row: row!, secret };
  }
  const current = (ctx: ActionContext, agentId: string) =>
    and(
      eq(agentCredentials.organizationId, ctx.organizationId),
      eq(agentCredentials.agentId, agentId),
      isNull(agentCredentials.revokedAt),
    );

  actions.register("workspace", {
    name: "workspace.agentCredential.list",
    description:
      "List remote agent credentials without their secrets, newest version first.",
    permission: "agent:manage",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: ListAgentCredentials,
    output: z.array(AgentCredential),
    authorize: liveOwner,
    handler: async (input, ctx) =>
      (
        await ctx.tx
          .select()
          .from(agentCredentials)
          .where(
            and(
              eq(agentCredentials.organizationId, ctx.organizationId),
              input.agentId
                ? eq(agentCredentials.agentId, input.agentId)
                : undefined,
            ),
          )
          .orderBy(agentCredentials.agentId, desc(agentCredentials.version))
          .limit(input.limit)
      ).map(view),
  });
  actions.register("workspace", {
    name: "workspace.agentCredential.issue",
    description:
      "Issue a remote MCP credential for an enabled managed agent. The secret is shown once.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    secretResultFields: ["secret"],
    input: IssueAgentCredential,
    output: IssuedAgentCredential,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockUsableIdentity(ctx, input.agentId);
      const permissions = grantable(ctx, input.permissions);
      const expiresAt = expiry(input.expiresAt);
      if (
        (
          await ctx.tx
            .select({ version: agentCredentials.version })
            .from(agentCredentials)
            .where(current(ctx, input.agentId))
        ).length
      )
        throw new ActionError(
          "CONFLICT",
          "This agent already has a credential; rotate or revoke it",
        );
      const [latest] = await ctx.tx
        .select({ version: agentCredentials.version })
        .from(agentCredentials)
        .where(
          and(
            eq(agentCredentials.organizationId, ctx.organizationId),
            eq(agentCredentials.agentId, input.agentId),
          ),
        )
        .orderBy(desc(agentCredentials.version))
        .limit(1);
      const { row, secret } = await insert(ctx, {
        agentId: input.agentId,
        version: (latest?.version ?? 0) + 1,
        permissions,
        expiresAt,
      });
      await changed(ctx, row, "issued");
      return { ...view(row), secret };
    },
  });
  actions.register("workspace", {
    name: "workspace.agentCredential.rotate",
    description:
      "Replace an agent's credential with a new version and revoke the old one. The new secret is shown once.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    secretResultFields: ["secret"],
    input: RotateAgentCredential,
    output: IssuedAgentCredential,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await lockUsableIdentity(ctx, input.agentId);
      const [old] = await ctx.tx
        .update(agentCredentials)
        .set({
          revokedAt: sql`now()`,
          revokedBy: ctx.actor.id,
          secretHash: null,
        })
        .where(
          and(
            current(ctx, input.agentId),
            eq(agentCredentials.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!old)
        throw new ActionError(
          "CONFLICT",
          "Credential changed; refresh before rotating",
        );
      const { row, secret } = await insert(ctx, {
        agentId: input.agentId,
        version: old.version + 1,
        permissions: input.permissions
          ? grantable(ctx, input.permissions)
          : carriedOver(ctx, old.permissions),
        expiresAt: expiry(input.expiresAt),
      });
      await changed(ctx, row, "rotated");
      return { ...view(row), secret };
    },
  });
  actions.register("workspace", {
    name: "workspace.agentCredential.revoke",
    description:
      "Revoke an agent's current credential immediately and erase its stored hash.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: RevokeAgentCredential,
    output: AgentCredential,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .update(agentCredentials)
        .set({
          revokedAt: sql`now()`,
          revokedBy: ctx.actor.id,
          secretHash: null,
        })
        .where(
          and(
            current(ctx, input.agentId),
            eq(agentCredentials.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "Credential changed or was already revoked; refresh",
        );
      await changed(ctx, row, "revoked");
      return view(row);
    },
  });
}

/** What a verified credential contributes to a principal. */
export interface AuthenticatedAgentCredential {
  organizationId: string;
  agentId: string;
  version: number;
  /** As issued; the transport intersects them with agent-callable permissions. */
  permissions: string[];
  autonomyPolicy: AgentAutonomyPolicy;
}

/**
 * Verifies a bearer secret for one organization (ADR 0039): the credential is
 * unrevoked and unexpired, its identity is enabled and the responsible member
 * is still a workspace member. Returns null on any failure without saying
 * which check failed. Records last use at most once a minute.
 */
export async function authenticateAgentCredential(
  db: DbExecutor,
  organizationId: string,
  secret: string,
): Promise<AuthenticatedAgentCredential | null> {
  if (!AgentCredentialSecret.safeParse(secret).success) return null;
  const [row] = await db
    .select({
      agentId: agentCredentials.agentId,
      version: agentCredentials.version,
      permissions: agentCredentials.permissions,
      ownerUserId: managedAgents.ownerUserId,
      kind: managedAgents.kind,
      autonomyPolicy: managedAgents.autonomyPolicy,
    })
    .from(agentCredentials)
    .innerJoin(
      managedAgents,
      and(
        eq(managedAgents.organizationId, agentCredentials.organizationId),
        eq(managedAgents.agentId, agentCredentials.agentId),
      ),
    )
    .where(
      and(
        eq(agentCredentials.secretHash, agentCredentialHash(secret)),
        eq(agentCredentials.organizationId, organizationId),
        isNull(agentCredentials.revokedAt),
        or(
          isNull(agentCredentials.expiresAt),
          gt(agentCredentials.expiresAt, sql`now()`),
        ),
        eq(managedAgents.enabled, true),
      ),
    );
  if (!row || !(await responsibleRole(db, organizationId, row)))
    return null;
  await db
    .update(agentCredentials)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(agentCredentials.organizationId, organizationId),
        eq(agentCredentials.agentId, row.agentId),
        eq(agentCredentials.version, row.version),
        isNull(agentCredentials.revokedAt),
        or(
          isNull(agentCredentials.lastUsedAt),
          lt(agentCredentials.lastUsedAt, sql`now() - interval '1 minute'`),
        ),
      ),
    );
  return {
    organizationId,
    agentId: row.agentId,
    version: row.version,
    permissions: row.permissions,
    autonomyPolicy: AgentAutonomyPolicy.parse(row.autonomyPolicy),
  };
}
