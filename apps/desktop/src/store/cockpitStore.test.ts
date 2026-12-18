import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ApprovalsInlineView,
  computeInlineWebviewSyncInput,
} from "../App.tsx";
import {
  AppViewport,
  buildWorkspaceExternalUrl,
  buildWorkspaceWebPath,
} from "../components/AppViewport.tsx";
import {
  desktopOpenExternalUrl,
  desktopOpenLocalWorkspaceWindow,
  desktopOpenWorkspaceWindow,
  desktopSetProviderOverrides,
  desktopThreadRpc,
} from "../ipc.ts";
import {
  getCapabilityBadgeLabel,
  hasCodePanelCapability,
  hasFolderGrant,
} from "../types.ts";
import {
  createCockpitStore,
  getTotalAttentionCount,
  isAttentionThread,
  isHumanOnlyApprovalError,
  requiresDirectHumanConfirmation,
  selectInitialActiveWorkspaceId,
  type CockpitTransport,
} from "./cockpitStore.ts";
import type {
  LocalModeStatus,
  ProviderUsageResult,
  QueuedInput,
  ThreadEvent,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadStreamEvent,
  ThreadSubscribeResult,
  ThreadSummary,
  WorkspaceConnection,
  WorkspaceSummary,
} from "../types.ts";

function makeThread(overrides: Partial<ThreadSummary> = {}): ThreadSummary {
  return {
    id: overrides.id ?? "th_1",
    title: overrides.title ?? "Acme renewal prep",
    workspaceConnectionId: overrides.workspaceConnectionId ?? "ws_north",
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
    },
    environmentKind: "workspace-only",
    environmentConfig: {},
    originKind: "user",
    originRef: null,
    scheduleId: null,
    scheduleRunId: null,
    agentRunId: null,
    threadKey: null,
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    status: "idle",
    activeTurnId: null,
    providerId: "fake",
    model: "fake-1",
    lastSeq: 1,
    lastReadSeq: 1,
    unreadCount: 0,
    pendingInteractionCount: 0,
    queuedInputCount: 0,
    ...overrides,
  };
}

function makeSnapshot(thread: ThreadSummary, lastSeq = 1): ThreadSnapshot {
  return {
    thread,
    viewState: {
      threadId: thread.id,
      draftText: "",
      lastReadSeq: lastSeq,
      scrollOffset: 0,
      contextRailOpen: false,
      updatedAt: "2026-12-18T00:00:00.000Z",
    },
    messages: [
      {
        id: `msg_${thread.id}_1`,
        threadId: thread.id,
        turnId: "turn_1",
        role: "user",
        content: { text: "Initial prompt" },
        attachments: [],
        blobPath: null,
        seq: 1,
        finalized: true,
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    ],
    turns: [],
    interactions: [],
    queuedInputs: [],
    records: [],
    toolExecutions: [],
    providerSessions: [],
    lastSeq,
  };
}

function makeMockTransport(
  onRpc: (
    method: string,
    params: Record<string, unknown>,
    onEvent?: (ev: ThreadStreamEvent) => void,
  ) => Promise<unknown>,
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
    dataDir: "/tmp/oe-test",
  };
  return {
    isTauri: () => true,
    threadRpc: (method, params = {}, onEvent) =>
      onRpc(method, params, onEvent) as Promise<never>,
    listWorkspaces: async (): Promise<WorkspaceSummary[]> => [],
    pairWorkspace: async (input) => ({
      id: "ws_paired",
      name: input.name,
      baseUrl: input.baseUrl,
      hasToken: true,
      connected: true,
      lastSyncAt: null,
      lastError: null,
    }),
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
    listByokCredentials: async () => [
      { providerId: "anthropic", configured: false, keyHint: null },
      { providerId: "openai", configured: false, keyHint: null },
      { providerId: "google", configured: false, keyHint: null },
    ],
    setByokCredential: async (providerId, apiKey) => ({
      providerId,
      configured: true,
      keyHint: `...${apiKey.slice(-4)}`,
    }),
    deleteByokCredential: async () => {},
    ...overrides,
  };
}

