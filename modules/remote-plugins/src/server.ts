import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  actionReceipts,
  issueRunCredential,
  requireWorkspaceMember,
  revokeRunCredential,
  setManagedAgentAccess,
  workspaceRole,
  type ActionContext,
  type OutboundUrlOptions,
  type ServerPlugin,
} from "@owneverything/core";
import {
  CreateRemoteRun,
  ExternalAppPort,
  ExternalInboundWebhookPort,
  ExternalToolPort,
  ListRemoteRuns,
  ReconcileRemoteRun,
  RegisterRemotePlugin,
  REMOTE_PLUGIN_MAX_INPUT_BYTES,
  RemotePluginChange,
  RemotePluginLimits,
  RemotePluginManifest,
  RemotePluginOverview,
  RemotePluginRecord,
  RemotePluginRuntimePort,
  RemotePluginRuntimeReference,
  RemoteRunChange,
  RemoteRunDetail,
  RemoteRunId,
  RemoteRunRecord,
  RemoteRunRequest,
  RemoteRunResult,
  RunCredentialSecret,
  type RemoteRunStatus,
} from "@owneverything/contracts";
import {
  createExternalAppService,
  registerExternalAppWorkerActions,
  runExternalAppWebhooksOnce,
} from "./external-apps.ts";
import {
  createExternalToolService,
  type ExternalToolExecutor,
} from "./external-tools.ts";
import { createExternalInboundWebhookService } from "./inbound-webhooks.ts";
import { manifest, REMOTE_PLUGINS_WORKER } from "./index.ts";
import { migrateRemotePlugins } from "./migrate.ts";
import {
  assertGrantable,
  byteLength,
  capabilities,
  commandSchema,
  LEASE_GRACE_SECONDS,
  MAX_ATTEMPTS,
  parseManifest,
  requireOwner,
  runScope,
  type RemotePluginRolePermissions,
} from "./policy.ts";
import {
  externalAppDeliveries,
  externalToolExecutions,
  plugins,
  runs,
} from "./schema.ts";
import {
  runExternalToolWorkerStep,
  runRemotePluginsOnce,
} from "./worker.ts";
export { events } from "./index.ts";
export type { RemotePluginRolePermissions } from "./policy.ts";
export {
  createExternalToolService,
  defaultExternalToolExecutor,
  runExternalToolWorkerStep,
  type ExternalToolExecutionContext,
  type ExternalToolExecutionOutcome,
  type ExternalToolExecutor,
  type ExternalToolExternalLinkPayload,
  type ExternalToolWorkerOptions,
} from "./external-tools.ts";
export {
  clearOutboundSuppressionCache,
  createExternalInboundWebhookService,
  extractWebhookPath,
  flattenWebhookPayload,
  isOutboundSuppressed,
  MAX_INBOUND_WEBHOOK_BYTES,
  recordOutboundSuppression,
  verifyWebhookSignature,
  type ExternalInboundWebhookServiceOptions,
  type WebhookVerificationResult,
} from "./inbound-webhooks.ts";

export interface RemotePluginsConfig {
  /**
   * The composition's role map. A run's credential is limited to the declared
   * actions whose permissions the responsible owner's role currently grants.
   */
  rolePermissions?: RemotePluginRolePermissions;
  /** Public `/api/mcp` gateway URL passed to supervised runs. */
  gatewayUrl?: string;
  /** `/api/mcp` gateway URL passed to external app webhooks (falls back to `gatewayUrl`). */
  externalAppGatewayUrl?: string;
  /** Optional 32-byte base64 AES-256-GCM key for sealing external app secrets. */
  encryptionKey?: string;
  /** Optional fetch override for deterministic testing. */
  fetcher?: typeof fetch;
  /** Optional DNS lookup override for deterministic testing. */
  resolveDns?: OutboundUrlOptions["resolveDns"];
  /** Optional pluggable executor for v2 external HTTP and MCP tools. */
  externalToolExecutor?: ExternalToolExecutor;
}

/** What the worker receives when it leases a run. The credential is returned once. */
export const RemoteRunClaim = z.object({
  claim: z
    .object({
      id: z.uuid(),
      leaseToken: z.uuid(),
      attempt: z.number().int().positive(),
      request: RemoteRunRequest.omit({ gatewayUrl: true }),
      runtime: RemotePluginRuntimeReference,
      limits: RemotePluginLimits,
    })
    .nullable(),
  credential: RunCredentialSecret.optional(),
});
const Lease = z.strictObject({ id: z.uuid(), leaseToken: z.uuid() });
const WorkerOutcome = z.enum([
  "not-started",
  "lost",
  "timeout",
  "exited",
  "failed",
]);
const CompleteOutput = z.object({
  runId: z.uuid(),
  status: z.enum(["completed", "failed"]),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
});

type PluginRow = typeof plugins.$inferSelect;
type RunRow = typeof runs.$inferSelect;

