import type { WorkspaceApproval } from "@owneverything/contracts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import readline from "node:readline";
import {
  extractRepoIdFromAutoEnvironmentId,
  isAutoRepoEnvironmentId,
  isBuiltinEnvironmentId,
} from "./environments.ts";
import { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { DesktopGitHubClient } from "./github-client.ts";
import {
  LocalWorkspaceRuntime,
  installParentDisconnectGuards,
  type StartLocalWorkspaceParams,
} from "./local-runtime.ts";
import {
  exchangeOAuthCode,
  fetchDesktopEnabledApps,
  prepareOAuthPairing,
} from "./oauth-client.ts";
import { ProcessLedger } from "./process-ledger.ts";
import { mergeDiscoveryIntoCapabilities } from "./providers/discovery-cache.ts";
import { FakeDriver } from "./providers/fake-driver.ts";
import type { GeminiAcpDriver } from "./providers/gemini-acp-driver.ts";
import { ProviderRegistry } from "./providers/registry.ts";
import { SessionPool } from "./providers/session-pool.ts";
import type { ByokProviderId } from "./providers/types.ts";
import { type CliCommandOverrideMap, PairedRunner } from "./runner.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { ThreadHost, SidecarRpcError, sanitizeNotificationText } from "./thread-host.ts";
import {
  WorkspaceActionError,
  fetchWorkspaceApprovalsMerged,
  isActiveApprovalStatus,
  isUnsupportedActionError,
  normalizeWorkspaceApproval,
} from "./workspace-client.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  type ApprovalWithWorkspace,
  DESKTOP_CLI_PRESETS,
  type DesktopCliPreset,
  type InteractionDecision,
  type PairedWorkspaceConfig,
  type SidecarCommand,
  type SidecarOutboundMessage,
  type WorkspaceApprovalDecision,
  type WorkspaceConnection,
} from "./types.ts";
import {
  WorkspaceConnectionRegistry,
  type WorkspaceConnectionRecord,
} from "./workspace-connection.ts";

interface LocalCredentialsPayload {
  readonly installationId?: string | null;
  readonly personalToken?: string | null;
  readonly ownerEmail?: string | null;
  readonly ownerPassword?: string | null;
}

function assertOptionalBoolean(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new SidecarRpcError(
      "INVALID_ARGUMENT",
      `${fieldName} must be a boolean`,
    );
  }
  return value;
}

type EmittableSidecarMessage =
  | SidecarOutboundMessage
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
      readonly code?: string;
    }
  | {
      readonly type: "event";
      readonly event: "thread_subscription_revoked";
      readonly payload: {
        readonly threadIds: readonly string[];
        readonly workspaceConnectionId: string;
        readonly reason: string;
      };
    }
  | {
      readonly type: "event";
      readonly event: "local_web_process";
      readonly payload: {
        readonly pid: number | null;
        readonly pgid: number | null;
        readonly exitedPid?: number | undefined;
      };
    };

