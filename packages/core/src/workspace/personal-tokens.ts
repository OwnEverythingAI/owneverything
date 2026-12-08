import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  IssuePersonalToken,
  IssuedPersonalToken,
  ListPersonalTokens,
  PersonalToken,
  PersonalTokenSecret,
  RevokePersonalToken,
  type PersonalTokenAuthMethod,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { Role } from "../auth/index.ts";
import { memberships } from "../auth/schema.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { requireWorkspaceMember, workspaceRole } from "./members.ts";
import {
  mcpOauthClients,
  mcpOauthCodes,
  personalMcpTokens,
} from "./personal-token-schema.ts";

/** Self-serve Personal AI Connection management held by all workspace roles (ADR 0062). */
export const PERSONAL_TOKEN_SELF = "personal-token:self";

/** The stored form of a personal token secret. The secret itself is never stored. */
export const personalTokenHash = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

/** 32 random bytes, prefixed so secret scanners and HTTP MCP routing recognize it. */
export function newPersonalTokenSecret(): string {
  return `oe_user_${randomBytes(32).toString("base64url")}`;
}

type Row = typeof personalMcpTokens.$inferSelect;

function view(row: Row): z.infer<typeof PersonalToken> {
  const now = Date.now();
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    authMethod: row.authMethod,
    clientId: row.clientId ?? null,
    status: row.revokedAt
      ? "revoked"
      : row.expiresAt && row.expiresAt.getTime() <= now
        ? "expired"
        : "active",
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

function expiry(value: string | null): Date | null {
  if (value === null) return null;
  const at = new Date(value);
  if (at.getTime() <= Date.now()) {
    throw new ActionError("INVALID_INPUT", "Choose an expiry in the future");
  }
  return at;
}

/**
 * Registers `workspace.personalToken.*` (ADR 0062).
 * All actions require a signed-in human member in the browser or operator CLI
 * (`personalAiCallable: false`) so a prompt-injected MCP client can never
 * list, mint, or revoke its own or another token.
 */
export function registerPersonalTokenActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  async function changed(
    ctx: ActionContext,
    row: Row,
    change: "issued" | "revoked",
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.personalToken.changed",
        aggregateId: row.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload: {
          tokenId: row.id,
          userId: row.userId,
          authMethod: row.authMethod,
          change,
        },
      },
      { tx: ctx.tx },
    );
  }

  actions.register("workspace", {
    name: "workspace.personalToken.list",
    description:
      "List the signed-in member's own Personal AI Connection tokens without secrets, newest first.",
    permission: PERSONAL_TOKEN_SELF,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: ListPersonalTokens,
    output: z.array(PersonalToken),
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(personalMcpTokens)
        .where(
          and(
            eq(personalMcpTokens.organizationId, ctx.organizationId),
            eq(personalMcpTokens.userId, ctx.actor.id),
            input.includeRevoked ? undefined : isNull(personalMcpTokens.revokedAt),
          ),
        )
        .orderBy(desc(personalMcpTokens.createdAt), desc(personalMcpTokens.id))
        .limit(input.limit);
      return rows.map(view);
    },
  });

  actions.register("workspace", {
    name: "workspace.personalToken.issue",
    description:
      "Issue a Personal AI Connection token inheriting the signed-in member's live workspace role. The secret is shown once.",
    permission: PERSONAL_TOKEN_SELF,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    secretResultFields: ["secret"],
    input: IssuePersonalToken,
    output: IssuedPersonalToken,
    touches: (_input, created) => [
      { module: "workspace", type: "personalToken", id: created.id },
    ],
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const expiresAt = expiry(input.expiresAt);
      const id = randomUUID();
      const secret = newPersonalTokenSecret();
      const [row] = await ctx.tx
        .insert(personalMcpTokens)
        .values({
          organizationId: ctx.organizationId,
          id,
          userId: ctx.actor.id,
          name: input.name,
          authMethod: "token",
          clientId: null,
          secretHash: personalTokenHash(secret),
          expiresAt,
        })
        .returning();
      await changed(ctx, row!, "issued");
      return { ...view(row!), secret };
    },
  });

  actions.register("workspace", {
    name: "workspace.personalToken.revoke",
    description:
      "Revoke a Personal AI Connection token immediately and erase its stored hash.",
    permission: PERSONAL_TOKEN_SELF,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    input: RevokePersonalToken,
    output: PersonalToken,
    touches: (input) => [
      { module: "workspace", type: "personalToken", id: input.id },
    ],
    authorize: async (_input, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const [existing] = await ctx.tx
        .select()
        .from(personalMcpTokens)
        .where(
          and(
            eq(personalMcpTokens.organizationId, ctx.organizationId),
            eq(personalMcpTokens.id, input.id),
          ),
        )
        .for("update");
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Personal token not found");
      }
      if (existing.userId !== ctx.actor.id) {
        const callerRole = await workspaceRole(
          ctx.tx,
          ctx.organizationId,
          ctx.actor.id,
        );
        if (callerRole !== "owner") {
          throw new ActionError("NOT_FOUND", "Personal token not found");
        }
      }
      if (existing.revokedAt) {
        throw new ActionError("CONFLICT", "Personal token was already revoked");
      }
      const [revoked] = await ctx.tx
        .update(personalMcpTokens)
        .set({
          revokedAt: sql`now()`,
          revokedBy: ctx.actor.id,
          secretHash: null,
        })
        .where(
          and(
            eq(personalMcpTokens.organizationId, ctx.organizationId),
            eq(personalMcpTokens.id, existing.id),
            isNull(personalMcpTokens.revokedAt),
          ),
        )
        .returning();
      if (!revoked) {
        throw new ActionError("CONFLICT", "Personal token was already revoked");
      }
      await changed(ctx, revoked, "revoked");
      return view(revoked);
    },
  });
}

