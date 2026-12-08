import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  APP_CATALOG,
  ConfigureWorkspaceApp,
  DisableWorkspaceApp,
  EnableWorkspaceApp,
  ListWorkspaceApps,
  WorkspaceAppView,
  getAppCatalogEntry,
  type AppCatalogEntry,
  type AppId,
  type WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import {
  openSecretRecord,
  resolveWorkspaceEncryptionKey,
  sealSecretRecord,
} from "../security/credentials.ts";
import { isAppEnabled, listEnabledAppIds } from "./app-enablement.ts";
import { workspaceApps } from "./app-schema.ts";
import { workspaceRole } from "./members.ts";
import { validateOutboundUrlSyntax } from "../security/outbound.ts";

export { isAppEnabled, listEnabledAppIds };

export const APP_MANAGE = "app:manage";
const APP_ENCRYPTION_INFO = "owneverything:workspace-apps:v1";

type Row = typeof workspaceApps.$inferSelect;

export function resolveAppEncryptionKey(encryptionKey?: string): Buffer {
  return resolveWorkspaceEncryptionKey({
    ...(encryptionKey !== undefined ? { explicitKey: encryptionKey } : {}),
    envNames: ["OWNEVERYTHING_APP_ENCRYPTION_KEY"],
    hkdfInfo: APP_ENCRYPTION_INFO,
    label: "App",
  });
}

export function sealAppSecrets(
  secrets: Readonly<Record<string, string>>,
  key: Buffer,
  organizationId: string,
  appId: AppId,
  version: number,
): string {
  return sealSecretRecord(secrets, key, [organizationId, appId, version]);
}

export function openAppSecrets(
  sealed: string,
  key: Buffer,
  organizationId: string,
  appId: AppId,
  version: number,
): Record<string, string> {
  return openSecretRecord(
    sealed,
    key,
    [organizationId, appId, version],
    "App secrets could not be decrypted",
  );
}

function toView(
  entry: AppCatalogEntry,
  row?: Row,
): z.infer<typeof WorkspaceAppView> {
  const config = (row?.configJson ?? {}) as Record<string, WorkspaceAppConfigValue>;
  const secretKeys = [...(row?.secretKeys ?? [])].sort();
  const configured = Object.keys(config).length > 0 || secretKeys.length > 0;
  return {
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    starter: entry.starter,
    enabled: row ? row.enabled : entry.defaultEnabled,
    configured,
    config,
    secretKeys,
    fields: entry.fields,
    configuredAt: row?.configuredAt ? row.configuredAt.toISOString() : null,
    updatedAt: row?.updatedAt ? row.updatedAt.toISOString() : null,
  };
}

/**
 * Reads and decrypts configured secret values for a workspace app.
 * Intended only for trusted server-side workers/adapters, never browser callers.
 */
export async function readAppSecrets(
  db: DbExecutor,
  organizationId: string,
  appId: AppId,
  encryptionKey?: string,
): Promise<Record<string, string>> {
  const [row] = await db
    .select({
      encryptedSecrets: workspaceApps.encryptedSecrets,
      version: workspaceApps.version,
    })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, appId),
      ),
    )
    .limit(1);
  if (!row?.encryptedSecrets) return {};
  const key = resolveAppEncryptionKey(encryptionKey);
  return openAppSecrets(
    row.encryptedSecrets,
    key,
    organizationId,
    appId,
    row.version,
  );
}

/**
 * Sets a catalog/starter app's enabled state directly in Postgres (for tests/CLI).
 */
export async function setWorkspaceAppEnabled(
  db: DbExecutor,
  organizationId: string,
  appId: AppId,
  enabled: boolean,
): Promise<void> {
  const entry = getAppCatalogEntry(appId);
  if (!entry) {
    throw new ActionError("INVALID_INPUT", `Unknown workspace app: ${appId}`);
  }
  const now = new Date();
  await db
    .insert(workspaceApps)
    .values({
      organizationId,
      appId: entry.id,
      enabled,
      configJson: {},
      encryptedSecrets: null,
      secretKeys: [],
      version: 1,
      configuredAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [workspaceApps.organizationId, workspaceApps.appId],
      set: {
        enabled,
        updatedAt: now,
      },
    });
}

