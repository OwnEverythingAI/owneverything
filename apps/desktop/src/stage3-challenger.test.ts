import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { FakeDriver } from "../sidecar/providers/fake-driver.ts";
import { ThreadStore } from "../sidecar/store/thread-store.ts";
import { ThreadHost } from "../sidecar/thread-host.ts";
import { WorkspaceConnectionRegistry } from "../sidecar/workspace-connection.ts";
import { createCockpitStore, type CockpitTransport } from "./store/cockpitStore.ts";
import type {
  DriverCapabilities,
  LocalModeStatus,
  ProviderModelDiscoveryEntry,
  WorkspaceSummary,
} from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeBaseTransport(
  onRpc: CockpitTransport["threadRpc"],
  overrides: Partial<CockpitTransport> = {},
): CockpitTransport {
  const localStatus: LocalModeStatus = {
    mode: "paired",
    initialized: false,
    pgRunning: false,
    pgPort: null,
    localOrigin: null,
    mcpUrl: null,
    nodeRunning: false,
    hasLocalKeys: false,
    dataDir: "/tmp/oe-stage3-chal",
  };
  return {
    isTauri: () => true,
    threadRpc: onRpc,
    listWorkspaces: async (): Promise<WorkspaceSummary[]> => [],
    pairWorkspace: async () => {
      throw new Error("unused");
    },
    unpairWorkspace: async () => {},
    openWorkspaceWindow: async () => {},
    openLocalWorkspaceWindow: async () => {},
    openExternalUrl: async () => {},
    listGrantedFolders: async () => [],
    addGrantedFolder: async (p) => [p],
    removeGrantedFolder: async () => [],
    probeClis: async () => [],
    setProviderOverrides: async (o) => o,
    listApprovals: async () => [],
    resolveApproval: async () => ({}),
    listAutomations: async () => [],
    listRuns: async () => [],
    getLocalModeStatus: async () => localStatus,
    startLocalMode: async () => localStatus,
    stopLocalMode: async () => localStatus,
    pickDirectory: async () => null,
    getNotificationPrefs: async () => ({
      prefs: {
        enabled: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
        notifyWhenFocused: false,
      },
      keepRunningInTray: true,
    }),
    setNotificationPrefs: async (prefs, keepRunningInTray = true) => ({
      prefs,
      keepRunningInTray,
    }),
    setAttentionBadge: async () => {},
    listByokCredentials: async () => [],
    setByokCredential: async () => {
      throw new Error("unused");
    },
    deleteByokCredential: async () => {},
    ...overrides,
  };
}

