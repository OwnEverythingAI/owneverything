import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lte, ne, or } from "drizzle-orm";
import { z } from "zod";
import {
  CreateWorkspaceConnection,
  DisconnectWorkspaceConnection,
  GetWorkspaceConnection,
  ListWorkspaceConnections,
  UpdateWorkspaceConnection,
  WorkspaceConnectionView,
  type OAuthBroker,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import {
  openSecretRecord,
  resolveWorkspaceEncryptionKey,
  sealSecretRecord,
} from "../security/credentials.ts";
import { scrubSecrets } from "../security/outbound.ts";
import { workspaceConnections } from "./connection-schema.ts";
import { requireWorkspaceMember, workspaceRole } from "./members.ts";

export const CONNECTION_READ = "connection:read";
export const CONNECTION_MANAGE = "connection:manage";

const CONNECTION_ENCRYPTION_INFO = "owneverything:workspace-connections:v1";

type Row = typeof workspaceConnections.$inferSelect;
type View = z.infer<typeof WorkspaceConnectionView>;

export function resolveConnectionEncryptionKey(explicitKey?: string): Buffer {
  return resolveWorkspaceEncryptionKey({
    ...(explicitKey !== undefined ? { explicitKey } : {}),
    envNames: [
      "OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY",
      "OWNEVERYTHING_APP_ENCRYPTION_KEY",
    ],
    hkdfInfo: CONNECTION_ENCRYPTION_INFO,
    label: "Connection",
  });
}

function toView(row: Row): View {
  return {
    id: row.id,
    domain: row.domain,
    provider: row.provider,
    label: row.label,
    kind: row.kind,
    scope: row.scope,
    ownerUserId: row.ownerUserId,
    externalAccountId: row.externalAccountId,
    externalAccountLabel: row.externalAccountLabel,
    broker: row.broker,
    brokerConnectionId: row.brokerConnectionId,
    scopes: [...row.scopes],
    status: row.status,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    lastRefreshedAt: row.lastRefreshedAt?.toISOString() ?? null,
    lastError: row.lastError,
    secretKeys: [...row.secretKeys].sort(),
    metadata: { ...row.metadataJson },
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function canReadRow(
  row: Row,
  ctx: ActionContext,
  role: "owner" | "editor" | "viewer" | null,
): boolean {
  if (ctx.actor.kind !== "user") return true;
  if (row.scope === "member") return row.ownerUserId === ctx.actor.id;
  return role === "owner";
}

function decryptRowSecrets(
  row: Row,
  organizationId: string,
  encryptionKey?: string,
): Record<string, string> {
  if (!row.encryptedSecrets) return {};
  const key = resolveConnectionEncryptionKey(encryptionKey);
  return openSecretRecord(
    row.encryptedSecrets,
    key,
    [organizationId, row.id, row.secretVersion],
    "Workspace connection secrets could not be decrypted",
  );
}

/**
 * Reads and decrypts stored secrets for an active/non-revoked connection.
 * Intended only for trusted server-side workers/adapters, never browser callers.
 */
export async function readConnectionSecrets(
  db: DbExecutor,
  organizationId: string,
  connectionId: string,
  encryptionKey?: string,
): Promise<Record<string, string> | null> {
  const [row] = await db
    .select()
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, organizationId),
        eq(workspaceConnections.id, connectionId),
      ),
    )
    .limit(1);
  if (!row || row.status === "revoked" || !row.encryptedSecrets) return null;
  return decryptRowSecrets(row, organizationId, encryptionKey);
}

function isTokenFresh(row: Row, secrets: Record<string, string>, leewayMs: number): string | null {
  const accessToken = secrets["accessToken"];
  if (row.status !== "active" || !accessToken) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now() + leewayMs) {
    return null;
  }
  return accessToken;
}

/**
 * Returns a fresh OAuth access token for a workspace connection, acquiring an
 * atomic database lease so concurrent workers do not race rotating refresh
 * tokens. Never holds a database transaction open across the external HTTP call.
 */
