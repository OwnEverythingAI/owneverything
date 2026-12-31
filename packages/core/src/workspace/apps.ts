import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  APP_CATALOG,
  CATALOG_APP_IDS,
  ConfigureWorkspaceApp,
  ConfigureWorkspaceAppDefaults,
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
import { isValidIanaTimeZone } from "../plugins/cron.ts";
import {
  openSecretRecord,
  resolveWorkspaceEncryptionKey,
  sealSecretRecord,
} from "../security/credentials.ts";
import { requireManagedAgent } from "./agents.ts";
import { isAppEnabled, listEnabledAppIds } from "./app-enablement.ts";
import { workspaceApps } from "./app-schema.ts";
import { workspaceCustomModules } from "./custom-module-schema.ts";
import { workspaceUiPlugins } from "./ui-plugin-schema.ts";
import { workspaceRole } from "./members.ts";
import { ensureCaptureTransactionalSenderInTx } from "../email/senders.ts";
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

async function liveOwnerOrManagedAgent(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    if (
      (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !==
      "owner"
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace owners can manage workspace apps",
      );
    }
    return;
  }
  if (ctx.actor.kind === "agent") {
    const identity = await requireManagedAgent(ctx);
    if (identity.role !== "owner") {
      throw new ActionError(
        "FORBIDDEN",
        "Only owner-managed agents can manage workspace apps",
      );
    }
    if (
      ctx.approvedBy !== undefined &&
      (await workspaceRole(ctx.tx, ctx.organizationId, ctx.approvedBy)) !==
        "owner"
    ) {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace owners can approve workspace app changes",
      );
    }
    return;
  }
  throw new ActionError(
    "FORBIDDEN",
    "Only workspace owners or owner-managed agents can manage workspace apps",
  );
}

