import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  isAppEnabled,
  issueRunCredential,
  listEnabledAppIds,
  managedAgents,
  resolveAutonomyDecision,
  runCredentials,
  safeOutboundFetch,
  scrubSecrets,
  setManagedAgentAccess,
  validateOutboundUrlSyntax,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
  type ActionRuntime,
  type DbExecutor,
  type EventBus,
  type OutboundUrlOptions,
} from "@owneverything/core";
import {
  Actor,
  AgentAutonomyPolicy,
  ConfigureExternalAppInput,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalAppCapability,
  ExternalAppChangeInput,
  ExternalAppDeliveryView,
  ExternalAppHealthInput,
  ExternalAppInstallResult,
  ExternalAppManifest,
  ExternalAppRotateSecretResult,
  ExternalAppView,
  InstallExternalAppInput,
  ListExternalAppDeliveriesInput,
  WorkspaceAppConfigValue,
  appIdForPlugin,
  isIntegrationPackV2,
  matchesEventPattern,
  resolveExternalAppBaseUrl,
  resolveExternalAppFields,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
  type AppConfigField,
  type ExternalAppActionContext,
  type ExternalAppService,
  type ExternalToolApprovalMode,
  type IntegrationPackTrustTier,
} from "@owneverything/contracts";
import { REMOTE_PLUGINS_WORKER } from "./index.ts";
import {
  LEASE_GRACE_SECONDS,
  MAX_ATTEMPTS,
  type RemotePluginRolePermissions,
} from "./policy.ts";
import {
  externalAppDeliveries,
  externalApps,
  type PinnedMcpToolEntry,
} from "./schema.ts";
import {
  generateWebhookSecret,
  openExternalAppSecrets,
  resolveExternalAppEncryptionKey,
  sealExternalAppSecrets,
} from "./secrets.ts";

type ExternalAppRow = typeof externalApps.$inferSelect;
type DeliveryRow = typeof externalAppDeliveries.$inferSelect;

const DELIVERY_BACKOFF_MS = [5_000, 30_000, 120_000] as const;

const EnqueueEventInput = z.strictObject({
  eventId: z.string().min(1).max(200),
  eventType: z.string().min(1).max(200),
  aggregateId: z.string().min(1).max(200),
  occurredAt: z.string().min(1).max(100),
  actor: Actor,
  payload: z.unknown().nullable().optional(),
});

const DeliveryClaim = z.object({
  claim: z
    .object({
      id: z.uuid(),
      leaseToken: z.uuid(),
      appId: z.uuid(),
      appSlug: z.string(),
      baseUrl: z.string(),
      webhookPath: z.string(),
      webhookTimeoutMs: z.number().int().positive(),
      event: z.object({
        id: z.string(),
        type: z.string(),
        aggregateId: z.string(),
        occurredAt: z.string(),
        actor: Actor,
        payload: z.unknown().nullable(),
      }),
      allowedActions: z.array(z.string()),
      expiresAt: z.string(),
    })
    .nullable(),
  runToken: z.string().optional(),
  webhookSecret: z.string().optional(),
});

const FinishDeliveryInput = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  outcome: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      httpStatus: z.number().int().min(100).max(599),
    }),
    z.strictObject({
      ok: z.literal(false),
      httpStatus: z.number().int().min(100).max(599).nullable().optional(),
      error: z.string().max(2000),
    }),
  ]),
});

export function parseExternalAppManifest(raw: unknown): ExternalAppManifest {
  const parsed = ExternalAppManifest.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ActionError(
      "INVALID_INPUT",
      `Manifest ${issue?.path.join(".") || "root"}: ${issue?.message ?? "Invalid app.json"}`,
    );
  }
  return parsed.data;
}

export function capabilitiesForExternalApp(
  registry: ActionRegistry,
  manifest: ExternalAppManifest,
  ownerPermissions: readonly string[],
): z.infer<typeof ExternalAppCapability>[] {
  const described = new Map(registry.describe().map((a) => [a.name, a]));
  return manifest.requestedActions.map((action) => {
    const found = described.get(action);
    const available =
      !!found &&
      found.agentInvocable &&
      found.managedAgentCallable &&
      !action.startsWith("remote-plugins.");
    return {
      action,
      available,
      permission: found?.permission ?? null,
      mutation: found?.mutation ?? null,
      riskTier: found?.riskTier ?? null,
      ownerHasPermission:
        !!found && ownerPermissions.includes(found.permission),
    };
  });
}

