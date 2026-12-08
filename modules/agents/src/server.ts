import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import {
  BuiltinAgentRunnerPort,
  CliAgentRunnerPort,
  ExternalToolPort,
  WebhookAgentRunnerPort,
} from "@owneverything/contracts";
import {
  listEnabledAppIds,
  type Db,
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
import { connections } from "./schema.ts";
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

      bus.subscribe("*", async (event) => {
        if (
          event.type.startsWith("agents.") ||
          event.type === "workspace.approval.requested"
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
        runOnce({ runtime, db, ports: loopPorts, organizationId, workerId }) {
          if (!encryptionKey) return Promise.resolve(false);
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
        runOnce({ runtime, organizationId }) {
          return runAgentHeartbeatsOnce({ runtime }, organizationId);
        },
      });
    },
  };
}

export const serverPlugin = createAgentsServerPlugin();