function resolveMaxEnabledCatalogApps(): number | null {
  const raw = process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"]?.trim();
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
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

/**
 * Acquires the workspace-wide advisory lock for `OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS`
 * and returns the configured limit, or `null` when no cap is configured.
 */
export async function acquireWorkspaceAppsLimitLockInTx(
  ctx: ActionContext,
): Promise<number | null> {
  const maxCatalogApps = resolveMaxEnabledCatalogApps();
  if (maxCatalogApps === null) return null;
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["workspace_apps_limit", ctx.organizationId])}, 0))`,
  );
  return maxCatalogApps;
}

async function countEnabledCatalogAndCustomModulesInTx(
  tx: DbExecutor,
  organizationId: string,
): Promise<number> {
  const enabledCatalogRows = await tx
    .select({ appId: workspaceApps.appId })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.enabled, true),
        inArray(workspaceApps.appId, [...CATALOG_APP_IDS]),
      ),
    );
  const [enabledCustomRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(workspaceCustomModules)
    .where(
      and(
        eq(workspaceCustomModules.organizationId, organizationId),
        eq(workspaceCustomModules.enabled, true),
      ),
    );
  const [enabledUiPluginsRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(workspaceUiPlugins)
    .where(
      and(
        eq(workspaceUiPlugins.organizationId, organizationId),
        eq(workspaceUiPlugins.enabled, true),
      ),
    );
  return (
    enabledCatalogRows.length +
    Number(enabledCustomRow?.count ?? 0) +
    Number(enabledUiPluginsRow?.count ?? 0)
  );
}

/**
 * Enforces `OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS` across the combined count of
 * enabled non-starter catalog apps (`CATALOG_APP_IDS`) and enabled custom modules.
 */
export async function enforceWorkspaceAppsLimitInTx(
  ctx: ActionContext,
): Promise<void> {
  const maxCatalogApps = await acquireWorkspaceAppsLimitLockInTx(ctx);
  if (maxCatalogApps === null) return;
  const totalEnabled = await countEnabledCatalogAndCustomModulesInTx(
    ctx.tx,
    ctx.organizationId,
  );
  if (totalEnabled >= maxCatalogApps) {
    throw new ActionError(
      "FORBIDDEN",
      "Maximum enabled catalog apps limit reached for this workspace",
    );
  }
}

async function acquireCatalogAppLimitLockInTx(
  ctx: ActionContext,
  entry: AppCatalogEntry,
): Promise<number | null> {
  if (entry.starter) return null;
  return acquireWorkspaceAppsLimitLockInTx(ctx);
}

async function enforceEnabledCatalogAppLimitInTx(
  ctx: ActionContext,
  entry: AppCatalogEntry,
  previousEnabled: boolean,
): Promise<void> {
  if (entry.starter || previousEnabled) return;
  await enforceWorkspaceAppsLimitInTx(ctx);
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
  await acquireCatalogAppLimitLockInTx(ctx, entry);
  const existing = await lockAppRow(ctx, entry.id);
  const previousEnabled = existing ? existing.enabled : entry.defaultEnabled;
  await enforceEnabledCatalogAppLimitInTx(ctx, entry, previousEnabled);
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

export function validateSafeDefaultValue(
  appId: AppId,
  key: string,
  value: WorkspaceAppConfigValue,
): void {
  if (typeof value !== "string") {
    throw new ActionError(
      "INVALID_INPUT",
      `Safe default "${key}" must be a string`,
    );
  }
  switch (`${appId}.${key}`) {
    case "projects.defaultKeyPrefix":
      if (!/^[A-Z][A-Z0-9]{0,9}$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultKeyPrefix" must be 1–10 uppercase alphanumeric characters starting with A–Z',
        );
      }
      return;
    case "documents.defaultVisibility":
      if (value !== "workspace" && value !== "private") {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultVisibility" must be "workspace" or "private"',
        );
      }
      return;
    case "agents.defaultModel":
      if (!/^[a-zA-Z0-9._:/-]{1,120}$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultModel" must be a valid model identifier',
        );
      }
      return;
    case "crm.defaultCurrency":
      if (!/^[A-Z]{3}$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultCurrency" must be a three-letter uppercase ISO currency code',
        );
      }
      return;
    case "support.defaultSlaHours": {
      if (!/^[1-9]\d*$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultSlaHours" must be a positive integer between 1 and 8760',
        );
      }
      const hours = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(hours) || hours < 1 || hours > 8760) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultSlaHours" must be a positive integer between 1 and 8760',
        );
      }
      return;
    }
    case "calendar.defaultTimeZone":
      if (!isValidIanaTimeZone(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultTimeZone" must be a valid IANA time zone',
        );
      }
      return;
    case "github.defaultOwner":
      if (
        !/^[a-zA-Z0-9._-]{1,100}$/.test(value) ||
        value === "." ||
        value === ".."
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultOwner" must be a valid GitHub owner slug',
        );
      }
      return;
    case "ops.defaultSourceKey":
      if (
        !/^[a-zA-Z0-9._-]{1,100}$/.test(value) ||
        value === "." ||
        value === ".."
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultSourceKey" must be a valid alert source key',
        );
      }
      return;
    case "automations.maxConcurrentRuns": {
      if (!/^[1-9]\d*$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "maxConcurrentRuns" must be a positive integer between 1 and 100',
        );
      }
      const maxRuns = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(maxRuns) || maxRuns < 1 || maxRuns > 100) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "maxConcurrentRuns" must be a positive integer between 1 and 100',
        );
      }
      return;
    }
    case "billing.defaultCurrency":
      if (!/^[A-Z]{3}$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultCurrency" must be a three-letter uppercase ISO currency code',
        );
      }
      return;
    case "billing.defaultDueDays": {
      if (!/^[1-9]\d*$/.test(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultDueDays" must be a positive integer between 1 and 365',
        );
      }
      const days = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(days) || days < 1 || days > 365) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultDueDays" must be a positive integer between 1 and 365',
        );
      }
      return;
    }
    case "billing.paymentTermsNote": {
      const trimmed = value.trim();
      if (
        trimmed.length < 1 ||
        trimmed.length > 400 ||
        /[\x00-\x1f\x7f]/.test(value)
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "paymentTermsNote" must be a single-line note between 1 and 400 characters',
        );
      }
      return;
    }
    case "broadcasts.defaultFromName":
    case "capture.defaultConfirmationFromName": {
      const trimmed = value.trim();
      if (
        trimmed.length < 1 ||
        trimmed.length > 120 ||
        /[\x00-\x1f\x7f<>@]/.test(value)
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          `Safe default "${key}" must be a single-line display name between 1 and 120 characters without angle brackets or "@"`,
        );
      }
      return;
    }
    case "outbound.defaultSendWindowTz":
      if (!isValidIanaTimeZone(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultSendWindowTz" must be a valid IANA time zone',
        );
      }
      return;
    case "studio.defaultTimeZone":
      if (!isValidIanaTimeZone(value)) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultTimeZone" must be a valid IANA time zone',
        );
      }
      return;
    case "studio.defaultUtmSource": {
      if (
        value.length < 1 ||
        value.length > 120 ||
        /[\x00-\x1f\x7f\s]/.test(value)
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          'Safe default "defaultUtmSource" must be 1–120 non-whitespace characters without control characters',
        );
      }
      return;
    }
    default:
      throw new ActionError(
        "INVALID_INPUT",
        `Field "${key}" cannot be changed via configureDefaults; use Workspace Settings in the browser.`,
      );
  }
}

export function validateSafeDefaultsInput(
  input: z.infer<typeof ConfigureWorkspaceAppDefaults>,
): AppCatalogEntry {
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
    const field = fieldMap.get(key);
    if (!field || field.type === "secret" || field.safeDefault !== true) {
      throw new ActionError(
        "INVALID_INPUT",
        `Field "${key}" cannot be changed via configureDefaults; use Workspace Settings in the browser.`,
      );
    }
  }
  for (const [key, value] of Object.entries(input.defaults ?? {})) {
    const field = fieldMap.get(key);
    if (!field || field.type === "secret" || field.safeDefault !== true) {
      throw new ActionError(
        "INVALID_INPUT",
        `Field "${key}" cannot be changed via configureDefaults; use Workspace Settings in the browser.`,
      );
    }
    if (clearKeys.has(key)) {
      throw new ActionError(
        "INVALID_INPUT",
        `Configuration field "${key}" cannot be both updated and cleared`,
      );
    }
    validateConfigFieldValue(key, field.type, value);
    validateSafeDefaultValue(entry.id, key, value);
  }
  return entry;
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
      riskTier: "external_effect",
      agentInvocable: true,
      managedAgentCallable: true,
      personalAiCallable: true,
      alwaysRequireAgentApproval: true,
      input: enabled ? EnableWorkspaceApp : DisableWorkspaceApp,
      output: WorkspaceAppView,
      authorize: liveOwnerOrManagedAgent,
      approvalSummary: async (input, ctx) => {
        const entry = getAppCatalogEntry(input.appId);
        if (!entry) return null;
        const [row] = await ctx.tx
          .select({ enabled: workspaceApps.enabled })
          .from(workspaceApps)
          .where(
            and(
              eq(workspaceApps.organizationId, ctx.organizationId),
              eq(workspaceApps.appId, entry.id),
            ),
          )
          .limit(1);
        const currentEnabled = row ? row.enabled : entry.defaultEnabled;
        let warning: string | null = null;
        if (enabled && currentEnabled) {
          warning = `${entry.name} is already enabled.`;
        } else if (!enabled && !currentEnabled) {
          warning = `${entry.name} is already disabled.`;
        } else if (!enabled && entry.starter) {
          warning = `Disabling starter app "${entry.name}" hides its tools and permissions until re-enabled.`;
        } else if (enabled && !entry.starter && !currentEnabled) {
          const maxCatalogApps = resolveMaxEnabledCatalogApps();
          if (maxCatalogApps !== null) {
            const totalEnabled = await countEnabledCatalogAndCustomModulesInTx(
              ctx.tx,
              ctx.organizationId,
            );
            if (totalEnabled >= maxCatalogApps) {
              warning =
                "Approving will fail. Maximum enabled catalog apps limit reached for this workspace.";
            }
          }
        }
        return {
          record: null,
          fields: [
            { label: "App", value: `${entry.name} (${entry.id})`.slice(0, 500) },
            { label: "Change", value: enabled ? "Enable app" : "Disable app" },
            {
              label: "Current state",
              value: currentEnabled ? "Enabled" : "Disabled",
            },
            {
              label: "Permissions",
              value: (entry.permissions.join(", ") || "None").slice(0, 500),
            },
          ],
          excerpt: null,
          excerptCut: false,
          warning: warning ? warning.slice(0, 300) : null,
        };
      },
      handler: async (input, ctx) => {
        const entry = getAppCatalogEntry(input.appId);
        if (!entry) {
          throw new ActionError(
            "INVALID_INPUT",
            `Unknown workspace app: ${input.appId}`,
          );
        }
        if (enabled) {
          await acquireCatalogAppLimitLockInTx(ctx, entry);
        }
        const existing = await lockAppRow(ctx, entry.id);
        const previousEnabled = existing
          ? existing.enabled
          : entry.defaultEnabled;
        if (enabled) {
          await enforceEnabledCatalogAppLimitInTx(ctx, entry, previousEnabled);
        }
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
    personalAiCallable: false,
    automationCallable: false,
    governanceExcluded: true,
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

      if (
        entry.id === "capture" &&
        typeof nextConfig["defaultConfirmationFrom"] === "string" &&
        nextConfig["defaultConfirmationFrom"].trim()
      ) {
        await ensureCaptureTransactionalSenderInTx(
          ctx.tx,
          ctx.organizationId,
          nextConfig["defaultConfirmationFrom"],
        );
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

  actions.register("workspace", {
    name: "workspace.app.configureDefaults",
    description:
      "Update or clear safe non-secret default settings for a workspace app.",
    permission: APP_MANAGE,
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    managedAgentCallable: true,
    personalAiCallable: true,
    alwaysRequireAgentApproval: true,
    input: ConfigureWorkspaceAppDefaults,
    output: WorkspaceAppView,
    validate: (input) => {
      validateSafeDefaultsInput(input);
    },
    authorize: liveOwnerOrManagedAgent,
    approvalSummary: async (input, ctx) => {
      const entry = getAppCatalogEntry(input.appId);
      if (!entry) return null;
      const [row] = await ctx.tx
        .select({ configJson: workspaceApps.configJson })
        .from(workspaceApps)
        .where(
          and(
            eq(workspaceApps.organizationId, ctx.organizationId),
            eq(workspaceApps.appId, entry.id),
          ),
        )
        .limit(1);
      const currentConfig = (row?.configJson ?? {}) as Record<
        string,
        WorkspaceAppConfigValue
      >;
      const fieldMap = new Map(entry.fields.map((f) => [f.key, f]));
      const fields: Array<{ label: string; value: string }> = [
        { label: "App", value: `${entry.name} (${entry.id})`.slice(0, 500) },
      ];
      for (const [key, value] of Object.entries(input.defaults ?? {})) {
        if (fields.length >= 12) break;
        const label = (fieldMap.get(key)?.label ?? key).slice(0, 60);
        const prev = currentConfig[key];
        const summaryValue =
          prev !== undefined
            ? `${String(prev)} -> ${String(value)}`
            : String(value);
        fields.push({ label, value: summaryValue.slice(0, 500) });
      }
      if (input.clearKeys?.length && fields.length < 12) {
        fields.push({
          label: "Clear defaults",
          value: input.clearKeys.join(", ").slice(0, 500),
        });
      }
      return {
        record: null,
        fields,
        excerpt: null,
        excerptCut: false,
        warning: null,
      };
    },
    handler: async (input, ctx) => {
      const entry = validateSafeDefaultsInput(input);
      const clearKeys = new Set(input.clearKeys ?? []);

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
      for (const [key, value] of Object.entries(input.defaults ?? {})) {
        nextConfig[key] = value;
      }

      const preservedSecretKeys = [...(existing?.secretKeys ?? [])].sort();
      const now = new Date();
      const hasAnyConfiguration =
        Object.keys(nextConfig).length > 0 || preservedSecretKeys.length > 0;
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
            encryptedSecrets: null,
            secretKeys: [],
            version: 1,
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

      if (
        entry.id === "capture" &&
        typeof nextConfig["defaultConfirmationFrom"] === "string" &&
        nextConfig["defaultConfirmationFrom"].trim()
      ) {
        await ensureCaptureTransactionalSenderInTx(
          ctx.tx,
          ctx.organizationId,
          nextConfig["defaultConfirmationFrom"],
        );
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
            secretKeys: preservedSecretKeys,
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