describe("cockpitStore", () => {
  it("batches streaming deltas over a 150ms flush window and clears on turn completion", async () => {
    const store = createCockpitStore(
      makeMockTransport(async () => ({})),
      { flushIntervalMs: 150 },
    );

    try {
      const thread = makeThread({ id: "th_stream" });
      store._applySnapshotForTest(makeSnapshot(thread, 1));

      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications += 1;
      });

      store._injectStreamEventForTest({
        type: "stream_delta",
        threadId: "th_stream",
        payload: {
          threadId: "th_stream",
          turnId: "turn_2",
          messageId: "msg_stream_2",
          delta: "Hello ",
        },
      });
      store._injectStreamEventForTest({
        type: "stream_delta",
        threadId: "th_stream",
        payload: {
          threadId: "th_stream",
          turnId: "turn_2",
          messageId: "msg_stream_2",
          delta: "world!",
        },
      });

      // Not flushed synchronously on every token.
      assert.equal(notifications, 0);
      assert.equal(store.getSnapshot().streamingDeltaByThread["th_stream"] ?? null, null);

      await new Promise((resolve) => setTimeout(resolve, 185));

      assert.equal(notifications, 1);
      assert.equal(
        store.getSnapshot().streamingDeltaByThread["th_stream"]?.text,
        "Hello world!",
      );

      // Final turn completion event settles the message and clears streamingDeltaByThread.
      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_stream",
        payload: {
          threadId: "th_stream",
          seq: 2,
          eventId: "ev_2",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_completed",
          payload: {
            message: {
              id: "msg_stream_2",
              threadId: "th_stream",
              turnId: "turn_2",
              role: "assistant",
              content: { text: "Hello world!" },
              attachments: [],
              blobPath: null,
              seq: 2,
              finalized: true,
              createdAt: "2026-12-18T00:00:01.000Z",
              updatedAt: "2026-12-18T00:00:01.000Z",
            },
          },
          createdAt: "2026-12-18T00:00:01.000Z",
        },
      });

      assert.equal(store.getSnapshot().streamingDeltaByThread["th_stream"], null);
      assert.equal(
        store.getSnapshot().messagesByThread["th_stream"]?.length,
        2,
      );
      unsub();
    } finally {
      store._disposeTimers();
    }
  });

  it("applies afterSeq incremental updates without overwriting loaded thread messages", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const thread = makeThread({ id: "th_inc", lastSeq: 1 });
    const initialSnapshot = makeSnapshot(thread, 1);

    let subCount = 0;
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "thread.subscribe") {
          subCount += 1;
          if (subCount === 1) {
            return {
              subscriptionId: "sub_1",
              snapshot: initialSnapshot,
              events: [],
              gapDetected: false,
            } satisfies ThreadSubscribeResult;
          }
          // Second subscribe sends only incremental event seq=2 with gapDetected=false
          // and an intentionally stripped snapshot to verify it is NOT overwritten!
          const incrementalEvent: ThreadEvent = {
            threadId: "th_inc",
            seq: 2,
            eventId: "ev_inc_2",
            turnId: "turn_2",
            providerSessionId: null,
            kind: "turn_completed",
            payload: {
              message: {
                id: "msg_th_inc_2",
                threadId: "th_inc",
                turnId: "turn_2",
                role: "assistant",
                content: { text: "Incremental update" },
                attachments: [],
                blobPath: null,
                seq: 2,
                finalized: true,
                createdAt: "2026-12-18T00:00:02.000Z",
                updatedAt: "2026-12-18T00:00:02.000Z",
              },
            },
            createdAt: "2026-12-18T00:00:02.000Z",
          };
          return {
            subscriptionId: "sub_2",
            snapshot: { ...initialSnapshot, messages: [], lastSeq: 2 },
            events: [incrementalEvent],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        return {};
      }),
    );

    try {
      await store.subscribeThread("th_inc");
      assert.equal(store.getSnapshot().messagesByThread["th_inc"]?.length, 1);

      await store.subscribeThread("th_inc");
      assert.deepEqual(rpcCalls[1], {
        method: "thread.subscribe",
        params: { threadId: "th_inc", afterSeq: 1 },
      });
      // Original message preserved AND incremental message appended!
      const msgs = store.getSnapshot().messagesByThread["th_inc"] ?? [];
      assert.equal(msgs.length, 2);
      assert.equal(msgs[0]?.content.text, "Initial prompt");
      assert.equal(msgs[1]?.content.text, "Incremental update");
      assert.equal(store.getSnapshot().lastSeqByThread["th_inc"], 2);
    } finally {
      store._disposeTimers();
    }
  });

  it("supports queued follow-ups (enqueue, edit, reorder, cancel)", async () => {
    let seq = 0;
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "thread.enqueueFollowUp") {
          seq += 1;
          const qi: QueuedInput = {
            id: `qi_${seq}`,
            threadId: String(params["threadId"]),
            position: seq - 1,
            text: String(params["text"]),
            attachments: [],
            modelOverride: null,
            status: "queued",
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:00.000Z",
          };
          return { queuedInput: qi };
        }
        if (method === "thread.editQueuedInput") {
          const qi: QueuedInput = {
            id: String(params["inputId"]),
            threadId: String(params["threadId"]),
            position: 0,
            text: String(params["text"]),
            attachments: [],
            modelOverride: null,
            status: "queued",
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:01:00.000Z",
          };
          return { queuedInput: qi };
        }
        return {};
      }),
    );

    try {
      await store.enqueueFollowUp({ threadId: "th_q", text: "First follow-up" });
      await store.enqueueFollowUp({ threadId: "th_q", text: "Second follow-up" });
      assert.equal(store.getSnapshot().queuedInputsByThread["th_q"]?.length, 2);

      await store.editQueuedInput("th_q", "qi_1", "Edited first follow-up");
      assert.equal(
        store.getSnapshot().queuedInputsByThread["th_q"]?.[0]?.text,
        "Edited first follow-up",
      );

      await store.reorderQueuedInput("th_q", ["qi_2", "qi_1"]);
      assert.deepEqual(
        store.getSnapshot().queuedInputsByThread["th_q"]?.map((q) => q.id),
        ["qi_2", "qi_1"],
      );

      await store.cancelQueuedInput("th_q", "qi_1");
      assert.equal(
        store.getSnapshot().queuedInputsByThread["th_q"]?.find((q) => q.id === "qi_1")
          ?.status,
        "cancelled",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("tracks independent per-thread operation states with zero global busy flag", async () => {
    let resolveA!: (value: unknown) => void;
    const store = createCockpitStore(
      makeMockTransport((method, params) => {
        if (method === "thread.sendTurn" && params["threadId"] === "th_a") {
          return new Promise((resolve) => {
            resolveA = resolve;
          });
        }
        if (method === "thread.sendTurn" && params["threadId"] === "th_b") {
          return Promise.reject(new Error("Rate limited on B"));
        }
        return Promise.resolve({});
      }),
    );

    try {
      const pendingA = store.sendTurn({ threadId: "th_a", text: "Hello A" });
      assert.equal(store.getSnapshot().operationsByKey["thread:send:th_a"]?.busy, true);
      assert.equal(store.getSnapshot().operationsByKey["thread:send:th_b"]?.busy ?? false, false);

      await assert.rejects(
        () => store.sendTurn({ threadId: "th_b", text: "Hello B" }),
        /Rate limited on B/,
      );
      assert.equal(
        store.getSnapshot().operationsByKey["thread:send:th_b"]?.error,
        "Rate limited on B",
      );
      // Thread A remains busy and error-free independently.
      assert.equal(store.getSnapshot().operationsByKey["thread:send:th_a"]?.busy, true);
      assert.equal(store.getSnapshot().operationsByKey["thread:send:th_a"]?.error, null);

      resolveA({ threadId: "th_a", turnId: "t_a", acceptedSeq: 1 });
      await pendingA;
      assert.equal(store.getSnapshot().operationsByKey["thread:send:th_a"]?.busy, false);
    } finally {
      store._disposeTimers();
    }
  });

  it("switches workspaces cleanly and re-subscribes on subscription_reset", async () => {
    const connections: WorkspaceConnection[] = [
      {
        id: "ws_north",
        kind: "paired",
        name: "Northstar Studio",
        baseUrl: "https://northstar.example",
        installationId: "inst_1",
        memberId: "mem_1",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
      {
        id: "local",
        kind: "local",
        name: "Local Mode",
        baseUrl: "http://127.0.0.1:4100",
        installationId: "inst_local",
        memberId: "mem_local",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
    ];

    const northThread = makeThread({ id: "th_n1", workspaceConnectionId: "ws_north" });
    const localThread = makeThread({ id: "th_l1", workspaceConnectionId: "local", title: "Local ledger" });
    let subscribeCalls = 0;

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "connection.list") return { connections };
        if (method === "provider.list") return { providers: [] };
        if (method === "thread.list") {
          const wsId = params["workspaceConnectionId"];
          return {
            threads: wsId === "local" ? [localThread] : [northThread],
          };
        }
        if (method === "thread.subscribe") {
          subscribeCalls += 1;
          const tid = String(params["threadId"]);
          const t = tid === "th_l1" ? localThread : northThread;
          return {
            subscriptionId: `sub_${subscribeCalls}`,
            snapshot: makeSnapshot(t, 1),
            events: [],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        return {};
      }),
    );

    try {
      await store.initialize();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_north");
      assert.deepEqual(store.getSnapshot().threadIdsByWorkspace["ws_north"], ["th_n1"]);

      await store.selectWorkspace("local");
      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.deepEqual(store.getSnapshot().threadIdsByWorkspace["local"], ["th_l1"]);
      assert.equal(store.getSnapshot().activeThreadIdByWorkspace["local"], "th_l1");

      // Simulate sidecar restart subscription_reset
      const beforeReset = subscribeCalls;
      store._injectStreamEventForTest({
        type: "subscription_reset",
        reason: "sidecar_restarted",
        generation: 2,
        threadId: "th_l1",
        subscriptionId: "sub_old",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(subscribeCalls, beforeReset + 1);
    } finally {
      store._disposeTimers();
    }
  });

  it("serializes Tauri v2 Channels, reorders out-of-order frames, and passes WorkspaceRouteTarget", async () => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    let nextCbId = 10;
    const unregistered: number[] = [];
    const recorded: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

    const globalObj = globalThis as unknown as {
      window?:
        | {
            __TAURI_INTERNALS__?: {
              invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
              transformCallback?: (cb: (payload: unknown) => void) => number;
              unregisterCallback?: (id: number) => void;
            };
          }
        | undefined;
    };
    const prevWindow = globalObj.window;
    globalObj.window = {
      __TAURI_INTERNALS__: {
        transformCallback: (cb) => {
          const id = nextCbId++;
          callbacks.set(id, cb);
          return id;
        },
        unregisterCallback: (id) => {
          unregistered.push(id);
          callbacks.delete(id);
        },
        invoke: async (cmd, args) => {
          recorded.push({ cmd, ...(args !== undefined ? { args } : {}) });
          return { ok: true };
        },
      },
    };

    try {
      const received: ThreadStreamEvent[] = [];
      await desktopThreadRpc(
        "thread.subscribe",
        { threadId: "th_1", afterSeq: 2 },
        (ev) => received.push(ev),
      );

      assert.equal(recorded[0]?.cmd, "desktop_thread_rpc");
      assert.equal(recorded[0]?.args?.["onEvent"], "__CHANNEL__:10");

      const cb = callbacks.get(10);
      assert.ok(cb);
      // Deliver index 1 before index 0 to verify Tauri v2 channel ordering buffer.
      cb({
        index: 1,
        message: {
          type: "stream_delta",
          threadId: "th_1",
          payload: {
            threadId: "th_1",
            turnId: "t1",
            messageId: "m1",
            delta: "second",
          },
        },
      });
      assert.equal(received.length, 0);

      cb({
        index: 0,
        message: {
          type: "stream_delta",
          threadId: "th_1",
          payload: {
            threadId: "th_1",
            turnId: "t1",
            messageId: "m1",
            delta: "first",
          },
        },
      });
      assert.equal(received.length, 2);
      assert.equal(
        (received[0] as { payload: { delta: string } }).payload.delta,
        "first",
      );
      assert.equal(
        (received[1] as { payload: { delta: string } }).payload.delta,
        "second",
      );

      cb({ index: 2, end: true });
      assert.deepEqual(unregistered, [10]);

      await desktopOpenWorkspaceWindow("ws_north", {
        module: "crm",
        recordType: "deal",
        recordId: "deal_1",
      });
      await desktopOpenLocalWorkspaceWindow({ module: "projects" });
      await desktopOpenExternalUrl("https://docs.owneverything.org");
      await desktopSetProviderOverrides({ codex: "/usr/local/bin/codex" });

      assert.deepEqual(recorded.slice(1), [
        {
          cmd: "desktop_open_workspace_window",
          args: {
            workspaceId: "ws_north",
            route: { module: "crm", recordType: "deal", recordId: "deal_1" },
          },
        },
        {
          cmd: "desktop_open_local_workspace_window",
          args: { route: { module: "projects" } },
        },
        {
          cmd: "desktop_open_external_url",
          args: { url: "https://docs.owneverything.org" },
        },
        {
          cmd: "desktop_set_provider_overrides",
          args: { overrides: { codex: "/usr/local/bin/codex" } },
        },
      ]);
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("handles Phase 2 provider.probe, provider.usage, connection.refresh, rate limits, and unknown_outcome", async () => {
    const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcLog.push({ method, params });
        if (method === "provider.probe") {
          return {
            probes: {
              codex: {
                available: true,
                version: "codex-cli 0.177.3",
                binaryPath: "/Users/example/.local/bin/codex",
                errorCode: null,
                error: null,
              },
              agy: {
                available: true,
                version: "1.6.0",
                binaryPath: "/Users/example/.local/bin/agy",
                errorCode: null,
                error: null,
              },
              gemini: {
                available: false,
                version: null,
                binaryPath: null,
                errorCode: "BINARY_MISSING",
                error: "Gemini CLI binary 'gemini' was not found on PATH",
              },
            },
            providers: [
              {
                capabilities: {
                  id: "codex",
                  displayName: "Codex",
                  supportedProfiles: ["folder-read", "folder-write", "code-execution"],
                  streaming: true,
                  durableResume: true,
                  cooperativeInterrupt: true,
                  steerWhileRunning: false,
                  compaction: false,
                  supportsMcpHttp: true,
                },
                health: {
                  available: true,
                  version: "codex-cli 0.177.3",
                  binaryPath: "/Users/example/.local/bin/codex",
                },
              },
            ],
          };
        }
        if (method === "provider.usage") {
          return {
            providerId: "agy",
            report: {
              description: "Antigravity quota",
              groups: [
                {
                  name: "Standard",
                  description: null,
                  buckets: [
                    {
                      id: "b1",
                      name: "Gemini 4",
                      window: "5h",
                      remainingFraction: 0.75,
                      resetTime: "2026-12-18T12:00:00.000Z",
                    },
                  ],
                },
              ],
            },
            error: null,
          };
        }
        if (method === "connection.refresh") {
          return {
            connections: [
              {
                id: "ws_north",
                kind: "paired",
                name: "Northstar Studio",
                baseUrl: "https://northstar.example",
                installationId: "inst_1",
                memberId: "mem_1",
                memberRole: "owner",
                generation: 2,
                status: "auth_required",
              },
            ],
          };
        }
        if (method === "thread.interaction.resolve") {
          return {
            interaction: {
              id: params["interactionId"],
              threadId: params["threadId"],
              turnId: "turn_1",
              kind: "desktop_confirmation",
              status: "resolved",
              title: "Send reminder",
              payload: {},
              resolution: { decision: params["decision"] },
              createdAt: "2026-12-18T00:00:00.000Z",
              resolvedAt: "2026-12-18T00:00:05.000Z",
            },
          };
        }
        return {};
      }),
    );

    try {
      await store.probeProviders();
      assert.equal(
        store.getSnapshot().providerHealthById["codex"]?.available,
        true,
      );
      assert.equal(
        store.getSnapshot().providerHealthById["gemini"]?.errorCode,
        "BINARY_MISSING",
      );
      assert.equal(
        store.getSnapshot().providersById["codex"]?.displayName,
        "Codex",
      );

      await store.refreshProviderUsage("agy");
      assert.equal(
        store.getSnapshot().providerUsageById["agy"]?.report?.groups[0]
          ?.buckets[0]?.remainingFraction,
        0.75,
      );

      await store.forceRefreshConnections();
      assert.equal(
        store.getSnapshot().connectionsById["ws_north"]?.status,
        "auth_required",
      );

      const thread = makeThread({ id: "th_p2" });
      store._applySnapshotForTest({
        ...makeSnapshot(thread, 1),
        toolExecutions: [
          {
            id: "te_1",
            threadId: "th_p2",
            turnId: "turn_1",
            workspaceConnectionId: "ws_north",
            canonicalAction: "billing.invoice.sendReminder",
            viaTool: "actions_run",
            riskTier: "external_effect",
            retryKey: "rk_123",
            inputSummary: { invoiceId: "INV-2087" },
            status: "unknown_outcome",
            receipt: null,
            errorMessage: "Interrupted before ack",
            createdAt: "2026-12-18T00:00:00.000Z",
            updatedAt: "2026-12-18T00:00:01.000Z",
          },
        ],
      });
      assert.equal(
        store.getSnapshot().toolExecutionsByThread["th_p2"]?.[0]?.status,
        "unknown_outcome",
      );

      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_p2",
        payload: {
          threadId: "th_p2",
          seq: 2,
          eventId: "ev_rl_2",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_failed",
          payload: {
            errorCode: "RATE_LIMITED",
            errorMessage: "Too many requests",
            rateLimitResetAt: "2026-12-18T08:00:00.000Z",
          },
          createdAt: "2026-12-18T07:00:00.000Z",
        },
      });
      assert.equal(
        store.getSnapshot().rateLimitByThread["th_p2"]?.rateLimitResetAt,
        "2026-12-18T08:00:00.000Z",
      );

      await store.resolveInteraction({
        threadId: "th_p2",
        interactionId: "ix_1",
        decision: "approve",
      });
      assert.ok(
        rpcLog.some(
          (r) =>
            r.method === "thread.interaction.resolve" &&
            r.params["interactionId"] === "ix_1" &&
            r.params["decision"] === "approve",
        ),
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("enforces ADR 0092 capability helpers, 250ms debounced drafts with flush, and PRINCIPAL_MISMATCH surfacing", async () => {
    const codeWithWorktree = makeThread({
      id: "th_cw",
      environmentKind: "git-worktree",
      executionPolicy: {
        workspaceAuthority: { read: "allow", internal_write: "allow" },
        capabilityProfile: "code-execution",
      },
    });
    const codeWithoutRepo = makeThread({
      id: "th_cno",
      environmentKind: "granted-folder",
      executionPolicy: {
        workspaceAuthority: { read: "allow", internal_write: "allow" },
        capabilityProfile: "code-execution",
      },
    });
    const folderWriteThread = makeThread({
      id: "th_fw",
      environmentKind: "granted-folder",
      executionPolicy: {
        workspaceAuthority: { read: "allow", internal_write: "allow" },
        capabilityProfile: "folder-write",
      },
    });

    assert.equal(hasCodePanelCapability(codeWithWorktree), true);
    assert.equal(hasCodePanelCapability(codeWithoutRepo), false);
    assert.equal(hasFolderGrant(codeWithoutRepo), true);
    assert.equal(hasFolderGrant(folderWriteThread), true);
    assert.equal(getCapabilityBadgeLabel("folder-read"), "read-only");
    assert.equal(getCapabilityBadgeLabel("folder-write"), "read & write");
    assert.equal(getCapabilityBadgeLabel("code-execution"), "code execution");
    assert.equal(getCapabilityBadgeLabel("business"), null);

    const draftCalls: Array<{ threadId: string; draftText: string }> = [];
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "thread.setDraft") {
          draftCalls.push({
            threadId: String(params["threadId"]),
            draftText: String(params["draftText"]),
          });
          return { ok: true };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          return {
            subscriptionId: `sub_${tid}`,
            snapshot: makeSnapshot(
              makeThread({ id: tid, workspaceConnectionId: "ws_north" }),
              1,
            ),
            events: [],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        if (method === "thread.sendTurn" && params["threadId"] === "th_mismatch") {
          const err = new Error(
            "Thread 'th_mismatch' is bound to a different workspace principal and cannot be accessed",
          ) as Error & { code?: string };
          err.code = "PRINCIPAL_MISMATCH";
          throw err;
        }
        return {};
      }),
      { draftDebounceMs: 60 },
    );

    try {
      store._applySnapshotForTest(
        makeSnapshot(makeThread({ id: "th_d1", workspaceConnectionId: "ws_north" }), 1),
      );
      store._applySnapshotForTest(
        makeSnapshot(makeThread({ id: "th_d2", workspaceConnectionId: "ws_north" }), 1),
      );
      await store.selectThread("th_d1");

      // Multiple rapid keystrokes coalesce into a single debounced write
      store.setDraft("th_d1", "H");
      store.setDraft("th_d1", "He");
      store.setDraft("th_d1", "Hello");
      assert.equal(draftCalls.length, 0);
      assert.equal(store.getSnapshot().viewStateByThread["th_d1"]?.draftText, "Hello");

      // Switching threads immediately flushes pending draft for th_d1
      await store.selectThread("th_d2");
      assert.deepEqual(draftCalls, [{ threadId: "th_d1", draftText: "Hello" }]);

      // Draft debounce fires after window when staying on thread
      store.setDraft("th_d2", "Draft 2");
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.deepEqual(draftCalls[1], { threadId: "th_d2", draftText: "Draft 2" });

      // Structured PRINCIPAL_MISMATCH surfaced cleanly
      await assert.rejects(
        () => store.sendTurn({ threadId: "th_mismatch", text: "Hello" }),
        /different workspace principal/,
      );
      assert.equal(
        store.getSnapshot().operationsByKey["thread:send:th_mismatch"]?.errorCode,
        "PRINCIPAL_MISMATCH",
      );
      assert.match(
        store.getSnapshot().principalMismatchByThread["th_mismatch"] ?? "",
        /different workspace principal/,
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("supports sidecar.retry, deviceGrant.list/grant/revoke, overridePath hydration, and principal_revoked resets", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "sidecar.retry") {
          return { ok: true, status: "ready", generation: 2 };
        }
        if (method === "provider.probe") {
          return {
            probes: {
              codex: {
                available: true,
                version: "codex-cli 0.177.3",
                binaryPath: "/opt/custom/codex",
                overridePath: "/opt/custom/codex",
              },
            },
            overrides: { codex: "/opt/custom/codex" },
          };
        }
        if (method === "deviceGrant.list") {
          return {
            grants: [
              {
                id: "grant_1",
                workspaceId: "ws_north",
                memberId: "mem_1",
                scheduleId: "sched_1",
                commandIdentity: "cli:pnpm",
                workingDir: "/Users/example/repo",
                configVersion: "v1",
                status: "active",
                grantedAt: "2026-12-18T00:00:00.000Z",
                invalidatedAt: null,
              },
            ],
          };
        }
        if (method === "deviceGrant.grant") {
          return {
            grant: {
              id: "grant_2",
              workspaceId: String(params["workspaceId"]),
              memberId: String(params["memberId"]),
              scheduleId: String(params["scheduleId"]),
              commandIdentity: String(params["commandIdentity"]),
              workingDir: String(params["workingDir"]),
              configVersion: String(params["configVersion"]),
              status: "active",
              grantedAt: "2026-12-18T01:00:00.000Z",
              invalidatedAt: null,
            },
          };
        }
        if (method === "deviceGrant.revoke") {
          return {
            ok: true,
            grant: {
              id: String(params["grantId"]),
              workspaceId: "ws_north",
              memberId: "mem_1",
              scheduleId: "sched_1",
              commandIdentity: "cli:pnpm",
              workingDir: "/Users/example/repo",
              configVersion: "v1",
              status: "revoked",
              grantedAt: "2026-12-18T00:00:00.000Z",
              invalidatedAt: "2026-12-18T02:00:00.000Z",
            },
          };
        }
        if (method === "connection.list") return { connections: [] };
        if (method === "provider.list") return { providers: [] };
        if (method === "thread.list") return { threads: [] };
        return {};
      }),
    );

    try {
      store.setSidecarStatus({
        status: "degraded",
        generation: 1,
        restartCount: 5,
        error: "Exited repeatedly",
      });
      await store.retrySidecar();
      assert.ok(rpcCalls.some((c) => c.method === "sidecar.retry"));
      assert.equal(store.getSnapshot().providerOverrides["codex"], "/opt/custom/codex");

      await store.refreshDeviceGrants("ws_north");
      assert.equal(store.getSnapshot().deviceGrants.length, 1);

      await store.grantDeviceExecution({
        workspaceId: "ws_north",
        memberId: "mem_1",
        scheduleId: "sched_2",
        commandIdentity: "script:check",
        workingDir: "/Users/example/repo",
        configVersion: "v2",
      });
      assert.equal(store.getSnapshot().deviceGrants.length, 2);

      await store.revokeDeviceExecution("grant_1");
      assert.equal(
        store.getSnapshot().deviceGrants.find((g) => g.id === "grant_1")?.status,
        "revoked",
      );

      const subscribeCallsBefore = rpcCalls.filter(
        (c) => c.method === "thread.subscribe",
      ).length;
      store._injectStreamEventForTest({
        type: "subscription_reset",
        reason: "principal_revoked",
        threadId: "th_revoked",
        subscriptionId: "sub_1",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const subscribeCallsAfter = rpcCalls.filter(
        (c) => c.method === "thread.subscribe",
      ).length;
      assert.equal(subscribeCallsAfter, subscribeCallsBefore);
      assert.match(
        store.getSnapshot().principalMismatchByThread["th_revoked"] ?? "",
        /PRINCIPAL_MISMATCH/,
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("identifies attention threads accurately via isAttentionThread", () => {
    assert.equal(isAttentionThread(makeThread({ status: "idle", unreadCount: 0 })), false);
    assert.equal(isAttentionThread(makeThread({ status: "running", unreadCount: 0 })), false);
    assert.equal(isAttentionThread(makeThread({ status: "waiting_interaction" })), true);
    assert.equal(isAttentionThread(makeThread({ pendingInteractionCount: 1 })), true);
    assert.equal(isAttentionThread(makeThread({ status: "failed" })), true);
    assert.equal(isAttentionThread(makeThread({ status: "unknown_outcome" })), true);
    assert.equal(isAttentionThread(makeThread({ unreadCount: 2 })), true);
    assert.equal(
      isAttentionThread(
        makeThread({ unreadCount: 2, archivedAt: "2026-12-18T01:00:00.000Z" }),
      ),
      false,
    );
  });

  it("routes workspace_approval_link interactions strictly via desktop resolveApproval and syncs approvals", async () => {
    const rpcCalls: string[] = [];
    const resolveCalls: Array<{
      workspaceId: string;
      approvalId: string;
      decision: string;
      expectedVersion?: number;
    }> = [];
    const thread = makeThread({ id: "th_app", status: "waiting_interaction", pendingInteractionCount: 1 });
    const snap: ThreadSnapshot = {
      ...makeSnapshot(thread, 2),
      interactions: [
        {
          id: "ix_ws_1",
          threadId: "th_app",
          turnId: "turn_1",
          kind: "workspace_approval_link",
          status: "pending",
          title: "Send customer email",
          payload: {
            workspaceId: "ws_north",
            approvalId: "apr_99",
            canonicalAction: "email.send",
            expectedVersion: 3,
          },
          resolution: null,
          createdAt: "2026-12-18T00:00:00.000Z",
          resolvedAt: null,
        },
      ],
    };

    const store = createCockpitStore(
      makeMockTransport(
        async (method) => {
          rpcCalls.push(method);
          return {};
        },
        {
          resolveApproval: async (params) => {
            resolveCalls.push(params);
            return { ok: true };
          },
        },
      ),
    );

    try {
      store._applySnapshotForTest(snap);
      await store.resolveInteraction({
        threadId: "th_app",
        interactionId: "ix_ws_1",
        decision: "approve",
      });

      assert.equal(resolveCalls.length, 1);
      assert.deepEqual(resolveCalls[0], {
        workspaceId: "ws_north",
        approvalId: "apr_99",
        decision: "approve",
        expectedVersion: 3,
      });
      assert.equal(rpcCalls.includes("thread.interaction.resolve"), false);
      assert.equal(
        store.getSnapshot().interactionsByThread["th_app"]?.[0]?.status,
        "resolved",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("captures unreadCutoffSeq before markRead, skips background markRead, and debounces/flushes scrollOffset", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const th1 = makeThread({ id: "th_1", lastSeq: 2, lastReadSeq: 2, unreadCount: 0 });
    const th2 = makeThread({ id: "th_2", lastSeq: 5, lastReadSeq: 2, unreadCount: 3 });

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          return {
            subscriptionId: `sub_${tid}`,
            snapshot: tid === "th_1" ? makeSnapshot(th1, 2) : makeSnapshot(th2, 5),
            events: [],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        return {};
      }),
      { draftDebounceMs: 40 },
    );

    try {
      store._applySnapshotForTest(makeSnapshot(th1, 2));
      store._applySnapshotForTest({
        ...makeSnapshot(th2, 5),
        viewState: {
          threadId: "th_2",
          draftText: "",
          lastReadSeq: 2,
          scrollOffset: 240,
          contextRailOpen: false,
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      });

      await store.selectThread("th_1");
      // Background event arrives on th_2: must NOT auto-call thread.markRead.
      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_2",
        payload: {
          threadId: "th_2",
          seq: 6,
          eventId: "ev_bg_6",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_completed",
          payload: {},
          createdAt: "2026-12-18T00:05:00.000Z",
        },
      });
      assert.equal(
        rpcCalls.some(
          (c) => c.method === "thread.markRead" && c.params["threadId"] === "th_2",
        ),
        false,
      );

      // Debounce scroll offset on th_1, then switch to th_2 before timer fires -> flushes immediately.
      store.setScrollOffset("th_1", 180);
      await store.selectThread("th_2");

      const scrollFlushCall = rpcCalls.find(
        (c) =>
          c.method === "thread.setViewState" &&
          c.params["threadId"] === "th_1" &&
          c.params["scrollOffset"] === 180,
      );
      assert.ok(scrollFlushCall);
      assert.equal(store.getSnapshot().unreadCutoffSeqByThread["th_2"], 2);
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.markRead" &&
            c.params["threadId"] === "th_2" &&
            c.params["lastReadSeq"] === 6,
        ),
      );

      // Toggling context rail persists contextRailOpen via thread.setViewState.
      store.setContextRailOpen("th_2", true);
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setViewState" &&
            c.params["threadId"] === "th_2" &&
            c.params["contextRailOpen"] === true,
        ),
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("supports FTS search, lazy-thread scratch attachments, active-turns keep-awake, and rate-limit warning vs claude usage", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const hitThread = makeThread({
      id: "th_hit",
      workspaceConnectionId: "ws_other",
      title: "Q4 Renewal Brief",
      lastSeq: 1,
      lastReadSeq: 1,
    });
    const searchHit: ThreadSearchHit = {
      thread: hitThread,
      matchKind: "message",
      snippet: "...renewal brief ready for review...",
    };

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "thread.search") {
          return { results: [searchHit] };
        }
        if (method === "thread.create") {
          const created = makeThread({
            id: "th_lazy",
            workspaceConnectionId: String(params["workspaceConnectionId"]),
            title: String(params["title"] ?? "New thread"),
          });
          return { thread: created, snapshot: makeSnapshot(created, 0) };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          const base = tid === "th_hit" ? hitThread : makeThread({ id: tid });
          return {
            subscriptionId: `sub_${tid}`,
            snapshot: makeSnapshot(base, 1),
            events: [],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        if (method === "thread.attachment.save") {
          return {
            attachment: {
              id: "att_1",
              name: String(params["name"]),
              mimeType: String(params["mimeType"]),
              byteLen: 12,
              path: "/tmp/scratch/att_1.txt",
            },
          };
        }
        if (method === "provider.usage") {
          const res: ProviderUsageResult = {
            providerId: String(params["providerId"] ?? "claude"),
            report: null,
            snapshot: {
              providerId: "claude",
              status: "warning",
              windows: [
                {
                  id: "5h",
                  label: "5-hour window",
                  window: "5h",
                  remainingFraction: 0.15,
                  usedPercent: 85,
                  resetAt: "2026-12-18T05:00:00.000Z",
                },
              ],
              updatedAt: "2026-12-18T01:00:00.000Z",
            },
            error: null,
          };
          return res;
        }
        return {};
      }),
    );

    try {
      // Search and jump across workspaces.
      const hits = await store.searchThreads("renewal");
      assert.equal(hits.length, 1);
      await store.jumpToSearchHit(hits[0]!);
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_other");
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        "th_hit",
      );

      // Client validation rejects oversized or unsupported attachments.
      await assert.rejects(
        () =>
          store.stageAttachment({
            threadId: "th_hit",
            name: "huge.pdf",
            mimeType: "application/pdf",
            byteLen: 6 * 1024 * 1024,
            dataBase64: "AA==",
          }),
        /5 MiB/,
      );
      await assert.rejects(
        () =>
          store.stageAttachment({
            threadId: "th_hit",
            name: "bad.exe",
            mimeType: "application/x-msdownload",
            byteLen: 100,
            dataBase64: "AA==",
          }),
        /Unsupported attachment type/,
      );

      // Lazy thread creation when staging on empty New thread composer.
      const staged = await store.stageAttachment({
        threadId: null,
        workspaceConnectionId: "ws_other",
        name: "notes.md",
        mimeType: "",
        byteLen: 12,
        dataBase64: "SGVsbG8=",
      });
      assert.equal(staged.threadId, "th_lazy");
      assert.equal(
        store.getSnapshot().stagedAttachmentsByThread["th_lazy"]?.length,
        1,
      );

      await store.sendTurn({
        threadId: "th_lazy",
        text: "Summarize notes",
        attachments: [staged.attachment],
      });
      assert.equal(
        store.getSnapshot().stagedAttachmentsByThread["th_lazy"]?.length,
        0,
      );

      // Keep-awake active-turns state.
      store.setActiveTurns({ activeTurnsCount: 2, keepAwakeActive: true });
      assert.equal(store.getSnapshot().activeTurnsCount, 2);
      assert.equal(store.getSnapshot().keepAwakeActive, true);

      // allowed_warning must NEVER set errorCode = RATE_LIMITED.
      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_lazy",
        payload: {
          threadId: "th_lazy",
          seq: 2,
          eventId: "ev_rl_warn",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "rate_limit_updated",
          payload: {
            status: "allowed_warning",
            utilization: 0.86,
            limitLabel: "five_hour",
            resetsAt: "2026-12-18T05:00:00.000Z",
          },
          createdAt: "2026-12-18T01:00:00.000Z",
        },
      });
      const warnState = store.getSnapshot().rateLimitByThread["th_lazy"];
      assert.equal(warnState?.status, "allowed_warning");
      assert.notEqual(warnState?.errorCode, "RATE_LIMITED");
      assert.equal(warnState?.limitLabel, "five_hour");

      // Claude usage query populates providerUsageById.
      const claudeUsage = await store.refreshProviderUsage("claude");
      assert.equal(claudeUsage?.snapshot?.windows[0]?.usedPercent, 85);
      assert.equal(
        store.getSnapshot().providerUsageById["claude"]?.snapshot?.status,
        "warning",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("stages multiple files on an empty composer into a single lazy thread and flushes departing draft/scroll on jumpToSearchHit", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let attCounter = 0;
    const departingThread = makeThread({
      id: "th_depart",
      workspaceConnectionId: "ws_north",
      title: "Departing thread",
    });
    const hitThread = makeThread({
      id: "th_dest",
      workspaceConnectionId: "ws_other",
      title: "Destination thread",
    });

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "thread.create") {
          const created = makeThread({
            id: "th_single_lazy",
            workspaceConnectionId: String(params["workspaceConnectionId"]),
            providerId: String(params["providerId"] ?? "codex"),
          });
          return { thread: created, snapshot: makeSnapshot(created, 0) };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          const base =
            tid === "th_depart"
              ? departingThread
              : tid === "th_dest"
                ? hitThread
                : makeThread({ id: tid });
          return {
            subscriptionId: `sub_${tid}`,
            snapshot: makeSnapshot(base, 1),
            events: [],
            gapDetected: false,
          } satisfies ThreadSubscribeResult;
        }
        if (method === "thread.attachment.save") {
          attCounter += 1;
          return {
            attachment: {
              id: `att_multi_${attCounter}`,
              name: String(params["name"]),
              mimeType: String(params["mimeType"]),
              byteLen: 8,
              path: `/tmp/scratch/att_multi_${attCounter}`,
            },
          };
        }
        return {};
      }),
      { draftDebounceMs: 40 },
    );

    try {
      // 1. Multi-file empty-composer staging: simulate staging 3 files while capturing returned threadId.
      let targetThreadId: string | null = null;
      const files = [
        { name: "a.txt", mimeType: "text/plain", byteLen: 8, dataBase64: "QQ==" },
        { name: "b.md", mimeType: "text/markdown", byteLen: 8, dataBase64: "Qg==" },
        { name: "c.json", mimeType: "application/json", byteLen: 8, dataBase64: "e30=" },
      ];
      for (const f of files) {
        const res = await store.stageAttachment({
          threadId: targetThreadId,
          workspaceConnectionId: "ws_north",
          providerId: "claude",
          ...f,
        });
        if (!targetThreadId) targetThreadId = res.threadId;
      }

      const createCalls = rpcCalls.filter((c) => c.method === "thread.create");
      assert.equal(createCalls.length, 1);
      assert.equal(createCalls[0]?.params["providerId"], "claude");
      assert.equal(targetThreadId, "th_single_lazy");
      assert.equal(
        store.getSnapshot().stagedAttachmentsByThread["th_single_lazy"]?.length,
        3,
      );

      // 2. Cross-workspace jumpToSearchHit flushes departing thread's unsaved draft & scrollOffset.
      store._applySnapshotForTest(makeSnapshot(departingThread, 1));
      await store.selectThread("th_depart");
      store.setDraft("th_depart", "Unsaved notes before Cmd+K");
      store.setScrollOffset("th_depart", 310);

      await store.jumpToSearchHit({
        thread: hitThread,
        matchKind: "title",
        snippet: "Destination thread",
      });

      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setDraft" &&
            c.params["threadId"] === "th_depart" &&
            c.params["draftText"] === "Unsaved notes before Cmd+K",
        ),
      );
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setViewState" &&
            c.params["threadId"] === "th_depart" &&
            c.params["scrollOffset"] === 310,
        ),
      );
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_other");
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        "th_dest",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("drops stale searchThreads responses on workspace switch/revocation, rejects versionless workspace_approval_link even when state.approvals has a version, clears persisted draft on send/enqueue, and tracks snapshotLoadedByThread", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let listApprovalsCalls = 0;
    const resolveCalls: Array<{
      workspaceId: string;
      approvalId: string;
      decision: string;
      expectedVersion?: number;
    }> = [];

    let resolveSlowSearch!: (value: { results: ThreadSearchHit[] }) => void;
    const thPre = makeThread({
      id: "th_pre",
      workspaceConnectionId: "ws_north",
      title: "Pre-snapshot thread",
    });

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === "thread.search" && params["query"] === "secret") {
            return new Promise((resolve) => {
              resolveSlowSearch = resolve;
            });
          }
          if (method === "thread.search") {
            return { results: [] };
          }
          if (method === "thread.list") {
            return { threads: [thPre] };
          }
          if (method === "thread.subscribe") {
            return {
              subscriptionId: "sub_pre",
              snapshot: makeSnapshot(thPre, 1),
              events: [],
              gapDetected: false,
            } satisfies ThreadSubscribeResult;
          }
          if (method === "thread.sendTurn") {
            return {
              turn: {
                id: "turn_s1",
                threadId: String(params["threadId"]),
                providerSessionId: null,
                turnSeq: 2,
                status: "running",
                principalKind: "owner",
                triggerKind: "user",
                errorCode: null,
                errorMessage: null,
                rateLimitResetAt: null,
                startedAt: "2026-12-18T00:00:00.000Z",
                finishedAt: null,
              },
              userMessage: {
                id: "msg_s1",
                threadId: String(params["threadId"]),
                turnId: "turn_s1",
                role: "user",
                content: { text: String(params["text"]) },
                attachments: [],
                blobPath: null,
                seq: 2,
                finalized: true,
                createdAt: "2026-12-18T00:00:00.000Z",
                updatedAt: "2026-12-18T00:00:00.000Z",
              },
            };
          }
          if (method === "thread.enqueueFollowUp") {
            return {
              queuedInput: {
                id: "qi_s1",
                threadId: String(params["threadId"]),
                position: 0,
                text: String(params["text"]),
                attachments: [],
                modelOverride: null,
                status: "queued",
                createdAt: "2026-12-18T00:00:00.000Z",
                updatedAt: "2026-12-18T00:00:00.000Z",
              },
            };
          }
          if (method === "connection.list") return { connections: [] };
          return {};
        },
        {
          listApprovals: async () => {
            listApprovalsCalls += 1;
            return [
              {
                workspaceId: "ws_north",
                workspaceName: "Northstar",
                approval: {
                  id: "apr_sync_1",
                  version: 9,
                  status: "pending",
                  action: "crm.update",
                  riskTier: "external_effect",
                  stepTitle: "Update deal",
                  createdAt: "2026-12-18T00:00:00.000Z",
                  updatedAt: "2026-12-18T00:00:00.000Z",
                } as never,
              },
            ];
          },
          resolveApproval: async (params) => {
            resolveCalls.push(params);
            return { ok: true };
          },
        },
      ),
      { draftDebounceMs: 60 },
    );

    try {
      // 1. Stale in-flight search dropped on workspace switch.
      const pendingSearch = store.searchThreads("secret");
      await store.selectWorkspace("ws_other");
      resolveSlowSearch({
        results: [
          {
            thread: thPre,
            matchKind: "title",
            snippet: "Secret hit from old workspace",
          },
        ],
      });
      const dropped = await pendingSearch;
      assert.deepEqual(dropped, []);
      assert.equal(store.getSnapshot().searchResults.length, 0);
      assert.equal(store.getSnapshot().searchQuery, "");

      // Clear search on principal_revoked as well.
      await store.searchThreads("anything");
      store._injectStreamEventForTest({
        type: "subscription_reset",
        reason: "principal_revoked",
        threadId: "th_rev",
        subscriptionId: "sub_rev",
      });
      assert.equal(store.getSnapshot().searchQuery, "");

      // 2. snapshotLoadedByThread is false after thread.list and true only after snapshot applies.
      await store.refreshThreads("ws_north");
      assert.equal(store.getSnapshot().snapshotLoadedByThread["th_pre"], undefined);
      await store.subscribeThread("th_pre");
      assert.equal(store.getSnapshot().snapshotLoadedByThread["th_pre"], true);

      // 3. sendTurn and enqueueFollowUp clear persisted draft via thread.setDraft(..., "").
      store.setDraft("th_pre", "Draft to send");
      await store.sendTurn({ threadId: "th_pre", text: "Draft to send" });
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setDraft" &&
            c.params["threadId"] === "th_pre" &&
            c.params["draftText"] === "",
        ),
      );

      rpcCalls.length = 0;
      store.setDraft("th_pre", "Queued draft");
      await store.enqueueFollowUp({ threadId: "th_pre", text: "Queued draft" });
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setDraft" &&
            c.params["threadId"] === "th_pre" &&
            c.params["draftText"] === "",
        ),
      );

      // 4. Versionless workspace_approval_link must reject even when state.approvals holds a matching approval with a version.
      await store.selectWorkspace("ws_north");
      const listCallsBeforeResolve = listApprovalsCalls;
      assert.equal(store.getSnapshot().approvals.length, 1);
      store._applySnapshotForTest({
        ...makeSnapshot(thPre, 1),
        interactions: [
          {
            id: "ix_apr_sync",
            threadId: "th_pre",
            turnId: "turn_1",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Update deal",
            payload: {
              workspaceId: "ws_north",
              approvalId: "apr_sync_1",
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });
      await assert.rejects(
        () =>
          store.resolveInteraction({
            threadId: "th_pre",
            interactionId: "ix_apr_sync",
            decision: "approve",
          }),
        /missing approval version/,
      );
      assert.equal(resolveCalls.length, 0);
      assert.equal(listApprovalsCalls, listCallsBeforeResolve);
    } finally {
      store._disposeTimers();
    }
  });

  it("refuses workspace_approval_link without displayed expectedVersion and preserves newer draft edits made while sendTurn or enqueueFollowUp is awaiting", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let listApprovalsCalls = 0;
    const listApprovalsWorkspaces: Array<string | undefined> = [];
    let resolveCalls = 0;
    let resolveSend!: (value: unknown) => void;
    let resolveEnqueue!: (value: unknown) => void;

    const thDraft = makeThread({
      id: "th_draft_race",
      workspaceConnectionId: "ws_north",
      title: "Draft race thread",
    });

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === "thread.get") {
            return { snapshot: makeSnapshot(thDraft, 1) };
          }
          if (method === "thread.sendTurn") {
            return new Promise((resolve) => {
              resolveSend = resolve;
            });
          }
          if (method === "thread.enqueueFollowUp") {
            return new Promise((resolve) => {
              resolveEnqueue = resolve;
            });
          }
          return {};
        },
        {
          listApprovals: async (wsId) => {
            listApprovalsCalls += 1;
            listApprovalsWorkspaces.push(wsId);
            return [];
          },
          resolveApproval: async () => {
            resolveCalls += 1;
            throw new Error("409 Conflict");
          },
        },
      ),
      { draftDebounceMs: 40 },
    );

    try {
      // 1. Missing displayed expectedVersion must reject without calling listApprovals or resolveApproval.
      store._applySnapshotForTest({
        ...makeSnapshot(thDraft, 1),
        interactions: [
          {
            id: "ix_no_ver",
            threadId: "th_draft_race",
            turnId: "turn_1",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Missing version approval",
            payload: {
              workspaceId: "ws_north",
              approvalId: "apr_missing_ver",
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });

      await assert.rejects(
        () =>
          store.resolveInteraction({
            threadId: "th_draft_race",
            interactionId: "ix_no_ver",
            decision: "approve",
          }),
        /missing approval version/,
      );
      assert.equal(listApprovalsCalls, 0);
      assert.equal(resolveCalls, 0);

      // 2. When resolveApproval fails (conflict) with a displayed expectedVersion, refresh approvals + thread.
      store._applySnapshotForTest({
        ...makeSnapshot(thDraft, 1),
        interactions: [
          {
            id: "ix_stale_ver",
            threadId: "th_draft_race",
            turnId: "turn_1",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Stale approval",
            payload: {
              workspaceId: "ws_north",
              approvalId: "apr_stale_ver",
              expectedVersion: 1,
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });
      await assert.rejects(
        () =>
          store.resolveInteraction({
            threadId: "th_draft_race",
            interactionId: "ix_stale_ver",
            decision: "approve",
          }),
        /409 Conflict/,
      );
      assert.equal(resolveCalls, 1);
      assert.equal(listApprovalsCalls, 1);
      assert.ok(
        rpcCalls.some(
          (c) => c.method === "thread.get" && c.params["threadId"] === "th_draft_race",
        ),
      );

      // 2b. Conflict refresh on a "local" card refreshes "local" even when activeWorkspaceId is another workspace.
      await store.selectWorkspace("ws_other");
      const listCallsBeforeLocal = listApprovalsWorkspaces.length;
      store._applySnapshotForTest({
        ...makeSnapshot(
          makeThread({ id: "th_local_conflict", workspaceConnectionId: "local" }),
          1,
        ),
        interactions: [
          {
            id: "ix_local_stale",
            threadId: "th_local_conflict",
            turnId: "turn_1",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Stale local approval",
            payload: {
              workspaceId: "local",
              approvalId: "apr_local_1",
              expectedVersion: 1,
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });
      await assert.rejects(
        () =>
          store.resolveInteraction({
            threadId: "th_local_conflict",
            interactionId: "ix_local_stale",
            decision: "approve",
          }),
        /409 Conflict/,
      );
      assert.equal(
        listApprovalsWorkspaces[listCallsBeforeLocal],
        "local",
      );

      // 3. Typing a newer draft while sendTurn is awaiting must NOT be wiped when sendTurn resolves.
      store.setDraft("th_draft_race", "First message");
      const sendPromise = store.sendTurn({
        threadId: "th_draft_race",
        text: "First message",
      });
      store.setDraft("th_draft_race", "Typing second message mid-flight");
      resolveSend({
        turn: {
          id: "turn_r1",
          threadId: "th_draft_race",
          providerSessionId: null,
          turnSeq: 2,
          status: "running",
          principalKind: "owner",
          triggerKind: "user",
          errorCode: null,
          errorMessage: null,
          rateLimitResetAt: null,
          startedAt: "2026-12-18T00:00:00.000Z",
          finishedAt: null,
        },
        userMessage: {
          id: "msg_r1",
          threadId: "th_draft_race",
          turnId: "turn_r1",
          role: "user",
          content: { text: "First message" },
          attachments: [],
          blobPath: null,
          seq: 2,
          finalized: true,
          createdAt: "2026-12-18T00:00:00.000Z",
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      });
      await sendPromise;
      assert.equal(
        store.getSnapshot().viewStateByThread["th_draft_race"]?.draftText,
        "Typing second message mid-flight",
      );
      assert.equal(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setDraft" &&
            c.params["threadId"] === "th_draft_race" &&
            c.params["draftText"] === "",
        ),
        false,
      );

      // 4. Typing a newer draft while enqueueFollowUp is awaiting must also stay intact.
      const enqPromise = store.enqueueFollowUp({
        threadId: "th_draft_race",
        text: "Follow up one",
      });
      store.setDraft("th_draft_race", "Drafting third note mid-enqueue");
      resolveEnqueue({
        queuedInput: {
          id: "qi_r1",
          threadId: "th_draft_race",
          position: 0,
          text: "Follow up one",
          attachments: [],
          modelOverride: null,
          status: "queued",
          createdAt: "2026-12-18T00:00:00.000Z",
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      });
      await enqPromise;
      assert.equal(
        store.getSnapshot().viewStateByThread["th_draft_race"]?.draftText,
        "Drafting third note mid-enqueue",
      );
      assert.equal(
        rpcCalls.some(
          (c) =>
            c.method === "thread.setDraft" &&
            c.params["threadId"] === "th_draft_race" &&
            c.params["draftText"] === "",
        ),
        false,
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("preserves local filter in refreshOperationalLists, supports automation controls + jumpToAutomationThread, aggregates cross-workspace attention badges, and handles notification-clicked & tray-action", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const listFilters: Array<{ op: string; wsId: string | undefined }> = [];
    const badgeCounts: number[] = [];

    const autoThread = makeThread({
      id: "paired-schedule:abc123",
      workspaceConnectionId: "ws_other",
      originKind: "automation",
      originRef: "Daily CRM digest",
      scheduleId: "sched_1",
      threadKey: "schedule:sched_1",
      unreadCount: 1,
    });
    const localThread = makeThread({
      id: "th_local_wait",
      workspaceConnectionId: "local",
      status: "waiting_interaction",
      pendingInteractionCount: 1,
    });

    const baseSchedule = {
      id: "sched_1",
      name: "Daily CRM digest",
      enabled: true,
      pausedAt: null,
      pausedReason: null,
      scheduleKind: "cron" as const,
      cronExpression: "0 9 * * 1-5",
      timeZone: "UTC",
      runAt: null,
      mode: "agent" as const,
      executionTarget: "paired_desktop" as const,
      ownerUserId: null,
      agentId: "agent_1",
      threadMode: "persistent" as const,
      threadKey: null,
      prompt: "Summarize CRM activity",
      scriptConfig: null,
      nextRunAt: null,
      lastRunAt: null,
      lastOutcome: null,
      responsibleMemberId: "mem_1",
      version: 2,
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
    };

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === "automation.trigger") {
            return {
              run: {
                id: "run_trig_1",
                scheduleId: String(params["scheduleId"]),
                idempotencyKey: "k1",
                triggerKind: "manual",
                scheduledFor: "2026-12-18T09:00:00.000Z",
                mode: "agent",
                executionTarget: "paired_desktop",
                status: "queued",
                agentRunId: null,
                approvalId: null,
                exitCode: null,
                stdoutSummary: null,
                error: null,
                leaseToken: null,
                leaseExpiresAt: null,
                startedAt: null,
                finishedAt: null,
                createdAt: "2026-12-18T09:00:00.000Z",
                updatedAt: "2026-12-18T09:00:00.000Z",
              },
              threadId: "paired-schedule:abc123",
            };
          }
          if (method === "automation.pause") {
            return {
              schedule: {
                ...baseSchedule,
                enabled: false,
                pausedAt: "2026-12-18T09:05:00.000Z",
                version: 3,
              },
            };
          }
          if (method === "automation.resume") {
            return {
              schedule: {
                ...baseSchedule,
                enabled: true,
                pausedAt: null,
                version: 4,
              },
            };
          }
          if (method === "thread.subscribe") {
            const tid = String(params["threadId"]);
            const base =
              tid === "paired-schedule:abc123"
                ? autoThread
                : makeThread({ id: tid, workspaceConnectionId: "local" });
            return {
              subscriptionId: `sub_${tid}`,
              snapshot: makeSnapshot(base, 1),
              events: [],
              gapDetected: false,
            } satisfies ThreadSubscribeResult;
          }
          if (method === "thread.create") {
            const created = makeThread({
              id: "th_tray_new",
              workspaceConnectionId: String(params["workspaceConnectionId"]),
            });
            return { thread: created, snapshot: makeSnapshot(created, 0) };
          }
          return {};
        },
        {
          listApprovals: async (wsId) => {
            listFilters.push({ op: "approvals", wsId });
            if (wsId === "local") return [];
            return [
              {
                workspaceId: "ws_other",
                workspaceName: "Other",
                approval: {
                  id: "apr_cross_1",
                  version: 1,
                  status: "pending",
                  action: "crm.update",
                  riskTier: "external_effect",
                  stepTitle: "Update",
                  createdAt: "2026-12-18T00:00:00.000Z",
                  updatedAt: "2026-12-18T00:00:00.000Z",
                } as never,
              },
            ];
          },
          listAutomations: async (wsId) => {
            listFilters.push({ op: "automations", wsId });
            return [
              {
                workspaceId: "ws_other",
                workspaceName: "Other",
                schedule: baseSchedule,
                threadId: "paired-schedule:abc123",
              },
            ];
          },
          listRuns: async (wsId) => {
            listFilters.push({ op: "runs", wsId });
            return [];
          },
          setAttentionBadge: async (count) => {
            badgeCounts.push(count);
          },
        },
      ),
    );

    try {
      // 1. "local" workspaceId must NOT be stripped to undefined!
      await store.refreshOperationalLists("local");
      assert.deepEqual(listFilters.slice(0, 3), [
        { op: "approvals", wsId: "local" },
        { op: "automations", wsId: "local" },
        { op: "runs", wsId: "local" },
      ]);

      // 2. Cross-workspace attention badge aggregation across ALL loaded threads + approvalsByWorkspaceId.
      await store.refreshWorkspaceApprovals("ws_other");
      store._applySnapshotForTest(makeSnapshot(localThread, 1));
      store._applySnapshotForTest(makeSnapshot(autoThread, 1));
      const totalAttention = getTotalAttentionCount(store.getSnapshot());
      assert.equal(totalAttention, 3); // 1 pending approval + 2 attention threads across local & ws_other
      await store.syncAttentionBadge(totalAttention);
      assert.deepEqual(badgeCounts, [3]);

      // 3. Automation trigger / pause / resume RPCs & optimistic schedule state update.
      const trig = await store.triggerAutomation("ws_other", "sched_1");
      assert.equal(trig.threadId, "paired-schedule:abc123");
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "automation.trigger" &&
            c.params["workspaceId"] === "ws_other" &&
            c.params["scheduleId"] === "sched_1",
        ),
      );

      const paused = await store.pauseAutomation("ws_other", "sched_1", 2);
      assert.equal(paused.enabled, false);
      assert.equal(paused.version, 3);

      const resumed = await store.resumeAutomation("ws_other", "sched_1", 3);
      assert.equal(resumed.enabled, true);
      assert.equal(resumed.version, 4);

      // 4. Notification-clicked jumps across workspaces & selects target thread.
      store.setInlineView("automations");
      await store.handleNotificationClicked({
        workspaceId: "ws_other",
        threadId: "paired-schedule:abc123",
        view: "threads",
      });
      assert.equal(store.getSnapshot().activeInlineView, "threads");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_other");
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        "paired-schedule:abc123",
      );

      // 5. Tray actions switch views / create new threads & prefs save updates state.
      await store.handleTrayAction({ action: "approvals" });
      assert.equal(store.getSnapshot().activeInlineView, "approvals");
      await store.handleTrayAction({ action: "new_thread" });
      assert.equal(store.getSnapshot().activeInlineView, "threads");
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        "th_tray_new",
      );

      await store.saveNotificationPrefs(
        {
          enabled: true,
          notifyOnCompletion: false,
          notifyOnFailure: true,
          notifyWhenFocused: true,
        },
        false,
      );
      assert.equal(store.getSnapshot().keepRunningInTray, false);
      assert.equal(
        store.getSnapshot().notificationPrefs?.notifyOnCompletion,
        false,
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("isolates Local Mode operational lists, drops stale prior-workspace responses on switch, and deduplicates cross-workspace approval badge counts", async () => {
    let resolveSlowPairedApprovals!: (value: never) => void;
    let resolveSlowPairedAutomations!: (value: never) => void;
    let resolveSlowPairedRuns!: (value: never) => void;
    let resolveSlowCloudThreads!: (value: { threads: ThreadSummary[] }) => void;

    const slowCloudThread = makeThread({
      id: "th_cloud_slow",
      workspaceConnectionId: "ws_cloud",
      title: "Slow Cloud Thread",
    });

    const pairedApproval = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      approval: {
        id: "apr_cloud_1",
        version: 2,
        status: "pending",
        action: "crm.send",
        riskTier: "external_effect",
        stepTitle: "Send note",
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      } as never,
    };

    const pairedSchedule = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      schedule: {
        id: "sched_cloud_1",
        name: "Cloud job",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron" as const,
        cronExpression: "0 * * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "agent" as const,
        executionTarget: "paired_desktop" as const,
        ownerUserId: null,
        agentId: "ag_1",
        threadMode: "fresh" as const,
        threadKey: null,
        prompt: "Run",
        scriptConfig: null,
        nextRunAt: null,
        lastRunAt: null,
        lastOutcome: null,
        responsibleMemberId: "mem_1",
        version: 1,
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    };

    const pairedRun = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      kind: "scheduled" as const,
      id: "run_cloud_1",
      title: "Cloud run",
      status: "running",
      target: "paired_desktop",
      updatedAt: "2026-12-18T00:00:00.000Z",
      summary: null,
      error: null,
    };

    const subscribedThreads: string[] = [];
    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (
            method === "thread.list" &&
            params["workspaceConnectionId"] === "ws_cloud"
          ) {
            return new Promise((resolve) => {
              resolveSlowCloudThreads = resolve;
            });
          }
          if (method === "thread.list") {
            return { threads: [] };
          }
          if (method === "thread.subscribe") {
            const tid = String(params["threadId"]);
            subscribedThreads.push(tid);
            return {
              subscriptionId: `sub_${tid}`,
              snapshot: makeSnapshot(slowCloudThread, 1),
              events: [],
              gapDetected: false,
            } satisfies ThreadSubscribeResult;
          }
          return {};
        },
        {
          listApprovals: async (wsId) => {
            if (wsId === "ws_cloud") {
              return new Promise((resolve) => {
                resolveSlowPairedApprovals = resolve;
              });
            }
            return [];
          },
          listAutomations: async (wsId) => {
            if (wsId === "ws_cloud") {
              return new Promise((resolve) => {
                resolveSlowPairedAutomations = resolve;
              });
            }
            return [];
          },
          listRuns: async (wsId) => {
            if (wsId === "ws_cloud") {
              return new Promise((resolve) => {
                resolveSlowPairedRuns = resolve;
              });
            }
            return [];
          },
        },
      ),
    );

    try {
      // Seed active workspace as ws_cloud and kick off a slow operational list + thread list fetch.
      const slowCloudRefresh = store.selectWorkspace("ws_cloud");
      // Before ws_cloud responds, switch to "local".
      await store.selectWorkspace("local");
      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.equal(store.getSnapshot().approvals.length, 0);
      assert.equal(store.getSnapshot().automations.length, 0);
      assert.equal(store.getSnapshot().runs.length, 0);

      // Late stale responses from ws_cloud arrive — must NOT overwrite local lists or pull active workspace back to ws_cloud!
      resolveSlowCloudThreads({ threads: [slowCloudThread] });
      resolveSlowPairedApprovals([pairedApproval] as never);
      resolveSlowPairedAutomations([pairedSchedule] as never);
      resolveSlowPairedRuns([pairedRun] as never);
      await slowCloudRefresh;

      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.notEqual(
        store.getSnapshot().activeThreadIdByWorkspace["local"],
        "th_cloud_slow",
      );
      assert.equal(subscribedThreads.includes("th_cloud_slow"), false);
      assert.equal(store.getSnapshot().approvals.length, 0);
      assert.equal(store.getSnapshot().automations.length, 0);
      assert.equal(store.getSnapshot().runs.length, 0);

      // Background approvalsByWorkspaceId for ws_cloud counts toward badge WITHOUT leaking into state.approvals for "local",
      // and a waiting_interaction thread linked to apr_cloud_1 is NOT double-counted!
      assert.equal(
        store.getSnapshot().approvalsByWorkspaceId["ws_cloud"]?.length,
        1,
      );
      const linkedThread = makeThread({
        id: "th_linked_cloud",
        workspaceConnectionId: "ws_cloud",
        status: "waiting_interaction",
        pendingInteractionCount: 1,
        unreadCount: 0,
      });
      store._applySnapshotForTest({
        ...makeSnapshot(linkedThread, 2),
        interactions: [
          {
            id: "ix_cloud_link",
            threadId: "th_linked_cloud",
            turnId: "turn_2",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Send note",
            payload: {
              workspaceId: "ws_cloud",
              approvalId: "apr_cloud_1",
              expectedVersion: 2,
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });

      assert.equal(store.getSnapshot().approvals.length, 0);
      assert.equal(getTotalAttentionCount(store.getSnapshot()), 1);
    } finally {
      store._disposeTimers();
    }
  });

  it("jumpToSearchHit immediately clears paired automations/runs/approvals when jumping from ws_cloud to local while local refresh is pending", async () => {
    let resolveLocalApprovals!: (value: never) => void;
    let resolveLocalAutomations!: (value: never) => void;
    let resolveLocalRuns!: (value: never) => void;

    const cloudApproval = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      approval: {
        id: "apr_cloud_jump",
        version: 1,
        status: "pending",
        action: "crm.update",
        riskTier: "external_effect",
        stepTitle: "Update",
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      } as never,
    };
    const cloudSchedule = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      schedule: {
        id: "sched_cloud_jump",
        name: "Cloud sync",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron" as const,
        cronExpression: "0 * * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "agent" as const,
        executionTarget: "paired_desktop" as const,
        ownerUserId: null,
        agentId: "ag_1",
        threadMode: "fresh" as const,
        threadKey: null,
        prompt: "Sync",
        scriptConfig: null,
        nextRunAt: null,
        lastRunAt: null,
        lastOutcome: null,
        responsibleMemberId: "mem_1",
        version: 1,
        createdAt: "2026-12-18T00:00:00.000Z",
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    };
    const cloudRun = {
      workspaceId: "ws_cloud",
      workspaceName: "Cloud Studio",
      kind: "scheduled" as const,
      id: "run_cloud_jump",
      title: "Cloud run",
      status: "running",
      target: "paired_desktop",
      updatedAt: "2026-12-18T00:00:00.000Z",
      summary: null,
      error: null,
    };
    const localHitThread = makeThread({
      id: "th_local_hit",
      workspaceConnectionId: "local",
      title: "Local note",
    });

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (method === "thread.list") {
            return { threads: params["workspaceConnectionId"] === "local" ? [localHitThread] : [] };
          }
          if (method === "thread.subscribe") {
            return {
              subscriptionId: "sub_local_hit",
              snapshot: makeSnapshot(localHitThread, 1),
              events: [],
              gapDetected: false,
            } satisfies ThreadSubscribeResult;
          }
          return {};
        },
        {
          listApprovals: async (wsId) => {
            if (wsId === "local") {
              return new Promise((resolve) => {
                resolveLocalApprovals = resolve;
              });
            }
            return [cloudApproval];
          },
          listAutomations: async (wsId) => {
            if (wsId === "local") {
              return new Promise((resolve) => {
                resolveLocalAutomations = resolve;
              });
            }
            return [cloudSchedule];
          },
          listRuns: async (wsId) => {
            if (wsId === "local") {
              return new Promise((resolve) => {
                resolveLocalRuns = resolve;
              });
            }
            return [cloudRun];
          },
        },
      ),
    );

    try {
      await store.selectWorkspace("ws_cloud");
      assert.equal(store.getSnapshot().approvals.length, 1);
      assert.equal(store.getSnapshot().automations.length, 1);
      assert.equal(store.getSnapshot().runs.length, 1);

      const jumpPromise = store.jumpToSearchHit({
        thread: localHitThread,
        matchKind: "title",
        snippet: "Local note",
      });

      // Immediately while local refreshOperationalLists is still pending, paired items must be cleared!
      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.equal(store.getSnapshot().approvals.length, 0);
      assert.equal(store.getSnapshot().automations.length, 0);
      assert.equal(store.getSnapshot().runs.length, 0);

      resolveLocalApprovals([] as never);
      resolveLocalAutomations([] as never);
      resolveLocalRuns([] as never);
      await jumpPromise;

      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.equal(store.getSnapshot().approvals.length, 0);
      assert.equal(store.getSnapshot().automations.length, 0);
      assert.equal(store.getSnapshot().runs.length, 0);
    } finally {
      store._disposeTimers();
    }
  });

  it("Phase 5: hasCodePanelCapability is strictly gated to code-execution git-worktree or git granted-folder", () => {
    const base = makeThread();
    assert.equal(hasCodePanelCapability(base), false);

    const folderRead = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "folder-read" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderRead), false);

    const folderWrite = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "folder-write" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderWrite), false);

    const nonGitCode = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "code-execution" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/notes", isGitRepo: false },
    });
    assert.equal(hasCodePanelCapability(nonGitCode), false);

    const gitFolderCode = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "code-execution" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(gitFolderCode), true);

    const worktreeCode = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "code-execution" },
      environmentKind: "git-worktree",
      environmentConfig: { repoPath: "/repo", worktreePath: "/repo/.wt" },
    });
    assert.equal(hasCodePanelCapability(worktreeCode), true);
  });

  it("Phase 5: BYOK Keychain save/remove updates credentials + probes without retaining raw secrets", async () => {
    let anthropicConfigured = false;
    let probeCount = 0;
    let listCount = 0;
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const transport = makeMockTransport(
      async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "provider.probe") {
          probeCount += 1;
          return [
            {
              providerId: "byok",
              available: anthropicConfigured,
              version: "byok-1",
              reason: anthropicConfigured ? undefined : "No BYOK API key configured",
              checkedAt: "2026-12-18T12:00:00Z",
            },
          ];
        }
        if (method === "provider.list") {
          listCount += 1;
          return [
            {
              id: "byok",
              displayName: "BYOK API",
              supportedProfiles: ["business"],
              streaming: true,
              durableResume: false,
              cooperativeInterrupt: true,
              steerWhileRunning: false,
              compaction: false,
              supportsMcpHttp: false,
              models: [
                {
                  id: "anthropic:claude-sonnet-4-5",
                  label: "Claude Sonnet 4.5",
                  provider: "anthropic",
                  ready: anthropicConfigured,
                },
              ],
            },
          ];
        }
        if (method === "connection.list") return { connections: [] };
        if (method === "workspace.list") return [];
        if (method === "thread.list") return [];
        if (method === "folder.list") return [];
        return {};
      },
      {
        listByokCredentials: async () => [
          {
            providerId: "anthropic",
            configured: anthropicConfigured,
            keyHint: anthropicConfigured ? "...9999" : null,
          },
          { providerId: "openai", configured: false, keyHint: null },
          { providerId: "google", configured: false, keyHint: null },
        ],
        setByokCredential: async (providerId, apiKey) => {
          anthropicConfigured = true;
          return {
            providerId,
            configured: true,
            keyHint: `...${apiKey.slice(-4)}`,
          };
        },
        deleteByokCredential: async () => {
          anthropicConfigured = false;
        },
      },
    );

    const store = createCockpitStore(transport);
    try {
      await store.initialize();
      const probesBefore = probeCount;
      const listsBefore = listCount;

      const secret = "sk-ant-secret-token-9999";
      await store.saveByokCredential("anthropic", secret);
      const afterSave = store.getSnapshot();
      assert.equal(
        afterSave.byokCredentials.find((c) => c.providerId === "anthropic")?.configured,
        true,
      );
      assert.equal(
        afterSave.byokCredentials.find((c) => c.providerId === "anthropic")?.keyHint,
        "...9999",
      );
      assert.equal(JSON.stringify(afterSave).includes(secret), false);
      assert.equal(probeCount > probesBefore, true);
      assert.equal(listCount > listsBefore, true);

      await store.removeByokCredential("anthropic");
      const afterDelete = store.getSnapshot();
      assert.equal(
        afterDelete.byokCredentials.find((c) => c.providerId === "anthropic")?.configured,
        false,
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("Phase 5: updateThreadEnvironment, git actions, worktree inspection/removal, and BYOK model propagation", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const baseThread = makeThread({
      id: "th_env",
      providerId: "byok",
      model: "anthropic:claude-sonnet-4-5",
    });
    const escalatedThread = makeThread({
      id: "th_env",
      providerId: "codex",
      executionPolicy: {
        ...baseThread.executionPolicy,
        capabilityProfile: "code-execution",
      },
      environmentKind: "git-worktree",
      environmentConfig: {
        repoPath: "/Users/jack/repo",
        worktreePath: "/Users/jack/repo/.wt",
        branchName: "feat/phase5",
        baseRef: "main",
      },
    });
    let currentThread = baseThread;

    const transport = makeMockTransport(async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === "connection.list") return { connections: [] };
      if (method === "workspace.list") {
        return [{ id: "ws_north", label: "Northstar", workspaceId: "w_1", pairedAt: "2026-12-18" }];
      }
      if (method === "thread.list") return [currentThread];
      if (method === "thread.subscribe") {
        return {
          subscriptionId: "sub_1",
          snapshot: makeSnapshot(currentThread),
          events: [],
          gapDetected: false,
        };
      }
      if (method === "thread.updateEnvironment") {
        currentThread = escalatedThread;
        return { thread: currentThread };
      }
      if (method === "thread.get") return { snapshot: makeSnapshot(currentThread) };
      if (method === "thread.gitStatus") {
        return {
          isGitRepo: true,
          repoRoot: "/Users/jack/repo",
          worktreePath: "/Users/jack/repo/.wt",
          branch: "feat/phase5",
          headSha: "abc1234",
          isDetached: false,
          isWorktree: true,
          truncated: false,
          files: [
            {
              path: "src/app.ts",
              indexStatus: " ",
              worktreeStatus: "M",
              staged: false,
              unstaged: true,
              untracked: false,
              additions: 2,
              deletions: 1,
            },
          ],
        };
      }
      if (method === "thread.gitDiff") {
        return {
          branch: "feat/phase5",
          worktreePath: "/Users/jack/repo/.wt",
          truncated: false,
          totalBytes: 128,
          files: [
            {
              path: "src/app.ts",
              added: 2,
              removed: 1,
              hunks: [
                {
                  header: "@@ -1,2 +1,3 @@",
                  oldStart: 1,
                  oldLines: 2,
                  newStart: 1,
                  newLines: 3,
                  lines: [
                    { kind: "context", content: "const x = 1;", oldLine: 1, newLine: 1 },
                    { kind: "del", content: "old();", oldLine: 2, newLine: null },
                    { kind: "add", content: "new1();", oldLine: null, newLine: 2 },
                    { kind: "add", content: "new2();", oldLine: null, newLine: 3 },
                  ],
                },
              ],
            },
          ],
        };
      }
      if (
        method === "thread.gitStage" ||
        method === "thread.gitUnstage" ||
        method === "thread.gitRevertFile"
      ) {
        return { ok: true };
      }
      if (method === "thread.worktree.inspect") {
        return {
          owned: true,
          exists: true,
          repoRoot: "/Users/jack/repo",
          worktreePath: "/Users/jack/repo/.wt",
          branchName: "feat/phase5",
          dirtyCount: 1,
          untrackedCount: 0,
          unmergedCommitCount: 1,
          safeToRemove: false,
          warnings: ["Worktree has uncommitted changes"],
        };
      }
      if (method === "thread.worktree.remove") {
        currentThread = baseThread;
        return { removed: true, thread: baseThread };
      }
      if (method === "thread.create") {
        const created = makeThread({
          id: "th_byok_new",
          providerId: String(params["providerId"] ?? "byok"),
          model: typeof params["model"] === "string" ? params["model"] : null,
        });
        return {
          thread: created,
          snapshot: makeSnapshot(created),
        };
      }
      if (method === "thread.sendTurn") {
        return { turnId: "turn_1", userEvent: { seq: 1 } };
      }
      if (method === "provider.list") return [];
      if (method === "provider.probe") return [];
      if (method === "folder.list") return ["/Users/jack/repo"];
      return {};
    });

    const store = createCockpitStore(transport);
    try {
      await store.initialize();

      const updated = await store.updateThreadEnvironment({
        threadId: "th_env",
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        environmentConfig: {
          folderPath: "/Users/jack/repo",
          branchName: "feat/phase5",
          baseRef: "main",
        },
        confirmEscalation: true,
      });
      assert.equal(hasCodePanelCapability(updated), true);
      assert.equal(store.getSnapshot().contextRailOpenByThread["th_env"], true);

      await store.refreshThreadGit("th_env");
      assert.equal(store.getSnapshot().gitStatusByThread["th_env"]?.branch, "feat/phase5");
      assert.equal(store.getSnapshot().gitDiffByThread["th_env"]?.files[0]?.path, "src/app.ts");

      await store.stageThreadFiles("th_env", ["src/app.ts"]);
      await store.unstageThreadFiles("th_env", ["src/app.ts"]);
      await store.revertThreadFile("th_env", "src/app.ts", true);
      const revertCall = rpcCalls.find((c) => c.method === "thread.gitRevertFile");
      assert.deepEqual(revertCall?.params, {
        threadId: "th_env",
        filePath: "src/app.ts",
        includeUntracked: true,
      });

      const wt = await store.inspectThreadWorktree("th_env");
      assert.equal(wt.dirtyCount, 1);
      assert.equal(wt.safeToRemove, false);
      await store.removeThreadWorktree("th_env", true);
      assert.equal(store.getSnapshot().gitStatusByThread["th_env"], null);

      const created = await store.createThread({
        workspaceConnectionId: "ws_north",
        providerId: "byok",
        model: "anthropic:claude-sonnet-4-5",
      });
      assert.equal(created.model, "anthropic:claude-sonnet-4-5");
      await store.sendTurn({
        threadId: created.id,
        text: "Draft an account brief",
        providerId: "byok",
        model: "anthropic:claude-sonnet-4-5",
      });
      const createCall = rpcCalls.find((c) => c.method === "thread.create");
      const sendCall = rpcCalls.find((c) => c.method === "thread.sendTurn");
      assert.equal(createCall?.params["model"], "anthropic:claude-sonnet-4-5");
      assert.equal(sendCall?.params["model"], "anthropic:claude-sonnet-4-5");
    } finally {
      store._disposeTimers();
    }
  });

  it("Option A: openWorkspaceRoute sets inline app view + pendingAppRoute without double-calling popup window commands", async () => {
    const legacyWindowCalls: string[] = [];
    const inlineCalls: unknown[] = [];

    const inlineStore = createCockpitStore(
      makeMockTransport(async () => ({}), {
        openWorkspaceWindow: async (wsId) => {
          legacyWindowCalls.push(`paired:${wsId}`);
        },
        openLocalWorkspaceWindow: async () => {
          legacyWindowCalls.push("local");
        },
        setInlineWorkspaceView: async (input) => {
          inlineCalls.push(input);
        },
      }),
    );

    try {
      await inlineStore.openWorkspaceRoute("ws_north", {
        module: "projects",
        recordType: "task",
        recordId: "task_42",
      });
      assert.deepEqual(legacyWindowCalls, []);
      assert.equal(inlineStore.getSnapshot().activeInlineView, "app");
      assert.equal(inlineStore.getSnapshot().activeWorkspaceId, "ws_north");
      assert.deepEqual(inlineStore.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_north",
        route: { module: "projects", recordType: "task", recordId: "task_42" },
      });

      inlineStore.clearPendingAppRoute();
      assert.equal(inlineStore.getSnapshot().pendingAppRoute, null);
    } finally {
      inlineStore._disposeTimers();
    }

    // Legacy mock transport fallback when setInlineWorkspaceView is undefined
    const fallbackWindowCalls: string[] = [];
    const legacyStore = createCockpitStore(
      makeMockTransport(async () => ({}), {
        openWorkspaceWindow: async (wsId) => {
          fallbackWindowCalls.push(`paired:${wsId}`);
        },
        openLocalWorkspaceWindow: async () => {
          fallbackWindowCalls.push("local");
        },
      }),
    );

    try {
      await legacyStore.openWorkspaceRoute("ws_north", { module: "crm" });
      await legacyStore.openWorkspaceRoute("local");
      assert.deepEqual(fallbackWindowCalls, ["paired:ws_north", "local"]);
      assert.equal(legacyStore.getSnapshot().activeInlineView, "threads");
    } finally {
      legacyStore._disposeTimers();
    }
  });

  it("Option A: handles OAuth pairing lifecycle (preparing -> awaiting_user -> exchanging -> completed / cancelled / error)", async () => {
    const startCalls: unknown[] = [];
    const cancelCalls: Array<string | undefined> = [];
    const rpcMethods: string[] = [];
    let currentWorkspaces: WorkspaceSummary[] = [];

    const store = createCockpitStore(
      makeMockTransport(
        async (method) => {
          rpcMethods.push(method);
          if (method === "connection.list") {
            return {
              connections: currentWorkspaces.map((ws) => ({
                id: ws.id,
                kind: "paired",
                name: ws.name,
                baseUrl: ws.baseUrl,
                installationId: "inst_1",
                memberId: "mem_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              })),
            };
          }
          if (method === "thread.list") return { threads: [] };
          return {};
        },
        {
          listWorkspaces: async () => currentWorkspaces,
          setInlineWorkspaceView: async () => {},
          startOAuthPairing: async (input) => {
            startCalls.push(input);
            return { flowId: "flow_1", baseUrl: input.baseUrl };
          },
          cancelOAuthPairing: async (flowId) => {
            cancelCalls.push(flowId);
          },
        },
      ),
    );

    try {
      store.beginOAuthPairing("https://workspace.example.com", "Northstar");
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.deepEqual(store.getSnapshot().oauthFlow, {
        status: "preparing",
        baseUrl: "https://workspace.example.com",
        name: "Northstar",
      });

      const bounds = { x: 48, y: 44, width: 960, height: 676 };
      // Duplicate simultaneous launches should only invoke startOAuthPairing once.
      await Promise.all([
        store.launchOAuthPairing(bounds),
        store.launchOAuthPairing(bounds),
      ]);
      assert.equal(startCalls.length, 1);
      assert.equal(store.getSnapshot().oauthFlow?.flowId, "flow_1");

      // Stale event for another flowId is ignored.
      await store.applyOAuthPairingState({
        status: "awaiting_user",
        flowId: "flow_other",
        baseUrl: "https://evil.example.com",
        authorizeUrl: "https://evil.example.com/authorize",
      });
      assert.equal(store.getSnapshot().oauthFlow?.flowId, "flow_1");
      assert.equal(
        store.getSnapshot().oauthFlow?.baseUrl,
        "https://workspace.example.com",
      );
      assert.equal(store.getSnapshot().oauthFlow?.status, "awaiting_user");

      await store.applyOAuthPairingState({
        status: "awaiting_user",
        flowId: "flow_1",
        baseUrl: "https://workspace.example.com",
        authorizeUrl:
          "https://workspace.example.com/api/mcp/oauth/authorize?client_id=c1",
      });
      assert.equal(store.getSnapshot().oauthFlow?.status, "awaiting_user");
      assert.equal(
        store.getSnapshot().oauthFlow?.authorizeUrl,
        "https://workspace.example.com/api/mcp/oauth/authorize?client_id=c1",
      );

      await store.applyOAuthPairingState({
        status: "exchanging",
        flowId: "flow_1",
        baseUrl: "https://workspace.example.com",
      });
      assert.equal(store.getSnapshot().oauthFlow?.status, "exchanging");

      const pairedWs: WorkspaceSummary = {
        id: "ws_new",
        name: "Northstar",
        baseUrl: "https://workspace.example.com",
        hasToken: true,
        connected: true,
        lastSyncAt: "2026-12-18T00:00:00.000Z",
        lastError: null,
      };
      currentWorkspaces = [pairedWs];
      await store.applyOAuthPairingState({
        status: "completed",
        flowId: "flow_1",
        baseUrl: "https://workspace.example.com",
        workspace: pairedWs,
      });

      assert.equal(store.getSnapshot().oauthFlow, null);
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_new"], "home");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_new");
      assert.equal(store.getSnapshot().workspacesById["ws_new"]?.name, "Northstar");
      assert.ok(rpcMethods.includes("connection.list"));
      assert.ok(rpcMethods.includes("thread.list"));

      // Single-rail module selection, customModules, & per-workspace active module tracking
      store.applyWorkspaceAppsEvent({
        workspaceId: "ws_new",
        enabledApps: ["projects", "documents", "crm", "inbox"],
        customModules: [{ slug: "ideas", title: "Ideas Triage" }],
      });
      assert.deepEqual(store.getSnapshot().enabledAppsByWorkspace["ws_new"], [
        "projects",
        "documents",
        "crm",
        "inbox",
      ]);
      assert.deepEqual(store.getSnapshot().customModulesByWorkspace["ws_new"], [
        { slug: "ideas", title: "Ideas Triage" },
      ]);
      store.selectAppModule("crm");
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_new"], "crm");
      assert.deepEqual(store.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_new",
        route: { module: "crm" },
      });

      // Switching away to another workspace and back preserves each workspace's selected app module
      await store.selectWorkspace("ws_other");
      store.selectAppModule("inbox");
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_other"], "inbox");
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_new"], "crm");
      await store.selectWorkspace("ws_new");
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_new"], "crm");

      // Error state clears dead authorizeUrl
      store.beginOAuthPairing("https://workspace.example.com");
      await store.launchOAuthPairing(bounds);
      await store.applyOAuthPairingState({
        status: "error",
        flowId: "flow_1",
        baseUrl: "https://workspace.example.com",
        authorizeUrl: "https://workspace.example.com/api/mcp/oauth/authorize?stale=1",
        error: "OAuth consent denied",
      });
      assert.equal(store.getSnapshot().oauthFlow?.status, "error");
      assert.equal(store.getSnapshot().oauthFlow?.authorizeUrl, null);
      assert.equal(store.getSnapshot().oauthFlow?.error, "OAuth consent denied");

      // Coalesced enabledApps refreshes collapse bursts into a single RPC call
      const beforeAppsRpcCount = rpcMethods.filter(
        (m) => m === "workspace.enabledApps",
      ).length;
      store.scheduleRefreshWorkspaceEnabledApps("ws_other", 15);
      store.scheduleRefreshWorkspaceEnabledApps("ws_other", 15);
      store.scheduleRefreshWorkspaceEnabledApps("ws_other", 15);
      await new Promise((r) => setTimeout(r, 40));
      const afterAppsRpcCount = rpcMethods.filter(
        (m) => m === "workspace.enabledApps",
      ).length;
      assert.equal(afterAppsRpcCount - beforeAppsRpcCount, 1);

      // Unpairing clears cached enabledApps, customModules, and activeAppModule for that workspace
      await store.unpairWorkspace("ws_new");
      assert.equal(store.getSnapshot().enabledAppsByWorkspace["ws_new"], undefined);
      assert.equal(store.getSnapshot().customModulesByWorkspace["ws_new"], undefined);
      assert.equal(store.getSnapshot().activeAppModuleByWorkspace["ws_new"], undefined);

      await store.cancelOAuthPairing();
      assert.equal(store.getSnapshot().oauthFlow, null);
      assert.deepEqual(cancelCalls, ["flow_1"]);

      // Regression: if Cancel races with Rust's atomic commit point during exchanging
      // and Rust returns false, frontend retains exchanging until `completed` arrives.
      const committedWs: WorkspaceSummary = {
        id: "ws_committed",
        name: "Commit",
        baseUrl: "https://commit.example.com",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      };
      const storeCommitRace = createCockpitStore(
        makeMockTransport(
          async (method) => {
            if (method === "connection.list") return { connections: [] };
            if (method === "thread.list") return { threads: [] };
            return {};
          },
          {
            listWorkspaces: async () => [committedWs],
            setInlineWorkspaceView: async () => {},
            startOAuthPairing: async (input) => ({
              flowId: "flow_commit",
              baseUrl: input.baseUrl,
            }),
            cancelOAuthPairing: async () => false,
          },
        ),
      );
      try {
        storeCommitRace.beginOAuthPairing("https://commit.example.com", "Commit");
        await storeCommitRace.launchOAuthPairing(bounds);
        await storeCommitRace.applyOAuthPairingState({
          status: "exchanging",
          flowId: "flow_commit",
          baseUrl: "https://commit.example.com",
        });
        await storeCommitRace.cancelOAuthPairing();
        assert.equal(storeCommitRace.getSnapshot().oauthFlow?.status, "exchanging");
        await storeCommitRace.applyOAuthPairingState({
          status: "completed",
          flowId: "flow_commit",
          baseUrl: "https://commit.example.com",
          workspace: committedWs,
        });
        assert.equal(storeCommitRace.getSnapshot().oauthFlow, null);
        assert.equal(storeCommitRace.getSnapshot().activeWorkspaceId, "ws_committed");

        // Regression: a delayed `completed` event from flow A must reconcile workspace A
        // without clobbering a newer `preparing` flow B that does not have a flowId yet.
        storeCommitRace.beginOAuthPairing("https://flow-b.example.com", "Flow B");
        assert.equal(storeCommitRace.getSnapshot().oauthFlow?.status, "preparing");
        await storeCommitRace.applyOAuthPairingState({
          status: "completed",
          flowId: "flow_old_a",
          baseUrl: "https://flow-a.example.com",
          workspace: {
            id: "ws_old_a",
            name: "Flow A",
            baseUrl: "https://flow-a.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        });
        assert.equal(storeCommitRace.getSnapshot().oauthFlow?.status, "preparing");
        assert.equal(
          storeCommitRace.getSnapshot().oauthFlow?.baseUrl,
          "https://flow-b.example.com",
        );
        assert.equal(
          storeCommitRace.getSnapshot().workspacesById["ws_old_a"]?.name,
          "Flow A",
        );
      } finally {
        storeCommitRace._disposeTimers();
      }

      // Regression: a stale refreshConnections() launched by flow A must not overwrite
      // workspace list / steal activeWorkspaceId after flow B completes and launches its own refresh.
      const wsOldA: WorkspaceSummary = {
        id: "ws_old_a",
        name: "Flow A",
        baseUrl: "https://flow-a.example.com",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      };
      const wsNewB: WorkspaceSummary = {
        id: "ws_new_b",
        name: "Flow B",
        baseUrl: "https://flow-b.example.com",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      };
      const deferredListResolvers: Array<(list: WorkspaceSummary[]) => void> = [];
      const storeRefreshRace = createCockpitStore(
        makeMockTransport(
          async (method) => {
            if (method === "connection.list") return { connections: [] };
            if (method === "thread.list") return { threads: [] };
            return {};
          },
          {
            listWorkspaces: () =>
              new Promise<WorkspaceSummary[]>((resolve) => {
                deferredListResolvers.push(resolve);
              }),
            setInlineWorkspaceView: async () => {},
            startOAuthPairing: async (input) => ({
              flowId: "flow_b",
              baseUrl: input.baseUrl,
            }),
          },
        ),
      );
      try {
        storeRefreshRace.beginOAuthPairing("https://flow-b.example.com", "Flow B");
        await storeRefreshRace.launchOAuthPairing(bounds);
        // Delayed completion from flow A queues refresh #1
        await storeRefreshRace.applyOAuthPairingState({
          status: "completed",
          flowId: "flow_a",
          baseUrl: "https://flow-a.example.com",
          workspace: wsOldA,
        });
        assert.equal(deferredListResolvers.length, 1);
        // Flow B completes and queues refresh #2
        const flowBComplete = storeRefreshRace.applyOAuthPairingState({
          status: "completed",
          flowId: "flow_b",
          baseUrl: "https://flow-b.example.com",
          workspace: wsNewB,
        });
        assert.equal(deferredListResolvers.length, 2);
        assert.equal(storeRefreshRace.getSnapshot().activeWorkspaceId, "ws_new_b");
        // Resolve older refresh #1 (without ws_new_b) first, then newer refresh #2
        deferredListResolvers[0]!([wsOldA]);
        await new Promise((r) => setTimeout(r, 0));
        assert.equal(
          storeRefreshRace.getSnapshot().activeWorkspaceId,
          "ws_new_b",
          "stale refresh from flow A must be ignored and never steal focus from flow B",
        );
        deferredListResolvers[1]!([wsOldA, wsNewB]);
        await flowBComplete;
        assert.equal(storeRefreshRace.getSnapshot().activeWorkspaceId, "ws_new_b");
      } finally {
        storeRefreshRace._disposeTimers();
      }

      // Starting a new OAuth flow while one is active cancels the prior flow cleanly.
      store.beginOAuthPairing("https://first.example.com", "First");
      await store.launchOAuthPairing(bounds);
      store.beginOAuthPairing("https://second.example.com", "Second");
      assert.deepEqual(cancelCalls, ["flow_1", "flow_1"]);
      assert.equal(store.getSnapshot().oauthFlow?.status, "preparing");
      assert.equal(
        store.getSnapshot().oauthFlow?.baseUrl,
        "https://second.example.com",
      );
      await store.cancelOAuthPairing();

      // Regression: a delayed "cancelled" event from an earlier flow must not wipe out a newly
      // started "preparing" OAuth flow before startOAuthPairing returns the new flowId.
      let resolveSecondStart!: (val: { flowId: string; baseUrl: string }) => void;
      const storeWithSlowStart = createCockpitStore(
        makeMockTransport(async () => ({}), {
          setInlineWorkspaceView: async () => {},
          startOAuthPairing: async () =>
            new Promise((resolve) => {
              resolveSecondStart = resolve;
            }),
        }),
      );
      try {
        storeWithSlowStart.beginOAuthPairing("https://new.example.com", "New");
        const launchPromise = storeWithSlowStart.launchOAuthPairing(bounds);
        await storeWithSlowStart.applyOAuthPairingState({
          status: "cancelled",
          flowId: "flow_1",
          baseUrl: "https://workspace.example.com",
        });
        assert.equal(storeWithSlowStart.getSnapshot().oauthFlow?.status, "preparing");
        assert.equal(
          storeWithSlowStart.getSnapshot().oauthFlow?.baseUrl,
          "https://new.example.com",
        );
        resolveSecondStart({ flowId: "flow_2", baseUrl: "https://new.example.com" });
        await launchPromise;
        assert.equal(storeWithSlowStart.getSnapshot().oauthFlow?.flowId, "flow_2");
      } finally {
        storeWithSlowStart._disposeTimers();
      }
    } finally {
      store._disposeTimers();
    }
  });

  it("prefers a connected paired workspace over offline local mode on startup and refreshes enabledApps on sync reconnect", async () => {
    const enabledAppsCalls: string[] = [];
    const reloadCalls: string[] = [];
    let appsResponse: readonly string[] | null = null;
    const transport = makeMockTransport(
      async (method, params) => {
        if (method === "connection.list" || method === "connection.refresh") {
          return {
            connections: [
              {
                id: "local",
                kind: "local",
                name: "Local Mode",
                baseUrl: "http://127.0.0.1:58000",
                installationId: "inst_local",
                memberId: "m_local",
                memberRole: "owner",
                generation: 1,
                status: "offline",
                updatedAt: "2026-12-18T00:00:00Z",
              },
              {
                id: "ws_remote",
                kind: "paired",
                name: "Remote HQ",
                baseUrl: "https://remote.example.com",
                installationId: "inst_remote",
                memberId: "m_remote",
                memberRole: "owner",
                generation: 1,
                status: "connected",
                updatedAt: "2026-12-18T00:00:00Z",
              },
            ],
          };
        }
        if (method === "workspace.enabledApps") {
          const wsId = String((params as { workspaceId?: string })?.workspaceId ?? "");
          enabledAppsCalls.push(wsId);
          return {
            workspaceId: wsId,
            enabledApps: appsResponse,
            customModules: [],
          };
        }
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_remote",
            name: "Remote HQ",
            baseUrl: "https://remote.example.com",
            hasToken: true,
            connected: false,
            lastSyncAt: null,
            lastError: null,
          },
        ],
        getLocalModeStatus: async () => ({
          mode: "paired",
          initialized: true,
          pgRunning: false,
          pgPort: null,
          localOrigin: null,
          mcpUrl: null,
          nodeRunning: false,
          hasLocalKeys: true,
          dataDir: "/tmp/oe-local",
        }),
        reloadInlineWorkspaceView: async (wsId) => {
          reloadCalls.push(wsId);
        },
      },
    );

    const store = createCockpitStore(transport);
    try {
      // 1. Initial refreshConnections selects connected paired workspace over offline local
      await store.refreshConnections();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_remote");
      assert.deepEqual(enabledAppsCalls, ["ws_remote"]);
      assert.equal(
        store.getSnapshot().enabledAppsByWorkspace["ws_remote"],
        undefined,
      );

      // 2. When sync_state transitions disconnected -> connected, enabledApps is refreshed
      appsResponse = ["projects", "documents", "crm", "inbox", "studio"];
      store.applySyncStateEvent({
        workspaceId: "ws_remote",
        connected: true,
        lastSyncAt: "2026-12-18T00:01:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(
        store.getSnapshot().enabledAppsByWorkspace["ws_remote"],
        ["projects", "documents", "crm", "inbox", "studio"],
      );
      assert.equal(enabledAppsCalls.length, 2);

      // 3. Steady-state connected heartbeat does not spam workspace.enabledApps
      store.applySyncStateEvent({
        workspaceId: "ws_remote",
        connected: true,
        lastSyncAt: "2026-12-18T00:02:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(enabledAppsCalls.length, 2);

      // 4. Disconnect + reconnect (e.g. server upgrade) re-fetches enabledApps
      appsResponse = ["projects", "documents", "crm", "inbox", "studio", "billing"];
      store.applySyncStateEvent({
        workspaceId: "ws_remote",
        connected: false,
        lastSyncAt: "2026-12-18T00:02:30Z",
        lastError: "reconnecting",
      });
      store.applySyncStateEvent({
        workspaceId: "ws_remote",
        connected: true,
        lastSyncAt: "2026-12-18T00:03:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.deepEqual(
        store.getSnapshot().enabledAppsByWorkspace["ws_remote"],
        ["projects", "documents", "crm", "inbox", "studio", "billing"],
      );
      assert.equal(enabledAppsCalls.length, 3);

      // 5. forceRefreshConnections & reloadActiveWorkspaceView reload the inline WebView only in app view
      store.setInlineView("app");
      await store.forceRefreshConnections();
      assert.deepEqual(reloadCalls, ["ws_remote"]);
      await store.reloadActiveWorkspaceView();
      assert.deepEqual(reloadCalls, ["ws_remote", "ws_remote"]);
    } finally {
      store._disposeTimers();
    }
  });

  it("does not spam workspace.enabledApps on legacy servers across connected sync heartbeats", async () => {
    let calls = 0;
    const transport = makeMockTransport(
      async (method) => {
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_legacy",
                kind: "paired",
                name: "Legacy",
                baseUrl: "https://legacy.example.com",
                installationId: "inst_legacy",
                memberId: "m_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
                updatedAt: "2026-12-18T00:00:00Z",
              },
            ],
          };
        }
        if (method === "workspace.enabledApps") {
          calls += 1;
          return { workspaceId: "ws_legacy", enabledApps: null, customModules: [] };
        }
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_legacy",
            name: "Legacy",
            baseUrl: "https://legacy.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
      },
    );
    const store = createCockpitStore(transport);
    try {
      await store.refreshConnections();
      assert.equal(calls, 1);
      // First sync heartbeat attempts once if not yet tried, subsequent heartbeats do not spam
      store.applySyncStateEvent({
        workspaceId: "ws_legacy",
        connected: true,
        lastSyncAt: "2026-12-18T00:01:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(calls, 2);
      store.applySyncStateEvent({
        workspaceId: "ws_legacy",
        connected: true,
        lastSyncAt: "2026-12-18T00:02:00Z",
        lastError: null,
      });
      store.applySyncStateEvent({
        workspaceId: "ws_legacy",
        connected: true,
        lastSyncAt: "2026-12-18T00:03:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(calls, 2);
    } finally {
      store._disposeTimers();
    }
  });

  it("selectInitialActiveWorkspaceId preserves explicit choice and falls back cleanly", () => {
    const connOfflineLocal: WorkspaceConnection = {
      id: "local",
      kind: "local",
      name: "Local Mode",
      baseUrl: "http://127.0.0.1:58000",
      installationId: "i1",
      memberId: "m1",
      memberRole: "owner",
      generation: 1,
      status: "offline",
    };
    const connPaired: WorkspaceConnection = {
      id: "ws_1",
      kind: "paired",
      name: "HQ",
      baseUrl: "https://hq.example.com",
      installationId: "i2",
      memberId: "m2",
      memberRole: "owner",
      generation: 1,
      status: "offline",
    };
    const wsPairedSummary: WorkspaceSummary = {
      id: "ws_1",
      name: "HQ",
      baseUrl: "https://hq.example.com",
      hasToken: true,
      connected: false,
      lastSyncAt: null,
      lastError: null,
    };
    const connRevokedOld: WorkspaceConnection = {
      id: "ws_old",
      kind: "paired",
      name: "Old Unpaired",
      baseUrl: "https://old.example.com",
      installationId: "i_old",
      memberId: "m_old",
      memberRole: "owner",
      generation: 1,
      status: "revoked",
    };
    // Preserves explicit previous selection
    assert.equal(
      selectInitialActiveWorkspaceId({
        prevActiveWorkspaceId: "local",
        orderedIds: ["local", "ws_1"],
        connectionsById: { local: connOfflineLocal, ws_1: connPaired },
        workspacesById: { ws_1: wsPairedSummary },
        localStatus: null,
      }),
      "local",
    );
    // Skips revoked unpaired tombstone and picks current offline paired workspace over offline local
    assert.equal(
      selectInitialActiveWorkspaceId({
        prevActiveWorkspaceId: null,
        orderedIds: ["local", "ws_old", "ws_1"],
        connectionsById: {
          local: connOfflineLocal,
          ws_old: connRevokedOld,
          ws_1: connPaired,
        },
        workspacesById: { ws_1: wsPairedSummary },
        localStatus: null,
      }),
      "ws_1",
    );
    // Falls back to local when only revoked unpaired tombstones remain
    assert.equal(
      selectInitialActiveWorkspaceId({
        prevActiveWorkspaceId: null,
        orderedIds: ["ws_old", "local"],
        connectionsById: { local: connOfflineLocal, ws_old: connRevokedOld },
        workspacesById: {},
        localStatus: null,
      }),
      "local",
    );
    // Picks running local mode when local is actually running and first
    assert.equal(
      selectInitialActiveWorkspaceId({
        prevActiveWorkspaceId: null,
        orderedIds: ["local", "ws_1"],
        connectionsById: { local: connOfflineLocal, ws_1: connPaired },
        workspacesById: { ws_1: wsPairedSummary },
        localStatus: {
          mode: "local",
          initialized: true,
          pgRunning: true,
          pgPort: 54321,
          localOrigin: "http://127.0.0.1:58000",
          mcpUrl: "http://127.0.0.1:58000/api/mcp",
          nodeRunning: true,
          hasLocalKeys: true,
          dataDir: "/tmp/oe",
        },
      }),
      "local",
    );
  });

  it("does not reload a newly switched workspace or hidden view when forceRefreshConnections finishes late", async () => {
    const reloadCalls: string[] = [];
    let resolveDelayedRefresh!: (value: { connections: WorkspaceConnection[] }) => void;
    const delayedRefreshPromise = new Promise<{
      connections: WorkspaceConnection[];
    }>((resolve) => {
      resolveDelayedRefresh = resolve;
    });
    let refreshCount = 0;

    const conns: WorkspaceConnection[] = [
      {
        id: "ws_a",
        kind: "paired",
        name: "Workspace A",
        baseUrl: "https://a.example.com",
        installationId: "i_a",
        memberId: "m_a",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
      {
        id: "ws_b",
        kind: "paired",
        name: "Workspace B",
        baseUrl: "https://b.example.com",
        installationId: "i_b",
        memberId: "m_b",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
    ];

    const transport = makeMockTransport(
      async (method) => {
        if (method === "connection.list") {
          return { connections: conns };
        }
        if (method === "connection.refresh") {
          refreshCount += 1;
          if (refreshCount === 1) {
            return delayedRefreshPromise;
          }
          return { connections: conns };
        }
        if (method === "workspace.enabledApps") {
          return { enabledApps: ["projects"], customModules: [] };
        }
        if (method === "thread.list") {
          return { threads: [] };
        }
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_a",
            name: "Workspace A",
            baseUrl: "https://a.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
          {
            id: "ws_b",
            name: "Workspace B",
            baseUrl: "https://b.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
        reloadInlineWorkspaceView: async (wsId) => {
          reloadCalls.push(wsId);
        },
      },
    );

    const store = createCockpitStore(transport);
    try {
      await store.refreshConnections();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_a");

      // Start forceRefreshConnections on A, then switch to B before A resolves.
      const pendingRefresh = store.forceRefreshConnections();
      await store.selectWorkspace("ws_b");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_b");

      resolveDelayedRefresh({ connections: conns });
      await pendingRefresh;
      assert.deepEqual(reloadCalls, []);

      // Settings/Threads view must not reload a hidden child WebView.
      store.setInlineView("settings");
      await store.forceRefreshConnections();
      await store.reloadActiveWorkspaceView();
      assert.deepEqual(reloadCalls, []);

      // Returning to App view allows explicit reload on the current workspace B.
      store.setInlineView("app");
      await store.reloadActiveWorkspaceView();
      assert.deepEqual(reloadCalls, ["ws_b"]);
    } finally {
      store._disposeTimers();
    }
  });

  it("unpairing the active workspace switches away from its revoked tombstone to a connected workspace", async () => {
    let unpairedB = false;
    const transport = makeMockTransport(
      async (method) => {
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_a",
                kind: "paired",
                name: "Workspace A",
                baseUrl: "https://a.example.com",
                installationId: "i_a",
                memberId: "m_a",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              },
              {
                id: "ws_b",
                kind: "paired",
                name: "Workspace B",
                baseUrl: "https://b.example.com",
                installationId: "i_b",
                memberId: "m_b",
                memberRole: "owner",
                generation: unpairedB ? 2 : 1,
                status: unpairedB ? "revoked" : "connected",
              },
            ],
          };
        }
        if (method === "workspace.enabledApps") {
          return { enabledApps: ["projects"], customModules: [] };
        }
        if (method === "thread.list") {
          return { threads: [] };
        }
        return {};
      },
      {
        listWorkspaces: async () =>
          unpairedB
            ? [
                {
                  id: "ws_a",
                  name: "Workspace A",
                  baseUrl: "https://a.example.com",
                  hasToken: true,
                  connected: true,
                  lastSyncAt: null,
                  lastError: null,
                },
              ]
            : [
                {
                  id: "ws_a",
                  name: "Workspace A",
                  baseUrl: "https://a.example.com",
                  hasToken: true,
                  connected: true,
                  lastSyncAt: null,
                  lastError: null,
                },
                {
                  id: "ws_b",
                  name: "Workspace B",
                  baseUrl: "https://b.example.com",
                  hasToken: true,
                  connected: true,
                  lastSyncAt: null,
                  lastError: null,
                },
              ],
        unpairWorkspace: async (wsId) => {
          if (wsId === "ws_b") unpairedB = true;
        },
      },
    );

    const store = createCockpitStore(transport);
    try {
      await store.refreshConnections();
      await store.selectWorkspace("ws_b");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_b");

      await store.unpairWorkspace("ws_b");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_a");
    } finally {
      store._disposeTimers();
    }
  });

  it("retries enabledApps after a failed offline recovery and reconciles connectionsById status to connected", async () => {
    let calls = 0;
    let recovered = false;
    const transport = makeMockTransport(
      async (method) => {
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_recover",
                kind: "paired",
                name: "Recover HQ",
                baseUrl: "https://recover.example.com",
                installationId: "i_rec",
                memberId: "m_rec",
                memberRole: "owner",
                generation: 1,
                status: "offline",
              },
            ],
          };
        }
        if (method === "workspace.enabledApps") {
          calls += 1;
          if (!recovered) {
            return {
              workspaceId: "ws_recover",
              enabledApps: null,
              customModules: [],
              attempted: false,
              connectionStatus: "offline",
            };
          }
          return {
            workspaceId: "ws_recover",
            enabledApps: ["projects", "documents", "crm", "inbox"],
            customModules: [],
            attempted: true,
            connectionStatus: "connected",
          };
        }
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_recover",
            name: "Recover HQ",
            baseUrl: "https://recover.example.com",
            hasToken: true,
            connected: false,
            lastSyncAt: null,
            lastError: "offline",
          },
        ],
      },
    );

    const store = createCockpitStore(transport);
    try {
      await store.refreshConnections();
      assert.equal(
        store.getSnapshot().connectionsById["ws_recover"]?.status,
        "offline",
      );
      assert.equal(calls, 1);

      // First connected event arrives while registry recovery still fails (attempted: false)
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:01:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 2);
      assert.equal(
        store.getSnapshot().connectionsById["ws_recover"]?.status,
        "offline",
      );
      assert.equal(
        store.getSnapshot().enabledAppsByWorkspace["ws_recover"],
        undefined,
      );

      // Registry recovers -> subsequent connected event retries, updates connectionsById AND enabledApps
      recovered = true;
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:02:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 3);
      assert.equal(
        store.getSnapshot().connectionsById["ws_recover"]?.status,
        "connected",
      );
      assert.deepEqual(
        store.getSnapshot().enabledAppsByWorkspace["ws_recover"],
        ["projects", "documents", "crm", "inbox"],
      );

      // Subsequent steady-state heartbeats do not re-query
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:03:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 3);

      // Even when enabledApps is ALREADY cached, a disconnect -> failed reconnect -> successful recovery
      // retries once, reconciles connectionsById to connected, and updates cached apps.
      recovered = false;
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: false,
        lastSyncAt: "2026-12-18T00:04:00Z",
        lastError: "offline",
      });
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:05:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 4);
      assert.equal(
        store.getSnapshot().connectionsById["ws_recover"]?.status,
        "offline",
      );

      recovered = true;
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:06:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 5);
      assert.equal(
        store.getSnapshot().connectionsById["ws_recover"]?.status,
        "connected",
      );
      // Steady-state heartbeat after recovery stays suppressed
      store.applySyncStateEvent({
        workspaceId: "ws_recover",
        connected: true,
        lastSyncAt: "2026-12-18T00:07:00Z",
        lastError: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(calls, 5);
    } finally {
      store._disposeTimers();
    }
  });

  it("PR #47 / Phase 0 Track C: routes human-only approvals and policy view via inline WebView handoff (/approvals?id= and /approvals?view=policy)", async () => {
    const approvalId = "550e8400-e29b-41d4-a716-446655440000";
    const windowRoutes: Array<{ wsId: string; route: unknown }> = [];
    const inlineSyncCalls: unknown[] = [];

    // 1. Helpers distinguish human-only approvals & Personal AI refusals from generic RBAC errors.
    assert.equal(
      requiresDirectHumanConfirmation({
        id: approvalId,
        agentId: "personal-ai:tok_1",
        runId: null,
        action: "broadcasts.campaign.schedule",
        riskTier: "external_effect",
        input: {},
        reason: null,
        status: "pending",
        version: 1,
        requestedAt: "2026-12-18T00:00:00.000Z",
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        executionReceiptKey: null,
        externalSend: true,
      }),
      true,
    );
    assert.equal(
      requiresDirectHumanConfirmation({
        id: approvalId,
        agentId: "agent_1",
        runId: null,
        action: "crm.deal.update",
        riskTier: "internal_write",
        input: {},
        reason: null,
        status: "pending",
        version: 1,
        requestedAt: "2026-12-18T00:00:00.000Z",
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        executionReceiptKey: null,
        externalSend: false,
      }),
      false,
    );

    assert.equal(
      isHumanOnlyApprovalError(
        new Error(
          "[FORBIDDEN] External sends require direct human confirmation in the browser or CLI and cannot be resolved through a Personal AI Connection",
        ),
      ),
      true,
    );
    assert.equal(
      isHumanOnlyApprovalError(
        Object.assign(
          new Error("Four-Eyes Approval is enabled: requester cannot approve their own request"),
          { code: "FORBIDDEN" },
        ),
      ),
      true,
    );
    assert.equal(
      isHumanOnlyApprovalError(
        new Error("[FORBIDDEN] Missing permission to approve action: approval:resolve"),
      ),
      false,
    );
    assert.equal(isHumanOnlyApprovalError(new Error("409 Conflict")), false);

    // 2. Web path builders align with ipc_policy.rs deep links
    assert.equal(
      buildWorkspaceWebPath({
        module: "approvals",
        recordType: "approval",
        recordId: approvalId,
      }),
      `/approvals?id=${approvalId}`,
    );
    assert.equal(
      buildWorkspaceWebPath({
        module: "approvals",
        recordType: "view",
        recordId: "policy",
      }),
      "/approvals?view=policy",
    );
    assert.equal(
      buildWorkspaceExternalUrl("https://workspace.example.com/app", {
        module: "approvals",
        recordType: "approval",
        recordId: approvalId,
      }),
      `https://workspace.example.com/approvals?id=${approvalId}`,
    );
    assert.equal(
      buildWorkspaceExternalUrl("http://127.0.0.1:3000", {
        module: "approvals",
        recordType: "view",
        recordId: "policy",
      }),
      null,
    );

    // 3. Explicit openApprovalInApp and openApprovalPolicyInApp set pendingAppRoute & computeInlineWebviewSyncInput
    const store = createCockpitStore(
      makeMockTransport(async () => ({}), {
        setInlineWorkspaceView: async (input) => {
          inlineSyncCalls.push(input);
        },
        resolveApproval: async ({ approvalId: aprId }) => {
          if (aprId === "apr_forbidden_human") {
            throw new Error(
              "[FORBIDDEN] External sends require direct human confirmation in the browser or CLI and cannot be resolved through a Personal AI Connection",
            );
          }
          if (aprId === "apr_forbidden_rbac") {
            throw new Error(
              "[FORBIDDEN] Missing permission to approve action: billing:send",
            );
          }
          return {};
        },
      }),
    );

    try {
      await store.openApprovalInApp("ws_north", approvalId);
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_north");
      assert.equal(
        store.getSnapshot().activeAppModuleByWorkspace["ws_north"],
        "approvals",
      );
      assert.deepEqual(store.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_north",
        route: {
          module: "approvals",
          recordType: "approval",
          recordId: approvalId,
        },
      });
      assert.deepEqual(
        computeInlineWebviewSyncInput({
          activeInlineView: store.getSnapshot().activeInlineView,
          activeWorkspaceId: "ws_north",
          overlayActive: false,
          oauthFlow: null,
          localRunning: false,
          pendingAppRoute: store.getSnapshot().pendingAppRoute,
          appBounds: { x: 48, y: 0, width: 960, height: 720 },
        }),
        {
          input: {
            visible: true,
            workspaceId: "ws_north",
            route: {
              module: "approvals",
              recordType: "approval",
              recordId: approvalId,
            },
            bounds: { x: 48, y: 0, width: 960, height: 720 },
          },
          consumePendingRoute: true,
        },
      );

      await store.openApprovalPolicyInApp("ws_north");
      assert.deepEqual(store.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_north",
        route: {
          module: "approvals",
          recordType: "view",
          recordId: "policy",
        },
      });

      // 4. Native approve hitting Personal AI FORBIDDEN refusal automatically hands off to /approvals?id=...
      store.setInlineView("approvals");
      await assert.rejects(
        () =>
          store.resolveWorkspaceApproval(
            {
              workspaceId: "ws_north",
              workspaceName: "Northstar",
              approval: {
                id: "apr_forbidden_human",
                agentId: "agent_1",
                runId: null,
                action: "outbound.email.send",
                riskTier: "external_effect",
                input: {},
                reason: "Send email",
                status: "pending",
                version: 2,
                requestedAt: "2026-12-18T00:00:00.000Z",
                resolvedBy: null,
                resolvedAt: null,
                resolutionNote: null,
                executionReceiptKey: null,
              },
            },
            "approve",
          ),
        /direct human confirmation/,
      );
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.deepEqual(store.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_north",
        route: {
          module: "approvals",
          recordType: "approval",
          recordId: "apr_forbidden_human",
        },
      });
      assert.equal(
        store.getSnapshot().operationsByKey["approval:apr_forbidden_human"]?.errorCode,
        "FORBIDDEN",
      );

      // 5. Generic RBAC FORBIDDEN error does NOT force inline WebView switch
      store.setInlineView("approvals");
      await assert.rejects(
        () =>
          store.resolveWorkspaceApproval(
            {
              workspaceId: "ws_north",
              workspaceName: "Northstar",
              approval: {
                id: "apr_forbidden_rbac",
                agentId: "agent_1",
                runId: null,
                action: "billing.invoice.send",
                riskTier: "external_effect",
                input: {},
                reason: null,
                status: "pending",
                version: 1,
                requestedAt: "2026-12-18T00:00:00.000Z",
                resolvedBy: null,
                resolvedAt: null,
                resolutionNote: null,
                executionReceiptKey: null,
              },
            },
            "approve",
          ),
        /Missing permission/,
      );
      assert.equal(store.getSnapshot().activeInlineView, "approvals");

      // 6. workspace_approval_link thread interaction hitting Personal AI FORBIDDEN also hands off to /approvals?id=...
      const thLink = makeThread({ id: "th_human_only", workspaceConnectionId: "ws_north" });
      store._applySnapshotForTest({
        ...makeSnapshot(thLink, 1),
        interactions: [
          {
            id: "ix_human_only",
            threadId: "th_human_only",
            turnId: "turn_1",
            kind: "workspace_approval_link",
            status: "pending",
            title: "Send broadcast",
            payload: {
              workspaceId: "ws_north",
              approvalId: "apr_forbidden_human",
              expectedVersion: 2,
              externalSend: true,
            },
            resolution: null,
            createdAt: "2026-12-18T00:00:00.000Z",
            resolvedAt: null,
          },
        ],
      });
      await assert.rejects(
        () =>
          store.resolveInteraction({
            threadId: "th_human_only",
            interactionId: "ix_human_only",
            decision: "approve",
          }),
        /direct human confirmation/,
      );
      assert.equal(store.getSnapshot().activeInlineView, "app");
      assert.deepEqual(store.getSnapshot().pendingAppRoute, {
        workspaceId: "ws_north",
        route: {
          module: "approvals",
          recordType: "approval",
          recordId: "apr_forbidden_human",
        },
      });
    } finally {
      store._disposeTimers();
    }

    // 7. Legacy window transport fallback also receives the exact approvals route target
    const legacyStore = createCockpitStore(
      makeMockTransport(async () => ({}), {
        openWorkspaceWindow: async (wsId, route) => {
          windowRoutes.push({ wsId, route });
        },
      }),
    );
    try {
      await legacyStore.openApprovalInApp("ws_north", approvalId);
      await legacyStore.openApprovalPolicyInApp("ws_north");
      assert.deepEqual(windowRoutes, [
        {
          wsId: "ws_north",
          route: {
            module: "approvals",
            recordType: "approval",
            recordId: approvalId,
          },
        },
        {
          wsId: "ws_north",
          route: {
            module: "approvals",
            recordType: "view",
            recordId: "policy",
          },
        },
      ]);
    } finally {
      legacyStore._disposeTimers();
    }

    // 8. ApprovalsInlineView renders Approval policy link, Open in App primary on externalSend, and Open in App on standard approvals
    const approvalsHtml = renderToStaticMarkup(
      createElement(ApprovalsInlineView, {
        workspaceName: "Northstar Studio",
        approvals: [
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            approval: {
              id: "apr_ext_1",
              agentId: "personal-ai:tok_1",
              runId: null,
              action: "broadcasts.campaign.schedule",
              riskTier: "external_effect",
              input: {},
              reason: "External send",
              status: "pending",
              version: 1,
              requestedAt: "2026-12-18T00:00:00.000Z",
              resolvedBy: null,
              resolvedAt: null,
              resolutionNote: null,
              executionReceiptKey: null,
              externalSend: true,
            },
          },
          {
            workspaceId: "ws_north",
            workspaceName: "Northstar Studio",
            approval: {
              id: "apr_std_1",
              agentId: "agent_1",
              runId: null,
              action: "crm.deal.update",
              riskTier: "internal_write",
              input: {},
              reason: "Update deal",
              status: "pending",
              version: 1,
              requestedAt: "2026-12-18T00:00:00.000Z",
              resolvedBy: null,
              resolvedAt: null,
              resolutionNote: null,
              executionReceiptKey: null,
              externalSend: false,
            },
          },
        ],
        subNavIndex: 0,
        operationsByKey: {},
        onResolve: () => {},
        onOpenInApp: () => {},
        onOpenPolicy: () => {},
        onRefresh: () => {},
      }),
    );
    assert.match(approvalsHtml, />Approval policy</);
    assert.match(approvalsHtml, /Direct human confirmation required/);
    assert.match(approvalsHtml, /class="btn p"[^>]*>Open in App</);
    assert.match(approvalsHtml, />Approve</);

    // 9. AppViewport renders handoff fallback card when inlineViewError or !inTauri for approvals deep link
    const viewportFallbackHtml = renderToStaticMarkup(
      createElement(AppViewport, {
        inTauri: false,
        activeWorkspaceId: "ws_north",
        localStatus: null,
        localStartBusy: false,
        oauthFlow: null,
        activeAppRoute: {
          module: "approvals",
          recordType: "approval",
          recordId: approvalId,
        },
        workspaceName: "Northstar Studio",
        workspaceBaseUrl: "https://workspace.example.com",
        onBoundsChange: () => {},
        onLaunchOAuth: () => {},
        onCancelOAuth: () => {},
        onPasteTokenManually: () => {},
        onStartLocal: () => {},
        onOpenExternalUrl: () => {},
        onBackToApprovals: () => {},
      }),
    );
    assert.match(viewportFallbackHtml, /Resolve Approval in Workspace App/);
    assert.match(viewportFallbackHtml, new RegExp(`/approvals\\?id=${approvalId}`));
    assert.match(viewportFallbackHtml, />Open in browser</);
    assert.match(viewportFallbackHtml, />Back to Approvals</);
  });
});
