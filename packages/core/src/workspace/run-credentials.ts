import { randomBytes } from "node:crypto";
import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { AgentAutonomyPolicy, RunCredentialSecret } from "@owneverything/contracts";
import {
  ActionError,
  agentCallableActions,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import { managedAgents, runCredentials } from "./agent-schema.ts";
import { agentCredentialHash } from "./credentials.ts";
import { responsibleRole } from "./agents.ts";

export interface IssueRunCredential {
  runId: string;
  /** A managed agent identity (ADR 0022) that is enabled with a current responsible member. */
  agentId: string;
  attempt: number;
  /** The only actions the credential may call directly. Each must be agent-callable. */
  actions: readonly string[];
  /** Must cover exactly the permissions of `actions`; the caller has already intersected them. */
  permissions: readonly string[];
  /** The end of the run's lease. */
  expiresAt: Date;
}

/**
 * Issues the `run` scope of an agent credential (ADRs 0039 and 0044). Called
 * by the module that owns the run, inside the transaction that leases it, so
 * the credential exists exactly when the lease does. Returns the secret once;
 * only its hash is stored. A later attempt of the same run replaces the row.
 */
export async function issueRunCredential(
  ctx: ActionContext,
  registry: ActionRegistry,
  input: IssueRunCredential,
): Promise<string> {
  const callable = new Map(
    agentCallableActions(registry).map((a) => [a.name, a.permission]),
  );
  const actions = [...new Set(input.actions)].sort();
  const refused = actions.filter((a) => !callable.has(a));
  if (refused.length)
    throw new ActionError(
      "INVALID_INPUT",
      `Not callable by agents: ${refused.join(", ")}`,
    );
  const needed = new Set(actions.map((a) => callable.get(a)!));
  const permissions = [...new Set(input.permissions)].sort();
  if (
    permissions.length !== needed.size ||
    permissions.some((p) => !needed.has(p))
  )
    throw new ActionError(
      "INVALID_INPUT",
      "Run credential permissions must be exactly those of its actions",
    );
  if (input.expiresAt.getTime() <= Date.now())
    throw new ActionError("INVALID_INPUT", "Choose an expiry in the future");
  const [identity] = await ctx.tx
    .select()
    .from(managedAgents)
    .where(
      and(
        eq(managedAgents.organizationId, ctx.organizationId),
        eq(managedAgents.agentId, input.agentId),
      ),
    )
    .for("share");
  if (
    !identity?.enabled ||
    !(await responsibleRole(ctx.tx, ctx.organizationId, identity))
  )
    throw new ActionError(
      "INVALID_INPUT",
      "Run credentials need an enabled managed agent with a current responsible member",
    );
  const secret = `oe_run_${randomBytes(32).toString("base64url")}`;
  const values = {
    agentId: input.agentId,
    attempt: input.attempt,
    secretHash: agentCredentialHash(secret),
    permissions,
    actions,
    expiresAt: input.expiresAt,
    revokedAt: null,
    lastUsedAt: null,
  };
  await ctx.tx
    .insert(runCredentials)
    .values({
      organizationId: ctx.organizationId,
      runId: input.runId,
      ...values,
    })
    .onConflictDoUpdate({
      target: [runCredentials.organizationId, runCredentials.runId],
      set: { ...values, createdAt: sql`now()` },
    });
  return secret;
}

/** Erases the hash, so the credential stops working for every later request. */
export async function revokeRunCredential(
  tx: DbExecutor,
  organizationId: string,
  runId: string,
): Promise<void> {
  await tx
    .update(runCredentials)
    .set({ revokedAt: sql`now()`, secretHash: null })
    .where(
      and(
        eq(runCredentials.organizationId, organizationId),
        eq(runCredentials.runId, runId),
        isNull(runCredentials.revokedAt),
      ),
    );
}

/** What a verified run credential contributes to a principal. */
export interface AuthenticatedRunCredential {
  organizationId: string;
  agentId: string;
  runId: string;
  attempt: number;
  /** As issued; the transport intersects them with agent-callable permissions. */
  permissions: string[];
  /** The only actions this principal may call. */
  actions: string[];
  autonomyPolicy: AgentAutonomyPolicy;
}

/**
 * Verifies a run credential for one organization: unrevoked, unexpired (the
 * lease has not ended), its identity enabled and the responsible member still a
 * workspace member. Returns null on any failure without saying which check
 * failed. Records last use at most once a minute.
 */
export async function authenticateRunCredential(
  db: DbExecutor,
  organizationId: string,
  secret: string,
): Promise<AuthenticatedRunCredential | null> {
  if (!RunCredentialSecret.safeParse(secret).success) return null;
  const [row] = await db
    .select({
      runId: runCredentials.runId,
      agentId: runCredentials.agentId,
      attempt: runCredentials.attempt,
      permissions: runCredentials.permissions,
      actions: runCredentials.actions,
      ownerUserId: managedAgents.ownerUserId,
      kind: managedAgents.kind,
      autonomyPolicy: managedAgents.autonomyPolicy,
    })
    .from(runCredentials)
    .innerJoin(
      managedAgents,
      and(
        eq(managedAgents.organizationId, runCredentials.organizationId),
        eq(managedAgents.agentId, runCredentials.agentId),
      ),
    )
    .where(
      and(
        eq(runCredentials.secretHash, agentCredentialHash(secret)),
        eq(runCredentials.organizationId, organizationId),
        isNull(runCredentials.revokedAt),
        gt(runCredentials.expiresAt, sql`now()`),
        eq(managedAgents.enabled, true),
      ),
    );
  if (!row || !(await responsibleRole(db, organizationId, row)))
    return null;
  await db
    .update(runCredentials)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(runCredentials.organizationId, organizationId),
        eq(runCredentials.runId, row.runId),
        isNull(runCredentials.revokedAt),
        or(
          isNull(runCredentials.lastUsedAt),
          lt(runCredentials.lastUsedAt, sql`now() - interval '1 minute'`),
        ),
      ),
    );
  return {
    organizationId,
    agentId: row.agentId,
    runId: row.runId,
    attempt: row.attempt,
    permissions: row.permissions,
    actions: row.actions,
    autonomyPolicy: AgentAutonomyPolicy.parse(row.autonomyPolicy),
  };
}