describe("Stage 3 Frontend Challenger Regressions", () => {
  it("ignores stale refreshProviderCatalog responses that resolve after a newer forced refresh or saveByokCredential", async () => {
    let resolveStaleInitial!: (val: unknown) => void;
    let listModelsCall = 0;

    const staleCatalog: ProviderModelDiscoveryEntry = {
      providerId: "byok",
      models: [
        {
          id: "byok/claude-sonnet-4-6",
          provider: "anthropic",
          label: "Claude Sonnet 4.6",
          ready: false,
          source: "static",
        },
      ],
      defaultModel: "byok/claude-sonnet-4-6",
      reasoningLevels: [{ value: "high", label: "High" }],
      defaultReasoningEffort: null,
      source: "static",
      discoveredAt: "2026-12-19T00:00:00.000Z",
      stale: false,
      error: null,
      health: {
        available: true,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        usable: false,
        authStatus: "unauthenticated",
        discoveryStatus: "live",
        version: "byok",
        binaryPath: null,
      },
    };

    const freshCatalog: ProviderModelDiscoveryEntry = {
      ...staleCatalog,
      models: [
        {
          id: "byok/claude-sonnet-4-6",
          provider: "anthropic",
          label: "Claude Sonnet 4.6",
          ready: true,
          source: "static",
        },
      ],
      discoveredAt: "2026-12-19T00:00:05.000Z",
      health: {
        ...staleCatalog.health,
        authenticated: true,
        usable: true,
        authStatus: "authenticated",
      },
    };

    const baseCaps: DriverCapabilities = {
      id: "byok",
      displayName: "Bring Your Own Key",
      supportedProfiles: ["business"],
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
      models: staleCatalog.models,
    };

    const store = createCockpitStore(
      makeBaseTransport(
        async (method) => {
          if (method === "provider.list") {
            return { providers: [baseCaps], catalogs: {} } as never;
          }
          if (method === "provider.probe") {
            return {
              probes: { byok: freshCatalog.health },
              providers: [
                {
                  capabilities: { ...baseCaps, models: freshCatalog.models },
                  health: freshCatalog.health,
                },
              ],
              overrides: {},
              catalogs: { byok: freshCatalog },
            } as never;
          }
          if (method === "provider.listModels") {
            listModelsCall += 1;
            if (listModelsCall === 1) {
              return new Promise((resolve) => {
                resolveStaleInitial = resolve;
              }) as never;
            }
            return {
              catalogs: { byok: freshCatalog },
              providers: [{ ...baseCaps, models: freshCatalog.models }],
            } as never;
          }
          return {} as never;
        },
        {
          setByokCredential: async () => ({
            providerId: "anthropic",
            configured: true,
            keyHint: "...1234",
          }),
          listByokCredentials: async () => [
            { providerId: "anthropic", configured: true, keyHint: "...1234" },
          ],
        },
      ),
    );

    try {
      // 1. Start slow unforced refreshProviderCatalog()
      const slowInitial = store.refreshProviderCatalog();
      // 2. User saves BYOK key -> triggers forced refreshProviderCatalog(undefined, true) which finishes first
      await store.saveByokCredential("anthropic", "sk-ant-test-1234");
      assert.equal(
        store.getSnapshot().providerCatalogs["byok"]?.models[0]?.ready,
        true,
      );
      assert.equal(
        store.getSnapshot().providerHealthById["byok"]?.authenticated,
        true,
      );

      // 3. Stale initial refresh finally resolves -> MUST NOT overwrite newer forced catalog/health
      resolveStaleInitial({
        catalogs: { byok: staleCatalog },
        providers: [baseCaps],
      });
      await slowInitial;

      assert.equal(
        store.getSnapshot().providerCatalogs["byok"]?.models[0]?.ready,
        true,
        "Stale refreshProviderCatalog must not overwrite newer forced catalog",
      );
      assert.equal(
        store.getSnapshot().providerHealthById["byok"]?.authenticated,
        true,
        "Stale refreshProviderCatalog must not overwrite newer provider health",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("clears draftComposer and defaultsByWorkspace model/effort on provider switch in draft mode", async () => {
    const appDataDir = makeTempDir("oe-s3-chal-db-");
    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_s3", role: "owner", tokenId: "tok_s3" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_s3_draft",
        name: "Stage 3 Draft",
        baseUrl: "https://s3-draft.example",
        token: "oe_user_s3_draft",
      },
    ]);
    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [
        new FakeDriver({ id: "fake-a", chunkDelayMs: 5 }),
        new FakeDriver({ id: "fake-b", chunkDelayMs: 5 }),
      ],
      defaultProviderId: "fake-a",
      appDataDir,
      clampCallerPolicy: true,
    });
    await host.reconcileOnBoot();

    const cockpit = createCockpitStore(
      makeBaseTransport(
        async (method, params = {}) => {
          switch (method) {
            case "connection.list":
            case "connection.refresh":
              return { connections: registry.listConnections() } as never;
            case "provider.list":
              return { providers: host.listDrivers() } as never;
            case "provider.probe":
              return { probes: {}, providers: [] } as never;
            case "provider.listModels":
              return { catalogs: {}, providers: host.listDrivers() } as never;
            case "deviceGrant.list":
              return { grants: [] } as never;
            case "workspace.enabledApps":
              return {
                workspaceId: params["workspaceId"],
                enabledApps: null,
                customModules: [],
              } as never;
            case "workspace.subscribe":
              return host.subscribeWorkspace(
                params as { workspaceConnectionId: string },
              ) as never;
            case "thread.list":
              return {
                threads: await host.listThreads(
                  params as { workspaceConnectionId?: string },
                ),
              } as never;
            case "thread.createAndSend":
              return host.createAndSend(params as never) as never;
            case "thread.subscribe":
              return host.subscribe(params as { threadId: string }) as never;
            case "defaults.get":
              return host.getComposerDefaults(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "defaults.set":
              return host.setComposerDefaults(params as never) as never;
            case "draft.get":
              return host.getComposeDraft(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "draft.set":
              return host.setComposeDraft(params as never) as never;
            case "thread.markRead":
              return host.markRead(
                params as { threadId: string; lastReadSeq: number },
              ) as never;
            default:
              return {} as never;
          }
        },
        {
          listWorkspaces: async () => [
            {
              id: "ws_s3_draft",
              name: "Stage 3 Draft",
              baseUrl: "https://s3-draft.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
        },
      ),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.initialize();
      await cockpit.startNewThreadDraft("ws_s3_draft");

      // 1. Seed draftComposer and defaultsByWorkspace with fake-a + explicit model & effort
      cockpit.updateDraftComposer("ws_s3_draft", {
        providerId: "fake-a",
        model: "alpha-1",
        effort: "high",
      });
      await cockpit.updateRememberedDefaults("ws_s3_draft", {
        providerId: "fake-a",
        model: "alpha-1",
        effort: "high",
      });

      // Switch provider in draft mode without explicitly supplying model/effort
      cockpit.updateDraftComposer("ws_s3_draft", { providerId: "fake-b" });
      await cockpit.updateRememberedDefaults("ws_s3_draft", {
        providerId: "fake-b",
      });

      assert.equal(
        cockpit.getSnapshot().draftComposerByWorkspace["ws_s3_draft"]?.model,
        null,
        "updateDraftComposer must clear model to null when switching provider",
      );
      assert.equal(
        cockpit.getSnapshot().draftComposerByWorkspace["ws_s3_draft"]?.effort,
        null,
        "updateDraftComposer must clear effort to null when switching provider",
      );
      assert.equal(
        cockpit.getSnapshot().defaultsByWorkspace["ws_s3_draft"]?.model,
        null,
        "updateRememberedDefaults must clear model to null when switching provider",
      );
      assert.equal(
        cockpit.getSnapshot().defaultsByWorkspace["ws_s3_draft"]?.effort,
        null,
        "updateRememberedDefaults must clear effort to null when switching provider",
      );
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });

  it("resets defaultsByWorkspace.effort to null when createAndSend is called with explicit effort: null", async () => {
    const appDataDir = makeTempDir("oe-s3-chal-cns-");
    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_cns", role: "owner", tokenId: "tok_cns" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_s3_cns",
        name: "Stage 3 CNS",
        baseUrl: "https://s3-cns.example",
        token: "oe_user_s3_cns",
      },
    ]);
    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "fake-a", chunkDelayMs: 5 })],
      defaultProviderId: "fake-a",
      appDataDir,
      clampCallerPolicy: true,
    });
    await host.reconcileOnBoot();

    const cockpit = createCockpitStore(
      makeBaseTransport(
        async (method, params = {}) => {
          switch (method) {
            case "connection.list":
            case "connection.refresh":
              return { connections: registry.listConnections() } as never;
            case "provider.list":
              return { providers: host.listDrivers() } as never;
            case "provider.probe":
              return { probes: {}, providers: [] } as never;
            case "provider.listModels":
              return { catalogs: {}, providers: host.listDrivers() } as never;
            case "deviceGrant.list":
              return { grants: [] } as never;
            case "workspace.enabledApps":
              return {
                workspaceId: params["workspaceId"],
                enabledApps: null,
                customModules: [],
              } as never;
            case "workspace.subscribe":
              return host.subscribeWorkspace(
                params as { workspaceConnectionId: string },
              ) as never;
            case "thread.list":
              return {
                threads: await host.listThreads(
                  params as { workspaceConnectionId?: string },
                ),
              } as never;
            case "thread.createAndSend":
              return host.createAndSend(params as never) as never;
            case "thread.subscribe":
              return host.subscribe(params as { threadId: string }) as never;
            case "defaults.get":
              return host.getComposerDefaults(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "draft.get":
              return host.getComposeDraft(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "thread.markRead":
              return host.markRead(
                params as { threadId: string; lastReadSeq: number },
              ) as never;
            default:
              return {} as never;
          }
        },
        {
          listWorkspaces: async () => [
            {
              id: "ws_s3_cns",
              name: "Stage 3 CNS",
              baseUrl: "https://s3-cns.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
        },
      ),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.initialize();
      await cockpit.startNewThreadDraft("ws_s3_cns");

      // Establish defaultsByWorkspace with explicit effort: "high" via createAndSend
      await cockpit.createAndSend({
        workspaceConnectionId: "ws_s3_cns",
        text: "First thread with high effort",
        providerId: "fake-a",
        model: "alpha-1",
        effort: "high",
      });
      assert.equal(
        cockpit.getSnapshot().defaultsByWorkspace["ws_s3_cns"]?.effort,
        "high",
      );

      // Start new draft and call createAndSend with explicit model: null, effort: null ("Default")
      await cockpit.startNewThreadDraft("ws_s3_cns");
      await cockpit.createAndSend({
        workspaceConnectionId: "ws_s3_cns",
        text: "Second thread reset to Default effort",
        providerId: "fake-a",
        model: null,
        effort: null,
      });

      assert.equal(
        cockpit.getSnapshot().defaultsByWorkspace["ws_s3_cns"]?.model,
        null,
      );
      assert.equal(
        cockpit.getSnapshot().defaultsByWorkspace["ws_s3_cns"]?.effort,
        null,
        "createAndSend with explicit effort: null must clear defaultsByWorkspace.effort to null",
      );
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });

  it("preserves explicit null ('Default') reset on enqueueFollowUp when draining immediately after an explicit model/effort turn", async () => {
    const appDataDir = makeTempDir("oe-s3-chal-qnull-");
    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_qn", role: "owner", tokenId: "tok_qn" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_s3_qn",
        name: "Stage 3 Queue Null",
        baseUrl: "https://s3-qn.example",
        token: "oe_user_s3_qn",
      },
    ]);
    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "fake-b", chunkDelayMs: 25 })],
      defaultProviderId: "fake-b",
      appDataDir,
      clampCallerPolicy: true,
    });
    await host.reconcileOnBoot();

    const cockpit = createCockpitStore(
      makeBaseTransport(
        async (method, params = {}) => {
          switch (method) {
            case "connection.list":
            case "connection.refresh":
              return { connections: registry.listConnections() } as never;
            case "provider.list":
              return { providers: host.listDrivers() } as never;
            case "provider.probe":
              return { probes: {}, providers: [] } as never;
            case "provider.listModels":
              return { catalogs: {}, providers: host.listDrivers() } as never;
            case "deviceGrant.list":
              return { grants: [] } as never;
            case "workspace.enabledApps":
              return {
                workspaceId: params["workspaceId"],
                enabledApps: null,
                customModules: [],
              } as never;
            case "workspace.subscribe":
              return host.subscribeWorkspace(
                params as { workspaceConnectionId: string },
              ) as never;
            case "thread.list":
              return {
                threads: await host.listThreads(
                  params as { workspaceConnectionId?: string },
                ),
              } as never;
            case "thread.createAndSend":
              return host.createAndSend(params as never) as never;
            case "thread.enqueueFollowUp":
              return host.enqueueFollowUp(params as never) as never;
            case "thread.subscribe":
              return host.subscribe(params as { threadId: string }) as never;
            case "defaults.get":
              return host.getComposerDefaults(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "draft.get":
              return host.getComposeDraft(
                String(params["workspaceConnectionId"]),
              ) as never;
            case "thread.markRead":
              return host.markRead(
                params as { threadId: string; lastReadSeq: number },
              ) as never;
            default:
              return {} as never;
          }
        },
        {
          listWorkspaces: async () => [
            {
              id: "ws_s3_qn",
              name: "Stage 3 Queue Null",
              baseUrl: "https://s3-qn.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
        },
      ),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.initialize();
      // Turn 1 runs with explicit model & effort while active
      const created = await cockpit.createAndSend({
        workspaceConnectionId: "ws_s3_qn",
        text: "[delay:80]Turn 1 explicit beta-1",
        providerId: "fake-b",
        model: "beta-1",
        effort: "medium",
      });
      const tid = created.thread.id;

      // While Turn 1 is still running, user resets to "Default" (null) and queues Turn 2
      await cockpit.enqueueFollowUp({
        threadId: tid,
        text: "Turn 2 queued reset to Default",
        providerId: "fake-b",
        modelOverride: null,
        effort: null,
      });

      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const snap = await host.getThreadSnapshot(tid);
        if (snap.turns.length === 2 && snap.turns[1]?.status === "completed") {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      const snap = await host.getThreadSnapshot(tid);
      assert.equal(snap.turns.length, 2);
      assert.equal(snap.turns[0]?.model, "beta-1");
      assert.equal(snap.turns[0]?.effort, "medium");
      assert.equal(
        snap.turns[1]?.model,
        null,
        "Drained queued follow-up with modelOverride: null must not inherit prior turn's beta-1",
      );
      assert.equal(
        snap.turns[1]?.effort,
        null,
        "Drained queued follow-up with effort: null must not inherit prior turn's medium",
      );
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });
});
