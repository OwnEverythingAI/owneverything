import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { FakeDriver } from "../sidecar/providers/fake-driver.ts";
import { ThreadStore } from "../sidecar/store/thread-store.ts";
import { ThreadHost } from "../sidecar/thread-host.ts";
import { WorkspaceConnectionRegistry } from "../sidecar/workspace-connection.ts";
import {
  buildSidebarSections,
  getExplicitProjectLabelForThread,
  isHiddenLegacyEmptyThread,
} from "./components/Sidebar.tsx";
import { buildTimelineRows } from "./components/timeline.ts";
import { buildChangeSetKey } from "./extensions/code/CodePanel.tsx";
import { formatIpcError } from "./ipc.ts";
import { createCockpitStore, type CockpitTransport } from "./store/cockpitStore.ts";
import {
  hasThreadChangesPanel,
  type LocalModeStatus,
  type ThreadStreamEvent,
  type ThreadSummary,
  type WorkspaceSummary,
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
    dataDir: "/tmp/oe-stage2-chal",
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

describe("Stage 2 Frontend Challenger Regressions", () => {
  it("does not silently escalate defaultsByWorkspace to accept-edits after a one-off full-access createAndSend", async () => {
    const appDataDir = makeTempDir("oe-s2-chal-db-");
    const grantedRoot = makeTempDir("oe-s2-chal-folder-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
      blobsDir: path.join(appDataDir, "blobs"),
    });
    const registry = new WorkspaceConnectionRegistry({
      store,
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            result: { id: "mem_chal", role: "owner", tokenId: "tok_chal" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    await registry.hydrateFromStore();
    await registry.syncPairedWorkspaces([
      {
        id: "ws_chal_full",
        name: "Chal Full",
        baseUrl: "https://chal-full.example",
        token: "oe_user_chal_full",
      },
    ]);
    const host = new ThreadHost({
      store,
      connectionRegistry: registry,
      drivers: [new FakeDriver({ chunkDelayMs: 5 })],
      defaultProviderId: "fake",
      appDataDir,
      grantedFolders: [grantedRoot],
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
              id: "ws_chal_full",
              name: "Chal Full",
              baseUrl: "https://chal-full.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
          listGrantedFolders: async () => [grantedRoot],
        },
      ),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.initialize();
      await cockpit.startNewThreadDraft("ws_chal_full");
      await cockpit.createAndSend({
        workspaceConnectionId: "ws_chal_full",
        text: "One-off full access run",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: grantedRoot, folderPath: grantedRoot },
        localApprovalMode: "full-access",
        confirmEscalation: true,
      });

      const frontendDefaults =
        cockpit.getSnapshot().defaultsByWorkspace["ws_chal_full"];
      const { defaults: sidecarDefaults } =
        await host.getComposerDefaults("ws_chal_full");

      assert.equal(sidecarDefaults.localApprovalMode, "standard");
      assert.equal(sidecarDefaults.autoAcceptEditsOptIn, false);
      assert.equal(frontendDefaults?.localApprovalMode, "standard");
      assert.equal(frontendDefaults?.autoAcceptEditsOptIn, false);
    } finally {
      cockpit._disposeTimers();
      await host.close();
      await store.close();
    }
  });

  it("keeps optimistic user bubble visible when sendTurn RPC ack arrives before turn_accepted stream event", async () => {
    let channelCb: ((ev: ThreadStreamEvent) => void) | null = null;
    let deferredEmit: (() => void) | null = null;
    const emitDeferred = () => {
      deferredEmit?.();
    };
    const thread: ThreadSummary = {
      id: "th_early_ack",
      title: "Early ack",
      workspaceConnectionId: "ws_ack",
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
        capabilityProfile: "business",
        localApprovalMode: "standard",
      },
      environmentKind: "workspace-only",
      environmentConfig: { providerId: "codex" },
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
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      hasTurns: false,
    };

    const cockpit = createCockpitStore(
      makeBaseTransport(async (method, params = {}, onEvent) => {
        if (method === "thread.subscribe") {
          if (onEvent) channelCb = onEvent as (ev: ThreadStreamEvent) => void;
          return {
            subscriptionId: "sub_early",
            epoch: 1,
            snapshot: {
              thread,
              viewState: {
                threadId: "th_early_ack",
                draftText: "",
                lastReadSeq: 1,
                scrollOffset: 0,
                contextRailOpen: false,
                updatedAt: "2026-12-19T00:00:00.000Z",
              },
              messages: [],
              turns: [],
              interactions: [],
              queuedInputs: [],
              records: [],
              toolExecutions: [],
              toolCalls: [],
              providerSessions: [],
              lastSeq: 1,
              hasMoreMessages: false,
              oldestMessageSeq: null,
            },
            events: [],
            hasMoreEvents: false,
            nextAfterSeq: 1,
            gapDetected: false,
          } as never;
        }
        if (method === "thread.sendTurn") {
          const clientRequestId = String(params["clientRequestId"]);
          const text = String(params["text"]);
          deferredEmit = () => {
            channelCb?.({
              type: "thread_event",
              threadId: "th_early_ack",
              subscriptionId: "sub_early",
              payload: {
                threadId: "th_early_ack",
                seq: 2,
                eventId: "ev_2",
                turnId: "turn_2",
                providerSessionId: null,
                createdAt: "2026-12-19T00:00:01.000Z",
                kind: "turn_accepted",
                payload: {
                  turnId: "turn_2",
                  turnSeq: 1,
                  userMessageId: "msg_u1",
                  text,
                  clientRequestId,
                  turn: {
                    id: "turn_2",
                    threadId: "th_early_ack",
                    providerSessionId: null,
                    turnSeq: 1,
                    status: "accepted",
                    principalKind: "human",
                    triggerKind: "user_message",
                    errorCode: null,
                    errorMessage: null,
                    rateLimitResetAt: null,
                    startedAt: "2026-12-19T00:00:01.000Z",
                    finishedAt: null,
                  },
                  userMessage: {
                    id: "msg_u1",
                    threadId: "th_early_ack",
                    turnId: "turn_2",
                    role: "user",
                    content: { text },
                    attachments: [],
                    blobPath: null,
                    seq: 1,
                    eventSeq: 2,
                    finalized: true,
                    createdAt: "2026-12-19T00:00:01.000Z",
                    updatedAt: "2026-12-19T00:00:01.000Z",
                  },
                },
              },
            });
          };
          return {
            threadId: "th_early_ack",
            turnId: "turn_2",
            acceptedSeq: 2,
            queued: false,
            clientRequestId,
          } as never;
        }
        return {} as never;
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.subscribeThread("th_early_ack");
      await cockpit.sendTurn({
        threadId: "th_early_ack",
        text: "Visible before event",
      });

      const snapMid = cockpit.getSnapshot();
      const rowsMid = buildTimelineRows({
        thread: snapMid.threadsById["th_early_ack"] ?? null,
        messages: snapMid.messagesByThread["th_early_ack"] ?? [],
        turns: snapMid.turnsByThread["th_early_ack"] ?? [],
        streamingDelta: null,
        interactions: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        optimisticSends: snapMid.optimisticSendsByThread["th_early_ack"] ?? [],
        unreadCutoffSeq: null,
        rateLimitState: null,
        principalMismatchError: null,
      });
      assert.equal(
        rowsMid.filter((r) => r.kind === "user_message").length,
        1,
        "Optimistic user bubble must remain visible until turn_accepted delivers server userMessage",
      );

      emitDeferred();
      const snapFinal = cockpit.getSnapshot();
      const rowsFinal = buildTimelineRows({
        thread: snapFinal.threadsById["th_early_ack"] ?? null,
        messages: snapFinal.messagesByThread["th_early_ack"] ?? [],
        turns: snapFinal.turnsByThread["th_early_ack"] ?? [],
        streamingDelta: null,
        interactions: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        optimisticSends: snapFinal.optimisticSendsByThread["th_early_ack"] ?? [],
        unreadCutoffSeq: null,
        rateLimitState: null,
        principalMismatchError: null,
      });
      assert.equal(
        rowsFinal.filter((r) => r.kind === "user_message").length,
        1,
      );
    } finally {
      cockpit._disposeTimers();
    }
  });

  it("reconciles unconfirmed optimistic user bubble on gapDetected snapshot reload without rendering duplicate user rows", async () => {
    const baseThread: ThreadSummary = {
      id: "th_gap_opt",
      title: "Gap opt",
      workspaceConnectionId: "ws_gap",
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
        capabilityProfile: "business",
        localApprovalMode: "standard",
      },
      environmentKind: "workspace-only",
      environmentConfig: { providerId: "codex" },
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
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      hasTurns: false,
    };
    const persistedMsgs: Array<Record<string, unknown>> = [];

    const cockpit = createCockpitStore(
      makeBaseTransport(async (method, params = {}) => {
        if (method === "thread.subscribe") {
          return {
            subscriptionId: "sub_gap",
            epoch: 2,
            snapshot: {
              thread: { ...baseThread, lastSeq: 3 },
              viewState: {
                threadId: "th_gap_opt",
                draftText: "",
                lastReadSeq: 3,
                scrollOffset: 0,
                contextRailOpen: false,
                updatedAt: "2026-12-19T00:00:00.000Z",
              },
              messages: persistedMsgs,
              turns: [],
              interactions: [],
              queuedInputs: [],
              records: [],
              toolExecutions: [],
              toolCalls: [],
              providerSessions: [],
              lastSeq: 3,
              hasMoreMessages: false,
              oldestMessageSeq: 2,
            },
            events: [],
            hasMoreEvents: false,
            nextAfterSeq: 3,
            gapDetected: true,
          } as never;
        }
        if (method === "thread.sendTurn") {
          persistedMsgs.push({
            id: "msg_persisted_u1",
            threadId: "th_gap_opt",
            turnId: "turn_2",
            role: "user",
            content: { text: String(params["text"]) },
            attachments: [],
            blobPath: null,
            seq: 2,
            eventSeq: 3,
            finalized: true,
            createdAt: "2026-12-19T00:00:02.000Z",
            updatedAt: "2026-12-19T00:00:02.000Z",
          });
          throw new Error("Channel closed while sending turn");
        }
        return {} as never;
      }),
      { flushIntervalMs: 10 },
    );

    try {
      cockpit._applySnapshotForTest({
        thread: baseThread,
        viewState: {
          threadId: "th_gap_opt",
          draftText: "",
          lastReadSeq: 1,
          scrollOffset: 0,
          contextRailOpen: false,
          updatedAt: "2026-12-19T00:00:00.000Z",
        },
        messages: [],
        turns: [],
        interactions: [],
        queuedInputs: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        providerSessions: [],
        lastSeq: 1,
        hasMoreMessages: false,
        oldestMessageSeq: null,
      });

      await assert.rejects(
        () =>
          cockpit.sendTurn({
            threadId: "th_gap_opt",
            text: "Persisted before drop",
          }),
        /Channel closed/,
      );
      await cockpit.subscribeThread("th_gap_opt");

      const snap = cockpit.getSnapshot();
      const rows = buildTimelineRows({
        thread: snap.threadsById["th_gap_opt"] ?? null,
        messages: snap.messagesByThread["th_gap_opt"] ?? [],
        turns: snap.turnsByThread["th_gap_opt"] ?? [],
        streamingDelta: null,
        interactions: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        optimisticSends: snap.optimisticSendsByThread["th_gap_opt"] ?? [],
        unreadCutoffSeq: null,
        rateLimitState: null,
        principalMismatchError: null,
      });
      assert.equal(
        rows.filter((r) => r.kind === "user_message").length,
        1,
        "Persisted snapshot user message must reconcile matching unconfirmed optimistic bubble",
      );
    } finally {
      cockpit._disposeTimers();
    }
  });

  it("does not select a hidden legacy empty New thread as activeThreadId when visible threads exist", async () => {
    const legacyEmpty: ThreadSummary = {
      id: "th_legacy_empty",
      title: "New thread",
      workspaceConnectionId: "ws_leg",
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
        capabilityProfile: "business",
        localApprovalMode: "standard",
      },
      environmentKind: "workspace-only",
      environmentConfig: {},
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:10.000Z",
      updatedAt: "2026-12-19T00:00:10.000Z",
      status: "idle",
      activeTurnId: null,
      providerId: "codex",
      model: null,
      lastSeq: 1,
      lastReadSeq: 1,
      unreadCount: 0,
      pendingInteractionCount: 0,
      queuedInputCount: 0,
      hasTurns: false,
    };
    const realThread: ThreadSummary = {
      ...legacyEmpty,
      id: "th_real",
      title: "Real thread",
      updatedAt: "2026-12-19T00:00:05.000Z",
      hasTurns: true,
    };

    const cockpit = createCockpitStore(
      makeBaseTransport(async (method) => {
        if (method === "thread.list") {
          return { threads: [legacyEmpty, realThread] } as never;
        }
        return {} as never;
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await cockpit.refreshThreads("ws_leg");
      const activeId = cockpit.getSnapshot().activeThreadIdByWorkspace["ws_leg"];
      assert.equal(isHiddenLegacyEmptyThread(legacyEmpty), true);
      assert.equal(
        activeId,
        "th_real",
        "refreshThreads must skip hidden legacy empty New thread rows when choosing activeThreadId",
      );
    } finally {
      cockpit._disposeTimers();
    }
  });

  it("M2B/M3C Challenger: preserves raw Tauri IPC string rejections verbatim (Trap 7), scopes SearchPalette to activeWorkspaceId (Trap 6), excludes referenced records from Project grouping (Trap 5), and separates same-repo child change sets", async () => {
    // 1. Trap 7: ThreadCanvas must never collapse raw Tauri string rejections via `err instanceof Error`
    const srcDir = path.dirname(new URL(import.meta.url).pathname);
    const canvasSource = fs.readFileSync(
      path.join(srcDir, "components/ThreadCanvas.tsx"),
      "utf8",
    );
    assert.equal(
      /instanceof Error/.test(canvasSource),
      false,
      "ThreadCanvas.tsx must use formatIpcError rather than err instanceof Error",
    );
    assert.match(canvasSource, /formatIpcError/);
    assert.equal(
      formatIpcError("Use a Git repository for worktree mode.", "Fallback"),
      "Use a Git repository for worktree mode.",
    );
    assert.equal(
      canvasSource.includes("grantedFolders[0]"),
      false,
      "ThreadCanvas.tsx must not silently preselect grantedFolders[0]",
    );
    assert.match(canvasSource, /zeroPrimary:\s*true/);

    // 2. Trap 7 at store layer: updateThreadEnvironment surfaces string rejection verbatim
    const rawRejection = "Cannot update environment while a turn is active.";
    const cockpit = createCockpitStore(
      makeBaseTransport(async (method, params) => {
        if (method === "thread.updateEnvironment") {
          throw rawRejection;
        }
        if (method === "thread.search") {
          return {
            hits: [],
            receivedWorkspaceId: params?.["workspaceConnectionId"] ?? null,
          } as never;
        }
        return {} as never;
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await assert.rejects(
        () =>
          cockpit.updateThreadEnvironment({
            threadId: "th_env_err",
            capabilityProfile: "code-execution",
            environmentKind: "git-worktree",
            confirmEscalation: true,
          }),
        (err: unknown) => {
          assert.equal(
            formatIpcError(err, "fallback"),
            rawRejection,
          );
          return true;
        },
      );

      // 3. Trap 6: App.tsx passes activeWorkspaceId to searchThreads, and store forwards it
      const appSource = fs.readFileSync(path.join(srcDir, "App.tsx"), "utf8");
      assert.match(
        appSource,
        /cockpitStore\.searchThreads\(q,\s*activeWorkspaceId\)/,
      );
      let seenWorkspaceArg: unknown = null;
      const searchCockpit = createCockpitStore(
        makeBaseTransport(async (method, params) => {
          if (method === "thread.search") {
            seenWorkspaceArg = params?.["workspaceConnectionId"];
            return { hits: [] } as never;
          }
          return {} as never;
        }),
        { flushIntervalMs: 10 },
      );
      try {
        await searchCockpit.searchThreads("oauth", "ws_scoped_1");
        assert.equal(seenWorkspaceArg, "ws_scoped_1");
      } finally {
        searchCockpit._disposeTimers();
      }
    } finally {
      cockpit._disposeTimers();
    }

    // 4. Trap 5: Project grouping excludes incidental "referenced" reads
    const baseThread: ThreadSummary = {
      id: "th_proj_1",
      title: "Ops audit",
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
        capabilityProfile: "business",
        localApprovalMode: "standard",
      },
      environmentKind: "workspace-only",
      environmentConfig: {},
      originKind: "user",
      originRef: null,
      scheduleId: null,
      scheduleRunId: null,
      agentRunId: null,
      threadKey: null,
      createdAt: "2026-12-19T00:00:00.000Z",
      updatedAt: "2026-12-19T10:00:00.000Z",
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
    };
    const referencedOnly = [
      {
        threadId: baseThread.id,
        workspaceId: "ws_1",
        module: "projects",
        entity: "project",
        recordId: "p1",
        label: "Secret Mentioned Project",
        linkRole: "referenced" as const,
        createdAt: "2026-12-19T00:00:00.000Z",
      },
    ];
    assert.equal(getExplicitProjectLabelForThread(referencedOnly), null);
    const { sections } = buildSidebarSections({
      filterMode: "all",
      threads: [baseThread],
      groupMode: "project",
      workspaceRepositories: [],
      recordsByThread: { [baseThread.id]: referencedOnly },
    });
    assert.equal(sections.length, 1);
    assert.equal(sections[0]?.heading, "No project");

    // 5. Same-repo child change sets stay distinct & 0-primary Lead mounts Changes panel
    assert.notEqual(
      buildChangeSetKey("th_child_1", "repo_shared"),
      buildChangeSetKey("th_child_2", "repo_shared"),
    );
    const leadParent: ThreadSummary = { ...baseThread, id: "th_lead", isLead: true };
    const codeChild: ThreadSummary = {
      ...baseThread,
      id: "th_child_code",
      parentThreadId: "th_lead",
      environmentKind: "git-worktree",
      executionPolicy: {
        ...baseThread.executionPolicy,
        capabilityProfile: "code-execution",
      },
    };
    assert.equal(hasThreadChangesPanel(leadParent, []), false);
    assert.equal(hasThreadChangesPanel(leadParent, [codeChild]), true);
  });
});
