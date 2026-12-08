import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import {
  ActionError,
  scrubSecrets,
  upsertWorkspaceExternalLinkInTx,
  type Db,
  type DbExecutor,
  type EventBus,
} from "@owneverything/core";
import {
  Actor,
  ExternalAppManifest,
  ExternalToolExecutionView,
  effectiveHttpToolRiskTier,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  type ExternalDynamicEventSchema,
  type ExternalHttpToolDefinition,
  type ExternalLinkBadgeTone,
  type ExternalMcpServerConfig,
  type ExternalToolApprovalMode,
  type ExternalToolDescriptor,
  type ExternalToolService,
  type IntegrationPackTrustTier,
  type OpenIntegrationPackV2,
  type WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import { INBOUND_HOOK_TOKEN_SECRET_KEY } from "./external-apps.ts";
import { recordOutboundSuppression } from "./inbound-webhooks.ts";
import {
  executeHttpTool,
  scrubSecretsFromValue,
  type ExecuteHttpToolOptions,
  type ExternalOutboundFetchOptions,
} from "./http-tools.ts";
import { REMOTE_PLUGINS_WORKER } from "./index.ts";
import {
  callExternalMcpTool,
  computeMcpToolHash,
  discoverExternalMcpTools,
  reconcilePinnedMcpTools,
  type CallExternalMcpToolOptions,
  type DiscoverExternalMcpToolsOptions,
  type DiscoverExternalMcpToolsResult,
  type DiscoveredMcpTool,
} from "./mcp-client.ts";
import {
  externalApps,
  externalToolExecutions,
  type PinnedMcpToolEntry,
} from "./schema.ts";
import {
  openExternalAppSecrets,
  resolveExternalAppEncryptionKey,
} from "./secrets.ts";

export {
  callExternalMcpTool,
  computeMcpToolHash,
  discoverExternalMcpTools,
  executeHttpTool,
  reconcilePinnedMcpTools,
  scrubSecretsFromValue,
  type CallExternalMcpToolOptions,
  type DiscoverExternalMcpToolsOptions,
  type DiscoverExternalMcpToolsResult,
  type DiscoveredMcpTool,
  type ExecuteHttpToolOptions,
  type ExternalOutboundFetchOptions,
};

export type ExternalAppRow = typeof externalApps.$inferSelect;
export type ExternalToolExecutionRow =
  typeof externalToolExecutions.$inferSelect;

export type ExternalAppToolSourceRow = Pick<
  ExternalAppRow,
  | "organizationId"
  | "id"
  | "slug"
  | "manifest"
  | "state"
  | "configJson"
  | "encryptedSecrets"
  | "secretsVersion"
  | "baseUrlOverride"
  | "trustTier"
  | "enabledWebhookEvents"
  | "confirmedVerifiedReads"
  | "pinnedMcpTools"
  | "toolApprovalOverrides"
  | "removedAt"
>;

/** Default worker lease duration for an external tool execution (90 seconds). */
export const DEFAULT_EXTERNAL_TOOL_LEASE_MS = 90_000;

/** Canonical dotted identifier for an external tool (`ext.<appSlug>.<toolName>`). */
export function canonicalExternalToolName(
  appSlug: string,
  toolName: string,
): string {
  return `ext.${appSlug}.${toolName}`;
}

/**
 * ADR 0064 MCP-safe identifier normalization (`[A-Za-z0-9_-]`, max 128 chars).
 */
export function toExternalMcpToolName(canonicalName: string): string {
  return canonicalName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
}

function resolveApprovalOverride(
  overrides: Record<string, ExternalToolApprovalMode>,
  canonicalName: string,
  toolName: string,
): ExternalToolApprovalMode | undefined {
  return overrides[canonicalName] ?? overrides[toolName];
}

function normalizeObjectSchema(
  schema: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (schema && schema["type"] === "object") {
    return schema;
  }
  return { type: "object" };
}

/**
 * Derives all discoverable `ExternalToolDescriptor`s from an installed app row.
 * Tools overridden to `"deny"` are omitted.
 */
export function descriptorsForApp(
  row: Pick<
    ExternalAppToolSourceRow,
    | "id"
    | "slug"
    | "manifest"
    | "trustTier"
    | "confirmedVerifiedReads"
    | "pinnedMcpTools"
    | "toolApprovalOverrides"
  >,
): ExternalToolDescriptor[] {
  const manifest = ExternalAppManifest.parse(row.manifest);
  if (!isIntegrationPackV2(manifest)) {
    return [];
  }

  const trustTier: IntegrationPackTrustTier = row.trustTier ?? "custom";
  const confirmedVerifiedReads = new Set(row.confirmedVerifiedReads ?? []);
  const overrides = row.toolApprovalOverrides ?? {};
  const descriptors: ExternalToolDescriptor[] = [];
  const seenToolNames = new Set<string>();

  for (const tool of manifest.outbound?.httpTools ?? []) {
    const canonicalName = canonicalExternalToolName(row.slug, tool.name);
    const override = resolveApprovalOverride(overrides, canonicalName, tool.name);
    if (override === "deny") {
      seenToolNames.add(tool.name);
      continue;
    }

    const ownerConfirmedVerifiedRead =
      confirmedVerifiedReads.has(tool.name) ||
      confirmedVerifiedReads.has(canonicalName);
    const riskTier = effectiveHttpToolRiskTier(
      tool,
      trustTier,
      ownerConfirmedVerifiedRead,
    );
    const defaultApproval = override ?? tool.defaultApproval ?? "auto";

    descriptors.push({
      appId: row.id,
      appSlug: row.slug,
      appName: manifest.name,
      toolName: tool.name,
      canonicalName,
      mcpName: toExternalMcpToolName(canonicalName),
      description: tool.description,
      source: "http",
      riskTier,
      defaultApproval,
      inputSchema: tool.inputSchema,
      ...(tool.verifiedRead !== undefined
        ? { verifiedRead: tool.verifiedRead }
        : {}),
    });
    seenToolNames.add(tool.name);
  }

  const pinnedTools: Record<string, PinnedMcpToolEntry> =
    row.pinnedMcpTools ?? {};
  const mcpToolOverrides = manifest.outbound?.mcpServer?.toolOverrides ?? {};

  for (const [toolName, pinned] of Object.entries(pinnedTools)) {
    if (seenToolNames.has(toolName)) continue;
    const canonicalName = canonicalExternalToolName(row.slug, toolName);
    const override = resolveApprovalOverride(overrides, canonicalName, toolName);
    if (override === "deny") {
      seenToolNames.add(toolName);
      continue;
    }

    const manifestOverride = mcpToolOverrides[toolName];
    const defaultApproval =
      override ?? manifestOverride?.defaultApproval ?? "auto";
    const description =
      manifestOverride?.description ??
      pinned.description ??
      `External MCP tool "${toolName}" on ${manifest.name}`;

    descriptors.push({
      appId: row.id,
      appSlug: row.slug,
      appName: manifest.name,
      toolName,
      canonicalName,
      mcpName: toExternalMcpToolName(canonicalName),
      description,
      source: "mcp",
      riskTier: "external_effect",
      defaultApproval,
      inputSchema: normalizeObjectSchema(pinned.inputSchema),
      pinnedHash: pinned.hash,
      requiresReconfirmation: !pinned.approved,
    });
    seenToolNames.add(toolName);
  }

  return descriptors.sort((a, b) =>
    a.canonicalName.localeCompare(b.canonicalName),
  );
}

/**
 * Derives dynamic automation event schemas for an installed v2 pack,
 * strictly respecting ADR 0072 opt-in `enabledWebhookEvents`.
 */
export function dynamicEventsForApp(
  row: Pick<
    ExternalAppToolSourceRow,
    "slug" | "manifest" | "enabledWebhookEvents"
  >,
): ExternalDynamicEventSchema[] {
  const manifest = ExternalAppManifest.parse(row.manifest);
  if (!isIntegrationPackV2(manifest) || !manifest.inbound?.webhooks?.length) {
    return [];
  }
  const enabled = new Set(row.enabledWebhookEvents ?? []);
  if (enabled.size === 0) {
    return [];
  }

  const byEventType = new Map<string, ExternalDynamicEventSchema>();
  for (const webhook of manifest.inbound.webhooks) {
    for (const event of webhook.events) {
      if (!enabled.has(event.eventSlug) && !enabled.has(event.externalEvent)) {
        continue;
      }
      const eventType = `ext.${row.slug}.${event.eventSlug}`;
      if (byEventType.has(eventType)) continue;
      byEventType.set(eventType, {
        eventType,
        appSlug: row.slug,
        eventSlug: event.eventSlug,
        ...(event.description ? { description: event.description } : {}),
        fields: Object.entries(event.extract ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, spec]) => ({ name, type: spec.type })),
      });
    }
  }

  return [...byEventType.values()].sort((a, b) =>
    a.eventType.localeCompare(b.eventType),
  );
}