/** Issues an OAuth 2.1-minted Personal AI Connection token for a workspace member. */
export async function issuePersonalTokenForOAuth(
  db: DbExecutor,
  input: {
    organizationId: string;
    userId: string;
    name: string;
    clientId: string;
    expiresAt?: Date | null;
  },
): Promise<{ token: z.infer<typeof PersonalToken>; secret: string }> {
  const id = randomUUID();
  const secret = newPersonalTokenSecret();
  const [row] = await db
    .insert(personalMcpTokens)
    .values({
      organizationId: input.organizationId,
      id,
      userId: input.userId,
      name: input.name,
      authMethod: "oauth",
      clientId: input.clientId,
      secretHash: personalTokenHash(secret),
      expiresAt: input.expiresAt ?? null,
    })
    .returning();
  return { token: view(row!), secret };
}

/** What a verified Personal AI Connection token contributes to a principal. */
export interface AuthenticatedPersonalToken {
  organizationId: string;
  tokenId: string;
  userId: string;
  name: string;
  authMethod: PersonalTokenAuthMethod;
  role: Role;
}

/**
 * Verifies an `oe_user_` bearer token against `personal_mcp_tokens` and the
 * holder's live workspace membership (ADR 0062). Returns null on any failure
 * without distinguishing the reason. Throttles `lastUsedAt` updates to at most
 * once per minute.
 */
