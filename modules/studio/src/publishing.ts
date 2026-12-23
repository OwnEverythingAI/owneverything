import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, ne } from "drizzle-orm";
import {
  BatchSupersedeStudioPublications,
  BatchSupersedeStudioPublicationsResult,
  CancelStudioPublication,
  CreateStudioPublisherConnection,
  DisconnectStudioPublisherConnection,
  DiscoverStudioDestinations,
  DiscoverStudioDestinationsResult,
  GetStudioPublication,
  GetStudioPublisherConnection,
  ListStudioDestinations,
  ListStudioDestinationsResult,
  ListStudioPublications,
  ListStudioPublicationsResult,
  ListStudioPublisherConnections,
  ListStudioPublisherConnectionsResult,
  ObjectStoragePort,
  PrepareStudioPublication,
  QueueStudioPublication,
  ResolveUncertainStudioPublication,
  StudioDestinationRecord,
  StudioPlatformOptions,
  StudioPublicationAssetSnapshot,
  StudioPublicationPayloadSnapshot,
  StudioPublicationRecord,
  StudioPublisherConnectionRecord,
  UpdateStudioDestination,
  UpdateStudioPublisherConnection,
  studioPublisherPortFor,
  type ApprovalRenderedPreview,
  type ApprovalSummary,
  type StudioDiscoveredDestination,
  type StudioPublicationReceiptEntry,
  type StudioPublicationStatus,
  type StudioPublisherAdapter,
  type StudioPublisherReconcileResult,
} from "@owneverything/contracts";
import {
  ActionError,
  isValidIanaTimeZone,
  scrubSecrets,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
  type PortRegistry,
  type PrepareOutsideTxContext,
} from "@owneverything/core";
import {
  openStudioConnectionCredentials,
  resolveStudioEncryptionKey,
  sealStudioConnectionCredentials,
} from "./credentials.ts";
import { validateWebhookEndpointUrl } from "./publishers/webhook.ts";
import {
  studioAssets,
  studioDestinations,
  studioDraftAssets,
  studioDrafts,
  studioPublicationAssets,
  studioPublicationAttempts,
  studioPublications,
  studioPublisherConnections,
} from "./schema.ts";
import {
  readStudioAppConfig,
  requireStudioHumanOwner,
  requireStudioPublisherCaller,
  requireStudioReader,
  requireStudioWriter,
  toStudioDestinationRecord,
  toStudioPublicationRecord,
  toStudioPublisherConnectionRecord,
} from "./shared.ts";

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .filter((k) => obj[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(",")}}`;
}

export function computePublicationContentFingerprint(input: {
  destinationId: string;
  pinnedExternalAccountId: string | null;
  pinnedExternalChannelId: string;
  authorizationGeneration: number;
  schedulingMode: string;
  scheduledFor: string | null;
  timeZone: string;
  payloadSnapshot: StudioPublicationPayloadSnapshot;
}): string {
  return createHash("sha256")
    .update(canonicalJson(input), "utf8")
    .digest("hex");
}

function appendReceipt(
  existing: readonly StudioPublicationReceiptEntry[],
  entry: StudioPublicationReceiptEntry,
): StudioPublicationReceiptEntry[] {
  const sanitized: StudioPublicationReceiptEntry = {
    ...entry,
    ...(entry.detail ? { detail: scrubSecrets(entry.detail).slice(0, 500) } : {}),
  };
  return [...existing, sanitized].slice(-50);
}

async function assertPrepareHumanOwner(
  prepCtx: PrepareOutsideTxContext,
): Promise<void> {
  if (
    prepCtx.actor.kind !== "user" ||
    prepCtx.actor.personalAi ||
    prepCtx.actor.automation
  ) {
    throw new ActionError(
      "FORBIDDEN",
      "Only a live workspace owner may perform external publisher discovery",
    );
  }
  const role = await workspaceRole(
    prepCtx.db,
    prepCtx.organizationId,
    prepCtx.actor.id,
  );
  if (role !== "owner") {
    throw new ActionError("FORBIDDEN", "A workspace owner is required");
  }
}

async function assertPrepareHumanPublisher(
  prepCtx: PrepareOutsideTxContext,
): Promise<void> {
  if (
    prepCtx.actor.kind !== "user" ||
    prepCtx.actor.personalAi ||
    prepCtx.actor.automation
  ) {
    throw new ActionError(
      "FORBIDDEN",
      "Only a live workspace owner or editor may resolve uncertain publications",
    );
  }
  const role = await workspaceRole(
    prepCtx.db,
    prepCtx.organizationId,
    prepCtx.actor.id,
  );
  if (!role || role === "viewer") {
    throw new ActionError("FORBIDDEN", "An owner or editor is required");
  }
}

export function registerStudioPublishingActions(params: {
  actions: ActionRegistry;
  bus: EventBus;
  ports: PortRegistry;
  encryptionKey?: string | undefined;
}): void {
  const { actions, bus, ports, encryptionKey } = params;

  function requireAdapter(provider: StudioPublisherAdapter["provider"]) {
    const adapter = ports.get(studioPublisherPortFor(provider));
    if (!adapter) {
      throw new ActionError(
        "INVALID_INPUT",
        `Studio publisher adapter for "${provider}" is not registered on this host`,
      );
    }
    return adapter;
  }

  function validateProviderBaseUrl(
    provider: StudioPublisherAdapter["provider"],
    baseUrl: string | null | undefined,
  ): string | null {
    if (provider === "webhook") {
      if (!baseUrl || !baseUrl.trim()) {
        throw new ActionError(
          "INVALID_INPUT",
          "Webhook publisher connection requires a baseUrl",
        );
      }
      try {
        return validateWebhookEndpointUrl(baseUrl.trim()).toString().replace(/\/+$/, "");
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          err instanceof Error ? err.message : "Invalid webhook baseUrl",
        );
      }
    }
    if (!baseUrl || !baseUrl.trim()) return null;
    try {
      return validateWebhookEndpointUrl(baseUrl.trim()).toString().replace(/\/+$/, "");
    } catch (err) {
      throw new ActionError(
        "INVALID_INPUT",
        err instanceof Error ? err.message : "Invalid connection baseUrl",
      );
    }
  }

  // -------------------------------------------------------------------------
  // Publisher Connections (owner-only, never agent/PersonalAI/automation)
  // -------------------------------------------------------------------------

  actions.register("studio", {
    name: "studio.connection.create",
    description:
      "Create an owner-managed Studio publisher connection with AES-256-GCM sealed credentials.",
    permission: "studio:manage",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: CreateStudioPublisherConnection,
    output: StudioPublisherConnectionRecord,
    touches: (_input, output) => [
      { module: "studio", type: "connection", id: output.id },
    ],
    authorize: requireStudioHumanOwner,
    validate: (input) => {
      if (Object.keys(input.credentials).length === 0) {
        throw new ActionError(
          "INVALID_INPUT",
          "At least one credential field is required",
        );
      }
      validateProviderBaseUrl(input.provider, input.baseUrl);
    },
    handler: async (input, ctx) => {
      const adapter = requireAdapter(input.provider);
      const normalizedBaseUrl = validateProviderBaseUrl(
        input.provider,
        input.baseUrl,
      );
      const key = resolveStudioEncryptionKey(encryptionKey);
      const id = randomUUID();
      const now = new Date();
      const sealed = sealStudioConnectionCredentials(input.credentials, key, {
        organizationId: ctx.organizationId,
        connectionId: id,
        secretVersion: 1,
      });

      const [row] = await ctx.tx
        .insert(studioPublisherConnections)
        .values({
          organizationId: ctx.organizationId,
          id,
          provider: input.provider,
          providerMode: input.providerMode ?? adapter.defaultProviderMode,
          authMode: input.authMode ?? adapter.defaultAuthMode,
          label: input.label,
          status: "active",
          baseUrl: normalizedBaseUrl,
          credentialsEncrypted: sealed,
          secretVersion: 1,
          authorizationGeneration: 1,
          externalAccountId: input.externalAccountId ?? null,
          metadataJson: input.metadata ?? {},
          version: 1,
          createdBy: ctx.actor.id,
          updatedBy: ctx.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const record = toStudioPublisherConnectionRecord(row!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.connection.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            provider: record.provider,
            status: record.status,
            authorizationGeneration: record.authorizationGeneration,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.connection.update",
    description:
      "Update a Studio publisher connection. Routine token refreshes bump secretVersion only; credential rotations, baseUrl changes, or account changes bump authorizationGeneration.",
    permission: "studio:manage",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: UpdateStudioPublisherConnection,
    output: StudioPublisherConnectionRecord,
    touches: (_input, output) => [
      { module: "studio", type: "connection", id: output.id },
    ],
    authorize: requireStudioHumanOwner,
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, input.id),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio publisher connection not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection changed; reload before saving",
        );
      }

      const nextBaseUrl =
        input.baseUrl !== undefined
          ? validateProviderBaseUrl(current.provider, input.baseUrl)
          : current.baseUrl;
      const nextExternalAccountId =
        input.externalAccountId !== undefined
          ? input.externalAccountId
          : current.externalAccountId;

      let nextSecretVersion = current.secretVersion;
      let nextEncrypted = current.credentialsEncrypted;
      let bumpAuthGeneration = false;

      if (nextBaseUrl !== current.baseUrl) {
        bumpAuthGeneration = true;
      }
      if (nextExternalAccountId !== current.externalAccountId) {
        bumpAuthGeneration = true;
      }
      if (input.status === "revoked" || input.status === "disconnected") {
        bumpAuthGeneration = true;
      }

      if (input.credentials !== undefined) {
        if (Object.keys(input.credentials).length === 0) {
          throw new ActionError(
            "INVALID_INPUT",
            "credentials must contain at least one field when provided",
          );
        }
        const key = resolveStudioEncryptionKey(encryptionKey);
        nextSecretVersion = current.secretVersion + 1;
        nextEncrypted = sealStudioConnectionCredentials(input.credentials, key, {
          organizationId: ctx.organizationId,
          connectionId: current.id,
          secretVersion: nextSecretVersion,
        });
        if (input.credentialUpdateKind !== "token_refresh") {
          bumpAuthGeneration = true;
        }
      }

      const nextAuthGen = bumpAuthGeneration
        ? current.authorizationGeneration + 1
        : current.authorizationGeneration;

      const now = new Date();
      const [updated] = await ctx.tx
        .update(studioPublisherConnections)
        .set({
          label: input.label ?? current.label,
          status: input.status ?? current.status,
          baseUrl: nextBaseUrl,
          externalAccountId: nextExternalAccountId,
          credentialsEncrypted: nextEncrypted,
          secretVersion: nextSecretVersion,
          authorizationGeneration: nextAuthGen,
          metadataJson: input.metadata ?? current.metadataJson,
          version: current.version + 1,
          updatedBy: ctx.actor.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, current.id),
            eq(studioPublisherConnections.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection changed; reload before saving",
        );
      }

      const record = toStudioPublisherConnectionRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.connection.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            provider: record.provider,
            status: record.status,
            authorizationGeneration: record.authorizationGeneration,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.connection.disconnect",
    description:
      "Disconnect a Studio publisher connection, increment authorizationGeneration, and disable its destinations.",
    permission: "studio:manage",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: DisconnectStudioPublisherConnection,
    output: StudioPublisherConnectionRecord,
    touches: (_input, output) => [
      { module: "studio", type: "connection", id: output.id },
    ],
    authorize: requireStudioHumanOwner,
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, input.id),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio publisher connection not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection changed; reload before disconnecting",
        );
      }

      const now = new Date();
      const [updated] = await ctx.tx
        .update(studioPublisherConnections)
        .set({
          status: "disconnected",
          authorizationGeneration: current.authorizationGeneration + 1,
          version: current.version + 1,
          updatedBy: ctx.actor.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, current.id),
            eq(studioPublisherConnections.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection changed; reload before disconnecting",
        );
      }

      await ctx.tx
        .update(studioDestinations)
        .set({ enabled: false, status: "archived", updatedAt: now })
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.connectionId, current.id),
          ),
        );

      const record = toStudioPublisherConnectionRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.connection.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            provider: record.provider,
            status: record.status,
            authorizationGeneration: record.authorizationGeneration,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.connection.get",
    description: "Get a Studio publisher connection summary (never exposes sealed credentials).",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: GetStudioPublisherConnection,
    output: StudioPublisherConnectionRecord,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, input.id),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Studio publisher connection not found");
      }
      return toStudioPublisherConnectionRecord(row);
    },
  });

  actions.register("studio", {
    name: "studio.connection.list",
    description: "List Studio publisher connections (never exposes sealed credentials).",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: ListStudioPublisherConnections,
    output: ListStudioPublisherConnectionsResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            input.provider
              ? eq(studioPublisherConnections.provider, input.provider)
              : undefined,
            input.status
              ? eq(studioPublisherConnections.status, input.status)
              : undefined,
            input.after
              ? gt(studioPublisherConnections.id, input.after)
              : undefined,
          ),
        )
        .orderBy(asc(studioPublisherConnections.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(toStudioPublisherConnectionRecord),
        nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });

  actions.register("studio", {
    name: "studio.connection.discoverDestinations",
    description:
      "Discover publishable channels/destinations for an active Studio publisher connection. New destinations default to dryRunOnly: true.",
    permission: "studio:manage",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: DiscoverStudioDestinations,
    output: DiscoverStudioDestinationsResult,
    touches: (input) => [
      { module: "studio", type: "connection", id: input.connectionId },
    ],
    authorize: requireStudioHumanOwner,
    prepareOutsideTx: async (input, prepCtx) => {
      // Security gate: check live owner standing BEFORE decrypting secrets or making outbound HTTP calls.
      await assertPrepareHumanOwner(prepCtx);
      const [conn] = await prepCtx.db
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, prepCtx.organizationId),
            eq(studioPublisherConnections.id, input.connectionId),
          ),
        )
        .limit(1);
      if (!conn) {
        throw new ActionError("NOT_FOUND", "Studio publisher connection not found");
      }
      if (conn.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          `Studio publisher connection is ${conn.status} and cannot discover destinations`,
        );
      }
      const adapter = requireAdapter(conn.provider);
      const key = resolveStudioEncryptionKey(encryptionKey);
      const credentials = openStudioConnectionCredentials(
        conn.credentialsEncrypted,
        key,
        {
          organizationId: prepCtx.organizationId,
          connectionId: conn.id,
          secretVersion: conn.secretVersion,
        },
      );
      let discovered: readonly StudioDiscoveredDestination[];
      try {
        discovered = await adapter.discoverDestinations({
          baseUrl: conn.baseUrl,
          externalAccountId: conn.externalAccountId,
          credentials,
          metadata: (conn.metadataJson ?? {}) as Record<string, unknown>,
        });
      } catch (err) {
        throw new ActionError(
          "INVALID_INPUT",
          scrubSecrets(
            err instanceof Error ? err.message : "Destination discovery failed",
            Object.values(credentials),
          ).slice(0, 400),
        );
      }
      return {
        connectionId: conn.id,
        provider: conn.provider,
        discovered,
      };
    },
    handler: async (input, ctx) => {
      const prep = ctx.prepared as
        | {
            connectionId: string;
            provider: StudioPublisherAdapter["provider"];
            discovered: readonly StudioDiscoveredDestination[];
          }
        | undefined;
      if (!prep || prep.connectionId !== input.connectionId) {
        throw new ActionError("CONFLICT", "Discovery preparation missing");
      }

      const [conn] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, input.connectionId),
          ),
        )
        .for("update");
      if (!conn || conn.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection is no longer active",
        );
      }

      const now = new Date();
      const saved: StudioDestinationRecord[] = [];
      for (const item of prep.discovered) {
        const [existing] = await ctx.tx
          .select()
          .from(studioDestinations)
          .where(
            and(
              eq(studioDestinations.organizationId, ctx.organizationId),
              eq(studioDestinations.connectionId, conn.id),
              eq(studioDestinations.targetPlatform, item.targetPlatform),
              eq(studioDestinations.externalChannelId, item.externalChannelId),
            ),
          )
          .for("update");

        let row: typeof studioDestinations.$inferSelect;
        if (existing) {
          const [updated] = await ctx.tx
            .update(studioDestinations)
            .set({
              canonicalPlatformAccountId: item.canonicalPlatformAccountId,
              identityConfidence: item.identityConfidence,
              handle: item.handle,
              displayName: item.displayName,
              avatarUrl: item.avatarUrl,
              capabilitiesJson: item.capabilities,
              status: "active",
              version: existing.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioDestinations.organizationId, ctx.organizationId),
                eq(studioDestinations.id, existing.id),
              ),
            )
            .returning();
          row = updated!;
        } else {
          const id = randomUUID();
          const [inserted] = await ctx.tx
            .insert(studioDestinations)
            .values({
              organizationId: ctx.organizationId,
              id,
              connectionId: conn.id,
              provider: conn.provider,
              targetPlatform: item.targetPlatform,
              externalChannelId: item.externalChannelId,
              canonicalPlatformAccountId: item.canonicalPlatformAccountId,
              identityConfidence: item.identityConfidence,
              handle: item.handle,
              displayName: item.displayName,
              avatarUrl: item.avatarUrl,
              capabilitiesJson: item.capabilities,
              enabled: true,
              dryRunOnly: true, // Safety default: owners explicitly promote to live!
              status: "active",
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          row = inserted!;
        }

        const rec = toStudioDestinationRecord(row);
        saved.push(rec);
        await bus.publish(
          {
            id: randomUUID(),
            type: "studio.destination.changed",
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            aggregateId: rec.id,
            occurredAt: now.toISOString(),
            payload: {
              id: rec.id,
              connectionId: rec.connectionId,
              targetPlatform: rec.targetPlatform,
              enabled: rec.enabled,
              dryRunOnly: rec.dryRunOnly,
              status: rec.status,
              version: rec.version,
            },
          },
          { tx: ctx.tx },
        );
      }

      return {
        connectionId: conn.id,
        discovered: saved.length,
        destinations: saved,
      };
    },
  });

  // -------------------------------------------------------------------------
  // Destinations
  // -------------------------------------------------------------------------

  actions.register("studio", {
    name: "studio.destination.list",
    description: "List discovered Studio publishing destinations.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: ListStudioDestinations,
    output: ListStudioDestinationsResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            input.connectionId
              ? eq(studioDestinations.connectionId, input.connectionId)
              : undefined,
            input.provider
              ? eq(studioDestinations.provider, input.provider)
              : undefined,
            input.targetPlatform
              ? eq(studioDestinations.targetPlatform, input.targetPlatform)
              : undefined,
            input.enabledOnly ? eq(studioDestinations.enabled, true) : undefined,
            input.after ? gt(studioDestinations.id, input.after) : undefined,
          ),
        )
        .orderBy(asc(studioDestinations.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(toStudioDestinationRecord),
        nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });

  actions.register("studio", {
    name: "studio.destination.update",
    description:
      "Update a Studio destination (owner-only toggle for enabled and dryRunOnly live promotion).",
    permission: "studio:manage",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: UpdateStudioDestination,
    output: StudioDestinationRecord,
    touches: (_input, output) => [
      { module: "studio", type: "destination", id: output.id },
    ],
    authorize: requireStudioHumanOwner,
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, input.id),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio destination not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio destination changed; reload before saving",
        );
      }

      const now = new Date();
      const [updated] = await ctx.tx
        .update(studioDestinations)
        .set({
          displayName: input.displayName ?? current.displayName,
          enabled: input.enabled ?? current.enabled,
          dryRunOnly: input.dryRunOnly ?? current.dryRunOnly,
          status: input.status ?? current.status,
          version: current.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, current.id),
            eq(studioDestinations.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio destination changed; reload before saving",
        );
      }

      const record = toStudioDestinationRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.destination.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            connectionId: record.connectionId,
            targetPlatform: record.targetPlatform,
            enabled: record.enabled,
            dryRunOnly: record.dryRunOnly,
            status: record.status,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  // -------------------------------------------------------------------------
  // Publications: Prepare -> Queue (ADR 0095 Approval Gate) -> Cancel / Supersede / Resolve
  // -------------------------------------------------------------------------

  actions.register("studio", {
    name: "studio.publication.prepare",
    description:
      "Freeze an immutable publication snapshot (copy, attached finalized assets, destination, and authorizationGeneration) and run adapter preflight.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: PrepareStudioPublication,
    output: StudioPublicationRecord,
    touches: (_input, output) => [
      { module: "studio", type: "publication", id: output.id },
      { module: "studio", type: "draft", id: output.draftId },
      { module: "studio", type: "destination", id: output.destinationId },
    ],
    authorize: requireStudioWriter,
    validate: (input) => {
      if (input.timeZone !== undefined && !isValidIanaTimeZone(input.timeZone)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Invalid IANA time zone: ${input.timeZone}`,
        );
      }
    },
    handler: async (input, ctx) => {
      if (input.externalKey) {
        const [existingByKey] = await ctx.tx
          .select()
          .from(studioPublications)
          .where(
            and(
              eq(studioPublications.organizationId, ctx.organizationId),
              eq(studioPublications.externalKey, input.externalKey),
            ),
          )
          .limit(1);
        if (existingByKey) {
          return toStudioPublicationRecord(existingByKey);
        }
      }

      const [draft] = await ctx.tx
        .select()
        .from(studioDrafts)
        .where(
          and(
            eq(studioDrafts.organizationId, ctx.organizationId),
            eq(studioDrafts.id, input.draftId),
          ),
        )
        .limit(1);
      if (!draft) {
        throw new ActionError("NOT_FOUND", "Studio draft not found");
      }
      if (draft.status === "archived") {
        throw new ActionError(
          "CONFLICT",
          "Archived drafts cannot be prepared for publication",
        );
      }

      const [dest] = await ctx.tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, input.destinationId),
          ),
        )
        .limit(1);
      if (!dest) {
        throw new ActionError("NOT_FOUND", "Studio destination not found");
      }
      if (!dest.enabled || dest.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          `Studio destination "${dest.displayName}" is disabled or inactive`,
        );
      }

      const [conn] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, dest.connectionId),
          ),
        )
        .limit(1);
      if (!conn || conn.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          "Publisher connection for this destination is not active",
        );
      }

      const adapter = requireAdapter(conn.provider);
      const destRecord = toStudioDestinationRecord(dest);

      const attachedRows = await ctx.tx
        .select({
          link: studioDraftAssets,
          asset: studioAssets,
        })
        .from(studioDraftAssets)
        .innerJoin(
          studioAssets,
          and(
            eq(studioAssets.organizationId, studioDraftAssets.organizationId),
            eq(studioAssets.id, studioDraftAssets.assetId),
          ),
        )
        .where(
          and(
            eq(studioDraftAssets.organizationId, ctx.organizationId),
            eq(studioDraftAssets.draftId, draft.id),
          ),
        )
        .orderBy(asc(studioDraftAssets.sortOrder), asc(studioDraftAssets.createdAt));

      const assetSnapshots: StudioPublicationAssetSnapshot[] = [];
      for (const row of attachedRows) {
        if (row.asset.status !== "ready") {
          throw new ActionError(
            "CONFLICT",
            `Attached asset "${row.asset.filename}" is ${row.asset.status} and cannot be published`,
          );
        }
        assetSnapshots.push({
          assetId: row.asset.id,
          role: row.link.role,
          sortOrder: row.link.sortOrder,
          altText: row.link.altText,
          kind: row.asset.kind,
          filename: row.asset.filename,
          mimeType: row.asset.mimeType,
          byteSize: Number(row.asset.byteSize),
          sha256: row.asset.sha256,
          storageKey: row.asset.storageKey,
          storageVersionId: row.asset.storageVersionId,
          etag: row.asset.etag,
          width: row.asset.width,
          height: row.asset.height,
          durationMs: row.asset.durationMs,
        });
      }

      const appConfig = await readStudioAppConfig(ctx.tx, ctx.organizationId);
      const timeZone =
        input.timeZone ?? draft.timeZone ?? appConfig.defaultTimeZone ?? "UTC";
      if (!isValidIanaTimeZone(timeZone)) {
        throw new ActionError("INVALID_INPUT", `Invalid IANA time zone: ${timeZone}`);
      }

      const scheduledForDate =
        input.schedulingMode === "publish_now"
          ? null
          : input.scheduledFor
            ? new Date(input.scheduledFor)
            : null;
      const scheduledForIso = scheduledForDate
        ? scheduledForDate.toISOString()
        : null;

      const payloadSnapshot: StudioPublicationPayloadSnapshot =
        StudioPublicationPayloadSnapshot.parse({
          draftId: draft.id,
          draftVersion: draft.version,
          title: draft.title,
          channel: draft.channel,
          format: draft.format,
          bodyText: draft.bodyText,
          bodyJson: draft.bodyJson ?? { sections: [], hashtags: [] },
          utmUrl: draft.utmUrl,
          assets: assetSnapshots,
          platformOptions: StudioPlatformOptions.parse(
            input.platformOptions ?? {},
          ),
        });

      const storage = ports.get(ObjectStoragePort);
      const preflight = adapter.preflight({
        destination: destRecord,
        schedulingMode: input.schedulingMode,
        scheduledFor: scheduledForIso,
        payload: payloadSnapshot,
        storageCapabilities: storage?.capabilities ?? null,
      });
      if (!preflight.ok) {
        throw new ActionError(
          "INVALID_INPUT",
          `Publication preflight failed: ${preflight.errors.join("; ")}`,
        );
      }

      const warnings = [...preflight.warnings];
      if (dest.dryRunOnly) {
        warnings.push(
          "Destination is in dry-run mode: approving and running this publication will validate everything without calling external APIs.",
        );
      }

      // Duplicate destination warning when multiple routes target the same canonical platform account.
      if (dest.canonicalPlatformAccountId) {
        const siblingDests = await ctx.tx
          .select({ id: studioDestinations.id, displayName: studioDestinations.displayName })
          .from(studioDestinations)
          .where(
            and(
              eq(studioDestinations.organizationId, ctx.organizationId),
              eq(studioDestinations.targetPlatform, dest.targetPlatform),
              eq(
                studioDestinations.canonicalPlatformAccountId,
                dest.canonicalPlatformAccountId,
              ),
              ne(studioDestinations.id, dest.id),
            ),
          );
        if (siblingDests.length > 0) {
          const siblingIds = siblingDests.map((s) => s.id);
          const duplicatePubs = await ctx.tx
            .select({ id: studioPublications.id })
            .from(studioPublications)
            .where(
              and(
                eq(studioPublications.organizationId, ctx.organizationId),
                eq(studioPublications.draftId, draft.id),
                inArray(studioPublications.destinationId, siblingIds),
                inArray(studioPublications.status, [
                  "prepared",
                  "pending_approval",
                  "queued",
                  "scheduled",
                  "dispatching",
                  "processing",
                  "published",
                ]),
              ),
            )
            .limit(1);
          if (duplicatePubs.length > 0) {
            warnings.push(
              `Duplicate destination warning: this draft already targets the same canonical ${dest.targetPlatform} account via another connection.`,
            );
          }
        }
      }

      const contentFingerprint = computePublicationContentFingerprint({
        destinationId: dest.id,
        pinnedExternalAccountId: conn.externalAccountId,
        pinnedExternalChannelId: dest.externalChannelId,
        authorizationGeneration: conn.authorizationGeneration,
        schedulingMode: input.schedulingMode,
        scheduledFor: scheduledForIso,
        timeZone,
        payloadSnapshot,
      });

      const id = randomUUID();
      const now = new Date();
      const [inserted] = await ctx.tx
        .insert(studioPublications)
        .values({
          organizationId: ctx.organizationId,
          id,
          batchId: input.batchId ?? null,
          externalKey: input.externalKey ?? null,
          batchTag: input.batchTag ?? draft.batchTag ?? null,
          draftId: draft.id,
          destinationId: dest.id,
          connectionId: conn.id,
          authorizationGeneration: conn.authorizationGeneration,
          pinnedExternalAccountId: conn.externalAccountId,
          pinnedExternalChannelId: dest.externalChannelId,
          schedulingMode: input.schedulingMode,
          scheduledFor: scheduledForDate,
          timeZone,
          payloadSnapshotJson: payloadSnapshot,
          contentFingerprint,
          executionAuthorizationId: null,
          status: "prepared",
          attemptCount: 0,
          nextAttemptAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          externalPostId: null,
          externalPostUrl: null,
          receiptsJson: [
            {
              at: now.toISOString(),
              event: "prepared",
              detail: `Frozen snapshot v${draft.version} with ${assetSnapshots.length} asset(s)`,
            },
          ],
          warningsJson: warnings,
          publishedAt: null,
          lastErrorCode: null,
          lastErrorSummary: null,
          version: 1,
          createdBy: ctx.actor.id,
          approvedBy: null,
          updatedBy: ctx.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const uniqueAssetIds = [...new Set(assetSnapshots.map((a) => a.assetId))];
      if (uniqueAssetIds.length > 0) {
        await ctx.tx
          .insert(studioPublicationAssets)
          .values(
            uniqueAssetIds.map((assetId) => ({
              organizationId: ctx.organizationId,
              publicationId: id,
              assetId,
            })),
          )
          .onConflictDoNothing();
      }

      const record = toStudioPublicationRecord(inserted!);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.publication.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            draftId: record.draftId,
            destinationId: record.destinationId,
            status: record.status,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.publication.queue",
    description:
      "Approval-gated external publish action (ADR 0095 / ADR 0103). Enqueues an immutable prepared publication for studio.publish.worker.",
    permission: "studio:publish",
    mutation: true,
    riskTier: "external_effect",
    externalSend: true,
    agentInvocable: true,
    personalAiCallable: true,
    alwaysRequireAgentApproval: true,
    allowPolicyGrant: false,
    editableApprovalFields: [],
    hasCircuitBreaker: true,
    input: QueueStudioPublication,
    output: StudioPublicationRecord,
    touches: (_input, output) => [
      { module: "studio", type: "publication", id: output.id },
      { module: "studio", type: "draft", id: output.draftId },
      { module: "studio", type: "destination", id: output.destinationId },
    ],
    authorize: requireStudioPublisherCaller,
    approvalPolicyFacts: async (input, ctx) => {
      const [row] = await ctx.tx
        .select({
          pub: studioPublications,
          dest: studioDestinations,
        })
        .from(studioPublications)
        .innerJoin(
          studioDestinations,
          and(
            eq(studioDestinations.organizationId, studioPublications.organizationId),
            eq(studioDestinations.id, studioPublications.destinationId),
          ),
        )
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.publicationId),
          ),
        )
        .limit(1);
      if (!row) {
        return { publicationId: input.publicationId };
      }
      const snapshot = row.pub.payloadSnapshotJson;
      return {
        targetRecordRef: {
          module: "studio",
          type: "publication",
          id: row.pub.id,
        },
        publicationId: row.pub.id,
        destinationId: row.pub.destinationId,
        provider: row.dest.provider,
        targetPlatform: row.dest.targetPlatform,
        dryRunOnly: row.dest.dryRunOnly,
        schedulingMode: row.pub.schedulingMode,
        scheduledFor: row.pub.scheduledFor?.toISOString() ?? null,
        contentFingerprint: row.pub.contentFingerprint,
        authorizationGeneration: row.pub.authorizationGeneration,
        assetCount: snapshot.assets.length,
        hasVideo: snapshot.assets.some((a) => a.kind === "video"),
        batchTag: row.pub.batchTag,
      };
    },
    approvalSummary: async (input, ctx): Promise<ApprovalSummary | null> => {
      const [row] = await ctx.tx
        .select({
          pub: studioPublications,
          dest: studioDestinations,
          conn: studioPublisherConnections,
        })
        .from(studioPublications)
        .innerJoin(
          studioDestinations,
          and(
            eq(studioDestinations.organizationId, studioPublications.organizationId),
            eq(studioDestinations.id, studioPublications.destinationId),
          ),
        )
        .innerJoin(
          studioPublisherConnections,
          and(
            eq(
              studioPublisherConnections.organizationId,
              studioPublications.organizationId,
            ),
            eq(studioPublisherConnections.id, studioPublications.connectionId),
          ),
        )
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.publicationId),
          ),
        )
        .limit(1);

      if (!row) {
        return {
          record: {
            module: "studio",
            type: "publication",
            id: input.publicationId,
          },
          fields: [{ label: "Publication ID", value: input.publicationId }],
          excerpt: null,
          excerptCut: false,
          warning: "Approving will fail: Studio publication was not found.",
        };
      }

      const { pub, dest, conn } = row;
      const snapshot = pub.payloadSnapshotJson;
      const warnings: string[] = [...(pub.warningsJson ?? [])];
      if (pub.status !== "prepared") {
        warnings.unshift(
          `Approving will fail: publication is already ${pub.status}.`,
        );
      } else if (pub.version !== input.expectedVersion) {
        warnings.unshift(
          "Approving will fail: publication version changed since approval was requested.",
        );
      } else if (conn.status !== "active") {
        warnings.unshift(
          `Approving will fail: publisher connection is ${conn.status}.`,
        );
      } else if (conn.authorizationGeneration !== pub.authorizationGeneration) {
        warnings.unshift(
          "Approving will fail: publisher connection credentials or account changed; prepare a fresh publication.",
        );
      } else if (!dest.enabled || dest.status !== "active") {
        warnings.unshift(
          `Approving will fail: destination "${dest.displayName}" is disabled.`,
        );
      }

      const assetList =
        snapshot.assets.length > 0
          ? snapshot.assets
              .map((a) => `${a.filename} (${a.kind}, ${a.role})`)
              .join(", ")
          : "Text only (no media)";

      const cleanExcerpt = scrubSecrets(snapshot.bodyText);

      return {
        record: { module: "studio", type: "publication", id: pub.id },
        fields: [
          {
            label: "Destination",
            value: `${dest.displayName} (${dest.targetPlatform} via ${dest.provider})`.slice(
              0,
              500,
            ),
          },
          {
            label: "Mode",
            value: dest.dryRunOnly ? "DRY RUN ONLY (no external post)" : "LIVE PUBLISH",
          },
          {
            label: "Schedule",
            value:
              pub.schedulingMode === "publish_now"
                ? "Publish immediately"
                : `${pub.schedulingMode} at ${pub.scheduledFor?.toISOString() ?? "unscheduled"} (${pub.timeZone})`,
          },
          {
            label: "Title",
            value: snapshot.title.slice(0, 500),
          },
          {
            label: "Media",
            value: assetList.slice(0, 500),
          },
          ...(pub.batchTag
            ? [{ label: "Batch tag", value: pub.batchTag.slice(0, 500) }]
            : []),
          {
            label: "Content fingerprint",
            value: pub.contentFingerprint.slice(0, 16),
          },
        ],
        excerpt: cleanExcerpt ? cleanExcerpt.slice(0, 2000) : null,
        excerptCut: cleanExcerpt.length > 2000,
        warning: warnings.length > 0 ? warnings.join(" ") : null,
      };
    },
    approvalPreview: async (
      input,
      ctx,
    ): Promise<ApprovalRenderedPreview | null> => {
      const [row] = await ctx.tx
        .select({
          pub: studioPublications,
          dest: studioDestinations,
        })
        .from(studioPublications)
        .innerJoin(
          studioDestinations,
          and(
            eq(studioDestinations.organizationId, studioPublications.organizationId),
            eq(studioDestinations.id, studioPublications.destinationId),
          ),
        )
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.publicationId),
          ),
        )
        .limit(1);
      if (!row) return null;
      const snapshot = row.pub.payloadSnapshotJson;
      const mediaSection =
        snapshot.assets.length > 0
          ? `\n\nAttached media (${snapshot.assets.length}):\n` +
            snapshot.assets
              .map(
                (a, idx) =>
                  `${idx + 1}. [${a.role}] ${a.filename} (${a.mimeType}, ${a.byteSize} bytes)`,
              )
              .join("\n")
          : "";
      const utmSection = snapshot.utmUrl ? `\n\nUTM URL: ${snapshot.utmUrl}` : "";
      return {
        sender: row.dest.displayName,
        recipient: `${row.dest.targetPlatform}:${row.dest.handle ?? row.dest.externalChannelId}`,
        subject: snapshot.title,
        body: scrubSecrets(`${snapshot.bodyText}${utmSection}${mediaSection}`),
        bodyFormat: "text",
      };
    },
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.publicationId),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio publication not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before queueing",
        );
      }
      if (current.status !== "prepared") {
        throw new ActionError(
          "CONFLICT",
          `Studio publication is ${current.status} and cannot be queued`,
        );
      }

      const [dest] = await ctx.tx
        .select()
        .from(studioDestinations)
        .where(
          and(
            eq(studioDestinations.organizationId, ctx.organizationId),
            eq(studioDestinations.id, current.destinationId),
          ),
        )
        .limit(1);
      if (!dest || !dest.enabled || dest.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          "Studio destination is disabled or unavailable",
        );
      }

      const [conn] = await ctx.tx
        .select()
        .from(studioPublisherConnections)
        .where(
          and(
            eq(studioPublisherConnections.organizationId, ctx.organizationId),
            eq(studioPublisherConnections.id, current.connectionId),
          ),
        )
        .limit(1);
      if (!conn || conn.status !== "active") {
        throw new ActionError(
          "CONFLICT",
          "Studio publisher connection is not active",
        );
      }
      if (conn.authorizationGeneration !== current.authorizationGeneration) {
        throw new ActionError(
          "CONFLICT",
          "Publisher connection authorization generation changed since preparation; prepare a fresh publication",
        );
      }

      const now = new Date();
      const isFutureOeSchedule =
        current.schedulingMode === "schedule_in_oe" &&
        current.scheduledFor !== null &&
        current.scheduledFor.getTime() > now.getTime();
      const nextStatus = isFutureOeSchedule ? "scheduled" : "queued";
      const nextAttemptAt = isFutureOeSchedule ? current.scheduledFor! : now;
      const approverId =
        ctx.approvedBy ?? (ctx.actor.kind === "user" ? ctx.actor.id : null);

      const nextReceipts = appendReceipt(current.receiptsJson ?? [], {
        at: now.toISOString(),
        event: nextStatus,
        detail: dest.dryRunOnly
          ? "Queued for dry-run verification"
          : isFutureOeSchedule
            ? `Scheduled in OwnEverything for ${nextAttemptAt.toISOString()}`
            : "Queued for worker dispatch",
      });

      const [updated] = await ctx.tx
        .update(studioPublications)
        .set({
          status: nextStatus,
          executionAuthorizationId: ctx.executionAuthorizationId ?? null,
          approvedBy: approverId,
          nextAttemptAt,
          receiptsJson: nextReceipts,
          version: current.version + 1,
          updatedBy: ctx.actor.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, current.id),
            eq(studioPublications.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before queueing",
        );
      }

      const record = toStudioPublicationRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.publication.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            draftId: record.draftId,
            destinationId: record.destinationId,
            status: record.status,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.publication.get",
    description: "Get a Studio publication including its frozen payload snapshot and redacted receipts.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: GetStudioPublication,
    output: StudioPublicationRecord,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.id),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Studio publication not found");
      }
      return toStudioPublicationRecord(row);
    },
  });

  actions.register("studio", {
    name: "studio.publication.list",
    description: "List Studio publications with optional draft, destination, status, and batchTag filters.",
    permission: "studio:read",
    mutation: false,
    riskTier: "read",
    input: ListStudioPublications,
    output: ListStudioPublicationsResult,
    authorize: requireStudioReader,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            input.draftId
              ? eq(studioPublications.draftId, input.draftId)
              : undefined,
            input.destinationId
              ? eq(studioPublications.destinationId, input.destinationId)
              : undefined,
            input.status
              ? eq(studioPublications.status, input.status)
              : undefined,
            input.batchTag
              ? eq(studioPublications.batchTag, input.batchTag)
              : undefined,
            input.after ? gt(studioPublications.id, input.after) : undefined,
          ),
        )
        .orderBy(asc(studioPublications.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(toStudioPublicationRecord),
        nextAfter: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });

  actions.register("studio", {
    name: "studio.publication.cancel",
    description: "Cancel a prepared, queued, scheduled, or failed Studio publication before dispatch.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: CancelStudioPublication,
    output: StudioPublicationRecord,
    touches: (_input, output) => [
      { module: "studio", type: "publication", id: output.id },
    ],
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.id),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio publication not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before canceling",
        );
      }
      const cancelable = new Set([
        "prepared",
        "pending_approval",
        "queued",
        "scheduled",
        "failed",
      ]);
      if (!cancelable.has(current.status)) {
        throw new ActionError(
          "CONFLICT",
          `Publication in status "${current.status}" cannot be canceled`,
        );
      }

      const now = new Date();
      const nextReceipts = appendReceipt(current.receiptsJson ?? [], {
        at: now.toISOString(),
        event: "canceled",
        detail: input.reason ?? "Canceled by operator",
      });
      const [updated] = await ctx.tx
        .update(studioPublications)
        .set({
          status: "canceled",
          nextAttemptAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          receiptsJson: nextReceipts,
          version: current.version + 1,
          updatedBy: ctx.actor.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, current.id),
            eq(studioPublications.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before canceling",
        );
      }

      const record = toStudioPublicationRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type: "studio.publication.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload: {
            id: record.id,
            draftId: record.draftId,
            destinationId: record.destinationId,
            status: record.status,
            version: record.version,
          },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });

  actions.register("studio", {
    name: "studio.publication.batchSupersede",
    description:
      "Supersede all unqueued prepared publications sharing a batchTag without touching queued, dispatched, or published rows.",
    permission: "studio:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: BatchSupersedeStudioPublications,
    output: BatchSupersedeStudioPublicationsResult,
    authorize: requireStudioWriter,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.batchTag, input.batchTag),
          ),
        )
        .for("update");

      const now = new Date();
      const supersededIds: string[] = [];
      let skippedDispatchedCount = 0;

      for (const row of rows) {
        if (row.status === "prepared") {
          const nextReceipts = appendReceipt(row.receiptsJson ?? [], {
            at: now.toISOString(),
            event: "superseded",
            detail: input.reason ?? `Superseded by batch "${input.batchTag}"`,
          });
          await ctx.tx
            .update(studioPublications)
            .set({
              status: "superseded",
              nextAttemptAt: null,
              receiptsJson: nextReceipts,
              version: row.version + 1,
              updatedBy: ctx.actor.id,
              updatedAt: now,
            })
            .where(
              and(
                eq(studioPublications.organizationId, ctx.organizationId),
                eq(studioPublications.id, row.id),
              ),
            );
          supersededIds.push(row.id);
          await bus.publish(
            {
              id: randomUUID(),
              type: "studio.publication.changed",
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              aggregateId: row.id,
              occurredAt: now.toISOString(),
              payload: {
                id: row.id,
                draftId: row.draftId,
                destinationId: row.destinationId,
                status: "superseded",
                version: row.version + 1,
              },
            },
            { tx: ctx.tx },
          );
        } else if (
          row.status !== "canceled" &&
          row.status !== "superseded"
        ) {
          skippedDispatchedCount += 1;
        }
      }

      return {
        batchTag: input.batchTag,
        supersededCount: supersededIds.length,
        supersededIds,
        skippedDispatchedCount,
      };
    },
  });

  actions.register("studio", {
    name: "studio.publication.resolveUncertain",
    description:
      "Human resolution for an uncertain publication: run adapter reconcile(), confirm published, or confirm not published.",
    permission: "studio:publish",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    automationCallable: false,
    input: ResolveUncertainStudioPublication,
    output: StudioPublicationRecord,
    touches: (_input, output) => [
      { module: "studio", type: "publication", id: output.id },
    ],
    authorize: async (_input, ctx) => {
      if (
        ctx.actor.kind !== "user" ||
        ctx.actor.personalAi ||
        ctx.actor.automation
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Only a live workspace member may resolve uncertain publications",
        );
      }
      await requireStudioPublisherCaller(_input, ctx);
    },
    prepareOutsideTx: async (
      input,
      prepCtx,
    ): Promise<StudioPublisherReconcileResult | null> => {
      if (input.resolution !== "reconcile") return null;
      await assertPrepareHumanPublisher(prepCtx);

      const [row] = await prepCtx.db
        .select({
          pub: studioPublications,
          dest: studioDestinations,
          conn: studioPublisherConnections,
        })
        .from(studioPublications)
        .innerJoin(
          studioDestinations,
          and(
            eq(studioDestinations.organizationId, studioPublications.organizationId),
            eq(studioDestinations.id, studioPublications.destinationId),
          ),
        )
        .innerJoin(
          studioPublisherConnections,
          and(
            eq(
              studioPublisherConnections.organizationId,
              studioPublications.organizationId,
            ),
            eq(studioPublisherConnections.id, studioPublications.connectionId),
          ),
        )
        .where(
          and(
            eq(studioPublications.organizationId, prepCtx.organizationId),
            eq(studioPublications.id, input.id),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError("NOT_FOUND", "Studio publication not found");
      }
      if (row.pub.status !== "uncertain") {
        throw new ActionError(
          "CONFLICT",
          `Publication is "${row.pub.status}", not uncertain`,
        );
      }
      const adapter = requireAdapter(row.conn.provider);
      if (!adapter.reconcile) {
        throw new ActionError(
          "INVALID_INPUT",
          `Publisher "${row.conn.provider}" does not support automatic reconciliation; choose confirm_published or confirm_not_published`,
        );
      }

      const [lastAttempt] = await prepCtx.db
        .select()
        .from(studioPublicationAttempts)
        .where(
          and(
            eq(studioPublicationAttempts.organizationId, prepCtx.organizationId),
            eq(studioPublicationAttempts.publicationId, row.pub.id),
          ),
        )
        .orderBy(desc(studioPublicationAttempts.attemptNumber))
        .limit(1);

      const key = resolveStudioEncryptionKey(encryptionKey);
      const credentials = openStudioConnectionCredentials(
        row.conn.credentialsEncrypted,
        key,
        {
          organizationId: prepCtx.organizationId,
          connectionId: row.conn.id,
          secretVersion: row.conn.secretVersion,
        },
      );

      const idempotencyKey =
        lastAttempt?.idempotencyKey ?? `${row.pub.id}:attempt:1`;
      return adapter.reconcile({
        organizationId: prepCtx.organizationId,
        publication: toStudioPublicationRecord(row.pub),
        destination: toStudioDestinationRecord(row.dest),
        connection: {
          id: row.conn.id,
          provider: row.conn.provider,
          baseUrl: row.conn.baseUrl,
          externalAccountId: row.conn.externalAccountId,
          credentials,
          metadata: (row.conn.metadataJson ?? {}) as Record<string, unknown>,
        },
        idempotencyKey,
        checkpoint: null,
        signal: AbortSignal.timeout(25_000),
      });
    },
    handler: async (input, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(studioPublications)
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, input.id),
          ),
        )
        .for("update");
      if (!current) {
        throw new ActionError("NOT_FOUND", "Studio publication not found");
      }
      if (current.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before resolving",
        );
      }
      if (current.status !== "uncertain") {
        throw new ActionError(
          "CONFLICT",
          `Publication is "${current.status}", not uncertain`,
        );
      }

      const now = new Date();
      let nextStatus: StudioPublicationStatus = current.status;
      let externalPostId = current.externalPostId;
      let externalPostUrl = current.externalPostUrl;
      let publishedAt = current.publishedAt;
      let nextAttemptAt: Date | null = null;
      let lastErrorCode = current.lastErrorCode;
      let lastErrorSummary = current.lastErrorSummary;
      let receiptDetail = input.note ?? null;

      if (input.resolution === "confirm_published") {
        nextStatus = "published";
        externalPostId = input.externalPostId ?? externalPostId;
        externalPostUrl = input.externalPostUrl ?? externalPostUrl;
        publishedAt = now;
        lastErrorCode = null;
        lastErrorSummary = null;
        receiptDetail =
          input.note ?? "Operator manually confirmed publication succeeded";
      } else if (input.resolution === "confirm_not_published") {
        nextStatus = "failed";
        lastErrorCode = "confirmed_not_published";
        lastErrorSummary =
          input.note ??
          "Operator confirmed publication did not occur externally";
        receiptDetail = lastErrorSummary;
      } else {
        const reconciled = ctx.prepared as
          | StudioPublisherReconcileResult
          | null
          | undefined;
        if (!reconciled) {
          throw new ActionError("CONFLICT", "Reconcile result unavailable");
        }
        if (reconciled.outcome === "published") {
          nextStatus = "published";
          externalPostId = reconciled.externalPostId;
          externalPostUrl = reconciled.externalPostUrl;
          publishedAt = now;
          lastErrorCode = null;
          lastErrorSummary = null;
          receiptDetail = reconciled.detail ?? "Reconciled as published";
        } else if (reconciled.outcome === "requires_user_action") {
          nextStatus = "requires_user_action";
          externalPostId = reconciled.externalPostId;
          externalPostUrl = reconciled.externalPostUrl;
          lastErrorCode = null;
          lastErrorSummary = null;
          receiptDetail = reconciled.detail;
        } else if (reconciled.outcome === "not_published") {
          nextStatus = "failed";
          lastErrorCode = "reconciled_not_published";
          lastErrorSummary =
            reconciled.detail ?? "Reconciled as not published externally";
          receiptDetail = lastErrorSummary;
        } else if (reconciled.outcome === "still_processing") {
          nextStatus = "processing";
          nextAttemptAt = reconciled.nextPollAt;
          receiptDetail = reconciled.detail ?? "Reconciled: still processing";
        } else {
          nextStatus = "uncertain";
          lastErrorSummary = reconciled.detail;
          receiptDetail = reconciled.detail;
        }
      }

      const nextReceipts = appendReceipt(current.receiptsJson ?? [], {
        at: now.toISOString(),
        event: `resolve:${input.resolution}`,
        detail: receiptDetail,
        externalPostId,
        externalPostUrl,
      });

      const [updated] = await ctx.tx
        .update(studioPublications)
        .set({
          status: nextStatus,
          externalPostId,
          externalPostUrl,
          publishedAt,
          nextAttemptAt,
          lastErrorCode,
          lastErrorSummary: lastErrorSummary
            ? scrubSecrets(lastErrorSummary).slice(0, 400)
            : null,
          receiptsJson: nextReceipts,
          version: current.version + 1,
          updatedBy: ctx.actor.id,
          updatedAt: now,
        })
        .where(
          and(
            eq(studioPublications.organizationId, ctx.organizationId),
            eq(studioPublications.id, current.id),
            eq(studioPublications.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          "Studio publication changed; reload before resolving",
        );
      }

      const record = toStudioPublicationRecord(updated);
      await bus.publish(
        {
          id: randomUUID(),
          type:
            record.status === "published"
              ? "studio.publication.published"
              : "studio.publication.changed",
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          aggregateId: record.id,
          occurredAt: now.toISOString(),
          payload:
            record.status === "published"
              ? {
                  id: record.id,
                  draftId: record.draftId,
                  destinationId: record.destinationId,
                  externalPostId: record.externalPostId,
                  version: record.version,
                }
              : {
                  id: record.id,
                  draftId: record.draftId,
                  destinationId: record.destinationId,
                  status: record.status,
                  version: record.version,
                },
        },
        { tx: ctx.tx },
      );
      return record;
    },
  });
}
