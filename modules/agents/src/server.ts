import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, desc, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentRunTriggererPort,
  BuiltinAgentRunnerPort,
  CliAgentRunnerPort,
  ExternalToolPort,
  ScheduleLineagePort,
  ScheduleStandingPort,
  WebhookAgentRunnerPort,
} from "@owneverything/contracts";
import {
  listEnabledAppIds,
  workspaceRole,
  type Db,
  type DbExecutor,
  type OutboundUrlOptions,
  type PortRegistry,
  type ServerPlugin,
} from "@owneverything/core";
import {
  installRunActions,
  runAgentHeartbeatsOnce,
  runAgentRunOnce,
  updateAttemptUsage,
  type AgentRolePermissions,
} from "./runs.ts";
import { manifest, events } from "./index.ts";
import { migrateAgents } from "./migrate.ts";
import { installManagement } from "./management.ts";
import { installManagedActions } from "./managed-actions.ts";
import { runManagedAgentOnce } from "./managed-worker.ts";
import { credentialKey, openCredential } from "./credentials.ts";
import { connections, profiles, runs } from "./schema.ts";
import { installTemplateActions } from "./templates.ts";
import {
  createBuiltinAgentRunner,
  createCliAgentRunner,
  createWebhookAgentRunner,
  type CliCommandMap,
} from "./runners/index.ts";

export { events };

export interface AgentsPluginOptions {
  encryptionKey?: string;
  rolePermissions?: AgentRolePermissions;
  gatewayUrl?: string;
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
  cliCommands?: CliCommandMap;
}