export async function authenticatePersonalToken(
  db: DbExecutor,
  organizationId: string,
  secret: string,
): Promise<AuthenticatedPersonalToken | null> {
  if (!PersonalTokenSecret.safeParse(secret).success) return null;
  const [row] = await db
    .select({
      id: personalMcpTokens.id,
      userId: personalMcpTokens.userId,
      name: personalMcpTokens.name,
      authMethod: personalMcpTokens.authMethod,
      role: memberships.role,
    })
    .from(personalMcpTokens)
    .innerJoin(
      memberships,
      and(
        eq(memberships.organizationId, personalMcpTokens.organizationId),
        eq(memberships.userId, personalMcpTokens.userId),
      ),
    )
    .where(
      and(
        eq(personalMcpTokens.secretHash, personalTokenHash(secret)),
        eq(personalMcpTokens.organizationId, organizationId),
        isNull(personalMcpTokens.revokedAt),
        or(
          isNull(personalMcpTokens.expiresAt),
          gt(personalMcpTokens.expiresAt, sql`now()`),
        ),
      ),
    );
  if (
    !row ||
    (row.role !== "owner" && row.role !== "editor" && row.role !== "viewer")
  ) {
    return null;
  }
  await db
    .update(personalMcpTokens)
    .set({ lastUsedAt: sql`now()` })
    .where(
      and(
        eq(personalMcpTokens.organizationId, organizationId),
        eq(personalMcpTokens.id, row.id),
        isNull(personalMcpTokens.revokedAt),
        or(
          isNull(personalMcpTokens.lastUsedAt),
          lt(personalMcpTokens.lastUsedAt, sql`now() - interval '1 minute'`),
        ),
      ),
    );
  return {
    organizationId,
    tokenId: row.id,
    userId: row.userId,
    name: row.name,
    authMethod: row.authMethod,
    role: row.role,
  };
}

/** Registers a dynamic OAuth 2.1 client for MCP in this workspace (ADR 0062). */
export async function registerMcpOAuthClient(
  db: DbExecutor,
  input: {
    organizationId: string;
    clientName: string;
    redirectUris: readonly string[];
  },
): Promise<{ clientId: string; clientName: string; redirectUris: string[] }> {
  const clientId = `oe_oauth_${randomBytes(18).toString("base64url")}`;
  const [row] = await db
    .insert(mcpOauthClients)
    .values({
      organizationId: input.organizationId,
      clientId,
      clientName: input.clientName,
      redirectUris: [...input.redirectUris],
    })
    .returning();
  return {
    clientId: row!.clientId,
    clientName: row!.clientName,
    redirectUris: row!.redirectUris,
  };
}

/** Looks up a dynamically registered MCP OAuth 2.1 client in this workspace. */
export async function getMcpOAuthClient(
  db: DbExecutor,
  organizationId: string,
  clientId: string,
): Promise<{ clientId: string; clientName: string; redirectUris: string[] } | null> {
  const [row] = await db
    .select({
      clientId: mcpOauthClients.clientId,
      clientName: mcpOauthClients.clientName,
      redirectUris: mcpOauthClients.redirectUris,
    })
    .from(mcpOauthClients)
    .where(
      and(
        eq(mcpOauthClients.organizationId, organizationId),
        eq(mcpOauthClients.clientId, clientId),
      ),
    );
  return row ?? null;
}

/** Stores a short-lived single-use MCP OAuth 2.1 authorization code hash. */
export async function createMcpOAuthCode(
  db: DbExecutor,
  input: {
    organizationId: string;
    codeHash: string;
    clientId: string;
    clientName: string;
    userId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string | null;
    expiresAt: Date;
  },
): Promise<void> {
  await db.insert(mcpOauthCodes).values(input);
}

/** Atomically consumes an unconsumed, unexpired MCP OAuth 2.1 authorization code and verifies live membership. */
export async function consumeMcpOAuthCode(
  db: DbExecutor,
  organizationId: string,
  codeHash: string,
): Promise<{
  clientId: string;
  clientName: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
  role: Role;
} | null> {
  const [consumed] = await db
    .update(mcpOauthCodes)
    .set({ consumedAt: sql`now()` })
    .where(
      and(
        eq(mcpOauthCodes.organizationId, organizationId),
        eq(mcpOauthCodes.codeHash, codeHash),
        isNull(mcpOauthCodes.consumedAt),
        gt(mcpOauthCodes.expiresAt, sql`now()`),
      ),
    )
    .returning();
  if (!consumed) return null;
  const role = await workspaceRole(db, organizationId, consumed.userId);
  if (!role) return null;
  return {
    clientId: consumed.clientId,
    clientName: consumed.clientName,
    userId: consumed.userId,
    redirectUri: consumed.redirectUri,
    codeChallenge: consumed.codeChallenge,
    resource: consumed.resource,
    role,
  };
}