export async function refreshConnectionToken(input: {
  db: Db;
  organizationId: string;
  connectionId: string;
  broker: OAuthBroker;
  encryptionKey?: string;
  leewaySeconds?: number;
  leaseSeconds?: number;
  maxWaitMs?: number;
}): Promise<{ accessToken: string; expiresAt: string | null; refreshed: boolean }> {
  const leewayMs = Math.max(0, input.leewaySeconds ?? 60) * 1000;
  const leaseMs = Math.max(1, input.leaseSeconds ?? 30) * 1000;
  const maxWaitMs = Math.max(50, input.maxWaitMs ?? 5000);

  const [initial] = await input.db
    .select()
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, input.organizationId),
        eq(workspaceConnections.id, input.connectionId),
      ),
    )
    .limit(1);
  if (!initial) {
    throw new ActionError("NOT_FOUND", "Workspace connection not found");
  }
  if (initial.status === "revoked") {
    throw new ActionError("CONFLICT", "Workspace connection has been revoked");
  }
  const initialSecrets = decryptRowSecrets(
    initial,
    input.organizationId,
    input.encryptionKey,
  );
  const freshInitial = isTokenFresh(initial, initialSecrets, leewayMs);
  if (freshInitial) {
    return {
      accessToken: freshInitial,
      expiresAt: initial.expiresAt?.toISOString() ?? null,
      refreshed: false,
    };
  }

  const lockOwner = randomUUID();
  const deadline = Date.now() + maxWaitMs;
  let claimed: Row | undefined;

  for (;;) {
    const now = new Date();
    const lockedUntil = new Date(now.getTime() + leaseMs);
    const [locked] = await input.db
      .update(workspaceConnections)
      .set({
        refreshLockedUntil: lockedUntil,
        refreshLockOwner: lockOwner,
      })
      .where(
        and(
          eq(workspaceConnections.organizationId, input.organizationId),
          eq(workspaceConnections.id, input.connectionId),
          ne(workspaceConnections.status, "revoked"),
          or(
            isNull(workspaceConnections.refreshLockedUntil),
            lte(workspaceConnections.refreshLockedUntil, now),
          ),
        ),
      )
      .returning();
    if (locked) {
      claimed = locked;
      break;
    }

    const [latest] = await input.db
      .select()
      .from(workspaceConnections)
      .where(
        and(
          eq(workspaceConnections.organizationId, input.organizationId),
          eq(workspaceConnections.id, input.connectionId),
        ),
      )
      .limit(1);
    if (!latest) {
      throw new ActionError("NOT_FOUND", "Workspace connection not found");
    }
    if (latest.status === "revoked") {
      throw new ActionError("CONFLICT", "Workspace connection has been revoked");
    }
    const latestSecrets = decryptRowSecrets(
      latest,
      input.organizationId,
      input.encryptionKey,
    );
    const freshLatest = isTokenFresh(latest, latestSecrets, leewayMs);
    if (freshLatest) {
      return {
        accessToken: freshLatest,
        expiresAt: latest.expiresAt?.toISOString() ?? null,
        refreshed: false,
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new ActionError(
        "CONFLICT",
        "Timed out waiting for workspace connection token refresh",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
  }

  const claimedSecrets = decryptRowSecrets(
    claimed,
    input.organizationId,
    input.encryptionKey,
  );
  const freshClaimed = isTokenFresh(claimed, claimedSecrets, leewayMs);
  if (freshClaimed) {
    await input.db
      .update(workspaceConnections)
      .set({
        refreshLockedUntil: null,
        refreshLockOwner: null,
      })
      .where(
        and(
          eq(workspaceConnections.organizationId, input.organizationId),
          eq(workspaceConnections.id, claimed.id),
          eq(workspaceConnections.refreshLockOwner, lockOwner),
        ),
      )
      .catch(() => {});
    return {
      accessToken: freshClaimed,
      expiresAt: claimed.expiresAt?.toISOString() ?? null,
      refreshed: false,
    };
  }

  try {
    const tokenSet = await input.broker.getAccessToken({
      organizationId: input.organizationId,
      connectionId: claimed.id,
      provider: claimed.provider,
      brokerConnectionId: claimed.brokerConnectionId,
      refreshToken: claimedSecrets["refreshToken"] ?? null,
    });

    const nextSecrets: Record<string, string> = {
      ...claimedSecrets,
      accessToken: tokenSet.accessToken,
    };
    if (tokenSet.refreshToken !== undefined) {
      if (tokenSet.refreshToken === null) {
        delete nextSecrets["refreshToken"];
      } else {
        nextSecrets["refreshToken"] = tokenSet.refreshToken;
      }
    }

    const key = resolveConnectionEncryptionKey(input.encryptionKey);
    const nextSecretVersion = claimed.secretVersion + 1;
    const nextSecretKeys = Object.keys(nextSecrets).sort();
    const nextEncryptedSecrets = sealSecretRecord(nextSecrets, key, [
      input.organizationId,
      claimed.id,
      nextSecretVersion,
    ]);
    const now = new Date();
    const nextExpiresAt = tokenSet.expiresAt ? new Date(tokenSet.expiresAt) : null;

    const [saved] = await input.db
      .update(workspaceConnections)
      .set({
        encryptedSecrets: nextEncryptedSecrets,
        secretKeys: nextSecretKeys,
        secretVersion: nextSecretVersion,
        expiresAt: nextExpiresAt,
        lastRefreshedAt: now,
        lastError: null,
        status: "active",
        ...(tokenSet.scopes ? { scopes: tokenSet.scopes } : {}),
        ...(tokenSet.brokerConnectionId !== undefined
          ? { brokerConnectionId: tokenSet.brokerConnectionId }
          : {}),
        ...(tokenSet.externalAccountId !== undefined
          ? { externalAccountId: tokenSet.externalAccountId }
          : {}),
        ...(tokenSet.externalAccountLabel !== undefined
          ? { externalAccountLabel: tokenSet.externalAccountLabel }
          : {}),
        refreshLockedUntil: null,
        refreshLockOwner: null,
        version: claimed.version + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(workspaceConnections.organizationId, input.organizationId),
          eq(workspaceConnections.id, claimed.id),
          eq(workspaceConnections.refreshLockOwner, lockOwner),
          ne(workspaceConnections.status, "revoked"),
        ),
      )
      .returning();

    if (!saved) {
      const [current] = await input.db
        .select({ status: workspaceConnections.status })
        .from(workspaceConnections)
        .where(
          and(
            eq(workspaceConnections.organizationId, input.organizationId),
            eq(workspaceConnections.id, claimed.id),
          ),
        )
        .limit(1);
      if (current?.status === "revoked") {
        throw new ActionError("CONFLICT", "Workspace connection has been revoked");
      }
      return {
        accessToken: tokenSet.accessToken,
        expiresAt: nextExpiresAt?.toISOString() ?? null,
        refreshed: true,
      };
    }

    return {
      accessToken: tokenSet.accessToken,
      expiresAt: saved.expiresAt?.toISOString() ?? null,
      refreshed: true,
    };
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const sanitized = scrubSecrets(rawMessage, Object.values(claimedSecrets)).slice(
      0,
      500,
    );
    await input.db
      .update(workspaceConnections)
      .set({
        refreshLockedUntil: null,
        refreshLockOwner: null,
        status: "error",
        lastError: sanitized || "Token refresh failed",
        version: claimed.version + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(workspaceConnections.organizationId, input.organizationId),
          eq(workspaceConnections.id, claimed.id),
          eq(workspaceConnections.refreshLockOwner, lockOwner),
          ne(workspaceConnections.status, "revoked"),
        ),
      )
      .catch(() => {});
    throw error;
  }
}

async function liveMemberRole(
  ctx: ActionContext,
): Promise<"owner" | "editor" | "viewer" | null> {
  if (ctx.actor.kind !== "user") return null;
  return requireWorkspaceMember(ctx);
}

async function publishChange(
  bus: EventBus,
  ctx: ActionContext,
  row: Row,
  change: "created" | "updated" | "disconnected",
  occurredAt: Date,
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      type: "workspace.connection.changed",
      aggregateId: row.id,
      organizationId: ctx.organizationId,
      actor: ctx.actor,
      occurredAt: occurredAt.toISOString(),
      payload: {
        id: row.id,
        domain: row.domain,
        provider: row.provider,
        scope: row.scope,
        status: row.status,
        version: row.version,
        change,
      },
    },
    { tx: ctx.tx },
  );
}