export function createAgentsServerPlugin(
  options: AgentsPluginOptions = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateAgents,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install({ actions, bus, execute, ports, workers }) {
      const encryptionKey = options.encryptionKey?.trim();
      const parsedKey = encryptionKey ? credentialKey(encryptionKey) : undefined;
      let activeDb: Db | undefined;

      installManagement(actions, bus, ports, encryptionKey);
      installManagedActions(actions, bus, ports, !!encryptionKey);
      installRunActions(actions, bus, ports, {
        ...(encryptionKey ? { encryptionKey } : {}),
        ...(options.rolePermissions ? { rolePermissions: options.rolePermissions } : {}),
        ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
      });
      installTemplateActions(actions, bus, {
        ...(encryptionKey ? { encryptionKey } : {}),
        ...(options.rolePermissions ? { rolePermissions: options.rolePermissions } : {}),
        ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
      });

      const makeBuiltinRunner = (db: Db, runPorts: PortRegistry = ports) => {
        const externalTools = runPorts.get(ExternalToolPort);
        return createBuiltinAgentRunner({
          actions,
          execute,
          db,
          ...(externalTools ? { externalTools } : {}),
          ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
          getEnabledApps: (orgId) => listEnabledAppIds(db, orgId),
          async resolveConnection(orgId, connectionId, model) {
            const [conn] = await db
              .select()
              .from(connections)
              .where(
                and(
                  eq(connections.organizationId, orgId),
                  eq(connections.id, connectionId),
                ),
              );
            if (!conn || conn.status === "revoked") {
              throw new Error("Provider connection unavailable or revoked");
            }
            const modelEntry = conn.models.find((m) => m.id === model);
            if (!modelEntry) {
              throw new Error(`Model "${model}" is not allowed on this connection`);
            }
            let apiKey: string | null = null;
            if (conn.encryptedKey) {
              if (!parsedKey) {
                throw new Error("Agent encryption key is not configured");
              }
              apiKey = openCredential(
                conn.encryptedKey,
                parsedKey,
                orgId,
                conn.id,
                conn.version,
              );
            }
            return {
              provider: conn.provider,
              baseUrl: conn.baseUrl ?? null,
              apiKey,
              inputRate: modelEntry.inputMicroUsdPerMillion,
              outputRate: modelEntry.outputMicroUsdPerMillion,
              connectionVersion: conn.version,
            };
          },
          async reserveAttempt(orgId, input) {
            const res = (await execute(
              "agents.worker.reserveAttempt",
              input,
              {
                organizationId: orgId,
                actor: { kind: "service", id: "agents.worker" },
                permissions: ["agents:run"],
              },
              `agents:reserve:${randomUUID()}`,
            )) as { allowed: boolean; attemptId?: string; reason?: string };
            return res;
          },
          async settleAttempt(orgId, input) {
            await execute(
              "agents.worker.settleAttempt",
              input,
              {
                organizationId: orgId,
                actor: { kind: "service", id: "agents.worker" },
                permissions: ["agents:run"],
              },
              `agents:settle:${randomUUID()}`,
            );
          },
          updateAttemptUsage(orgId, input) {
            return updateAttemptUsage(db, orgId, input);
          },
        });
      };

      ports.provide(
        manifest.name,
        BuiltinAgentRunnerPort,
        {
          kind: "builtin",
          execute(request, execOpts) {
            const opts = execOpts as
              | { signal?: AbortSignal; db?: Db; ports?: PortRegistry }
              | undefined;
            const db = opts?.db ?? activeDb;
            if (!db) {
              return Promise.resolve({
                status: "failed" as const,
                error: {
                  code: "RUNNER_NOT_READY",
                  message: "Builtin runner requires a worker database context",
                },
              });
            }
            return makeBuiltinRunner(db, opts?.ports ?? ports).execute(
              request,
              execOpts,
            );
          },
        },
      );
      ports.provide(
        manifest.name,
        WebhookAgentRunnerPort,
        createWebhookAgentRunner({
          ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        }),
      );
      ports.provide(
        manifest.name,
        CliAgentRunnerPort,
        createCliAgentRunner({
          ...(options.cliCommands ? { cliCommands: options.cliCommands } : {}),
        }),
      );
      ports.provide(manifest.name, AgentRunTriggererPort, {
        async lookupTriggererUserId(db, { organizationId, runId }) {
          if (!z.uuid().safeParse(runId).success) return null;
          const tx = db as DbExecutor;
          const [row] = await tx
            .select({ createdBy: runs.createdBy })
            .from(runs)
            .where(
              and(eq(runs.organizationId, organizationId), eq(runs.id, runId)),
            )
            .limit(1);
          if (!row?.createdBy) return null;
          const role = await workspaceRole(tx, organizationId, row.createdBy);
          return role ? row.createdBy : null;
        },
        async lookupRedraftLineage(db, { organizationId, runId }) {
          if (!z.uuid().safeParse(runId).success) return null;
          const tx = db as DbExecutor;
          const [row] = await tx
            .select({
              redraftAttempt: runs.redraftAttempt,
              redraftedFromApprovalId: runs.redraftedFromApprovalId,
            })
            .from(runs)
            .where(
              and(eq(runs.organizationId, organizationId), eq(runs.id, runId)),
            )
            .limit(1);
          if (!row || !row.redraftedFromApprovalId || row.redraftAttempt <= 0) {
            return null;
          }
          return {
            redraftAttempt: row.redraftAttempt,
            redraftedFromApprovalId: row.redraftedFromApprovalId,
          };
        },
      });
      ports.provide(manifest.name, ScheduleLineagePort, {
        async lookupRunLineage(db, { organizationId, runId, scheduleId }) {
          const tx = db as DbExecutor;
          let row:
            | {
                agentId: string;
                scheduleId: string | null;
                scheduleRunId: string | null;
                scheduleDefinitionHash: string | null;
                scheduleTriggerKind: "cron" | "manual" | "resumed" | null;
                createdBy: string;
              }
            | undefined;
          if (runId && z.uuid().safeParse(runId).success) {
            [row] = await tx
              .select({
                agentId: runs.agentId,
                scheduleId: runs.scheduleId,
                scheduleRunId: runs.scheduleRunId,
                scheduleDefinitionHash: runs.scheduleDefinitionHash,
                scheduleTriggerKind: runs.scheduleTriggerKind,
                createdBy: runs.createdBy,
              })
              .from(runs)
              .where(
                and(
                  eq(runs.organizationId, organizationId),
                  eq(runs.id, runId),
                  isNotNull(runs.scheduleId),
                  isNotNull(runs.scheduleDefinitionHash),
                ),
              )
              .limit(1);
          } else if (scheduleId && z.uuid().safeParse(scheduleId).success) {
            [row] = await tx
              .select({
                agentId: runs.agentId,
                scheduleId: runs.scheduleId,
                scheduleRunId: runs.scheduleRunId,
                scheduleDefinitionHash: runs.scheduleDefinitionHash,
                scheduleTriggerKind: runs.scheduleTriggerKind,
                createdBy: runs.createdBy,
              })
              .from(runs)
              .where(
                and(
                  eq(runs.organizationId, organizationId),
                  eq(runs.scheduleId, scheduleId),
                  isNotNull(runs.scheduleDefinitionHash),
                ),
              )
              .orderBy(desc(runs.createdAt), desc(runs.id))
              .limit(1);
          }
          if (
            !row ||
            !row.scheduleId ||
            !row.scheduleDefinitionHash ||
            !row.scheduleTriggerKind
          ) {
            return null;
          }
          let responsibleMemberId: string | null = null;
          const scheduleStanding = ports.get(ScheduleStandingPort);
          if (scheduleStanding) {
            const standing = await scheduleStanding.standing(tx, {
              organizationId,
              scheduleId: row.scheduleId,
              allowOneShotDisabled: true,
            });
            if (standing.ok) {
              responsibleMemberId = standing.responsibleMemberId;
            }
          }
          if (!responsibleMemberId && row.createdBy) {
            const role = await workspaceRole(tx, organizationId, row.createdBy);
            if (role) {
              responsibleMemberId = row.createdBy;
            }
          }
          if (!responsibleMemberId) return null;
          return {
            scheduleId: row.scheduleId,
            scheduleRunId: row.scheduleRunId ?? null,
            scheduleDefinitionHash: row.scheduleDefinitionHash,
            triggerKind: row.scheduleTriggerKind,
            responsibleMemberId,
            agentId: row.agentId,
          };
        },
      });

      const RedraftRequestedPayload = z.strictObject({
        approvalId: z.uuid(),
        agentId: z.string().min(1),
        runId: z.uuid().nullable().optional(),
        action: z.string().min(1).max(200),
        redraftAttempt: z.number().int().min(1).max(2),
      });

      const EXCLUDED_APPROVAL_TRIGGER_EVENTS = new Set([
        "workspace.approval.requested",
        "workspace.approval.redraft_requested",
        "workspace.approval.edited",
        "workspace.approval.expired",
      ]);

      bus.subscribe("*", async (event) => {
        if (
          event.type.startsWith("agents.") ||
          EXCLUDED_APPROVAL_TRIGGER_EVENTS.has(event.type)
        ) {
          return;
        }
        await execute(
          "agents.worker.enqueueFromEvent",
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
            actor: { kind: "service", id: "agents.worker" },
            permissions: ["agents:run"],
          },
          `agent-trigger:event:${event.id}`,
        );
      });

      bus.subscribe("workspace.approval.redraft_requested", async (event) => {
        const parsed = RedraftRequestedPayload.safeParse(event.payload);
        if (!parsed.success) return;
        await execute(
          "agents.worker.enqueueRedraft",
          {
            approvalId: parsed.data.approvalId,
            agentId: parsed.data.agentId,
            runId: parsed.data.runId ?? null,
            action: parsed.data.action,
            redraftAttempt: parsed.data.redraftAttempt,
          },
          {
            organizationId: event.organizationId,
            actor: { kind: "service", id: "agents.worker" },
            permissions: ["agents:run"],
          },
          `redraft:${parsed.data.approvalId}`,
        );
      });

      workers?.register(manifest.name, {
        id: "managed-agent",
        description: "Validate managed AI provider connections.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        readiness() {
          return encryptionKey
            ? { ready: true }
            : {
                ready: false,
                reason: "OWNEVERYTHING_AGENT_ENCRYPTION_KEY is not configured",
              };
        },
        async nextWakeAt({ db, organizationId }) {
          const [row] = await db
            .select({
              hasQueued: sql<boolean>`coalesce(bool_or(${connections.status} = 'queued'), false)`,
              nextCheckAt: sql<string | null>`min(case when ${connections.status} = 'checking' then ${connections.leaseExpiresAt} else null end)`,
            })
            .from(connections)
            .where(
              and(
                eq(connections.organizationId, organizationId),
                or(
                  eq(connections.status, "queued"),
                  and(
                    eq(connections.status, "checking"),
                    isNotNull(connections.leaseExpiresAt),
                  ),
                ),
              ),
            );
          if (row?.hasQueued) return new Date(0);
          if (!row?.nextCheckAt) return null;
          const ms = Date.parse(row.nextCheckAt);
          return Number.isNaN(ms) ? null : new Date(ms);
        },
        async runOnce({ runtime, db, ports: loopPorts, organizationId, workerId }) {
          if (!encryptionKey) return false;
          const nowIso = new Date().toISOString();
          const [active] = await db
            .select({ id: connections.id })
            .from(connections)
            .where(
              and(
                eq(connections.organizationId, organizationId),
                or(
                  eq(connections.status, "queued"),
                  and(
                    eq(connections.status, "checking"),
                    lt(connections.leaseExpiresAt, nowIso),
                  ),
                ),
              ),
            )
            .limit(1);
          if (!active) return false;
          return runManagedAgentOnce(
            { runtime, db, ports: loopPorts },
            organizationId,
            encryptionKey,
            workerId,
          );
        },
      });

      workers?.register(manifest.name, {
        id: "agent-runs",
        description:
          "Dispatch queued agent runs across builtin, webhook, and CLI runners.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        async nextWakeAt({ db, organizationId }) {
          const [row] = await db
            .select({
              nextAt: sql<string | null>`min(${runs.leaseExpiresAt})`,
            })
            .from(runs)
            .where(
              and(
                eq(runs.organizationId, organizationId),
                eq(runs.status, "running"),
                eq(runs.executionTarget, "cloud"),
                isNotNull(runs.leaseExpiresAt),
              ),
            );
          if (!row?.nextAt) return null;
          const ms = Date.parse(row.nextAt);
          return Number.isNaN(ms) ? null : new Date(ms);
        },
        runOnce({ runtime, db, ports: loopPorts, organizationId, signal }) {
          activeDb = db;
          return runAgentRunOnce(
            { runtime, db, ports: loopPorts },
            organizationId,
            {
              ...(options.gatewayUrl ? { gatewayUrl: options.gatewayUrl } : {}),
              runners: {
                builtin: makeBuiltinRunner(db, loopPorts),
              },
              signal,
            },
          );
        },
      });

      workers?.register(manifest.name, {
        id: "agent-heartbeats",
        description: "Enqueue scheduled heartbeat runs for agents.",
        idleIntervalMs: 15000,
        busyIntervalMs: 1000,
        async nextWakeAt({ db, organizationId }) {
          const [row] = await db
            .select({
              nextAt: sql<string | null>`min(${profiles.nextHeartbeatAt})`,
            })
            .from(profiles)
            .where(
              and(
                eq(profiles.organizationId, organizationId),
                isNull(profiles.pausedAt),
                isNotNull(profiles.nextHeartbeatAt),
              ),
            );
          if (!row?.nextAt) return null;
          const ms = Date.parse(row.nextAt);
          return Number.isNaN(ms) ? null : new Date(ms);
        },
        runOnce({ runtime, organizationId }) {
          return runAgentHeartbeatsOnce({ runtime }, organizationId);
        },
      });
    },
  };
}

export const serverPlugin = createAgentsServerPlugin();
