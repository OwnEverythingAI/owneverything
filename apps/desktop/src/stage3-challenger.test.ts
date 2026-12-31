import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeDriver } from "../sidecar/providers/fake-driver.ts";
import { ThreadStore } from "../sidecar/store/thread-store.ts";
import { ThreadHost } from "../sidecar/thread-host.ts";
import { WorkspaceConnectionRegistry } from "../sidecar/workspace-connection.ts";
import {
  ContextRail,
  resolveNewSubthreadPickerState,
} from "./components/ContextRail.tsx";
import {
  Sidebar,
  buildSidebarSections,
  resolveWritableRepositoriesForThread,
  type SidebarWorkspaceOption,
} from "./components/Sidebar.tsx";
import {
  CoordinatorBriefCard,
  SuggestedSubthreadsCard,
  ThreadCanvas,
  buildConfirmedChildBatchSpecs,
  clampChildBatchApprovalMode,
  correlateBatchChildrenToSuggestions,
  parseAssistantCoordinatorSegments,
  resolveStartedChildrenForSuggestions,
  resolveSubthreadItemPlan,
  type ThreadCanvasProps,
} from "./components/ThreadCanvas.tsx";
import { createCockpitStore, type CockpitTransport } from "./store/cockpitStore.ts";
import type {
  ChildOutcomeSummary,
  DriverCapabilities,
  LocalModeStatus,
  ProviderModelDiscoveryEntry,
  ThreadMessage,
  ThreadSummary,
  WorkspaceRepositoryWithCheckout,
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

function makeM4BThread(
  overrides: Partial<ThreadSummary> = {},
): ThreadSummary {
  return {
    id: "th_m4b_1",
    title: "HQ coordinator",
    workspaceConnectionId: "ws_m4b",
    archivedAt: null,
    pinned: false,
    section: "today",
    executionPolicy: {
      workspaceAuthority: {
        read: "allow",
        internal_write: "allow",
        external_effect: "confirm",
        destructive: "confirm",
        admin: "confirm",
      },
      capabilityProfile: "business",
      localApprovalMode: "standard",
    },
    environmentKind: "workspace-only",
    environmentConfig: { providerId: "claude" },
    originKind: "user",
    originRef: null,
    scheduleId: null,
    scheduleRunId: null,
    agentRunId: null,
    threadKey: null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    status: "idle",
    activeTurnId: null,
    providerId: "claude",
    model: null,
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    pendingInteractionCount: 0,
    queuedInputCount: 0,
    hasTurns: true,
    parentThreadId: null,
    isLead: false,
    resolutionState: "open",
    childOutcome: null,
    ...overrides,
  };
}

function makeM4BRepo(
  id: string,
  name: string,
  shortTag: string,
  canonicalPath: string,
): WorkspaceRepositoryWithCheckout {
  return {
    repository: {
      id,
      workspaceConnectionId: "ws_m4b",
      kind: "git",
      name,
      shortTag,
      normalizedRemoteUrl: `github.com/OwnEverythingAI/${name}`,
      scmHost: "github.com",
      externalRepoFullName: `owneverythingai/${name}`,
      externalRepoId: null,
      archivedAt: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    },
    checkouts: [
      {
        id: `chk_${id}`,
        repositoryId: id,
        workspaceConnectionId: "ws_m4b",
        memberId: "mem_m4b",
        canonicalPath,
        grantRef: canonicalPath,
        isPrimaryCheckout: true,
        validationState: "valid",
        detectedRemoteUrl: `github.com/OwnEverythingAI/${name}`,
        currentBranch: "main",
        headSha: "abc1234",
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: "2026-12-19T00:00:00.000Z",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
    ],
    activeCheckout: {
      id: `chk_${id}`,
      repositoryId: id,
      workspaceConnectionId: "ws_m4b",
      memberId: "mem_m4b",
      canonicalPath,
      grantRef: canonicalPath,
      isPrimaryCheckout: true,
      validationState: "valid",
      detectedRemoteUrl: `github.com/OwnEverythingAI/${name}`,
      currentBranch: "main",
      headSha: "abc1234",
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: "2026-12-19T00:00:00.000Z",
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    },
  };
}

function makeM4BCanvasProps(
  overrides: Partial<ThreadCanvasProps> = {},
): ThreadCanvasProps {
  return {
    workspaceName: "OwnEverything HQ",
    workspaceId: "ws_m4b",
    composeMode: "thread",
    thread: makeM4BThread(),
    messages: [],
    turns: [],
    streamingDelta: null,
    interactions: [],
    queuedInputs: [],
    records: [],
    toolExecutions: [],
    rateLimitState: null,
    principalMismatchError: null,
    draftText: "",
    scrollOffset: 0,
    snapshotLoaded: true,
    unreadCutoffSeq: null,
    stagedAttachments: [],
    contextRailOpen: false,
    providers: [
      {
        id: "claude",
        displayName: "Claude Code",
        supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
        supportedApprovalModes: ["standard", "accept-edits", "full-access"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
        supportedApprovalModes: ["standard", "accept-edits", "full-access"],
        shellSandboxEnforced: true,
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: true,
        compaction: false,
        supportsMcpHttp: true,
      },
    ],
    providerHealthById: {},
    grantedFolders: [],
    operationsByKey: {},
    onToggleContextRail: () => {},
    onCreateThread: async () => {},
    onSendTurn: async () => {},
    onEnqueueFollowUp: async () => {},
    onAddGrantedFolder: async () => null,
    onInspectGitRepo: async () => ({
      isGitRepo: true,
      repoRoot: "/tmp/repo",
      currentBranch: "main",
      headSha: "abc1234",
      isDetached: false,
      dirtyFileCount: 0,
      branches: ["main"],
    }),
    onUpdateThreadEnvironment: async () => {},
    onEditQueuedInput: async () => {},
    onReorderQueuedInput: async () => {},
    onCancelQueuedInput: async () => {},
    onInterruptTurn: async () => {},
    onResolveInteraction: async () => {},
    onDraftChange: () => {},
    onScrollOffsetChange: () => {},
    onStageAttachment: async () => ({ threadId: "th_m4b_1" }),
    onRemoveStagedAttachment: async () => {},
    onOpenExternalUrl: () => {},
    onOpenRecord: () => {},
    ...overrides,
  };
}

describe("M4B: Coordinator Lead UI, Brief, ADR 0096 Gate & Resolve/Reopen Lifecycle", () => {
  it("Lead toggle wiring: renders Make Lead / Unset Lead on top-level threads only, shows Lead badge, pins in Sidebar Recent grouping, and defaults ContextRail to Subthreads", async () => {
    const nonLeadHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: makeM4BThread({ id: "th_top", isLead: false }),
          onSetThreadLead: async () => {},
        }),
      ),
    );
    assert.match(nonLeadHtml, /aria-label="Thread actions"/);
    assert.equal(nonLeadHtml.includes('<span class="badge">Lead</span>'), false);

    const leadHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: makeM4BThread({ id: "th_top", isLead: true }),
          onSetThreadLead: async () => {},
        }),
      ),
    );
    assert.match(leadHtml, /<span class="badge">Lead<\/span>/);
    assert.match(leadHtml, /aria-label="Thread actions"/);

    const childHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: makeM4BThread({
            id: "th_child",
            parentThreadId: "th_top",
            isLead: false,
          }),
          parentThread: makeM4BThread({ id: "th_top", isLead: true }),
          onSetThreadLead: async () => {},
        }),
      ),
    );
    assert.equal(childHtml.includes('<span class="badge">Lead</span>'), false);
    assert.match(childHtml, /aria-label="Thread actions"/);

    const leadThread = makeM4BThread({
      id: "th_lead_pin",
      title: "HQ coordinator",
      isLead: true,
      pinned: false,
    });
    const regularThread = makeM4BThread({
      id: "th_reg",
      title: "Regular thread",
      isLead: false,
      pinned: false,
    });
    const { sections } = buildSidebarSections({
      filterMode: "all",
      groupMode: "recent",
      threads: [regularThread, leadThread],
      workspaceRepositories: [],
      recordsByThread: {},
    });
    assert.equal(sections[0]?.heading, "Pinned");
    assert.deepEqual(
      sections[0]?.items.map((t) => t.id),
      ["th_lead_pin"],
    );

    const wsOptions: readonly SidebarWorkspaceOption[] = [
      { id: "ws_m4b", name: "OwnEverything HQ", connectionStatus: "connected" },
    ];
    const sidebarHtml = renderToStaticMarkup(
      createElement(Sidebar, {
        activeInlineView: "threads",
        workspaces: wsOptions,
        activeWorkspaceId: "ws_m4b",
        localStatus: null,
        threads: [regularThread, leadThread],
        activeThreadId: "th_lead_pin",
        onCreateThread: () => {},
        onSelectThread: () => {},
        onArchiveThread: () => {},
      }),
    );
    assert.match(sidebarHtml, /Pinned/);
    assert.match(sidebarHtml, /HQ coordinator/);

    const railHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadThread,
        childThreads: [],
        records: [],
        interactions: [],
        onOpenRecord: () => {},
      }),
    );
    assert.match(railHtml, /role="tab"[^>]*aria-selected="true"[^>]*><span>Subthreads<\/span>/);

    const appDataDir = makeTempDir("oe-m4b-lead-");
    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_m4b", role: "owner", tokenId: "tok_m4b" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_m4b",
        name: "OwnEverything HQ",
        baseUrl: "https://m4b.example",
        token: "oe_user_m4b",
      },
    ]);
    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "claude", chunkDelayMs: 5 })],
      defaultProviderId: "claude",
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
            case "thread.setLead":
              return host.setThreadLead(
                params as { threadId: string; isLead: boolean },
              ) as never;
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
              id: "ws_m4b",
              name: "OwnEverything HQ",
              baseUrl: "https://m4b.example",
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
      const created = await cockpit.createAndSend({
        workspaceConnectionId: "ws_m4b",
        text: "Coordinate HQ repos",
        providerId: "claude",
      });
      const toggledOn = await cockpit.setThreadLead(created.thread.id, true);
      assert.equal(toggledOn.isLead, true);
      assert.equal(
        cockpit.getSnapshot().threadsById[created.thread.id]?.isLead,
        true,
      );
      const toggledOff = await cockpit.setThreadLead(created.thread.id, false);
      assert.equal(toggledOff.isLead, false);
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });

  it("parses and renders .card.brief + .card.sug with .sug-row checkboxes, .rtag, .tk, provider icons, and CSS parity", () => {
    const repoOe = makeM4BRepo("repo_oe", "owneverything", "oe", "/tmp/oe");
    const repoCloud = makeM4BRepo(
      "repo_cloud",
      "owneverything-cloud",
      "cloud",
      "/tmp/cloud",
    );

    const coordinatorText = [
      "Here's where HQ stands:",
      "",
      "```oe-brief",
      JSON.stringify({
        items: [
          {
            repoTag: "oe",
            summary: "2 open PRs. PROD-31 blocks the release checklist.",
            refs: ["PROD-31"],
          },
          {
            repoTag: "cloud",
            summary: "CLOUD-47 tenant export has not started.",
            refs: ["CLOUD-47"],
          },
        ],
      }),
      "```",
      "",
      "Three things I could start now:",
      "",
      "```oe-subthreads",
      JSON.stringify({
        suggestions: [
          {
            id: "outbox",
            title: "Fix the flaky outbox integration test",
            description: "Reproduce it, fix it, add a regression test.",
            repoTag: "oe",
            useWorktree: true,
            branchName: "oe/outbox-flake",
            task: "PROD-31",
            providerId: "codex",
            localApprovalMode: "full-access",
          },
          {
            id: "export",
            title: "Add the tenant data export endpoint",
            description: "Streamed export per tenant behind an owner-only action.",
            repoTag: "cloud",
            useWorktree: true,
            task: "CLOUD-47",
            providerId: "claude",
            localApprovalMode: "accept-edits",
          },
        ],
      }),
      "```",
    ].join("\n");

    const segments = parseAssistantCoordinatorSegments(coordinatorText);
    assert.equal(segments.length, 4);
    assert.equal(segments[0]?.kind, "markdown");
    assert.equal(segments[1]?.kind, "brief");
    assert.equal(segments[2]?.kind, "markdown");
    assert.equal(segments[3]?.kind, "suggestions");

    const msg: ThreadMessage = {
      id: "msg_lead_brief",
      threadId: "th_lead",
      turnId: "turn_1",
      role: "assistant",
      content: { text: coordinatorText },
      attachments: [],
      blobPath: null,
      seq: 2,
      finalized: true,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
    };

    const html = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: makeM4BThread({
            id: "th_lead",
            isLead: true,
            executionPolicy: {
              workspaceAuthority: {
                read: "allow",
                internal_write: "allow",
                external_effect: "confirm",
                destructive: "confirm",
                admin: "confirm",
              },
              capabilityProfile: "code-execution",
              localApprovalMode: "full-access",
            },
          }),
          workspaceRepositories: [repoOe, repoCloud],
          messages: [msg],
          onSpawnChildBatch: async () => ({
            batch: {
              id: "b1",
              parentThreadId: "th_lead",
              workspaceConnectionId: "ws_m4b",
              idempotencyKey: "k1",
              status: "completed",
              maxConcurrency: 2,
              childSpecs: [],
              childThreadIds: [],
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
            children: [],
          }),
        }),
      ),
    );

    assert.match(html, /class="card brief"/);
    assert.match(html, /class="br"/);
    assert.match(html, /PROD-31/);
    assert.match(html, /class="card sug"/);
    assert.match(html, /Suggested subthreads/);
    assert.match(html, /class="sug-row "/);
    assert.match(html, /class="ck on"/);
    assert.match(html, /class="rtag"[^>]*>.*oe<\/span>/);
    assert.match(html, /class="tk">PROD-31<\/span>/);
    assert.match(html, /class="prov"[^>]*>.*Codex<\/span>/);
    assert.match(html, /class="prov"[^>]*>.*Claude Code<\/span>/);
    assert.match(html, /class="btn p"[^>]*>Start 2 subthreads<\/button>/);
    assert.match(html, /Full access is never inherited/);
    assert.equal(html.includes('<span class="tk">Full access</span>'), false);

    const briefSeg = segments[1]!;
    assert.equal(briefSeg.kind, "brief");
    const briefOnlyHtml = renderToStaticMarkup(
      createElement(CoordinatorBriefCard, {
        brief: briefSeg.brief,
        workspaceRepositories: [repoOe, repoCloud],
      }),
    );
    assert.match(briefOnlyHtml, /class="card brief"/);

    const sugSeg = segments[3]!;
    assert.equal(sugSeg.kind, "suggestions");
    const sugOnlyHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "test-card",
        parentThread: makeM4BThread({ id: "th_lead", isLead: true }),
        suggestions: sugSeg.suggestions,
        workspaceRepositories: [repoOe, repoCloud],
        childThreads: [],
        onSpawnChildBatch: async () => ({
          batch: {
            id: "b1",
            parentThreadId: "th_lead",
            workspaceConnectionId: "ws_m4b",
            idempotencyKey: "k1",
            status: "completed" as const,
            maxConcurrency: 2,
            childSpecs: [],
            childThreadIds: [],
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
          children: [],
        }),
      }),
    );
    assert.match(sugOnlyHtml, /Start 2 subthreads/);

    const cssPath = path.join(
      path.dirname(new URL(import.meta.url).pathname),
      "styles.css",
    );
    const css = fs.readFileSync(cssPath, "utf8");
    assert.match(css, /\.card\.brief\s*\{/);
    assert.match(css, /\.card\.sug\s*\{/);
    assert.match(css, /\.sug-row\s*\{/);
    assert.match(css, /\.subref\s*\{/);
    assert.match(css, /:not\(\.sug-row\):not\(\.subref\)/);
  });

  it("ADR 0096 Start N subthreads confirmation gate: skips unselected items, never inherits full-access, and enforces confirmEscalation: true end-to-end", async () => {
    const appDataDir = makeTempDir("oe-m4b-gate-");
    const repoOePath = makeTempDir("oe-m4b-repo-oe-");
    const repoCloudPath = makeTempDir("oe-m4b-repo-cloud-");
    const { execFileSync } = await import("node:child_process");
    for (const [dir, remote] of [
      [repoOePath, "https://github.com/OwnEverythingAI/owneverything.git"],
      [repoCloudPath, "https://github.com/OwnEverythingAI/owneverything-cloud.git"],
    ] as const) {
      execFileSync("git", ["init"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      fs.writeFileSync(path.join(dir, "README.md"), "# test\n");
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir });
      execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
    }

    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_gate", role: "owner", tokenId: "tok_gate" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_gate",
        name: "Gate HQ",
        baseUrl: "https://gate.example",
        token: "oe_user_gate",
      },
    ]);

    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "claude", chunkDelayMs: 5 })],
      defaultProviderId: "claude",
      appDataDir,
      grantedFolders: [repoOePath, repoCloudPath],
      clampCallerPolicy: true,
    });
    let cockpit: ReturnType<typeof createCockpitStore> | null = null;
    try {
      await host.reconcileOnBoot();

      const regOe = await host.registerLocalRepository({
        workspaceConnectionId: "ws_gate",
        folderPath: repoOePath,
        shortTag: "oe",
      });
      const regCloud = await host.registerLocalRepository({
        workspaceConnectionId: "ws_gate",
        folderPath: repoCloudPath,
        shortTag: "cloud",
      });
      assert.ok(regOe.repository && regOe.checkout);
      assert.ok(regCloud.repository && regCloud.checkout);
    const workspaceRepositories: WorkspaceRepositoryWithCheckout[] = [
      {
        repository: regOe.repository,
        checkouts: [regOe.checkout],
        activeCheckout: regOe.checkout,
      },
      {
        repository: regCloud.repository,
        checkouts: [regCloud.checkout],
        activeCheckout: regCloud.checkout,
      },
    ];

    assert.equal(clampChildBatchApprovalMode("full-access"), "standard");
    assert.equal(clampChildBatchApprovalMode("accept-edits"), "accept-edits");
    assert.equal(clampChildBatchApprovalMode(undefined), "standard");

    const builtSpecs = buildConfirmedChildBatchSpecs({
      suggestions: [
        {
          id: "first",
          title: "Fix outbox test",
          description: "Reproduce and fix",
          repoTag: "oe",
          useWorktree: true,
          providerId: "claude",
          localApprovalMode: "full-access",
        },
        {
          id: "second",
          title: "Skip this task",
          description: "Should not be spawned",
          repoTag: "cloud",
          useWorktree: true,
          providerId: "claude",
          localApprovalMode: "accept-edits",
        },
        {
          id: "third",
          title: "Add export action",
          description: "Stream JSON per tenant",
          repoTag: "cloud",
          useWorktree: true,
          providerId: "claude",
          localApprovalMode: "accept-edits",
        },
      ],
      selectedIndices: [true, false, true],
      workspaceRepositories,
      defaultProviderId: "claude",
      batchKey: "batch-adr96",
    });

    assert.equal(builtSpecs.length, 2);
    assert.equal(builtSpecs[0]?.title, "Fix outbox test");
    assert.equal(builtSpecs[0]?.repositoryId, regOe.repository.id);
    assert.equal(builtSpecs[0]?.useWorktree, true);
    assert.equal(
      builtSpecs[0]?.localApprovalMode,
      "standard",
      "full-access must be clamped to standard, never inherited",
    );
    assert.equal(builtSpecs[1]?.title, "Add export action");
    assert.equal(builtSpecs[1]?.repositoryId, regCloud.repository.id);
    assert.equal(builtSpecs[1]?.localApprovalMode, "accept-edits");

    const rpcCalls: Array<{
      readonly method: string;
      readonly confirmEscalation: unknown;
    }> = [];
    cockpit = createCockpitStore(
      makeBaseTransport(
        async (method, params = {}) => {
          if (method === "thread.spawnBatch") {
            rpcCalls.push({
              method,
              confirmEscalation: params["confirmEscalation"],
            });
            return host.spawnBatch(params as never) as never;
          }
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
            case "thread.setLead":
              return host.setThreadLead(
                params as { threadId: string; isLead: boolean },
              ) as never;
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
              id: "ws_gate",
              name: "Gate HQ",
              baseUrl: "https://gate.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
          listGrantedFolders: async () => [repoOePath, repoCloudPath],
        },
      ),
      { flushIntervalMs: 10 },
    );

      await cockpit.initialize();
      const parent = await cockpit.createAndSend({
        workspaceConnectionId: "ws_gate",
        text: "Coordinate batch",
        providerId: "claude",
      });
      await cockpit.setThreadLead(parent.thread.id, true);

      const batchRes = await cockpit.spawnChildBatch({
        parentThreadId: parent.thread.id,
        idempotencyKey: "batch-adr96",
        specs: builtSpecs,
        confirmEscalation: true,
      });

      assert.equal(rpcCalls.length, 1);
      assert.equal(rpcCalls[0]?.confirmEscalation, true);
      assert.equal(batchRes.children.length, 2);
      assert.equal(
        batchRes.children.some((c) => c.thread.title === "Skip this task"),
        false,
      );
      for (const child of batchRes.children) {
        assert.notEqual(
          child.thread.executionPolicy.localApprovalMode,
          "full-access",
        );
      }
      const storedChildren =
        cockpit.getSnapshot().childThreadsByParent[parent.thread.id] ?? [];
      assert.equal(storedChildren.length, 2);
    } finally {
      cockpit?._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });

  it("renders structured ChildOutcomeSummary, distinguishes resolved vs reopened vs turn completion in ContextRail, and transitions resolutionState via cockpitStore", async () => {
    const outcomeResolved: ChildOutcomeSummary = {
      resolutionState: "resolved",
      summary: "Fixed outbox lease race; 20/20 runs pass.",
      artifacts: ["packages/core/src/events/outbox.ts", "PR #58"],
      decisions: ["Re-check lease inside claim transaction"],
      blockers: [],
      nextActions: ["Merge PR #58 after CI green"],
      updatedAt: "2026-12-19T12:00:00.000Z",
    };
    const outcomeReopened: ChildOutcomeSummary = {
      resolutionState: "reopened",
      summary: "CI caught a migration ordering edge case.",
      artifacts: ["drizzle/0031_usage_events.sql"],
      decisions: [],
      blockers: ["Needs rebase on main"],
      nextActions: ["Re-run integration suite"],
      updatedAt: "2026-12-19T12:15:00.000Z",
    };

    const leadParent = makeM4BThread({
      id: "th_lead_res",
      title: "HQ coordinator",
      isLead: true,
    });
    const childWaiting = makeM4BThread({
      id: "th_c_wait",
      parentThreadId: leadParent.id,
      title: "Approve migration",
      status: "waiting_interaction",
      pendingInteractionCount: 1,
      resolutionState: "open",
    });
    const childWorking = makeM4BThread({
      id: "th_c_work",
      parentThreadId: leadParent.id,
      title: "Draft pricing copy",
      status: "running",
      resolutionState: "open",
    });
    const childTurnDoneOpen = makeM4BThread({
      id: "th_c_open",
      parentThreadId: leadParent.id,
      title: "Inspect CI logs",
      status: "idle",
      hasTurns: true,
      resolutionState: "open",
    });
    const childReopened = makeM4BThread({
      id: "th_c_reopened",
      parentThreadId: leadParent.id,
      title: "Add tenant export",
      status: "idle",
      hasTurns: true,
      resolutionState: "reopened",
      childOutcome: outcomeReopened,
    });
    const childResolved = makeM4BThread({
      id: "th_c_resolved",
      parentThreadId: leadParent.id,
      title: "Fix outbox flake",
      status: "idle",
      hasTurns: true,
      resolutionState: "resolved",
      childOutcome: outcomeResolved,
    });

    const railSubsHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadParent,
        childThreads: [
          childWaiting,
          childWorking,
          childTurnDoneOpen,
          childReopened,
          childResolved,
        ],
        records: [],
        interactions: [],
        activeTab: "subs",
        peekThreadId: childResolved.id,
        onSetThreadResolution: async () => {},
        onOpenRecord: () => {},
      }),
    );

    assert.match(railSubsHtml, /Needs you · 1/);
    assert.match(railSubsHtml, /Working · 1/);
    assert.match(railSubsHtml, /Reopened · 1/);
    assert.match(railSubsHtml, /Open · 1/);
    assert.match(railSubsHtml, /Done \/ Resolved · 1/);
    assert.match(railSubsHtml, /Turn completed · open/);
    assert.match(railSubsHtml, /Mark resolved/);
    assert.match(railSubsHtml, /Reopen/);
    assert.match(railSubsHtml, /Fixed outbox lease race; 20\/20 runs pass\./);
    assert.match(railSubsHtml, /packages\/core\/src\/events\/outbox\.ts/);
    assert.match(railSubsHtml, /Re-check lease inside claim transaction/);
    assert.match(railSubsHtml, /Merge PR #58 after CI green/);

    const railReopenedPeekHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: leadParent,
        childThreads: [childReopened],
        records: [],
        interactions: [],
        activeTab: "subs",
        peekThreadId: childReopened.id,
        onSetThreadResolution: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.match(railReopenedPeekHtml, /Needs rebase on main/);
    assert.match(railReopenedPeekHtml, /Re-run integration suite/);
    assert.match(railReopenedPeekHtml, /class="badge warn">Reopened<\/span>/);

    const parentCanvasHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: leadParent,
          childThreads: [childWorking, childReopened, childResolved],
          onOpenChildPeek: () => {},
        }),
      ),
    );
    assert.match(parentCanvasHtml, /class="done"[^>]*>.*↳ <b>Fix outbox flake<\/b>/);
    assert.match(parentCanvasHtml, /Fixed outbox lease race; 20\/20 runs pass\./);
    assert.match(parentCanvasHtml, /class="done"[^>]*>.*↳ <b>Add tenant export<\/b>/);
    assert.match(parentCanvasHtml, /class="subref"[^>]*>.*Draft pricing copy/);

    const childHeaderHtml = renderToStaticMarkup(
      createElement(
        ThreadCanvas,
        makeM4BCanvasProps({
          thread: childResolved,
          parentThread: leadParent,
          onSetThreadResolution: async () => {},
        }),
      ),
    );
    assert.match(childHeaderHtml, /class="badge ok">Resolved<\/span>/);
    assert.match(childHeaderHtml, />Reopen</);
    assert.match(childHeaderHtml, /Merge PR #58 after CI green/);

    const appDataDir = makeTempDir("oe-m4b-res-");
    const storeDb = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store: storeDb,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_res", role: "owner", tokenId: "tok_res" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_res",
        name: "Res HQ",
        baseUrl: "https://res.example",
        token: "oe_user_res",
      },
    ]);
    const host = new ThreadHost({
      store: storeDb,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ id: "claude", chunkDelayMs: 5 })],
      defaultProviderId: "claude",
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
            case "thread.spawnChild":
              return host.spawnChildThread(params as never) as never;
            case "thread.subscribe":
              return host.subscribe(params as { threadId: string }) as never;
            case "thread.setResolution":
              return host.setThreadResolution(params as never) as never;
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
              id: "ws_res",
              name: "Res HQ",
              baseUrl: "https://res.example",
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
      const parent = await cockpit.createAndSend({
        workspaceConnectionId: "ws_res",
        text: "Parent lead",
        providerId: "claude",
      });
      const spawned = await cockpit.spawnChildThread({
        parentThreadId: parent.thread.id,
        spec: {
          clientRequestId: "child-res-1",
          title: "Child task",
          prompt: "Do child work",
        },
      });
      const cid = spawned.thread.id;
      assert.equal(spawned.thread.resolutionState, "open");

      const resolved = await cockpit.setThreadResolution({
        threadId: cid,
        resolutionState: "resolved",
        outcome: {
          summary: "Implemented and verified",
          artifacts: ["file.ts"],
          decisions: ["Keep simple"],
          blockers: [],
          nextActions: ["Review PR"],
        },
      });
      assert.equal(resolved.resolutionState, "resolved");
      assert.equal(resolved.childOutcome?.summary, "Implemented and verified");
      assert.equal(
        cockpit.getSnapshot().childThreadsByParent[parent.thread.id]?.[0]
          ?.resolutionState,
        "resolved",
      );

      const reopened = await cockpit.setThreadResolution({
        threadId: cid,
        resolutionState: "reopened",
        outcome: {
          blockers: ["Edge case found"],
        },
      });
      assert.equal(reopened.resolutionState, "reopened");
      assert.deepEqual(reopened.childOutcome?.blockers, ["Edge case found"]);
      assert.equal(
        cockpit.getSnapshot().childThreadsByParent[parent.thread.id]?.[0]
          ?.resolutionState,
        "reopened",
      );
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await storeDb.close();
    }
  });

  it("clamps batch specs on non-git folders, 0-primary specs, case-variant full-access, and ignores referenced records in Sidebar Project grouping", () => {
    const nonGitRepo: WorkspaceRepositoryWithCheckout = {
      ...makeM4BRepo("repo_folder", "notes", "notes", "/tmp/notes"),
      repository: {
        ...makeM4BRepo("repo_folder", "notes", "notes", "/tmp/notes").repository,
        kind: "folder",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
      },
    };
    const gitRepo = makeM4BRepo("repo_git", "cloud", "cloud", "/tmp/cloud");

    const specs = buildConfirmedChildBatchSpecs({
      suggestions: [
        {
          id: "folder-sub",
          title: "Folder child",
          description: "Read and edit notes",
          repoTag: "notes",
          useWorktree: true,
          localApprovalMode: "FULL-ACCESS",
        },
        {
          id: "zero-primary-sub",
          title: "Zero primary child",
          description: "Read-only investigation",
          referenceRepositoryIds: [gitRepo.repository.id],
          localApprovalMode: "accept-edits",
        },
        {
          id: "git-sub",
          title: "Git child",
          description: "Edit cloud",
          repoTag: "cloud",
          useWorktree: true,
          referenceRepositoryIds: [gitRepo.repository.id, nonGitRepo.repository.id],
          localApprovalMode: "full-access",
        },
      ],
      selectedIndices: [true, true, true],
      workspaceRepositories: [nonGitRepo, gitRepo],
      defaultProviderId: "claude",
      batchKey: "edge-batch",
    });

    assert.equal(specs.length, 3);
    assert.equal(specs[0]?.useWorktree, false);
    assert.equal(specs[0]?.localApprovalMode, "standard");
    assert.equal(specs[1]?.localApprovalMode, "standard");
    assert.equal(specs[2]?.useWorktree, true);
    assert.equal(specs[2]?.localApprovalMode, "standard");
    assert.deepEqual(specs[2]?.referenceRepositoryIds, [nonGitRepo.repository.id]);

    const tRefOnly = makeM4BThread({ id: "th_ref_only", title: "Ref only" });
    const tMixed = makeM4BThread({ id: "th_mixed", title: "Mixed" });
    const { sections } = buildSidebarSections({
      filterMode: "all",
      groupMode: "project",
      threads: [tRefOnly, tMixed],
      workspaceRepositories: [],
      recordsByThread: {
        th_ref_only: [
          {
            threadId: "th_ref_only",
            workspaceId: "ws_m4b",
            module: "projects",
            entity: "project",
            recordId: "p_incidental",
            label: "Incidental Read Project",
            linkRole: "referenced",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
        th_mixed: [
          {
            threadId: "th_mixed",
            workspaceId: "ws_m4b",
            module: "projects",
            entity: "project",
            recordId: "p_incidental",
            label: "Incidental Read Project",
            linkRole: "referenced",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
          {
            threadId: "th_mixed",
            workspaceId: "ws_m4b",
            module: "projects",
            entity: "task",
            recordId: "t_explicit",
            label: "PROD-31",
            linkRole: "linked",
            createdAt: "2026-12-19T00:00:00.000Z",
          },
        ],
      },
    });
    assert.equal(
      sections.some((s) => s.heading === "Incidental Read Project"),
      false,
    );
    assert.deepEqual(
      sections.map((s) => s.heading),
      ["Linked tasks", "No project"],
    );
  });

  it("Track C: fresh drafts start workspace-only despite rememberedDefaults, inspects git with workspaceConnectionId, and wires github.discover + thread.retargetQueuedInput", async () => {
    const rpcLog: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    const store = createCockpitStore(
      makeBaseTransport(async (method, params) => {
        rpcLog.push({ method, params });
        if (method === "defaults.get") {
          return {
            defaults: {
              workspaceConnectionId: "ws_tc",
              memberId: "mem_1",
              connectionGeneration: 1,
              providerId: "claude",
              model: null,
              effort: null,
              environmentKind: "git-worktree",
              folderPath: "/repos/oe",
              preferWorktree: true,
              localApprovalMode: "accept-edits",
              autoAcceptEditsOptIn: true,
              environmentSelection: {
                mode: "repos",
                primaryRepositoryId: "repo_oe",
                worktree: true,
                referenceRepositoryIds: [],
              },
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          } as never;
        }
        if (method === "draft.get") {
          return { draft: null } as never;
        }
        if (method === "git.inspectRepo") {
          return {
            isGitRepo: true,
            repoRoot: "/repos/oe",
            currentBranch: "main",
            headSha: "1112223",
            isDetached: false,
            dirtyFileCount: 0,
            branches: ["main"],
          } as never;
        }
        if (method === "github.discover") {
          return {
            workspaceConnectionId: "ws_tc",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: null,
            repositories: [],
            message: null,
          } as never;
        }
        if (method === "thread.retargetQueuedInput") {
          return {
            queuedInput: {
              id: "qin_1",
              threadId: "th_1",
              text: "Retargeted",
              attachments: [],
              position: 0,
              status: "queued",
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          } as never;
        }
        return {} as never;
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await store.startNewThreadDraft("ws_tc");
      const snap = store.getSnapshot();
      const draft = snap.draftComposerByWorkspace["ws_tc"];
      assert.equal(draft?.environmentKind, "workspace-only");
      assert.equal(draft?.folderPath, null);
      assert.equal(draft?.useWorktree, false);
      assert.equal(draft?.localApprovalMode, "standard");
      assert.equal(draft?.environmentSelection, null);
      assert.equal(
        snap.defaultsByWorkspace["ws_tc"]?.environmentSelection?.primaryRepositoryId,
        "repo_oe",
        "Remembered last-used set stays intact for the optional pill",
      );

      await store.inspectGitRepo("/repos/oe", "ws_tc");
      await store.discoverGitHub("ws_tc");
      await store.retargetQueuedInput("th_1", "qin_1");

      const inspectCall = rpcLog.find((c) => c.method === "git.inspectRepo");
      assert.equal(inspectCall?.params?.["workspaceConnectionId"], "ws_tc");
      const discoverCall = rpcLog.find((c) => c.method === "github.discover");
      assert.equal(discoverCall?.params?.["workspaceConnectionId"], "ws_tc");
      const retargetCall = rpcLog.find((c) => c.method === "thread.retargetQueuedInput");
      assert.equal(retargetCall?.params?.["inputId"], "qin_1");
    } finally {
      store._disposeTimers();
    }
  });

  it("Astra 6.3 P2: partial batch failure [fail, succeed] marks only the succeeded suggestion as started, never positional", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };
    const repoCloud: WorkspaceRepositoryWithCheckout = {
      ...repoOe,
      repository: {
        ...repoOe.repository,
        id: "repo_cloud",
        name: "owneverything-cloud",
        shortTag: "cloud",
      },
    };
    const suggestions = [
      {
        id: "sug_fail",
        title: "First suggestion that fails",
        description: "Fail launch",
        repositoryId: "repo_oe",
        useWorktree: true,
      },
      {
        id: "sug_ok",
        title: "Second suggestion that succeeds",
        description: "Succeed launch",
        repositoryId: "repo_cloud",
        useWorktree: true,
      },
    ];
    const specs = buildConfirmedChildBatchSpecs({
      suggestions,
      selectedIndices: [true, true],
      workspaceRepositories: [repoOe, repoCloud],
      defaultProviderId: "claude",
      batchKey: "batch_partial",
    });
    const succeededChild: ThreadSummary = {
      id: "th_child_ok",
      parentThreadId: "th_lead",
      title: "Second suggestion that succeeds",
      workspaceConnectionId: "ws_1",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
      },
      environmentKind: "git-worktree",
      environmentConfig: { repositoryId: "repo_cloud" },
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "running",
      activeTurnId: null,
      providerId: "claude",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
    };

    // Case A: batch.perChildStatus maps spec[0] -> failed, spec[1] -> launched(th_child_ok)
    const correlatedWithStatus = correlateBatchChildrenToSuggestions({
      suggestions,
      selectedIndices: [true, true],
      specs,
      batch: {
        id: "db_1",
        parentThreadId: "th_lead",
        workspaceConnectionId: "ws_1",
        idempotencyKey: "batch_partial",
        status: "partial",
        maxConcurrency: 2,
        childSpecs: specs,
        childThreadIds: [succeededChild.id],
        perChildStatus: {
          [specs[0]!.clientRequestId]: {
            status: "failed",
            errorMessage: "Failed to create worktree",
          },
          [specs[1]!.clientRequestId]: {
            status: "launched",
            threadId: succeededChild.id,
          },
        },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      createdChildren: [succeededChild],
      workspaceRepositories: [repoOe, repoCloud],
    });
    assert.equal(correlatedWithStatus[0], undefined);
    assert.equal(correlatedWithStatus[1]?.id, succeededChild.id);

    // Case B: fallback without perChildStatus still matches (title, repositoryId) -> index 1 only
    const correlatedFallback = correlateBatchChildrenToSuggestions({
      suggestions,
      selectedIndices: [true, true],
      specs,
      batch: {
        id: "db_2",
        parentThreadId: "th_lead",
        workspaceConnectionId: "ws_1",
        idempotencyKey: "batch_partial",
        status: "partial",
        maxConcurrency: 2,
        childSpecs: specs,
        childThreadIds: [succeededChild.id],
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      createdChildren: [succeededChild],
      workspaceRepositories: [repoOe, repoCloud],
    });
    assert.equal(correlatedFallback[0], undefined);
    assert.equal(correlatedFallback[1]?.id, succeededChild.id);
  });

  it("Astra 6.3 P2: duplicate (title, repositoryId) suggestions consume each started child once and keep the failed duplicate retryable", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };
    const duplicateSuggestions = [
      {
        id: "dup_1",
        title: "Add unit test",
        description: "First duplicate batch item",
        prompt: "Test auth middleware",
        repositoryId: "repo_oe",
        useWorktree: true,
      },
      {
        id: "dup_2",
        title: "Add unit test",
        description: "Second duplicate batch item",
        prompt: "Test billing webhook",
        repositoryId: "repo_oe",
        useWorktree: true,
      },
    ];
    const specs = buildConfirmedChildBatchSpecs({
      suggestions: duplicateSuggestions,
      selectedIndices: [true, true],
      workspaceRepositories: [repoOe],
      defaultProviderId: "claude",
      batchKey: "batch_dup",
    });
    const onlySucceededChild: ThreadSummary = {
      id: "th_dup_ok",
      parentThreadId: "th_lead_dup",
      title: "Add unit test",
      workspaceConnectionId: "ws_1",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
      },
      environmentKind: "git-worktree",
      environmentConfig: { repositoryId: "repo_oe" },
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "running",
      activeTurnId: null,
      providerId: "claude",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
    };

    const correlated = correlateBatchChildrenToSuggestions({
      suggestions: duplicateSuggestions,
      selectedIndices: [true, true],
      specs,
      batch: {
        id: "db_dup",
        parentThreadId: "th_lead_dup",
        workspaceConnectionId: "ws_1",
        idempotencyKey: "batch_dup",
        status: "partial",
        maxConcurrency: 2,
        childSpecs: specs,
        childThreadIds: [onlySucceededChild.id],
        perChildStatus: {
          [specs[0]!.clientRequestId]: {
            status: "failed",
            errorMessage: "Failed first",
          },
          [specs[1]!.clientRequestId]: {
            status: "launched",
            threadId: onlySucceededChild.id,
          },
        },
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      createdChildren: [onlySucceededChild],
      workspaceRepositories: [repoOe],
    });
    assert.equal(correlated[0], undefined);
    assert.equal(correlated[1]?.id, onlySucceededChild.id);

    const resolved = resolveStartedChildrenForSuggestions({
      suggestions: duplicateSuggestions,
      workspaceRepositories: [repoOe],
      childThreads: [onlySucceededChild],
      startedByIndex: correlated,
    });
    assert.equal(resolved[0], null);
    assert.equal(resolved[1]?.id, onlySucceededChild.id);

    const cardHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "dup_partial_card",
        parentThread: { ...onlySucceededChild, id: "th_lead_dup", isLead: true, parentThreadId: null },
        suggestions: duplicateSuggestions,
        workspaceRepositories: [repoOe],
        childThreads: [onlySucceededChild],
        onSpawnChildBatch: async () => ({} as never),
      }),
    );
    assert.match(cardHtml, /1 started · 1 remaining/);
    assert.match(cardHtml, /Start 1 subthread/);
    assert.doesNotMatch(cardHtml, /Started 2 subthreads/);
  });

  it("Astra 6.3 P2: remounting duplicate (title, repo) suggestions matches discriminating attributes and keeps failed suggestion 0 prompt retryable", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };
    const repoCloud: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_cloud",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything-cloud",
        shortTag: "cloud",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };

    const suggestions = [
      {
        id: "dup_fail_0",
        title: "Implement webhook validation",
        description: "Direct checkout pass with Claude",
        prompt: "Failed prompt for suggestion 0",
        repositoryId: "repo_oe",
        useWorktree: false,
        providerId: "claude",
        referenceRepositoryIds: [],
        task: "TASK-101",
      },
      {
        id: "dup_ok_1",
        title: "Implement webhook validation",
        description: "Isolated worktree pass with Codex",
        prompt: "Succeeded prompt for suggestion 1",
        repositoryId: "repo_oe",
        useWorktree: true,
        branchName: "feat/webhook-codex",
        providerId: "codex",
        referenceRepositoryIds: ["repo_cloud"],
        task: "TASK-102",
      },
    ];

    const succeededChild1: ThreadSummary = {
      id: "th_dup_1",
      parentThreadId: "th_lead_remount",
      title: "Implement webhook validation",
      workspaceConnectionId: "ws_1",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
      },
      environmentKind: "git-worktree",
      environmentConfig: { repositoryId: "repo_oe" },
      environmentRoots: [
        {
          id: "root_p",
          revisionId: "rev_1",
          threadId: "th_dup_1",
          repositoryId: "repo_oe",
          checkoutId: "chk_p",
          role: "primary",
          access: "rw",
          resolvedRootPath: "/tmp/wt",
          repoRootPath: "/tmp/oe",
          worktreePath: "/tmp/wt",
          worktreeBranch: "feat/webhook-codex",
          baseRef: "main",
          managedWorktree: true,
          worktreeRemovedAt: null,
        },
        {
          id: "root_r",
          revisionId: "rev_1",
          threadId: "th_dup_1",
          repositoryId: "repo_cloud",
          checkoutId: "chk_r",
          role: "reference",
          access: "ro",
          resolvedRootPath: "/tmp/cloud",
          repoRootPath: "/tmp/cloud",
          worktreePath: null,
          worktreeBranch: null,
          baseRef: null,
          managedWorktree: false,
          worktreeRemovedAt: null,
        },
      ],
      explicitRecords: [
        {
          threadId: "th_dup_1",
          workspaceId: "ws_1",
          module: "projects",
          entity: "task",
          recordId: "TASK-102",
          label: "TASK-102",
          linkRole: "linked",
          createdAt: "2026-12-19T00:00:00.000Z",
        },
      ],
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "running",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
    };

    // Remounted state (no startedByIndex): child1 must match suggestion 1 ONLY
    const resolved = resolveStartedChildrenForSuggestions({
      suggestions,
      workspaceRepositories: [repoOe, repoCloud],
      childThreads: [succeededChild1],
    });
    assert.equal(resolved[0], null);
    assert.equal(resolved[1]?.id, succeededChild1.id);

    // Mismatched provider/worktree suggestion alone must NOT attach succeededChild1
    const incompatibleOnly = resolveStartedChildrenForSuggestions({
      suggestions: [suggestions[0]!],
      workspaceRepositories: [repoOe, repoCloud],
      childThreads: [succeededChild1],
    });
    assert.equal(incompatibleOnly[0], null);

    // Confirmed retry spec on remounted card submits suggestion 0's exact failed prompt
    const retrySpecs = buildConfirmedChildBatchSpecs({
      suggestions,
      selectedIndices: resolved.map((c) => !c),
      workspaceRepositories: [repoOe, repoCloud],
      defaultProviderId: "claude",
      batchKey: "retry_batch",
    });
    assert.equal(retrySpecs.length, 1);
    assert.equal(retrySpecs[0]?.prompt, "Failed prompt for suggestion 0");
    assert.equal(retrySpecs[0]?.providerId, "claude");
    assert.equal(retrySpecs[0]?.useWorktree, false);

    // Rendered remounted card keeps suggestion 0 retryable and marks suggestion 1 started
    const cardHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "dup_remount_card",
        parentThread: {
          ...succeededChild1,
          id: "th_lead_remount",
          isLead: true,
          parentThreadId: null,
        },
        suggestions,
        workspaceRepositories: [repoOe, repoCloud],
        childThreads: [succeededChild1],
        onSpawnChildBatch: async () => ({} as never),
      }),
    );
    assert.match(cardHtml, /1 started · 1 remaining/);
    assert.match(cardHtml, /Failed prompt for suggestion 0/);
    assert.match(cardHtml, /Start 1 subthread/);
  });

  it("Astra 6.3 P2: originPrompt correlates 100%-identical duplicate suggestions differing ONLY by prompt on remount", () => {
    const repoOe: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "repo_oe",
        workspaceConnectionId: "ws_1",
        kind: "git",
        name: "owneverything",
        shortTag: "oe",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };

    const suggestions = [
      {
        title: "Identical task",
        description: "Shared description",
        prompt: "Prompt X",
        repositoryId: "repo_oe",
        useWorktree: true,
        branchName: "feat/shared",
        providerId: "claude",
        localApprovalMode: "standard",
      },
      {
        title: "Identical task",
        description: "Shared description",
        prompt: "Prompt Y",
        repositoryId: "repo_oe",
        useWorktree: true,
        branchName: "feat/shared",
        providerId: "claude",
        localApprovalMode: "standard",
      },
    ];

    const childY: ThreadSummary = {
      id: "th_prompt_y",
      parentThreadId: "th_lead_prompt",
      title: "Identical task",
      workspaceConnectionId: "ws_1",
      archivedAt: null,
      pinned: false,
      section: "default",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
        localApprovalMode: "standard",
      },
      environmentKind: "git-worktree",
      environmentConfig: {
        repositoryId: "repo_oe",
        branchName: "feat/shared",
      },
      originKind: "user",
      originRef: null,
      originPrompt: "Prompt Y",
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T00:00:00.000Z",
      status: "running",
      activeTurnId: null,
      providerId: "claude",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
    };

    // Prompt X failed; only childY (originPrompt: "Prompt Y") exists on remount
    const resolved = resolveStartedChildrenForSuggestions({
      suggestions,
      workspaceRepositories: [repoOe],
      childThreads: [childY],
    });
    assert.equal(resolved[0], null);
    assert.equal(resolved[1]?.id, childY.id);

    // Retry specs submit ONLY Prompt X
    const retrySpecs = buildConfirmedChildBatchSpecs({
      suggestions,
      selectedIndices: resolved.map((c) => !c),
      workspaceRepositories: [repoOe],
      defaultProviderId: "claude",
      batchKey: "retry_prompt_x",
    });
    assert.equal(retrySpecs.length, 1);
    assert.equal(retrySpecs[0]?.prompt, "Prompt X");

    const cardHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "prompt_only_diff_card",
        parentThread: {
          ...childY,
          id: "th_lead_prompt",
          isLead: true,
          parentThreadId: null,
        },
        suggestions,
        workspaceRepositories: [repoOe],
        childThreads: [childY],
        onSpawnChildBatch: async () => ({} as never),
      }),
    );
    assert.match(cardHtml, /1 started · 1 remaining/);
    assert.match(cardHtml, /Prompt X/);
    assert.match(cardHtml, /Start 1 subthread/);
  });

  it("rejects mixed git+folder worktree downgrade, resolves environmentId preview/spec consistently, and preserves logical parent-folder bundle selection", () => {
    const gitRepoA = makeM4BRepo("repo_a", "core", "core", "/tmp/core");
    const plainFolderB: WorkspaceRepositoryWithCheckout = {
      ...makeM4BRepo("repo_plain", "docs", "docs", "/tmp/docs"),
      repository: {
        ...makeM4BRepo("repo_plain", "docs", "docs", "/tmp/docs").repository,
        kind: "folder",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
      },
    };
    const parentFolder: WorkspaceRepositoryWithCheckout = {
      ...makeM4BRepo("repo_parent", "Stack", "stack", "/tmp/stack"),
      repository: {
        ...makeM4BRepo("repo_parent", "Stack", "stack", "/tmp/stack").repository,
        kind: "folder",
        normalizedRemoteUrl: null,
        scmHost: null,
        externalRepoFullName: null,
      },
      nestedRepositoryIds: ["repo_a"],
    };
    const localEnv = {
      id: "env_local_stack",
      workspaceConnectionId: "ws_m4b",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Direct Stack",
      description: null,
      runtimeKind: "local-folder" as const,
      primaryRepositoryId: "repo_a",
      writableRepositoryIds: ["repo_a"],
      referenceRepositoryIds: ["repo_plain"],
      defaultLocalApprovalMode: "standard" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      archivedAt: null,
      createdAt: "2026-12-23T00:00:00.000Z",
      updatedAt: "2026-12-23T00:00:00.000Z",
    };

    // 1. Mixed [Git A, plain folder B] with useWorktree:true + accept-edits MUST NOT silently downgrade
    const mixedPlan = resolveSubthreadItemPlan({
      item: {
        id: "mixed-wt",
        title: "Mixed worktree",
        description: "Edit both targets",
        prompt: "Edit both",
        repositoryId: "repo_a",
        writableRepositoryIds: ["repo_a", "repo_plain"],
        useWorktree: true,
        localApprovalMode: "accept-edits",
      },
      index: 0,
      workspaceRepositories: [gitRepoA, plainFolderB],
      workspaceEnvironments: [localEnv],
      safeBatchPrefix: "test",
    });
    assert.ok(mixedPlan.invalidReason);
    assert.equal(mixedPlan.spec, null);

    // 2. Named environmentId resolves name + writable + ref labels and omits useWorktree when unset
    const envPlan = resolveSubthreadItemPlan({
      item: {
        id: "env-child",
        title: "Named env child",
        description: "Inspect named stack",
        prompt: "Inspect stack",
        providerId: "claude",
        model: "claude-opus-5-6",
        effort: "high",
        environmentId: "env_local_stack",
      },
      index: 1,
      workspaceRepositories: [gitRepoA, plainFolderB],
      workspaceEnvironments: [localEnv],
      safeBatchPrefix: "test",
    });
    assert.equal(envPlan.invalidReason, null);
    assert.equal(envPlan.environmentName, "Direct Stack");
    assert.deepEqual(envPlan.writableLabels, ["core"]);
    assert.deepEqual(envPlan.referenceTags, ["docs"]);
    assert.equal(envPlan.isWorktree, false);
    assert.equal(envPlan.spec?.environmentId, "env_local_stack");
    assert.equal(envPlan.spec?.providerId, "claude");
    assert.equal(envPlan.spec?.model, "claude-opus-5-6");
    assert.equal(envPlan.spec?.effort, "high");
    assert.equal(envPlan.model, "claude-opus-5-6");
    assert.equal("useWorktree" in (envPlan.spec ?? {}), false);

    // 3. Conflicting environmentId + explicit repositoryId is invalid
    const conflictPlan = resolveSubthreadItemPlan({
      item: {
        id: "conflict-child",
        title: "Conflict",
        description: "Conflicting fields",
        prompt: "Bad",
        environmentId: "env_local_stack",
        repositoryId: "repo_plain",
      },
      index: 2,
      workspaceRepositories: [gitRepoA, plainFolderB],
      workspaceEnvironments: [localEnv],
      safeBatchPrefix: "test",
    });
    assert.ok(conflictPlan.invalidReason);
    assert.equal(conflictPlan.spec, null);

    // 4. Parent-folder bundle thread resolves logical parent folder from activeEnvironmentSelection
    const bundleThread: ThreadSummary = {
      ...makeM4BThread({ id: "th_bundle_parent", title: "Stack bundle" }),
      environmentKind: "git-worktree",
      environmentConfig: {
        environmentId: "env_stack_wt",
        worktreeBundleId: "wb-1",
        worktreeBundleDir: "/app/worktree-bundles/th_bundle_parent/wb-1",
        cwd: "/app/worktree-bundles/th_bundle_parent/wb-1",
      },
      activeEnvironmentSelection: {
        mode: "repos",
        environmentId: "env_stack_wt",
        primaryRepositoryId: "repo_parent",
        writableRepositoryIds: ["repo_parent"],
        referenceRepositoryIds: [],
        worktree: true,
      },
      environmentRoots: [
        {
          id: "root_child_a",
          revisionId: "rev_1",
          threadId: "th_bundle_parent",
          repositoryId: "repo_a",
          checkoutId: "chk_a",
          role: "primary",
          access: "rw",
          resolvedRootPath: "/app/worktree-bundles/th_bundle_parent/wb-1/core",
          repoRootPath: "/tmp/core",
          worktreePath: "/app/worktree-bundles/th_bundle_parent/wb-1/core",
          worktreeBranch: "oe/stack",
          baseRef: null,
          managedWorktree: true,
          worktreeRemovedAt: null,
          worktreeBundleMemberId: "wbm-1",
        },
      ],
    };
    const resolvedWritables = resolveWritableRepositoriesForThread(
      bundleThread,
      [parentFolder, gitRepoA, plainFolderB],
    );
    assert.deepEqual(
      resolvedWritables.map((r) => r.repository.id),
      ["repo_parent"],
    );
  });

  it("ADR 0106 renderer regressions: suggestion matching distinguishes model/effort, confirmation card renders effort, and ContextRail disables unsupported providers and unready models", () => {
    const parent = makeM4BThread({
      id: "th_parent_106",
      title: "Review parent",
      isLead: true,
    });
    const existingSonnetChild: ThreadSummary = {
      ...makeM4BThread({
        id: "th_child_sonnet",
        title: "Security review",
        parentThreadId: parent.id,
      }),
      providerId: "claude",
      model: "claude-sonnet-4-6",
      effort: "low",
    };

    // An existing Sonnet child must NOT mark a new Opus proposal with identical title/prompt/provider as started
    const resolvedOpus = resolveStartedChildrenForSuggestions({
      suggestions: [
        {
          id: "rev-opus",
          title: "Security review",
          description: "Deep review",
          prompt: "Audit the diff",
          providerId: "claude",
          model: "claude-opus-5-6",
          effort: "high",
        },
      ],
      workspaceRepositories: [],
      childThreads: [existingSonnetChild],
    });
    assert.equal(resolvedOpus[0], null);

    // Same model but different effort must also NOT match
    const resolvedDiffEffort = resolveStartedChildrenForSuggestions({
      suggestions: [
        {
          id: "rev-sonnet-high",
          title: "Security review",
          description: "Deep review",
          prompt: "Audit the diff",
          providerId: "claude",
          model: "claude-sonnet-4-6",
          effort: "high",
        },
      ],
      workspaceRepositories: [],
      childThreads: [existingSonnetChild],
    });
    assert.equal(resolvedDiffEffort[0], null);

    // Exact model + effort match resolves cleanly
    const resolvedExact = resolveStartedChildrenForSuggestions({
      suggestions: [
        {
          id: "rev-sonnet-low",
          title: "Security review",
          description: "Quick review",
          prompt: "Audit the diff",
          providerId: "claude",
          model: "claude-sonnet-4-6",
          effort: "low",
        },
      ],
      workspaceRepositories: [],
      childThreads: [existingSonnetChild],
    });
    assert.equal(resolvedExact[0]?.id, existingSonnetChild.id);

    // SuggestedSubthreadsCard renders both model and effort
    const cardHtml = renderToStaticMarkup(
      createElement(SuggestedSubthreadsCard, {
        cardKey: "card-106",
        parentThread: parent,
        suggestions: [
          {
            id: "rev-opus",
            title: "Security review",
            description: "Deep review",
            prompt: "Audit the diff",
            providerId: "claude",
            model: "claude-opus-5-6",
            effort: "max",
          },
        ],
        workspaceRepositories: [],
        childThreads: [],
        defaultProviderId: "codex",
        onSpawnChildBatch: async () => {
          throw new Error("not called during SSR");
        },
      }),
    );
    assert.ok(cardHtml.includes("claude-opus-5-6"));
    assert.ok(cardHtml.includes("max"));

    // ContextRail New subthread form disables unsupported providers (gemini in business mode, unconfigured BYOK)
    const providersFixture: readonly DriverCapabilities[] = [
      {
        id: "gemini",
        displayName: "Gemini CLI",
        supportedProfiles: ["folder-read", "folder-write", "code-execution"],
        supportedApprovalModes: ["standard", "accept-edits", "full-access"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
      {
        id: "byok",
        displayName: "Direct API (BYOK)",
        supportedProfiles: ["business"],
        supportedApprovalModes: ["standard"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
        models: [
          { id: "anthropic:claude-opus-5-6", provider: "anthropic", label: "Opus 5.6", ready: false },
          { id: "openai:gpt-6.3-astra", provider: "openai", label: "GPT-6.3 Astra", ready: true },
        ],
      },
      {
        id: "codex",
        displayName: "Codex",
        supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
        supportedApprovalModes: ["standard", "accept-edits", "full-access"],
        streaming: true,
        durableResume: true,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: true,
      },
    ];
    // Business mode: Gemini CLI is unsupported, BYOK falls back only to ready models,
    // and stale/unready model selection is cleared instead of submitted.
    const bizPicker = resolveNewSubthreadPickerState({
      requestedProviderId: "gemini",
      requestedModel: "anthropic:claude-opus-5-6",
      selectedRepo: null,
      defaultProviderId: "byok",
      providers: providersFixture,
      providerCatalogs: {},
    });
    assert.equal(bizPicker.effectiveProfile, "business");
    assert.equal(bizPicker.isProviderSupported(providersFixture[0]!), false); // gemini unsupported in business
    assert.equal(bizPicker.isProviderSupported(providersFixture[1]!), true); // byok has ready openai model
    assert.equal(bizPicker.effectiveProviderId, "byok");
    assert.equal(bizPicker.effectiveModel, ""); // unready opus model cleared!
    assert.equal(
      bizPicker.selectableModelRows.find(
        (r) => r.modelId === "anthropic:claude-opus-5-6",
      )?.disabled,
      true,
    );
    assert.equal(
      bizPicker.selectableModelRows.find(
        (r) => r.modelId === "openai:gpt-6.3-astra",
      )?.disabled,
      false,
    );

    // Local repo mode: BYOK is unsupported (business-only), falls back cleanly to eligible provider
    const localPicker = resolveNewSubthreadPickerState({
      requestedProviderId: "byok",
      requestedModel: "openai:gpt-6.3-astra",
      selectedRepo: makeM4BRepo("repo_picker", "Core", "core", "/tmp/core"),
      defaultProviderId: "byok",
      providers: providersFixture,
      providerCatalogs: {},
    });
    assert.equal(localPicker.effectiveProfile, "code-execution");
    assert.equal(localPicker.isProviderSupported(providersFixture[1]!), false); // byok unsupported locally
    assert.equal(localPicker.effectiveProviderId, "gemini");
    assert.equal(localPicker.effectiveModel, ""); // stale BYOK model cleared!

    const railHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: parent,
        records: [],
        interactions: [],
        activeTab: "subs",
        providers: providersFixture,
        defaultProviderId: "byok",
        onSpawnChildThread: async () => {},
        onOpenRecord: () => {},
      }),
    );
    assert.ok(railHtml.includes("+ New subthread"));
  });
});