const outcomes: Record<
  z.infer<typeof WorkerOutcome>,
  { status: RemoteRunStatus; code: string; message: string }
> = {
  "not-started": {
    status: "failed",
    code: "NOT_STARTED",
    message: "The runtime refused the run before it started.",
  },
  lost: {
    status: "uncertain",
    code: "START_UNCERTAIN",
    message:
      "The runtime did not confirm the start; the plugin may have run. Review its receipts.",
  },
  timeout: {
    status: "uncertain",
    code: "TIMEOUT",
    message:
      "The run exceeded its time limit and was stopped. Effects it already made remain; review its receipts.",
  },
  exited: {
    status: "uncertain",
    code: "NO_RESULT",
    message:
      "The process exited without reporting a result. Review its receipts.",
  },
  failed: {
    status: "uncertain",
    code: "RUNTIME_FAILED",
    message:
      "The runtime reported a failure before a result arrived. Review its receipts.",
  },
};
const LEASE_EXPIRED = {
  code: "LEASE_EXPIRED",
  message:
    "The worker lease ended before an outcome was recorded. Review its receipts.",
};

export function createRemotePluginsServerPlugin(
  config: RemotePluginsConfig = {},
): ServerPlugin {
  const roles = config.rolePermissions ?? { owner: [], editor: [], viewer: [] };
  return {
    manifest,
    migrate: migrateRemotePlugins,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, execute, ports, workers }) {
      const gatewayUrl = config.gatewayUrl?.trim();
      const externalAppGatewayUrl =
        config.externalAppGatewayUrl?.trim() || gatewayUrl;
      let warnedNonIsolated = false;

      ports.provide(
        manifest.name,
        ExternalAppPort,
        createExternalAppService({
          actions,
          bus,
          roles,
          ...(config.encryptionKey
            ? { encryptionKey: config.encryptionKey }
            : {}),
        }),
      );

      ports.provide(
        manifest.name,
        ExternalToolPort,
        createExternalToolService({
          ...(config.encryptionKey
            ? { encryptionKey: config.encryptionKey }
            : {}),
          ...(config.externalToolExecutor
            ? { executor: config.externalToolExecutor }
            : {}),
        }),
      );

      ports.provide(
        manifest.name,
        ExternalInboundWebhookPort,
        createExternalInboundWebhookService({
          bus,
          ...(config.encryptionKey
            ? { encryptionKey: config.encryptionKey }
            : {}),
        }),
      );

      bus.subscribe("*", async (event) => {
        if (
          event.type.startsWith("remote-plugins.run.") ||
          event.type.startsWith("remote-plugins.plugin.") ||
          event.type.startsWith("remote-plugins.app.") ||
          event.type.startsWith("agents.run.") ||
          event.type === "workspace.approval.requested"
        ) {
          return;
        }
        await execute(
          "remote-plugins.app.worker.enqueueEvent",
          {
            eventId: event.id,
            eventType: event.type,
            aggregateId: event.aggregateId,
            occurredAt: event.occurredAt,
            actor: event.actor,
            payload: event.payload ?? null,
          },
          {
            organizationId: event.organizationId,
            actor: { kind: "service", id: REMOTE_PLUGINS_WORKER },
            permissions: ["remote-plugins:run"],
          },
          `ext-app-enqueue:${event.id}`,
        );
      });

      workers?.register(manifest.name, {
        id: "external-tool-executions",
        description:
          "Execute queued external tool writes outside Postgres transactions and publish completion events.",
        idleIntervalMs: 1000,
        busyIntervalMs: 100,
        wakeActions: ["workspace.externalTool.invoke"],
        async nextWakeAt({ db, organizationId }) {
          const [queued] = await db
            .select({ id: externalToolExecutions.id })
            .from(externalToolExecutions)
            .where(
              and(
                eq(externalToolExecutions.organizationId, organizationId),
                eq(externalToolExecutions.status, "queued"),
              ),
            )
            .limit(1);
          if (queued) return new Date(0);

          const [row] = await db
            .select({
              nextLease: sql<Date | string | null>`min(${externalToolExecutions.leaseExpiresAt})`,
            })
            .from(externalToolExecutions)
            .where(
              and(
                eq(externalToolExecutions.organizationId, organizationId),
                eq(externalToolExecutions.status, "running"),
                isNotNull(externalToolExecutions.leaseExpiresAt),
              ),
            );
          const raw = row?.nextLease;
          if (!raw) return null;
          const parsed = raw instanceof Date ? raw : new Date(raw);
          return Number.isNaN(parsed.getTime()) ? null : parsed;
        },
        runOnce({ db, organizationId, signal }) {
          return runExternalToolWorkerStep({
            db,
            bus,
            organizationId,
            signal,
            ...(config.encryptionKey
              ? { encryptionKey: config.encryptionKey }
              : {}),
            ...(config.externalToolExecutor
              ? { executor: config.externalToolExecutor }
              : {}),
          });
        },
      });
      workers?.register(manifest.name, {
        id: "external-app-webhooks",
        description:
          "Deliver signed outbound event webhooks to installed external apps.",
        idleIntervalMs: 1000,
        busyIntervalMs: 100,
        readiness() {
          if (!externalAppGatewayUrl) {
            return {
              ready: false,
              reason:
                "OWNEVERYTHING_PUBLIC_URL is not configured for external app webhook callbacks",
            };
          }
          try {
            new URL(externalAppGatewayUrl);
          } catch {
            return {
              ready: false,
              reason: "External app MCP gateway URL is not valid",
            };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId }) {
          if (!externalAppGatewayUrl) return null;
          const [queued] = await db
            .select({ id: externalAppDeliveries.id })
            .from(externalAppDeliveries)
            .where(
              and(
                eq(externalAppDeliveries.organizationId, organizationId),
                eq(externalAppDeliveries.status, "queued"),
              ),
            )
            .limit(1);
          if (queued) return new Date(0);

          const [row] = await db
            .select({
              nextAttempt: sql<Date | string | null>`min(${externalAppDeliveries.nextAttemptAt}) filter (where ${externalAppDeliveries.status} = 'failed')`,
              nextLease: sql<Date | string | null>`min(${externalAppDeliveries.leaseExpiresAt}) filter (where ${externalAppDeliveries.status} = 'delivering' and ${externalAppDeliveries.leaseExpiresAt} is not null)`,
            })
            .from(externalAppDeliveries)
            .where(
              and(
                eq(externalAppDeliveries.organizationId, organizationId),
                inArray(externalAppDeliveries.status, ["failed", "delivering"]),
              ),
            );
          const candidates = [row?.nextAttempt, row?.nextLease]
            .map((raw) => {
              if (!raw) return Number.NaN;
              return raw instanceof Date
                ? raw.getTime()
                : new Date(raw).getTime();
            })
            .filter((ms) => !Number.isNaN(ms));
          return candidates.length ? new Date(Math.min(...candidates)) : null;
        },
        runOnce({ runtime, organizationId, signal }) {
          if (!externalAppGatewayUrl) return Promise.resolve(false);
          return runExternalAppWebhooksOnce(runtime, organizationId, {
            gatewayUrl: externalAppGatewayUrl,
            signal,
            ...(config.fetcher ? { fetcher: config.fetcher } : {}),
            ...(config.resolveDns ? { resolveDns: config.resolveDns } : {}),
          });
        },
      });
      workers?.register(manifest.name, {
        id: "remote-runs",
        description: "Supervise queued remote plugin runs.",
        idleIntervalMs: 2000,
        busyIntervalMs: 100,
        readiness({ ports: loopPorts }) {
          if (!loopPorts.get(RemotePluginRuntimePort)) {
            return {
              ready: false,
              reason:
                "Remote plugin runtime is not configured (OWNEVERYTHING_REMOTE_PLUGINS_LOCAL_ARTIFACTS)",
            };
          }
          if (!gatewayUrl) {
            return {
              ready: false,
              reason:
                "OWNEVERYTHING_PUBLIC_URL is not configured for remote plugin gateway callbacks",
            };
          }
          try {
            new URL(gatewayUrl);
          } catch {
            return {
              ready: false,
              reason: "OWNEVERYTHING_PUBLIC_URL is not a valid URL",
            };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId }) {
          const [row] = await db
            .select({
              nextLease: sql<Date | string | null>`min(${runs.leaseExpiresAt})`,
            })
            .from(runs)
            .where(
              and(
                eq(runs.organizationId, organizationId),
                inArray(runs.status, ["leased", "running"]),
                isNotNull(runs.leaseExpiresAt),
              ),
            );
          const raw = row?.nextLease;
          if (!raw) return null;
          const parsed = raw instanceof Date ? raw : new Date(raw);
          return Number.isNaN(parsed.getTime()) ? null : parsed;
        },
        runOnce({ runtime, ports: loopPorts, organizationId }) {
          const adapter = loopPorts.get(RemotePluginRuntimePort);
          if (!adapter || !gatewayUrl) return Promise.resolve(false);
          if (!adapter.isolated && !warnedNonIsolated) {
            warnedNonIsolated = true;
            console.warn(
              `Remote plugin runtime "${adapter.name}" is NOT isolated: plugins run as this process's operating system user. Use it for development only.`,
            );
          }
          return runRemotePluginsOnce(runtime, organizationId, adapter, {
            gatewayUrl,
          });
        },
      });
      const conflict = (message = "Changed elsewhere; refresh and try again") =>
        new ActionError("CONFLICT", message);
      const pluginScope = (c: ActionContext) =>
        eq(plugins.organizationId, c.organizationId);
      const runScopeOf = (c: ActionContext) =>
        eq(runs.organizationId, c.organizationId);

      function pluginRecord(row: PluginRow): z.infer<typeof RemotePluginRecord> {
        const m = RemotePluginManifest.parse(row.manifest);
        return {
          id: row.id,
          name: row.name,
          agentId: row.agentId,
          manifest: m,
          capabilities: capabilities(actions, m),
          state: row.state,
          registeredBy: row.registeredBy,
          responsibleUserId: row.responsibleUserId,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
          version: row.version,
        };
      }
      function runRecord(row: RunRow): z.infer<typeof RemoteRunRecord> {
        return {
          id: row.id,
          pluginId: row.pluginId,
          pluginName: row.pluginName,
          manifestVersion: RemotePluginManifest.parse(row.manifest).version,
          command: row.command,
          input: row.input,
          status: row.status,
          attempts: row.attempts,
          leaseExpiresAt: row.leaseExpiresAt?.toISOString() ?? null,
          adapter: row.adapter,
          result: row.result ?? null,
          error: (row.error as z.infer<typeof RemoteRunRecord>["error"]) ?? null,
          usage: (row.usage as z.infer<typeof RemoteRunRecord>["usage"]) ?? null,
          createdBy: row.createdBy,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
          version: row.version,
        };
      }

      async function pluginRow(id: string, c: ActionContext, lock = false) {
        const query = c.tx
          .select()
          .from(plugins)
          .where(
            and(pluginScope(c), eq(plugins.id, id), isNull(plugins.removedAt)),
          );
        const [row] = lock ? await query.for("update") : await query;
        if (!row) throw new ActionError("NOT_FOUND", "Remote plugin not found");
        return row;
      }
      async function runRow(id: string, c: ActionContext, lock = false) {
        const query = c.tx
          .select()
          .from(runs)
          .where(and(runScopeOf(c), eq(runs.id, id)));
        const [row] = lock ? await query.for("update") : await query;
        if (!row) throw new ActionError("NOT_FOUND", "Remote run not found");
        return row;
      }
      async function savePlugin(
        row: PluginRow,
        fields: Partial<PluginRow>,
        c: ActionContext,
        change: "registered" | "updated" | "removed" = "updated",
      ) {
        const [saved] = await c.tx
          .update(plugins)
          .set({ ...fields, version: row.version + 1, updatedAt: new Date() })
          .where(
            and(
              pluginScope(c),
              eq(plugins.id, row.id),
              eq(plugins.version, row.version),
            ),
          )
          .returning();
        if (!saved) throw conflict();
        await publishPlugin(saved, c, change === "removed");
        return saved;
      }
      async function publishPlugin(
        row: PluginRow,
        c: ActionContext,
        removed = false,
      ) {
        await bus.publish(
          {
            id: randomUUID(),
            type: "remote-plugins.plugin.changed",
            aggregateId: row.id,
            organizationId: c.organizationId,
            actor: c.actor,
            occurredAt: new Date().toISOString(),
            payload: {
              id: row.id,
              name: row.name,
              state: removed ? "removed" : row.state,
              version: row.version,
            },
          },
          { tx: c.tx },
        );
      }
      async function saveRun(
        row: RunRow,
        fields: Partial<RunRow>,
        c: ActionContext,
      ) {
        const [saved] = await c.tx
          .update(runs)
          .set({ ...fields, version: row.version + 1, updatedAt: new Date() })
          .where(
            and(
              runScopeOf(c),
              eq(runs.id, row.id),
              eq(runs.version, row.version),
            ),
          )
          .returning();
        if (!saved) throw conflict();
        await bus.publish(
          {
            id: randomUUID(),
            type: "remote-plugins.run.changed",
            aggregateId: saved.id,
            organizationId: c.organizationId,
            actor: c.actor,
            occurredAt: new Date().toISOString(),
            payload: {
              id: saved.id,
              pluginId: saved.pluginId,
              status: saved.status,
              version: saved.version,
            },
          },
          { tx: c.tx },
        );
        return saved;
      }
      /** Ends a run that holds a lease: the credential is revoked in the same transaction. */
      async function closeRun(
        row: RunRow,
        fields: Partial<RunRow> & { status: RemoteRunStatus },
        c: ActionContext,
      ) {
        await revokeRunCredential(c.tx, c.organizationId, row.id);
        return saveRun(row, { leaseExpiresAt: null, ...fields }, c);
      }
      const leased = (row: RunRow) =>
        row.status === "leased" || row.status === "running";

      const reader = async (_: unknown, c: ActionContext) => {
        if (c.actor.kind === "user") await requireWorkspaceMember(c);
        else
          throw new ActionError(
            "FORBIDDEN",
            "Remote plugin records are available to workspace members",
          );
      };
      const owner = async (_: unknown, c: ActionContext) => requireOwner(c);
      const worker = async (_: unknown, c: ActionContext) => {
        if (c.actor.kind !== "service" || c.actor.id !== REMOTE_PLUGINS_WORKER)
          throw new ActionError(
            "FORBIDDEN",
            "Only the remote plugin worker may use this action",
          );
      };

      actions.register("remote-plugins", {
        name: "remote-plugins.overview.get",
        description:
          "List registered remote plugins with their declared capabilities and the configured runtime.",
        permission: "remote-plugins:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({}),
        output: RemotePluginOverview,
        authorize: reader,
        handler: async (_, c) => {
          const rows = await c.tx
            .select()
            .from(plugins)
            .where(and(pluginScope(c), isNull(plugins.removedAt)))
            .orderBy(asc(plugins.name));
          const runtime = ports.get(RemotePluginRuntimePort);
          return {
            plugins: rows.map(pluginRecord),
            runtime: {
              adapter: runtime?.name ?? null,
              isolated: runtime?.isolated ?? false,
            },
          };
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.plugin.register",
        description:
          "Register or replace a remote plugin manifest. It stays disabled until an owner reviews and enables it.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: RegisterRemotePlugin,
        output: RemotePluginRecord,
        authorize: owner,
        handler: async (i, c) => {
          const m = parseManifest(i.manifest);
          assertGrantable(actions, m, c);
          const [existing] = await c.tx
            .select()
            .from(plugins)
            .where(
              and(
                pluginScope(c),
                eq(plugins.name, m.name),
                isNull(plugins.removedAt),
              ),
            )
            .for("update");
          if (i.expectedVersion === null) {
            if (existing)
              throw conflict(
                "A remote plugin with this name exists; replace it with its current version",
              );
            const id = randomUUID();
            const agentId = `remote-plugin:${id}`;
            await setManagedAgentAccess(c, {
              agentId,
              ownerUserId: c.actor.id,
              enabled: false,
              documentSpaceIds: [],
              channelIds: [],
            });
            const [row] = await c.tx
              .insert(plugins)
              .values({
                organizationId: c.organizationId,
                id,
                name: m.name,
                agentId,
                manifest: m,
                state: "disabled",
                registeredBy: c.actor.id,
                version: 1,
              })
              .returning();
            await publishPlugin(row!, c);
            return pluginRecord(row!);
          }
          if (!existing || existing.version !== i.expectedVersion)
            throw conflict();
          const [active] = await c.tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                runScopeOf(c),
                eq(runs.pluginId, existing.id),
                inArray(runs.status, ["leased", "running"]),
              ),
            )
            .limit(1);
          if (active)
            throw conflict("Wait for or cancel active runs before replacing");
          // A replaced manifest needs a fresh review.
          await setManagedAgentAccess(c, {
            agentId: existing.agentId,
            ownerUserId: existing.responsibleUserId ?? c.actor.id,
            enabled: false,
            documentSpaceIds: [],
            channelIds: [],
          });
          return pluginRecord(
            await savePlugin(
              existing,
              { manifest: m, state: "disabled", registeredBy: c.actor.id },
              c,
            ),
          );
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.plugin.enable",
        description:
          "Enable a reviewed remote plugin. Its runs act with your permissions, limited to its declared actions.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: RemotePluginChange,
        output: RemotePluginRecord,
        authorize: owner,
        handler: async (i, c) => {
          const row = await pluginRow(i.id, c, true);
          if (row.version !== i.expectedVersion) throw conflict();
          assertGrantable(actions, RemotePluginManifest.parse(row.manifest), c);
          await setManagedAgentAccess(c, {
            agentId: row.agentId,
            ownerUserId: c.actor.id,
            enabled: true,
            documentSpaceIds: [],
            channelIds: [],
          });
          return pluginRecord(
            await savePlugin(
              row,
              { state: "enabled", responsibleUserId: c.actor.id },
              c,
            ),
          );
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.plugin.disable",
        description:
          "Disable a remote plugin. Its run credentials stop working immediately.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: RemotePluginChange,
        output: RemotePluginRecord,
        authorize: owner,
        handler: async (i, c) => {
          const row = await pluginRow(i.id, c, true);
          if (row.version !== i.expectedVersion) throw conflict();
          await setManagedAgentAccess(c, {
            agentId: row.agentId,
            ownerUserId: row.responsibleUserId ?? c.actor.id,
            enabled: false,
            documentSpaceIds: [],
            channelIds: [],
          });
          return pluginRecord(await savePlugin(row, { state: "disabled" }, c));
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.plugin.remove",
        description:
          "Remove a remote plugin without active runs. Its run history is kept.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: RemotePluginChange,
        output: z.object({ id: z.uuid(), removed: z.literal(true) }),
        authorize: owner,
        handler: async (i, c) => {
          const row = await pluginRow(i.id, c, true);
          if (row.version !== i.expectedVersion) throw conflict();
          const [active] = await c.tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                runScopeOf(c),
                eq(runs.pluginId, row.id),
                inArray(runs.status, ["queued", "leased", "running"]),
              ),
            )
            .limit(1);
          if (active)
            throw conflict("Cancel queued and active runs before removing");
          await setManagedAgentAccess(c, {
            agentId: row.agentId,
            ownerUserId: row.responsibleUserId ?? c.actor.id,
            enabled: false,
            documentSpaceIds: [],
            channelIds: [],
          });
          await savePlugin(
            row,
            { state: "disabled", removedAt: new Date() },
            c,
            "removed",
          );
          return { id: row.id, removed: true as const };
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.create",
        description:
          "Queue one command of an enabled remote plugin with validated input.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "external_effect",
        personalAiCallable: false,
        input: CreateRemoteRun,
        output: RemoteRunRecord,
        authorize: owner,
        handler: async (i, c) => {
          const plugin = await pluginRow(i.pluginId, c, true);
          if (plugin.state !== "enabled")
            throw new ActionError(
              "INVALID_INPUT",
              "Enable the remote plugin before running it",
            );
          const m = RemotePluginManifest.parse(plugin.manifest);
          const command = m.commands.find((cmd) => cmd.name === i.command);
          if (!command)
            throw new ActionError(
              "INVALID_INPUT",
              `Unknown command: ${i.command}`,
            );
          if (byteLength(i.input) > REMOTE_PLUGIN_MAX_INPUT_BYTES)
            throw new ActionError(
              "INVALID_INPUT",
              `Run input exceeds ${REMOTE_PLUGIN_MAX_INPUT_BYTES} bytes`,
            );
          const parsed = commandSchema(command.input).safeParse(i.input);
          if (!parsed.success)
            throw new ActionError(
              "INVALID_INPUT",
              "Input does not match the command's input schema",
            );
          const [row] = await c.tx
            .insert(runs)
            .values({
              organizationId: c.organizationId,
              id: randomUUID(),
              pluginId: plugin.id,
              pluginName: plugin.name,
              pluginVersion: plugin.version,
              manifest: m,
              command: command.name,
              input: parsed.data ?? {},
              status: "queued",
              createdBy: c.actor.id,
              version: 1,
            })
            .returning();
          await bus.publish(
            {
              id: randomUUID(),
              type: "remote-plugins.run.changed",
              aggregateId: row!.id,
              organizationId: c.organizationId,
              actor: c.actor,
              occurredAt: new Date().toISOString(),
              payload: {
                id: row!.id,
                pluginId: row!.pluginId,
                status: row!.status,
                version: row!.version,
              },
            },
            { tx: c.tx },
          );
          return runRecord(row!);
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.list",
        description: "List remote plugin runs, newest first.",
        permission: "remote-plugins:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: ListRemoteRuns,
        output: z.array(RemoteRunRecord),
        authorize: reader,
        handler: async (i, c) =>
          (
            await c.tx
              .select()
              .from(runs)
              .where(
                and(
                  runScopeOf(c),
                  i.pluginId ? eq(runs.pluginId, i.pluginId) : undefined,
                  i.status ? eq(runs.status, i.status) : undefined,
                ),
              )
              .orderBy(desc(runs.createdAt), desc(runs.id))
              .limit(i.limit)
          ).map(runRecord),
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.get",
        description:
          "Inspect one run with the receipts of actions it called through the gateway.",
        permission: "remote-plugins:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: RemoteRunId,
        output: RemoteRunDetail,
        authorize: reader,
        handler: async (i, c) => {
          const row = await runRow(i.id, c);
          const [plugin] = await c.tx
            .select({ agentId: plugins.agentId })
            .from(plugins)
            .where(and(pluginScope(c), eq(plugins.id, row.pluginId)));
          const receipts = await c.tx
            .select({
              key: actionReceipts.key,
              action: actionReceipts.action,
              createdAt: actionReceipts.createdAt,
            })
            .from(actionReceipts)
            .where(
              and(
                eq(actionReceipts.organizationId, c.organizationId),
                sql`${actionReceipts.actor}->>'kind' = 'agent'`,
                sql`${actionReceipts.actor}->>'id' = ${plugin?.agentId ?? ""}`,
                sql`${actionReceipts.actor}->>'runId' = ${row.id}`,
              ),
            )
            .orderBy(asc(actionReceipts.createdAt))
            .limit(200);
          return {
            run: runRecord(row),
            receipts: receipts.map((r) => ({
              ...r,
              createdAt: r.createdAt.toISOString(),
            })),
          };
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.cancel",
        description:
          "Cancel a run. Its credential is revoked at once; a running process may finish but can no longer call the workspace.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: RemoteRunChange,
        output: RemoteRunRecord,
        authorize: owner,
        handler: async (i, c) => {
          const row = await runRow(i.id, c, true);
          if (row.version !== i.expectedVersion) throw conflict();
          if (row.status !== "queued" && !leased(row))
            throw conflict("Only queued or active runs can be cancelled");
          return runRecord(
            await closeRun(
              row,
              {
                status: "cancelled",
                error: {
                  code: "CANCELLED",
                  message: "Cancelled by a workspace owner.",
                },
              },
              c,
            ),
          );
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.reconcile",
        description:
          "Resolve an uncertain run after reviewing its receipts: close it as failed, or queue another attempt with the same run ID.",
        permission: "remote-plugins:manage",
        mutation: true,
        riskTier: "admin",
        input: ReconcileRemoteRun,
        output: RemoteRunRecord,
        authorize: owner,
        handler: async (i, c) => {
          const row = await runRow(i.id, c, true);
          if (row.version !== i.expectedVersion) throw conflict();
          if (row.status !== "uncertain")
            throw conflict("Only uncertain runs need reconciliation");
          if (i.resolution === "failed")
            return runRecord(await saveRun(row, { status: "failed" }, c));
          const plugin = await pluginRow(row.pluginId, c, true);
          if (plugin.state !== "enabled" || plugin.version !== row.pluginVersion)
            throw new ActionError(
              "INVALID_INPUT",
              "The plugin changed or was disabled; close this run and create a new one",
            );
          if (row.attempts >= MAX_ATTEMPTS)
            throw new ActionError(
              "INVALID_INPUT",
              `A run may be attempted at most ${MAX_ATTEMPTS} times`,
            );
          return runRecord(
            await saveRun(
              row,
              {
                status: "queued",
                leaseToken: null,
                leaseExpiresAt: null,
                adapter: null,
                handle: null,
                error: null,
              },
              c,
            ),
          );
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.run.complete",
        description:
          "Report this run's result. Callable only with the run's own credential while it is leased; the result is validated against the command's result schema and size limit.",
        permission: "remote-plugins:report",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: RemoteRunResult,
        output: CompleteOutput,
        authorize: async (i, c) => {
          if (c.actor.kind !== "agent" || c.actor.runId !== i.runId)
            throw new ActionError(
              "FORBIDDEN",
              "Only the run's own credential may report its result",
            );
        },
        handler: async (i, c) => {
          const row = await runRow(i.runId, c, true);
          const [plugin] = await c.tx
            .select({ agentId: plugins.agentId })
            .from(plugins)
            .where(and(pluginScope(c), eq(plugins.id, row.pluginId)));
          if (plugin?.agentId !== c.actor.id)
            throw new ActionError(
              "FORBIDDEN",
              "Only the run's own credential may report its result",
            );
          if (!leased(row))
            throw conflict("This run is no longer waiting for a result");
          const usage = i.usage ?? null;
          if (i.status === "failed") {
            const error = i.error!;
            const saved = await closeRun(
              row,
              { status: "failed", error, usage },
              c,
            );
            return { runId: saved.id, status: "failed" as const, error };
          }
          const m = RemotePluginManifest.parse(row.manifest);
          const command = m.commands.find((cmd) => cmd.name === row.command)!;
          let error: { code: string; message: string } | null = null;
          let result: unknown = null;
          if (byteLength(i.result) > m.limits.maxResultBytes)
            error = {
              code: "RESULT_TOO_LARGE",
              message: `The result exceeds the plugin's ${m.limits.maxResultBytes}-byte limit.`,
            };
          else {
            const parsed = commandSchema(command.result).safeParse(i.result);
            if (parsed.success) result = parsed.data;
            else
              error = {
                code: "INVALID_RESULT",
                message: "The result does not match the command's result schema.",
              };
          }
          const saved = await closeRun(
            row,
            error
              ? { status: "failed", error, usage }
              : { status: "completed", result, error: null, usage },
            c,
          );
          return {
            runId: saved.id,
            status: error ? ("failed" as const) : ("completed" as const),
            error,
          };
        },
      });

      // Worker actions. The worker is a host-trusted service principal; every
      // business effect of a run goes through the gateway as the plugin's agent.

      const expiredLease = sql`${runs.status} in ('leased','running') and ${runs.leaseExpiresAt} < now()`;
      actions.register("remote-plugins", {
        name: "remote-plugins.worker.pending",
        description:
          "Check for queued runs or expired leases without creating a receipt.",
        permission: "remote-plugins:run",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: z.strictObject({}),
        output: z.boolean(),
        authorize: worker,
        handler: async (_, c) =>
          (
            await c.tx
              .select({ id: runs.id })
              .from(runs)
              .where(
                and(runScopeOf(c), or(eq(runs.status, "queued"), expiredLease)),
              )
              .limit(1)
          ).length > 0,
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.worker.claim",
        description:
          "Mark expired leases uncertain, then lease the oldest queued run and issue its per-run credential once.",
        permission: "remote-plugins:run",
        mutation: true,
        riskTier: "admin",
        secretResultFields: ["credential"],
        input: z.strictObject({}),
        output: RemoteRunClaim,
        authorize: worker,
        handler: async (_, c) => {
          await c.tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["remote-plugins.worker", c.organizationId])}, 0))`,
          );
          const expired = await c.tx
            .select()
            .from(runs)
            .where(and(runScopeOf(c), expiredLease))
            .for("update");
          for (const row of expired)
            await closeRun(row, { status: "uncertain", error: LEASE_EXPIRED }, c);
          for (;;) {
            const [row] = await c.tx
              .select()
              .from(runs)
              .where(and(runScopeOf(c), eq(runs.status, "queued")))
              .orderBy(asc(runs.createdAt), asc(runs.id))
              .limit(1)
              .for("update", { skipLocked: true });
            if (!row) return { claim: null };
            const [plugin] = await c.tx
              .select()
              .from(plugins)
              .where(and(pluginScope(c), eq(plugins.id, row.pluginId)))
              .for("share");
            const role =
              plugin?.responsibleUserId &&
              (await workspaceRole(
                c.tx,
                c.organizationId,
                plugin.responsibleUserId,
              ));
            if (
              !plugin ||
              plugin.removedAt ||
              plugin.state !== "enabled" ||
              plugin.version !== row.pluginVersion ||
              !role
            ) {
              await saveRun(
                row,
                {
                  status: "failed",
                  error: {
                    code: "PLUGIN_UNAVAILABLE",
                    message:
                      "The plugin was disabled, replaced or lost its responsible owner before the run started.",
                  },
                },
                c,
              );
              continue;
            }
            const m = RemotePluginManifest.parse(row.manifest);
            const scope = runScope(actions, m, roles[role]);
            const leaseToken = randomUUID();
            const attempt = row.attempts + 1;
            const leaseExpiresAt = new Date(
              Date.now() + (m.limits.timeoutSeconds + LEASE_GRACE_SECONDS) * 1000,
            );
            const credential = await issueRunCredential(c, actions, {
              runId: row.id,
              agentId: plugin.agentId,
              attempt,
              actions: scope.actions,
              permissions: scope.permissions,
              expiresAt: leaseExpiresAt,
            });
            await saveRun(
              row,
              {
                status: "leased",
                attempts: attempt,
                leaseToken,
                leaseExpiresAt,
                error: null,
              },
              c,
            );
            return {
              claim: {
                id: row.id,
                leaseToken,
                attempt,
                request: {
                  protocolVersion: m.protocolVersion,
                  runId: row.id,
                  plugin: { name: m.name, version: m.version },
                  command: row.command,
                  input: row.input,
                  deadline: leaseExpiresAt.toISOString(),
                },
                runtime: m.runtime,
                limits: m.limits,
              },
              credential,
            };
          }
        },
      });

      async function leasedRun(i: z.infer<typeof Lease>, c: ActionContext) {
        const row = await runRow(i.id, c, true);
        return row.leaseToken === i.leaseToken && leased(row) ? row : null;
      }

      actions.register("remote-plugins", {
        name: "remote-plugins.worker.started",
        description: "Record the runtime handle of a leased run.",
        permission: "remote-plugins:run",
        mutation: true,
        riskTier: "admin",
        input: Lease.extend({
          handle: z.strictObject({
            adapter: z.string().min(1).max(100),
            id: z.string().min(1).max(500),
          }),
        }),
        output: RemoteRunRecord,
        authorize: worker,
        handler: async (i, c) => {
          const row = await leasedRun(i, c);
          if (!row) return runRecord(await runRow(i.id, c));
          return runRecord(
            await saveRun(
              row,
              {
                status: row.status === "leased" ? "running" : row.status,
                adapter: i.handle.adapter,
                handle: i.handle,
              },
              c,
            ),
          );
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.worker.status",
        description: "Read a run's status while supervising it.",
        permission: "remote-plugins:run",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        input: Lease,
        output: z.object({ status: z.string(), current: z.boolean() }),
        authorize: worker,
        handler: async (i, c) => {
          const row = await runRow(i.id, c);
          return {
            status: row.status,
            current: row.leaseToken === i.leaseToken,
          };
        },
      });

      actions.register("remote-plugins", {
        name: "remote-plugins.worker.finish",
        description:
          "Record a runtime outcome for a run that reported no result. Anything but a refused start is uncertain.",
        permission: "remote-plugins:run",
        mutation: true,
        riskTier: "admin",
        input: Lease.extend({ outcome: WorkerOutcome }),
        output: RemoteRunRecord,
        authorize: worker,
        handler: async (i, c) => {
          const row = await leasedRun(i, c);
          if (!row) return runRecord(await runRow(i.id, c));
          const { status, code, message } = outcomes[i.outcome];
          return runRecord(
            await closeRun(row, { status, error: { code, message } }, c),
          );
        },
      });

      registerExternalAppWorkerActions(actions, {
        roles,
        ...(config.encryptionKey
          ? { encryptionKey: config.encryptionKey }
          : {}),
        workerAuthorize: worker,
      });
    },
  };
}

/** Without a role map, runs may only report their result. */
export const serverPlugin = createRemotePluginsServerPlugin();