async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  ) {
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage workspace apps",
    );
  }
}

async function lockAppRow(
  ctx: ActionContext,
  appId: AppId,
): Promise<Row | undefined> {
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["workspace_apps", ctx.organizationId, appId])}, 0))`,
  );
  const [row] = await ctx.tx
    .select()
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, ctx.organizationId),
        eq(workspaceApps.appId, appId),
      ),
    )
    .for("update");
  return row;
}

export async function ensureWorkspaceAppEnabledInTx(
  ctx: ActionContext,
  bus: EventBus,
  appId: AppId,
): Promise<Row> {
  const entry = getAppCatalogEntry(appId);
  if (!entry) {
    throw new ActionError("INVALID_INPUT", `Unknown workspace app: ${appId}`);
  }
  const existing = await lockAppRow(ctx, entry.id);
  const previousEnabled = existing ? existing.enabled : entry.defaultEnabled;
  const now = new Date();
  let saved: Row;
  if (!existing) {
    const [inserted] = await ctx.tx
      .insert(workspaceApps)
      .values({
        organizationId: ctx.organizationId,
        appId: entry.id,
        enabled: true,
        configJson: {},
        encryptedSecrets: null,
        secretKeys: [],
        version: 1,
        configuredAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    saved = inserted!;
  } else if (!existing.enabled) {
    const [updated] = await ctx.tx
      .update(workspaceApps)
      .set({
        enabled: true,
        updatedAt: now,
      })
      .where(
        and(
          eq(workspaceApps.organizationId, ctx.organizationId),
          eq(workspaceApps.appId, entry.id),
        ),
      )
      .returning();
    saved = updated!;
  } else {
    saved = existing;
  }
  if (!previousEnabled) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.app.enabled",
        aggregateId: entry.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: now.toISOString(),
        payload: { appId: entry.id, enabled: true },
      },
      { tx: ctx.tx },
    );
  }
  return saved;
}

function validateConfigFieldValue(
  key: string,
  type: "string" | "url" | "boolean" | "secret",
  value: WorkspaceAppConfigValue,
): void {
  if (type === "secret") {
    throw new ActionError(
      "INVALID_INPUT",
      `Secret field "${key}" must be supplied in secrets, not config`,
    );
  }
  if (type === "boolean") {
    if (typeof value !== "boolean") {
      throw new ActionError(
        "INVALID_INPUT",
        `Configuration field "${key}" must be a boolean`,
      );
    }
    return;
  }
  if (typeof value !== "string") {
    throw new ActionError(
      "INVALID_INPUT",
      `Configuration field "${key}" must be a string`,
    );
  }
  if (type === "url") {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new ActionError(
        "INVALID_INPUT",
        `Configuration field "${key}" must be a valid http(s) URL`,
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ActionError(
        "INVALID_INPUT",
        `Configuration field "${key}" must use http or https`,
      );
    }
    try {
      validateOutboundUrlSyntax(value, {
        allowLoopbackHttp: true,
        allowPrivateNetwork: true,
        allowHttp: true,
      });
    } catch (err) {
      throw new ActionError(
        "INVALID_INPUT",
        `Configuration field "${key}": ${err instanceof Error ? err.message : "Disallowed URL"}`,
      );
    }
  }
}

export function registerAppCatalogActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  actions.register("workspace", {
    name: "workspace.app.list",
    description:
      "List all workspace starter and catalog apps with enablement and redacted configuration status.",
    permission: APP_MANAGE,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListWorkspaceApps,
    output: z.array(WorkspaceAppView),
    authorize: liveOwner,
    handler: async (_input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(workspaceApps)
        .where(eq(workspaceApps.organizationId, ctx.organizationId));
      const rowByApp = new Map(rows.map((row) => [row.appId, row]));
      return APP_CATALOG.map((entry) => toView(entry, rowByApp.get(entry.id)));
    },
  });

  for (const enabled of [true, false] as const) {
    const actionName = enabled
      ? "workspace.app.enable"
      : "workspace.app.disable";
    actions.register("workspace", {
      name: actionName,
      description: enabled
        ? "Enable a catalog or starter app for this workspace."
        : "Disable a catalog or starter app for this workspace.",
      permission: APP_MANAGE,
      mutation: true,
      riskTier: "admin",
      agentInvocable: false,
      input: enabled ? EnableWorkspaceApp : DisableWorkspaceApp,
      output: WorkspaceAppView,
      authorize: liveOwner,
      handler: async (input, ctx) => {
        const entry = getAppCatalogEntry(input.appId);
        if (!entry) {
          throw new ActionError(
            "INVALID_INPUT",
            `Unknown workspace app: ${input.appId}`,
          );
        }
        const existing = await lockAppRow(ctx, entry.id);
        const previousEnabled = existing
          ? existing.enabled
          : entry.defaultEnabled;
        const now = new Date();
        let saved: Row;
        if (!existing) {
          const [inserted] = await ctx.tx
            .insert(workspaceApps)
            .values({
              organizationId: ctx.organizationId,
              appId: entry.id,
              enabled,
              configJson: {},
              encryptedSecrets: null,
              secretKeys: [],
              version: 1,
              configuredAt: null,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          saved = inserted!;
        } else if (existing.enabled !== enabled) {
          const [updated] = await ctx.tx
            .update(workspaceApps)
            .set({
              enabled,
              updatedAt: now,
            })
            .where(
              and(
                eq(workspaceApps.organizationId, ctx.organizationId),
                eq(workspaceApps.appId, entry.id),
              ),
            )
            .returning();
          saved = updated!;
        } else {
          saved = existing;
        }
        if (previousEnabled !== enabled) {
          await bus.publish(
            {
              id: randomUUID(),
              type: enabled ? "workspace.app.enabled" : "workspace.app.disabled",
              aggregateId: entry.id,
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              occurredAt: now.toISOString(),
              payload: { appId: entry.id, enabled },
            },
            { tx: ctx.tx },
          );
        }
        return toView(entry, saved);
      },
    });
  }

  actions.register("workspace", {
    name: "workspace.app.configure",
    description:
      "Update non-secret configuration and sealed secrets for a workspace app.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: ConfigureWorkspaceApp,
    output: WorkspaceAppView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const entry = getAppCatalogEntry(input.appId);
      if (!entry) {
        throw new ActionError(
          "INVALID_INPUT",
          `Unknown workspace app: ${input.appId}`,
        );
      }
      const fieldMap = new Map(entry.fields.map((field) => [field.key, field]));
      const clearKeys = new Set(input.clearKeys ?? []);

      for (const key of clearKeys) {
        if (!fieldMap.has(key)) {
          throw new ActionError(
            "INVALID_INPUT",
            `Unknown configuration field: ${key}`,
          );
        }
      }
      for (const [key, value] of Object.entries(input.config ?? {})) {
        const field = fieldMap.get(key);
        if (!field) {
          throw new ActionError(
            "INVALID_INPUT",
            `Unknown configuration field: ${key}`,
          );
        }
        if (clearKeys.has(key)) {
          throw new ActionError(
            "INVALID_INPUT",
            `Configuration field "${key}" cannot be both updated and cleared`,
          );
        }
        validateConfigFieldValue(key, field.type, value);
      }
      for (const key of Object.keys(input.secrets ?? {})) {
        const field = fieldMap.get(key);
        if (!field) {
          throw new ActionError(
            "INVALID_INPUT",
            `Unknown secret field: ${key}`,
          );
        }
        if (field.type !== "secret") {
          throw new ActionError(
            "INVALID_INPUT",
            `Non-secret field "${key}" must be supplied in config, not secrets`,
          );
        }
        if (clearKeys.has(key)) {
          throw new ActionError(
            "INVALID_INPUT",
            `Secret field "${key}" cannot be both updated and cleared`,
          );
        }
      }

      const existing = await lockAppRow(ctx, entry.id);
      const nextConfig: Record<string, WorkspaceAppConfigValue> = {
        ...((existing?.configJson ?? {}) as Record<
          string,
          WorkspaceAppConfigValue
        >),
      };
      for (const key of clearKeys) {
        delete nextConfig[key];
      }
      for (const [key, value] of Object.entries(input.config ?? {})) {
        nextConfig[key] = value;
      }

      const hasSecretUpdates = Object.keys(input.secrets ?? {}).length > 0;
      const clearingAnyExistingSecret = (existing?.secretKeys ?? []).some(
        (key) => clearKeys.has(key),
      );
      const modifyingSecrets = hasSecretUpdates || clearingAnyExistingSecret;
      const nextVersion = existing
        ? modifyingSecrets
          ? existing.version + 1
          : existing.version
        : 1;

      let nextEncryptedSecrets = existing?.encryptedSecrets ?? null;
      let nextSecretKeys = [...(existing?.secretKeys ?? [])].sort();

      if (modifyingSecrets) {
        const remainingExistingKeys = (existing?.secretKeys ?? []).filter(
          (key) => !clearKeys.has(key),
        );
        let secretMap: Record<string, string> = {};
        if (
          existing?.encryptedSecrets &&
          (remainingExistingKeys.length > 0 || hasSecretUpdates)
        ) {
          const key = resolveAppEncryptionKey();
          secretMap = openAppSecrets(
            existing.encryptedSecrets,
            key,
            ctx.organizationId,
            entry.id,
            existing.version,
          );
        }
        for (const key of clearKeys) {
          delete secretMap[key];
        }
        for (const [key, value] of Object.entries(input.secrets ?? {})) {
          secretMap[key] = value;
        }
        nextSecretKeys = Object.keys(secretMap).sort();
        if (nextSecretKeys.length > 0) {
          const key = resolveAppEncryptionKey();
          nextEncryptedSecrets = sealAppSecrets(
            secretMap,
            key,
            ctx.organizationId,
            entry.id,
            nextVersion,
          );
        } else {
          nextEncryptedSecrets = null;
        }
      }

      const now = new Date();
      const hasAnyConfiguration =
        Object.keys(nextConfig).length > 0 || nextSecretKeys.length > 0;
      const configuredAt = hasAnyConfiguration ? now : null;
      let saved: Row;
      if (!existing) {
        const [inserted] = await ctx.tx
          .insert(workspaceApps)
          .values({
            organizationId: ctx.organizationId,
            appId: entry.id,
            enabled: entry.defaultEnabled,
            configJson: nextConfig,
            encryptedSecrets: nextEncryptedSecrets,
            secretKeys: nextSecretKeys,
            version: nextVersion,
            configuredAt,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        saved = inserted!;
      } else {
        const [updated] = await ctx.tx
          .update(workspaceApps)
          .set({
            configJson: nextConfig,
            encryptedSecrets: nextEncryptedSecrets,
            secretKeys: nextSecretKeys,
            version: nextVersion,
            configuredAt,
            updatedAt: now,
          })
          .where(
            and(
              eq(workspaceApps.organizationId, ctx.organizationId),
              eq(workspaceApps.appId, entry.id),
            ),
          )
          .returning();
        saved = updated!;
      }

      const configuredKeys = Object.keys(nextConfig).sort();
      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.app.configured",
          aggregateId: entry.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            appId: entry.id,
            configuredKeys,
            secretKeys: nextSecretKeys,
            configuredAt: saved.configuredAt
              ? saved.configuredAt.toISOString()
              : null,
          },
        },
        { tx: ctx.tx },
      );

      return toView(entry, saved);
    },
  });
}
