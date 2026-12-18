import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
import { createCockpitStore, type CockpitTransport } from "./cockpitStore.ts";
import type {
  LocalModeStatus,
  QueuedInput,
  ThreadEvent,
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
});