export function registerConnectionActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  actions.register("workspace", {
    name: "workspace.connection.list",
    description:
      "List visible external connections in the workspace without exposing stored secrets.",
    permission: CONNECTION_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListWorkspaceConnections,
    output: z.array(WorkspaceConnectionView),
    authorize: async (_input, ctx) => {
      await liveMemberRole(ctx);
    },
    handler: async (input, ctx) => {
      const role =
        ctx.actor.kind === "user"
          ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
          : null;
      const scopeFilter =
        ctx.actor.kind !== "user"
          ? undefined
          : role === "owner"
            ? or(
                eq(workspaceConnections.scope, "workspace"),
                and(
                  eq(workspaceConnections.scope, "member"),
                  eq(workspaceConnections.ownerUserId, ctx.actor.id),
                ),
              )
            : and(
                eq(workspaceConnections.scope, "member"),
                eq(workspaceConnections.ownerUserId, ctx.actor.id),
              );

      const rows = await ctx.tx
        .select()
        .from(workspaceConnections)
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            scopeFilter,
            input.domain ? eq(workspaceConnections.domain, input.domain) : undefined,
            input.provider
              ? eq(workspaceConnections.provider, input.provider)
              : undefined,
            input.scope ? eq(workspaceConnections.scope, input.scope) : undefined,
            input.status ? eq(workspaceConnections.status, input.status) : undefined,
          ),
        )
        .orderBy(asc(workspaceConnections.createdAt), asc(workspaceConnections.id));

      return rows.map(toView);
    },
  });

  actions.register("workspace", {
    name: "workspace.connection.get",
    description:
      "Read one visible external connection by ID without exposing stored secrets.",
    permission: CONNECTION_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetWorkspaceConnection,
    output: WorkspaceConnectionView,
    authorize: async (_input, ctx) => {
      await liveMemberRole(ctx);
    },
    handler: async (input, ctx) => {
      const role =
        ctx.actor.kind === "user"
          ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
          : null;
      const [row] = await ctx.tx
        .select()
        .from(workspaceConnections)
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            eq(workspaceConnections.id, input.id),
          ),
        )
        .limit(1);
      if (!row || !canReadRow(row, ctx, role)) {
        throw new ActionError("NOT_FOUND", "Workspace connection not found");
      }
      return toView(row);
    },
  });

  actions.register("workspace", {
    name: "workspace.connection.create",
    description:
      "Create an external connection and optionally seal its secrets in the core vault.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: CreateWorkspaceConnection,
    output: WorkspaceConnectionView,
    touches: (_, created) => [
      { module: "workspace", type: "connection", id: created.id },
    ],
    authorize: async (input, ctx) => {
      if (input.scope === "workspace") {
        if (ctx.actor.kind === "user") {
          const role = await workspaceRole(
            ctx.tx,
            ctx.organizationId,
            ctx.actor.id,
          );
          if (role !== "owner") {
            throw new ActionError(
              "FORBIDDEN",
              "Only workspace owners can manage workspace connections",
            );
          }
        }
        return;
      }
      if (ctx.actor.kind !== "user") {
        throw new ActionError(
          "INVALID_INPUT",
          "Member-scoped connections require a user actor",
        );
      }
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const id = randomUUID();
      const now = new Date();
      const ownerUserId =
        input.scope === "member" && ctx.actor.kind === "user"
          ? ctx.actor.id
          : null;

      let encryptedSecrets: string | null = null;
      let secretKeys: string[] = [];
      if (input.secrets && Object.keys(input.secrets).length > 0) {
        const key = resolveConnectionEncryptionKey();
        secretKeys = Object.keys(input.secrets).sort();
        encryptedSecrets = sealSecretRecord(input.secrets, key, [
          ctx.organizationId,
          id,
          1,
        ]);
      }

      const [saved] = await ctx.tx
        .insert(workspaceConnections)
        .values({
          id,
          organizationId: ctx.organizationId,
          domain: input.domain,
          provider: input.provider,
          label: input.label,
          kind: input.kind,
          scope: input.scope,
          ownerUserId,
          externalAccountId: input.externalAccountId ?? null,
          externalAccountLabel: input.externalAccountLabel ?? null,
          broker: input.broker,
          brokerConnectionId: input.brokerConnectionId ?? null,
          scopes: [...input.scopes],
          status: input.status,
          encryptedSecrets,
          secretKeys,
          secretVersion: 1,
          metadataJson: input.metadata ? { ...input.metadata } : {},
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
          lastRefreshedAt: null,
          lastError: null,
          refreshLockedUntil: null,
          refreshLockOwner: null,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await publishChange(bus, ctx, saved!, "created", now);
      return toView(saved!);
    },
  });

  actions.register("workspace", {
    name: "workspace.connection.update",
    description:
      "Update connection metadata or merge/delete sealed secret keys with optimistic concurrency.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    automationCallable: false,
    governanceExcluded: true,
    input: UpdateWorkspaceConnection,
    output: WorkspaceConnectionView,
    touches: (_, updated) => [
      { module: "workspace", type: "connection", id: updated.id },
    ],
    authorize: async (_input, ctx) => {
      await liveMemberRole(ctx);
    },
    handler: async (input, ctx) => {
      const role =
        ctx.actor.kind === "user"
          ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
          : null;
      const [existing] = await ctx.tx
        .select()
        .from(workspaceConnections)
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            eq(workspaceConnections.id, input.id),
          ),
        )
        .for("update");
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Workspace connection not found");
      }
      if (existing.scope === "member") {
        if (ctx.actor.kind === "user" && existing.ownerUserId !== ctx.actor.id) {
          throw new ActionError("NOT_FOUND", "Workspace connection not found");
        }
      } else if (ctx.actor.kind === "user" && role !== "owner") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can manage workspace connections",
        );
      }

      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Workspace connection changed; refresh before updating",
        );
      }

      let nextEncryptedSecrets = existing.encryptedSecrets;
      let nextSecretKeys = [...existing.secretKeys].sort();
      let nextSecretVersion = existing.secretVersion;

      if (input.secrets !== undefined) {
        const currentSecrets = existing.encryptedSecrets
          ? decryptRowSecrets(existing, ctx.organizationId)
          : {};
        for (const [k, v] of Object.entries(input.secrets)) {
          if (v === null) {
            delete currentSecrets[k];
          } else {
            currentSecrets[k] = v;
          }
        }
        nextSecretVersion = existing.secretVersion + 1;
        nextSecretKeys = Object.keys(currentSecrets).sort();
        if (nextSecretKeys.length > 0) {
          const key = resolveConnectionEncryptionKey();
          nextEncryptedSecrets = sealSecretRecord(currentSecrets, key, [
            ctx.organizationId,
            existing.id,
            nextSecretVersion,
          ]);
        } else {
          nextEncryptedSecrets = null;
        }
      }

      const now = new Date();
      const [saved] = await ctx.tx
        .update(workspaceConnections)
        .set({
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.externalAccountId !== undefined
            ? { externalAccountId: input.externalAccountId }
            : {}),
          ...(input.externalAccountLabel !== undefined
            ? { externalAccountLabel: input.externalAccountLabel }
            : {}),
          ...(input.broker !== undefined ? { broker: input.broker } : {}),
          ...(input.brokerConnectionId !== undefined
            ? { brokerConnectionId: input.brokerConnectionId }
            : {}),
          ...(input.scopes !== undefined ? { scopes: [...input.scopes] } : {}),
          ...(input.expiresAt !== undefined
            ? { expiresAt: input.expiresAt ? new Date(input.expiresAt) : null }
            : {}),
          ...(input.lastError !== undefined
            ? { lastError: input.lastError }
            : {}),
          ...(input.metadata !== undefined
            ? { metadataJson: { ...existing.metadataJson, ...input.metadata } }
            : {}),
          encryptedSecrets: nextEncryptedSecrets,
          secretKeys: nextSecretKeys,
          secretVersion: nextSecretVersion,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            eq(workspaceConnections.id, existing.id),
          ),
        )
        .returning();

      await publishChange(bus, ctx, saved!, "updated", now);
      return toView(saved!);
    },
  });

  actions.register("workspace", {
    name: "workspace.connection.disconnect",
    description:
      "Revoke an external connection and erase all stored ciphertext secrets.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: DisconnectWorkspaceConnection,
    output: WorkspaceConnectionView,
    touches: (_, disconnected) => [
      { module: "workspace", type: "connection", id: disconnected.id },
    ],
    authorize: async (_input, ctx) => {
      await liveMemberRole(ctx);
    },
    handler: async (input, ctx) => {
      const role =
        ctx.actor.kind === "user"
          ? await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)
          : null;
      const [existing] = await ctx.tx
        .select()
        .from(workspaceConnections)
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            eq(workspaceConnections.id, input.id),
          ),
        )
        .for("update");
      if (!existing) {
        throw new ActionError("NOT_FOUND", "Workspace connection not found");
      }
      if (existing.scope === "member") {
        if (ctx.actor.kind === "user" && existing.ownerUserId !== ctx.actor.id) {
          throw new ActionError("NOT_FOUND", "Workspace connection not found");
        }
      } else if (ctx.actor.kind === "user" && role !== "owner") {
        throw new ActionError(
          "FORBIDDEN",
          "Only workspace owners can manage workspace connections",
        );
      }

      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Workspace connection changed; refresh before disconnecting",
        );
      }

      const now = new Date();
      const [saved] = await ctx.tx
        .update(workspaceConnections)
        .set({
          encryptedSecrets: null,
          secretKeys: [],
          secretVersion: existing.secretVersion + 1,
          status: "revoked",
          expiresAt: null,
          refreshLockedUntil: null,
          refreshLockOwner: null,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceConnections.organizationId, ctx.organizationId),
            eq(workspaceConnections.id, existing.id),
          ),
        )
        .returning();

      await publishChange(bus, ctx, saved!, "disconnected", now);
      return toView(saved!);
    },
  });
}