export function externalAppScope(
  registry: ActionRegistry,
  manifest: ExternalAppManifest,
  ownerPermissions: readonly string[],
  autonomyPolicy: AgentAutonomyPolicy,
  enabledApps: readonly string[],
): { actions: string[]; permissions: string[] } {
  const described = new Map(registry.describe().map((a) => [a.name, a]));
  const enabledSet = new Set(enabledApps);
  const allowed: Array<{ action: string; permission: string }> = [];

  for (const actionName of manifest.requestedActions) {
    const found = described.get(actionName);
    if (!found) continue;
    if (actionName.startsWith("remote-plugins.")) continue;
    if (!found.agentInvocable || !found.managedAgentCallable) {
      continue;
    }
    const appId = appIdForPlugin(found.plugin);
    if (appId !== null && !enabledSet.has(appId)) continue;
    if (!ownerPermissions.includes(found.permission)) continue;
    if (
      resolveAutonomyDecision(autonomyPolicy, {
        name: found.name,
        riskTier: found.riskTier,
      }) === "deny"
    ) {
      continue;
    }
    allowed.push({ action: found.name, permission: found.permission });
  }

  return {
    actions: [...new Set(allowed.map((item) => item.action))].sort(),
    permissions: [...new Set(allowed.map((item) => item.permission))].sort(),
  };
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

function validateSetupInput(
  fields: readonly AppConfigField[],
  configInput: Record<string, WorkspaceAppConfigValue> | undefined,
  secretsInput: Record<string, string> | undefined,
  clearKeysInput: readonly string[] | undefined,
): void {
  const fieldMap = new Map(fields.map((field) => [field.key, field]));
  const clearKeys = new Set(clearKeysInput ?? []);

  for (const key of clearKeys) {
    if (!fieldMap.has(key)) {
      throw new ActionError(
        "INVALID_INPUT",
        `Unknown configuration field: ${key}`,
      );
    }
  }
  for (const [key, value] of Object.entries(configInput ?? {})) {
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
  for (const key of Object.keys(secretsInput ?? {})) {
    const field = fieldMap.get(key);
    if (!field) {
      throw new ActionError("INVALID_INPUT", `Unknown secret field: ${key}`);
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
}

function toActionContext(ctx: ExternalAppActionContext): ActionContext {
  return {
    organizationId: ctx.organizationId,
    actor: ctx.actor,
    permissions: ctx.permissions,
    tx: ctx.tx as DbExecutor,
    ...(ctx.receiptKey ? { receiptKey: ctx.receiptKey } : {}),
  };
}

/** Reserved internal key inside sealed setupSecrets for a v2 pack's inbound hook token. */
export const INBOUND_HOOK_TOKEN_SECRET_KEY =
  "__owneverything_inbound_hook_token";

export function generateInboundHookToken(): string {
  return `oe_hook_${randomBytes(32).toString("base64url")}`;
}

export function hashInboundHookToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function visibleSecretKeys(setupSecrets: Record<string, string>): string[] {
  return Object.keys(setupSecrets)
    .filter((key) => key !== INBOUND_HOOK_TOKEN_SECRET_KEY)
    .sort();
}

export function seedToolApprovalOverrides(
  manifest: ExternalAppManifest,
  inputOverrides?: Record<string, ExternalToolApprovalMode>,
): Record<string, ExternalToolApprovalMode> {
  const overrides: Record<string, ExternalToolApprovalMode> = {};
  if (isIntegrationPackV2(manifest)) {
    for (const tool of manifest.outbound?.httpTools ?? []) {
      if (tool.defaultApproval === "always_approve") {
        overrides[`ext.${manifest.id}.${tool.name}`] = "always_approve";
      }
    }
    for (const [toolName, config] of Object.entries(
      manifest.outbound?.mcpServer?.toolOverrides ?? {},
    )) {
      if (config.defaultApproval === "always_approve") {
        overrides[`ext.${manifest.id}.${toolName}`] = "always_approve";
      }
    }
  }
  for (const [key, mode] of Object.entries(inputOverrides ?? {})) {
    const canonical = `ext.${manifest.id}.${key}`;
    if (!key.startsWith("ext.") && canonical in overrides) {
      overrides[canonical] = mode;
    } else {
      overrides[key] = mode;
    }
  }
  return overrides;
}

export function validateEnabledWebhookEvents(
  manifest: ExternalAppManifest,
  events: readonly string[],
): string[] {
  const unique = [...new Set(events.map((event) => event.trim()).filter(Boolean))];
  if (
    isIntegrationPackV2(manifest) &&
    (manifest.inbound?.webhooks?.length ?? 0) > 0
  ) {
    const allowed = new Set<string>();
    for (const webhook of manifest.inbound?.webhooks ?? []) {
      for (const event of webhook.events) {
        allowed.add(event.eventSlug);
        allowed.add(event.externalEvent);
      }
    }
    for (const event of unique) {
      if (!allowed.has(event)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Unknown inbound webhook event "${event}" for integration pack "${manifest.id}"`,
        );
      }
    }
  }
  return unique;
}

function validateBaseUrlOverride(
  manifest: ExternalAppManifest,
  baseUrl: string | null | undefined,
): string | null {
  if (!isIntegrationPackV2(manifest)) {
    if (baseUrl !== undefined && baseUrl !== null) {
      throw new ActionError(
        "INVALID_INPUT",
        "Base URL override is only supported for v2 integration packs",
      );
    }
    return null;
  }
  if (baseUrl === undefined || baseUrl === null) {
    return null;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (
    !manifest.instance.baseUrlEditable &&
    trimmed !== manifest.instance.defaultBaseUrl
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      `Base URL is not editable for integration pack "${manifest.id}"`,
    );
  }
  try {
    validateOutboundUrlSyntax(trimmed, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowHttp: true,
    });
  } catch (err) {
    throw new ActionError(
      "INVALID_INPUT",
      `Base URL: ${err instanceof Error ? err.message : "Disallowed URL"}`,
    );
  }
  return trimmed;
}

function extractInboundHookPath(
  row: ExternalAppRow,
  encryptionKey?: string,
  knownToken?: string,
): string | null {
  if (knownToken) {
    return `/api/hooks/${knownToken}`;
  }
  if (!row.inboundHookTokenHash || !row.encryptedSecrets) {
    return null;
  }
  try {
    const key = resolveExternalAppEncryptionKey(encryptionKey);
    const bundle = openExternalAppSecrets(
      row.encryptedSecrets,
      key,
      row.organizationId,
      row.id,
      row.secretsVersion,
    );
    const token = bundle.setupSecrets[INBOUND_HOOK_TOKEN_SECRET_KEY];
    return token ? `/api/hooks/${token}` : null;
  } catch {
    return null;
  }
}

function toView(
  row: ExternalAppRow,
  actions: ActionRegistry,
  ownerPermissions: readonly string[],
  autonomyPolicy: AgentAutonomyPolicy,
  encryptionKey?: string,
  knownInboundHookToken?: string,
): ExternalAppView {
  const manifest = ExternalAppManifest.parse(row.manifest);
  const fields = resolveExternalAppFields(manifest);
  const config = (row.configJson ?? {}) as Record<
    string,
    WorkspaceAppConfigValue
  >;
  const secretKeys = (row.secretKeys ?? [])
    .filter((key) => key !== INBOUND_HOOK_TOKEN_SECRET_KEY)
    .sort();
  const baseUrl = resolveExternalAppBaseUrl(manifest, row.baseUrlOverride);
  const configured =
    Object.keys(config).length > 0 ||
    secretKeys.length > 0 ||
    (isIntegrationPackV2(manifest) && Boolean(row.baseUrlOverride));
  const pinnedMcpTools: Record<string, { hash: string; approved: boolean }> = {};
  for (const [toolName, entry] of Object.entries(row.pinnedMcpTools ?? {})) {
    pinnedMcpTools[toolName] = {
      hash: entry.hash,
      approved: entry.approved,
    };
  }
  return {
    id: row.id,
    slug: row.slug,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    category: manifest.category ?? "extensions",
    agentId: row.agentId,
    manifestUrl: row.manifestUrl ?? null,
    manifest,
    state: row.state,
    enabled: row.state === "enabled",
    configured,
    config,
    secretKeys,
    hasWebhookSecret: row.hasWebhookSecret,
    webhookSecretVersion: row.webhookSecretVersion,
    autonomyPolicy,
    capabilities: capabilitiesForExternalApp(actions, manifest, ownerPermissions),
    subscribes: [...manifest.subscribes],
    setupSchema: [...fields],
    registeredBy: row.registeredBy,
    responsibleUserId: row.responsibleUserId,
    healthStatus: row.lastHealthStatus,
    lastHealthCheckAt: row.lastHealthAt?.toISOString() ?? null,
    lastHealthError: row.lastHealthError ?? null,
    rowVersion: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    schemaVersion: manifest.schemaVersion,
    baseUrl,
    inboundHookPath: extractInboundHookPath(
      row,
      encryptionKey,
      knownInboundHookToken,
    ),
    enabledWebhookEvents: [...(row.enabledWebhookEvents ?? [])],
    trustTier: row.trustTier,
    ...(isIntegrationPackV2(manifest) && manifest.ssoSupport
      ? { ssoSupport: manifest.ssoSupport }
      : {}),
    pinnedMcpTools,
  };
}

function toDeliveryView(row: DeliveryRow): ExternalAppDeliveryView {
  return {
    id: row.id,
    appId: row.appId,
    eventId: row.eventId,
    eventType: row.eventType,
    aggregateId: row.aggregateId,
    status: row.status,
    attempts: row.attempts,
    httpStatus: row.httpStatus ?? null,
    lastError: row.lastError ?? null,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function signExternalAppWebhook(
  secret: string,
  timestampSec: string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `sha256=${digest}`;
}

export function createExternalAppService(options: {
  actions: ActionRegistry;
  bus: EventBus;
  roles: RemotePluginRolePermissions;
  encryptionKey?: string;
}): ExternalAppService {
  const { actions, bus, roles, encryptionKey } = options;

  async function appRow(
    tx: DbExecutor,
    organizationId: string,
    id: string,
    lock = false,
  ): Promise<ExternalAppRow> {
    const query = tx
      .select()
      .from(externalApps)
      .where(
        and(
          eq(externalApps.organizationId, organizationId),
          eq(externalApps.id, id),
          isNull(externalApps.removedAt),
        ),
      );
    const [row] = lock ? await query.for("update") : await query;
    if (!row) {
      throw new ActionError("NOT_FOUND", "External application not found");
    }
    return row;
  }

  async function policyForAgent(
    tx: DbExecutor,
    organizationId: string,
    agentId: string,
  ): Promise<AgentAutonomyPolicy> {
    const [agent] = await tx
      .select({ autonomyPolicy: managedAgents.autonomyPolicy })
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, organizationId),
          eq(managedAgents.agentId, agentId),
        ),
      );
    return AgentAutonomyPolicy.parse(
      agent?.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY,
    );
  }

  async function ownerPermissionsForRow(
    tx: DbExecutor,
    organizationId: string,
    responsibleUserId: string | null,
    fallbackPermissions: readonly string[],
  ): Promise<readonly string[]> {
    if (!responsibleUserId) return fallbackPermissions;
    const role = await workspaceRole(tx, organizationId, responsibleUserId);
    return role ? roles[role] : fallbackPermissions;
  }

  async function publishAppChanged(
    tx: DbExecutor,
    organizationId: string,
    actor: Actor,
    row: ExternalAppRow,
    removed = false,
  ): Promise<void> {
    await bus.publish(
      {
        id: randomUUID(),
        type: "remote-plugins.app.changed",
        aggregateId: row.id,
        organizationId,
        actor,
        occurredAt: new Date().toISOString(),
        payload: {
          id: row.id,
          slug: row.slug,
          state: removed ? "removed" : row.state,
          version: row.version,
        },
      },
      { tx },
    );
  }

  function checkExpectedVersion(
    row: ExternalAppRow,
    expectedVersion: number | undefined,
  ) {
    if (expectedVersion !== undefined && row.version !== expectedVersion) {
      throw new ActionError(
        "CONFLICT",
        "External application changed elsewhere; refresh and try again",
      );
    }
  }

  return {
    async list(ctx) {
      const tx = ctx.tx as DbExecutor;
      const rows = await tx
        .select()
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            isNull(externalApps.removedAt),
          ),
        )
        .orderBy(asc(externalApps.slug));
      if (rows.length === 0) return [];
      const agentIds = rows.map((r) => r.agentId);
      const agentRows = await tx
        .select({
          agentId: managedAgents.agentId,
          autonomyPolicy: managedAgents.autonomyPolicy,
        })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, ctx.organizationId),
            inArray(managedAgents.agentId, agentIds),
          ),
        );
      const policyMap = new Map(
        agentRows.map((a) => [
          a.agentId,
          AgentAutonomyPolicy.parse(a.autonomyPolicy),
        ]),
      );
      const ownerPerms = roles.owner.length ? roles.owner : ctx.permissions;
      return rows.map((row) =>
        toView(
          row,
          actions,
          ownerPerms,
          policyMap.get(row.agentId) ?? DEFAULT_AGENT_AUTONOMY_POLICY,
          encryptionKey,
        ),
      );
    },

    inspectManifest(rawManifest, ownerPermissions) {
      const manifest = parseExternalAppManifest(rawManifest);
      const effectiveOwnerPerms = roles.owner.length
        ? roles.owner
        : ownerPermissions;
      return {
        manifest,
        capabilities: capabilitiesForExternalApp(
          actions,
          manifest,
          effectiveOwnerPerms,
        ),
      };
    },

    async getForHealthCheck(db, organizationId, id) {
      const executor = db as DbExecutor;
      const [row] = await executor
        .select({
          id: externalApps.id,
          slug: externalApps.slug,
          manifest: externalApps.manifest,
          baseUrlOverride: externalApps.baseUrlOverride,
        })
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, organizationId),
            eq(externalApps.id, id),
            isNull(externalApps.removedAt),
          ),
        )
        .limit(1);
      if (!row) return null;
      const manifest = ExternalAppManifest.parse(row.manifest);
      const baseUrl = resolveExternalAppBaseUrl(manifest, row.baseUrlOverride);
      const healthPath = resolveExternalAppHealthPath(manifest);
      if (!baseUrl || !healthPath) return null;
      return {
        id: row.id,
        slug: row.slug,
        baseUrl,
        healthPath,
      };
    },

    async install(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const actionCtx = toActionContext(ctx);
      const manifest = parseExternalAppManifest(input.manifest);
      const [existingSlug] = await tx
        .select({ id: externalApps.id })
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.slug, manifest.id),
            isNull(externalApps.removedAt),
          ),
        )
        .for("update");
      if (existingSlug) {
        throw new ActionError(
          "CONFLICT",
          `External application "${manifest.id}" is already installed`,
        );
      }

      validateSetupInput(
        resolveExternalAppFields(manifest),
        input.config,
        input.secrets,
        undefined,
      );

      const baseUrlOverride = validateBaseUrlOverride(manifest, input.baseUrl);
      const trustTier: IntegrationPackTrustTier =
        input.trustTier ??
        (isIntegrationPackV2(manifest) ? manifest.trustTier : undefined) ??
        "custom";
      const enabledWebhookEvents = validateEnabledWebhookEvents(
        manifest,
        input.enabledWebhookEvents ?? [],
      );
      const confirmedVerifiedReads = [
        ...new Set(input.confirmedVerifiedReads ?? []),
      ];
      const pinnedMcpTools: Record<string, PinnedMcpToolEntry> = {};
      for (const [toolName, hash] of Object.entries(
        input.confirmedMcpToolHashes ?? {},
      )) {
        pinnedMcpTools[toolName] = { hash, approved: true };
      }
      const toolApprovalOverrides = seedToolApprovalOverrides(
        manifest,
        input.toolApprovalOverrides,
      );

      const id = randomUUID();
      const agentId = `external-app:${id}`;
      const webhookSecret = input.webhookSecret ?? generateWebhookSecret();
      const setupSecrets: Record<string, string> = { ...(input.secrets ?? {}) };
      let inboundHookToken: string | undefined;
      let inboundHookTokenHash: string | null = null;
      if (
        isIntegrationPackV2(manifest) &&
        (manifest.inbound?.webhooks?.length ?? 0) > 0
      ) {
        inboundHookToken = generateInboundHookToken();
        inboundHookTokenHash = hashInboundHookToken(inboundHookToken);
        setupSecrets[INBOUND_HOOK_TOKEN_SECRET_KEY] = inboundHookToken;
      }
      const secretKeys = visibleSecretKeys(setupSecrets);
      const key = resolveExternalAppEncryptionKey(encryptionKey);
      const sealed = sealExternalAppSecrets(
        { webhookSecret, setupSecrets },
        key,
        ctx.organizationId,
        id,
        1,
      );
      const now = new Date();
      const state = input.enabled ? "enabled" : "disabled";
      const basePolicy =
        input.autonomyPolicy ??
        manifest.autonomyPolicy ??
        DEFAULT_AGENT_AUTONOMY_POLICY;
      const autonomyPolicy: AgentAutonomyPolicy =
        Object.keys(toolApprovalOverrides).length > 0
          ? {
              ...basePolicy,
              toolApprovalOverrides: {
                ...(basePolicy.toolApprovalOverrides ?? {}),
                ...toolApprovalOverrides,
              },
            }
          : basePolicy;

      const [inserted] = await tx
        .insert(externalApps)
        .values({
          organizationId: ctx.organizationId,
          id,
          slug: manifest.id,
          agentId,
          manifestUrl: input.manifestUrl ?? null,
          manifest,
          state,
          configJson: input.config ?? {},
          encryptedSecrets: sealed,
          secretKeys,
          hasWebhookSecret: true,
          webhookSecretVersion: 1,
          secretsVersion: 1,
          registeredBy: ctx.actor.id,
          responsibleUserId: ctx.actor.id,
          lastHealthStatus: "unknown",
          lastHealthAt: null,
          lastHealthError: null,
          baseUrlOverride,
          trustTier,
          inboundHookTokenHash,
          enabledWebhookEvents,
          confirmedVerifiedReads,
          pinnedMcpTools,
          toolApprovalOverrides,
          createdAt: now,
          updatedAt: now,
          version: 1,
        })
        .returning();

      await setManagedAgentAccess(actionCtx, {
        agentId,
        ownerUserId: ctx.actor.id,
        enabled: input.enabled,
        documentSpaceIds: [],
        channelIds: [],
        projectIds: [],
      });
      await tx
        .update(managedAgents)
        .set({
          autonomyPolicy,
          name: manifest.name,
          description: manifest.description,
          updatedAt: now,
        })
        .where(
          and(
            eq(managedAgents.organizationId, ctx.organizationId),
            eq(managedAgents.agentId, agentId),
          ),
        );

      await publishAppChanged(tx, ctx.organizationId, ctx.actor, inserted!);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        ctx.actor.id,
        ctx.permissions,
      );
      return ExternalAppInstallResult.parse({
        app: toView(
          inserted!,
          actions,
          ownerPerms,
          autonomyPolicy,
          encryptionKey,
          inboundHookToken,
        ),
        webhookSecret,
        mcpPath: "/api/mcp",
      });
    },

    async enable(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const actionCtx = toActionContext(ctx);
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      checkExpectedVersion(row, input.expectedVersion);

      const now = new Date();
      const [saved] = await tx
        .update(externalApps)
        .set({
          state: "enabled",
          responsibleUserId: ctx.actor.id,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
            eq(externalApps.version, row.version),
          ),
        )
        .returning();
      if (!saved) {
        throw new ActionError("CONFLICT", "External application changed elsewhere");
      }

      await setManagedAgentAccess(actionCtx, {
        agentId: saved.agentId,
        ownerUserId: ctx.actor.id,
        enabled: true,
        documentSpaceIds: [],
        channelIds: [],
        projectIds: [],
      });
      await publishAppChanged(tx, ctx.organizationId, ctx.actor, saved);
      const policy = await policyForAgent(tx, ctx.organizationId, saved.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved.responsibleUserId,
        ctx.permissions,
      );
      return toView(saved, actions, ownerPerms, policy, encryptionKey);
    },

    async disable(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const actionCtx = toActionContext(ctx);
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      checkExpectedVersion(row, input.expectedVersion);

      const now = new Date();
      const [saved] = await tx
        .update(externalApps)
        .set({
          state: "disabled",
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
            eq(externalApps.version, row.version),
          ),
        )
        .returning();
      if (!saved) {
        throw new ActionError("CONFLICT", "External application changed elsewhere");
      }

      await setManagedAgentAccess(actionCtx, {
        agentId: saved.agentId,
        ownerUserId: saved.responsibleUserId ?? ctx.actor.id,
        enabled: false,
        documentSpaceIds: [],
        channelIds: [],
        projectIds: [],
      });
      await tx
        .update(externalAppDeliveries)
        .set({
          status: "cancelled",
          lastError: "External application disabled",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(externalAppDeliveries.organizationId, ctx.organizationId),
            eq(externalAppDeliveries.appId, saved.id),
            inArray(externalAppDeliveries.status, ["queued", "failed"]),
          ),
        );
      await tx
        .update(runCredentials)
        .set({ revokedAt: now, secretHash: null })
        .where(
          and(
            eq(runCredentials.organizationId, ctx.organizationId),
            eq(runCredentials.agentId, saved.agentId),
            isNull(runCredentials.revokedAt),
          ),
        );

      await publishAppChanged(tx, ctx.organizationId, ctx.actor, saved);
      const policy = await policyForAgent(tx, ctx.organizationId, saved.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved.responsibleUserId,
        ctx.permissions,
      );
      return toView(saved, actions, ownerPerms, policy, encryptionKey);
    },

    async configure(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      checkExpectedVersion(row, input.expectedVersion);
      const manifest = ExternalAppManifest.parse(row.manifest);

      validateSetupInput(
        resolveExternalAppFields(manifest),
        input.config,
        input.secrets,
        input.clearKeys,
      );

      const nextBaseUrlOverride =
        input.baseUrl !== undefined
          ? validateBaseUrlOverride(manifest, input.baseUrl)
          : row.baseUrlOverride;
      const nextTrustTier: IntegrationPackTrustTier =
        input.trustTier ?? row.trustTier;
      const nextEnabledWebhookEvents =
        input.enabledWebhookEvents !== undefined
          ? validateEnabledWebhookEvents(manifest, input.enabledWebhookEvents)
          : (row.enabledWebhookEvents ?? []);
      const nextConfirmedVerifiedReads =
        input.confirmedVerifiedReads !== undefined
          ? [...new Set(input.confirmedVerifiedReads)]
          : (row.confirmedVerifiedReads ?? []);
      const nextPinnedMcpTools: Record<string, PinnedMcpToolEntry> = {
        ...(row.pinnedMcpTools ?? {}),
      };
      if (input.confirmedMcpToolHashes !== undefined) {
        for (const [toolName, hash] of Object.entries(
          input.confirmedMcpToolHashes,
        )) {
          const existing = nextPinnedMcpTools[toolName];
          nextPinnedMcpTools[toolName] = {
            ...(existing?.description !== undefined
              ? { description: existing.description }
              : {}),
            ...(existing?.inputSchema !== undefined
              ? { inputSchema: existing.inputSchema }
              : {}),
            hash,
            approved: true,
          };
        }
      }
      const nextToolApprovalOverrides: Record<string, ExternalToolApprovalMode> =
        {
          ...(row.toolApprovalOverrides ?? {}),
          ...(input.toolApprovalOverrides ?? {}),
        };

      const clearKeys = new Set(input.clearKeys ?? []);
      const nextConfig: Record<string, WorkspaceAppConfigValue> = {
        ...((row.configJson ?? {}) as Record<string, WorkspaceAppConfigValue>),
      };
      for (const key of clearKeys) {
        delete nextConfig[key];
      }
      for (const [key, value] of Object.entries(input.config ?? {})) {
        nextConfig[key] = value;
      }

      const hasSecretUpdates = Object.keys(input.secrets ?? {}).length > 0;
      const clearingAnyExistingSecret = (row.secretKeys ?? []).some((key) =>
        clearKeys.has(key),
      );
      const modifyingSecrets = hasSecretUpdates || clearingAnyExistingSecret;

      let nextEncryptedSecrets = row.encryptedSecrets;
      let nextSecretKeys = (row.secretKeys ?? [])
        .filter((key) => key !== INBOUND_HOOK_TOKEN_SECRET_KEY)
        .sort();
      let nextSecretsVersion = row.secretsVersion;

      if (modifyingSecrets) {
        const key = resolveExternalAppEncryptionKey(encryptionKey);
        const existingBundle = row.encryptedSecrets
          ? openExternalAppSecrets(
              row.encryptedSecrets,
              key,
              ctx.organizationId,
              row.id,
              row.secretsVersion,
            )
          : { setupSecrets: {} };
        const nextSetupSecrets = { ...existingBundle.setupSecrets };
        for (const k of clearKeys) {
          if (k === INBOUND_HOOK_TOKEN_SECRET_KEY) continue;
          delete nextSetupSecrets[k];
        }
        for (const [k, v] of Object.entries(input.secrets ?? {})) {
          nextSetupSecrets[k] = v;
        }
        nextSecretKeys = visibleSecretKeys(nextSetupSecrets);
        nextSecretsVersion = row.secretsVersion + 1;
        nextEncryptedSecrets = sealExternalAppSecrets(
          {
            ...(existingBundle.webhookSecret
              ? { webhookSecret: existingBundle.webhookSecret }
              : {}),
            setupSecrets: nextSetupSecrets,
          },
          key,
          ctx.organizationId,
          row.id,
          nextSecretsVersion,
        );
      }

      const now = new Date();
      const [saved] = await tx
        .update(externalApps)
        .set({
          configJson: nextConfig,
          encryptedSecrets: nextEncryptedSecrets,
          secretKeys: nextSecretKeys,
          secretsVersion: nextSecretsVersion,
          baseUrlOverride: nextBaseUrlOverride,
          trustTier: nextTrustTier,
          enabledWebhookEvents: nextEnabledWebhookEvents,
          confirmedVerifiedReads: nextConfirmedVerifiedReads,
          pinnedMcpTools: nextPinnedMcpTools,
          toolApprovalOverrides: nextToolApprovalOverrides,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
            eq(externalApps.version, row.version),
          ),
        )
        .returning();
      if (!saved) {
        throw new ActionError("CONFLICT", "External application changed elsewhere");
      }

      if (input.autonomyPolicy || input.toolApprovalOverrides) {
        const currentPolicy =
          input.autonomyPolicy ??
          (await policyForAgent(tx, ctx.organizationId, saved.agentId));
        const nextPolicy: AgentAutonomyPolicy =
          Object.keys(nextToolApprovalOverrides).length > 0
            ? {
                ...currentPolicy,
                toolApprovalOverrides: {
                  ...(currentPolicy.toolApprovalOverrides ?? {}),
                  ...nextToolApprovalOverrides,
                },
              }
            : currentPolicy;
        await tx
          .update(managedAgents)
          .set({ autonomyPolicy: nextPolicy, updatedAt: now })
          .where(
            and(
              eq(managedAgents.organizationId, ctx.organizationId),
              eq(managedAgents.agentId, saved.agentId),
            ),
          );
      }

      await publishAppChanged(tx, ctx.organizationId, ctx.actor, saved);
      const policy = await policyForAgent(tx, ctx.organizationId, saved.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved.responsibleUserId,
        ctx.permissions,
      );
      return toView(saved, actions, ownerPerms, policy, encryptionKey);
    },

    async rotateWebhookSecret(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      checkExpectedVersion(row, input.expectedVersion);

      const key = resolveExternalAppEncryptionKey(encryptionKey);
      const existingBundle = row.encryptedSecrets
        ? openExternalAppSecrets(
            row.encryptedSecrets,
            key,
            ctx.organizationId,
            row.id,
            row.secretsVersion,
          )
        : { setupSecrets: {} };
      const webhookSecret = generateWebhookSecret();
      const nextSecretsVersion = row.secretsVersion + 1;
      const nextWebhookSecretVersion = row.webhookSecretVersion + 1;
      const sealed = sealExternalAppSecrets(
        {
          webhookSecret,
          setupSecrets: existingBundle.setupSecrets,
        },
        key,
        ctx.organizationId,
        row.id,
        nextSecretsVersion,
      );

      const now = new Date();
      const [saved] = await tx
        .update(externalApps)
        .set({
          encryptedSecrets: sealed,
          hasWebhookSecret: true,
          webhookSecretVersion: nextWebhookSecretVersion,
          secretsVersion: nextSecretsVersion,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
            eq(externalApps.version, row.version),
          ),
        )
        .returning();
      if (!saved) {
        throw new ActionError("CONFLICT", "External application changed elsewhere");
      }

      await publishAppChanged(tx, ctx.organizationId, ctx.actor, saved);
      const policy = await policyForAgent(tx, ctx.organizationId, saved.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved.responsibleUserId,
        ctx.permissions,
      );
      return ExternalAppRotateSecretResult.parse({
        app: toView(saved, actions, ownerPerms, policy, encryptionKey),
        webhookSecret,
      });
    },

    async remove(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const actionCtx = toActionContext(ctx);
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      checkExpectedVersion(row, input.expectedVersion);

      const now = new Date();
      const [saved] = await tx
        .update(externalApps)
        .set({
          state: "disabled",
          removedAt: now,
          updatedAt: now,
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
            eq(externalApps.version, row.version),
          ),
        )
        .returning();
      if (!saved) {
        throw new ActionError("CONFLICT", "External application changed elsewhere");
      }

      await setManagedAgentAccess(actionCtx, {
        agentId: saved.agentId,
        ownerUserId: saved.responsibleUserId ?? ctx.actor.id,
        enabled: false,
        documentSpaceIds: [],
        channelIds: [],
        projectIds: [],
      });
      await tx
        .update(externalAppDeliveries)
        .set({
          status: "cancelled",
          lastError: "External application removed",
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        })
        .where(
          and(
            eq(externalAppDeliveries.organizationId, ctx.organizationId),
            eq(externalAppDeliveries.appId, saved.id),
            inArray(externalAppDeliveries.status, ["queued", "failed"]),
          ),
        );
      await tx
        .update(runCredentials)
        .set({ revokedAt: now, secretHash: null })
        .where(
          and(
            eq(runCredentials.organizationId, ctx.organizationId),
            eq(runCredentials.agentId, saved.agentId),
            isNull(runCredentials.revokedAt),
          ),
        );

      await publishAppChanged(tx, ctx.organizationId, ctx.actor, saved, true);
      const policy = await policyForAgent(tx, ctx.organizationId, saved.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved.responsibleUserId,
        ctx.permissions,
      );
      return toView(saved, actions, ownerPerms, policy, encryptionKey);
    },

    async recordHealth(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      const row = await appRow(tx, ctx.organizationId, input.id, true);
      const checkedAt = input.checkedAt ? new Date(input.checkedAt) : new Date();
      const cleanError = input.error
        ? scrubSecrets(input.error).slice(0, 1000)
        : null;
      const [saved] = await tx
        .update(externalApps)
        .set({
          lastHealthStatus: input.status,
          lastHealthAt: checkedAt,
          lastHealthError: cleanError,
          updatedAt: new Date(),
          version: row.version + 1,
        })
        .where(
          and(
            eq(externalApps.organizationId, ctx.organizationId),
            eq(externalApps.id, row.id),
          ),
        )
        .returning();
      const policy = await policyForAgent(tx, ctx.organizationId, saved!.agentId);
      const ownerPerms = await ownerPermissionsForRow(
        tx,
        ctx.organizationId,
        saved!.responsibleUserId,
        ctx.permissions,
      );
      return toView(saved!, actions, ownerPerms, policy, encryptionKey);
    },

    async deliveries(ctx, input) {
      const tx = ctx.tx as DbExecutor;
      await appRow(tx, ctx.organizationId, input.appId, false);
      const rows = await tx
        .select()
        .from(externalAppDeliveries)
        .where(
          and(
            eq(externalAppDeliveries.organizationId, ctx.organizationId),
            eq(externalAppDeliveries.appId, input.appId),
          ),
        )
        .orderBy(
          desc(externalAppDeliveries.createdAt),
          desc(externalAppDeliveries.id),
        )
        .limit(input.limit);
      return rows.map(toDeliveryView);
    },
  };
}

export function registerExternalAppWorkerActions(
  actions: ActionRegistry,
  options: {
    roles: RemotePluginRolePermissions;
    encryptionKey?: string;
    workerAuthorize: (input: unknown, c: ActionContext) => Promise<void>;
  },
): void {
  const { roles, encryptionKey, workerAuthorize } = options;

  actions.register("remote-plugins", {
    name: "remote-plugins.app.worker.enqueueEvent",
    description:
      "Enqueue outbound webhook deliveries for enabled external apps matching an outbox event.",
    permission: "remote-plugins:run",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: EnqueueEventInput,
    output: z.object({ enqueued: z.number().int().nonnegative() }),
    authorize: workerAuthorize,
    handler: async (i, c) => {
      if (!(await isAppEnabled(c.tx, c.organizationId, "remote-plugins"))) {
        return { enqueued: 0 };
      }
      const eventPlugin = i.eventType.split(".")[0] ?? "";
      const sourceAppId = appIdForPlugin(eventPlugin);
      if (
        sourceAppId &&
        !(await isAppEnabled(c.tx, c.organizationId, sourceAppId))
      ) {
        return { enqueued: 0 };
      }

      const apps = await c.tx
        .select()
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, c.organizationId),
            eq(externalApps.state, "enabled"),
            isNull(externalApps.removedAt),
          ),
        );
      if (apps.length === 0) return { enqueued: 0 };

      let enqueued = 0;
      const now = new Date();
      for (const app of apps) {
        // Never dispatch events authored by this external app back to itself.
        if (i.actor.kind === "agent" && i.actor.id === app.agentId) {
          continue;
        }
        const manifest = ExternalAppManifest.parse(app.manifest);
        const baseUrl = resolveExternalAppBaseUrl(manifest, app.baseUrlOverride);
        const webhookPath = resolveExternalAppWebhookPath(manifest);
        if (!baseUrl || !webhookPath) continue;
        const subscribed = manifest.subscribes.some((pattern) =>
          matchesEventPattern(pattern, i.eventType),
        );
        if (!subscribed) continue;

        const inserted = await c.tx
          .insert(externalAppDeliveries)
          .values({
            organizationId: c.organizationId,
            id: randomUUID(),
            appId: app.id,
            eventId: i.eventId,
            eventType: i.eventType,
            aggregateId: i.aggregateId,
            occurredAt: new Date(i.occurredAt),
            actor: i.actor,
            payload: i.payload ?? null,
            status: "queued",
            attempts: 0,
            nextAttemptAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: [
              externalAppDeliveries.organizationId,
              externalAppDeliveries.appId,
              externalAppDeliveries.eventId,
            ],
          })
          .returning({ id: externalAppDeliveries.id });
        if (inserted.length > 0) enqueued++;
      }
      return { enqueued };
    },
  });

  actions.register("remote-plugins", {
    name: "remote-plugins.app.worker.claimDelivery",
    description:
      "Claim the oldest due external app webhook delivery and issue a short-lived scoped run credential.",
    permission: "remote-plugins:run",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    secretResultFields: ["runToken", "webhookSecret"],
    input: z.strictObject({}),
    output: DeliveryClaim,
    authorize: workerAuthorize,
    handler: async (_i, c) => {
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["remote-plugins.app.worker", c.organizationId])}, 0))`,
      );
      const now = new Date();
      // Reclaim expired delivery leases.
      const expired = await c.tx
        .select()
        .from(externalAppDeliveries)
        .where(
          and(
            eq(externalAppDeliveries.organizationId, c.organizationId),
            eq(externalAppDeliveries.status, "delivering"),
            lte(externalAppDeliveries.leaseExpiresAt, now),
          ),
        )
        .for("update");
      for (const row of expired) {
        const exhausted = row.attempts >= MAX_ATTEMPTS;
        const backoff =
          DELIVERY_BACKOFF_MS[
            Math.min(Math.max(row.attempts - 1, 0), DELIVERY_BACKOFF_MS.length - 1)
          ]!;
        await c.tx
          .update(externalAppDeliveries)
          .set({
            status: exhausted ? "dead_lettered" : "failed",
            lastError: "Webhook delivery lease expired",
            leaseToken: null,
            leaseExpiresAt: null,
            ...(exhausted ? {} : { nextAttemptAt: new Date(now.getTime() + backoff) }),
            updatedAt: now,
          })
          .where(
            and(
              eq(externalAppDeliveries.organizationId, c.organizationId),
              eq(externalAppDeliveries.id, row.id),
            ),
          );
      }

      if (!(await isAppEnabled(c.tx, c.organizationId, "remote-plugins"))) {
        return { claim: null };
      }

      for (;;) {
        const [row] = await c.tx
          .select()
          .from(externalAppDeliveries)
          .where(
            and(
              eq(externalAppDeliveries.organizationId, c.organizationId),
              or(
                eq(externalAppDeliveries.status, "queued"),
                and(
                  eq(externalAppDeliveries.status, "failed"),
                  lte(externalAppDeliveries.nextAttemptAt, now),
                ),
              ),
            ),
          )
          .orderBy(
            asc(externalAppDeliveries.nextAttemptAt),
            asc(externalAppDeliveries.createdAt),
            asc(externalAppDeliveries.id),
          )
          .limit(1)
          .for("update", { skipLocked: true });
        if (!row) return { claim: null };

        const [app] = await c.tx
          .select()
          .from(externalApps)
          .where(
            and(
              eq(externalApps.organizationId, c.organizationId),
              eq(externalApps.id, row.appId),
            ),
          )
          .for("share");
        const role =
          app?.responsibleUserId &&
          (await workspaceRole(c.tx, c.organizationId, app.responsibleUserId));
        const [agent] = app
          ? await c.tx
              .select({
                enabled: managedAgents.enabled,
                autonomyPolicy: managedAgents.autonomyPolicy,
              })
              .from(managedAgents)
              .where(
                and(
                  eq(managedAgents.organizationId, c.organizationId),
                  eq(managedAgents.agentId, app.agentId),
                ),
              )
          : [];

        if (
          !app ||
          app.removedAt ||
          app.state !== "enabled" ||
          !role ||
          !agent?.enabled
        ) {
          await c.tx
            .update(externalAppDeliveries)
            .set({
              status: "cancelled",
              lastError:
                "External application was disabled, removed, or lost its responsible owner",
              leaseToken: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(externalAppDeliveries.organizationId, c.organizationId),
                eq(externalAppDeliveries.id, row.id),
              ),
            );
          continue;
        }

        const manifest = ExternalAppManifest.parse(app.manifest);
        const baseUrl = resolveExternalAppBaseUrl(manifest, app.baseUrlOverride);
        const webhookPath = resolveExternalAppWebhookPath(manifest);
        if (!baseUrl || !webhookPath) {
          await c.tx
            .update(externalAppDeliveries)
            .set({
              status: "cancelled",
              lastError:
                "External application has no outbound webhook URL configured",
              leaseToken: null,
              leaseExpiresAt: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(externalAppDeliveries.organizationId, c.organizationId),
                eq(externalAppDeliveries.id, row.id),
              ),
            );
          continue;
        }
        const autonomyPolicy = AgentAutonomyPolicy.parse(agent.autonomyPolicy);
        const enabledApps = await listEnabledAppIds(c.tx, c.organizationId);
        const scope = externalAppScope(
          actions,
          manifest,
          roles[role],
          autonomyPolicy,
          enabledApps,
        );

        const attempt = row.attempts + 1;
        const leaseToken = randomUUID();
        const leaseExpiresAt = new Date(
          now.getTime() +
            (Math.ceil(manifest.webhookTimeoutMs / 1000) + LEASE_GRACE_SECONDS) *
              1000,
        );
        const credentialExpiresAt = new Date(
          now.getTime() + manifest.credentialTtlSeconds * 1000,
        );

        const runToken = await issueRunCredential(c, actions, {
          runId: row.id,
          agentId: app.agentId,
          attempt,
          actions: scope.actions,
          permissions: scope.permissions,
          expiresAt: credentialExpiresAt,
        });

        let webhookSecret: string | undefined;
        if (app.encryptedSecrets) {
          const key = resolveExternalAppEncryptionKey(encryptionKey);
          const bundle = openExternalAppSecrets(
            app.encryptedSecrets,
            key,
            c.organizationId,
            app.id,
            app.secretsVersion,
          );
          webhookSecret = bundle.webhookSecret;
        }

        await c.tx
          .update(externalAppDeliveries)
          .set({
            status: "delivering",
            attempts: attempt,
            leaseToken,
            leaseExpiresAt,
            lastError: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(externalAppDeliveries.organizationId, c.organizationId),
              eq(externalAppDeliveries.id, row.id),
            ),
          );

        return {
          claim: {
            id: row.id,
            leaseToken,
            appId: app.id,
            appSlug: app.slug,
            baseUrl,
            webhookPath,
            webhookTimeoutMs: manifest.webhookTimeoutMs,
            event: {
              id: row.eventId,
              type: row.eventType,
              aggregateId: row.aggregateId,
              occurredAt: row.occurredAt.toISOString(),
              actor: Actor.parse(row.actor),
              payload: row.payload ?? null,
            },
            allowedActions: scope.actions,
            expiresAt: credentialExpiresAt.toISOString(),
          },
          runToken,
          ...(webhookSecret ? { webhookSecret } : {}),
        };
      }
    },
  });

  actions.register("remote-plugins", {
    name: "remote-plugins.app.worker.finishDelivery",
    description:
      "Record the HTTP outcome of a leased external app webhook delivery.",
    permission: "remote-plugins:run",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    input: FinishDeliveryInput,
    output: ExternalAppDeliveryView,
    authorize: workerAuthorize,
    handler: async (i, c) => {
      const [row] = await c.tx
        .select()
        .from(externalAppDeliveries)
        .where(
          and(
            eq(externalAppDeliveries.organizationId, c.organizationId),
            eq(externalAppDeliveries.id, i.id),
          ),
        )
        .for("update");
      if (!row) {
        throw new ActionError("NOT_FOUND", "Webhook delivery not found");
      }
      if (row.status !== "delivering" || row.leaseToken !== i.leaseToken) {
        return toDeliveryView(row);
      }

      const now = new Date();
      if (i.outcome.ok) {
        const [saved] = await c.tx
          .update(externalAppDeliveries)
          .set({
            status: "delivered",
            httpStatus: i.outcome.httpStatus,
            deliveredAt: now,
            lastError: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(externalAppDeliveries.organizationId, c.organizationId),
              eq(externalAppDeliveries.id, row.id),
            ),
          )
          .returning();
        return toDeliveryView(saved!);
      }

      const exhausted = row.attempts >= MAX_ATTEMPTS;
      const backoff =
        DELIVERY_BACKOFF_MS[
          Math.min(Math.max(row.attempts - 1, 0), DELIVERY_BACKOFF_MS.length - 1)
        ]!;
      const [saved] = await c.tx
        .update(externalAppDeliveries)
        .set({
          status: exhausted ? "dead_lettered" : "failed",
          httpStatus: i.outcome.httpStatus ?? null,
          lastError: scrubSecrets(i.outcome.error).slice(0, 1000),
          leaseToken: null,
          leaseExpiresAt: null,
          ...(exhausted
            ? {}
            : { nextAttemptAt: new Date(now.getTime() + backoff) }),
          updatedAt: now,
        })
        .where(
          and(
            eq(externalAppDeliveries.organizationId, c.organizationId),
            eq(externalAppDeliveries.id, row.id),
          ),
        )
        .returning();
      return toDeliveryView(saved!);
    },
  });
}

export async function runExternalAppWebhooksOnce(
  runtime: ActionRuntime,
  organizationId: string,
  options: {
    gatewayUrl: string;
    signal?: AbortSignal;
    fetcher?: typeof fetch;
    resolveDns?: OutboundUrlOptions["resolveDns"];
  },
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  const workerPrincipal = {
    organizationId,
    actor: { kind: "service" as const, id: REMOTE_PLUGINS_WORKER },
    permissions: ["remote-plugins:run"],
  };

  const claimed = DeliveryClaim.parse(
    await runtime.execute(
      "remote-plugins.app.worker.claimDelivery",
      {},
      workerPrincipal,
      `ext-app-claim:${randomUUID()}`,
    ),
  );
  if (!claimed.claim) return false;

  const { claim, runToken, webhookSecret } = claimed;
  let outcome: z.infer<typeof FinishDeliveryInput>["outcome"];

  try {
    if (options.signal?.aborted) {
      throw new Error("Webhook delivery aborted");
    }
    const baseOrigin = new URL(claim.baseUrl).origin;
    const resolvedTarget = new URL(claim.webhookPath, claim.baseUrl);
    if (resolvedTarget.origin !== baseOrigin) {
      throw new Error("Webhook URL origin mismatch with manifest baseUrl");
    }
    const targetUrl = resolvedTarget.toString();

    const rawBody = JSON.stringify({
      protocolVersion: 1,
      deliveryId: claim.id,
      appId: claim.appId,
      appSlug: claim.appSlug,
      organizationId,
      event: claim.event,
      mcpUrl: options.gatewayUrl,
      runToken: runToken ?? null,
      allowedActions: claim.allowedActions,
      expiresAt: claim.expiresAt,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-owneverything-event": claim.event.type,
      "x-owneverything-delivery": claim.id,
      "x-owneverything-timestamp": timestamp,
    };
    if (webhookSecret) {
      headers["x-owneverything-signature"] = signExternalAppWebhook(
        webhookSecret,
        timestamp,
        rawBody,
      );
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), claim.webhookTimeoutMs);

    try {
      const response = await safeOutboundFetch(
        targetUrl,
        {
          method: "POST",
          headers,
          body: rawBody,
          redirect: "error",
          signal: controller.signal,
        },
        {
          allowLoopbackHttp: true,
          allowPrivateNetwork: true,
          allowHttp: true,
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
          ...(options.fetcher ? { fetcher: options.fetcher } : {}),
        },
      );
      await response.body?.cancel().catch(() => {});
      if (response.ok) {
        outcome = { ok: true, httpStatus: response.status };
      } else {
        outcome = {
          ok: false,
          httpStatus: response.status,
          error: `Webhook endpoint returned HTTP ${response.status}`,
        };
      }
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Webhook delivery failed";
    outcome = {
      ok: false,
      httpStatus: null,
      error: scrubSecrets(message, [runToken, webhookSecret]),
    };
  }

  await runtime.execute(
    "remote-plugins.app.worker.finishDelivery",
    {
      id: claim.id,
      leaseToken: claim.leaseToken,
      outcome,
    },
    workerPrincipal,
    `ext-app-finish:${claim.id}:${claim.leaseToken}`,
  );
  return true;
}