function emit(message: EmittableSidecarMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function toCliCommandOverrides(
  overrides: Readonly<Record<string, string>>,
): CliCommandOverrideMap {
  const out: Partial<Record<DesktopCliPreset, { readonly command: string }>> = {};
  for (const preset of DESKTOP_CLI_PRESETS) {
    const val = overrides[preset]?.trim();
    if (val) {
      out[preset] = { command: val };
    }
  }
  return out;
}

function logDiagnostic(message: string): void {
  process.stderr.write(`[oe-desktop-sidecar] ${message}\n`);
}

function toPublicConnection(conn: WorkspaceConnectionRecord): WorkspaceConnection {
  return {
    id: conn.id,
    kind: conn.kind,
    name: conn.name,
    baseUrl: conn.baseUrl,
    installationId: conn.installationId,
    memberId: conn.memberId,
    memberRole: conn.memberRole,
    generation: conn.generation,
    status: conn.status,
    updatedAt: conn.updatedAt,
  };
}

function toPairedConnection(ws: PairedWorkspaceConfig): WorkspaceConnection {
  return {
    id: ws.id,
    kind: "paired",
    name: ws.name,
    baseUrl: ws.baseUrl.replace(/\/+$/, ""),
    installationId: ws.id,
    memberId: "paired-member",
    memberRole: "owner",
    generation: 1,
    status: "connected",
    updatedAt: new Date().toISOString(),
  };
}

async function main(): Promise<void> {
  let store: ThreadStore | null = null;
  let ledger: ProcessLedger | null = null;
  let connectionRegistry: WorkspaceConnectionRegistry | null = null;
  let gateway: SemanticMcpGateway | null = null;
  let sessionPool: SessionPool | null = null;
  let providerRegistry: ProviderRegistry | null = null;
  let threadHost: ThreadHost | null = null;
  let githubClient: DesktopGitHubClient | null = null;
  let unsubscribeRevocation: (() => void) | null = null;
  let resolvedPath = process.env["PATH"] ?? "";
  let providerOverrides: Record<string, string> = {};
  const byokCredentials: Partial<Record<ByokProviderId, string | null>> = {};
  const knownWorkspaceIds = new Set<string>();
  const enabledAppsByWorkspace = new Map<string, readonly string[]>();
  const pendingOfflineRefreshes = new Map<
    string,
    Promise<ReturnType<WorkspaceConnectionRegistry["getConnection"]>>
  >();
  const syncEventSeqByWorkspace = new Map<string, number>();
  let localConnectInFlight = 0;

  const isManagedLocalRunningForOrigin = (baseUrl: string): boolean => {
    const ls = localRuntime.getStatus();
    if (!ls.running || !ls.origin) return false;
    return ls.origin.replace(/\/+$/, "") === baseUrl.replace(/\/+$/, "");
  };

  const refreshConnectionIfEligible = async (id: string) => {
    if (!connectionRegistry) return null;
    const entry = connectionRegistry.getConnection(id);
    if (id === "local") {
      if (localConnectInFlight > 0) {
        return entry ?? null;
      }
      if (entry && !isManagedLocalRunningForOrigin(entry.baseUrl)) {
        pendingOfflineRefreshes.delete("local");
        await connectionRegistry.markOffline("local", { clearToken: true });
        return connectionRegistry.getConnection("local") ?? null;
      }
    }
    return connectionRegistry.refreshConnection(id);
  };

  const refreshOfflineConnection = (wsId: string) => {
    if (!connectionRegistry) return Promise.resolve(null);
    const current = connectionRegistry.getConnection(wsId);
    if (!current || current.status !== "offline") {
      return Promise.resolve(current ?? null);
    }
    if (wsId === "local") {
      if (localConnectInFlight > 0) {
        return Promise.resolve(current);
      }
      if (!isManagedLocalRunningForOrigin(current.baseUrl)) {
        pendingOfflineRefreshes.delete("local");
        return connectionRegistry
          .markOffline("local", { clearToken: true })
          .catch(() => current);
      }
    }
    const existing = pendingOfflineRefreshes.get(wsId);
    if (existing) return existing;
    const promise = connectionRegistry
      .refreshConnection(wsId)
      .catch(() => connectionRegistry?.getConnection(wsId) ?? null)
      .finally(() => {
        pendingOfflineRefreshes.delete(wsId);
      });
    pendingOfflineRefreshes.set(wsId, promise);
    return promise;
  };

  const requireHost = (): ThreadHost => {
    if (!threadHost) {
      throw new Error("Sidecar is not initialized; call initialize first");
    }
    return threadHost;
  };

    const requireGitHubClient = (): DesktopGitHubClient => {
    if (!githubClient) {
      throw new Error("Sidecar is not initialized; call initialize first");
    }
    return githubClient;
  };

  const runner = new PairedRunner({
    hooks: {
      onInvalidation(workspaceId, hint) {
        emit({
          type: "event",
          event: "invalidation",
          payload: { workspaceId, hint },
        });
      },
      onApprovalNotification(payload) {
        emit({
          type: "event",
          event: "approval_notification",
          payload,
        });
      },
      onRunUpdate(payload) {
        emit({
          type: "event",
          event: "run_update",
          payload,
        });
      },
      onSyncState(payload) {
        const syncSeq =
          (syncEventSeqByWorkspace.get(payload.workspaceId) ?? 0) + 1;
        syncEventSeqByWorkspace.set(payload.workspaceId, syncSeq);
        const wasOfflineInRegistry =
          payload.connected &&
          connectionRegistry?.getConnection(payload.workspaceId)?.status ===
            "offline";
        if (wasOfflineInRegistry) {
          void refreshOfflineConnection(payload.workspaceId).then((rec) => {
            if (
              rec?.status === "connected" &&
              syncEventSeqByWorkspace.get(payload.workspaceId) === syncSeq
            ) {
              emit({
                type: "event",
                event: "sync_state",
                payload: { ...payload, connected: true },
              });
            }
          });
        }
        emit({
          type: "event",
          event: "sync_state",
          payload,
        });
      },
      onDiagnostic(message) {
        logDiagnostic(message);
      },
    },
  });

  const localRuntime = new LocalWorkspaceRuntime({
    onDiagnostic: logDiagnostic,
    onProcessChange(proc) {
      emit({
        type: "event",
        event: "local_web_process",
        payload: proc ?? { pid: null, pgid: null },
      });
    },
  });

  const closeThreadRuntime = async (): Promise<void> => {
    unsubscribeRevocation?.();
    unsubscribeRevocation = null;
    localRuntime.setProcessLedger(undefined);
    runner.setVerifyDeviceGrant(() => false);
    runner.setThreadHost(undefined);
    runner.setGateway(undefined);
    runner.setConnectionRegistry(undefined);
    runner.setThreadStore(undefined);
    runner.setProcessLedger(undefined);
    await Promise.allSettled([threadHost ? threadHost.close() : Promise.resolve()]);
    await Promise.allSettled([sessionPool ? sessionPool.close() : Promise.resolve()]);
    await Promise.allSettled([gateway ? gateway.close() : Promise.resolve()]);
    await Promise.allSettled([store ? store.close() : Promise.resolve()]);
    sessionPool = null;
    gateway = null;
    threadHost = null;
    githubClient = null;
    store = null;
    connectionRegistry = null;
    providerRegistry = null;
    ledger = null;
    enabledAppsByWorkspace.clear();
  };

  let shutdownPromise: Promise<void> | null = null;
  const shutdownAll = (graceMs = 3_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      const results = await Promise.allSettled([
        localRuntime.stop(graceMs),
        runner.close(),
        closeThreadRuntime(),
      ]);
      const localStopResult = results[0];
      for (const res of results) {
        if (res.status === "rejected") {
          logDiagnostic(
            `Shutdown step failed: ${
              res.reason instanceof Error ? res.reason.message : String(res.reason)
            }`,
          );
        }
      }
      if (localStopResult.status === "rejected") {
        throw localStopResult.reason instanceof Error
          ? localStopResult.reason
          : new Error(String(localStopResult.reason));
      }
      if (localRuntime.getStatus().running) {
        throw new Error("Local workspace runtime remained running after stop()");
      }
    })();
    return shutdownPromise;
  };

  installParentDisconnectGuards({
    onShutdown: () => shutdownAll(3_000),
  });

  process.on("unhandledRejection", (reason) => {
    logDiagnostic(
      `Unhandled rejection (non-fatal): ${
        reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)
      }`,
    );
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const fakeDriverEnabled =
    process.env["OWNEVERYTHING_PACKAGED"] !== "1" &&
    (process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"] === "1" ||
      Boolean(process.env["NODE_TEST_CONTEXT"]));

  emit({
    type: "ready",
    protocolVersion: 1,
    pid: process.pid,
    capabilities: [
      "threads",
      "sqlite",
      ...(fakeDriverEnabled ? ["fake-driver"] : []),
      "semantic-gateway",
      "codex",
      "agy",
      "claude",
      "byok",
    ],
  });

  const registerLocalWithRunner = () => {
    if (!connectionRegistry) return;
    const conn = connectionRegistry.getConnection("local");
    const token = connectionRegistry.getToken("local");
    if (
      conn &&
      conn.status === "connected" &&
      token &&
      isManagedLocalRunningForOrigin(conn.baseUrl)
    ) {
      knownWorkspaceIds.add("local");
      runner.setLocalWorkspace({
        id: "local",
        name: conn.name || "Local Mode",
        baseUrl: conn.baseUrl,
        token,
      });
    } else {
      knownWorkspaceIds.delete("local");
      runner.setLocalWorkspace(null);
    }
  };

  const syncConnections = async (
    workspaces: readonly PairedWorkspaceConfig[],
  ): Promise<void> => {
    pendingOfflineRefreshes.clear();
    const keepLocal =
      knownWorkspaceIds.has("local") &&
      connectionRegistry?.getConnection("local")?.status === "connected" &&
      Boolean(connectionRegistry?.getToken("local"));
    knownWorkspaceIds.clear();
    if (keepLocal) {
      knownWorkspaceIds.add("local");
    }
    for (const ws of workspaces) {
      knownWorkspaceIds.add(ws.id);
    }
    for (const wsId of Array.from(enabledAppsByWorkspace.keys())) {
      if (!knownWorkspaceIds.has(wsId)) {
        enabledAppsByWorkspace.delete(wsId);
        githubClient?.clearWorkspaceState(wsId);
      }
    }
    if (connectionRegistry) {
      await connectionRegistry.syncPairedWorkspaces(
        workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          baseUrl: ws.baseUrl,
          token: ws.token,
        })),
      );
      return;
    }
    if (store) {
      for (const ws of workspaces) {
        await store.upsertConnection(toPairedConnection(ws));
      }
    }
  };

  const listPublicConnections = async (): Promise<WorkspaceConnection[]> => {
    if (connectionRegistry) {
      return connectionRegistry.listConnections().map(toPublicConnection);
    }
    if (store) {
      return store.listConnections();
    }
    return [];
  };

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let cmd: SidecarCommand;
    try {
      cmd = JSON.parse(trimmed) as SidecarCommand;
    } catch {
      logDiagnostic("Received malformed NDJSON command");
      return;
    }

    if (!cmd || typeof cmd.id !== "string" || typeof cmd.method !== "string") {
      return;
    }

    const cmdId = cmd.id;
    const method = cmd.method as string;
    try {
      switch (method) {
        case "initialize": {
          const p = (cmd as Extract<SidecarCommand, { method: "initialize" }>)
            .params as Extract<SidecarCommand, { method: "initialize" }>["params"] & {
            readonly localCredentials?: LocalCredentialsPayload;
          };
          if (!p || typeof p.appDataDir !== "string" || !p.appDataDir.trim()) {
            throw new Error("initialize requires appDataDir");
          }
          if (p.protocolVersion !== 1) {
            throw new Error(
              `Unsupported protocolVersion: ${String(p.protocolVersion)}`,
            );
          }
          const appDataDir = path.resolve(p.appDataDir);
          resolvedPath = p.resolvedPath ?? process.env["PATH"] ?? "";
          providerOverrides = { ...(p.providerOverrides ?? {}) };

          await closeThreadRuntime();

          store = await ThreadStore.open({
            dbPath: path.join(appDataDir, "threads.db"),
            blobsDir: path.join(appDataDir, "blobs"),
          });
          ledger = new ProcessLedger(store);
          await ledger.reapOrphanedChildren();
          localRuntime.setProcessLedger(ledger);

          connectionRegistry = new WorkspaceConnectionRegistry({ store });
          await connectionRegistry.hydrateFromStore();
          const activeStore = store;
          unsubscribeRevocation = connectionRegistry.onRevocation((ev) => {
            void activeStore
              .listThreads({
                workspaceConnectionId: ev.workspaceConnectionId,
                includeArchived: true,
              })
              .then((threads) => {
                const threadIds = threads.map((t) => t.id);
                emit({
                  type: "event",
                  event: "thread_subscription_revoked",
                  payload: {
                    threadIds,
                    workspaceConnectionId: ev.workspaceConnectionId,
                    reason: ev.reason,
                  },
                });
              })
              .catch(() => {});
          });

          gateway = new SemanticMcpGateway({
            registry: connectionRegistry,
            store,
            hooks: {
              onThreadEvent(payload) {
                emit({
                  type: "event",
                  event: "thread_event",
                  payload,
                });
              },
              async onPendingApprovalCreated(ev) {
                if (!threadHost) return;
                const client = connectionRegistry?.getClient(
                  ev.workspaceConnectionId,
                );
                if (!client) {
                  logDiagnostic(
                    `Skipping workspace_approval_link for ${ev.approvalId}: workspace '${ev.workspaceConnectionId}' is not connected`,
                  );
                  return;
                }
                const rawApproval = await client
                  .callAction<unknown>("workspace.approval.get", {
                    id: ev.approvalId,
                  })
                  .catch(() => null);
                const approval = normalizeWorkspaceApproval(rawApproval);
                if (
                  !approval ||
                  !isActiveApprovalStatus(approval.status) ||
                  typeof approval.version !== "number" ||
                  !Number.isInteger(approval.version)
                ) {
                  logDiagnostic(
                    `Skipping workspace_approval_link for ${ev.approvalId}: authoritative pending approval with numeric version unavailable`,
                  );
                  return;
                }
                const approvalInputSummary =
                  approval.input &&
                  typeof approval.input === "object" &&
                  !Array.isArray(approval.input)
                    ? (approval.input as Record<string, unknown>)
                    : {};
                await threadHost.attachWorkspaceApprovalLink({
                  threadId: ev.threadId,
                  sourceTurnId: ev.turnId,
                  workspaceConnectionId: ev.workspaceConnectionId,
                  workspaceName: ev.workspaceName,
                  approvalId: approval.id || ev.approvalId,
                  canonicalAction: approval.action,
                  viaTool: ev.viaTool,
                  riskTier: approval.riskTier,
                  inputSummary: approvalInputSummary,
                  expectedVersion: approval.version,
                  approvalStatus: approval.status,
                  ...(approval.vetoExpiresAt !== undefined
                    ? { vetoExpiresAt: approval.vetoExpiresAt }
                    : {}),
                });
              },
              onDiagnostic(message) {
                logDiagnostic(message);
              },
            },
          });
          await gateway.start();

          runner.setProcessLedger(ledger);
          runner.setThreadStore(store);
          runner.setGateway(gateway);
          runner.setConnectionRegistry(connectionRegistry);
          runner.setCliCommands(toCliCommandOverrides(providerOverrides));
          runner.setVerifyDeviceGrant(async (req) => {
            if (!store || !connectionRegistry) return false;
            const conn = connectionRegistry.getConnection(req.workspaceId);
            if (!conn || conn.status !== "connected" || !conn.memberId) {
              return false;
            }
            const primary = await store.getActiveDeviceExecutionGrant({
              workspaceId: conn.installationId || conn.id,
              memberId: conn.memberId,
              scheduleId: req.scheduleId,
              commandIdentity: req.commandIdentity,
              workingDir: req.workingDir,
              configVersion: req.configVersion,
            });
            if (primary && primary.status === "active") {
              return true;
            }
            if (conn.installationId && conn.installationId !== conn.id) {
              const byConnId = await store.getActiveDeviceExecutionGrant({
                workspaceId: conn.id,
                memberId: conn.memberId,
                scheduleId: req.scheduleId,
                commandIdentity: req.commandIdentity,
                workingDir: req.workingDir,
                configVersion: req.configVersion,
              });
              return Boolean(byConnId && byConnId.status === "active");
            }
            return false;
          });
          await runner.hydratePausedCheckpointsFromStore();

          sessionPool = new SessionPool({
            processLedger: ledger,
            onEvict: (ev) => {
              gateway?.revokeSession(ev.sessionId);
            },
          });

          providerRegistry = new ProviderRegistry({
            processLedger: ledger,
            sessionPool,
            ...(fakeDriverEnabled ? { includeFakeDriver: true } : {}),
          });
          if (p.byokCredentials && typeof p.byokCredentials === "object") {
            for (const key of ["anthropic", "openai", "google"] as const) {
              const val = p.byokCredentials[key];
              if (typeof val === "string" && val.trim()) {
                byokCredentials[key] = val.trim();
              } else if (val === null) {
                delete byokCredentials[key];
              }
            }
          }
          providerRegistry.setByokCredentials({
            anthropic: byokCredentials.anthropic ?? null,
            openai: byokCredentials.openai ?? null,
            google: byokCredentials.google ?? null,
          });

          threadHost = new ThreadHost({
            store,
            appDataDir,
            drivers: providerRegistry.getDriversMap(),
            connectionRegistry,
            gateway,
            sessionPool,
            grantedFolders: p.grantedFolders ?? [],
            ...(p.scopedGrantedFolders !== undefined
              ? { scopedGrantedFolders: p.scopedGrantedFolders }
              : {}),
            resolvedPath,
            providerOverrides,
            clampCallerPolicy: true,
            hooks: {
              onStreamDelta(payload) {
                emit({
                  type: "event",
                  event: "stream_delta",
                  payload,
                });
              },
              onThreadEvent(payload) {
                emit({
                  type: "event",
                  event: "thread_event",
                  payload,
                });
              },
              onThreadNotification(payload) {
                emit({
                  type: "event",
                  event: "thread_notification",
                  payload: {
                    ...payload,
                    title: sanitizeNotificationText(payload.title, 80) || "OwnEverything",
                    body: sanitizeNotificationText(payload.body, 140) || "Update",
                  },
                });
              },
              onThreadSubscriptionsRevoked(threadIds, workspaceConnectionId) {
                emit({
                  type: "event",
                  event: "thread_subscription_revoked",
                  payload: {
                    threadIds,
                    ...(workspaceConnectionId !== undefined
                      ? { workspaceConnectionId }
                      : {}),
                  },
                });
              },
              onWorkspaceThreadUpdated(workspaceConnectionId, thread) {
                emit({
                  type: "event",
                  event: "workspace_thread_updated",
                  payload: {
                    workspaceConnectionId,
                    thread,
                  },
                });
              },
              onWorkspaceThreadRemoved(workspaceConnectionId, threadId) {
                emit({
                  type: "event",
                  event: "workspace_thread_removed",
                  payload: {
                    workspaceConnectionId,
                    threadId,
                  },
                });
              },
              onActiveTurnsChanged(activeTurnsCount) {
                emit({
                  type: "event",
                  event: "active_turns",
                  payload: { activeTurnsCount, count: activeTurnsCount },
                });
              },
              onDiagnostic(message) {
                logDiagnostic(message);
              },
            },
          });
          runner.setThreadHost(threadHost);

          githubClient = new DesktopGitHubClient({
            getConnection: (wsId) =>
              connectionRegistry?.getConnection(wsId) ?? null,
            getClient: (wsId) => connectionRegistry?.getClient(wsId) ?? null,
            getEnabledApps: (wsId) => enabledAppsByWorkspace.get(wsId) ?? null,
            listLocalRepositories: async (wsId) => {
              if (!threadHost) return [];
              const res = await threadHost.listRepositories({
                workspaceConnectionId: wsId,
              });
              return res.repositories;
            },
            getThreadGitContext: async (threadId, workspaceConnectionId) => {
              if (!threadHost) return null;
              return threadHost.getThreadGitContext(
                threadId,
                workspaceConnectionId,
              );
            },
          });

          const workspaces = p.workspaces ?? [];
          const grantedFolders = p.grantedFolders ?? [];
          if (p.workspaces) {
            await syncConnections(workspaces);
          }

          const localStatus = localRuntime.getStatus();
          if (localStatus.running && localStatus.origin && connectionRegistry) {
            localConnectInFlight += 1;
            try {
              await connectionRegistry.connectLocal({
                baseUrl: localStatus.origin,
                name: "Local Mode",
                installationId: p.localCredentials?.installationId ?? null,
                personalToken: p.localCredentials?.personalToken ?? null,
                ownerEmail: p.localCredentials?.ownerEmail ?? null,
                ownerPassword: p.localCredentials?.ownerPassword ?? null,
              });
            } finally {
              localConnectInFlight -= 1;
            }
          }

          await threadHost.reconcileOnBoot();

          if (
            p.workspaces !== undefined ||
            p.grantedFolders !== undefined ||
            p.scopedGrantedFolders !== undefined
          ) {
            await runner.syncWorkspaces(
              workspaces,
              grantedFolders,
              p.scopedGrantedFolders,
            );
          }
          if (localStatus.running && localStatus.origin && connectionRegistry) {
            registerLocalWithRunner();
          }

          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: {
              ok: true,
              protocolVersion: 1,
              gatewayPort: gateway.port,
            },
          });
          break;
        }
        case "system_wake": {
          if (connectionRegistry) {
            const conns = connectionRegistry.listConnections();
            await Promise.allSettled(
              conns.map((c) => refreshConnectionIfEligible(c.id)),
            );
            registerLocalWithRunner();
          }
          await runner.wakeAll().catch((err) => {
            logDiagnostic(
              `Wake all failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "provider.list": {
          const baseProviders = threadHost
            ? threadHost.listDrivers()
            : providerRegistry
              ? providerRegistry.listCapabilities()
              : [new FakeDriver().capabilities];
          const catalogs = providerRegistry
            ? providerRegistry.getCachedCatalogsSync()
            : {};
          const providers = providerRegistry
            ? baseProviders.map((caps) =>
                mergeDiscoveryIntoCapabilities(caps, catalogs[caps.id]),
              )
            : baseProviders;
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { providers, catalogs },
          });
          break;
        }
        case "provider.probe": {
          const params = (cmd.params ?? {}) as {
            readonly providerId?: string;
            readonly forceRefresh?: boolean;
          };
          const reg = providerRegistry ?? new ProviderRegistry();
          if (params.providerId) {
            const driver = reg.getDriver(params.providerId);
            if (!driver) {
              throw new Error(`Unknown provider driver: ${params.providerId}`);
            }
            const { catalogs, providers: discoveredCaps } =
              await reg.discoverModels(resolvedPath, providerOverrides, {
                providerId: params.providerId,
                ...(params.forceRefresh !== undefined
                  ? { forceRefresh: params.forceRefresh }
                  : {}),
              });
            const caps =
              discoveredCaps.find((c) => c.id === params.providerId) ??
              driver.capabilities;
            const entryHealth = catalogs[params.providerId]?.health;
            const health = {
              ...(entryHealth ??
                (await driver.probe(
                  resolvedPath,
                  providerOverrides[params.providerId],
                ))),
              overridePath: providerOverrides[params.providerId] ?? null,
            };
            emit({
              type: "response",
              id: cmdId,
              ok: true,
              result: {
                probes: { [driver.capabilities.id]: health },
                providers: [{ capabilities: caps, health }],
                overrides: { ...providerOverrides },
                catalogs,
              },
            });
          } else {
            const { catalogs, providers: discoveredCaps } =
              await reg.discoverModels(resolvedPath, providerOverrides, {
                ...(params.forceRefresh !== undefined
                  ? { forceRefresh: params.forceRefresh }
                  : {}),
              });
            const probes = Object.fromEntries(
              reg.listDrivers().map((d) => {
                const id = d.capabilities.id;
                const h = catalogs[id]?.health;
                return [
                  id,
                  {
                    ...(h ?? {
                      available: false,
                      version: null,
                      binaryPath: null,
                      errorCode: "PROTOCOL_ERROR",
                      error: "Probe unavailable",
                    }),
                    overridePath: providerOverrides[id] ?? null,
                  },
                ];
              }),
            );
            const providers = discoveredCaps.map((caps) => ({
              capabilities: caps,
              health: probes[caps.id]!,
            }));
            emit({
              type: "response",
              id: cmdId,
              ok: true,
              result: {
                probes,
                providers,
                overrides: { ...providerOverrides },
                catalogs,
              },
            });
          }
          break;
        }
        case "provider.listModels": {
          const params = (cmd.params ?? {}) as {
            readonly providerId?: string;
            readonly forceRefresh?: boolean;
          };
          const reg = providerRegistry ?? new ProviderRegistry();
          const { catalogs, providers } = await reg.discoverModels(
            resolvedPath,
            providerOverrides,
            {
              ...(params.providerId ? { providerId: params.providerId } : {}),
              ...(params.forceRefresh !== undefined
                ? { forceRefresh: params.forceRefresh }
                : {}),
            },
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { catalogs, providers },
          });
          break;
        }
        case "provider.usage": {
          const params = (cmd.params ?? {}) as { readonly providerId?: string };
          const providerId = params.providerId?.trim() || "agy";
          const reg = providerRegistry ?? new ProviderRegistry();
          if (providerId === "agy") {
            const agyDriver = reg.getDriver("agy") as GeminiAcpDriver | undefined;
            if (!agyDriver) {
              throw new Error("Driver 'agy' is not registered");
            }
            try {
              const report = await agyDriver.probeUsage(
                resolvedPath,
                providerOverrides["agy"],
              );
              const snapshot = agyDriver.getUsageSnapshot?.() ?? null;
              emit({
                type: "response",
                id: cmdId,
                ok: true,
                result: { providerId: "agy", report, snapshot, error: null },
              });
            } catch (err) {
              const snapshot = agyDriver.getUsageSnapshot?.() ?? null;
              emit({
                type: "response",
                id: cmdId,
                ok: true,
                result: {
                  providerId: "agy",
                  report: null,
                  snapshot,
                  error: err instanceof Error ? err.message : String(err),
                },
              });
            }
          } else if (providerId === "codex" || providerId === "claude") {
            const driver = reg.getDriver(providerId);
            if (!driver) {
              throw new Error(`Driver '${providerId}' is not registered`);
            }
            const snapshot = driver.getUsageSnapshot?.() ?? null;
            emit({
              type: "response",
              id: cmdId,
              ok: true,
              result: { providerId, report: null, snapshot, error: null },
            });
          } else {
            throw new Error(`Usage probe not supported for provider '${providerId}'`);
          }
          break;
        }
        case "connection.list": {
          const connections = await listPublicConnections();
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { connections },
          });
          break;
        }
        case "connection.refresh": {
          const params = (cmd.params ?? {}) as { readonly connectionId?: string };
          if (connectionRegistry) {
            if (params.connectionId) {
              await refreshConnectionIfEligible(params.connectionId);
            } else {
              const conns = connectionRegistry.listConnections();
              await Promise.allSettled(
                conns.map((c) => refreshConnectionIfEligible(c.id)),
              );
            }
          }
          const connections = await listPublicConnections();
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { connections },
          });
          break;
        }
        case "thread.list": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.list" }>;
          const threads = await host.listThreads(c.params ?? {});
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { threads },
          });
          break;
        }
        case "thread.get": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.get" }>;
          const snapshot = await host.getThreadSnapshot(
            c.params.threadId,
            c.params.messageLimit !== undefined
              ? { messageLimit: c.params.messageLimit }
              : undefined,
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { snapshot },
          });
          break;
        }
        case "thread.getMessages": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.getMessages" }>;
          const result = await host.getMessages(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.getEvents": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.getEvents" }>;
          const result = await host.getEvents(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.getMessageBlob": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.getMessageBlob" }
          >;
          const result = await host.getMessageBlob(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "workspace.subscribe": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "workspace.subscribe" }
          >;
          const result = await host.subscribeWorkspace(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "workspace.unsubscribe": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "workspace.unsubscribe" }
          >;
          const result = await host.unsubscribeWorkspace(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.createAndSend": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.createAndSend" }
          >;
          const confirmEscalation = assertOptionalBoolean(
            c.params.confirmEscalation,
            "confirmEscalation",
          );
          const result = await host.createAndSend({
            ...c.params,
            ...(confirmEscalation !== undefined ? { confirmEscalation } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.create": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.create" }>;
          const confirmEscalation = assertOptionalBoolean(
            c.params.confirmEscalation,
            "confirmEscalation",
          );
          const { id: _ignoredId, ...safeParams } = c.params as typeof c.params & {
            readonly id?: unknown;
          };
          const created = await host.createThread({
            ...safeParams,
            ...(confirmEscalation !== undefined ? { confirmEscalation } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: created,
          });
          break;
        }
        case "thread.archive": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.archive" }>;
          const archived = assertOptionalBoolean(c.params.archived, "archived");
          const removeWorktree = assertOptionalBoolean(
            c.params.removeWorktree,
            "removeWorktree",
          );
          const result = await host.archiveThread(
            c.params.threadId,
            archived,
            removeWorktree !== undefined ? { removeWorktree } : undefined,
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.updateEnvironment": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.updateEnvironment" }
          >;
          const confirmEscalation = assertOptionalBoolean(
            c.params.confirmEscalation,
            "confirmEscalation",
          );
          const result = await host.updateEnvironment({
            ...c.params,
            ...(confirmEscalation !== undefined ? { confirmEscalation } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.sendTurn": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.sendTurn" }>;
          const result = await host.sendTurn(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.interrupt": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.interrupt" }>;
          const result = await host.interrupt(c.params.threadId);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.subscribe": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.subscribe" }>;
          const result = await host.subscribe(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.unsubscribe": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.unsubscribe" }>;
          const result = await host.unsubscribe(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.enqueueFollowUp": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.enqueueFollowUp" }
          >;
          const result = await host.enqueueFollowUp(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.editQueuedInput":
        case "thread.queued.edit": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.editQueuedInput" }
          >;
          const result = await host.editQueuedInput(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.reorderQueuedInput":
        case "thread.queued.reorder": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.reorderQueuedInput" }
          >;
          const result = await host.reorderQueuedInput(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.cancelQueuedInput":
        case "thread.queued.cancel": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.cancelQueuedInput" }
          >;
          const result = await host.cancelQueuedInput(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.retargetQueuedInput": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.retargetQueuedInput" }
          >;
          const result = await host.retargetQueuedInput(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.resolveInteraction":
        case "thread.interaction.resolve": {
          const host = requireHost();
          const rawParams = (cmd.params ?? {}) as {
            readonly threadId: string;
            readonly interactionId: string;
            readonly decision: InteractionDecision;
            readonly input?: Record<string, unknown>;
            readonly note?: string;
          };
          const normalizedDecision: InteractionDecision =
            rawParams.decision === "deny" ? "reject" : rawParams.decision;
          const result = await host.resolveInteraction({
            ...rawParams,
            decision: normalizedDecision,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "deviceGrant.list": {
          if (!store) {
            throw new Error("Sidecar is not initialized; call initialize first");
          }
          const params = (cmd.params ?? {}) as { readonly workspaceId?: string };
          const grants = await store.listDeviceExecutionGrants(
            params.workspaceId,
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { grants },
          });
          break;
        }
        case "deviceGrant.grant": {
          if (!store) {
            throw new Error("Sidecar is not initialized; call initialize first");
          }
          const params = (cmd.params ?? {}) as {
            readonly id?: string;
            readonly workspaceId: string;
            readonly memberId?: string;
            readonly scheduleId: string;
            readonly commandIdentity: string;
            readonly workingDir: string;
            readonly configVersion: string;
            readonly environmentId?: string | null;
          };
          const conn = connectionRegistry?.getConnection(params.workspaceId);
          const resolvedMemberId =
            params.memberId?.trim() || conn?.memberId || "";
          if (!resolvedMemberId) {
            throw new Error(
              `Cannot create device grant: memberId could not be resolved for workspace "${params.workspaceId}"`,
            );
          }
          let validatedEnvironmentId: string | null = null;
          if (
            params.environmentId !== undefined &&
            params.environmentId !== null
          ) {
            if (typeof params.environmentId !== "string") {
              throw new SidecarRpcError(
                "INVALID_ARGUMENT",
                "environmentId must be a string or null",
              );
            }
            const trimmedEnvId = params.environmentId.trim();
            if (trimmedEnvId) {
              if (trimmedEnvId === BUILTIN_WORKSPACE_ONLY_ENV_ID) {
                validatedEnvironmentId = BUILTIN_WORKSPACE_ONLY_ENV_ID;
              } else if (isBuiltinEnvironmentId(trimmedEnvId)) {
                throw new SidecarRpcError(
                  "NOT_FOUND",
                  `Workspace environment '${trimmedEnvId}' was not found`,
                );
              } else if (isAutoRepoEnvironmentId(trimmedEnvId)) {
                const repoId = extractRepoIdFromAutoEnvironmentId(trimmedEnvId);
                const repos = await store.listWorkspaceRepositories(
                  params.workspaceId,
                  resolvedMemberId,
                  { includeArchived: false },
                );
                if (!repoId || !repos.some((r) => r.repository.id === repoId)) {
                  throw new SidecarRpcError(
                    "NOT_FOUND",
                    `Workspace environment '${trimmedEnvId}' was not found`,
                  );
                }
                validatedEnvironmentId = trimmedEnvId;
              } else {
                const env = await store.getWorkspaceEnvironment({
                  workspaceConnectionId: params.workspaceId,
                  memberId: resolvedMemberId,
                  environmentId: trimmedEnvId,
                });
                if (!env || env.archivedAt !== null) {
                  throw new SidecarRpcError(
                    "NOT_FOUND",
                    `Workspace environment '${trimmedEnvId}' was not found or is archived`,
                  );
                }
                validatedEnvironmentId = env.id;
              }
            }
          }
          const grant = await store.upsertDeviceExecutionGrant({
            id: params.id?.trim() || `dg-${randomUUID()}`,
            workspaceId: params.workspaceId,
            memberId: resolvedMemberId,
            scheduleId: params.scheduleId,
            commandIdentity: params.commandIdentity,
            workingDir: params.workingDir,
            configVersion: params.configVersion,
            environmentId: validatedEnvironmentId,
            status: "active",
            grantedAt: new Date().toISOString(),
            invalidatedAt: null,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { grant },
          });
          break;
        }
        case "deviceGrant.revoke": {
          if (!store) {
            throw new Error("Sidecar is not initialized; call initialize first");
          }
          const params = (cmd.params ?? {}) as {
            readonly grantId?: string;
            readonly id?: string;
            readonly workspaceId?: string;
            readonly scheduleId?: string;
          };
          const grantId = params.grantId?.trim() || params.id?.trim();
          if (grantId) {
            await store.revokeDeviceExecutionGrant(grantId);
            emit({
              type: "response",
              id: cmdId,
              ok: true,
              result: { ok: true },
            });
            break;
          }
          if (params.workspaceId && params.scheduleId) {
            const inv = await store.invalidateDeviceExecutionGrants(
              params.workspaceId,
              params.scheduleId,
            );
            emit({
              type: "response",
              id: cmdId,
              ok: true,
              result: { ok: true, invalidated: inv.invalidated },
            });
            break;
          }
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { ok: true },
          });
          break;
        }
        case "thread.setDraft": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.setDraft" }>;
          const result = await host.setDraft(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.markRead": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.markRead" }>;
          const result = await host.markRead(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.setViewState": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.setViewState" }
          >;
          const result = await host.setViewState(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.search": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.search" }>;
          const results = await host.searchThreads(c.params ?? { query: "" });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { results },
          });
          break;
        }
        case "thread.attachment.save": {
          const host = requireHost();
          const p = (cmd.params ?? {}) as {
            readonly threadId: string;
            readonly name: string;
            readonly mimeType: string;
            readonly dataBase64?: string;
            readonly base64?: string;
          };
          const result = await host.saveAttachment({
            threadId: p.threadId,
            name: p.name,
            mimeType: p.mimeType,
            dataBase64: p.dataBase64 ?? p.base64 ?? "",
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.attachment.delete": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.attachment.delete" }
          >;
          const result = await host.deleteAttachment(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "draft.get": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "draft.get" }>;
          const result = await host.getComposeDraft(
            c.params.workspaceConnectionId,
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "draft.set": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "draft.set" }>;
          const useWorktree = assertOptionalBoolean(
            c.params.useWorktree,
            "useWorktree",
          );
          const result = await host.setComposeDraft({
            ...c.params,
            ...(useWorktree !== undefined ? { useWorktree } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "draft.attachment.save": {
          const host = requireHost();
          const p = (cmd.params ?? {}) as {
            readonly workspaceConnectionId: string;
            readonly draftId: string;
            readonly name: string;
            readonly mimeType: string;
            readonly dataBase64?: string;
            readonly base64?: string;
          };
          const result = await host.stageDraftAttachment({
            workspaceConnectionId: p.workspaceConnectionId,
            draftId: p.draftId,
            name: p.name,
            mimeType: p.mimeType,
            dataBase64: p.dataBase64 ?? p.base64 ?? "",
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "draft.attachment.delete": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "draft.attachment.delete" }
          >;
          const result = await host.deleteDraftAttachment(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "defaults.get": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "defaults.get" }>;
          const result = await host.getComposerDefaults(
            c.params.workspaceConnectionId,
          );
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "defaults.set": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "defaults.set" }>;
          const preferWorktree = assertOptionalBoolean(
            c.params.preferWorktree,
            "preferWorktree",
          );
          const autoAcceptEditsOptIn = assertOptionalBoolean(
            c.params.autoAcceptEditsOptIn,
            "autoAcceptEditsOptIn",
          );
          const result = await host.setComposerDefaults({
            ...c.params,
            ...(preferWorktree !== undefined ? { preferWorktree } : {}),
            ...(autoAcceptEditsOptIn !== undefined
              ? { autoAcceptEditsOptIn }
              : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.list": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "env.list" }>;
          const includeArchived = assertOptionalBoolean(
            c.params.includeArchived,
            "includeArchived",
          );
          const result = await host.listWorkspaceEnvironments({
            ...c.params,
            ...(includeArchived !== undefined ? { includeArchived } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.create": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "env.create" }>;
          const result = await host.createWorkspaceEnvironment(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.update": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "env.update" }>;
          const result = await host.updateWorkspaceEnvironment(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.archive": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "env.archive" }>;
          const archived = assertOptionalBoolean(
            c.params.archived,
            "archived",
          );
          const result = await host.archiveWorkspaceEnvironment({
            ...c.params,
            ...(archived !== undefined ? { archived } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.projectDefault.list": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "env.projectDefault.list" }
          >;
          const result = await host.listProjectDefaultEnvironments(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "env.projectDefault.set": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "env.projectDefault.set" }
          >;
          const result = await host.setProjectDefaultEnvironment(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.list": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "repo.list" }>;
          const result = await host.listRepositories(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.registerLocal": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "repo.registerLocal" }
          >;
          const confirmAmbiguousRemote = assertOptionalBoolean(
            c.params.confirmAmbiguousRemote,
            "confirmAmbiguousRemote",
          );
          const result = await host.registerLocalRepository({
            ...c.params,
            ...(confirmAmbiguousRemote !== undefined
              ? { confirmAmbiguousRemote }
              : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.update": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "repo.update" }>;
          const archive = assertOptionalBoolean(c.params.archive, "archive");
          const result = await host.updateRepository({
            ...c.params,
            ...(archive !== undefined ? { archive } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.removeCheckout": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "repo.removeCheckout" }
          >;
          const result = await host.removeRepositoryCheckout(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.ghProbe": {
          const host = requireHost();
          const result = await host.ghProbe();
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.ghList": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "repo.ghList" }>;
          const result = await host.ghList(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "repo.ghClone": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "repo.ghClone" }>;
          const result = await host.ghClone(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.spawnChild": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.spawnChild" }
          >;
          const confirmEscalation = assertOptionalBoolean(
            c.params.confirmEscalation,
            "confirmEscalation",
          );
          const result = await host.spawnChildThread({
            parentThreadId: c.params.parentThreadId,
            spec: c.params.spec,
            confirmEscalation: confirmEscalation === true,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.spawnBatch": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.spawnBatch" }
          >;
          const confirmEscalation = assertOptionalBoolean(
            c.params.confirmEscalation,
            "confirmEscalation",
          );
          const result = await host.spawnBatch({
            parentThreadId: c.params.parentThreadId,
            idempotencyKey: c.params.idempotencyKey,
            specs: c.params.specs,
            ...(c.params.maxConcurrency !== undefined
              ? { maxConcurrency: c.params.maxConcurrency }
              : {}),
            confirmEscalation: confirmEscalation === true,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.setLead": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.setLead" }
          >;
          const isLead = assertOptionalBoolean(c.params.isLead, "isLead");
          if (isLead === undefined) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "isLead must be a boolean",
            );
          }
          const result = await host.setThreadLead({
            threadId: c.params.threadId,
            isLead,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.setResolution": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.setResolution" }
          >;
          const result = await host.setThreadResolution(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.listChildren": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.listChildren" }
          >;
          const includeArchived = assertOptionalBoolean(
            c.params.includeArchived,
            "includeArchived",
          );
          const result = await host.listChildren({
            parentThreadId: c.params.parentThreadId,
            ...(includeArchived !== undefined ? { includeArchived } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.attachRecord": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.attachRecord" }
          >;
          const result = await host.attachRecord(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.status": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<SidecarCommand, { method: "github.status" }>;
          const result = await gh.getStatus(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.connectStart": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.connectStart" }
          >;
          const result = await gh.connectStart(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.selectRepos": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.selectRepos" }
          >;
          const autoLink = assertOptionalBoolean(
            c.params.autoLink,
            "autoLink",
          );
          const result = await gh.selectRepos({
            ...c.params,
            ...(autoLink !== undefined ? { autoLink } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.setSync": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.setSync" }
          >;
          const syncEnabled = assertOptionalBoolean(
            c.params.syncEnabled,
            "syncEnabled",
          );
          if (syncEnabled === undefined) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "syncEnabled must be a boolean",
            );
          }
          const result = await gh.setSync({
            workspaceConnectionId: c.params.workspaceConnectionId,
            syncEnabled,
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.disconnect": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.disconnect" }
          >;
          const result = await gh.disconnect(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.syncThreadPr": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.syncThreadPr" }
          >;
          const result = await gh.syncThreadPr(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "github.discover": {
          const gh = requireGitHubClient();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "github.discover" }
          >;
          const result = await gh.discover(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "git.inspectRepo": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "git.inspectRepo" }>;
          const includeStatus = assertOptionalBoolean(
            c.params.includeStatus,
            "includeStatus",
          );
          const result = await host.inspectRepo(c.params.folderPath, {
            ...(includeStatus !== undefined ? { includeStatus } : {}),
            ...(c.params.workspaceConnectionId !== undefined
              ? { workspaceConnectionId: c.params.workspaceConnectionId }
              : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.gitStatus": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.gitStatus" }>;
          const result = await host.gitStatus(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.gitDiff": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.gitDiff" }>;
          const result = await host.gitDiff(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.gitStage": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.gitStage" }>;
          const all = assertOptionalBoolean(c.params.all, "all");
          const result = await host.gitStage({
            ...c.params,
            ...(all !== undefined ? { all } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.gitUnstage": {
          const host = requireHost();
          const c = cmd as Extract<SidecarCommand, { method: "thread.gitUnstage" }>;
          const all = assertOptionalBoolean(c.params.all, "all");
          const result = await host.gitUnstage({
            ...c.params,
            ...(all !== undefined ? { all } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.gitRevertFile": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.gitRevertFile" }
          >;
          const includeUntracked = assertOptionalBoolean(
            c.params.includeUntracked,
            "includeUntracked",
          );
          const result = await host.gitRevertFile({
            ...c.params,
            ...(includeUntracked !== undefined ? { includeUntracked } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.worktree.inspect": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.worktree.inspect" }
          >;
          const result = await host.inspectWorktree(c.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "thread.worktree.remove": {
          const host = requireHost();
          const c = cmd as Extract<
            SidecarCommand,
            { method: "thread.worktree.remove" }
          >;
          const force = assertOptionalBoolean(c.params.force, "force");
          const result = await host.removeWorktree({
            ...c.params,
            ...(force !== undefined ? { force } : {}),
          });
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result,
          });
          break;
        }
        case "set_byok_credentials": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "set_byok_credentials" }
          >;
          const incoming = c.params?.credentials;
          if (incoming && typeof incoming === "object") {
            for (const key of ["anthropic", "openai", "google"] as const) {
              if (!Object.hasOwn(incoming, key)) continue;
              const val = incoming[key];
              if (typeof val === "string" && val.trim()) {
                byokCredentials[key] = val.trim();
              } else {
                delete byokCredentials[key];
              }
            }
          }
          providerRegistry?.setByokCredentials({
            anthropic: byokCredentials.anthropic ?? null,
            openai: byokCredentials.openai ?? null,
            google: byokCredentials.google ?? null,
          });
          providerRegistry?.invalidateDiscoveryCache("byok");
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "sync_workspaces": {
          const c = cmd as Extract<SidecarCommand, { method: "sync_workspaces" }>;
          await syncConnections(c.params.workspaces);
          await threadHost?.setGrantedFolders(
            c.params.grantedFolders,
            c.params.scopedGrantedFolders,
          );
          await runner.syncWorkspaces(
            c.params.workspaces,
            c.params.grantedFolders,
            c.params.scopedGrantedFolders,
          );
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "set_granted_folders": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "set_granted_folders" }
          >;
          await threadHost?.setGrantedFolders(
            c.params.grantedFolders,
            c.params.scopedGrantedFolders,
          );
          runner.setGrantedFolders(
            c.params.grantedFolders,
            c.params.scopedGrantedFolders,
          );
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "set_provider_overrides": {
          const p = (cmd.params ?? {}) as {
            readonly providerOverrides?: Record<string, string>;
            readonly resolvedPath?: string;
          };
          if (typeof p.resolvedPath === "string") {
            resolvedPath = p.resolvedPath;
          }
          if (p.providerOverrides && typeof p.providerOverrides === "object") {
            providerOverrides = { ...p.providerOverrides };
          }
          threadHost?.setBinaryResolution(resolvedPath, providerOverrides);
          providerRegistry?.invalidateDiscoveryCache();
          runner.setCliCommands(toCliCommandOverrides(providerOverrides));
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "probe_clis": {
          const result = await runner.probeCliPresets();
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_approvals": {
          const c = cmd as Extract<SidecarCommand, { method: "list_approvals" }>;
          const targetWsId = c.params?.workspaceId;
          let result: ApprovalWithWorkspace[];
          if (
            targetWsId &&
            (targetWsId === "local" || !knownWorkspaceIds.has(targetWsId))
          ) {
            const conn = connectionRegistry?.getConnection(targetWsId);
            const client = connectionRegistry?.getClient(targetWsId);
            const localValid =
              targetWsId !== "local" ||
              (conn !== null &&
                conn !== undefined &&
                isManagedLocalRunningForOrigin(conn.baseUrl));
            if (!conn || conn.status !== "connected" || !client || !localValid) {
              result = [];
            } else {
              const approvals = await fetchWorkspaceApprovalsMerged(client, 50);
              result = approvals.map((approval) => ({
                workspaceId: conn.id,
                workspaceName: conn.name || "Local Mode",
                approval,
              }));
            }
          } else if (targetWsId) {
            result = await runner.listApprovals(targetWsId);
          } else {
            const pairedApprovals = await runner.listApprovals();
            const extraApprovals: ApprovalWithWorkspace[] = [];
            if (connectionRegistry) {
              for (const conn of connectionRegistry.listConnections()) {
                if (
                  knownWorkspaceIds.has(conn.id) ||
                  conn.status !== "connected" ||
                  (conn.id === "local" &&
                    !isManagedLocalRunningForOrigin(conn.baseUrl))
                ) {
                  continue;
                }
                const client = connectionRegistry.getClient(conn.id);
                if (!client) continue;
                try {
                  const approvals = await fetchWorkspaceApprovalsMerged(client, 50);
                  for (const approval of approvals) {
                    extraApprovals.push({
                      workspaceId: conn.id,
                      workspaceName: conn.name || "Local Mode",
                      approval,
                    });
                  }
                } catch (err) {
                  logDiagnostic(
                    `Local/registry approval list failed for ${conn.id}: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                }
              }
            }
            result = [...extraApprovals, ...pairedApprovals];
          }
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "resolve_approval": {
          const c = cmd as Extract<SidecarCommand, { method: "resolve_approval" }>;
          const decision = c.params?.decision as WorkspaceApprovalDecision;
          if (
            decision !== "approve" &&
            decision !== "reject" &&
            decision !== "veto" &&
            decision !== "run_now"
          ) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "Approval decision must be 'approve', 'reject', 'veto', or 'run_now'",
            );
          }
          if (
            typeof c.params.expectedVersion !== "number" ||
            !Number.isInteger(c.params.expectedVersion) ||
            c.params.expectedVersion < 1
          ) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "Approval resolution requires the displayed expectedVersion",
            );
          }
          const expectedVersion = c.params.expectedVersion;
          let result: unknown;
          try {
            if (!knownWorkspaceIds.has(c.params.workspaceId)) {
              const client = connectionRegistry?.getClient(
                c.params.workspaceId,
              );
              if (!client) {
                throw new Error(
                  `Workspace connection '${c.params.workspaceId}' is not connected`,
                );
              }
              const action =
                decision === "approve"
                  ? "workspace.approval.approve"
                  : decision === "reject"
                    ? "workspace.approval.reject"
                    : decision === "veto"
                      ? "workspace.approval.veto"
                      : "workspace.approval.runNow";
              try {
                result = await client.callAction(
                  action,
                  {
                    id: c.params.approvalId,
                    expectedVersion,
                    ...(c.params.note ? { note: c.params.note } : {}),
                  },
                  `desktop-approval:${c.params.approvalId}:${decision}`,
                );
              } catch (actionErr) {
                if (
                  (decision === "veto" || decision === "run_now") &&
                  isUnsupportedActionError(actionErr)
                ) {
                  throw new SidecarRpcError(
                    "UNSUPPORTED_ACTION",
                    `Workspace server does not support ${action}; open in the workspace app to manage this approval.`,
                  );
                }
                throw actionErr;
              }
              emit({
                type: "event",
                event: "invalidation",
                payload: {
                  workspaceId: c.params.workspaceId,
                  hint: {
                    organizationId: c.params.workspaceId,
                    module: "workspace",
                    entity: "approval",
                    id: c.params.approvalId,
                    kind: "updated",
                  },
                },
              });
            } else {
              result = await runner.resolveApproval({
                ...c.params,
                decision,
                expectedVersion,
              });
            }
          } catch (err) {
            const isVersionConflict =
              (err instanceof WorkspaceActionError &&
                (err.status === 409 ||
                  err.code === "CONFLICT" ||
                  err.code === "VERSION_CONFLICT")) ||
              (err instanceof Error &&
                /version conflict|approval changed|already resolved|conflict/i.test(
                  err.message,
                ));
            if (isVersionConflict && threadHost) {
              const client = connectionRegistry?.getClient(
                c.params.workspaceId,
              );
              const latestRaw = client
                ? await client
                    .callAction<WorkspaceApproval>("workspace.approval.get", {
                      id: c.params.approvalId,
                    })
                    .catch(() => null)
                : null;
              const latest = normalizeWorkspaceApproval(latestRaw);
              if (latest) {
                await threadHost
                  .refreshWorkspaceApprovalLink({
                    workspaceId: c.params.workspaceId,
                    approval: latest,
                  })
                  .catch(() => {});
              }
            }
            throw err;
          }
          await threadHost?.syncResolvedWorkspaceApproval({
            workspaceId: c.params.workspaceId,
            approvalId: c.params.approvalId,
            decision,
            ...(c.params.note !== undefined ? { note: c.params.note } : {}),
          });
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_automations": {
          const c = cmd as Extract<SidecarCommand, { method: "list_automations" }>;
          const result = await runner.listAutomations(c.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_runs": {
          const c = cmd as Extract<SidecarCommand, { method: "list_runs" }>;
          const result = await runner.listRuns(c.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "wake_workspace": {
          const c = cmd as Extract<SidecarCommand, { method: "wake_workspace" }>;
          await runner.wakeWorkspace(c.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "automation.trigger": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "automation.trigger" }
          >;
          const result = await runner.triggerAutomation(c.params);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "automation.pause": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "automation.pause" }
          >;
          const result = await runner.pauseAutomation(c.params);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "automation.resume": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "automation.resume" }
          >;
          const result = await runner.resumeAutomation(c.params);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "automation.runs": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "automation.runs" }
          >;
          const runs = await runner.listRuns(c.params?.workspaceId, {
            ...(c.params?.scheduleId !== undefined
              ? { scheduleId: c.params.scheduleId }
              : {}),
            ...(c.params?.limit !== undefined ? { limit: c.params.limit } : {}),
          });
          emit({ type: "response", id: cmdId, ok: true, result: { runs } });
          break;
        }
        case "start_local_workspace": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "start_local_workspace" }
          >;
          const p = c.params as StartLocalWorkspaceParams & {
            readonly localCredentials?: LocalCredentialsPayload;
          };
          const status = await localRuntime.start(p);
          let bootstrappedLocalCredentials:
            | {
                readonly installationId: string;
                readonly personalToken: string;
                readonly ownerEmail: string;
                readonly ownerPassword: string;
              }
            | undefined;

          if (status.running && status.origin) {
            if (connectionRegistry) {
              localConnectInFlight += 1;
              try {
                await connectionRegistry.connectLocal({
                  baseUrl: status.origin,
                  name: "Local Mode",
                  authSecret: p.authSecret,
                  installationId: p.localCredentials?.installationId ?? null,
                  personalToken: p.localCredentials?.personalToken ?? null,
                  ownerEmail: p.localCredentials?.ownerEmail ?? null,
                  ownerPassword: p.localCredentials?.ownerPassword ?? null,
                  onPersistCredentials: (creds) => {
                    bootstrappedLocalCredentials = creds;
                  },
                });
              } finally {
                localConnectInFlight -= 1;
              }
              registerLocalWithRunner();
            } else if (store) {
              await store.upsertConnection({
                id: "local",
                kind: "local",
                name: "Local Mode",
                baseUrl: status.origin,
                installationId: "local",
                memberId: "local-owner",
                memberRole: "owner",
                generation: 1,
                status: "connected",
                updatedAt: new Date().toISOString(),
              });
            }
          }
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: {
              ok: true,
              ...status,
              ...(bootstrappedLocalCredentials
                ? { bootstrappedLocalCredentials }
                : {}),
            },
          });
          break;
        }
        case "stop_local_workspace": {
          knownWorkspaceIds.delete("local");
          pendingOfflineRefreshes.delete("local");
          runner.setLocalWorkspace(null);
          gateway?.revokeConnectionSessions("local");
          try {
            if (connectionRegistry) {
              await connectionRegistry
                .markOffline("local", { clearToken: true })
                .catch((err) => {
                  logDiagnostic(
                    `Failed to persist local offline state during stop: ${
                      err instanceof Error ? err.message : String(err)
                    }`,
                  );
                });
            } else if (store) {
              const existingLocal = await store
                .getConnection("local")
                .catch(() => null);
              if (existingLocal) {
                await store
                  .upsertConnection({
                    ...existingLocal,
                    status: "offline",
                    updatedAt: new Date().toISOString(),
                  })
                  .catch((err) => {
                    logDiagnostic(
                      `Failed to persist local offline state during stop: ${
                        err instanceof Error ? err.message : String(err)
                      }`,
                    );
                  });
              }
            }
          } finally {
            await localRuntime.stop();
            await sessionPool?.evictByConnection("local").catch(() => {});
          }
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "get_local_status": {
          const status = localRuntime.getStatus();
          emit({ type: "response", id: cmdId, ok: true, result: status });
          break;
        }
        case "migrate_local_to_cloud": {
          const c = cmd as Extract<
            SidecarCommand,
            { method: "migrate_local_to_cloud" }
          >;
          const { migrateLocalToCloud } = await import("./cloud-migration.ts");
          const result = await migrateLocalToCloud(c.params, {
            stopLocalRuntime: async () => {
              knownWorkspaceIds.delete("local");
              pendingOfflineRefreshes.delete("local");
              runner.setLocalWorkspace(null);
              gateway?.revokeConnectionSessions("local");
              try {
                if (connectionRegistry) {
                  await connectionRegistry
                    .markOffline("local", { clearToken: true })
                    .catch((err) => {
                      logDiagnostic(
                        `Failed to persist local offline state during migration: ${
                          err instanceof Error ? err.message : String(err)
                        }`,
                      );
                    });
                }
              } finally {
                await localRuntime.stop();
                await sessionPool?.evictByConnection("local").catch(() => {});
              }
            },
            onProgress(step, message) {
              emit({
                type: "event",
                event: "migration_progress",
                payload: { step, message },
              });
            },
          });
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "oauth_prepare_pairing": {
          const p = (cmd.params ?? {}) as {
            readonly baseUrl?: unknown;
            readonly redirectUri?: unknown;
            readonly codeVerifier?: unknown;
          };
          if (
            typeof p.baseUrl !== "string" ||
            typeof p.redirectUri !== "string" ||
            typeof p.codeVerifier !== "string"
          ) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "oauth_prepare_pairing requires baseUrl, redirectUri, and codeVerifier",
            );
          }
          const result = await prepareOAuthPairing({
            baseUrl: p.baseUrl,
            redirectUri: p.redirectUri,
            codeVerifier: p.codeVerifier,
          });
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "oauth_exchange_code": {
          const p = (cmd.params ?? {}) as {
            readonly baseUrl?: unknown;
            readonly clientId?: unknown;
            readonly code?: unknown;
            readonly redirectUri?: unknown;
            readonly codeVerifier?: unknown;
            readonly webviewVerifier?: unknown;
          };
          if (
            typeof p.baseUrl !== "string" ||
            typeof p.clientId !== "string" ||
            typeof p.code !== "string" ||
            typeof p.redirectUri !== "string" ||
            typeof p.codeVerifier !== "string"
          ) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "oauth_exchange_code requires baseUrl, clientId, code, redirectUri, and codeVerifier",
            );
          }
          const result = await exchangeOAuthCode({
            baseUrl: p.baseUrl,
            clientId: p.clientId,
            code: p.code,
            redirectUri: p.redirectUri,
            codeVerifier: p.codeVerifier,
            ...(typeof p.webviewVerifier === "string" && p.webviewVerifier.trim()
              ? { webviewVerifier: p.webviewVerifier.trim() }
              : {}),
          });
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "workspace.enabledApps": {
          const p = (cmd.params ?? {}) as {
            readonly workspaceId?: unknown;
          };
          const wsId =
            typeof p.workspaceId === "string" && p.workspaceId.trim()
              ? p.workspaceId.trim()
              : null;
          if (!wsId) {
            throw new SidecarRpcError(
              "INVALID_ARGUMENT",
              "workspace.enabledApps requires workspaceId",
            );
          }
          const initialConn = connectionRegistry?.getConnection(wsId) ?? null;
          if (initialConn && initialConn.status === "offline") {
            await refreshOfflineConnection(wsId);
          }
          const conn = connectionRegistry?.getConnection(wsId) ?? null;
          const token = connectionRegistry?.getToken(wsId) ?? null;
          let enabledApps: readonly string[] | null = null;
          let customModules: readonly { readonly slug: string; readonly title: string }[] = [];
          const localAllowed =
            wsId !== "local" ||
            (conn !== null && isManagedLocalRunningForOrigin(conn.baseUrl));
          let attempted = false;
          if (conn && conn.status === "connected" && token && localAllowed) {
            attempted = true;
            try {
              const res = await fetchDesktopEnabledApps({
                baseUrl: conn.baseUrl,
                token,
              });
              if (res.supported) {
                enabledApps = res.enabledApps;
                customModules = res.customModules;
                if (Array.isArray(res.enabledApps)) {
                  enabledAppsByWorkspace.set(wsId, res.enabledApps);
                }
              }
            } catch {
              // Transient network/server failure; allow retry on next recovery.
              attempted = false;
            }
          }
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: {
              workspaceId: wsId,
              enabledApps,
              customModules,
              attempted,
              connectionStatus: conn?.status ?? null,
            },
          });
          break;
        }
        case "shutdown": {
          try {
            await shutdownAll(3_000);
            emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
            rl.close();
            process.exit(0);
          } catch (err) {
            emit({
              type: "response",
              id: cmdId,
              ok: false,
              error: err instanceof Error ? err.message : "Sidecar shutdown failed",
            });
            rl.close();
            process.exit(1);
          }
          break;
        }
        default: {
          emit({
            type: "response",
            id: cmdId,
            ok: false,
            error: `Unknown sidecar method`,
          });
        }
      }
    } catch (err) {
      const code =
        err &&
        typeof err === "object" &&
        typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : undefined;
      emit({
        type: "response",
        id: cmdId,
        ok: false,
        error: err instanceof Error ? err.message : "Sidecar command failed",
        ...(code ? { code } : {}),
      });
    }
  };

  rl.on("line", (line) => {
    void handleLine(line);
  });

  rl.on("close", () => {
    void shutdownAll(3_000).finally(() => {
      process.exit(0);
    });
  });
}

void main();