export function toExecutionView(
  row: ExternalToolExecutionRow,
): ExternalToolExecutionView {
  return ExternalToolExecutionView.parse({
    id: row.id,
    organizationId: row.organizationId,
    appId: row.appId,
    appSlug: row.appSlug,
    toolName: row.toolName,
    canonicalName: canonicalExternalToolName(row.appSlug, row.toolName),
    source: row.source,
    status: row.status,
    approvalId: row.approvalId ?? null,
    idempotencyKey: row.idempotencyKey,
    attempts: row.attempts,
    result: row.result ?? null,
    error: row.error ?? null,
    externalLinkId: row.externalLinkId ?? null,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export interface ExternalToolExternalLinkPayload {
  readonly module: string;
  readonly recordType: string;
  readonly recordId: string;
  readonly externalType: string;
  readonly externalId: string;
  readonly title: string;
  readonly status?: string | null;
  readonly badgeTone?: ExternalLinkBadgeTone;
  readonly deepLinkUrl?: string | null;
  readonly metadata?: Record<string, unknown>;
}

export interface ExternalToolExecutionContext {
  readonly organizationId: string;
  readonly appId: string;
  readonly appSlug: string;
  readonly manifest: OpenIntegrationPackV2;
  readonly baseUrl: string | null;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly secrets: Record<string, string>;
  readonly tool: ExternalToolDescriptor;
  readonly httpTool?: ExternalHttpToolDefinition;
  readonly mcpServer?: ExternalMcpServerConfig;
  readonly input: Record<string, unknown>;
  readonly actor: Actor;
  readonly executionId?: string;
  readonly correlationId: string;
  readonly signal?: AbortSignal;
}

export type ExternalToolExecutionOutcome =
  | {
      readonly outcome: "succeeded";
      readonly result: unknown;
      readonly externalLinkId?: string | null;
      readonly externalLink?: ExternalToolExternalLinkPayload | null;
    }
  | {
      readonly outcome: "failed";
      readonly error: string;
    }
  | {
      readonly outcome: "uncertain";
      readonly error: string;
    };

/**
 * Pluggable transport executor for declarative `httpTools[]` and Streamable
 * HTTP MCP servers (ADR 0070 + ADR 0072).
 */
export interface ExternalToolExecutor {
  execute(
    ctx: ExternalToolExecutionContext,
  ): Promise<ExternalToolExecutionOutcome>;
}

export interface DefaultExternalToolExecutorOptions {
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly outboundOptions?: ExternalOutboundFetchOptions;
  readonly initializeMcpBeforeCall?: boolean;
}

/**
 * Creates the default external tool transport executor dispatching declarative
 * `httpTools[]` to `executeHttpTool` and remote MCP tools to `callExternalMcpTool`
 * using the app's decrypted secrets and resolved `baseUrl`.
 */
export function createDefaultExternalToolExecutor(
  options: DefaultExternalToolExecutorOptions = {},
): ExternalToolExecutor {
  return {
    async execute(ctx) {
      const resolvedBaseUrl =
        ctx.baseUrl ?? resolveExternalAppBaseUrl(ctx.manifest);

      if (ctx.tool.source === "http") {
        const httpTool =
          ctx.httpTool ??
          ctx.manifest.outbound?.httpTools?.find(
            (t) => t.name === ctx.tool.toolName,
          );
        return executeHttpTool({
          context: {
            ...ctx,
            baseUrl: resolvedBaseUrl,
            ...(httpTool ? { httpTool } : {}),
          },
          ...(httpTool ? { tool: httpTool } : {}),
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(options.outboundOptions
            ? { outboundOptions: options.outboundOptions }
            : {}),
        });
      }

      if (ctx.tool.source === "mcp") {
        const mcpServer = ctx.mcpServer ?? ctx.manifest.outbound?.mcpServer;
        return callExternalMcpTool({
          toolName: ctx.tool.toolName,
          input: ctx.input,
          baseUrl: resolvedBaseUrl,
          ...(mcpServer ? { mcpServer } : {}),
          connection: ctx.manifest.connection,
          config: ctx.config,
          secrets: ctx.secrets,
          organizationId: ctx.organizationId,
          correlationId: ctx.correlationId,
          isWrite: ctx.tool.riskTier !== "read",
          ...(options.initializeMcpBeforeCall !== undefined
            ? { initializeBeforeCall: options.initializeMcpBeforeCall }
            : {}),
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
          ...(options.maxResponseBytes !== undefined
            ? { maxResponseBytes: options.maxResponseBytes }
            : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(options.outboundOptions
            ? { outboundOptions: options.outboundOptions }
            : {}),
        });
      }

      return {
        outcome: "failed",
        error: `Unsupported external tool source for "${ctx.tool.canonicalName}"`,
      };
    },
  };
}

export const defaultExternalToolExecutor: ExternalToolExecutor =
  createDefaultExternalToolExecutor();

function openAppSecretsForExecution(
  row: Pick<
    ExternalAppToolSourceRow,
    "organizationId" | "id" | "encryptedSecrets" | "secretsVersion"
  >,
  encryptionKey?: string,
): { secrets: Record<string, string>; allSecretValues: string[] } {
  if (!row.encryptedSecrets) {
    return { secrets: {}, allSecretValues: [] };
  }
  const key = resolveExternalAppEncryptionKey(encryptionKey);
  const bundle = openExternalAppSecrets(
    row.encryptedSecrets,
    key,
    row.organizationId,
    row.id,
    row.secretsVersion,
  );
  const secrets: Record<string, string> = {};
  const allSecretValues: string[] = [];
  if (bundle.webhookSecret) {
    allSecretValues.push(bundle.webhookSecret);
  }
  for (const [k, v] of Object.entries(bundle.setupSecrets)) {
    allSecretValues.push(v);
    if (k !== INBOUND_HOOK_TOKEN_SECRET_KEY) {
      secrets[k] = v;
    }
  }
  return { secrets, allSecretValues };
}

function buildExecutionContext(params: {
  row: ExternalAppToolSourceRow;
  manifest: OpenIntegrationPackV2;
  tool: ExternalToolDescriptor;
  secrets: Record<string, string>;
  input: Record<string, unknown>;
  actor: Actor;
  executionId?: string;
  signal?: AbortSignal;
}): ExternalToolExecutionContext {
  const { row, manifest, tool, secrets, input, actor, executionId, signal } =
    params;
  const httpTool =
    tool.source === "http"
      ? manifest.outbound?.httpTools?.find((t) => t.name === tool.toolName)
      : undefined;
  const mcpServer =
    tool.source === "mcp" ? manifest.outbound?.mcpServer : undefined;
  return {
    organizationId: row.organizationId,
    appId: row.id,
    appSlug: row.slug,
    manifest,
    baseUrl: resolveExternalAppBaseUrl(manifest, row.baseUrlOverride),
    config: (row.configJson ?? {}) as Record<string, WorkspaceAppConfigValue>,
    secrets,
    tool,
    ...(httpTool ? { httpTool } : {}),
    ...(mcpServer ? { mcpServer } : {}),
    input,
    actor,
    ...(executionId ? { executionId } : {}),
    correlationId: executionId ?? randomUUID(),
    ...(signal ? { signal } : {}),
  };
}

/** Internal storage seam enabling fast, DB-free unit testing of the service. */
export interface ExternalToolServiceStore {
  listEnabledApps(
    db: unknown,
    organizationId: string,
  ): Promise<ExternalAppToolSourceRow[]>;
  findAppBySlug(
    db: unknown,
    organizationId: string,
    appSlug: string,
  ): Promise<ExternalAppToolSourceRow | null>;
  findExecutionByIdempotencyKey(
    tx: unknown,
    organizationId: string,
    idempotencyKey: string,
  ): Promise<ExternalToolExecutionRow | null>;
  insertQueuedExecution(
    tx: unknown,
    row: ExternalToolExecutionRow,
  ): Promise<ExternalToolExecutionRow | null>;
  findExecutionById(
    db: unknown,
    organizationId: string,
    executionId: string,
  ): Promise<ExternalToolExecutionRow | null>;
}

const drizzleServiceStore: ExternalToolServiceStore = {
  async listEnabledApps(db, organizationId) {
    const executor = db as DbExecutor;
    return executor
      .select()
      .from(externalApps)
      .where(
        and(
          eq(externalApps.organizationId, organizationId),
          eq(externalApps.state, "enabled"),
          isNull(externalApps.removedAt),
        ),
      )
      .orderBy(asc(externalApps.slug));
  },

  async findAppBySlug(db, organizationId, appSlug) {
    const executor = db as DbExecutor;
    const [row] = await executor
      .select()
      .from(externalApps)
      .where(
        and(
          eq(externalApps.organizationId, organizationId),
          eq(externalApps.slug, appSlug),
          isNull(externalApps.removedAt),
        ),
      )
      .limit(1);
    return row ?? null;
  },

  async findExecutionByIdempotencyKey(tx, organizationId, idempotencyKey) {
    const executor = tx as DbExecutor;
    const [row] = await executor
      .select()
      .from(externalToolExecutions)
      .where(
        and(
          eq(externalToolExecutions.organizationId, organizationId),
          eq(externalToolExecutions.idempotencyKey, idempotencyKey),
        ),
      )
      .limit(1);
    return row ?? null;
  },

  async insertQueuedExecution(tx, row) {
    const executor = tx as DbExecutor;
    const [inserted] = await executor
      .insert(externalToolExecutions)
      .values(row)
      .onConflictDoNothing({
        target: [
          externalToolExecutions.organizationId,
          externalToolExecutions.idempotencyKey,
        ],
      })
      .returning();
    return inserted ?? null;
  },

  async findExecutionById(db, organizationId, executionId) {
    const executor = db as DbExecutor;
    const [row] = await executor
      .select()
      .from(externalToolExecutions)
      .where(
        and(
          eq(externalToolExecutions.organizationId, organizationId),
          eq(externalToolExecutions.id, executionId),
        ),
      )
      .limit(1);
    return row ?? null;
  },
};

export interface CreateExternalToolServiceOptions {
  readonly executor?: ExternalToolExecutor;
  readonly encryptionKey?: string;
  /** Optional storage override for deterministic unit tests. */
  readonly store?: ExternalToolServiceStore;
}

export function createExternalToolService(
  options: CreateExternalToolServiceOptions = {},
): ExternalToolService {
  const executor = options.executor ?? defaultExternalToolExecutor;
  const encryptionKey = options.encryptionKey;
  const store = options.store ?? drizzleServiceStore;

  return {
    async listEnabledTools(db, organizationId) {
      const rows = await store.listEnabledApps(db, organizationId);
      return rows
        .flatMap((row) => descriptorsForApp(row))
        .sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
    },

    async findTool(db, organizationId, appSlug, toolName) {
      const app = await store.findAppBySlug(db, organizationId, appSlug);
      if (!app || app.state !== "enabled") return null;
      const descriptors = descriptorsForApp(app);
      return (
        descriptors.find(
          (tool) => tool.toolName === toolName || tool.canonicalName === toolName,
        ) ?? null
      );
    },

    async executeReadTool(db, organizationId, input) {
      const app = await store.findAppBySlug(db, organizationId, input.appSlug);
      if (!app || app.state !== "enabled") {
        return {
          ok: false,
          error: `External application "${input.appSlug}" is not enabled`,
        };
      }
      const manifest = ExternalAppManifest.parse(app.manifest);
      if (!isIntegrationPackV2(manifest)) {
        return {
          ok: false,
          error: `External application "${input.appSlug}" does not expose v2 outbound tools`,
        };
      }
      const descriptor =
        descriptorsForApp(app).find((tool) => tool.toolName === input.toolName) ??
        null;
      if (!descriptor) {
        return {
          ok: false,
          error: `External tool "${input.appSlug}.${input.toolName}" is not available or is denied`,
        };
      }
      if (descriptor.requiresReconfirmation) {
        return {
          ok: false,
          error: `External tool "${descriptor.canonicalName}" requires owner re-confirmation after schema drift`,
        };
      }
      if (descriptor.riskTier !== "read") {
        return {
          ok: false,
          error: `External tool "${descriptor.canonicalName}" has riskTier "${descriptor.riskTier}" and cannot run via inline read execution`,
        };
      }

      let secrets: Record<string, string> = {};
      let allSecretValues: string[] = [];
      try {
        const opened = openAppSecretsForExecution(app, encryptionKey);
        secrets = opened.secrets;
        allSecretValues = opened.allSecretValues;
      } catch (error) {
        return {
          ok: false,
          error: scrubSecrets(
            error instanceof Error
              ? error.message
              : "External app secrets could not be decrypted",
          ),
        };
      }

      const execCtx = buildExecutionContext({
        row: app,
        manifest,
        tool: descriptor,
        secrets,
        input: input.input,
        actor: input.actor,
      });

      try {
        const outcome = await executor.execute(execCtx);
        if (outcome.outcome === "succeeded") {
          return {
            ok: true,
            result: scrubSecretsFromValue(outcome.result, allSecretValues),
          };
        }
        return {
          ok: false,
          error: scrubSecrets(outcome.error, allSecretValues).slice(0, 2000),
        };
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "External read tool execution failed";
        return {
          ok: false,
          error: scrubSecrets(message, allSecretValues).slice(0, 2000),
        };
      }
    },

    async enqueueWriteExecutionInTx(ctx, input) {
      const existing = await store.findExecutionByIdempotencyKey(
        ctx.tx,
        ctx.organizationId,
        input.idempotencyKey,
      );
      if (existing) {
        return toExecutionView(existing);
      }

      const app = await store.findAppBySlug(
        ctx.tx,
        ctx.organizationId,
        input.appSlug,
      );
      if (!app || app.state !== "enabled") {
        throw new ActionError(
          "INVALID_INPUT",
          `External application "${input.appSlug}" is not enabled`,
        );
      }
      const descriptor =
        descriptorsForApp(app).find((tool) => tool.toolName === input.toolName) ??
        null;
      if (!descriptor) {
        throw new ActionError(
          "INVALID_INPUT",
          `External tool "${input.appSlug}.${input.toolName}" is not available or is denied`,
        );
      }
      if (descriptor.requiresReconfirmation) {
        throw new ActionError(
          "INVALID_INPUT",
          `External tool "${descriptor.canonicalName}" requires owner re-confirmation before execution`,
        );
      }

      const now = new Date();
      const rowToInsert: ExternalToolExecutionRow = {
        organizationId: ctx.organizationId,
        id: randomUUID(),
        appId: app.id,
        appSlug: app.slug,
        toolName: descriptor.toolName,
        source: descriptor.source,
        idempotencyKey: input.idempotencyKey,
        approvalId: input.approvalId ?? null,
        actor: ctx.actor,
        input: input.input,
        status: "queued",
        attempts: 0,
        leaseToken: null,
        leaseExpiresAt: null,
        result: null,
        error: null,
        externalLinkId: null,
        startedAt: null,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };

      const inserted = await store.insertQueuedExecution(ctx.tx, rowToInsert);
      if (inserted) {
        return toExecutionView(inserted);
      }

      const replayed = await store.findExecutionByIdempotencyKey(
        ctx.tx,
        ctx.organizationId,
        input.idempotencyKey,
      );
      if (!replayed) {
        throw new ActionError(
          "CONFLICT",
          "Could not persist external tool execution",
        );
      }
      return toExecutionView(replayed);
    },

    async getExecutionStatus(db, organizationId, executionId) {
      const row = await store.findExecutionById(db, organizationId, executionId);
      return row ? toExecutionView(row) : null;
    },

    async listDynamicAutomationEvents(db, organizationId) {
      const rows = await store.listEnabledApps(db, organizationId);
      return rows
        .flatMap((row) => dynamicEventsForApp(row))
        .sort((a, b) => a.eventType.localeCompare(b.eventType));
    },
  };
}

// Two-phase out-of-transaction worker loop (ADR 0070 + ADR 0072).

export interface ClaimedExternalToolExecution {
  readonly id: string;
  readonly organizationId: string;
  readonly appId: string;
  readonly appSlug: string;
  readonly toolName: string;
  readonly leaseToken: string;
  readonly actor: Actor;
  readonly input: Record<string, unknown>;
  readonly app: ExternalAppToolSourceRow;
  readonly manifest: OpenIntegrationPackV2;
  readonly tool: ExternalToolDescriptor;
}

export interface ExternalToolWorkerStore {
  claimNext(params: {
    organizationId: string;
    now: Date;
    leaseDurationMs: number;
    bus: EventBus;
  }): Promise<{
    recoveredOrFailed: boolean;
    claim: ClaimedExternalToolExecution | null;
  }>;
  recordOutcome(params: {
    claim: ClaimedExternalToolExecution;
    now: Date;
    outcome:
      | {
          readonly status: "succeeded";
          readonly result: unknown;
          readonly externalLinkId: string | null;
          readonly externalLink?: ExternalToolExternalLinkPayload | null;
        }
      | {
          readonly status: "failed" | "uncertain";
          readonly error: string;
        };
    bus: EventBus;
    onExternalLink?: (
      tx: DbExecutor,
      organizationId: string,
      appId: string,
      link: ExternalToolExternalLinkPayload,
    ) => Promise<string | null>;
  }): Promise<boolean>;
}

async function publishExecutionCompleted(
  bus: EventBus,
  tx: DbExecutor | undefined,
  params: {
    organizationId: string;
    executionId: string;
    appId: string;
    appSlug: string;
    toolName: string;
    status: "succeeded" | "failed" | "uncertain";
    externalLinkId: string | null;
  },
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      type: "workspace.external_tool.completed",
      aggregateId: params.executionId,
      organizationId: params.organizationId,
      actor: { kind: "service", id: REMOTE_PLUGINS_WORKER },
      occurredAt: new Date().toISOString(),
      payload: {
        executionId: params.executionId,
        appId: params.appId,
        appSlug: params.appSlug,
        toolName: params.toolName,
        canonicalName: canonicalExternalToolName(
          params.appSlug,
          params.toolName,
        ),
        status: params.status,
        externalLinkId: params.externalLinkId,
      },
    },
    tx ? { tx } : undefined,
  );
}

function createDrizzleWorkerStore(db: Db): ExternalToolWorkerStore {
  return {
    async claimNext({ organizationId, now, leaseDurationMs, bus }) {
      return db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["remote-plugins.external-tools.worker", organizationId])}, 0))`,
        );

        let recoveredOrFailed = false;

        // 1. Recover expired running leases -> mark uncertain (never auto-retry!).
        const expired = await tx
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, organizationId),
              eq(externalToolExecutions.status, "running"),
              lte(externalToolExecutions.leaseExpiresAt, now),
            ),
          )
          .for("update");

        for (const row of expired) {
          await tx
            .update(externalToolExecutions)
            .set({
              status: "uncertain",
              error:
                "External tool execution lease expired before an outcome was recorded; not retried automatically to avoid duplicate side effects.",
              leaseToken: null,
              leaseExpiresAt: null,
              completedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(externalToolExecutions.organizationId, organizationId),
                eq(externalToolExecutions.id, row.id),
              ),
            );
          await publishExecutionCompleted(bus, tx, {
            organizationId,
            executionId: row.id,
            appId: row.appId,
            appSlug: row.appSlug,
            toolName: row.toolName,
            status: "uncertain",
            externalLinkId: row.externalLinkId ?? null,
          });
          recoveredOrFailed = true;
        }

        // 2. Claim the oldest queued execution.
        for (;;) {
          const [row] = await tx
            .select()
            .from(externalToolExecutions)
            .where(
              and(
                eq(externalToolExecutions.organizationId, organizationId),
                eq(externalToolExecutions.status, "queued"),
              ),
            )
            .orderBy(
              asc(externalToolExecutions.createdAt),
              asc(externalToolExecutions.id),
            )
            .limit(1)
            .for("update", { skipLocked: true });

          if (!row) {
            return { recoveredOrFailed, claim: null };
          }

          const [app] = await tx
            .select()
            .from(externalApps)
            .where(
              and(
                eq(externalApps.organizationId, organizationId),
                eq(externalApps.id, row.appId),
              ),
            )
            .for("share");

          const failQueued = async (reason: string) => {
            await tx
              .update(externalToolExecutions)
              .set({
                status: "failed",
                error: reason,
                leaseToken: null,
                leaseExpiresAt: null,
                completedAt: now,
                updatedAt: now,
              })
              .where(
                and(
                  eq(externalToolExecutions.organizationId, organizationId),
                  eq(externalToolExecutions.id, row.id),
                ),
              );
            await publishExecutionCompleted(bus, tx, {
              organizationId,
              executionId: row.id,
              appId: row.appId,
              appSlug: row.appSlug,
              toolName: row.toolName,
              status: "failed",
              externalLinkId: null,
            });
            recoveredOrFailed = true;
          };

          if (!app || app.removedAt || app.state !== "enabled") {
            await failQueued(
              "External application was disabled or removed before execution",
            );
            continue;
          }

          const manifest = ExternalAppManifest.parse(app.manifest);
          if (!isIntegrationPackV2(manifest)) {
            await failQueued(
              "External application does not support v2 external tools",
            );
            continue;
          }

          const tool =
            descriptorsForApp(app).find((d) => d.toolName === row.toolName) ??
            null;
          if (!tool) {
            await failQueued(
              `External tool "${row.appSlug}.${row.toolName}" is no longer available or is denied`,
            );
            continue;
          }
          if (tool.requiresReconfirmation) {
            await failQueued(
              `External tool "${tool.canonicalName}" requires owner re-confirmation after schema drift`,
            );
            continue;
          }

          const leaseToken = randomUUID();
          const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
          const attempt = row.attempts + 1;

          await tx
            .update(externalToolExecutions)
            .set({
              status: "running",
              attempts: attempt,
              leaseToken,
              leaseExpiresAt,
              startedAt: row.startedAt ?? now,
              error: null,
              updatedAt: now,
            })
            .where(
              and(
                eq(externalToolExecutions.organizationId, organizationId),
                eq(externalToolExecutions.id, row.id),
              ),
            );

          return {
            recoveredOrFailed,
            claim: {
              id: row.id,
              organizationId,
              appId: app.id,
              appSlug: app.slug,
              toolName: tool.toolName,
              leaseToken,
              actor: Actor.parse(row.actor),
              input: (row.input ?? {}) as Record<string, unknown>,
              app,
              manifest,
              tool,
            },
          };
        }
      });
    },

    async recordOutcome({ claim, now, outcome, bus, onExternalLink }) {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, claim.organizationId),
              eq(externalToolExecutions.id, claim.id),
            ),
          )
          .for("update");

        if (
          !row ||
          row.status !== "running" ||
          row.leaseToken !== claim.leaseToken
        ) {
          return false;
        }

        if (outcome.status === "succeeded") {
          if (outcome.externalLink) {
            recordOutboundSuppression(
              claim.organizationId,
              claim.appId,
              outcome.externalLink.externalType,
              outcome.externalLink.externalId,
            );
          }
          let resolvedExternalLinkId = outcome.externalLinkId ?? null;
          if (
            !resolvedExternalLinkId &&
            outcome.externalLink &&
            onExternalLink
          ) {
            try {
              resolvedExternalLinkId = await tx.transaction((sp) =>
                onExternalLink(
                  sp,
                  claim.organizationId,
                  claim.appId,
                  outcome.externalLink!,
                ),
              );
            } catch {
              resolvedExternalLinkId = null;
            }
          }

          await tx
            .update(externalToolExecutions)
            .set({
              status: "succeeded",
              result: outcome.result ?? null,
              error: null,
              externalLinkId: resolvedExternalLinkId,
              leaseToken: null,
              leaseExpiresAt: null,
              completedAt: now,
              updatedAt: now,
            })
            .where(
              and(
                eq(externalToolExecutions.organizationId, claim.organizationId),
                eq(externalToolExecutions.id, claim.id),
              ),
            );

          await publishExecutionCompleted(bus, tx, {
            organizationId: claim.organizationId,
            executionId: claim.id,
            appId: claim.appId,
            appSlug: claim.appSlug,
            toolName: claim.toolName,
            status: "succeeded",
            externalLinkId: resolvedExternalLinkId,
          });
          return true;
        }

        await tx
          .update(externalToolExecutions)
          .set({
            status: outcome.status,
            error: outcome.error,
            leaseToken: null,
            leaseExpiresAt: null,
            completedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(externalToolExecutions.organizationId, claim.organizationId),
              eq(externalToolExecutions.id, claim.id),
            ),
          );

        await publishExecutionCompleted(bus, tx, {
          organizationId: claim.organizationId,
          executionId: claim.id,
          appId: claim.appId,
          appSlug: claim.appSlug,
          toolName: claim.toolName,
          status: outcome.status,
          externalLinkId: null,
        });
        return true;
      });
    },
  };
}

export interface ExternalToolWorkerOptions {
  readonly db?: Db;
  readonly bus: EventBus;
  readonly organizationId: string;
  readonly executor?: ExternalToolExecutor;
  readonly encryptionKey?: string;
  readonly leaseDurationMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: () => Date;
  readonly onExternalLink?: (
    tx: DbExecutor,
    organizationId: string,
    appId: string,
    link: ExternalToolExternalLinkPayload,
  ) => Promise<string | null>;
  /** Optional store override for deterministic DB-free unit tests. */
  readonly workerStore?: ExternalToolWorkerStore;
}

/**
 * Executes at most one two-phase external tool write execution step (ADR 0070 + ADR 0072):
 * 1. Short tx: expire stale `running` leases to `uncertain` (never auto-retry),
 *    then claim one `queued` row.
 * 2. Outside any Postgres tx: invoke the configured `ExternalToolExecutor`.
 * 3. Short tx: scrub secrets, persist `succeeded` / `failed` / `uncertain`,
 *    and publish `workspace.external_tool.completed` onto the `EventBus`.
 *
 * Returns `true` if any work (recovery, validation failure, or execution) was performed.
 */
export async function runExternalToolWorkerStep(
  options: ExternalToolWorkerOptions,
): Promise<boolean> {
  if (options.signal?.aborted) return false;

  const store =
    options.workerStore ??
    (options.db ? createDrizzleWorkerStore(options.db) : undefined);
  if (!store) {
    throw new Error("runExternalToolWorkerStep requires either db or workerStore");
  }

  const executor = options.executor ?? defaultExternalToolExecutor;
  const leaseDurationMs =
    options.leaseDurationMs ?? DEFAULT_EXTERNAL_TOOL_LEASE_MS;
  const nowFn = options.now ?? (() => new Date());

  // Phase 1: short tx to recover expired leases and claim one queued row.
  const { recoveredOrFailed, claim } = await store.claimNext({
    organizationId: options.organizationId,
    now: nowFn(),
    leaseDurationMs,
    bus: options.bus,
  });

  if (!claim) {
    return recoveredOrFailed;
  }

  // Phase 2: execute outside ANY Postgres transaction.
  let secrets: Record<string, string> = {};
  let allSecretValues: string[] = [];
  let outcome: ExternalToolExecutionOutcome;

  try {
    const opened = openAppSecretsForExecution(claim.app, options.encryptionKey);
    secrets = opened.secrets;
    allSecretValues = opened.allSecretValues;

    if (options.signal?.aborted) {
      outcome = {
        outcome: "failed",
        error: "External tool execution aborted before dispatch",
      };
    } else {
      const execCtx = buildExecutionContext({
        row: claim.app,
        manifest: claim.manifest,
        tool: claim.tool,
        secrets,
        input: claim.input,
        actor: claim.actor,
        executionId: claim.id,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      outcome = await executor.execute(execCtx);
    }
  } catch (error) {
    // Ambiguous/transport/timeout errors MUST become `uncertain` (never auto-retried).
    const rawMessage =
      error instanceof Error
        ? error.message
        : "External tool execution threw an ambiguous error";
    outcome = {
      outcome: "uncertain",
      error: rawMessage,
    };
  }

  // Phase 3: short tx to persist scrubbed outcome and publish completion event.
  const finishedAt = nowFn();
  const onExternalLink =
    options.onExternalLink ??
    (async (
      tx: DbExecutor,
      organizationId: string,
      appId: string,
      link: ExternalToolExternalLinkPayload,
    ): Promise<string | null> => {
      const saved = await upsertWorkspaceExternalLinkInTx(tx, organizationId, {
        module: link.module,
        recordType: link.recordType,
        recordId: link.recordId,
        externalAppId: appId,
        externalAppSlug: claim.appSlug,
        externalType: link.externalType,
        externalId: link.externalId,
        title: link.title,
        status: link.status ?? null,
        badgeTone: link.badgeTone ?? "neutral",
        deepLinkUrl: link.deepLinkUrl ?? null,
        metadata: link.metadata ?? {},
      });
      return saved.id;
    });

  if (outcome.outcome === "succeeded") {
    const scrubbedResult = scrubSecretsFromValue(
      outcome.result,
      allSecretValues,
    );
    await store.recordOutcome({
      claim,
      now: finishedAt,
      outcome: {
        status: "succeeded",
        result: scrubbedResult,
        externalLinkId: outcome.externalLinkId ?? null,
        externalLink: outcome.externalLink ?? null,
      },
      bus: options.bus,
      onExternalLink,
    });
  } else {
    const scrubbedError = scrubSecrets(outcome.error, allSecretValues).slice(
      0,
      2000,
    );
    await store.recordOutcome({
      claim,
      now: finishedAt,
      outcome: {
        status: outcome.outcome,
        error: scrubbedError,
      },
      bus: options.bus,
      onExternalLink,
    });
  }

  return true;
}
