import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http, { type Server } from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SemanticMcpGateway } from "../../sidecar/gateway/semantic-gateway.ts";
import { FakeDriver } from "../../sidecar/providers/fake-driver.ts";
import { ProviderRegistry } from "../../sidecar/providers/registry.ts";
import { SessionPool } from "../../sidecar/providers/session-pool.ts";
import type {
  DriverCapabilities as SidecarDriverCapabilities,
  DriverHealth as SidecarDriverHealth,
  DriverSessionEvent,
  DriverTurnInput,
  ProviderDiscoveryResult,
  ProviderDriver,
  ProviderSessionHandle,
  StartDriverSessionParams,
} from "../../sidecar/providers/types.ts";
import { ThreadStore } from "../../sidecar/store/thread-store.ts";
import { ThreadHost } from "../../sidecar/thread-host.ts";
import { WorkspaceConnectionRegistry } from "../../sidecar/workspace-connection.ts";
import {
  ApprovalsInlineView,
  computeInlineWebviewSyncInput,
} from "../App.tsx";
import {
  AppViewport,
  buildWorkspaceExternalUrl,
  buildWorkspaceWebPath,
} from "../components/AppViewport.tsx";
import { SettingsView } from "../components/SettingsView.tsx";
import { ContextRail } from "../components/ContextRail.tsx";
import {
  type TauriChannelHandle,
  type ThreadRpcOptions,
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
  hasThreadChangesPanel,
  type WorkspaceRepositoryWithCheckout,
} from "../types.ts";
import {
  type CockpitState,
  type CockpitTransport,
  createCockpitStore,
  deriveAutomationCommandSpecs,
  getTotalAttentionCount,
  isAttentionThread,
  isHumanOnlyApprovalError,
  requiresDirectHumanConfirmation,
  selectInitialActiveWorkspaceId,
} from "./cockpitStore.ts";
import type {
  LocalModeStatus,
  ProviderUsageResult,
  QueuedInput,
  SendTurnResult,
  ThreadEvent,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadStreamEvent,
  ThreadSubscribeResult,
  ThreadSummary,
  ThreadTurn,
  WorkspaceConnection,
  WorkspaceStreamEvent,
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

function makeTurn(overrides: Partial<ThreadTurn> = {}): ThreadTurn {
  return {
    id: overrides.id ?? "turn_1",
    threadId: overrides.threadId ?? "th_1",
    providerSessionId: null,
    turnSeq: overrides.turnSeq ?? 1,
    status: overrides.status ?? "completed",
    principalKind: "human",
    triggerKind: "user_message",
    errorCode: null,
    errorMessage: null,
    rateLimitResetAt: null,
    startedAt: "2026-12-18T00:00:00.000Z",
    finishedAt: "2026-12-18T00:00:01.000Z",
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
        eventSeq: 1,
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
    toolCalls: [],
    providerSessions: [],
    lastSeq,
    hasMoreMessages: false,
    oldestMessageSeq: 1,
  };
}

function makeSubscribeResult(
  snapshot: ThreadSnapshot,
  overrides: Partial<ThreadSubscribeResult> = {},
): ThreadSubscribeResult {
  const events = overrides.events ?? [];
  const lastEventSeq =
    events.length > 0 ? events[events.length - 1]!.seq : snapshot.lastSeq;
  return {
    subscriptionId: overrides.subscriptionId ?? `sub_${snapshot.thread.id}`,
    epoch: overrides.epoch ?? 1,
    snapshot,
    events,
    hasMoreEvents: overrides.hasMoreEvents ?? false,
    nextAfterSeq: overrides.nextAfterSeq ?? lastEventSeq,
    gapDetected: overrides.gapDetected ?? false,
  };
}

function makeMockTransport(
  onRpc: (
    method: string,
    params: Record<string, unknown>,
    onEvent?: (ev: unknown) => void,
    options?: ThreadRpcOptions,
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
    threadRpc: (method, params = {}, onEvent, options) =>
      onRpc(
        method,
        params,
        onEvent as ((ev: unknown) => void) | undefined,
        options,
      ) as Promise<never>,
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
        subscriptionId: "sub_stream",
        payload: {
          threadId: "th_stream",
          turnId: "turn_2",
          messageId: "msg_stream_2",
          blockId: "blk_ans_1",
          blockKind: "answer",
          delta: "Hello ",
        },
      });
      store._injectStreamEventForTest({
        type: "stream_delta",
        threadId: "th_stream",
        subscriptionId: "sub_stream",
        payload: {
          threadId: "th_stream",
          turnId: "turn_2",
          messageId: "msg_stream_2",
          blockId: "blk_ans_1",
          blockKind: "answer",
          delta: "world!",
        },
      });

      // Not flushed synchronously on every token.
      assert.equal(notifications, 0);
      assert.equal(store.getSnapshot().streamingDeltaByThread["th_stream"] ?? null, null);

      await new Promise((resolve) => setTimeout(resolve, 185));

      assert.equal(notifications, 1);
      assert.equal(
        store.getSnapshot().streamingDeltaByThread["th_stream"]?.answerText,
        "Hello world!",
      );

      // Final turn completion event settles the message and clears streamingDeltaByThread.
      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_stream",
        subscriptionId: "sub_stream",
        payload: {
          threadId: "th_stream",
          seq: 2,
          eventId: "ev_2",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_completed",
          payload: {
            turnId: "turn_2",
            turn: makeTurn({ id: "turn_2", threadId: "th_stream", turnSeq: 2 }),
            message: {
              id: "msg_stream_2",
              threadId: "th_stream",
              turnId: "turn_2",
              role: "assistant",
              content: { text: "Hello world!" },
              attachments: [],
              blobPath: null,
              seq: 2,
              eventSeq: 2,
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
            return makeSubscribeResult(initialSnapshot, {
              subscriptionId: "sub_1",
            });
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
              turnId: "turn_2",
              turn: makeTurn({ id: "turn_2", threadId: "th_inc", turnSeq: 2 }),
              message: {
                id: "msg_th_inc_2",
                threadId: "th_inc",
                turnId: "turn_2",
                role: "assistant",
                content: { text: "Incremental update" },
                attachments: [],
                blobPath: null,
                seq: 2,
                eventSeq: 2,
                finalized: true,
                createdAt: "2026-12-18T00:00:02.000Z",
                updatedAt: "2026-12-18T00:00:02.000Z",
              },
            },
            createdAt: "2026-12-18T00:00:02.000Z",
          };
          return makeSubscribeResult(
            { ...initialSnapshot, messages: [], lastSeq: 2 },
            {
              subscriptionId: "sub_2",
              epoch: 2,
              events: [incrementalEvent],
              nextAfterSeq: 2,
            },
          );
        }
        return {};
      }),
    );

    try {
      await store.subscribeThread("th_inc");
      assert.equal(store.getSnapshot().messagesByThread["th_inc"]?.length, 1);

      await store.subscribeThread("th_inc");
      const subscribeCalls = rpcCalls.filter((c) => c.method === "thread.subscribe");
      assert.deepEqual(subscribeCalls[1], {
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
          return {
            threadId: String(params["threadId"]),
            turnId: null,
            acceptedSeq: seq,
            queued: true,
            queuedInput: qi,
            queuedInputId: qi.id,
          } satisfies SendTurnResult;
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
          return makeSubscribeResult(makeSnapshot(t, 1), {
            subscriptionId: `sub_${subscribeCalls}`,
            epoch: subscribeCalls,
          });
        }
        if (method === "workspace.subscribe") {
          return {
            subscriptionId: `wsub_${String(params["workspaceConnectionId"])}`,
            epoch: 1,
            threads:
              params["workspaceConnectionId"] === "local"
                ? [localThread]
                : [northThread],
          };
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

      // channel_gap immediately resubscribes cleanly
      const beforeGap = subscribeCalls;
      store._injectStreamEventForTest({
        type: "subscription_reset",
        reason: "channel_gap",
        threadId: "th_l1",
        subscriptionId: "sub_old",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(subscribeCalls, beforeGap + 1);

      // sidecar_restarted waits for `ready` (initialize) before resubscribing
      const beforeRestart = subscribeCalls;
      store._injectStreamEventForTest({
        type: "subscription_reset",
        reason: "sidecar_restarted",
        generation: 2,
        threadId: "th_l1",
        subscriptionId: "sub_old",
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(subscribeCalls, beforeRestart);
      assert.equal(store.getSnapshot().channelSubByThread["th_l1"], null);

      await store.initialize();
      assert.equal(subscribeCalls, beforeRestart + 1);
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
          subscriptionId: "sub_1",
          payload: {
            threadId: "th_1",
            turnId: "t1",
            messageId: "m1",
            blockId: "blk_1",
            blockKind: "answer",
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
          subscriptionId: "sub_1",
          payload: {
            threadId: "th_1",
            turnId: "t1",
            messageId: "m1",
            blockId: "blk_1",
            blockKind: "answer",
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
            actorKind: "user",
            agentId: null,
            runId: null,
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
        subscriptionId: "sub_p2",
        payload: {
          threadId: "th_p2",
          seq: 2,
          eventId: "ev_rl_2",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_failed",
          payload: {
            turnId: "turn_2",
            errorCode: "RATE_LIMITED",
            errorMessage: "Too many requests",
            rateLimitResetAt: "2026-12-18T08:00:00.000Z",
            turn: makeTurn({
              id: "turn_2",
              threadId: "th_p2",
              turnSeq: 2,
              status: "failed",
              errorCode: "RATE_LIMITED",
              errorMessage: "Too many requests",
              rateLimitResetAt: "2026-12-18T08:00:00.000Z",
            }),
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
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
      },
    });
    const codeWithoutRepo = makeThread({
      id: "th_cno",
      environmentKind: "granted-folder",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
      },
    });
    const folderWriteThread = makeThread({
      id: "th_fw",
      environmentKind: "granted-folder",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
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
          return makeSubscribeResult(
            makeSnapshot(
              makeThread({ id: tid, workspaceConnectionId: "ws_north" }),
              1,
            ),
            { subscriptionId: `sub_${tid}` },
          );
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
    let mockConnections: Array<{
      id: string;
      kind: "paired" | "local";
      name: string;
      baseUrl: string;
      installationId: string;
      memberId: string;
      memberRole: "owner" | "editor" | "viewer";
      generation: number;
      status: "connected" | "offline" | "auth_required" | "revoked";
    }> = [
      {
        id: "ws_north",
        kind: "paired",
        name: "North",
        baseUrl: "https://north.test",
        installationId: "inst_north",
        memberId: "mem_1",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
    ];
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
        if (method === "connection.list") return { connections: [...mockConnections] };
        if (method === "provider.list") {
          return {
            providers: [],
            overrides: { codex: "/opt/custom/codex" },
          };
        }
        if (method === "thread.list") return { threads: [] };
        if (method === "deviceGrant.evaluate") {
          return {
            evaluations: {
              sched_1: {
                scheduleId: "sched_1",
                authorized: true,
                failClosedReason: null,
                boundEnvironmentId: "builtin:workspace-only",
                matchedGrantIds: ["grant_1"],
              },
            },
          };
        }
        return {};
      }),
    );

    try {
      await store.refreshConnections();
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
      assert.deepEqual(
        rpcCalls.find((c) => c.method === "deviceGrant.list")?.params,
        { workspaceId: "ws_north", memberId: "mem_1" },
      );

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

      // Disconnected or missing memberId skips deviceGrant.list and clears grants + auth cache
      await store.evaluateAutomationGrants("ws_north", [
        { id: "sched_1", mode: "agent", version: 1, scriptConfig: { commandId: "claude" } } as never,
      ]);
      assert.equal(store.getSnapshot().automationAuthByScheduleId["sched_1"]?.authorized, true);
      mockConnections = [
        {
          ...mockConnections[0]!,
          status: "offline",
          memberId: "",
        },
      ];
      await store.refreshConnections();
      const grantListCountBefore = rpcCalls.filter((c) => c.method === "deviceGrant.list").length;
      await store.refreshDeviceGrants("ws_north");
      assert.equal(
        rpcCalls.filter((c) => c.method === "deviceGrant.list").length,
        grantListCountBefore,
      );
      assert.equal(store.getSnapshot().deviceGrants.length, 0);
      assert.deepEqual(store.getSnapshot().automationAuthByScheduleId, {});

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
          return makeSubscribeResult(
            tid === "th_1" ? makeSnapshot(th1, 2) : makeSnapshot(th2, 5),
            { subscriptionId: `sub_${tid}` },
          );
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
        subscriptionId: "sub_2",
        payload: {
          threadId: "th_2",
          seq: 6,
          eventId: "ev_bg_6",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "turn_completed",
          payload: {
            turnId: "turn_2",
            turn: makeTurn({ id: "turn_2", threadId: "th_2", turnSeq: 2 }),
          },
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
        if (method === "thread.createAndSend") {
          const created = makeThread({
            id: "th_lazy",
            workspaceConnectionId: String(params["workspaceConnectionId"]),
            title: String(params["title"] ?? "New thread"),
          });
          const snap = makeSnapshot(created, 1);
          return {
            thread: created,
            snapshot: snap,
            turn: snap.turns[0]!,
            userMessage: snap.messages[0]!,
            queued: false,
            idempotentHit: false,
          };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          const base = tid === "th_hit" ? hitThread : makeThread({ id: tid });
          return makeSubscribeResult(makeSnapshot(base, 1), {
            subscriptionId: `sub_${tid}`,
          });
        }
        if (method === "draft.attachment.save") {
          return {
            draftId: String(params["draftId"]),
            attachment: {
              id: "att_1",
              name: String(params["name"]),
              mimeType: String(params["mimeType"]),
              byteLen: 12,
              path: "/tmp/scratch/att_1.txt",
            },
          };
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

      // Stage 2 lazy draft staging: staging on null thread stays in draft storage (0 thread.create calls) until createAndSend.
      const staged = await store.stageAttachment({
        threadId: null,
        workspaceConnectionId: "ws_other",
        name: "notes.md",
        mimeType: "",
        byteLen: 12,
        dataBase64: "SGVsbG8=",
      });
      assert.equal(staged.threadId, "__draft__:ws_other");
      assert.equal(
        store.getSnapshot().draftComposerByWorkspace["ws_other"]?.attachments
          .length,
        1,
      );
      assert.equal(
        rpcCalls.filter((c) => c.method === "thread.create").length,
        0,
      );

      await store.createAndSend({
        workspaceConnectionId: "ws_other",
        text: "Summarize notes",
        attachments: [staged.attachment],
      });
      assert.equal(
        store.getSnapshot().draftComposerByWorkspace["ws_other"],
        undefined,
      );
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        "th_lazy",
      );

      // Keep-awake active-turns state.
      store.setActiveTurns({ activeTurnsCount: 2, keepAwakeActive: true });
      assert.equal(store.getSnapshot().activeTurnsCount, 2);
      assert.equal(store.getSnapshot().keepAwakeActive, true);

      // allowed_warning must NEVER set errorCode = RATE_LIMITED.
      store._injectStreamEventForTest({
        type: "thread_event",
        threadId: "th_lazy",
        subscriptionId: "sub_lazy",
        payload: {
          threadId: "th_lazy",
          seq: 2,
          eventId: "ev_rl_warn",
          turnId: "turn_2",
          providerSessionId: null,
          kind: "rate_limit_updated",
          payload: {
            providerId: "claude",
            status: "allowed_warning",
            rateLimitResetAt: "2026-12-18T05:00:00.000Z",
            utilization: 0.86,
            limitLabel: "five_hour",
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

  it("stages multiple files on a draft composer into draft.attachment.save with zero thread.create calls and flushes departing draft/scroll on jumpToSearchHit", async () => {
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
        if (method === "thread.createAndSend") {
          const created = makeThread({
            id: "th_single_lazy",
            workspaceConnectionId: String(params["workspaceConnectionId"]),
            providerId: String(params["providerId"] ?? "codex"),
          });
          const snap = makeSnapshot(created, 1);
          return {
            thread: created,
            snapshot: snap,
            turn: snap.turns[0]!,
            userMessage: snap.messages[0]!,
            queued: false,
            idempotentHit: false,
          };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          const base =
            tid === "th_depart"
              ? departingThread
              : tid === "th_dest"
                ? hitThread
                : makeThread({ id: tid });
          return makeSubscribeResult(makeSnapshot(base, 1), {
            subscriptionId: `sub_${tid}`,
          });
        }
        if (method === "draft.attachment.save") {
          attCounter += 1;
          return {
            draftId: String(params["draftId"]),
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
      // 1. Multi-file draft-composer staging: stage 3 files into one lazy draft with 0 thread.create calls, then createAndSend.
      const files = [
        { name: "a.txt", mimeType: "text/plain", byteLen: 8, dataBase64: "QQ==" },
        { name: "b.md", mimeType: "text/markdown", byteLen: 8, dataBase64: "Qg==" },
        { name: "c.json", mimeType: "application/json", byteLen: 8, dataBase64: "e30=" },
      ];
      for (const f of files) {
        const res = await store.stageAttachment({
          threadId: null,
          workspaceConnectionId: "ws_north",
          providerId: "claude",
          ...f,
        });
        assert.equal(res.threadId, "__draft__:ws_north");
      }

      assert.equal(
        rpcCalls.filter((c) => c.method === "thread.create").length,
        0,
      );
      const draftSaveCalls = rpcCalls.filter(
        (c) => c.method === "draft.attachment.save",
      );
      assert.equal(draftSaveCalls.length, 3);
      assert.equal(
        new Set(draftSaveCalls.map((c) => String(c.params["draftId"]))).size,
        1,
      );
      assert.equal(
        store.getSnapshot().draftComposerByWorkspace["ws_north"]?.attachments
          .length,
        3,
      );

      await store.createAndSend({
        workspaceConnectionId: "ws_north",
        text: "Process all three",
        providerId: "claude",
      });
      const createAndSendCalls = rpcCalls.filter(
        (c) => c.method === "thread.createAndSend",
      );
      assert.equal(createAndSendCalls.length, 1);
      assert.equal(createAndSendCalls[0]?.params["providerId"], "claude");
      assert.equal(
        (createAndSendCalls[0]?.params["attachments"] as unknown[])?.length,
        3,
      );
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_north"],
        "th_single_lazy",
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
            return makeSubscribeResult(makeSnapshot(thPre, 1), {
              subscriptionId: "sub_pre",
            });
          }
          if (method === "thread.sendTurn") {
            return {
              threadId: String(params["threadId"]),
              turnId: "turn_s1",
              acceptedSeq: 2,
              queued: false,
              ...(typeof params["clientRequestId"] === "string"
                ? { clientRequestId: params["clientRequestId"] }
                : {}),
            } satisfies SendTurnResult;
          }
          if (method === "thread.enqueueFollowUp") {
            const qi: QueuedInput = {
              id: "qi_s1",
              threadId: String(params["threadId"]),
              position: 0,
              text: String(params["text"]),
              attachments: [],
              modelOverride: null,
              status: "queued",
              createdAt: "2026-12-18T00:00:00.000Z",
              updatedAt: "2026-12-18T00:00:00.000Z",
            };
            return {
              threadId: String(params["threadId"]),
              turnId: null,
              acceptedSeq: 3,
              queued: true,
              queuedInput: qi,
              queuedInputId: qi.id,
              ...(typeof params["clientRequestId"] === "string"
                ? { clientRequestId: params["clientRequestId"] }
                : {}),
            } satisfies SendTurnResult;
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
        threadId: "th_draft_race",
        turnId: "turn_r1",
        acceptedSeq: 2,
        queued: false,
      } satisfies SendTurnResult);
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
        threadId: "th_draft_race",
        turnId: null,
        acceptedSeq: 3,
        queued: true,
        queuedInputId: "qi_r1",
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
      } satisfies SendTurnResult);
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
            return makeSubscribeResult(makeSnapshot(base, 1), {
              subscriptionId: `sub_${tid}`,
            });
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

      // 5. Tray actions switch views / enter lazy draft mode (0 thread.create calls) & prefs save updates state.
      await store.handleTrayAction({ action: "approvals" });
      assert.equal(store.getSnapshot().activeInlineView, "approvals");
      await store.handleTrayAction({ action: "new_thread" });
      assert.equal(store.getSnapshot().activeInlineView, "threads");
      assert.equal(
        store.getSnapshot().composeModeByWorkspace["ws_other"],
        "draft",
      );
      assert.equal(
        store.getSnapshot().activeThreadIdByWorkspace["ws_other"],
        null,
      );
      assert.ok(store.getSnapshot().draftComposerByWorkspace["ws_other"]);
      assert.equal(
        rpcCalls.filter((c) => c.method === "thread.create").length,
        0,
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
            return makeSubscribeResult(makeSnapshot(slowCloudThread, 1), {
              subscriptionId: `sub_${tid}`,
            });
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
            return makeSubscribeResult(makeSnapshot(localHitThread, 1), {
              subscriptionId: "sub_local_hit",
            });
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

  it("Phase 5 / ADR 0101 §5: hasCodePanelCapability allows git-worktree and git-backed granted-folder across folder-read, folder-write, and code-execution while excluding workspace-only and non-git folders", () => {
    const base = makeThread();
    assert.equal(hasCodePanelCapability(base), false);

    const folderRead = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "folder-read" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderRead), true);

    const folderWrite = makeThread({
      executionPolicy: { ...base.executionPolicy, capabilityProfile: "folder-write" },
      environmentKind: "granted-folder",
      environmentConfig: { folderPath: "/repo", isGitRepo: true },
    });
    assert.equal(hasCodePanelCapability(folderWrite), true);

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
        return makeSubscribeResult(makeSnapshot(currentThread), {
          subscriptionId: "sub_1",
        });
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
        return {
          threadId: String(params["threadId"]),
          turnId: "turn_1",
          acceptedSeq: 1,
          queued: false,
        } satisfies SendTurnResult;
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

  it("navigates the native workspace to Team after a resumed import, even if local status refreshed", async () => {
    const ws: WorkspaceSummary = {
      id: "ws_remote", name: "Imported", baseUrl: "https://work.example.org",
      hasToken: true, connected: true, lastSyncAt: null, lastError: null,
    };
    for (const manual of [false, true]) {
      let paired = false;
      const transport = makeMockTransport(async (method) =>
        method === "connection.list" ? { connections: [] } : { threads: [] });
      const store = createCockpitStore({
        ...transport,
        listWorkspaces: async () => paired ? [ws] : [],
        getLocalModeStatus: async () => ({
          ...await transport.getLocalModeStatus(),
          pendingCloudPairing: paired ? null : {
            workspaceId: "original", workspaceUrl: ws.baseUrl, organizationId: "org",
            pairingRequired: true, ok: true,
          },
        }),
        startOAuthPairing: async () => ({ flowId: "move", baseUrl: ws.baseUrl }),
        pairWorkspace: async () => { paired = true; return ws; },
      });
      try {
        await store.refreshConnections();
        if (manual) {
          await store.pairWorkspace({ baseUrl: ws.baseUrl, name: ws.name, token: "example" });
        } else {
          store.beginOAuthPairing(ws.baseUrl);
          await store.launchOAuthPairing();
          await store.applyOAuthPairingState({ status: "exchanging", baseUrl: ws.baseUrl, flowId: "move" });
          paired = true;
          await store.refreshConnections();
          await store.applyOAuthPairingState({
            status: "completed", baseUrl: ws.baseUrl, flowId: "move", workspace: ws,
          });
        }
        assert.equal(store.getSnapshot().activeWorkspaceId, ws.id);
        assert.deepEqual(store.getSnapshot().pendingAppRoute, { workspaceId: ws.id, route: { module: "team" } });
      } finally {
        store._disposeTimers();
      }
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

const stage1TempDirs: string[] = [];

function makeTempDirForStage1(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  stage1TempDirs.push(dir);
  return dir;
}

async function waitUntilStage1(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(() => {
  while (stage1TempDirs.length > 0) {
    const dir = stage1TempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function startMockGatewayUpstream(options: {
  readonly memberId?: string;
  readonly onToolCall: (
    name: string,
    args: Record<string, unknown>,
    res: http.ServerResponse,
    rpcId: unknown,
  ) => void | Promise<void>;
}) {
  const sockets = new Set<Socket>();
  const memberId = options.memberId ?? "mem_gw_1";
  const token = "oe_user_stage1_gw";

  const allTools = [
    {
      name: "crm_deal_update",
      description: "Update CRM deal",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "crm.deal.update",
          riskTier: "internal_write",
          mutation: true,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "crm_deal_search",
      description: "Search CRM deals",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "crm.deal.search",
          riskTier: "read",
          mutation: false,
          destructive: false,
          external: false,
        },
      },
    },
    {
      name: "crm_email_send",
      description: "Send external email",
      inputSchema: { type: "object", properties: {} },
      _meta: {
        "owneverything/action": {
          canonicalName: "crm.email.send",
          riskTier: "external_effect",
          mutation: true,
          destructive: false,
          external: true,
        },
      },
    },
  ];

  const server: Server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
    }
    const bodyText = Buffer.concat(chunks).toString("utf8");
    if (String(req.headers.authorization ?? "") !== `Bearer ${token}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    if (req.method === "POST" && req.url === "/api/actions") {
      const body = JSON.parse(bodyText) as { action: string };
      if (body.action === "workspace.member.list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: [{ id: memberId, name: "Stage 1 User", role: "owner" }],
          }),
        );
        return;
      }
    }

    if (req.method === "POST" && req.url?.startsWith("/api/mcp")) {
      const u = new URL(req.url, "http://127.0.0.1");
      const toolsMode = u.searchParams.get("tools");
      const rpc = JSON.parse(bodyText) as {
        id: unknown;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: toolsMode === "all" ? allTools : allTools,
              _meta: { "owneverything/catalogVersion": "v1" },
            },
          }),
        );
        return;
      }
      if (rpc.method === "tools/call") {
        const toolName = rpc.params?.name ?? "";
        const args = rpc.params?.arguments ?? {};
        await options.onToolCall(toolName, args, res, rpc.id);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.on("connection", (sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    token,
    memberId,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface ThreadChannelListener {
  readonly subscriptionId: string;
  readonly onEvent: (ev: ThreadStreamEvent) => void;
  disposed: boolean;
}

interface WorkspaceChannelListener {
  readonly subscriptionId: string;
  readonly onEvent: (ev: WorkspaceStreamEvent) => void;
  disposed: boolean;
}

async function createSidecarHarness(options: {
  readonly drivers?: readonly ProviderDriver[];
  readonly appDataDir?: string;
  readonly grantedFolders?: readonly string[];
  readonly workspaceId?: string;
  readonly workspaceBaseUrl?: string;
  readonly workspaceToken?: string;
  readonly withGateway?: boolean;
  readonly beforeSubscribeResolve?: (params: {
    readonly threadId: string;
    readonly result: ThreadSubscribeResult;
    readonly pushThreadEvent: (ev: ThreadEvent) => void;
  }) => Promise<void> | void;
  readonly beforeGetEventsResolve?: (params: {
    readonly threadId: string;
    readonly afterSeq: number;
    readonly result: Awaited<ReturnType<ThreadHost["getEvents"]>>;
    readonly pushThreadEvent: (ev: ThreadEvent) => void;
    readonly pushSubscriptionReset: (
      threadId: string,
      reason: "channel_gap" | "principal_revoked" | "sidecar_restarted",
    ) => void;
  }) => Promise<void> | void;
  readonly beforeSendTurnResolve?: (params: {
    readonly threadId: string;
    readonly request: Parameters<ThreadHost["sendTurn"]>[0];
    readonly result: SendTurnResult;
  }) => Promise<void> | void;
  readonly beforeCreateAndSendResolve?: (params: {
    readonly request: Parameters<ThreadHost["createAndSend"]>[0];
    readonly result: Awaited<ReturnType<ThreadHost["createAndSend"]>>;
  }) => Promise<void> | void;
  readonly onThreadRpc?: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<void> | void;
  readonly providerRegistry?: ProviderRegistry;
} = {}) {
  const appDataDir = options.appDataDir ?? makeTempDirForStage1("oe-m4-harness-");
  const store = await ThreadStore.open({
    dbPath: path.join(appDataDir, "threads.db"),
    blobsDir: path.join(appDataDir, "blobs"),
  });
  const wsId = options.workspaceId ?? "ws_stage1";
  const mockRegistryFetch: typeof fetch | undefined =
    options.workspaceBaseUrl && options.workspaceToken
      ? undefined
      : async () =>
          new Response(
            JSON.stringify({
              result: {
                id: "mem_stage1",
                role: "owner",
                tokenId: "tok_stage1",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
  const connectionRegistry = new WorkspaceConnectionRegistry({
    store,
    ...(mockRegistryFetch ? { fetchFn: mockRegistryFetch } : {}),
  });
  const sessionPool = new SessionPool();

  const threadChannels = new Map<string, Set<ThreadChannelListener>>();
  const wsChannels = new Map<string, Set<WorkspaceChannelListener>>();
  const disposedHandleIds: string[] = [];
  const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
  let handleCounter = 0;

  const pushThreadEventToChannels = (ev: ThreadEvent) => {
    const subs = threadChannels.get(ev.threadId);
    if (!subs) return;
    for (const sub of subs) {
      if (sub.disposed) continue;
      sub.onEvent({
        type: "thread_event",
        threadId: ev.threadId,
        subscriptionId: sub.subscriptionId,
        payload: ev,
      });
    }
  };

  const pushWorkspaceEventToChannels = (ev: WorkspaceStreamEvent) => {
    const subs = wsChannels.get(ev.workspaceConnectionId);
    if (!subs) return;
    for (const sub of subs) {
      if (sub.disposed) continue;
      sub.onEvent({
        ...ev,
        subscriptionId: sub.subscriptionId,
      });
    }
  };

  const pushStreamDeltaToChannels = (payload: {
    readonly threadId: string;
    readonly turnId: string;
    readonly messageId: string;
    readonly blockId: string;
    readonly blockKind: "reasoning" | "answer";
    readonly delta: string;
  }) => {
    const subs = threadChannels.get(payload.threadId);
    if (!subs) return;
    for (const sub of subs) {
      if (sub.disposed) continue;
      sub.onEvent({
        type: "stream_delta",
        threadId: payload.threadId,
        subscriptionId: sub.subscriptionId,
        payload,
      });
    }
  };

  let gateway: SemanticMcpGateway | undefined;
  if (options.withGateway) {
    gateway = new SemanticMcpGateway({
      registry: connectionRegistry,
      store,
      hooks: {
        onThreadEvent: (ev) => pushThreadEventToChannels(ev),
      },
    });
    await gateway.start();
  }

  if (options.workspaceBaseUrl && options.workspaceToken) {
    await connectionRegistry.syncPairedWorkspaces([
      {
        id: wsId,
        name: "Stage 1 Workspace",
        baseUrl: options.workspaceBaseUrl,
        token: options.workspaceToken,
      },
    ]);
  } else {
    await connectionRegistry.syncPairedWorkspaces([
      {
        id: wsId,
        name: "Stage 1 Workspace",
        baseUrl: "https://stage1.example",
        token: "oe_user_stage1_test",
      },
    ]);
  }

  const providerRegistry = options.providerRegistry;
  let providerOverrides: Record<string, string> = {};
  const host = new ThreadHost({
    store,
    appDataDir,
    streamFlushMs: 30,
    drivers:
      options.drivers ??
      (providerRegistry
        ? providerRegistry.listDrivers()
        : [new FakeDriver({ chunkDelayMs: 10 })]),
    ...(options.grantedFolders ? { grantedFolders: options.grantedFolders } : {}),
    connectionRegistry,
    ...(gateway ? { gateway } : {}),
    sessionPool,
    clampCallerPolicy: true,
    hooks: {
      onStreamDelta: (payload) => pushStreamDeltaToChannels(payload),
      onThreadEvent: (ev) => pushThreadEventToChannels(ev),
      onWorkspaceThreadUpdated: (workspaceConnectionId, thread) => {
        const subs = wsChannels.get(workspaceConnectionId);
        if (!subs) return;
        for (const sub of subs) {
          if (sub.disposed) continue;
          sub.onEvent({
            type: "workspace_thread_updated",
            workspaceConnectionId,
            subscriptionId: sub.subscriptionId,
            thread,
          });
        }
      },
      onWorkspaceThreadRemoved: (workspaceConnectionId, threadId) => {
        const subs = wsChannels.get(workspaceConnectionId);
        if (!subs) return;
        for (const sub of subs) {
          if (sub.disposed) continue;
          sub.onEvent({
            type: "workspace_thread_removed",
            workspaceConnectionId,
            subscriptionId: sub.subscriptionId,
            threadId,
          });
        }
      },
      onThreadSubscriptionsRevoked: (threadIds, workspaceConnectionId) => {
        for (const tid of threadIds) {
          const subs = threadChannels.get(tid);
          if (!subs) continue;
          for (const sub of Array.from(subs)) {
            if (!sub.disposed) {
              sub.onEvent({
                type: "subscription_reset",
                threadId: tid,
                subscriptionId: sub.subscriptionId,
                reason: "principal_revoked",
              });
              sub.disposed = true;
            }
          }
          threadChannels.delete(tid);
        }
        if (workspaceConnectionId) {
          const wsubs = wsChannels.get(workspaceConnectionId);
          if (wsubs) {
            for (const sub of Array.from(wsubs)) {
              if (!sub.disposed) {
                sub.onEvent({
                  type: "subscription_reset",
                  workspaceConnectionId,
                  subscriptionId: sub.subscriptionId,
                  reason: "principal_revoked",
                });
                sub.disposed = true;
              }
            }
            wsChannels.delete(workspaceConnectionId);
          }
        }
      },
    },
  });

  const makeTransport = (): CockpitTransport =>
    makeMockTransport(
      async (method, params, onEvent, rpcOptions) => {
        rpcLog.push({ method, params });
        if (options.onThreadRpc) {
          await options.onThreadRpc(method, params);
        }
        switch (method) {
          case "connection.list":
          case "connection.refresh":
            return { connections: connectionRegistry.listConnections() };
          case "provider.list":
            return {
              providers: providerRegistry
                ? providerRegistry.listCapabilities()
                : host.listDrivers(),
            };
          case "provider.listModels":
            if (providerRegistry) {
              return providerRegistry.discoverModels(
                process.env["PATH"] ?? "",
                providerOverrides,
                {
                  ...(typeof params["providerId"] === "string"
                    ? { providerId: params["providerId"] }
                    : {}),
                  ...(params["forceRefresh"] !== undefined
                    ? { forceRefresh: Boolean(params["forceRefresh"]) }
                    : {}),
                },
              );
            }
            return { catalogs: {}, providers: host.listDrivers() };
          case "provider.probe":
            if (providerRegistry) {
              const probes = await providerRegistry.probeAll(
                process.env["PATH"] ?? "",
                providerOverrides,
              );
              return {
                probes,
                providers: providerRegistry.listCapabilities(),
                overrides: { ...providerOverrides },
                catalogs: providerRegistry.getCachedCatalogsSync(),
              };
            }
            return { probes: {}, providers: [] };
          case "deviceGrant.list":
            return { grants: [] };
          case "workspace.enabledApps":
            return { workspaceId: params["workspaceId"], enabledApps: null, customModules: [] };
          case "workspace.subscribe": {
            const targetWs = String(params["workspaceConnectionId"]);
            const res = await host.subscribeWorkspace({
              workspaceConnectionId: targetWs,
            });
            if (onEvent) {
              const entry: WorkspaceChannelListener = {
                subscriptionId: res.subscriptionId,
                onEvent: onEvent as (ev: WorkspaceStreamEvent) => void,
                disposed: false,
              };
              let set = wsChannels.get(targetWs);
              if (!set) {
                set = new Set();
                wsChannels.set(targetWs, set);
              }
              set.add(entry);
              const hid = ++handleCounter;
              const handle: TauriChannelHandle = {
                id: hid,
                serialize: () => `__CHANNEL__:${hid}`,
                dispose: () => {
                  entry.disposed = true;
                  set?.delete(entry);
                  disposedHandleIds.push(res.subscriptionId);
                },
              };
              rpcOptions?.onChannel?.(handle);
            }
            return res;
          }
          case "workspace.unsubscribe":
            return host.unsubscribeWorkspace(
              params as { workspaceConnectionId: string; subscriptionId?: string },
            );
          case "thread.list":
            return {
              threads: await host.listThreads(
                params as { workspaceConnectionId?: string },
              ),
            };
          case "thread.create":
            return host.createThread(
              params as Parameters<ThreadHost["createThread"]>[0],
            );
          case "thread.createAndSend": {
            const req = params as unknown as Parameters<
              ThreadHost["createAndSend"]
            >[0];
            const res = await host.createAndSend(req);
            if (options.beforeCreateAndSendResolve) {
              await options.beforeCreateAndSendResolve({
                request: req,
                result: res,
              });
            }
            return res;
          }
          case "thread.updateEnvironment":
            return host.updateEnvironment(
              params as Parameters<ThreadHost["updateEnvironment"]>[0],
            );
          case "draft.get":
            return host.getComposeDraft(String(params["workspaceConnectionId"]));
          case "draft.set":
            return host.setComposeDraft(
              params as Parameters<ThreadHost["setComposeDraft"]>[0],
            );
          case "draft.attachment.save":
            return host.stageDraftAttachment(
              params as Parameters<ThreadHost["stageDraftAttachment"]>[0],
            );
          case "draft.attachment.delete":
            return host.deleteDraftAttachment(
              params as Parameters<ThreadHost["deleteDraftAttachment"]>[0],
            );
          case "defaults.get":
            return host.getComposerDefaults(
              String(params["workspaceConnectionId"]),
            );
          case "defaults.set":
            return host.setComposerDefaults(
              params as Parameters<ThreadHost["setComposerDefaults"]>[0],
            );
          case "thread.get":
            return {
              snapshot: await host.getThreadSnapshot(String(params["threadId"])),
            };
          case "thread.getEvents": {
            const tid = String(params["threadId"]);
            const afterSeq = Number(params["afterSeq"] ?? 0);
            const res = await host.getEvents(
              params as { threadId: string; afterSeq: number; limit?: number },
            );
            if (options.beforeGetEventsResolve) {
              await options.beforeGetEventsResolve({
                threadId: tid,
                afterSeq,
                result: res,
                pushThreadEvent: pushThreadEventToChannels,
                pushSubscriptionReset: (targetTid, reason) => {
                  const subs = threadChannels.get(targetTid);
                  if (!subs) return;
                  for (const sub of Array.from(subs)) {
                    if (!sub.disposed) {
                      sub.onEvent({
                        type: "subscription_reset",
                        threadId: targetTid,
                        subscriptionId: sub.subscriptionId,
                        reason,
                      });
                    }
                  }
                },
              });
            }
            return res;
          }
          case "thread.getMessages":
            return host.getMessages(
              params as { threadId: string; beforeSeq: number; limit?: number },
            );
          case "thread.getMessageBlob":
            return host.getMessageBlob(
              params as Parameters<ThreadHost["getMessageBlob"]>[0],
            );
          case "thread.subscribe": {
            const tid = String(params["threadId"]);
            const res = await host.subscribe(
              params as { threadId: string; afterSeq?: number },
            );
            let pendingEntry: ThreadChannelListener | null = null;
            let set = threadChannels.get(tid);
            if (onEvent) {
              pendingEntry = {
                subscriptionId: res.subscriptionId,
                onEvent: onEvent as (ev: ThreadStreamEvent) => void,
                disposed: false,
              };
              if (!set) {
                set = new Set();
                threadChannels.set(tid, set);
              }
              set.add(pendingEntry);
              const hid = ++handleCounter;
              const entryRef = pendingEntry;
              const setRef = set;
              const handle: TauriChannelHandle = {
                id: hid,
                serialize: () => `__CHANNEL__:${hid}`,
                dispose: () => {
                  entryRef.disposed = true;
                  setRef.delete(entryRef);
                  disposedHandleIds.push(res.subscriptionId);
                },
              };
              rpcOptions?.onChannel?.(handle);
            }
            if (options.beforeSubscribeResolve) {
              await options.beforeSubscribeResolve({
                threadId: tid,
                result: res,
                pushThreadEvent: pushThreadEventToChannels,
              });
            }
            return res;
          }
          case "thread.unsubscribe":
            return host.unsubscribe(
              params as { threadId: string; subscriptionId?: string },
            );
          case "thread.sendTurn": {
            const req = params as Parameters<ThreadHost["sendTurn"]>[0];
            const res = await host.sendTurn(req);
            if (options.beforeSendTurnResolve) {
              await options.beforeSendTurnResolve({
                threadId: String(params["threadId"]),
                request: req,
                result: res,
              });
            }
            return res;
          }
          case "thread.enqueueFollowUp":
            return host.enqueueFollowUp(
              params as Parameters<ThreadHost["enqueueFollowUp"]>[0],
            );
          case "thread.editQueuedInput":
            return host.editQueuedInput(
              params as Parameters<ThreadHost["editQueuedInput"]>[0],
            );
          case "thread.reorderQueuedInput":
            return host.reorderQueuedInput(
              params as Parameters<ThreadHost["reorderQueuedInput"]>[0],
            );
          case "thread.cancelQueuedInput":
            return host.cancelQueuedInput(
              params as Parameters<ThreadHost["cancelQueuedInput"]>[0],
            );
          case "thread.interrupt":
            return host.interrupt(String(params["threadId"]));
          case "thread.interaction.resolve":
            return host.resolveInteraction(
              params as Parameters<ThreadHost["resolveInteraction"]>[0],
            );
          case "thread.setDraft":
            return host.setDraft(
              params as { threadId: string; draftText: string },
            );
          case "thread.markRead":
            return host.markRead(
              params as { threadId: string; lastReadSeq: number },
            );
          case "thread.setViewState":
            return host.setViewState(
              params as Parameters<ThreadHost["setViewState"]>[0],
            );
          case "thread.archive":
            return host.archiveThread(
              String(params["threadId"]),
              Boolean(params["archived"] ?? true),
            );
          case "thread.search":
            return {
              results: await host.searchThreads(
                params as Parameters<ThreadHost["searchThreads"]>[0],
              ),
            };
          case "thread.attachment.save":
            return host.saveAttachment(
              params as Parameters<ThreadHost["saveAttachment"]>[0],
            );
          case "thread.attachment.delete":
            return host.deleteAttachment(
              params as Parameters<ThreadHost["deleteAttachment"]>[0],
            );
          default:
            return {};
        }
      },
      {
        listWorkspaces: async () =>
          connectionRegistry
            .listConnections()
            .filter((c) => c.status !== "revoked")
            .map((c) => ({
              id: c.id,
              name: c.name,
              baseUrl: c.baseUrl,
              hasToken: true,
              connected: c.status === "connected",
              lastSyncAt: null,
              lastError: null,
            })),
        unpairWorkspace: async (targetWs) => {
          await connectionRegistry.unpairWorkspace(targetWs);
        },
        setProviderOverrides: async (nextOverrides) => {
          providerOverrides = { ...nextOverrides };
          providerRegistry?.invalidateDiscoveryCache();
          return { ...providerOverrides };
        },
        setByokCredential: async (providerId, apiKey) => {
          providerRegistry?.setByokCredentials({ [providerId]: apiKey });
          return {
            providerId,
            configured: true,
            keyHint: apiKey.slice(-4) || "test",
          };
        },
        deleteByokCredential: async (providerId) => {
          providerRegistry?.setByokCredentials({ [providerId]: null });
        },
      },
    );

  return {
    appDataDir,
    wsId,
    store,
    host,
    connectionRegistry,
    sessionPool,
    gateway,
    rpcLog,
    disposedHandleIds,
    pushWorkspaceEvent: pushWorkspaceEventToChannels,
    makeTransport,
    close: async () => {
      await host.close();
      await sessionPool.close();
      await gateway?.close();
      await store.close();
    },
  };
}

function projectThreadState(s: CockpitState, threadId: string) {
  const thread = s.threadsById[threadId];
  assert.ok(thread, `Expected thread ${threadId} to exist in state`);
  return {
    thread: {
      id: thread.id,
      title: thread.title,
      workspaceConnectionId: thread.workspaceConnectionId,
      providerId: thread.providerId,
      model: thread.model,
      status: thread.status,
      activeTurnId: thread.activeTurnId,
      lastSeq: s.lastSeqByThread[threadId] ?? thread.lastSeq,
      unreadCount: thread.unreadCount,
      pendingInteractionCount: thread.pendingInteractionCount,
      queuedInputCount: thread.queuedInputCount,
    },
    messages: (s.messagesByThread[threadId] ?? []).map((m) => ({
      id: m.id,
      turnId: m.turnId,
      role: m.role,
      text: m.content.text ?? null,
      reasoning: m.content.reasoning ?? null,
      preview: m.content.preview ?? null,
      truncated: Boolean(m.content.truncated),
      byteLen: m.content.byteLen ?? null,
      blocks: m.content.blocks ?? null,
      attachments: m.attachments.map((a) => ({
        id: a.id,
        name: a.name,
        mimeType: a.mimeType ?? null,
        byteLen: a.byteLen ?? null,
      })),
      eventSeq: m.eventSeq ?? null,
      finalized: m.finalized,
    })),
    turns: (s.turnsByThread[threadId] ?? []).map((t) => ({
      id: t.id,
      turnSeq: t.turnSeq,
      status: t.status,
      providerId: t.providerId ?? null,
      model: t.model ?? null,
      effort: t.effort ?? null,
      errorCode: t.errorCode,
      errorMessage: t.errorMessage,
      rateLimitResetAt: t.rateLimitResetAt,
    })),
    interactions: (s.interactionsByThread[threadId] ?? []).map((ix) => ({
      id: ix.id,
      turnId: ix.turnId,
      kind: ix.kind,
      status: ix.status,
      title: ix.title,
      payload: ix.payload,
      resolution: ix.resolution,
    })),
    queuedInputs: (s.queuedInputsByThread[threadId] ?? [])
      .filter((q) => q.status === "queued")
      .map((q) => ({
        id: q.id,
        position: q.position,
        text: q.text,
        status: q.status,
        modelOverride: q.modelOverride,
        attachments: q.attachments.map((a) => ({
          id: a.id,
          name: a.name,
          mimeType: a.mimeType ?? null,
          byteLen: a.byteLen ?? null,
        })),
      })),
    toolCalls: (s.toolCallsByThread[threadId] ?? []).map((tc) => ({
      toolCallId: tc.toolCallId,
      turnId: tc.turnId,
      toolName: tc.toolName,
      canonicalAction: tc.canonicalAction,
      riskTier: tc.riskTier,
      status: tc.status,
      output: tc.output ?? null,
      error: tc.error ?? null,
    })),
    toolExecutions: (s.toolExecutionsByThread[threadId] ?? []).map((te) => ({
      id: te.id,
      turnId: te.turnId,
      canonicalAction: te.canonicalAction,
      viaTool: te.viaTool,
      riskTier: te.riskTier,
      retryKey: te.retryKey,
      status: te.status,
      errorMessage: te.errorMessage,
    })),
    records: (s.recordsByThread[threadId] ?? []).map((r) => ({
      workspaceId: r.workspaceId,
      module: r.module,
      entity: r.entity,
      recordId: r.recordId,
      label: r.label,
    })),
  };
}

async function replayAndVerifyEquivalence(params: {
  readonly harness: Awaited<ReturnType<typeof createSidecarHarness>>;
  readonly storeA: ReturnType<typeof createCockpitStore>;
  readonly threadId: string;
  readonly initialSnapshot: ThreadSnapshot;
  readonly isVisibleActiveThread?: boolean;
}) {
  const { harness, storeA, threadId, initialSnapshot } = params;
  storeA.flushStreamingDeltas();
  assert.equal(
    storeA.getSnapshot().streamingDeltaByThread[threadId] ?? null,
    null,
    "Expected streamingDelta to be cleared once turn settles",
  );

  // State B: replay thread.getEvents(afterSeq: 0) onto a store starting from initialSnapshot (at seq 0 or initial)
  const storeB = createCockpitStore(harness.makeTransport(), {
    flushIntervalMs: 30,
  });
  // State C: fresh subscribeThread from SQLite
  const storeC = createCockpitStore(harness.makeTransport(), {
    flushIntervalMs: 30,
  });

  try {
    // Align storeB's active-thread visibility with storeA so unreadCount semantics match.
    const wsId = initialSnapshot.thread.workspaceConnectionId;
    storeB._applySnapshotForTest({
      ...initialSnapshot,
      messages: [],
      turns: [],
      interactions: [],
      queuedInputs: [],
      records: [],
      toolExecutions: [],
      toolCalls: [],
      providerSessions: [],
      lastSeq: 0,
    });
    if (params.isVisibleActiveThread) {
      // Simulate thread being visible in storeB while replaying.
      await storeB.selectWorkspace(wsId);
      await storeB.selectThread(threadId);
      // Reset seq back to 0 so getEvents(afterSeq: 0) replays the full log cleanly.
      storeB._applySnapshotForTest({
        ...initialSnapshot,
        messages: [],
        turns: [],
        interactions: [],
        queuedInputs: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        providerSessions: [],
        lastSeq: 0,
      });
    }

    let afterSeq = 0;
    let hasMore = true;
    while (hasMore) {
      const page = await harness.host.getEvents({
        threadId,
        afterSeq,
        limit: 50,
      });
      for (const ev of page.events) {
        storeB._injectStreamEventForTest({
          type: "thread_event",
          threadId,
          subscriptionId: "replay",
          payload: ev,
        });
      }
      hasMore = page.hasMore;
      if (page.nextAfterSeq <= afterSeq) break;
      afterSeq = page.nextAfterSeq;
    }

    await storeC.subscribeThread(threadId);

    const viewA = projectThreadState(storeA.getSnapshot(), threadId);
    const viewB = projectThreadState(storeB.getSnapshot(), threadId);
    const viewC = projectThreadState(storeC.getSnapshot(), threadId);

    assert.deepEqual(viewA, viewC, "Live state A must match SQLite snapshot C");
    assert.deepEqual(viewB, viewC, "Replay state B must match SQLite snapshot C");
    return { viewA, viewB, viewC };
  } finally {
    storeB._disposeTimers();
    storeC._disposeTimers();
  }
}

describe("Stage 1 M4: Live / Replay / Snapshot Equivalence & Subscription/Race Hardening", () => {
  it("achieves Live/Replay/Snapshot equivalence for completed (auto-title + metadata), reasoning+answer, tool_call, >32 KiB blob, queued follow-up, and enqueueFollowUp idle promotion", async () => {
    const secondaryDriver = new FakeDriver({
      id: "claude",
      displayName: "Claude",
      chunkDelayMs: 10,
    });
    const harness = await createSidecarHarness({
      drivers: [new FakeDriver({ chunkDelayMs: 10 }), secondaryDriver],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        model: "fake-1",
      });
      const initialSnap = await harness.host.getThreadSnapshot(created.id);
      assert.equal(created.title, "New thread");

      // 1. Completed + auto-title (deriveTitleFallback) + provider/model metadata sync + reasoning + answer
      await storeA.sendTurn({
        threadId: created.id,
        providerId: "claude",
        model: "claude-sonnet-4-5",
        text: "[reasoning:Thinking through the plan][chunks:Part 1 |Part 2][delay:10] # Summarize Q4 renewal roadmap",
      });
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        const t = s.threadsById[created.id];
        return (
          t?.status === "idle" &&
          (s.turnsByThread[created.id]?.length ?? 0) === 1 &&
          s.turnsByThread[created.id]?.[0]?.status === "completed"
        );
      });

      const eq1 = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eq1.viewC.thread.providerId, "claude");
      assert.equal(eq1.viewC.thread.model, "claude-sonnet-4-5");
      assert.notEqual(eq1.viewC.thread.title, "New thread");
      assert.equal(eq1.viewC.thread.unreadCount, 0);
      const assistant1 = eq1.viewC.messages.find((m) => m.role === "assistant");
      assert.equal(assistant1?.reasoning, "Thinking through the plan");
      assert.equal(assistant1?.text, "Part 1 Part 2");
      assert.ok(
        assistant1?.blocks?.some((b) => b.kind === "reasoning") &&
          assistant1?.blocks?.some((b) => b.kind === "answer"),
      );

      // 2. tool_call equivalence
      await storeA.sendTurn({
        threadId: created.id,
        text: "[tool:crm.deal.search]",
      });
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          (s.turnsByThread[created.id]?.length ?? 0) === 2 &&
          s.turnsByThread[created.id]?.[1]?.status === "completed"
        );
      });
      const eq2 = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eq2.viewC.toolCalls.length, 1);
      assert.equal(eq2.viewC.toolCalls[0]?.canonicalAction, "crm.deal.search");
      assert.equal(eq2.viewC.toolCalls[0]?.status, "succeeded");

      // 3. Queued follow-up while running
      await storeA.sendTurn({
        threadId: created.id,
        text: "[chunks:First|Step][delay:60]",
      });
      const queuedRes = await storeA.enqueueFollowUp({
        threadId: created.id,
        text: "[chunks:QueuedFollowUp][delay:10]",
      });
      assert.equal(queuedRes.queued, true);
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          (s.turnsByThread[created.id]?.length ?? 0) === 4 &&
          s.turnsByThread[created.id]?.[3]?.status === "completed" &&
          s.threadsById[created.id]?.status === "idle"
        );
      });
      const eq3 = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(
        eq3.viewC.messages[eq3.viewC.messages.length - 1]?.text,
        "QueuedFollowUp",
      );

      // 4. enqueueFollowUp on idle thread promotes immediately to active turn (never stranded in queued_inputs)
      const idlePromote = await storeA.enqueueFollowUp({
        threadId: created.id,
        text: "[chunks:PromotedDirectly][delay:10]",
      });
      assert.equal(idlePromote.queued, false);
      assert.ok(idlePromote.turnId);
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          (s.turnsByThread[created.id]?.length ?? 0) === 5 &&
          s.turnsByThread[created.id]?.[4]?.status === "completed"
        );
      });
      const eq4 = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eq4.viewC.queuedInputs.filter((q) => q.status === "queued").length, 0);
      assert.equal(
        eq4.viewC.messages[eq4.viewC.messages.length - 1]?.text,
        "PromotedDirectly",
      );

      // 5. > 32 KiB message blob spill (truncated: true across A/B/C) + loadFullMessage via thread.getMessageBlob
      const bigBody = "X".repeat(36 * 1024);
      await storeA.sendTurn({
        threadId: created.id,
        text: `[chunks:${bigBody}][delay:5]`,
      });
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          (s.turnsByThread[created.id]?.length ?? 0) === 6 &&
          s.turnsByThread[created.id]?.[5]?.status === "completed"
        );
      });
      const eq5 = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      const bigMsg = eq5.viewC.messages[eq5.viewC.messages.length - 1]!;
      assert.equal(bigMsg.truncated, true);
      assert.ok((bigMsg.byteLen ?? 0) > 32 * 1024);
      const blobRes = await storeA.loadFullMessage(created.id, bigMsg.id);
      assert.equal(blobRes.text, bigBody);
      const hydratedBigMsg = storeA
        .getSnapshot()
        .messagesByThread[created.id]?.find((m) => m.id === bigMsg.id);
      assert.equal(hydratedBigMsg?.content.truncated, false);
      assert.equal(hydratedBigMsg?.content.text, bigBody);
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("achieves Live/Replay/Snapshot equivalence for waiting_interaction -> resolved, failed, rate_limited, interrupted, and hung driver startup interrupt", async () => {
    let hungAborted = false;
    const hungStartupDriver: ProviderDriver = {
      capabilities: {
        id: "hung-driver",
        displayName: "Hung Startup Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe(): Promise<SidecarDriverHealth> {
        return {
          available: true,
          version: "1.0.0",
          binaryPath: "hung-driver",
          errorCode: null,
          error: null,
        };
      },
      async startOrResumeSession(
        params: StartDriverSessionParams,
      ): Promise<ProviderSessionHandle> {
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            hungAborted = true;
            reject(new Error("Startup aborted by interrupt"));
          };
          if (params.signal?.aborted) {
            onAbort();
            return;
          }
          params.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const harness = await createSidecarHarness({
      drivers: [new FakeDriver({ chunkDelayMs: 10 }), hungStartupDriver],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      await storeA.initialize();
      const t1 = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
      });
      const initialSnap1 = await harness.host.getThreadSnapshot(t1.id);

      // 1. waiting_interaction -> resolved -> completed
      await storeA.sendTurn({
        threadId: t1.id,
        text: "[script:permission]",
      });
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          s.threadsById[t1.id]?.status === "waiting_interaction" &&
          (s.interactionsByThread[t1.id]?.some((ix) => ix.status === "pending") ??
            false)
        );
      });
      const pendingIx = storeA
        .getSnapshot()
        .interactionsByThread[t1.id]!.find((ix) => ix.status === "pending")!;
      // Enqueue a follow-up while waiting_interaction and verify State A & SQLite snapshot C both show it queued
      const waitingQueueRes = await storeA.enqueueFollowUp({
        threadId: t1.id,
        text: "[chunks:AfterPermission][delay:5]",
      });
      assert.equal(waitingQueueRes.queued, true);
      storeA.flushStreamingDeltas();
      assert.equal(
        storeA.getSnapshot().streamingDeltaByThread[t1.id]?.answerText,
        "Requesting permission before continuing...",
      );
      assert.equal(
        storeA
          .getSnapshot()
          .queuedInputsByThread[t1.id]?.filter((q) => q.status === "queued")
          .length,
        1,
      );
      const midWaitingSnap = await harness.host.getThreadSnapshot(t1.id);
      assert.equal(midWaitingSnap.thread.status, "waiting_interaction");
      assert.equal(midWaitingSnap.queuedInputs.length, 1);
      assert.equal(
        midWaitingSnap.queuedInputs[0]?.text,
        "[chunks:AfterPermission][delay:5]",
      );

      await storeA.resolveInteraction({
        threadId: t1.id,
        interactionId: pendingIx.id,
        decision: "approve",
        note: "approved in M4",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[t1.id]?.[0]?.status === "completed" &&
          storeA.getSnapshot().turnsByThread[t1.id]?.[1]?.status === "completed",
      );
      await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: t1.id,
        initialSnapshot: initialSnap1,
        isVisibleActiveThread: true,
      });

      // 2. interrupted (normal active turn, before crash/rate-limit tags appear in resume summary)
      await storeA.sendTurn({
        threadId: t1.id,
        text: "[chunks:A|B|C|D|E|F][delay:80]",
      });
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[t1.id]?.[2]?.status === "running",
      );
      await storeA.interruptTurn(t1.id);
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[t1.id]?.[2]?.status === "interrupted",
      );
      await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: t1.id,
        initialSnapshot: initialSnap1,
        isVisibleActiveThread: true,
      });

      // 3. rate_limited & failed
      const resetAt = "2026-12-19T10:00:00.000Z";
      await storeA.sendTurn({
        threadId: t1.id,
        text: `[rate_limit:${resetAt}]`,
      });
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[t1.id]?.[3]?.status === "failed",
      );
      const eqRate = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: t1.id,
        initialSnapshot: initialSnap1,
        isVisibleActiveThread: true,
      });
      assert.equal(eqRate.viewC.turns[3]?.errorCode, "RATE_LIMITED");
      assert.equal(eqRate.viewC.turns[3]?.rateLimitResetAt, resetAt);

      await storeA.sendTurn({
        threadId: t1.id,
        text: "[script:crash]",
      });
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[t1.id]?.[4]?.status === "failed",
      );
      const eqCrash = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: t1.id,
        initialSnapshot: initialSnap1,
        isVisibleActiveThread: true,
      });
      assert.equal(eqCrash.viewC.turns[4]?.errorCode, "PROCESS_EXITED");

      // 4. Hung driver startup: subscribe/getThreadSnapshot must NOT block, and interruptTurn must abort & terminalize cleanly
      const tHung = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "hung-driver",
      });
      const initialHungSnap = await harness.host.getThreadSnapshot(tHung.id);
      await storeA.sendTurn({
        threadId: tHung.id,
        providerId: "hung-driver",
        text: "Prompt while driver init hangs",
      });

      // Must resolve quickly without waiting on hung startOrResumeSession!
      const nonBlockingSnap = await harness.host.getThreadSnapshot(tHung.id);
      assert.equal(nonBlockingSnap.turns[0]?.status, "accepted");

      await storeA.interruptTurn(tHung.id);
      await waitUntilStage1(
        () =>
          hungAborted &&
          storeA.getSnapshot().turnsByThread[tHung.id]?.[0]?.status ===
            "interrupted",
      );
      await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: tHung.id,
        initialSnapshot: initialHungSnap,
        isVisibleActiveThread: true,
      });
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("achieves Live/Replay/Snapshot equivalence via SemanticMcpGateway for record_attached and unknown_outcome", async () => {
    let upstreamMode: "record" | "fail_502" = "record";
    const upstream = await startMockGatewayUpstream({
      onToolCall: (_name, _args, res, rpcId) => {
        if (upstreamMode === "fail_502") {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Bad Gateway after dispatch" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ id: "deal_42", name: "Acme Renewal" }),
                },
              ],
              structuredContent: { id: "deal_42", name: "Acme Renewal" },
            },
          }),
        );
      },
    });

    const gwFakeDriver = new FakeDriver({
      id: "fake",
      chunkDelayMs: 5,
      toolInvoker: async (ctx) => {
        assert.ok(ctx.gatewayUrl && ctx.gatewayToken);
        const res = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = http.request(
              ctx.gatewayUrl!,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${ctx.gatewayToken}`,
                },
              },
              (resp) => {
                const chunks: Buffer[] = [];
                resp.on("data", (c) =>
                  chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
                );
                resp.on("end", () =>
                  resolve({
                    status: resp.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString("utf8"),
                  }),
                );
              },
            );
            req.on("error", reject);
            req.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: ctx.toolCallId,
                method: "tools/call",
                params: {
                  name: ctx.toolName,
                  arguments: {
                    retryKey: ctx.retryKey,
                    input: ctx.input,
                  },
                  _meta: { toolCallId: ctx.toolCallId },
                },
              }),
            );
          },
        );
        const parsed = JSON.parse(res.body) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        if (parsed.result?.isError) {
          return {
            status: "failed",
            riskTier: "internal_write",
            error: parsed.result.content?.[0]?.text ?? "Gateway tool error",
          };
        }
        return {
          status: "succeeded",
          riskTier: "internal_write",
          output: parsed.result?.content?.[0]?.text ?? "ok",
        };
      },
    });

    const harness = await createSidecarHarness({
      drivers: [gwFakeDriver],
      workspaceId: "ws_gw",
      workspaceBaseUrl: upstream.baseUrl,
      workspaceToken: upstream.token,
      withGateway: true,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
      });
      const initialSnap = await harness.host.getThreadSnapshot(created.id);

      // 1. record_attached via SemanticMcpGateway
      upstreamMode = "record";
      await storeA.sendTurn({
        threadId: created.id,
        text: "[tool:crm.deal.update]",
      });
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[created.id]?.[0]?.status === "completed",
      );
      const eqRecord = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eqRecord.viewC.records.length, 1);
      assert.equal(eqRecord.viewC.records[0]?.recordId, "deal_42");
      assert.equal(eqRecord.viewC.records[0]?.label, "Acme Renewal");

      // 2. unknown_outcome via SemanticMcpGateway emitting live tool_execution + upgrading turn
      upstreamMode = "fail_502";
      await storeA.sendTurn({
        threadId: created.id,
        text: "[tool:crm.deal.update]",
      });
      await waitUntilStage1(() =>
        Boolean(
          storeA.getSnapshot().turnsByThread[created.id]?.[1]?.status ===
            "unknown_outcome" &&
            storeA
              .getSnapshot()
              .toolExecutionsByThread[created.id]?.some(
                (te) => te.status === "unknown_outcome",
              ),
        ),
      );
      const eqUnknown = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eqUnknown.viewC.thread.status, "unknown_outcome");
      assert.equal(eqUnknown.viewC.turns[1]?.status, "unknown_outcome");
      assert.ok(
        eqUnknown.viewC.toolExecutions.some(
          (te) => te.status === "unknown_outcome",
        ),
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
      await upstream.close();
    }
  });

  it("handles startup subscriptions, buffered pre-resolve live events + gap backfill, channel disposal on switch, principal_revoked / unpairWorkspace cache clear, and visible vs background unreadCount", async () => {
    let injectPreResolveGapForThread: string | null = null;
    const harness = await createSidecarHarness({
      beforeSubscribeResolve: async ({ threadId, result, pushThreadEvent }) => {
        if (injectPreResolveGapForThread === threadId) {
          injectPreResolveGapForThread = null;
          // Persist two real events in SQLite AFTER subscribe captured snapshot (at result.snapshot.lastSeq)
          // and push ONLY the second one (seq + 2) onto the live channel BEFORE subscribe RPC resolves!
          // store.subscribeThread must buffer the live event, backfill seq + 1 via thread.getEvents,
          // and apply seq + 2 without skipping or overwriting.
          const ev1 = await harness.store.appendThreadEvent({
            threadId,
            kind: "record_attached",
            payload: {
              workspaceId: harness.wsId,
              module: "crm",
              entity: "deal",
              recordId: "deal_gap_1",
              label: "Gap Backfill Deal",
              record: {
                threadId,
                workspaceId: harness.wsId,
                module: "crm",
                entity: "deal",
                recordId: "deal_gap_1",
                label: "Gap Backfill Deal",
                createdAt: new Date().toISOString(),
              },
            },
          });
          const ev2 = await harness.store.appendThreadEvent({
            threadId,
            kind: "record_attached",
            payload: {
              workspaceId: harness.wsId,
              module: "crm",
              entity: "deal",
              recordId: "deal_live_2",
              label: "Buffered Live Deal",
              record: {
                threadId,
                workspaceId: harness.wsId,
                module: "crm",
                entity: "deal",
                recordId: "deal_live_2",
                label: "Buffered Live Deal",
                createdAt: new Date().toISOString(),
              },
            },
          });
          assert.equal(ev2.seq, result.snapshot.lastSeq + 2);
          // Only push ev2 over the live channel while subscribeThread is still buffering!
          pushThreadEvent(ev2);
          assert.ok(ev1.seq < ev2.seq);
        }
      },
    });

    const store = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      // Create two threads before initialize() so initialize() has an active thread & background thread
      const tActive = await harness.host.createThread({
        workspaceConnectionId: harness.wsId,
        title: "Active Thread",
      });
      const tBg = await harness.host.createThread({
        workspaceConnectionId: harness.wsId,
        title: "Background Thread",
      });

      // 1. initialize() subscribes to workspace summary stream and active thread
      await store.initialize();
      assert.ok(
        store.getSnapshot().workspaceSubByWorkspace[harness.wsId] !== null,
      );
      const initialActiveId =
        store.getSnapshot().activeThreadIdByWorkspace[harness.wsId];
      assert.ok(initialActiveId);
      assert.ok(store.getSnapshot().channelSubByThread[initialActiveId!] !== null);
      assert.ok(
        harness.rpcLog.some(
          (c) =>
            c.method === "workspace.subscribe" &&
            c.params["workspaceConnectionId"] === harness.wsId,
        ),
      );

      // 2. Background thread attention event increments unreadCount without marking read;
      //    visible active thread marks read cleanly (unreadCount === 0).
      const bgId = initialActiveId === tBg.thread.id ? tActive.thread.id : tBg.thread.id;
      await store.subscribeThread(bgId);
      await harness.host.sendTurn({
        threadId: bgId,
        text: "[chunks:Background reply][delay:5]",
      });
      await waitUntilStage1(() => {
        const bgThread = store.getSnapshot().threadsById[bgId];
        return bgThread?.status === "idle" && (bgThread?.unreadCount ?? 0) > 0;
      });
      const bgUnreadBeforeSelect = store.getSnapshot().threadsById[bgId]!.unreadCount;
      assert.equal(bgUnreadBeforeSelect, 1);

      // Selecting bgId captures unreadCutoffSeq (based on eventSeq) and syncs markRead -> unreadCount becomes 0
      const bgSeqBeforeSelect = store.getSnapshot().threadsById[bgId]!.lastReadSeq;
      await store.selectThread(bgId);
      assert.equal(store.getSnapshot().threadsById[bgId]?.unreadCount, 0);
      const cutoff = store.getSnapshot().unreadCutoffSeqByThread[bgId];
      assert.equal(cutoff, bgSeqBeforeSelect);
      const bgMsgs = store.getSnapshot().messagesByThread[bgId] ?? [];
      assert.ok(bgMsgs.some((m) => typeof m.eventSeq === "number" && m.eventSeq > cutoff!));

      // 3. Switching threads disposes prior channel handle + calls thread.unsubscribe
      const disposedBeforeSwitch = harness.disposedHandleIds.length;
      await store.selectThread(initialActiveId!);
      assert.ok(harness.disposedHandleIds.length > disposedBeforeSwitch);
      assert.ok(
        harness.rpcLog.some(
          (c) =>
            c.method === "thread.unsubscribe" && c.params["threadId"] === bgId,
        ),
      );

      // 4. Pre-resolve live event buffering + thread.getEvents gap backfill
      const tRace = await harness.host.createThread({
        workspaceConnectionId: harness.wsId,
        title: "Race Buffer Thread",
      });
      injectPreResolveGapForThread = tRace.thread.id;
      await store.subscribeThread(tRace.thread.id);
      const raceRecords = store.getSnapshot().recordsByThread[tRace.thread.id] ?? [];
      assert.deepEqual(
        raceRecords.map((r) => r.recordId),
        ["deal_gap_1", "deal_live_2"],
      );
      assert.ok(
        harness.rpcLog.some(
          (c) =>
            c.method === "thread.getEvents" &&
            c.params["threadId"] === tRace.thread.id,
        ),
      );

      // 5. principal_revoked / unpairWorkspace clears all principal-scoped caches and sets principalMismatchByThread
      store.setDraft(tRace.thread.id, "Secret draft");
      await store.searchThreads("Race");
      assert.ok((store.getSnapshot().messagesByThread[initialActiveId!]?.length ?? 0) >= 0);
      assert.equal(store.getSnapshot().searchQuery, "Race");

      // Trigger principal revocation from connectionRegistry -> ThreadHost -> channel subscription_reset
      await harness.connectionRegistry.unpairWorkspace(harness.wsId);
      await waitUntilStage1(() =>
        Boolean(store.getSnapshot().principalMismatchByThread[tRace.thread.id]),
      );
      const revokedSnap = store.getSnapshot();
      assert.deepEqual(revokedSnap.messagesByThread, {});
      assert.deepEqual(revokedSnap.turnsByThread, {});
      assert.deepEqual(revokedSnap.toolCallsByThread, {});
      assert.deepEqual(revokedSnap.viewStateByThread, {});
      assert.deepEqual(revokedSnap.stagedAttachmentsByThread, {});
      assert.equal(revokedSnap.searchQuery, "");
      assert.deepEqual(revokedSnap.searchResults, []);
    } finally {
      store._disposeTimers();
      await harness.close();
    }
  });
});

describe("Stage 1 Gate 2 regressions", () => {
  it("stale subscribeThread and subscribeWorkspace epochs do not dispose newer active channel handles", async () => {
    let resolveFirstThreadSub!: (v: unknown) => void;
    let resolveFirstWsSub!: (v: unknown) => void;
    let threadSubCalls = 0;
    let wsSubCalls = 0;
    const disposedIds: number[] = [];
    const activeHandles = new Map<number, { disposed: boolean }>();

    const makeSubSnap = (threadId: string) => ({
      thread: makeThread({ id: threadId, workspaceConnectionId: "ws_race" }),
      viewState: {
        threadId,
        draftText: "",
        lastReadSeq: 1,
        scrollOffset: 0,
        contextRailOpen: false,
        updatedAt: "2026-12-18T00:00:00.000Z",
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

    let nextHid = 1;
    const store = createCockpitStore(
      makeMockTransport(async (method, params, _onEvent, rpcOptions) => {
        if (method === "thread.subscribe") {
          threadSubCalls += 1;
          const hid = nextHid++;
          const rec = { disposed: false };
          activeHandles.set(hid, rec);
          rpcOptions?.onChannel?.({
            id: hid,
            serialize: () => `__CHANNEL__:${hid}`,
            dispose: () => {
              rec.disposed = true;
              disposedIds.push(hid);
            },
          });
          if (threadSubCalls === 1) {
            return new Promise((resolve) => {
              resolveFirstThreadSub = resolve;
            });
          }
          return {
            subscriptionId: "sub-2",
            epoch: 2,
            snapshot: makeSubSnap(String(params["threadId"])),
            events: [],
            hasMoreEvents: false,
            nextAfterSeq: 1,
            gapDetected: false,
          };
        }
        if (method === "workspace.subscribe") {
          wsSubCalls += 1;
          const hid = nextHid++;
          const rec = { disposed: false };
          activeHandles.set(hid, rec);
          rpcOptions?.onChannel?.({
            id: hid,
            serialize: () => `__CHANNEL__:${hid}`,
            dispose: () => {
              rec.disposed = true;
              disposedIds.push(hid);
            },
          });
          if (wsSubCalls === 1) {
            return new Promise((resolve) => {
              resolveFirstWsSub = resolve;
            });
          }
          return {
            subscriptionId: "wsub-2",
            epoch: 2,
            threads: [],
          };
        }
        return {};
      }),
    );

    try {
      const tp1 = store.subscribeThread("th_race");
      const tp2 = store.subscribeThread("th_race");
      await tp2;
      assert.equal(activeHandles.get(2)?.disposed, false);

      resolveFirstThreadSub({
        subscriptionId: "sub-1",
        epoch: 1,
        snapshot: makeSubSnap("th_race"),
        events: [],
        hasMoreEvents: false,
        nextAfterSeq: 1,
        gapDetected: false,
      });
      await tp1;
      assert.equal(
        activeHandles.get(2)?.disposed,
        false,
        "Stale subscribeThread epoch 1 must not dispose active handle #2",
      );

      const wp1 = store.subscribeWorkspace("ws_race");
      const wp2 = store.subscribeWorkspace("ws_race");
      await wp2;
      assert.equal(activeHandles.get(4)?.disposed, false);

      resolveFirstWsSub({
        subscriptionId: "wsub-1",
        epoch: 1,
        threads: [],
      });
      await wp1;
      assert.equal(
        activeHandles.get(4)?.disposed,
        false,
        "Stale subscribeWorkspace epoch 1 must not dispose active handle #4",
      );
      assert.ok(!disposedIds.includes(2) && !disposedIds.includes(4));
    } finally {
      store._disposeTimers();
    }
  });

  it("in-flight stageAttachment resolving after principal_revoked does not leak into state, and unpairWorkspace preserves or re-subscribes surviving workspace active thread", async () => {
    let resolveStage!: (v: unknown) => void;
    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (method === "thread.attachment.save") {
            return new Promise((resolve) => {
              resolveStage = resolve;
            });
          }
          if (method === "workspace.subscribe") {
            return { subscriptionId: "wsub-ws2", epoch: 1, threads: [] };
          }
          if (method === "thread.subscribe") {
            const tid = String(params["threadId"]);
            return {
              subscriptionId: `sub-${tid}`,
              epoch: 1,
              snapshot: {
                thread: makeThread({ id: tid, workspaceConnectionId: "ws2" }),
                viewState: {
                  threadId: tid,
                  draftText: "",
                  lastReadSeq: 2,
                  scrollOffset: 0,
                  contextRailOpen: false,
                  updatedAt: "2026-12-18T00:00:00.000Z",
                },
                messages: [
                  {
                    id: "m1",
                    threadId: tid,
                    turnId: "t1",
                    role: "user",
                    content: { text: "surviving msg" },
                    attachments: [],
                    blobPath: null,
                    seq: 1,
                    eventSeq: 2,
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
                toolCalls: [],
                providerSessions: [],
                lastSeq: 2,
                hasMoreMessages: false,
                oldestMessageSeq: 1,
              },
              events: [],
              hasMoreEvents: false,
              nextAfterSeq: 2,
              gapDetected: false,
            };
          }
          if (method === "connection.list") {
            return {
              connections: [
                {
                  id: "ws2",
                  kind: "paired",
                  name: "WS 2",
                  baseUrl: "https://ws2.example",
                  installationId: "inst_2",
                  memberId: "mem_2",
                  memberRole: "owner",
                  generation: 1,
                  status: "connected",
                },
              ],
            };
          }
          return {};
        },
        {
          listWorkspaces: async () => [
            {
              id: "ws2",
              name: "WS 2",
              baseUrl: "https://ws2.example",
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            },
          ],
        },
      ),
    );

    try {
      const pStage = store.stageAttachment({
        threadId: "th_rev",
        workspaceConnectionId: "ws1",
        name: "secret.txt",
        mimeType: "text/plain",
        byteLen: 12,
        dataBase64: "aGVsbG8=",
      });
      store._injectStreamEventForTest({
        type: "subscription_reset",
        threadId: "th_rev",
        reason: "principal_revoked",
      });
      resolveStage({
        attachment: {
          id: "att_leak",
          name: "secret.txt",
          mimeType: "text/plain",
          byteLen: 12,
        },
      });
      await pStage;
      assert.deepEqual(
        store.getSnapshot().stagedAttachmentsByThread["th_rev"] ?? [],
        [],
        "In-flight attachment save must not leak after principal_revoked",
      );

      store._applySnapshotForTest({
        thread: makeThread({ id: "th_ws2", workspaceConnectionId: "ws2" }),
        viewState: {
          threadId: "th_ws2",
          draftText: "",
          lastReadSeq: 2,
          scrollOffset: 0,
          contextRailOpen: false,
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
        messages: [
          {
            id: "m1",
            threadId: "th_ws2",
            turnId: "t1",
            role: "user",
            content: { text: "surviving msg" },
            attachments: [],
            blobPath: null,
            seq: 1,
            eventSeq: 2,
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
        toolCalls: [],
        providerSessions: [],
        lastSeq: 2,
        hasMoreMessages: false,
        oldestMessageSeq: 1,
      });
      await store.selectWorkspace("ws2");
      await store.unpairWorkspace("ws1");
      assert.equal(
        store.getSnapshot().messagesByThread["th_ws2"]?.length ?? 0,
        1,
        "Unpairing ws1 must preserve or re-hydrate surviving active ws2 thread messages",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("toolCalls live/replay projection matches SQLite reduceToolCallEvents across reused toolCallIds and empty inputSummary updates", async () => {
    const harness = await createSidecarHarness();
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });
    try {
      const created = await harness.host.createThread({
        workspaceConnectionId: harness.wsId,
        title: "ToolCall Equivalence",
      });
      const tid = created.thread.id;
      await storeA.subscribeThread(tid);

      const ev1 = await harness.store.appendThreadEvent({
        threadId: tid,
        turnId: "t1",
        kind: "tool_call",
        payload: {
          toolCallId: "call_1",
          toolName: "search",
          canonicalAction: "crm.search",
          riskTier: "read",
          inputSummary: { q: "acme" },
          status: "started",
        },
      });
      const ev2 = await harness.store.appendThreadEvent({
        threadId: tid,
        turnId: "t1",
        kind: "tool_call",
        payload: {
          toolCallId: "call_1",
          toolName: "search",
          canonicalAction: "crm.search",
          riskTier: "read",
          inputSummary: {},
          status: "succeeded",
          output: "done",
        },
      });
      const ev3 = await harness.store.appendThreadEvent({
        threadId: tid,
        turnId: "t2",
        kind: "tool_call",
        payload: {
          toolCallId: "call_1",
          toolName: "update",
          canonicalAction: "crm.update",
          riskTier: "internal_write",
          inputSummary: { id: "42" },
          status: "succeeded",
          output: "ok",
        },
      });

      for (const ev of [ev1, ev2, ev3]) {
        storeA._injectStreamEventForTest({
          type: "thread_event",
          threadId: tid,
          subscriptionId: "live",
          payload: ev,
        });
      }

      const snap = await harness.host.getThreadSnapshot(tid);
      const liveCalls = storeA.getSnapshot().toolCallsByThread[tid] ?? [];
      assert.equal(liveCalls.length, snap.toolCalls.length);
      assert.deepEqual(
        liveCalls.map((c) => ({
          turnId: c.turnId,
          toolCallId: c.toolCallId,
          inputSummary: c.inputSummary,
          status: c.status,
        })),
        snap.toolCalls.map((c) => ({
          turnId: c.turnId,
          toolCallId: c.toolCallId,
          inputSummary: c.inputSummary,
          status: c.status,
        })),
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });
});

describe("Astra PR #50 P1/P2 Frontend Regressions", () => {
  it("P1 #2: preserves live terminal thread_event arriving during delayed thread.getEvents backfill AND locks out immediately on principal_revoked during backfill", async () => {
    let mode: "none" | "terminal_during_backfill" | "revoke_during_backfill" =
      "none";
    let targetTid = "";
    let injectedTerminalSeq = 0;
    let lockoutObservedWhilePending = false;
    let storeRef: ReturnType<typeof createCockpitStore> | null = null;

    const harness = await createSidecarHarness({
      beforeSubscribeResolve: async ({ threadId, pushThreadEvent }) => {
        if (mode === "none" || threadId !== targetTid) return;
        // Inject seq+1 in SQLite (unpushed -> gap) and push seq+2 onto channel before subscribe resolves
        await harness.store.appendThreadEvent({
          threadId,
          kind: "record_attached",
          payload: {
            workspaceId: harness.wsId,
            module: "crm",
            entity: "deal",
            recordId: "deal_p1_2_gap",
            label: "Gap Deal",
            record: {
              threadId,
              workspaceId: harness.wsId,
              module: "crm",
              entity: "deal",
              recordId: "deal_p1_2_gap",
              label: "Gap Deal",
              createdAt: new Date().toISOString(),
            },
          },
        });
        const ev2 = await harness.store.appendThreadEvent({
          threadId,
          kind: "record_attached",
          payload: {
            workspaceId: harness.wsId,
            module: "crm",
            entity: "deal",
            recordId: "deal_p1_2_live",
            label: "Live Gap Trigger Deal",
            record: {
              threadId,
              workspaceId: harness.wsId,
              module: "crm",
              entity: "deal",
              recordId: "deal_p1_2_live",
              label: "Live Gap Trigger Deal",
              createdAt: new Date().toISOString(),
            },
          },
        });
        pushThreadEvent(ev2);
      },
      beforeGetEventsResolve: async ({
        threadId,
        pushThreadEvent,
        pushSubscriptionReset,
      }) => {
        if (threadId !== targetTid) return;
        if (mode === "terminal_during_backfill") {
          mode = "none";
          // Delay backfill resolution and emit a terminal turn_completed event ONLY on the live channel
          // after getEvents snapshot has already been fetched.
          await new Promise((r) => setTimeout(r, 25));
          const turnId = `turn-p1-2-${Date.now()}`;
          const userMsgId = `msg-u-p1-2-${Date.now()}`;
          const asstMsgId = `msg-a-p1-2-${Date.now()}`;
          await harness.store.acceptTurn({
            threadId,
            turnId,
            userMessageId: userMsgId,
            text: "Backfill race prompt",
            attachments: [],
            providerSessionId: null,
            principalKind: "owner",
            triggerKind: "user",
          });
          const asstMsg = await harness.store.upsertMessage({
            id: asstMsgId,
            threadId,
            turnId,
            role: "assistant",
            content: {
              text: "Terminal answer during backfill",
              blocks: [
                {
                  id: "blk-1",
                  kind: "answer",
                  text: "Terminal answer during backfill",
                },
              ],
            },
            finalized: true,
          });
          const updated = await harness.store.updateTurnStatus({
            turnId,
            threadId,
            status: "completed",
            finishedAt: new Date().toISOString(),
            assistantMessageId: asstMsgId,
            eventKind: "turn_completed",
            eventPayload: {
              turnId,
              message: asstMsg,
            },
          });
          assert.ok(updated.event);
          injectedTerminalSeq = updated.event.seq;
          pushThreadEvent(updated.event);
          await new Promise((r) => setTimeout(r, 20));
        } else if (mode === "revoke_during_backfill") {
          mode = "none";
          await new Promise((r) => setTimeout(r, 20));
          pushSubscriptionReset(threadId, "principal_revoked");
          await new Promise((r) => setTimeout(r, 20));
          const snapWhilePending = storeRef?.getSnapshot();
          lockoutObservedWhilePending = Boolean(
            snapWhilePending?.principalMismatchByThread[threadId],
          );
        }
      },
    });

    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });
    storeRef = storeA;

    try {
      await storeA.initialize();

      // (a) Terminal event during delayed gap backfill is buffered & applied cleanly (not dropped)
      const tA = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P1 #2 Terminal Backfill",
      });
      const tOther = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "Switch Away",
      });
      await storeA.selectThread(tOther.id);
      targetTid = tA.id;
      mode = "terminal_during_backfill";
      await storeA.selectThread(tA.id);

      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          (s.lastSeqByThread[tA.id] ?? 0) >= injectedTerminalSeq &&
          injectedTerminalSeq > 0
        );
      });
      const snapA = storeA.getSnapshot();
      assert.equal(snapA.recordsByThread[tA.id]?.length, 2);
      assert.ok(
        snapA.messagesByThread[tA.id]?.some(
          (m) => m.content.text === "Terminal answer during backfill",
        ),
        "Terminal turn_completed emitted during pending getEvents must not be dropped",
      );
      assert.ok(
        snapA.turnsByThread[tA.id]?.some((t) => t.status === "completed"),
      );

      // (b) principal_revoked during delayed gap backfill locks out immediately & late getEvents cannot repopulate
      const tB = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P1 #2 Revoke Backfill",
      });
      await storeA.sendTurn({ threadId: tB.id, text: "Before revoke" });
      await waitUntilStage1(
        () => storeA.getSnapshot().turnsByThread[tB.id]?.[0]?.status === "completed",
      );
      await storeA.selectThread(tOther.id);
      targetTid = tB.id;
      mode = "revoke_during_backfill";
      await storeA.selectThread(tB.id);

      assert.equal(
        lockoutObservedWhilePending,
        true,
        "principal_revoked during pending getEvents must lock out immediately",
      );
      const afterSnap = storeA.getSnapshot();
      assert.ok(
        afterSnap.principalMismatchByThread[tB.id],
        "principalMismatchByThread must stay set after late getEvents resolves",
      );
      assert.equal(afterSnap.messagesByThread[tB.id], undefined);
      assert.equal(afterSnap.turnsByThread[tB.id], undefined);
      assert.equal(afterSnap.recordsByThread[tB.id], undefined);
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("P2 #8: cockpitStore.loadFullMessage concatenates chunked >4 MiB getMessageBlob responses cleanly", async () => {
    const fiveMiB = 5 * 1024 * 1024;
    const hugeBody = "M".repeat(fiveMiB) + "\nEND_STORE_5MIB";
    const bigBlobDriver: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Fake",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "fake",
          available: true,
          version: "1.0.0",
          binaryPath: "fake",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async startOrResumeSession(params, emit) {
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            emit({ type: "assistant_delta", turnId: input.turnId, delta: hugeBody });
            emit({
              type: "turn_completed",
              turnId: input.turnId,
              finalText: hugeBody,
            });
            return { accepted: true as const };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const harness = await createSidecarHarness({
      drivers: [bigBlobDriver],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P2 #8 5MiB Blob",
      });
      await storeA.sendTurn({ threadId: created.id, text: "Emit 5MiB" });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[created.id]?.[0]?.status ===
          "completed",
      );

      const snapMsg = storeA
        .getSnapshot()
        .messagesByThread[created.id]?.find((m) => m.role === "assistant");
      assert.ok(snapMsg);
      assert.equal(snapMsg.content.truncated, true);

      const beforeBlobCalls = harness.rpcLog.filter(
        (r) => r.method === "thread.getMessageBlob",
      ).length;
      const loaded = await storeA.loadFullMessage(created.id, snapMsg.id);
      const blobCalls =
        harness.rpcLog.filter((r) => r.method === "thread.getMessageBlob")
          .length - beforeBlobCalls;

      assert.ok(
        blobCalls >= 3,
        `Expected >= 3 chunked getMessageBlob RPCs for 5 MiB body, got ${blobCalls}`,
      );
      assert.equal(loaded.text, hugeBody);

      const hydrated = storeA
        .getSnapshot()
        .messagesByThread[created.id]?.find((m) => m.id === snapMsg.id);
      assert.equal(hydrated?.content.truncated, false);
      assert.equal(hydrated?.content.text, hugeBody);
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("P2 #10: denied and expired tool_execution outcomes match across live, replay, and fresh SQLite ThreadSnapshot", async () => {
    const upstream = await startMockGatewayUpstream({
      onToolCall: async (_toolName, _args, res, id) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            result: { content: [{ type: "text", text: "Should not run" }] },
          }),
        );
      },
    });

    const gwConfirmDriver = new FakeDriver({
      id: "fake",
      chunkDelayMs: 5,
      toolInvoker: async (ctx) => {
        assert.ok(ctx.gatewayUrl && ctx.gatewayToken);
        const res = await new Promise<{ status: number; body: string }>(
          (resolve, reject) => {
            const req = http.request(
              ctx.gatewayUrl!,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${ctx.gatewayToken}`,
                },
              },
              (resp) => {
                const chunks: Buffer[] = [];
                resp.on("data", (c) =>
                  chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
                );
                resp.on("end", () =>
                  resolve({
                    status: resp.statusCode ?? 0,
                    body: Buffer.concat(chunks).toString("utf8"),
                  }),
                );
              },
            );
            req.on("error", reject);
            req.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: ctx.toolCallId,
                method: "tools/call",
                params: {
                  name: ctx.toolName,
                  arguments: {
                    retryKey: ctx.retryKey,
                    input: ctx.input,
                  },
                  _meta: { toolCallId: ctx.toolCallId },
                },
              }),
            );
          },
        );
        const parsed = JSON.parse(res.body) as {
          result?: { isError?: boolean; content?: Array<{ text?: string }> };
        };
        if (parsed.result?.isError) {
          return {
            status: "denied",
            riskTier: "external_effect",
            error: parsed.result.content?.[0]?.text ?? "Denied by user",
          };
        }
        return {
          status: "succeeded",
          riskTier: "external_effect",
          output: parsed.result?.content?.[0]?.text ?? "ok",
        };
      },
    });

    const harness = await createSidecarHarness({
      drivers: [gwConfirmDriver],
      workspaceId: "ws_p2_10",
      workspaceBaseUrl: upstream.baseUrl,
      workspaceToken: upstream.token,
      withGateway: true,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P2 #10 Denied & Expired Tool Execution",
      });
      const initialSnap = await harness.host.getThreadSnapshot(created.id);

      // 1. Denied confirmation via user reject
      await storeA.sendTurn({
        threadId: created.id,
        text: "[tool:crm.email.send]",
      });
      await waitUntilStage1(() =>
        Boolean(
          storeA
            .getSnapshot()
            .interactionsByThread[created.id]?.some(
              (i) => i.kind === "desktop_confirmation" && i.status === "pending",
            ),
        ),
      );
      const pending1 = storeA
        .getSnapshot()
        .interactionsByThread[created.id]!.find((i) => i.status === "pending")!;
      await storeA.resolveInteraction({
        threadId: created.id,
        interactionId: pending1.id,
        decision: "reject",
        note: "No external email",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[created.id]?.[0]?.status ===
          "completed",
      );

      const eqDenied = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eqDenied.viewC.toolExecutions.length, 1);
      assert.equal(eqDenied.viewC.toolExecutions[0]?.status, "denied");
      assert.equal(eqDenied.viewC.interactions[0]?.status, "resolved");
      assert.equal(eqDenied.viewC.interactions[0]?.resolution?.decision, "reject");

      // 2. Expired confirmation via interruptTurn while confirmation is pending
      await storeA.sendTurn({
        threadId: created.id,
        text: "[tool:crm.email.send]",
      });
      await waitUntilStage1(() =>
        Boolean(
          storeA
            .getSnapshot()
            .interactionsByThread[created.id]?.some(
              (i) => i.kind === "desktop_confirmation" && i.status === "pending",
            ),
        ),
      );
      await storeA.interruptTurn(created.id);
      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          s.turnsByThread[created.id]?.[1]?.status === "interrupted" &&
          (s.toolExecutionsByThread[created.id]?.length ?? 0) === 2 &&
          s.toolExecutionsByThread[created.id]?.[1]?.status === "denied"
        );
      });

      const eqExpired = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eqExpired.viewC.toolExecutions.length, 2);
      assert.equal(eqExpired.viewC.toolExecutions[1]?.status, "denied");
      assert.equal(eqExpired.viewC.interactions[1]?.status, "expired");
    } finally {
      storeA._disposeTimers();
      await harness.close();
      await upstream.close();
    }
  });

  it("Re-review P2 #3: cockpitStore.loadFullMessage concatenates >4 MiB reasoning + text blobs and clears truncated & reasoningTruncated", async () => {
    const fourHalfMiB = Math.floor(4.5 * 1024 * 1024);
    const hugeReasoning = "R".repeat(fourHalfMiB) + "\nEND_REASONING_45";
    const hugeText = "T".repeat(fourHalfMiB) + "\nEND_TEXT_45";

    const reasoningBlobDriver: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Fake",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "fake",
          available: true,
          version: "1.0.0",
          binaryPath: "fake",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async startOrResumeSession(params, emit) {
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "1.0.0",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            emit({
              type: "assistant_delta",
              turnId: input.turnId,
              delta: hugeReasoning,
              reasoning: true,
            });
            emit({
              type: "assistant_delta",
              turnId: input.turnId,
              delta: hugeText,
            });
            emit({
              type: "turn_completed",
              turnId: input.turnId,
              finalText: hugeText,
            });
            return { accepted: true as const };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const harness = await createSidecarHarness({
      drivers: [reasoningBlobDriver],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 30,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P2 #3 Reasoning + Text 4.5MiB",
      });
      await storeA.sendTurn({ threadId: created.id, text: "Emit huge reasoning and text" });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[created.id]?.[0]?.status ===
          "completed",
      );

      const snapMsg = storeA
        .getSnapshot()
        .messagesByThread[created.id]?.find((m) => m.role === "assistant");
      assert.ok(snapMsg);
      assert.equal(snapMsg.content.truncated, true);
      assert.equal(snapMsg.content.reasoningTruncated, true);

      const startIdx = harness.rpcLog.length;
      const loaded = await storeA.loadFullMessage(created.id, snapMsg.id);
      const blobRpcs = harness.rpcLog
        .slice(startIdx)
        .filter((r) => r.method === "thread.getMessageBlob");
      const reasoningChunks = blobRpcs.filter(
        (r) => r.params["field"] === "reasoning",
      );
      assert.ok(
        reasoningChunks.length >= 3,
        `Expected >= 3 chunked reasoning getMessageBlob RPCs, got ${reasoningChunks.length}`,
      );

      assert.equal(loaded.text, hugeText);
      assert.equal(loaded.reasoning, hugeReasoning);

      const hydrated = storeA
        .getSnapshot()
        .messagesByThread[created.id]?.find((m) => m.id === snapMsg.id);
      assert.ok(hydrated);
      assert.equal(hydrated.content.truncated, false);
      assert.equal(hydrated.content.reasoningTruncated, false);
      assert.equal(hydrated.content.text, hugeText);
      assert.equal(hydrated.content.reasoning, hugeReasoning);
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("Re-review P2 #5: permanent queued follow-up rejection emits queued_input_cancelled(reason='rejected'), surfaces error cleanly without corrupting thread/activeTurn, and matches Live/Replay/Snapshot", async () => {
    const harness = await createSidecarHarness({
      drivers: [new FakeDriver({ chunkDelayMs: 60 })],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createThread({
        workspaceConnectionId: harness.wsId,
        providerId: "fake",
        title: "P2 #5 Permanent Queue Reject",
      });
      const initialSnap = await harness.host.getThreadSnapshot(created.id);

      const staged = await storeA.stageAttachment({
        threadId: created.id,
        name: "missing-on-drain.txt",
        mimeType: "text/plain",
        byteLen: 12,
        dataBase64: Buffer.from("staged-bytes").toString("base64"),
      });

      await storeA.sendTurn({
        threadId: created.id,
        text: "[chunks:First|Turn|Working][delay:50]",
      });
      await waitUntilStage1(() =>
        Boolean(
          storeA
            .getSnapshot()
            .turnsByThread[created.id]?.some(
              (t) => t.status === "running" || t.status === "accepted",
            ),
        ),
      );

      await storeA.enqueueFollowUp({
        threadId: created.id,
        text: "Queued turn referencing deleted attachment",
        attachments: [staged.attachment],
      });
      assert.equal(
        storeA.getSnapshot().queuedInputsByThread[created.id]?.length,
        1,
      );

      // Replace staged attachment with a symlink before Turn 1 completes so drain hits permanent INVALID_ATTACHMENT rejection
      const stagedPath = staged.attachment.path;
      assert.ok(stagedPath);
      const decoyTarget = path.join(path.dirname(stagedPath), "decoy.txt");
      fs.writeFileSync(decoyTarget, "decoy", "utf8");
      fs.unlinkSync(stagedPath);
      fs.symlinkSync(decoyTarget, stagedPath);

      await waitUntilStage1(() => {
        const s = storeA.getSnapshot();
        return (
          s.turnsByThread[created.id]?.[0]?.status === "completed" &&
          s.queuedInputsByThread[created.id]?.[0]?.status === "cancelled" &&
          Boolean(s.operationsByKey[`thread:send:${created.id}`]?.error)
        );
      });

      const snapAfter = storeA.getSnapshot();
      assert.equal(
        snapAfter.turnsByThread[created.id]?.some(
          (t) => t.status === "running" || t.status === "accepted",
        ),
        false,
      );
      assert.equal(snapAfter.threadsById[created.id]?.status, "idle");
      assert.equal(snapAfter.turnsByThread[created.id]?.length, 1);
      const opState = snapAfter.operationsByKey[`thread:send:${created.id}`];
      assert.equal(opState?.busy, false);
      assert.equal(opState?.errorCode, "INVALID_ATTACHMENT");
      assert.ok(opState?.error && opState.error.length > 0);
      assert.equal(
        snapAfter.queuedInputsByThread[created.id]?.[0]?.status,
        "cancelled",
      );

      const eqRejected = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: created.id,
        initialSnapshot: initialSnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eqRejected.viewC.queuedInputs.length, 0);
      assert.equal(eqRejected.viewC.turns.length, 1);
      assert.equal(eqRejected.viewC.thread.status, "idle");
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("Wave 2 Track D: keeps pending_veto active with countdown & Cancel/Veto, maps vetoed/expired to history, routes veto, and tolerates version skew", async () => {
    const futureVetoAt = new Date(Date.now() + 90_000).toISOString();
    const resolveCalls: Array<{
      workspaceId: string;
      approvalId: string;
      decision: string;
      expectedVersion?: number;
    }> = [];
    let simulateUnsupportedVeto = false;

    const makeApprovalItem = (
      id: string,
      status: string,
      extra: Record<string, unknown> = {},
    ) => ({
      workspaceId: "ws_veto",
      workspaceName: "Veto Studio",
      approval: {
        id,
        agentId: "agent-1",
        runId: null,
        action: `action.${id}`,
        riskTier: "external_effect" as const,
        input: {},
        reason: `Reason for ${id}`,
        status: status as never,
        version: 1,
        requestedAt: "2026-12-19T00:00:00.000Z",
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
        executionReceiptKey: null,
        ...extra,
      },
    });

    const pendingItem = makeApprovalItem("appr-pend", "pending");
    const pendingVetoItem = makeApprovalItem("appr-veto-win", "pending_veto", {
      vetoExpiresAt: futureVetoAt,
    });
    const pendingVetoHumanItem = makeApprovalItem("appr-veto-human", "pending_veto", {
      vetoExpiresAt: futureVetoAt,
      externalSend: true,
      deliveryEscalationRequired: true,
    });
    const vetoedItem = makeApprovalItem("appr-vetoed", "vetoed");
    const expiredItem = makeApprovalItem("appr-expired", "expired");
    const vetoElapsedItem = makeApprovalItem("appr-auto", "approved", {
      resolution: "veto_elapsed",
    });
    const unknownSkewItem = makeApprovalItem("appr-future", "future_status_v9", {
      futureField: "ignored-safely",
    });

    // 1. Attention count counts pending + pending_veto only (never vetoed/expired/approved/unknown)
    const attentionCount = getTotalAttentionCount({
      threadsById: {},
      interactionsByThread: {},
      approvalsByWorkspaceId: {
        ws_veto: [
          pendingItem,
          pendingVetoItem,
          pendingVetoHumanItem,
          vetoedItem,
          expiredItem,
          vetoElapsedItem,
          unknownSkewItem,
        ],
      },
      approvals: [],
    });
    assert.equal(attentionCount, 3);

    // 2. ApprovalsInlineView Waiting tab renders pending_veto with countdown + Cancel / Veto (and Open in App notice when human-only)
    const waitingHtml = renderToStaticMarkup(
      createElement(ApprovalsInlineView, {
        workspaceName: "Veto Studio",
        approvals: [
          pendingItem,
          pendingVetoItem,
          pendingVetoHumanItem,
          vetoedItem,
          expiredItem,
          vetoElapsedItem,
          unknownSkewItem,
        ],
        subNavIndex: 0,
        operationsByKey: {},
        onResolve: () => {},
        onOpenInApp: () => {},
        onOpenPolicy: () => {},
        onRefresh: () => {},
      }),
    );
    assert.match(waitingHtml, /action\.appr-pend/);
    assert.match(waitingHtml, /action\.appr-veto-win/);
    assert.match(waitingHtml, /action\.appr-veto-human/);
    assert.match(waitingHtml, /Veto window active/);
    assert.match(waitingHtml, /Runs in /);
    assert.match(waitingHtml, /Cancel \/ Veto/);
    assert.match(waitingHtml, /Run now/);
    assert.match(waitingHtml, /Direct human confirmation is required in the workspace app to run now/);
    assert.equal(waitingHtml.includes("action.appr-vetoed"), false);
    assert.equal(waitingHtml.includes("action.appr-expired"), false);
    assert.equal(waitingHtml.includes("action.appr-auto"), false);

    // 3. ApprovalsInlineView History tab renders vetoed, expired, veto_elapsed, and unknown status without collapsing pending_veto
    const historyHtml = renderToStaticMarkup(
      createElement(ApprovalsInlineView, {
        workspaceName: "Veto Studio",
        approvals: [
          pendingItem,
          pendingVetoItem,
          vetoedItem,
          expiredItem,
          vetoElapsedItem,
          unknownSkewItem,
        ],
        subNavIndex: 1,
        operationsByKey: {},
        onResolve: () => {},
        onOpenInApp: () => {},
        onOpenPolicy: () => {},
        onRefresh: () => {},
      }),
    );
    assert.equal(historyHtml.includes("action.appr-pend"), false);
    assert.equal(historyHtml.includes("action.appr-veto-win"), false);
    assert.match(historyHtml, /action\.appr-vetoed[\s\S]*Vetoed/);
    assert.match(historyHtml, /action\.appr-expired[\s\S]*Expired/);
    assert.match(historyHtml, /action\.appr-auto[\s\S]*Auto-executed \(veto elapsed\)/);
    assert.match(historyHtml, /action\.appr-future[\s\S]*future_status_v9/);

    // 4. cockpitStore routes veto/run_now and tolerates UNSUPPORTED_ACTION on older cloud backends
    const openedInApp: Array<{ workspaceId: string; route: unknown }> = [];
    const store = createCockpitStore(
      makeMockTransport(async () => ({}), {
        resolveApproval: async (params) => {
          resolveCalls.push(params);
          if (simulateUnsupportedVeto) {
            throw Object.assign(
              new Error("Workspace server does not support workspace.approval.veto"),
              { code: "UNSUPPORTED_ACTION" },
            );
          }
          return { id: params.approvalId, status: "vetoed", version: 2 };
        },
        setInlineWorkspaceView: async () => {},
        openWorkspaceWindow: async (wsId, route) => {
          openedInApp.push({ workspaceId: wsId, route });
        },
      }),
    );

    try {
      await store.resolveWorkspaceApproval(pendingVetoItem, "veto");
      assert.deepEqual(resolveCalls[0], {
        workspaceId: "ws_veto",
        approvalId: "appr-veto-win",
        decision: "veto",
        expectedVersion: 1,
      });

      simulateUnsupportedVeto = true;
      await assert.rejects(
        () => store.resolveWorkspaceApproval(pendingVetoItem, "veto"),
        /does not support/,
      );
      assert.match(
        store.getSnapshot().toast ?? "",
        /does not support this approval action/i,
      );

      // 5. resolveInteraction on a pending_veto workspace_approval_link maps reject->veto, approve->run_now, and surfaces UNSUPPORTED_ACTION toast
      const vetoLinkThread = makeThread({
        id: "th_veto_link",
        workspaceConnectionId: "ws_veto",
      });
      simulateUnsupportedVeto = false;
      const storeLink = createCockpitStore(
        makeMockTransport(
          async (method) => {
            if (method === "connection.list") {
              return {
                connections: [
                  {
                    id: "ws_veto",
                    kind: "paired",
                    name: "Veto Studio",
                    baseUrl: "https://veto.example.com",
                    installationId: "inst_veto",
                    memberId: "mem_veto",
                    memberRole: "owner",
                    generation: 1,
                    status: "connected",
                  },
                ],
              };
            }
            if (method === "workspace.list") {
              return [
                {
                  id: "ws_veto",
                  name: "Veto Studio",
                  baseUrl: "https://veto.example.com",
                  hasToken: true,
                  connected: true,
                  lastSyncAt: null,
                  lastError: null,
                },
              ];
            }
            if (method === "thread.list") return { threads: [vetoLinkThread] };
            if (method === "thread.subscribe") {
              const snap = makeSnapshot(vetoLinkThread, 1);
              return makeSubscribeResult({
                ...snap,
                interactions: [
                  {
                    id: "ix_veto_1",
                    threadId: "th_veto_link",
                    turnId: null,
                    kind: "workspace_approval_link",
                    title: "Approval required: crm.deal.update",
                    payload: {
                      workspaceId: "ws_veto",
                      approvalId: "appr-link-veto",
                      canonicalAction: "crm.deal.update",
                      expectedVersion: 2,
                      approvalStatus: "pending_veto",
                      vetoExpiresAt: futureVetoAt,
                    },
                    status: "pending",
                    resolution: null,
                    createdAt: "2026-12-19T00:00:00.000Z",
                    resolvedAt: null,
                  },
                  {
                    id: "ix_veto_2",
                    threadId: "th_veto_link",
                    turnId: null,
                    kind: "workspace_approval_link",
                    title: "Approval required: crm.note.create",
                    payload: {
                      workspaceId: "ws_veto",
                      approvalId: "appr-link-runnow",
                      canonicalAction: "crm.note.create",
                      expectedVersion: 3,
                      vetoExpiresAt: futureVetoAt,
                    },
                    status: "pending",
                    resolution: null,
                    createdAt: "2026-12-19T00:00:00.000Z",
                    resolvedAt: null,
                  },
                ],
              });
            }
            return {};
          },
          {
            resolveApproval: async (params) => {
              resolveCalls.push(params);
              if (simulateUnsupportedVeto) {
                throw Object.assign(
                  new Error("Workspace server does not support workspace.approval.runNow"),
                  { code: "UNSUPPORTED_ACTION" },
                );
              }
              return { id: params.approvalId, status: "vetoed", version: 3 };
            },
          },
        ),
      );
      try {
        await storeLink.initialize();
        await storeLink.selectThread("th_veto_link");

        const beforeIdx = resolveCalls.length;
        await storeLink.resolveInteraction({
          threadId: "th_veto_link",
          interactionId: "ix_veto_1",
          decision: "reject",
        });
        assert.deepEqual(resolveCalls[beforeIdx], {
          workspaceId: "ws_veto",
          approvalId: "appr-link-veto",
          decision: "veto",
          expectedVersion: 2,
        });
        const resolvedIx = storeLink
          .getSnapshot()
          .interactionsByThread["th_veto_link"]?.find((i) => i.id === "ix_veto_1");
        assert.equal(resolvedIx?.resolution?.["decision"], "veto");
        assert.equal(resolvedIx?.resolution?.["resolution"], "vetoed");

        simulateUnsupportedVeto = true;
        await assert.rejects(
          () =>
            storeLink.resolveInteraction({
              threadId: "th_veto_link",
              interactionId: "ix_veto_2",
              decision: "approve",
            }),
          /does not support/,
        );
        assert.equal(resolveCalls[beforeIdx + 1]?.decision, "run_now");
        assert.match(
          storeLink.getSnapshot().toast ?? "",
          /does not support this approval action/i,
        );
      } finally {
        storeLink._disposeTimers();
      }
    } finally {
      store._disposeTimers();
    }
  });
});

describe("Stage 2 Integration & Live / Replay / Snapshot Equivalence", () => {
  it("keeps activeThread null in draft mode with 0 thread.create calls across startNewThreadDraft, refreshThreads, workspace_thread_removed, and workspace switching", async () => {
    const harness = await createSidecarHarness({
      workspaceId: "ws_draft_iso",
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      // Create one existing thread so workspace isn't empty, then enter draft mode
      const created = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "Existing thread message",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[created.thread.id]?.[0]?.status ===
          "completed",
      );

      await storeA.startNewThreadDraft(harness.wsId);
      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "draft",
      );
      assert.equal(
        storeA.getSnapshot().activeThreadIdByWorkspace[harness.wsId],
        null,
      );

      // refreshThreads, workspace_thread_removed, and workspace switch-away/back must NOT exit draft mode or create threads
      await storeA.refreshThreads(harness.wsId);
      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "draft",
      );
      assert.equal(
        storeA.getSnapshot().activeThreadIdByWorkspace[harness.wsId],
        null,
      );

      harness.pushWorkspaceEvent({
        type: "workspace_thread_removed",
        workspaceConnectionId: harness.wsId,
        subscriptionId: "ws_sub",
        threadId: created.thread.id,
      });
      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "draft",
      );
      assert.equal(
        storeA.getSnapshot().activeThreadIdByWorkspace[harness.wsId],
        null,
      );

      await storeA.selectWorkspace("local");
      await storeA.selectWorkspace(harness.wsId);
      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "draft",
      );
      assert.equal(
        storeA.getSnapshot().activeThreadIdByWorkspace[harness.wsId],
        null,
      );
      assert.equal(
        harness.rpcLog.filter((r) => r.method === "thread.create").length,
        0,
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("stageAttachment({ threadId: null }) -> createAndSend (git-worktree, accept-edits + confirmEscalation) achieves Live/Replay/Snapshot equivalence, clears draft, and never auto-arms full-access", async () => {
    const grantedRoot = makeTempDirForStage1("oe-stage2-wt-");
    const repoDir = path.join(grantedRoot, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "stage2@example.com"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Stage 2"], {
      cwd: repoDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    const harness = await createSidecarHarness({
      workspaceId: "ws_s2_wt",
      grantedFolders: [grantedRoot],
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      await storeA.startNewThreadDraft(harness.wsId);

      const staged = await storeA.stageAttachment({
        threadId: null,
        workspaceConnectionId: harness.wsId,
        name: "spec.txt",
        mimeType: "text/plain",
        byteLen: 10,
        dataBase64: Buffer.from("spec bytes").toString("base64"),
      });
      assert.equal(staged.threadId, `__draft__:${harness.wsId}`);
      assert.equal(
        storeA.getSnapshot().draftComposerByWorkspace[harness.wsId]?.attachments
          .length,
        1,
      );
      assert.equal(
        harness.rpcLog.filter((r) => r.method === "thread.create").length,
        0,
      );

      storeA.updateDraftComposer(harness.wsId, {
        text: "Draft worktree prompt",
        environmentKind: "git-worktree",
        folderPath: repoDir,
        useWorktree: true,
        localApprovalMode: "accept-edits",
      });
      await storeA.updateRememberedDefaults(harness.wsId, {
        environmentKind: "git-worktree",
        folderPath: repoDir,
        preferWorktree: true,
        localApprovalMode: "accept-edits",
        autoAcceptEditsOptIn: true,
      });

      const res = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "Run worktree turn with attachment",
        environmentKind: "git-worktree",
        environmentConfig: { repoDir, folderPath: repoDir },
        localApprovalMode: "accept-edits",
        confirmEscalation: true,
      });

      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[res.thread.id]?.[0]?.status ===
          "completed",
      );

      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "thread",
      );
      assert.equal(
        storeA.getSnapshot().draftComposerByWorkspace[harness.wsId],
        undefined,
      );
      assert.equal(
        storeA.getSnapshot().optimisticSendsByThread[
          `__draft__:${harness.wsId}`
        ],
        undefined,
      );

      // Remembered defaults updated to accept-edits + git-worktree
      const remembered =
        storeA.getSnapshot().defaultsByWorkspace[harness.wsId];
      assert.equal(remembered?.environmentKind, "git-worktree");
      assert.equal(remembered?.preferWorktree, true);
      assert.equal(remembered?.localApprovalMode, "accept-edits");
      assert.equal(remembered?.autoAcceptEditsOptIn, true);

      // Live (State A) == Replay (State B) == Fresh SQLite Snapshot (State C)
      const initialEmptySnap: ThreadSnapshot = {
        thread: res.thread,
        viewState: {
          threadId: res.thread.id,
          draftText: "",
          lastReadSeq: 0,
          scrollOffset: 0,
          contextRailOpen: false,
          updatedAt: res.thread.createdAt,
        },
        messages: [],
        turns: [],
        interactions: [],
        queuedInputs: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        providerSessions: [],
        lastSeq: 0,
        hasMoreMessages: false,
        oldestMessageSeq: null,
      };
      const eq = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: res.thread.id,
        initialSnapshot: initialEmptySnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eq.viewC.messages[0]?.attachments.length, 1);
      assert.equal(eq.viewC.messages[0]?.attachments[0]?.name, "spec.txt");
      assert.equal(eq.viewC.turns[0]?.status, "completed");

      const hostSnap = await harness.host.getThreadSnapshot(res.thread.id);
      assert.equal(hostSnap.thread.environmentKind, "git-worktree");
      assert.equal(
        hostSnap.thread.executionPolicy.localApprovalMode,
        "accept-edits",
      );

      // Even if a thread runs with full-access, remembered defaults NEVER auto-arm full-access
      // (clamps to accept-edits when autoAcceptEditsOptIn was already opted in, never full-access)
      await storeA.startNewThreadDraft(harness.wsId);
      const fullRes = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "One-off full access turn",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: repoDir, folderPath: repoDir },
        localApprovalMode: "full-access",
        confirmEscalation: true,
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[fullRes.thread.id]?.[0]?.status ===
          "completed",
      );
      const defaultsAfterFull =
        storeA.getSnapshot().defaultsByWorkspace[harness.wsId];
      assert.notEqual(defaultsAfterFull?.localApprovalMode, "full-access");
      assert.equal(defaultsAfterFull?.localApprovalMode, "accept-edits");

      const { defaults: persistedDefaults } =
        await harness.host.getComposerDefaults(harness.wsId);
      assert.notEqual(persistedDefaults.localApprovalMode, "full-access");
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("reconciles optimistic user bubbles across out-of-order turn_accepted vs RPC ack, preserves newer draftRevision edits, rolls back on POLICY/ESCALATION rejection, and marks unconfirmed on uncertain failure", async () => {
    let failMode: "none" | "uncertain_send" = "none";
    const harness = await createSidecarHarness({
      workspaceId: "ws_s2_opt",
      beforeSendTurnResolve: async () => {
        // Yield 40ms so live turn_accepted event arrives over the channel BEFORE thread.sendTurn RPC resolves
        await new Promise((r) => setTimeout(r, 40));
      },
      onThreadRpc: async (method) => {
        if (method === "thread.sendTurn" && failMode === "uncertain_send") {
          failMode = "none";
          throw new Error("Channel closed while sending turn");
        }
      },
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
      draftDebounceMs: 25,
    });

    try {
      await storeA.initialize();
      const first = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "Bootstrap thread",
      });
      const tid = first.thread.id;
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[tid]?.[0]?.status === "completed",
      );

      // (a) + (b): Out-of-order turn_accepted arrives BEFORE sendTurn RPC resolves,
      // AND user edits draft while sendTurn is awaiting -> zero duplicate user bubbles & newer draftRevision preserved!
      const sendPromise = storeA.sendTurn({
        threadId: tid,
        text: "Out-of-order optimistic send",
      });
      assert.equal(storeA.getSnapshot().optimisticSendsByThread[tid]?.length, 1);

      // Edit draft while RPC is still awaiting
      storeA.setDraft(tid, "New draft typed mid-flight");
      await sendPromise;
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[tid]?.[1]?.status === "completed",
      );

      const snapMid = storeA.getSnapshot();
      assert.equal(snapMid.optimisticSendsByThread[tid]?.length ?? 0, 0);
      const userMsgs = (snapMid.messagesByThread[tid] ?? []).filter(
        (m) => m.role === "user",
      );
      assert.equal(
        userMsgs.filter((m) => m.content.text === "Out-of-order optimistic send")
          .length,
        1,
        "Reconciled optimistic bubble must not duplicate server userMessage",
      );
      assert.equal(
        snapMid.viewStateByThread[tid]?.draftText,
        "New draft typed mid-flight",
      );

      // (c) Definitive rejection (ESCALATION_CONFIRMATION_REQUIRED) rolls back optimistic draft bubble and restores draft text
      await storeA.startNewThreadDraft(harness.wsId);
      storeA.updateDraftComposer(harness.wsId, {
        text: "Rejected escalation draft",
        environmentKind: "workspace-only",
      });
      await assert.rejects(
        () =>
          storeA.createAndSend({
            workspaceConnectionId: harness.wsId,
            text: "Attempt disallowed escalation",
            capabilityProfile: "code-execution",
            environmentKind: "workspace-only",
          }),
        /ESCALATION|INVALID|UNSUPPORTED|POLICY/i,
      );
      assert.equal(
        storeA.getSnapshot().optimisticSendsByThread[
          `__draft__:${harness.wsId}`
        ]?.length ?? 0,
        0,
      );
      assert.equal(
        storeA.getSnapshot().draftComposerByWorkspace[harness.wsId]?.text,
        "Attempt disallowed escalation",
      );

      // (d) Uncertain delivery failure ("Channel closed") marks optimistic bubble as "unconfirmed"
      await storeA.selectThread(tid);
      failMode = "uncertain_send";
      await assert.rejects(
        () =>
          storeA.sendTurn({
            threadId: tid,
            text: "Uncertain network drop message",
          }),
        /Channel closed/,
      );
      const unconfirmedList =
        storeA.getSnapshot().optimisticSendsByThread[tid] ?? [];
      assert.equal(unconfirmedList.length, 1);
      assert.equal(unconfirmedList[0]?.status, "unconfirmed");
      assert.match(
        unconfirmedList[0]?.errorMessage ?? "",
        /Could not confirm delivery/,
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("revalidates revoked remembered folderPath on defaults.get -> falls back to workspace-only and clears defaults on generation bump", async () => {
    const grantedRoot = makeTempDirForStage1("oe-s2-defaults-");
    const folderA = path.join(grantedRoot, "proj-a");
    fs.mkdirSync(folderA, { recursive: true });
    const appDataDir = makeTempDirForStage1("oe-s2-defaults-db-");

    const harness1 = await createSidecarHarness({
      appDataDir,
      workspaceId: "ws_s2_def",
      grantedFolders: [grantedRoot],
    });
    const store1 = createCockpitStore(harness1.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await store1.initialize();
      const setRes = await harness1.host.setComposerDefaults({
        workspaceConnectionId: harness1.wsId,
        providerId: "fake",
        environmentKind: "granted-folder",
        folderPath: folderA,
        localApprovalMode: "full-access", // must clamp to standard (never auto-arm full-access)
        autoAcceptEditsOptIn: false,
      });
      assert.equal(setRes.defaults.environmentKind, "granted-folder");
      assert.equal(setRes.defaults.folderPath, fs.realpathSync(folderA));
      assert.equal(setRes.defaults.localApprovalMode, "standard");
    } finally {
      store1._disposeTimers();
      await harness1.close();
    }

    // Reopen sidecar with grantedRoot REMOVED (revoked device grant) -> defaults.get must fall back to workspace-only
    const harness2 = await createSidecarHarness({
      appDataDir,
      workspaceId: "ws_s2_def",
      grantedFolders: [],
    });
    const store2 = createCockpitStore(harness2.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await store2.initialize();
      await store2.startNewThreadDraft(harness2.wsId);
      const { defaults: revalidated } = await harness2.host.getComposerDefaults(
        harness2.wsId,
      );
      assert.equal(revalidated.environmentKind, "workspace-only");
      assert.equal(revalidated.folderPath, null);
      assert.ok(revalidated.folderStaleReason);

      const loadedDefaults =
        store2.getSnapshot().defaultsByWorkspace[harness2.wsId];
      assert.equal(loadedDefaults?.environmentKind, "workspace-only");
      assert.equal(loadedDefaults?.folderPath, null);

      // Generation bump (re-pairing workspace with a new token) invalidates prior generation's defaults
      await harness2.host.setComposerDefaults({
        workspaceConnectionId: harness2.wsId,
        providerId: "fake",
        environmentKind: "workspace-only",
      });
      await harness2.connectionRegistry.syncPairedWorkspaces([
        {
          id: harness2.wsId,
          name: "Re-paired Workspace",
          baseUrl: "https://stage1.example",
          token: "oe_user_stage1_rotated",
        },
      ]);
      const { defaults: afterBump } = await harness2.host.getComposerDefaults(
        harness2.wsId,
      );
      assert.equal(afterBump.providerId, null);
    } finally {
      store2._disposeTimers();
      await harness2.close();
    }
  });

  it("clears composeModeByWorkspace, draftComposerByWorkspace, defaultsByWorkspace, and optimisticSendsByThread (including __draft__) on principal_revoked and unpairWorkspace", async () => {
    const harness = await createSidecarHarness({
      workspaceId: "ws_s2_revoke",
      onThreadRpc: async (method) => {
        if (method === "thread.createAndSend") {
          throw new Error("Channel closed during createAndSend");
        }
      },
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      await storeA.startNewThreadDraft(harness.wsId);
      storeA.updateDraftComposer(harness.wsId, { text: "Sensitive draft" });

      // Trigger an unconfirmed optimistic send in __draft__:<wsId>
      await assert.rejects(
        () =>
          storeA.createAndSend({
            workspaceConnectionId: harness.wsId,
            text: "Sensitive optimistic prompt",
          }),
        /Channel closed/,
      );
      assert.equal(
        storeA.getSnapshot().composeModeByWorkspace[harness.wsId],
        "draft",
      );
      assert.ok(storeA.getSnapshot().draftComposerByWorkspace[harness.wsId]);
      assert.ok(storeA.getSnapshot().defaultsByWorkspace[harness.wsId]);
      assert.equal(
        storeA.getSnapshot().optimisticSendsByThread[
          `__draft__:${harness.wsId}`
        ]?.length,
        1,
      );

      // 1. principal_revoked clears Stage 2 workspace state & __draft__ optimistic sends
      harness.pushWorkspaceEvent({
        type: "subscription_reset",
        workspaceConnectionId: harness.wsId,
        subscriptionId: "ws_sub",
        reason: "principal_revoked",
      });
      const afterRevoke = storeA.getSnapshot();
      assert.equal(afterRevoke.composeModeByWorkspace[harness.wsId], undefined);
      assert.equal(afterRevoke.draftComposerByWorkspace[harness.wsId], undefined);
      assert.equal(afterRevoke.defaultsByWorkspace[harness.wsId], undefined);
      assert.equal(
        afterRevoke.optimisticSendsByThread[`__draft__:${harness.wsId}`],
        undefined,
      );

      // 2. unpairWorkspace also clears all Stage 2 workspace state & __draft__ optimistic sends
      await storeA.startNewThreadDraft(harness.wsId);
      storeA.updateDraftComposer(harness.wsId, { text: "Before unpair" });
      await assert.rejects(
        () =>
          storeA.createAndSend({
            workspaceConnectionId: harness.wsId,
            text: "Unconfirmed before unpair",
          }),
        /Channel closed/,
      );
      await storeA.unpairWorkspace(harness.wsId);
      const afterUnpair = storeA.getSnapshot();
      assert.equal(afterUnpair.composeModeByWorkspace[harness.wsId], undefined);
      assert.equal(afterUnpair.draftComposerByWorkspace[harness.wsId], undefined);
      assert.equal(afterUnpair.defaultsByWorkspace[harness.wsId], undefined);
      assert.equal(
        afterUnpair.optimisticSendsByThread[`__draft__:${harness.wsId}`],
        undefined,
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("Fable PR #51: clampDefaultApprovalMode & draft.get/defaults.get never infer accept-edits from full-access or omitted autoAcceptEditsOptIn", async () => {
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "defaults.get") {
          return {
            defaults: {
              workspaceConnectionId: "ws_clamp",
              memberId: "mem_1",
              connectionGeneration: 1,
              providerId: "codex",
              model: null,
              effort: null,
              environmentKind: "granted-folder",
              folderPath: "/tmp/granted",
              preferWorktree: false,
              localApprovalMode: "full-access",
              autoAcceptEditsOptIn: false,
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "draft.get") {
          return {
            draft: {
              workspaceConnectionId: "ws_clamp",
              draftId: "draft_restored_1",
              text: "Restored prompt",
              attachments: [],
              providerId: "codex",
              model: null,
              effort: null,
              environmentKind: "granted-folder",
              folderPath: "/tmp/granted",
              useWorktree: false,
              localApprovalMode: "full-access",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "defaults.set") {
          return {
            defaults: {
              workspaceConnectionId: "ws_clamp",
              memberId: "mem_1",
              connectionGeneration: 1,
              providerId: "codex",
              model: null,
              effort: null,
              environmentKind: String(params["environmentKind"] ?? "workspace-only"),
              folderPath: (params["folderPath"] as string | null) ?? null,
              preferWorktree: Boolean(params["preferWorktree"]),
              localApprovalMode: params["localApprovalMode"] ?? "standard",
              autoAcceptEditsOptIn: Boolean(params["autoAcceptEditsOptIn"]),
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        return {};
      }),
    );

    try {
      await store.startNewThreadDraft("ws_clamp");
      const snapAfterLoad = store.getSnapshot();
      assert.equal(
        snapAfterLoad.defaultsByWorkspace["ws_clamp"]?.localApprovalMode,
        "standard",
      );
      assert.equal(
        snapAfterLoad.defaultsByWorkspace["ws_clamp"]?.autoAcceptEditsOptIn,
        false,
      );
      assert.equal(
        snapAfterLoad.draftComposerByWorkspace["ws_clamp"]?.localApprovalMode,
        "standard",
      );

      // updateRememberedDefaults without autoAcceptEditsOptIn: true must NOT infer opt-in
      const updated = await store.updateRememberedDefaults("ws_clamp", {
        environmentKind: "granted-folder",
        folderPath: "/tmp/granted",
        localApprovalMode: "accept-edits",
      });
      assert.equal(updated.autoAcceptEditsOptIn, false);
      assert.equal(updated.localApprovalMode, "standard");
    } finally {
      store._disposeTimers();
    }
  });

  it("Fable PR #51: retryOptimisticSend reuses exact clientRequestId for idempotent deduplication and dismissOptimisticSend clears unconfirmed bubbles", async () => {
    let failCreatePostCommitOnce = true;
    let failNextSendRpc = false;

    const harness = await createSidecarHarness({
      workspaceId: "ws_retry_opt",
      beforeCreateAndSendResolve: async () => {
        if (failCreatePostCommitOnce) {
          failCreatePostCommitOnce = false;
          throw new Error("Channel closed after createAndSend commit");
        }
      },
      onThreadRpc: async (method) => {
        if (method === "thread.sendTurn" && failNextSendRpc) {
          failNextSendRpc = false;
          throw new Error("Channel closed before sendTurn ack");
        }
      },
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      await storeA.startNewThreadDraft(harness.wsId);

      // 1. Uncertain failure after createAndSend committed -> unconfirmed bubble in __draft__
      await assert.rejects(
        () =>
          storeA.createAndSend({
            workspaceConnectionId: harness.wsId,
            text: "Idempotent createAndSend prompt",
          }),
        /Channel closed/,
      );
      const draftKey = `__draft__:${harness.wsId}`;
      const unconfirmedDraft =
        storeA.getSnapshot().optimisticSendsByThread[draftKey] ?? [];
      assert.equal(unconfirmedDraft.length, 1);
      assert.equal(unconfirmedDraft[0]?.status, "unconfirmed");
      const originalCid = unconfirmedDraft[0]!.clientRequestId;

      // Retry with exact same clientRequestId -> sidecar idempotentHit, zero duplicate threads/turns
      await storeA.retryOptimisticSend(draftKey, originalCid);
      const createCalls = harness.rpcLog.filter(
        (r) => r.method === "thread.createAndSend",
      );
      assert.equal(createCalls.length, 2);
      assert.equal(createCalls[0]?.params["clientRequestId"], originalCid);
      assert.equal(createCalls[1]?.params["clientRequestId"], originalCid);

      const tid = storeA.getSnapshot().activeThreadIdByWorkspace[harness.wsId]!;
      assert.ok(tid);
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[tid]?.[0]?.status === "completed",
      );

      assert.equal(
        storeA.getSnapshot().optimisticSendsByThread[draftKey],
        undefined,
      );
      const hostThreads = await harness.host.listThreads({
        workspaceConnectionId: harness.wsId,
      });
      assert.equal(hostThreads.length, 1);
      const hostSnap = await harness.host.getThreadSnapshot(tid);
      assert.equal(hostSnap.turns.length, 1);
      assert.equal(
        hostSnap.messages.filter((m) => m.role === "user").length,
        1,
      );

      // 2. Uncertain failure on sendTurn -> dismissOptimisticSend clears the unconfirmed bubble
      failNextSendRpc = true;
      await assert.rejects(
        () =>
          storeA.sendTurn({
            threadId: tid,
            text: "Dismissable unconfirmed message",
          }),
        /Channel closed/,
      );
      const optList = storeA.getSnapshot().optimisticSendsByThread[tid] ?? [];
      assert.equal(optList.length, 1);
      assert.equal(optList[0]?.status, "unconfirmed");

      storeA.dismissOptimisticSend(tid, optList[0]!.clientRequestId);
      assert.equal(
        storeA.getSnapshot().optimisticSendsByThread[tid],
        undefined,
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("Fable PR #51: tracks draftEscalationConfirmedById across restored non-business drafts, confirmDraftEscalation, and revocation/send cleanup", async () => {
    const grantedRoot = makeTempDirForStage1("oe-fable-esc-");
    const folderPath = path.join(grantedRoot, "proj");
    fs.mkdirSync(folderPath, { recursive: true });
    const appDataDir = makeTempDirForStage1("oe-fable-esc-db-");

    const harness1 = await createSidecarHarness({
      appDataDir,
      workspaceId: "ws_esc_confirm",
      grantedFolders: [grantedRoot],
    });
    const store1 = createCockpitStore(harness1.makeTransport(), {
      flushIntervalMs: 25,
    });

    const restoredDraftId = "draft-restored-esc-1";
    try {
      await store1.initialize();
      await harness1.host.setComposeDraft({
        workspaceConnectionId: harness1.wsId,
        draftId: restoredDraftId,
        text: "Run in granted folder",
        environmentKind: "granted-folder",
        folderPath,
        localApprovalMode: "standard",
      });
    } finally {
      store1._disposeTimers();
      await harness1.close();
    }

    // Reopen fresh store: restored non-business draft must NOT be pre-confirmed in draftEscalationConfirmedById
    const harness2 = await createSidecarHarness({
      appDataDir,
      workspaceId: "ws_esc_confirm",
      grantedFolders: [grantedRoot],
    });
    const store2 = createCockpitStore(harness2.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await store2.initialize();
      const draft = await store2.startNewThreadDraft(harness2.wsId);
      assert.equal(draft.draftId, restoredDraftId);
      assert.equal(draft.environmentKind, "granted-folder");
      assert.equal(
        Boolean(store2.getSnapshot().draftEscalationConfirmedById[restoredDraftId]),
        false,
      );

      // Without confirmEscalation: true, sidecar rejects escalated folder draft
      await assert.rejects(
        () =>
          store2.createAndSend({
            workspaceConnectionId: harness2.wsId,
            draftId: restoredDraftId,
            text: "Run without confirmation",
            environmentKind: "granted-folder",
            environmentConfig: { cwd: folderPath, folderPath },
          }),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "ESCALATION_CONFIRMATION_REQUIRED",
      );

      // Confirming records confirmation, and createAndSend clears draftEscalationConfirmedById for that draft
      store2.confirmDraftEscalation(restoredDraftId, true);
      assert.equal(
        store2.getSnapshot().draftEscalationConfirmedById[restoredDraftId],
        true,
      );
      const sent = await store2.createAndSend({
        workspaceConnectionId: harness2.wsId,
        draftId: restoredDraftId,
        text: "Run after confirmation",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: folderPath, folderPath },
        confirmEscalation: true,
      });
      await waitUntilStage1(
        () =>
          store2.getSnapshot().turnsByThread[sent.thread.id]?.[0]?.status ===
          "completed",
      );
      assert.equal(
        store2.getSnapshot().draftEscalationConfirmedById[restoredDraftId],
        undefined,
      );

      // Revocation also clears any pending draftEscalationConfirmedById entries
      const nextDraft = await store2.startNewThreadDraft(harness2.wsId);
      store2.confirmDraftEscalation(nextDraft.draftId, true);
      assert.equal(
        store2.getSnapshot().draftEscalationConfirmedById[nextDraft.draftId],
        true,
      );
      harness2.pushWorkspaceEvent({
        type: "subscription_reset",
        workspaceConnectionId: harness2.wsId,
        subscriptionId: "ws_sub",
        reason: "principal_revoked",
      });
      assert.equal(
        store2.getSnapshot().draftEscalationConfirmedById[nextDraft.draftId],
        undefined,
      );
    } finally {
      store2._disposeTimers();
      await harness2.close();
    }
  });
});

describe("Stage 3 Integration & Live / Replay / Snapshot Equivalence", () => {
  it("populates providerCatalogs via provider.listModels on initialize and forces refresh on saveProviderOverrides, saveByokCredential, and removeByokCredential", async () => {
    let fakeDiscoverCalls = 0;
    const fakeCatalogDriver: ProviderDriver = {
      capabilities: {
        id: "fake",
        displayName: "Fake Catalog Driver",
        supportedProfiles: ["business"],
        streaming: true,
        durableResume: false,
        cooperativeInterrupt: true,
        steerWhileRunning: false,
        compaction: false,
        supportsMcpHttp: false,
      },
      async probe() {
        return {
          providerId: "fake",
          available: true,
          version: "2.0.0",
          binaryPath: "fake",
          installed: true,
          authenticated: true,
          checkedAt: new Date().toISOString(),
        };
      },
      async discoverModels(): Promise<ProviderDiscoveryResult> {
        fakeDiscoverCalls += 1;
        return {
          health: {
            available: true,
            version: "2.0.0",
            binaryPath: "fake",
            installed: true,
            authenticated: true,
            usable: true,
          },
          models: [
            {
              id: `fake-model-v${fakeDiscoverCalls}`,
              provider: "fake",
              label: `Fake Model v${fakeDiscoverCalls}`,
              ready: true,
              supportsEffort: true,
            },
          ],
          defaultModel: `fake-model-v${fakeDiscoverCalls}`,
          reasoningLevels: [
            { value: "low", label: "Low" },
            { value: "medium", label: "Medium" },
            { value: "high", label: "High" },
          ],
          defaultReasoningEffort: "medium",
          source: "live",
        };
      },
      async startOrResumeSession(params, emit) {
        return {
          sessionId: params.sessionId,
          remoteSessionId: null,
          providerVersion: "2.0.0",
          async sendTurn(input) {
            emit({ type: "turn_started", turnId: input.turnId });
            emit({ type: "assistant_delta", turnId: input.turnId, delta: "ok" });
            emit({ type: "turn_completed", turnId: input.turnId, finalText: "ok" });
            return { accepted: true as const };
          },
          async interrupt() {},
          async resolveInteraction() {},
          async close() {},
        };
      },
    };

    const registry = new ProviderRegistry({
      extraDrivers: [fakeCatalogDriver],
    });
    const harness = await createSidecarHarness({
      workspaceId: "ws_s3_catalog",
      providerRegistry: registry,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      // Bootstrap provider.list triggers non-blocking refreshProviderCatalog()
      await waitUntilStage1(() =>
        Boolean(storeA.getSnapshot().providerCatalogs["fake"]),
      );
      const initialCatalog = storeA.getSnapshot().providerCatalogs["fake"];
      assert.equal(initialCatalog?.models[0]?.id, "fake-model-v1");
      assert.equal(initialCatalog?.reasoningLevels.length, 3);
      assert.ok(
        harness.rpcLog.some((r) => r.method === "provider.listModels"),
      );

      // Explicit refreshProviderCatalog(providerId, forceRefresh: true) refreshes catalog
      await storeA.refreshProviderCatalog("fake", true);
      assert.equal(
        storeA.getSnapshot().providerCatalogs["fake"]?.models[0]?.id,
        "fake-model-v2",
      );

      const logLen1 = harness.rpcLog.length;
      await storeA.saveProviderOverrides({ codex: "/custom/codex" });
      assert.ok(
        harness.rpcLog
          .slice(logLen1)
          .some(
            (r) =>
              r.method === "provider.listModels" &&
              r.params["forceRefresh"] === true,
          ),
      );

      const logLen2 = harness.rpcLog.length;
      await storeA.saveByokCredential("openai", "sk-test-byok-1234");
      assert.ok(
        harness.rpcLog
          .slice(logLen2)
          .some(
            (r) =>
              r.method === "provider.listModels" &&
              r.params["forceRefresh"] === true,
          ),
      );

      const logLen3 = harness.rpcLog.length;
      await storeA.removeByokCredential("openai");
      assert.ok(
        harness.rpcLog
          .slice(logLen3)
          .some(
            (r) =>
              r.method === "provider.listModels" &&
              r.params["forceRefresh"] === true,
          ),
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("clears model & effort on provider switch and preserves explicit null ('Default') resets through sendTurn and enqueueFollowUp to SQLite turns", async () => {
    const makeFakeWithId = (id: string) =>
      new FakeDriver({ id, chunkDelayMs: 10 });
    const registry = new ProviderRegistry({
      extraDrivers: [makeFakeWithId("fake-a"), makeFakeWithId("fake-b")],
    });
    const harness = await createSidecarHarness({
      workspaceId: "ws_s3_null",
      providerRegistry: registry,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const created = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        providerId: "fake-a",
        model: "alpha-1",
        effort: "high",
        text: "Initial turn on fake-a",
      });
      const tid = created.thread.id;
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[tid]?.[0]?.status === "completed",
      );

      // 1. Set explicit model & effort on fake-a, then switch to fake-b -> model & effort MUST clear to null
      storeA.setThreadComposerSelection(tid, {
        providerId: "fake-a",
        model: "alpha-2",
        effort: "high",
      });
      assert.equal(
        storeA.getSnapshot().composerSelectionByThreadId[tid]?.model,
        "alpha-2",
      );
      storeA.setThreadComposerSelection(tid, { providerId: "fake-b" });
      const switchedSel = storeA.getSnapshot().composerSelectionByThreadId[tid];
      assert.equal(switchedSel?.providerId, "fake-b");
      assert.equal(switchedSel?.model, null);
      assert.equal(switchedSel?.effort, null);

      // 2. Set explicit model & effort on fake-b and run Turn 2, then reset both back to explicit null ("Default")
      storeA.setThreadComposerSelection(tid, {
        model: "beta-1",
        effort: "medium",
      });
      await storeA.sendTurn({
        threadId: tid,
        text: "[delay:40]Turn 2 explicit beta",
        providerId: "fake-b",
        model: "beta-1",
        effort: "medium",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[tid]?.[1]?.status === "completed",
      );

      storeA.setThreadComposerSelection(tid, { model: null, effort: null });
      const resetSel = storeA.getSnapshot().composerSelectionByThreadId[tid];
      assert.equal(resetSel?.model, null);
      assert.equal(resetSel?.effort, null);

      // Send Turn 3 with explicit model: null, effort: null AND enqueue Turn 4 with explicit modelOverride: null, effort: null
      await storeA.sendTurn({
        threadId: tid,
        text: "[delay:60]Turn 3 reset to default",
        providerId: "fake-b",
        model: null,
        effort: null,
      });
      await storeA.enqueueFollowUp({
        threadId: tid,
        text: "Turn 4 queued reset to default",
        providerId: "fake-b",
        modelOverride: null,
        effort: null,
      });

      await waitUntilStage1(
        () =>
          (storeA.getSnapshot().turnsByThread[tid]?.length ?? 0) === 4 &&
          storeA.getSnapshot().turnsByThread[tid]?.[3]?.status === "completed",
      );

      const sendRpcs = harness.rpcLog.filter(
        (r) => r.method === "thread.sendTurn",
      );
      const resetSendRpc = sendRpcs[sendRpcs.length - 1];
      assert.equal(resetSendRpc?.params["model"], null);
      assert.equal(resetSendRpc?.params["effort"], null);

      const enqueueRpc = harness.rpcLog.find(
        (r) => r.method === "thread.enqueueFollowUp",
      );
      assert.equal(enqueueRpc?.params["modelOverride"], null);
      assert.equal(enqueueRpc?.params["effort"], null);

      const snap = await harness.host.getThreadSnapshot(tid);
      assert.equal(snap.turns[1]?.providerId, "fake-b");
      assert.equal(snap.turns[1]?.model, "beta-1");
      assert.equal(snap.turns[1]?.effort, "medium");

      assert.equal(snap.turns[2]?.providerId, "fake-b");
      assert.equal(snap.turns[2]?.model, null);
      assert.equal(snap.turns[2]?.effort, null);

      assert.equal(snap.turns[3]?.providerId, "fake-b");
      assert.equal(snap.turns[3]?.model, null);
      assert.equal(snap.turns[3]?.effort, null);
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("isolates dirty composerSelectionByThreadId from queued_follow_up drains and matches Live/Replay/Snapshot on ThreadTurn.{providerId, model, effort}", async () => {
    const registry = new ProviderRegistry({
      extraDrivers: [
        new FakeDriver({ id: "fake-a", chunkDelayMs: 60 }),
        new FakeDriver({ id: "fake-b", chunkDelayMs: 10 }),
      ],
    });
    const harness = await createSidecarHarness({
      workspaceId: "ws_s3_iso",
      providerRegistry: registry,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const first = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        providerId: "fake-a",
        model: "model-alpha",
        effort: "low",
        text: "[chunks:First|Turn|Slow][delay:60]",
      });
      const tid = first.thread.id;
      const initialEmptySnap: ThreadSnapshot = {
        thread: first.thread,
        viewState: {
          threadId: tid,
          draftText: "",
          lastReadSeq: 0,
          scrollOffset: 0,
          contextRailOpen: false,
          updatedAt: first.thread.createdAt,
        },
        messages: [],
        turns: [],
        interactions: [],
        queuedInputs: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        providerSessions: [],
        lastSeq: 0,
        hasMoreMessages: false,
        oldestMessageSeq: null,
      };

      // Queue follow-up on fake-b with distinct modelOverride & effort while Turn 1 runs
      await storeA.enqueueFollowUp({
        threadId: tid,
        text: "Queued turn on fake-b",
        providerId: "fake-b",
        modelOverride: "model-beta",
        effort: "high",
      });

      // User edits composerSelectionByThreadId (dirty: true) for their next turn while Turn 1 is still running
      storeA.setThreadComposerSelection(tid, {
        providerId: "fake-a",
        model: "model-next-dirty",
        effort: "medium",
      });

      await waitUntilStage1(() => {
        const turns = storeA.getSnapshot().turnsByThread[tid] ?? [];
        return (
          turns.length === 2 &&
          turns[0]?.status === "completed" &&
          turns[1]?.status === "completed"
        );
      });

      // Dirty composerSelectionByThreadId[tid] must remain untouched by the queued_follow_up drain
      const sel = storeA.getSnapshot().composerSelectionByThreadId[tid];
      assert.deepEqual(sel, {
        providerId: "fake-a",
        model: "model-next-dirty",
        effort: "medium",
        dirty: true,
      });

      // Live (State A) == Replay (State B) == Fresh SQLite Snapshot (State C) including ThreadTurn.{providerId, model, effort}
      const eq = await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: tid,
        initialSnapshot: initialEmptySnap,
        isVisibleActiveThread: true,
      });
      assert.equal(eq.viewC.turns[0]?.providerId, "fake-a");
      assert.equal(eq.viewC.turns[0]?.model, "model-alpha");
      assert.equal(eq.viewC.turns[0]?.effort, "low");
      assert.equal(eq.viewC.turns[1]?.providerId, "fake-b");
      assert.equal(eq.viewC.turns[1]?.model, "model-beta");
      assert.equal(eq.viewC.turns[1]?.effort, "high");

      // Snapshot reload (loadThread) must also preserve dirty composerSelectionByThreadId
      await storeA.loadThread(tid);
      assert.deepEqual(storeA.getSnapshot().composerSelectionByThreadId[tid], {
        providerId: "fake-a",
        model: "model-next-dirty",
        effort: "medium",
        dirty: true,
      });
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });

  it("isolates clean (dirty: false) and dirty (dirty: true) composerSelectionByThreadId from queued_follow_up drains across live thread_updated/turn_accepted, gap replay, and snapshot reload", async () => {
    const baseThreadClean = makeThread({
      id: "th_clean",
      providerId: "codex",
      model: "o3",
      effort: "high",
      environmentConfig: { providerId: "codex", model: "o3", effort: "high" },
      lastSeq: 1,
    });
    const baseThreadDirty = makeThread({
      id: "th_dirty",
      providerId: "codex",
      model: "o3",
      effort: "high",
      environmentConfig: { providerId: "codex", model: "o3", effort: "high" },
      lastSeq: 1,
    });
    const turn1Clean = makeTurn({
      id: "turn_clean_1",
      threadId: "th_clean",
      turnSeq: 1,
      triggerKind: "user_message",
      providerId: "codex",
      model: "o3",
      effort: "high",
    });
    const turn1Dirty = makeTurn({
      id: "turn_dirty_1",
      threadId: "th_dirty",
      turnSeq: 1,
      triggerKind: "user_message",
      providerId: "codex",
      model: "o3",
      effort: "high",
    });

    const queuedThreadClean = makeThread({
      id: "th_clean",
      title: "Queued follow-up title",
      providerId: "claude",
      model: "sonnet",
      effort: "low",
      environmentConfig: { providerId: "claude", model: "sonnet", effort: "low" },
      lastSeq: 3,
    });
    const queuedTurnClean = makeTurn({
      id: "turn_clean_2",
      threadId: "th_clean",
      turnSeq: 2,
      status: "running",
      triggerKind: "queued_follow_up",
      providerId: "claude",
      model: "sonnet",
      effort: "low",
    });
    const queuedThreadDirty = makeThread({
      id: "th_dirty",
      providerId: "claude",
      model: "sonnet",
      effort: "low",
      environmentConfig: { providerId: "claude", model: "sonnet", effort: "low" },
      lastSeq: 3,
    });
    const queuedTurnDirty = makeTurn({
      id: "turn_dirty_2",
      threadId: "th_dirty",
      turnSeq: 2,
      status: "running",
      triggerKind: "queued_follow_up",
      providerId: "claude",
      model: "sonnet",
      effort: "low",
    });

    const userThreadClean = makeThread({
      id: "th_clean",
      providerId: "gemini",
      model: "gemini-2.5-pro",
      effort: "medium",
      environmentConfig: {
        providerId: "gemini",
        model: "gemini-2.5-pro",
        effort: "medium",
      },
      lastSeq: 5,
    });
    const userTurnClean = makeTurn({
      id: "turn_clean_3",
      threadId: "th_clean",
      turnSeq: 3,
      status: "completed",
      triggerKind: "user_message",
      providerId: "gemini",
      model: "gemini-2.5-pro",
      effort: "medium",
    });

    let cleanSnap = {
      ...makeSnapshot(baseThreadClean, 1),
      turns: [turn1Clean],
    };
    let dirtySnap = {
      ...makeSnapshot(baseThreadDirty, 1),
      turns: [turn1Dirty],
    };
    let cleanGapResult: ThreadSubscribeResult = makeSubscribeResult(cleanSnap);
    let dirtyGapResult: ThreadSubscribeResult = makeSubscribeResult(dirtySnap);

    const streamListeners = new Map<string, (ev: ThreadStreamEvent) => void>();

    const transport = makeMockTransport(
      async (method, params, onEvent) => {
        if (method === "workspace.listThreads") {
          return { threads: [baseThreadClean, baseThreadDirty] };
        }
        if (method === "thread.subscribe") {
          const tid = String(params["threadId"]);
          if (onEvent) {
            streamListeners.set(tid, onEvent as (ev: ThreadStreamEvent) => void);
          }
          return tid === "th_clean" ? cleanGapResult : dirtyGapResult;
        }
        if (method === "thread.get") {
          const tid = String(params["threadId"]);
          return { snapshot: tid === "th_clean" ? cleanSnap : dirtySnap };
        }
        if (method === "thread.markRead") {
          return { ok: true };
        }
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_north",
            name: "North",
            baseUrl: "http://127.0.0.1:8787",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
      },
    );

    const makeUserMessage = (
      tid: string,
      turnId: string,
      msgId: string,
      seq: number,
      text: string,
    ) => ({
      id: msgId,
      threadId: tid,
      turnId,
      role: "user" as const,
      content: { text },
      attachments: [],
      blobPath: null,
      seq,
      eventSeq: seq,
      finalized: true,
      createdAt: "2026-12-18T00:00:02.500Z",
      updatedAt: "2026-12-18T00:00:02.500Z",
    });

    const store = createCockpitStore(transport, { flushIntervalMs: 25 });
    const storeFresh = createCockpitStore(transport, { flushIntervalMs: 25 });

    try {
      await store.subscribeThread("th_clean");
      await store.subscribeThread("th_dirty");

      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_clean"], {
        providerId: "codex",
        model: "o3",
        effort: "high",
        dirty: false,
      });

      // Dirty selection on th_dirty
      store.setThreadComposerSelection("th_dirty", {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
      });
      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_dirty"], {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
        dirty: true,
      });

      // 1. Live thread_updated (metadata + title) + turn_accepted for queued_follow_up
      const pushQueuedDrain = (
        tid: string,
        updatedThread: ThreadSummary,
        acceptedTurn: ThreadTurn,
        reason: "metadata" | "title",
      ) => {
        const listener = streamListeners.get(tid);
        assert.ok(listener);
        listener({
          type: "thread_event",
          threadId: tid,
          subscriptionId: `sub_${tid}`,
          payload: {
            threadId: tid,
            seq: 2,
            eventId: `ev_${tid}_2`,
            turnId: acceptedTurn.id,
            providerSessionId: null,
            createdAt: "2026-12-18T00:00:02.000Z",
            kind: "thread_updated",
            payload: {
              thread: updatedThread,
              reason,
              triggerKind: "queued_follow_up",
            },
          },
        });
        listener({
          type: "thread_event",
          threadId: tid,
          subscriptionId: `sub_${tid}`,
          payload: {
            threadId: tid,
            seq: 3,
            eventId: `ev_${tid}_3`,
            turnId: acceptedTurn.id,
            providerSessionId: null,
            createdAt: "2026-12-18T00:00:02.500Z",
            kind: "turn_accepted",
            payload: {
              turnId: acceptedTurn.id,
              turnSeq: acceptedTurn.turnSeq,
              userMessageId: `msg_${tid}_2`,
              text: "Queued follow-up",
              turn: acceptedTurn,
              userMessage: makeUserMessage(
                tid,
                acceptedTurn.id,
                `msg_${tid}_2`,
                2,
                "Queued follow-up",
              ),
            },
          },
        });
      };

      pushQueuedDrain("th_clean", queuedThreadClean, queuedTurnClean, "title");
      pushQueuedDrain("th_dirty", queuedThreadDirty, queuedTurnDirty, "metadata");

      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_clean"], {
        providerId: "codex",
        model: "o3",
        effort: "high",
        dirty: false,
      });
      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_dirty"], {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
        dirty: true,
      });

      // 2. Snapshot reload (loadThread) when latest turn is queued_follow_up
      cleanSnap = {
        ...makeSnapshot(queuedThreadClean, 3),
        turns: [turn1Clean, queuedTurnClean],
      };
      dirtySnap = {
        ...makeSnapshot(queuedThreadDirty, 3),
        turns: [turn1Dirty, queuedTurnDirty],
      };
      await store.loadThread("th_clean");
      await store.loadThread("th_dirty");

      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_clean"], {
        providerId: "codex",
        model: "o3",
        effort: "high",
        dirty: false,
      });
      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_dirty"], {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
        dirty: true,
      });

      // 3. Gap replay via subscribeThread (gapDetected: true + replay events seq 4..5)
      const queuedTurnClean2 = makeTurn({
        id: "turn_clean_2b",
        threadId: "th_clean",
        turnSeq: 2,
        status: "completed",
        triggerKind: "queued_follow_up",
        providerId: "claude",
        model: "sonnet",
        effort: "low",
      });
      const queuedThreadCleanGap = makeThread({
        ...queuedThreadClean,
        lastSeq: 5,
      });
      cleanSnap = {
        ...makeSnapshot(queuedThreadClean, 3),
        turns: [turn1Clean, queuedTurnClean2],
      };
      cleanGapResult = makeSubscribeResult(cleanSnap, {
        gapDetected: true,
        events: [
          {
            threadId: "th_clean",
            seq: 4,
            eventId: "ev_clean_4",
            turnId: "turn_clean_2b",
            providerSessionId: null,
            createdAt: "2026-12-18T00:00:04.000Z",
            kind: "thread_updated",
            payload: {
              thread: queuedThreadCleanGap,
              reason: "metadata",
              triggerKind: "queued_follow_up",
            },
          },
          {
            threadId: "th_clean",
            seq: 5,
            eventId: "ev_clean_5",
            turnId: "turn_clean_2b",
            providerSessionId: null,
            createdAt: "2026-12-18T00:00:04.500Z",
            kind: "turn_accepted",
            payload: {
              turnId: "turn_clean_2b",
              turnSeq: queuedTurnClean2.turnSeq,
              userMessageId: "msg_clean_2b",
              text: "Queued follow-up gap replay",
              turn: queuedTurnClean2,
              userMessage: makeUserMessage(
                "th_clean",
                "turn_clean_2b",
                "msg_clean_2b",
                3,
                "Queued follow-up gap replay",
              ),
            },
          },
        ],
      });
      dirtyGapResult = makeSubscribeResult(dirtySnap, {
        gapDetected: true,
        events: [
          {
            threadId: "th_dirty",
            seq: 4,
            eventId: "ev_dirty_4",
            turnId: "turn_dirty_2",
            providerSessionId: null,
            createdAt: "2026-12-18T00:00:04.000Z",
            kind: "thread_updated",
            payload: {
              thread: makeThread({ ...queuedThreadDirty, lastSeq: 5 }),
              reason: "metadata",
              triggerKind: "queued_follow_up",
            },
          },
        ],
      });

      await store.subscribeThread("th_clean");
      await store.subscribeThread("th_dirty");

      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_clean"], {
        providerId: "codex",
        model: "o3",
        effort: "high",
        dirty: false,
      });
      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_dirty"], {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
        dirty: true,
      });

      // 4. First load on a fresh store (no existingSelection) initializes from snapshot.thread
      await storeFresh.subscribeThread("th_clean");
      assert.deepEqual(
        storeFresh.getSnapshot().composerSelectionByThreadId["th_clean"],
        {
          providerId: "claude",
          model: "sonnet",
          effort: "low",
          dirty: false,
        },
      );

      // 5. Subsequent normal user turn (triggerKind !== "queued_follow_up") syncs clean selection on reload,
      //    while dirty selection on th_dirty remains isolated
      cleanSnap = {
        ...makeSnapshot(userThreadClean, 5),
        turns: [turn1Clean, queuedTurnClean2, userTurnClean],
      };
      dirtySnap = {
        ...makeSnapshot(
          makeThread({
            ...userThreadClean,
            id: "th_dirty",
          }),
          5,
        ),
        turns: [
          turn1Dirty,
          queuedTurnDirty,
          makeTurn({
            ...userTurnClean,
            id: "turn_dirty_3",
            threadId: "th_dirty",
          }),
        ],
      };
      await store.loadThread("th_clean");
      await store.loadThread("th_dirty");

      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_clean"], {
        providerId: "gemini",
        model: "gemini-2.5-pro",
        effort: "medium",
        dirty: false,
      });
      assert.deepEqual(store.getSnapshot().composerSelectionByThreadId["th_dirty"], {
        providerId: "codex",
        model: "gpt-5",
        effort: "medium",
        dirty: true,
      });
    } finally {
      store._disposeTimers();
      storeFresh._disposeTimers();
    }
  });

  it("isolates clean (dirty: false) composerSelectionByThreadId from queued_follow_up drains in live sidecar, replay, and loadThread snapshot reload", async () => {
    const registry = new ProviderRegistry({
      extraDrivers: [
        new FakeDriver({ id: "fake-a", chunkDelayMs: 60 }),
        new FakeDriver({ id: "fake-b", chunkDelayMs: 10 }),
      ],
    });
    const harness = await createSidecarHarness({
      workspaceId: "ws_s3_iso_clean",
      providerRegistry: registry,
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });
    const storeReplay = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const first = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        providerId: "fake-a",
        model: "model-alpha",
        effort: "low",
        text: "[chunks:First|Turn|Slow][delay:60]",
      });
      const tid = first.thread.id;
      const initialEmptySnap: ThreadSnapshot = {
        thread: first.thread,
        viewState: {
          threadId: tid,
          draftText: "",
          lastReadSeq: 0,
          scrollOffset: 0,
          contextRailOpen: false,
          updatedAt: first.thread.createdAt,
        },
        messages: [],
        turns: [],
        interactions: [],
        queuedInputs: [],
        records: [],
        toolExecutions: [],
        toolCalls: [],
        providerSessions: [],
        lastSeq: 0,
        hasMoreMessages: false,
        oldestMessageSeq: null,
      };

      assert.deepEqual(storeA.getSnapshot().composerSelectionByThreadId[tid], {
        providerId: "fake-a",
        model: "model-alpha",
        effort: "low",
        dirty: false,
      });

      // Enqueue a follow-up override while composerSelectionByThreadId[tid] stays clean (dirty: false)
      await storeA.enqueueFollowUp({
        threadId: tid,
        text: "Queued turn on fake-b",
        providerId: "fake-b",
        modelOverride: "model-beta",
        effort: "high",
      });

      await waitUntilStage1(() => {
        const turns = storeA.getSnapshot().turnsByThread[tid] ?? [];
        return (
          turns.length === 2 &&
          turns[0]?.status === "completed" &&
          turns[1]?.status === "completed"
        );
      });

      // Live: clean composerSelectionByThreadId[tid] must remain on fake-a/model-alpha/low
      assert.deepEqual(storeA.getSnapshot().composerSelectionByThreadId[tid], {
        providerId: "fake-a",
        model: "model-alpha",
        effort: "low",
        dirty: false,
      });

      // Snapshot reload (loadThread) must preserve clean composerSelectionByThreadId[tid]
      await storeA.loadThread(tid);
      assert.deepEqual(storeA.getSnapshot().composerSelectionByThreadId[tid], {
        providerId: "fake-a",
        model: "model-alpha",
        effort: "low",
        dirty: false,
      });

      // Replay from initialEmptySnap must also preserve clean composerSelectionByThreadId[tid]
      storeReplay._applySnapshotForTest(initialEmptySnap);
      let afterSeq = 0;
      let hasMore = true;
      while (hasMore) {
        const page = await harness.host.getEvents({
          threadId: tid,
          afterSeq,
          limit: 50,
        });
        for (const ev of page.events) {
          storeReplay._injectStreamEventForTest({
            type: "thread_event",
            threadId: tid,
            subscriptionId: "replay_clean",
            payload: ev,
          });
        }
        hasMore = page.hasMore;
        if (page.nextAfterSeq <= afterSeq) break;
        afterSeq = page.nextAfterSeq;
      }
      assert.deepEqual(
        storeReplay.getSnapshot().composerSelectionByThreadId[tid],
        {
          providerId: "fake-a",
          model: "model-alpha",
          effort: "low",
          dirty: false,
        },
      );

      await replayAndVerifyEquivalence({
        harness,
        storeA,
        threadId: tid,
        initialSnapshot: initialEmptySnap,
        isVisibleActiveThread: true,
      });
    } finally {
      storeA._disposeTimers();
      storeReplay._disposeTimers();
      await harness.close();
    }
  });

  it("clears composerSelectionByThreadId on principal_revoked and unpairWorkspace", async () => {
    const harness = await createSidecarHarness({
      workspaceId: "ws_s3_rev",
    });
    const storeA = createCockpitStore(harness.makeTransport(), {
      flushIntervalMs: 25,
    });

    try {
      await storeA.initialize();
      const t1 = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "Turn before principal_revoked",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[t1.thread.id]?.[0]?.status ===
          "completed",
      );
      storeA.setThreadComposerSelection(t1.thread.id, {
        providerId: "fake",
        model: "m-1",
        effort: "high",
      });
      assert.ok(storeA.getSnapshot().composerSelectionByThreadId[t1.thread.id]);

      // 1. principal_revoked clears composerSelectionByThreadId for revoked thread
      harness.pushWorkspaceEvent({
        type: "subscription_reset",
        workspaceConnectionId: harness.wsId,
        subscriptionId: "ws_sub",
        reason: "principal_revoked",
      });
      assert.equal(
        storeA.getSnapshot().composerSelectionByThreadId[t1.thread.id],
        undefined,
      );

      // 2. unpairWorkspace also clears composerSelectionByThreadId for all threads of that workspace
      const t2 = await storeA.createAndSend({
        workspaceConnectionId: harness.wsId,
        text: "Turn before unpairWorkspace",
      });
      await waitUntilStage1(
        () =>
          storeA.getSnapshot().turnsByThread[t2.thread.id]?.[0]?.status ===
          "completed",
      );
      storeA.setThreadComposerSelection(t2.thread.id, {
        providerId: "fake",
        model: "m-2",
        effort: "low",
      });
      assert.ok(storeA.getSnapshot().composerSelectionByThreadId[t2.thread.id]);

      await storeA.unpairWorkspace(harness.wsId);
      assert.equal(
        storeA.getSnapshot().composerSelectionByThreadId[t2.thread.id],
        undefined,
      );
    } finally {
      storeA._disposeTimers();
      await harness.close();
    }
  });
});

describe("M2A: Multi-Repo Store, Scoped Folder Grants, Attention Deduplication & Search Scoping", () => {
  it("deduplicates attention count across parent + child threads strictly from each thread's own state", () => {
    const parentIdleWithAggregatedChild = makeThread({
      id: "th_parent_idle",
      status: "idle",
      pendingInteractionCount: 0,
      unreadCount: 0,
      isLead: true,
      childCount: 1,
      aggregatedWaitingCount: 2,
    });
    const waitingChild = makeThread({
      id: "th_child_wait",
      parentThreadId: "th_parent_idle",
      status: "waiting_interaction",
      pendingInteractionCount: 1,
      unreadCount: 0,
    });
    const multiSignalChild = makeThread({
      id: "th_child_multi",
      parentThreadId: "th_parent_idle",
      status: "failed",
      pendingInteractionCount: 2,
      unreadCount: 4,
    });

    assert.equal(isAttentionThread(parentIdleWithAggregatedChild), false);
    assert.equal(isAttentionThread(waitingChild), true);
    assert.equal(isAttentionThread(multiSignalChild), true);

    const stateOnlyChildWaiting: Pick<
      CockpitState,
      "threadsById" | "interactionsByThread" | "approvalsByWorkspaceId" | "approvals"
    > = {
      threadsById: {
        [parentIdleWithAggregatedChild.id]: parentIdleWithAggregatedChild,
        [waitingChild.id]: waitingChild,
      },
      interactionsByThread: {},
      approvalsByWorkspaceId: {},
      approvals: [],
    };
    assert.equal(getTotalAttentionCount(stateOnlyChildWaiting), 1);

    const parentWithOwnUnread = makeThread({
      ...parentIdleWithAggregatedChild,
      unreadCount: 1,
    });
    const stateParentAndTwoChildren: Pick<
      CockpitState,
      "threadsById" | "interactionsByThread" | "approvalsByWorkspaceId" | "approvals"
    > = {
      threadsById: {
        [parentWithOwnUnread.id]: parentWithOwnUnread,
        [waitingChild.id]: waitingChild,
        [multiSignalChild.id]: multiSignalChild,
      },
      interactionsByThread: {},
      approvalsByWorkspaceId: {},
      approvals: [],
    };
    assert.equal(getTotalAttentionCount(stateParentAndTwoChildren), 3);
  });

  it("hasThreadChangesPanel surfaces Changes tab for 0-primary parent threads with active code children", () => {
    const zeroPrimaryParent = makeThread({
      id: "th_lead_zero",
      isLead: true,
      environmentKind: "granted-folder",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "folder-read",
      },
      environmentConfig: { zeroPrimary: true, cwd: "" },
    });
    const codeChild = makeThread({
      id: "th_child_wt",
      parentThreadId: "th_lead_zero",
      environmentKind: "git-worktree",
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
      },
    });
    const archivedCodeChild = makeThread({
      ...codeChild,
      id: "th_child_arch",
      archivedAt: "2026-12-19T00:00:00.000Z",
    });

    assert.equal(hasCodePanelCapability(zeroPrimaryParent), false);
    assert.equal(hasThreadChangesPanel(zeroPrimaryParent, []), false);
    assert.equal(
      hasThreadChangesPanel(zeroPrimaryParent, [archivedCodeChild]),
      false,
    );
    assert.equal(
      hasThreadChangesPanel(zeroPrimaryParent, [archivedCodeChild, codeChild]),
      true,
    );
  });

  it("passes (activeWorkspaceId, activeMemberId) to folder grant IPCs and isolates repos/folders per workspace", async () => {
    const grantCalls: Array<{
      op: string;
      path?: string | undefined;
      ws?: string | undefined;
      member?: string | undefined;
    }> = [];
    const foldersByScope = new Map<string, string[]>([
      ["ws_a:mem_a", ["/repos/alpha"]],
      ["ws_b:mem_b", ["/repos/beta"]],
    ]);
    const repoA: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "wrep_a",
        workspaceConnectionId: "ws_a",
        kind: "git",
        name: "Alpha",
        shortTag: "alpha",
        normalizedRemoteUrl: "github.com/org/alpha",
        scmHost: "github.com",
        externalRepoFullName: "org/alpha",
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };
    const repoB: WorkspaceRepositoryWithCheckout = {
      repository: {
        ...repoA.repository,
        id: "wrep_b",
        workspaceConnectionId: "ws_b",
        name: "Beta",
        shortTag: "beta",
      },
      checkouts: [],
      activeCheckout: null,
    };

    const connections: WorkspaceConnection[] = [
      {
        id: "ws_a",
        kind: "paired",
        name: "Workspace A",
        baseUrl: "https://a.example",
        installationId: "inst_a",
        memberId: "mem_a",
        memberRole: "owner",
        generation: 1,
        status: "connected",
      },
      {
        id: "ws_b",
        kind: "paired",
        name: "Workspace B",
        baseUrl: "https://b.example",
        installationId: "inst_b",
        memberId: "mem_b",
        memberRole: "editor",
        generation: 1,
        status: "connected",
      },
    ];

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (method === "connection.list") return { connections };
          if (method === "provider.list") return { providers: [] };
          if (method === "thread.list") return { threads: [] };
          if (method === "workspace.subscribe") {
            return {
              subscriptionId: `wsub_${String(params["workspaceConnectionId"])}`,
              epoch: 1,
              threads: [],
            };
          }
          if (method === "repo.list") {
            return {
              repositories:
                params["workspaceConnectionId"] === "ws_b" ? [repoB] : [repoA],
            };
          }
          return {};
        },
        {
          pickDirectory: async () => "/repos/alpha-extra",
          listGrantedFolders: async (ws, member) => {
            grantCalls.push({ op: "list", ws, member });
            return foldersByScope.get(`${ws ?? ""}:${member ?? ""}`) ?? [];
          },
          addGrantedFolder: async (folderPath, ws, member) => {
            grantCalls.push({ op: "add", path: folderPath, ws, member });
            const key = `${ws ?? ""}:${member ?? ""}`;
            const next = [...(foldersByScope.get(key) ?? []), folderPath];
            foldersByScope.set(key, next);
            return next;
          },
          removeGrantedFolder: async (folderPath, ws, member) => {
            grantCalls.push({ op: "remove", path: folderPath, ws, member });
            const key = `${ws ?? ""}:${member ?? ""}`;
            const next = (foldersByScope.get(key) ?? []).filter(
              (p) => p !== folderPath,
            );
            foldersByScope.set(key, next);
            return next;
          },
        },
      ),
    );

    try {
      await store.initialize();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_a");
      assert.deepEqual(store.getSnapshot().grantedFolders, ["/repos/alpha"]);
      assert.deepEqual(
        store.getSnapshot().workspaceRepositories.map((r) => r.repository.id),
        ["wrep_a"],
      );
      assert.ok(
        grantCalls.some(
          (c) => c.op === "list" && c.ws === "ws_a" && c.member === "mem_a",
        ),
      );

      await store.addGrantedFolder();
      assert.deepEqual(store.getSnapshot().grantedFolders, [
        "/repos/alpha",
        "/repos/alpha-extra",
      ]);
      assert.ok(
        grantCalls.some(
          (c) =>
            c.op === "add" &&
            c.path === "/repos/alpha-extra" &&
            c.ws === "ws_a" &&
            c.member === "mem_a",
        ),
      );

      await store.selectWorkspace("ws_b");
      assert.deepEqual(store.getSnapshot().grantedFolders, ["/repos/beta"]);
      assert.deepEqual(
        store.getSnapshot().workspaceRepositories.map((r) => r.repository.id),
        ["wrep_b"],
      );

      await store.removeGrantedFolder("/repos/beta");
      assert.deepEqual(store.getSnapshot().grantedFolders, []);
      assert.ok(
        grantCalls.some(
          (c) =>
            c.op === "remove" &&
            c.path === "/repos/beta" &&
            c.ws === "ws_b" &&
            c.member === "mem_b",
        ),
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("supports repo registry actions, ghProbe/ghList/ghClone, sidebarGroupMode, environmentSelection, subthread helpers, string error surfacing, and searchThreads workspace scoping", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const repoEntry: WorkspaceRepositoryWithCheckout = {
      repository: {
        id: "wrep_1",
        workspaceConnectionId: "ws_north",
        kind: "git",
        name: "OwnEverything",
        shortTag: "oe",
        normalizedRemoteUrl: "github.com/owneverythingai/owneverything",
        scmHost: "github.com",
        externalRepoFullName: "owneverythingai/owneverything",
        externalRepoId: null,
        archivedAt: null,
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
      },
      checkouts: [],
      activeCheckout: null,
    };
    let reposList: WorkspaceRepositoryWithCheckout[] = [];

    const parentThread = makeThread({
      id: "th_parent",
      workspaceConnectionId: "ws_north",
      title: "Coordinate release",
      isLead: true,
    });
    const childThread = makeThread({
      id: "th_child_1",
      parentThreadId: "th_parent",
      workspaceConnectionId: "ws_north",
      title: "Fix API",
      environmentKind: "git-worktree",
      executionPolicy: {
        workspaceAuthority: parentThread.executionPolicy.workspaceAuthority,
        capabilityProfile: "code-execution",
        localApprovalMode: "accept-edits",
      },
    });

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_north",
                kind: "paired",
                name: "Northstar",
                baseUrl: "https://north.example",
                installationId: "inst_1",
                memberId: "mem_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              },
            ],
          };
        }
        if (method === "provider.list") return { providers: [] };
        if (method === "thread.list") return { threads: [parentThread] };
        if (method === "thread.subscribe") {
          return makeSubscribeResult(makeSnapshot(parentThread, 1));
        }
        if (method === "workspace.subscribe") {
          return { subscriptionId: "wsub_1", epoch: 1, threads: [parentThread] };
        }
        if (method === "repo.list") {
          return { repositories: reposList };
        }
        if (method === "repo.registerLocal") {
          reposList = [repoEntry];
          return {
            repository: repoEntry.repository,
            checkout: {
              id: "chk_1",
              repositoryId: "wrep_1",
              workspaceConnectionId: "ws_north",
              memberId: "mem_1",
              canonicalPath: String(params["folderPath"]),
              grantRef: String(params["folderPath"]),
              isPrimaryCheckout: true,
              validationState: "valid",
              detectedRemoteUrl: "github.com/owneverythingai/owneverything",
              currentBranch: "main",
              headSha: "abc123",
              dirtyFileCount: 0,
              activeWorktreeCount: 0,
              lastInspectedAt: "2026-12-19T00:00:00.000Z",
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "repo.update") {
          const updated = {
            ...repoEntry.repository,
            shortTag: String(params["shortTag"] ?? repoEntry.repository.shortTag),
          };
          reposList = [{ ...repoEntry, repository: updated }];
          return { repository: updated };
        }
        if (method === "repo.removeCheckout") {
          reposList = [];
          return { ok: true };
        }
        if (method === "repo.ghProbe") {
          return { installed: true, authenticated: true, username: "octocat" };
        }
        if (method === "repo.ghList") {
          return {
            repositories: [
              {
                nameWithOwner: "owneverythingai/owneverything",
                url: "https://github.com/owneverythingai/owneverything",
                isPrivate: false,
                defaultBranch: "main",
              },
            ],
          };
        }
        if (method === "repo.ghClone") {
          reposList = [repoEntry];
          return {
            repository: repoEntry.repository,
            checkout: {
              id: "chk_clone",
              repositoryId: "wrep_1",
              workspaceConnectionId: "ws_north",
              memberId: "mem_1",
              canonicalPath: "/repos/owneverything",
              grantRef: "/repos",
              isPrimaryCheckout: true,
              validationState: "valid",
              detectedRemoteUrl: "github.com/owneverythingai/owneverything",
              currentBranch: "main",
              headSha: "def456",
              dirtyFileCount: 0,
              activeWorktreeCount: 0,
              lastInspectedAt: "2026-12-19T00:00:00.000Z",
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "thread.spawnChild") {
          return {
            thread: childThread,
            snapshot: makeSnapshot(childThread, 1),
            sendResult: {
              threadId: childThread.id,
              turnId: "turn_c1",
              acceptedSeq: 1,
              queued: false,
            },
            idempotentHit: false,
          };
        }
        if (method === "thread.spawnBatch") {
          return {
            batch: {
              id: "batch_1",
              parentThreadId: "th_parent",
              workspaceConnectionId: "ws_north",
              idempotencyKey: String(params["idempotencyKey"]),
              status: "completed",
              maxConcurrency: 2,
              childSpecs: [],
              childThreadIds: [childThread.id],
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
            children: [
              {
                thread: childThread,
                snapshot: makeSnapshot(childThread, 1),
                sendResult: {
                  threadId: childThread.id,
                  turnId: "turn_c1",
                  acceptedSeq: 1,
                  queued: false,
                },
                idempotentHit: false,
              },
            ],
          };
        }
        if (method === "thread.setLead") {
          return { thread: { ...parentThread, isLead: Boolean(params["isLead"]) } };
        }
        if (method === "thread.setResolution") {
          return {
            thread: {
              ...childThread,
              resolutionState: "resolved",
              childOutcome: {
                resolutionState: "resolved",
                summary: "Fixed",
                artifacts: [],
                decisions: [],
                blockers: [],
                nextActions: [],
                updatedAt: "2026-12-19T00:00:00.000Z",
              },
            },
          };
        }
        if (method === "thread.listChildren") {
          return { children: [childThread] };
        }
        if (method === "thread.attachRecord") {
          return {
            record: {
              threadId: String(params["threadId"]),
              workspaceId: "ws_north",
              module: String(params["module"]),
              entity: String(params["entity"]),
              recordId: String(params["recordId"]),
              label: String(params["label"]),
              linkRole: params["linkRole"] as "primary" | "linked",
              createdAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "thread.updateEnvironment") {
          throw "NOT_A_GIT_REPO: /tmp/plain is not a git repository";
        }
        if (method === "thread.search") {
          return { results: [] };
        }
        if (method === "defaults.set") {
          return {
            defaults: {
              workspaceConnectionId: "ws_north",
              memberId: "mem_1",
              connectionGeneration: 1,
              providerId: "claude",
              model: null,
              effort: null,
              environmentKind: String(params["environmentKind"]),
              folderPath: (params["folderPath"] as string | null) ?? null,
              preferWorktree: Boolean(params["preferWorktree"]),
              localApprovalMode: "standard",
              autoAcceptEditsOptIn: false,
              environmentSelection: params["environmentSelection"] ?? null,
              updatedAt: "2026-12-19T00:00:00.000Z",
            },
          };
        }
        if (method === "thread.createAndSend") {
          const created = makeThread({
            id: "th_zero_primary",
            workspaceConnectionId: "ws_north",
            environmentKind: "granted-folder",
            executionPolicy: {
              workspaceAuthority: parentThread.executionPolicy.workspaceAuthority,
              capabilityProfile: "folder-read",
              localApprovalMode: "standard",
            },
          });
          return {
            thread: created,
            snapshot: makeSnapshot(created, 1),
            sendResult: {
              threadId: created.id,
              turnId: "turn_zp",
              acceptedSeq: 1,
              queued: false,
            },
            idempotentHit: false,
          };
        }
        return {};
      }),
      { draftDebounceMs: 20 },
    );

    try {
      await store.initialize();

      // Sidebar group mode
      assert.equal(store.getSnapshot().sidebarGroupMode, "recent");
      store.setSidebarGroupMode("repo");
      assert.equal(store.getSnapshot().sidebarGroupMode, "repo");

      // Repo & gh actions
      await store.registerLocalRepo({ folderPath: "/repos/oe", shortTag: "oe" });
      assert.equal(store.getSnapshot().workspaceRepositories.length, 1);
      await store.updateWorkspaceRepo({ repositoryId: "wrep_1", shortTag: "oe2" });
      assert.equal(
        store.getSnapshot().workspaceRepositories[0]?.repository.shortTag,
        "oe2",
      );
      await store.removeRepoCheckout({ checkoutId: "chk_1" });
      assert.equal(store.getSnapshot().workspaceRepositories.length, 0);

      const probe = await store.ghProbe();
      assert.equal(probe.authenticated, true);
      assert.equal(store.getSnapshot().ghProbeResult?.username, "octocat");
      const ghRepos = await store.ghList({ org: "owneverythingai" });
      assert.equal(ghRepos.length, 1);
      await store.ghClone({
        ownerWithName: "owneverythingai/owneverything",
        targetParentDir: "/repos",
      });
      assert.equal(store.getSnapshot().workspaceRepositories.length, 1);

      // 0-primary + reference repos selection preserved in draft, defaults, and createAndSend
      const zeroPrimarySel = {
        mode: "repos" as const,
        primaryRepositoryId: null,
        worktree: false,
        referenceRepositoryIds: ["wrep_1"],
      };
      store.updateDraftComposer("ws_north", {
        text: "Investigate across reference repo",
        environmentKind: "granted-folder",
        folderPath: null,
        localApprovalMode: "standard",
        environmentSelection: zeroPrimarySel,
      });
      await store.updateRememberedDefaults("ws_north", {
        environmentKind: "granted-folder",
        folderPath: null,
        environmentSelection: zeroPrimarySel,
      });
      await store.createAndSend({
        workspaceConnectionId: "ws_north",
        text: "Investigate across reference repo",
        environmentKind: "granted-folder",
        capabilityProfile: "folder-read",
        localApprovalMode: "standard",
        environmentSelection: zeroPrimarySel,
      });
      const createCall = rpcCalls.find(
        (c) => c.method === "thread.createAndSend",
      );
      assert.deepEqual(
        createCall?.params["environmentSelection"],
        zeroPrimarySel,
      );

      // Subthread & record helpers do not wipe draft or defaults
      store.updateDraftComposer("ws_north", { text: "Unsent draft" });
      await store.spawnChildThread({
        parentThreadId: "th_parent",
        spec: {
          clientRequestId: "req_c1",
          title: "Fix API",
          prompt: "Fix endpoint",
          repositoryId: "wrep_1",
          useWorktree: true,
        },
      });
      assert.equal(
        store.getSnapshot().draftComposerByWorkspace["ws_north"]?.text,
        "Unsent draft",
      );
      assert.equal(
        store.getSnapshot().childThreadsByParent["th_parent"]?.length,
        1,
      );

      await store.spawnChildBatch({
        parentThreadId: "th_parent",
        specs: [
          {
            clientRequestId: "req_c2",
            title: "Fix UI",
            prompt: "Fix UI",
          },
        ],
      });
      await store.setThreadLead("th_parent", false);
      assert.equal(store.getSnapshot().threadsById["th_parent"]?.isLead, false);
      await store.setThreadResolution({
        threadId: "th_child_1",
        resolutionState: "resolved",
        outcome: { summary: "Fixed" },
      });
      assert.equal(
        store.getSnapshot().threadsById["th_child_1"]?.resolutionState,
        "resolved",
      );
      await store.loadChildThreads("th_parent");
      await store.attachThreadRecord({
        threadId: "th_parent",
        module: "projects",
        entity: "task",
        recordId: "task_1",
        label: "PROD-31",
        linkRole: "primary",
      });
      assert.equal(
        store.getSnapshot().recordsByThread["th_parent"]?.[0]?.linkRole,
        "primary",
      );

      // Raw string error surfacing via formatIpcError in operationsByKey
      await assert.rejects(() =>
        store.updateThreadEnvironment({
          threadId: "th_parent",
          capabilityProfile: "code-execution",
          environmentKind: "git-worktree",
          environmentSelection: zeroPrimarySel,
        }),
      );
      assert.equal(
        store.getSnapshot().operationsByKey["thread:env:th_parent"]?.error,
        "NOT_A_GIT_REPO: /tmp/plain is not a git repository",
      );
      assert.equal(
        store.getSnapshot().operationsByKey["thread:env:th_parent"]?.errorCode,
        "NOT_A_GIT_REPO",
      );

      // searchThreads active-workspace scoping
      await store.searchThreads("deploy");
      await store.searchThreads("deploy", "ws_override");
      await store.searchThreads("deploy", null);
      const searchCalls = rpcCalls.filter((c) => c.method === "thread.search");
      assert.equal(searchCalls[0]?.params["workspaceConnectionId"], "ws_north");
      assert.equal(searchCalls[1]?.params["workspaceConnectionId"], "ws_override");
      assert.equal(
        Object.hasOwn(searchCalls[2]?.params ?? {}, "workspaceConnectionId"),
        false,
      );
    } finally {
      store._disposeTimers();
    }
  });
});

describe("M5B: GitHub App Store Actions & Workspace Scoping", () => {
  it("loads GitHub status, opens browser connect URL, selects repos, toggles sync, syncs thread PRs, isolates across workspace switches, and clears on unpairWorkspace", async () => {
    const openedUrls: string[] = [];
    let pairedWorkspaces = [
      {
        id: "ws_1",
        name: "Northstar",
        baseUrl: "https://north.example",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      },
      {
        id: "local",
        name: "Local Mode",
        baseUrl: "http://127.0.0.1:4321",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      },
    ];
    let syncEnabledWs1 = true;
    let selectedExternalIdsWs1 = ["1001"];
    let connectedWs1 = true;
    let instVersionWs1 = 1;

    const th1 = makeThread({
      id: "th_ws1",
      workspaceConnectionId: "ws_1",
      title: "Implement feature",
    });

    const buildWs1Status = () => ({
      workspaceConnectionId: "ws_1",
      available: true,
      mode: connectedWs1 ? "connected" : "disconnected",
      connected: connectedWs1,
      syncEnabled: connectedWs1 ? syncEnabledWs1 : false,
      installation: connectedWs1
        ? {
            id: "inst_1",
            githubInstallationId: "777001",
            accountLogin: "NorthstarOrg",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            version: instVersionWs1,
          }
        : null,
      repositories: connectedWs1
        ? [
            {
              id: "gh_repo_1",
              owner: "NorthstarOrg",
              name: "alpha",
              fullName: "NorthstarOrg/alpha",
              enabled: selectedExternalIdsWs1.includes("1001"),
              autoLink: true,
              installationId: "inst_1",
              externalId: "1001",
              version: 1,
              matchedLocalRepositoryId: "wrep_1",
              matchedLocalCheckoutPath: "/repos/alpha",
              cloneUrlHttps: "https://github.com/NorthstarOrg/alpha.git",
            },
            {
              id: "gh_repo_2",
              owner: "NorthstarOrg",
              name: "beta",
              fullName: "NorthstarOrg/beta",
              enabled: selectedExternalIdsWs1.includes("1002"),
              autoLink: true,
              installationId: "inst_1",
              externalId: "1002",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/NorthstarOrg/beta.git",
            },
          ]
        : [],
      message: null,
    });

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (method === "connection.list") {
            return {
              connections: pairedWorkspaces.map((w) => ({
                id: w.id,
                kind: w.id === "local" ? "local" : "paired",
                name: w.name,
                baseUrl: w.baseUrl,
                installationId: w.id,
                memberId: w.id === "local" ? "local-owner" : "mem_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              })),
            };
          }
          if (method === "provider.list") return { providers: [] };
          if (method === "thread.list") {
            return {
              threads: params["workspaceConnectionId"] === "ws_1" ? [th1] : [],
            };
          }
          if (method === "workspace.subscribe") {
            return {
              subscriptionId: `wsub_${String(params["workspaceConnectionId"])}`,
              epoch: 1,
              threads: params["workspaceConnectionId"] === "ws_1" ? [th1] : [],
            };
          }
          if (method === "thread.subscribe") {
            return makeSubscribeResult(makeSnapshot(th1, 1));
          }
          if (method === "github.status") {
            if (params["workspaceConnectionId"] === "local") {
              return {
                workspaceConnectionId: "local",
                available: false,
                mode: "local",
                connected: false,
                syncEnabled: false,
                installation: null,
                repositories: [],
                message:
                  "GitHub App sync is available in paired Cloud / self-hosted workspaces. Local folders and Git work without it.",
              };
            }
            return buildWs1Status();
          }
          if (method === "github.connectStart") {
            return {
              workspaceConnectionId: String(params["workspaceConnectionId"]),
              connectUrl:
                "https://north.example/github?view=repositories&connect=app",
              returnTo: "/github?view=repositories",
            };
          }
          if (method === "github.selectRepos") {
            selectedExternalIdsWs1 = [
              ...((params["externalIds"] as string[] | undefined) ?? []),
            ];
            instVersionWs1 += 1;
            return buildWs1Status();
          }
          if (method === "github.setSync") {
            syncEnabledWs1 = Boolean(params["syncEnabled"]);
            return buildWs1Status();
          }
          if (method === "github.disconnect") {
            connectedWs1 = false;
            return buildWs1Status();
          }
          if (method === "github.syncThreadPr") {
            return {
              workspaceConnectionId: "ws_1",
              threadId: String(params["threadId"]),
              repositoryId: "gh_repo_1",
              headRef: "feat/m5b",
              syncedCount: 1,
              pullRequests: [
                {
                  repositoryId: "gh_repo_1",
                  repositoryFullName: "NorthstarOrg/alpha",
                  number: 42,
                  title: "Ship GitHub App",
                  state: "open",
                  draft: false,
                  headRef: "feat/m5b",
                  headSha: "a".repeat(40),
                  url: "https://github.com/NorthstarOrg/alpha/pull/42",
                  checksConclusion: "success",
                  syncedAt: "2026-12-19T19:00:00.000Z",
                },
              ],
              available: true,
              message: null,
            };
          }
          return {};
        },
        {
          listWorkspaces: async () => pairedWorkspaces,
          openExternalUrl: async (url) => {
            openedUrls.push(url);
          },
          unpairWorkspace: async (wsId) => {
            pairedWorkspaces = pairedWorkspaces.filter((w) => w.id !== wsId);
          },
        },
      ),
    );

    try {
      await store.initialize();
      await store.loadGitHubStatus("ws_1");
      assert.equal(store.getSnapshot().githubAppStatus?.connected, true);
      assert.equal(
        store.getSnapshot().githubAppStatus?.installation?.accountLogin,
        "NorthstarOrg",
      );

      // startGitHubConnect opens browser URL
      const connRes = await store.startGitHubConnect({
        workspaceConnectionId: "ws_1",
      });
      assert.equal(
        connRes.connectUrl,
        "https://north.example/github?view=repositories&connect=app",
      );
      assert.deepEqual(openedUrls, [
        "https://north.example/github?view=repositories&connect=app",
      ]);

      // selectGitHubRepos updates repositories
      const afterSelect = await store.selectGitHubRepos({
        workspaceConnectionId: "ws_1",
        installationId: "inst_1",
        expectedVersion: 1,
        repositorySelection: "selected",
        externalIds: ["1001", "1002"],
      });
      assert.equal(afterSelect.repositories[1]?.enabled, true);

      // setGitHubSync toggles syncEnabled
      const afterSyncOff = await store.setGitHubSync({
        workspaceConnectionId: "ws_1",
        syncEnabled: false,
      });
      assert.equal(afterSyncOff.syncEnabled, false);
      await store.setGitHubSync({
        workspaceConnectionId: "ws_1",
        syncEnabled: true,
      });

      // syncThreadGitHubPr stores PRs under both server and local repo keys
      await store.syncThreadGitHubPr({
        workspaceConnectionId: "ws_1",
        threadId: "th_ws1",
        repositoryId: "wrep_1",
      });
      assert.equal(
        store.getSnapshot().githubPrsByThreadRepo["th_ws1:gh_repo_1"]?.[0]
          ?.number,
        42,
      );
      assert.equal(
        store.getSnapshot().githubPrsByThreadRepo["th_ws1:wrep_1"]?.[0]?.number,
        42,
      );

      // Workspace switch updates githubAppStatus cleanly to Local Mode
      await store.selectWorkspace("local");
      await store.loadGitHubStatus("local");
      assert.equal(store.getSnapshot().githubAppStatus?.mode, "local");
      assert.equal(store.getSnapshot().githubAppStatus?.available, false);
      assert.equal(
        store.getSnapshot().githubAppStatusByWorkspace["ws_1"]?.connected,
        true,
      );

      // Switch back and disconnect
      await store.selectWorkspace("ws_1");
      assert.equal(store.getSnapshot().githubAppStatus?.connected, true);
      await store.disconnectGitHub({
        workspaceConnectionId: "ws_1",
        installationId: "inst_1",
        expectedVersion: 2,
      });
      assert.equal(store.getSnapshot().githubAppStatus?.connected, false);
      assert.deepEqual(store.getSnapshot().githubPrsByThreadRepo, {});

      // Re-populate PR cache then unpairWorkspace clears everything for ws_1
      connectedWs1 = true;
      await store.syncThreadGitHubPr({
        workspaceConnectionId: "ws_1",
        threadId: "th_ws1",
        repositoryId: "wrep_1",
      });
      assert.ok(store.getSnapshot().githubPrsByThreadRepo["th_ws1:gh_repo_1"]);
      await store.unpairWorkspace("ws_1");
      assert.equal(
        store.getSnapshot().githubAppStatusByWorkspace["ws_1"],
        undefined,
      );
      assert.equal(store.getSnapshot().activeWorkspaceId, "local");
      assert.equal(
        store.getSnapshot().githubAppStatus?.workspaceConnectionId,
        "local",
      );
      assert.equal(store.getSnapshot().githubAppStatus?.connected, false);
      assert.deepEqual(store.getSnapshot().githubPrsByThreadRepo, {});
    } finally {
      store._disposeTimers();
    }
  });

  it("SettingsView Repos & folders renders GitHub · optional card for local mode, disconnected, and connected states", () => {
    const baseProps = {
      inTauri: true,
      subNavIndex: 1,
      localStatus: {
        mode: "paired" as const,
        initialized: false,
        pgRunning: false,
        pgPort: null,
        localOrigin: null,
        mcpUrl: null,
        nodeRunning: false,
        hasLocalKeys: false,
        dataDir: "/tmp/oe",
      },
      sidecarStatus: null,
      activeWorkspaceId: "ws_1",
      activeWorkspaceName: "Northstar",
      workspaces: [],
      connections: [
        {
          id: "ws_1",
          kind: "paired" as const,
          name: "Northstar",
          baseUrl: "https://north.example",
          installationId: "inst_1",
          memberId: "mem_1",
          memberRole: "owner" as const,
          generation: 1,
          status: "connected" as const,
        },
      ],
      providers: [],
      providerHealthById: {},
      providerUsageById: {},
      grantedFolders: ["/Users/dev/Code"],
      workspaceRepositories: [
        {
          repository: {
            id: "wrep_alpha",
            workspaceConnectionId: "ws_1",
            kind: "git" as const,
            name: "alpha",
            shortTag: "alpha",
            normalizedRemoteUrl: "github.com/northstarorg/alpha",
            scmHost: "github.com",
            externalRepoFullName: "northstarorg/alpha",
            externalRepoId: null,
            archivedAt: null,
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
          checkouts: [],
          activeCheckout: null,
        },
        {
          repository: {
            id: "wrep_local_only",
            workspaceConnectionId: "ws_1",
            kind: "git" as const,
            name: "scratch-git",
            shortTag: "sg",
            normalizedRemoteUrl: "github.com/northstarorg/scratch-git",
            scmHost: "github.com",
            externalRepoFullName: "northstarorg/scratch-git",
            externalRepoId: null,
            archivedAt: null,
            createdAt: "2026-12-19T00:00:00.000Z",
            updatedAt: "2026-12-19T00:00:00.000Z",
          },
          checkouts: [],
          activeCheckout: null,
        },
      ],
      cliProbes: [],
      providerOverrides: {},
      byokCredentials: [],
      deviceGrants: [],
      notificationPrefs: null,
      keepRunningInTray: true,
      operationsByKey: {},
      onStartLocal: async () => {},
      onStopLocal: async () => {},
      onOpenLocalWindow: async () => {},
      onOpenPairModal: () => {},
      onOpenMoveToCloud: () => {},
      onOpenWorkspaceWindow: async () => {},
      onUnpairWorkspace: async () => {},
      onRefreshConnections: async () => {},
      onRetrySidecar: async () => {},
      onAddGrantedFolder: async () => {},
      onRemoveGrantedFolder: async () => {},
      onSaveProviderOverrides: async (o: Record<string, string>) => o,
      onProbeProviders: async () => {},
      onRefreshUsage: async () => {},
      onRefreshDeviceGrants: async () => {},
      onGrantDeviceExecution: async () => {},
      onRevokeDeviceExecution: async () => {},
      onSaveNotificationPrefs: async () => {},
      onSaveByokCredential: async () => {},
      onDeleteByokCredential: async () => {},
    };

    const localHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        ...baseProps,
        activeWorkspaceId: "local",
        githubStatus: {
          workspaceConnectionId: "local",
          available: false,
          mode: "local",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message:
            "GitHub App sync is available in paired Cloud / self-hosted workspaces. Local folders and Git work without it.",
        },
      }),
    );
    assert.match(localHtml, /GitHub · optional/);
    assert.match(
      localHtml,
      /GitHub App sync is available in paired Cloud \/ self-hosted workspaces\. Local folders and Git work without it\./,
    );

    const disconnectedHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        ...baseProps,
        githubStatus: {
          workspaceConnectionId: "ws_1",
          available: true,
          mode: "disconnected",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message: null,
        },
      }),
    );
    assert.match(disconnectedHtml, /Connect GitHub App/);
    assert.match(disconnectedHtml, /Opens your browser/);

    const connectedHtml = renderToStaticMarkup(
      createElement(SettingsView, {
        ...baseProps,
        githubStatus: {
          workspaceConnectionId: "ws_1",
          available: true,
          mode: "connected",
          connected: true,
          syncEnabled: true,
          installation: {
            id: "inst_1",
            githubInstallationId: "777001",
            accountLogin: "NorthstarOrg",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            version: 1,
          },
          repositories: [
            {
              id: "gh_1",
              owner: "NorthstarOrg",
              name: "alpha",
              fullName: "NorthstarOrg/alpha",
              enabled: true,
              autoLink: true,
              installationId: "inst_1",
              externalId: "1001",
              version: 1,
              matchedLocalRepositoryId: "wrep_alpha",
              matchedLocalCheckoutPath: "/Users/dev/Code/alpha",
              cloneUrlHttps: "https://github.com/NorthstarOrg/alpha.git",
            },
            {
              id: "gh_2",
              owner: "NorthstarOrg",
              name: "beta",
              fullName: "NorthstarOrg/beta",
              enabled: true,
              autoLink: true,
              installationId: "inst_1",
              externalId: "1002",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/NorthstarOrg/beta.git",
            },
            {
              id: "gh_3",
              owner: "NorthstarOrg",
              name: "infra",
              fullName: "NorthstarOrg/infra",
              enabled: false,
              autoLink: true,
              installationId: "inst_1",
              externalId: "1003",
              version: 1,
              matchedLocalRepositoryId: null,
              matchedLocalCheckoutPath: null,
              cloneUrlHttps: "https://github.com/NorthstarOrg/infra.git",
            },
          ],
          message: null,
        },
      }),
    );
    assert.match(connectedHtml, /GitHub · NorthstarOrg/);
    assert.match(connectedHtml, /Connected/);
    assert.match(connectedHtml, /Disconnect/);
    assert.match(connectedHtml, /Matched local/);
    assert.match(connectedHtml, /Local only/);
    assert.match(connectedHtml, /Clone locally/);
    assert.match(connectedHtml, /Not on this Mac/);
    assert.match(connectedHtml, /Sync PRs and CI to the GitHub module/);
  });

  it("ContextRail Linked records renders PR + checks when connected/syncEnabled and clickable connect hint when disconnected", () => {
    const wtThread = makeThread({
      id: "th_ctx_pr",
      workspaceConnectionId: "ws_1",
      environmentKind: "git-worktree",
      environmentConfig: {
        cwd: "/wt/th_ctx_pr",
        branch: "oe/pr-badge",
        repositoryId: "wrep_1",
      },
      executionPolicy: {
        workspaceAuthority: {
          read: "allow",
          internal_write: "allow",
          external_effect: "confirm",
          destructive: "confirm",
          admin: "confirm",
        },
        capabilityProfile: "code-execution",
      },
    });

    const prMap = {
      "th_ctx_pr:gh_1": [
        {
          repositoryId: "gh_1",
          repositoryFullName: "NorthstarOrg/alpha",
          number: 214,
          title: "PR badge",
          state: "open" as const,
          draft: true,
          headRef: "oe/pr-badge",
          headSha: "abc1234",
          url: "https://github.com/NorthstarOrg/alpha/pull/214",
          checksConclusion: "success",
          syncedAt: "2026-12-19T00:00:00.000Z",
        },
      ],
    };

    const connectedHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: wtThread,
        records: [],
        interactions: [],
        activeTab: "context",
        githubAppStatus: {
          workspaceConnectionId: "ws_1",
          available: true,
          mode: "connected",
          connected: true,
          syncEnabled: true,
          installation: {
            id: "inst_1",
            githubInstallationId: "777001",
            accountLogin: "NorthstarOrg",
            accountType: "Organization",
            repositorySelection: "selected",
            suspendedAt: null,
            version: 1,
          },
          repositories: [],
          message: null,
        },
        githubPrsByThreadRepo: prMap,
        onOpenRecord: () => {},
        onOpenExternalUrl: () => {},
      }),
    );
    assert.match(connectedHtml, /pull request/);
    assert.match(connectedHtml, /#214 · draft · checks passing/);
    assert.doesNotMatch(connectedHtml, /None yet/);

    const disconnectedHtml = renderToStaticMarkup(
      createElement(ContextRail, {
        open: true,
        thread: wtThread,
        records: [],
        interactions: [],
        activeTab: "context",
        githubAppStatus: {
          workspaceConnectionId: "ws_1",
          available: true,
          mode: "disconnected",
          connected: false,
          syncEnabled: false,
          installation: null,
          repositories: [],
          message: null,
        },
        onOpenRecord: () => {},
        onOpenReposSettings: () => {},
      }),
    );
    assert.match(
      disconnectedHtml,
      /PR and CI status show here when GitHub is connected/,
    );
    assert.doesNotMatch(disconnectedHtml, /None yet/);
  });

  it("clears and switches githubAppStatus, workspaceRepositories, and grantedFolders across forceRefreshConnections revocation fallback and pairWorkspace", async () => {
    let wsList = [
      {
        id: "ws_a",
        name: "Workspace A",
        baseUrl: "https://a.example",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      },
      {
        id: "ws_b",
        name: "Workspace B",
        baseUrl: "https://b.example",
        hasToken: true,
        connected: true,
        lastSyncAt: null,
        lastError: null,
      },
    ];
    let wsAStatus: "connected" | "revoked" = "connected";

    const store = createCockpitStore(
      makeMockTransport(
        async (method, params) => {
          if (method === "connection.list" || method === "connection.refresh") {
            return {
              connections: wsList.map((w) => ({
                id: w.id,
                kind: "paired",
                name: w.name,
                baseUrl: w.baseUrl,
                installationId: w.id,
                memberId: `mem_${w.id}`,
                memberRole: "owner",
                generation: 1,
                status: w.id === "ws_a" ? wsAStatus : "connected",
              })),
            };
          }
          if (method === "provider.list") return { providers: [] };
          if (method === "thread.list") return { threads: [] };
          if (method === "workspace.subscribe") {
            return { subscriptionId: "sub", epoch: 1, threads: [] };
          }
          if (method === "repo.list") {
            return {
              repositories:
                params["workspaceConnectionId"] === "ws_a"
                  ? [
                      {
                        repository: {
                          id: "repo_a",
                          workspaceConnectionId: "ws_a",
                          kind: "git",
                          name: "RepoA",
                          shortTag: "ra",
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
                      },
                    ]
                  : [],
            };
          }
          if (method === "github.status") {
            const wsId = String(params["workspaceConnectionId"]);
            return {
              workspaceConnectionId: wsId,
              available: true,
              mode: wsId === "ws_a" ? "connected" : "disconnected",
              connected: wsId === "ws_a",
              syncEnabled: wsId === "ws_a",
              installation: null,
              repositories: [],
              message: null,
            };
          }
          return {};
        },
        {
          listWorkspaces: async () => wsList,
          listGrantedFolders: async (ws) => (ws === "ws_a" ? ["/repos/a"] : []),
          pairWorkspace: async (input) => {
            const created = {
              id: "ws_c",
              name: input.name,
              baseUrl: input.baseUrl,
              hasToken: true,
              connected: true,
              lastSyncAt: null,
              lastError: null,
            };
            wsList = [...wsList, created];
            return created;
          },
        },
      ),
    );

    try {
      await store.initialize();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_a");
      assert.equal(store.getSnapshot().githubAppStatus?.connected, true);
      assert.equal(
        store.getSnapshot().githubAppStatus?.workspaceConnectionId,
        "ws_a",
      );

      // 1. pairWorkspace while ws_a is healthy must not leak ws_a's repos, grantedFolders, or githubAppStatus into ws_c
      await store.pairWorkspace({
        name: "Workspace C",
        baseUrl: "https://c.example",
        token: "tok_c",
      });
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_c");
      assert.deepEqual(store.getSnapshot().workspaceRepositories, []);
      assert.deepEqual(store.getSnapshot().grantedFolders, []);
      assert.notEqual(
        store.getSnapshot().githubAppStatus?.workspaceConnectionId,
        "ws_a",
      );

      // 2. forceRefreshConnections revocation fallback from ws_a -> ws_b must not retain ws_a's githubAppStatus
      await store.selectWorkspace("ws_a");
      assert.equal(
        store.getSnapshot().githubAppStatus?.workspaceConnectionId,
        "ws_a",
      );
      wsAStatus = "revoked";
      await store.forceRefreshConnections();
      assert.equal(store.getSnapshot().activeWorkspaceId, "ws_b");
      assert.notEqual(
        store.getSnapshot().githubAppStatus?.workspaceConnectionId,
        "ws_a",
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("Astra re-audit #4 & #5: forwards addRepositoryIds/removeRepositoryIds deltas, paginates discoverGitHub, and retargetQueuedInput clears ENVIRONMENT_CHANGED error", async () => {
    const rpcCalls: Array<{
      readonly method: string;
      readonly params: Record<string, unknown>;
    }> = [];
    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "github.discover") {
          const cursor = params["cursor"];
          if (!cursor) {
            return {
              workspaceConnectionId: "ws_gh",
              available: true,
              mode: "connected",
              connected: true,
              syncEnabled: true,
              installation: {
                id: "inst_gh",
                githubInstallationId: "99",
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "selected",
                suspendedAt: null,
                version: 1,
              },
              repositories: [],
              discoveredRepositories: [
                {
                  externalId: "ext_1",
                  owner: "acme",
                  name: "repo-one",
                  fullName: "acme/repo-one",
                  defaultBranch: "main",
                  isPrivate: true,
                  cloneUrlHttps: "https://github.com/acme/repo-one.git",
                  enabled: false,
                  matchedLocalRepositoryId: null,
                  matchedLocalCheckoutPath: null,
                },
              ],
              nextCursor: "cur_page_2",
            };
          }
          return {
            workspaceConnectionId: "ws_gh",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_gh",
              githubInstallationId: "99",
              accountLogin: "acme",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 1,
            },
            repositories: [],
            discoveredRepositories: [
              {
                externalId: "ext_2",
                owner: "acme",
                name: "repo-two",
                fullName: "acme/repo-two",
                defaultBranch: "main",
                isPrivate: false,
                cloneUrlHttps: "https://github.com/acme/repo-two.git",
                enabled: false,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            nextCursor: null,
          };
        }
        if (method === "github.selectRepos") {
          return {
            workspaceConnectionId: "ws_gh",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_gh",
              githubInstallationId: "99",
              accountLogin: "acme",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 2,
            },
            repositories: [],
          };
        }
        if (method === "thread.retargetQueuedInput") {
          return {
            queuedInput: {
              id: "qin_env_1",
              threadId: "th_env_1",
              position: 0,
              text: "Follow up after env change",
              attachments: [],
              modelOverride: null,
              originatingEnvironmentRevisionId: "rev_2",
              status: "queued",
              createdAt: "2026-12-19T00:00:00.000Z",
              updatedAt: "2026-12-19T00:00:05.000Z",
            },
          };
        }
        return {};
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await store.discoverGitHub({
        workspaceConnectionId: "ws_gh",
        installationId: "inst_gh",
        limit: 25,
      });
      assert.equal(
        store.getSnapshot().githubAppStatusByWorkspace["ws_gh"]
          ?.discoveredRepositories?.length,
        1,
      );
      await store.discoverGitHub({
        workspaceConnectionId: "ws_gh",
        installationId: "inst_gh",
        cursor: "cur_page_2",
        limit: 25,
      });
      const mergedDiscovered =
        store.getSnapshot().githubAppStatusByWorkspace["ws_gh"]
          ?.discoveredRepositories ?? [];
      assert.deepEqual(
        mergedDiscovered.map((d) => d.externalId),
        ["ext_1", "ext_2"],
      );
      assert.equal(
        store.getSnapshot().githubAppStatusByWorkspace["ws_gh"]?.nextCursor,
        null,
      );

      await store.selectGitHubRepos({
        workspaceConnectionId: "ws_gh",
        installationId: "inst_gh",
        expectedVersion: 1,
        addRepositoryIds: ["ext_1"],
        removeRepositoryIds: ["ext_2"],
      });
      const selectCall = rpcCalls.find((c) => c.method === "github.selectRepos");
      assert.deepEqual(selectCall?.params["addRepositoryIds"], ["ext_1"]);
      assert.deepEqual(selectCall?.params["removeRepositoryIds"], ["ext_2"]);
      assert.equal(selectCall?.params["externalIds"], undefined);

      const retargeted = await store.retargetQueuedInput("th_env_1", "qin_env_1");
      assert.equal(retargeted.originatingEnvironmentRevisionId, "rev_2");
      const retargetCall = rpcCalls.find(
        (c) => c.method === "thread.retargetQueuedInput",
      );
      assert.equal(retargetCall?.params["threadId"], "th_env_1");
      assert.equal(retargetCall?.params["inputId"], "qin_env_1");
    } finally {
      store._disposeTimers();
    }
  });

  it("Astra 6.3 P2: discoverGitHub discards stale cross-installation merge when active installation switches mid-flight", async () => {
    let resolveSlowDiscover!: (val: unknown) => void;
    const slowDiscoverPromise = new Promise((resolve) => {
      resolveSlowDiscover = resolve;
    });

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        if (method === "github.status") {
          return {
            workspaceConnectionId: "ws_inst",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_1",
              githubInstallationId: "101",
              accountLogin: "org-one",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 1,
            },
            repositories: [],
            discoveredRepositories: [
              {
                externalId: "ext_inst1",
                owner: "org-one",
                name: "repo-one",
                fullName: "org-one/repo-one",
                defaultBranch: "main",
                isPrivate: true,
                cloneUrlHttps: "https://github.com/org-one/repo-one.git",
                enabled: false,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            nextCursor: "cur_inst1",
            message: null,
          };
        }
        if (method === "github.discover") {
          if (params["installationId"] === "inst_1") {
            return slowDiscoverPromise;
          }
          return {
            workspaceConnectionId: "ws_inst",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_2",
              githubInstallationId: "202",
              accountLogin: "org-two",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 1,
            },
            repositories: [],
            discoveredRepositories: [
              {
                externalId: "ext_inst2",
                owner: "org-two",
                name: "repo-two",
                fullName: "org-two/repo-two",
                defaultBranch: "main",
                isPrivate: false,
                cloneUrlHttps: "https://github.com/org-two/repo-two.git",
                enabled: false,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            nextCursor: null,
            message: null,
          };
        }
        if (method === "github.selectRepos") {
          return {
            workspaceConnectionId: "ws_inst",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_2",
              githubInstallationId: "202",
              accountLogin: "org-two",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 2,
            },
            repositories: [],
            discoveredRepositories: [
              {
                externalId: "ext_inst2",
                owner: "org-two",
                name: "repo-two",
                fullName: "org-two/repo-two",
                defaultBranch: "main",
                isPrivate: false,
                cloneUrlHttps: "https://github.com/org-two/repo-two.git",
                enabled: true,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            message: null,
          };
        }
        return {};
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await store.selectWorkspace("ws_inst");
      await store.loadGitHubStatus("ws_inst");
      assert.equal(
        store.getSnapshot().githubAppStatus?.installation?.id,
        "inst_1",
      );

      // Start a paginated discover for inst_1 (captures targetInstallationId = "inst_1")
      const inFlight = store.discoverGitHub({
        workspaceConnectionId: "ws_inst",
        cursor: "cur_inst1",
      });

      // Mid-flight, active installation switches to inst_2
      await store.discoverGitHub({
        workspaceConnectionId: "ws_inst",
        installationId: "inst_2",
      });
      assert.equal(
        store.getSnapshot().githubAppStatus?.installation?.id,
        "inst_2",
      );

      // Resolve slow inst_1 response -> must NOT overwrite inst_2 or merge inst_1 repos
      resolveSlowDiscover({
        workspaceConnectionId: "ws_inst",
        available: true,
        mode: "connected",
        connected: true,
        syncEnabled: true,
        installation: {
          id: "inst_1",
          githubInstallationId: "101",
          accountLogin: "org-one",
          accountType: "Organization",
          repositorySelection: "selected",
          suspendedAt: null,
          version: 1,
        },
        repositories: [],
        discoveredRepositories: [
          {
            externalId: "ext_inst1_page2",
            owner: "org-one",
            name: "repo-one-p2",
            fullName: "org-one/repo-one-p2",
            defaultBranch: "main",
            isPrivate: true,
            cloneUrlHttps: "https://github.com/org-one/repo-one-p2.git",
            enabled: false,
            matchedLocalRepositoryId: null,
            matchedLocalCheckoutPath: null,
          },
        ],
        nextCursor: null,
        message: null,
      });
      await inFlight;

      const finalStatus = store.getSnapshot().githubAppStatus;
      assert.equal(finalStatus?.installation?.id, "inst_2");
      assert.deepEqual(
        (finalStatus?.discoveredRepositories ?? []).map((d) => d.externalId),
        ["ext_inst2"],
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("Astra 6.3 P2: selectGitHubRepos clears prior installation discoveredRepositories, nextCursor, and totalCount when installation changes", async () => {
    const store = createCockpitStore(
      makeMockTransport(async (method) => {
        if (method === "github.status") {
          return {
            workspaceConnectionId: "ws_switch",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_one",
              githubInstallationId: "111",
              accountLogin: "org-one",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 1,
            },
            repositories: [],
            discoveredRepositories: [
              {
                externalId: "ext_one",
                owner: "org-one",
                name: "repo-one",
                fullName: "org-one/repo-one",
                defaultBranch: "main",
                isPrivate: false,
                cloneUrlHttps: "https://github.com/org-one/repo-one.git",
                enabled: false,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            nextCursor: "cursor_one",
            totalCount: 42,
            message: null,
          };
        }
        if (method === "github.selectRepos") {
          return {
            workspaceConnectionId: "ws_switch",
            available: true,
            mode: "connected",
            connected: true,
            syncEnabled: true,
            installation: {
              id: "inst_two",
              githubInstallationId: "222",
              accountLogin: "org-two",
              accountType: "Organization",
              repositorySelection: "selected",
              suspendedAt: null,
              version: 1,
            },
            repositories: [
              {
                externalId: "ext_two",
                owner: "org-two",
                name: "repo-two",
                fullName: "org-two/repo-two",
                defaultBranch: "main",
                isPrivate: true,
                cloneUrlHttps: "https://github.com/org-two/repo-two.git",
                enabled: true,
                matchedLocalRepositoryId: null,
                matchedLocalCheckoutPath: null,
              },
            ],
            message: null,
          };
        }
        return {};
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await store.selectWorkspace("ws_switch");
      await store.loadGitHubStatus("ws_switch");
      const before = store.getSnapshot().githubAppStatus;
      assert.equal(before?.installation?.id, "inst_one");
      assert.equal(before?.discoveredRepositories?.length, 1);
      assert.equal(before?.nextCursor, "cursor_one");
      assert.equal(before?.totalCount, 42);

      await store.selectGitHubRepos({
        workspaceConnectionId: "ws_switch",
        installationId: "inst_two",
        addRepositoryIds: ["ext_two"],
      });

      const after = store.getSnapshot().githubAppStatus;
      assert.equal(after?.installation?.id, "inst_two");
      assert.equal(after?.discoveredRepositories, undefined);
      assert.equal(after?.nextCursor, undefined);
      assert.equal(after?.totalCount, undefined);
    } finally {
      store._disposeTimers();
    }
  });

  it("ADR 0098: isolates workspaceEnvironments & projectDefaultEnvironments across workspace switches and CRUD reloads", async () => {
    const envsByWs: Record<
      string,
      Array<{
        id: string;
        workspaceConnectionId: string;
        memberId: string;
        source: "builtin" | "custom" | "repo";
        name: string;
        description: string | null;
        runtimeKind: "scratch" | "local-folder" | "git-worktree";
        primaryRepositoryId: string | null;
        referenceRepositoryIds: string[];
        defaultLocalApprovalMode: "standard" | "accept-edits";
        maxLocalApprovalMode: "standard" | "accept-edits" | "full-access";
        workspaceAuthorityOverride: null;
        archivedAt: string | null;
        createdAt: string;
        updatedAt: string;
      }>
    > = {
      ws_alpha: [
        {
          id: "builtin:workspace-only",
          workspaceConnectionId: "ws_alpha",
          memberId: "mem_1",
          source: "builtin",
          name: "Business data only",
          description: null,
          runtimeKind: "scratch",
          primaryRepositoryId: null,
          referenceRepositoryIds: [],
          defaultLocalApprovalMode: "standard",
          maxLocalApprovalMode: "standard",
          workspaceAuthorityOverride: null,
          archivedAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      ws_beta: [
        {
          id: "builtin:workspace-only",
          workspaceConnectionId: "ws_beta",
          memberId: "mem_1",
          source: "builtin",
          name: "Business data only",
          description: null,
          runtimeKind: "scratch",
          primaryRepositoryId: null,
          referenceRepositoryIds: [],
          defaultLocalApprovalMode: "standard",
          maxLocalApprovalMode: "standard",
          workspaceAuthorityOverride: null,
          archivedAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "env_beta_1",
          workspaceConnectionId: "ws_beta",
          memberId: "mem_1",
          source: "custom",
          name: "Beta Stack",
          description: null,
          runtimeKind: "git-worktree",
          primaryRepositoryId: "repo_beta",
          referenceRepositoryIds: [],
          defaultLocalApprovalMode: "standard",
          maxLocalApprovalMode: "accept-edits",
          workspaceAuthorityOverride: null,
          archivedAt: null,
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    };
    const defaultsByWs: Record<
      string,
      Array<{
        workspaceConnectionId: string;
        memberId: string;
        projectRecordId: string;
        environmentId: string;
        updatedAt: string;
      }>
    > = { ws_alpha: [], ws_beta: [] };

    const store = createCockpitStore(
      makeMockTransport(async (method, params) => {
        const wsId = String(params?.["workspaceConnectionId"] ?? "");
        if (method === "env.list") {
          return { environments: [...(envsByWs[wsId] ?? [])] };
        }
        if (method === "env.create") {
          const created = {
            id: "env_alpha_new",
            workspaceConnectionId: wsId,
            memberId: "mem_1",
            source: "custom" as const,
            name: String(params?.["name"] ?? ""),
            description: null,
            runtimeKind: "git-worktree" as const,
            primaryRepositoryId: String(params?.["primaryRepositoryId"] ?? ""),
            referenceRepositoryIds: (params?.["referenceRepositoryIds"] ??
              []) as string[],
            defaultLocalApprovalMode: "standard" as const,
            maxLocalApprovalMode: "accept-edits" as const,
            workspaceAuthorityOverride: null,
            archivedAt: null,
            createdAt: "2026-12-20T00:00:00.000Z",
            updatedAt: "2026-12-20T00:00:00.000Z",
          };
          envsByWs[wsId] = [...(envsByWs[wsId] ?? []), created];
          return { environment: created };
        }
        if (method === "env.archive") {
          const envId = String(params?.["environmentId"] ?? "");
          envsByWs[wsId] = (envsByWs[wsId] ?? []).filter((e) => e.id !== envId);
          return {
            environment: {
              id: envId,
              archivedAt: "2026-12-20T01:00:00.000Z",
            },
          };
        }
        if (method === "env.projectDefault.list") {
          return { defaults: [...(defaultsByWs[wsId] ?? [])] };
        }
        if (method === "env.projectDefault.set") {
          const projectRecordId = String(params?.["projectRecordId"] ?? "");
          const environmentId = params?.["environmentId"] as string | null;
          if (!environmentId) {
            defaultsByWs[wsId] = (defaultsByWs[wsId] ?? []).filter(
              (d) => d.projectRecordId !== projectRecordId,
            );
            return { default: null };
          }
          const entry = {
            workspaceConnectionId: wsId,
            memberId: "mem_1",
            projectRecordId,
            environmentId,
            updatedAt: "2026-12-20T00:00:00.000Z",
          };
          defaultsByWs[wsId] = [entry];
          return { default: entry };
        }
        return {};
      }),
      { flushIntervalMs: 10 },
    );

    try {
      await store.selectWorkspace("ws_alpha");
      await store.loadWorkspaceEnvironments("ws_alpha");
      assert.deepEqual(
        store.getSnapshot().workspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only"],
      );

      const created = await store.createWorkspaceEnvironment({
        workspaceConnectionId: "ws_alpha",
        name: "Alpha Full-Stack",
        runtimeKind: "git-worktree",
        primaryRepositoryId: "repo_a",
        referenceRepositoryIds: ["repo_b"],
        maxLocalApprovalMode: "accept-edits",
      });
      assert.equal(created.id, "env_alpha_new");
      assert.deepEqual(
        store.getSnapshot().workspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only", "env_alpha_new"],
      );

      await store.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws_alpha",
        projectRecordId: "proj_alpha",
        environmentId: "env_alpha_new",
      });
      assert.equal(
        store.getSnapshot().projectDefaultEnvironments[0]?.environmentId,
        "env_alpha_new",
      );

      // Switch to ws_beta — ws_alpha's environments & project defaults must NOT bleed over
      await store.selectWorkspace("ws_beta");
      await store.loadWorkspaceEnvironments("ws_beta");
      assert.deepEqual(
        store.getSnapshot().workspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only", "env_beta_1"],
      );
      assert.equal(store.getSnapshot().projectDefaultEnvironments.length, 0);

      // Archive ws_beta custom env and confirm reload drops it
      await store.archiveWorkspaceEnvironment({
        workspaceConnectionId: "ws_beta",
        environmentId: "env_beta_1",
        archived: true,
      });
      assert.deepEqual(
        store.getSnapshot().workspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only"],
      );
    } finally {
      store._disposeTimers();
    }
  });

  it("Workstream B: manages projectDefaultDismissals, allWorkspaceEnvironments, startProjectThreadDraft, and deriveAutomationCommandSpecs + authorizeAutomationEnvironment", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const dismissalsByWs: Record<
      string,
      Array<{
        workspaceConnectionId: string;
        memberId: string;
        projectRecordId: string;
        dismissedAt: string;
      }>
    > = {
      ws_proj: [
        {
          workspaceConnectionId: "ws_proj",
          memberId: "mem_1",
          projectRecordId: "proj_dismissed_initial",
          dismissedAt: "2026-12-22T00:00:00.000Z",
        },
      ],
      ws_other: [
        {
          workspaceConnectionId: "ws_other",
          memberId: "mem_1",
          projectRecordId: "proj_other",
          dismissedAt: "2026-12-22T00:00:00.000Z",
        },
      ],
    };

    const activeEnv = {
      id: "env_proj_1",
      workspaceConnectionId: "ws_proj",
      memberId: "mem_1",
      source: "custom" as const,
      name: "Core + Cloud",
      description: null,
      runtimeKind: "git-worktree" as const,
      primaryRepositoryId: "repo_core",
      referenceRepositoryIds: ["repo_cloud"],
      defaultLocalApprovalMode: "accept-edits" as const,
      maxLocalApprovalMode: "accept-edits" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    };
    const archivedEnv = {
      ...activeEnv,
      id: "env_archived_1",
      name: "Archived Stack",
      archivedAt: "2026-12-22T01:00:00.000Z",
    };
    const builtinEnv = {
      id: "builtin:workspace-only",
      workspaceConnectionId: "ws_proj",
      memberId: "mem_1",
      source: "builtin" as const,
      name: "Business data only",
      description: null,
      runtimeKind: "scratch" as const,
      primaryRepositoryId: null,
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "standard" as const,
      maxLocalApprovalMode: "standard" as const,
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    };

    const baseTransport = makeMockTransport(async (method, params) => {
      rpcCalls.push({ method, params: params ?? {} });
      const wsId = String(params?.["workspaceConnectionId"] ?? "");
      if (method === "env.list") {
        const includeArchived = params?.["includeArchived"] === true;
        return {
          environments: includeArchived
            ? [builtinEnv, activeEnv, archivedEnv]
            : [builtinEnv, activeEnv],
        };
      }
      if (method === "repo.list") {
        return {
          repositories: [
            {
              repository: {
                id: "repo_core",
                workspaceConnectionId: "ws_proj",
                kind: "git",
                name: "owneverything",
                shortTag: "oe",
                normalizedRemoteUrl: null,
                scmHost: null,
                externalRepoFullName: null,
                externalRepoId: null,
                archivedAt: null,
                createdAt: "2026-12-22T00:00:00.000Z",
                updatedAt: "2026-12-22T00:00:00.000Z",
              },
              checkouts: [
                {
                  id: "chk_core",
                  repositoryId: "repo_core",
                  workspaceConnectionId: "ws_proj",
                  memberId: "mem_1",
                  canonicalPath: "/repos/owneverything",
                  grantRef: "/repos",
                  isPrimaryCheckout: true,
                  validationState: "valid",
                  detectedRemoteUrl: null,
                  currentBranch: "main",
                  headSha: "abc1234",
                  dirtyFileCount: 0,
                  activeWorktreeCount: 0,
                  lastInspectedAt: null,
                  createdAt: "2026-12-22T00:00:00.000Z",
                  updatedAt: "2026-12-22T00:00:00.000Z",
                },
              ],
              activeCheckout: {
                id: "chk_core",
                repositoryId: "repo_core",
                workspaceConnectionId: "ws_proj",
                memberId: "mem_1",
                canonicalPath: "/repos/owneverything",
                grantRef: "/repos",
                isPrimaryCheckout: true,
                validationState: "valid",
                detectedRemoteUrl: null,
                currentBranch: "main",
                headSha: "abc1234",
                dirtyFileCount: 0,
                activeWorktreeCount: 0,
                lastInspectedAt: null,
                createdAt: "2026-12-22T00:00:00.000Z",
                updatedAt: "2026-12-22T00:00:00.000Z",
              },
            },
          ],
        };
      }
      if (method === "env.projectDefault.list") {
        return {
          defaults:
            wsId === "ws_proj"
              ? [
                  {
                    workspaceConnectionId: "ws_proj",
                    memberId: "mem_1",
                    projectRecordId: "proj_active",
                    environmentId: "env_proj_1",
                    updatedAt: "2026-12-22T00:00:00.000Z",
                  },
                  {
                    workspaceConnectionId: "ws_proj",
                    memberId: "mem_1",
                    projectRecordId: "proj_arch_default",
                    environmentId: "env_archived_1",
                    updatedAt: "2026-12-22T00:00:00.000Z",
                  },
                ]
              : [],
        };
      }
      if (method === "env.projectDefaultDismissal.list") {
        return { dismissals: [...(dismissalsByWs[wsId] ?? [])] };
      }
      if (method === "env.projectDefaultDismissal.set") {
        const projId = String(params?.["projectRecordId"] ?? "");
        const dismissed = params?.["dismissed"] === true;
        if (!dismissed) {
          dismissalsByWs[wsId] = (dismissalsByWs[wsId] ?? []).filter(
            (d) => d.projectRecordId !== projId,
          );
          return { dismissal: null };
        }
        const entry = {
          workspaceConnectionId: wsId,
          memberId: "mem_1",
          projectRecordId: projId,
          dismissedAt: "2026-12-22T01:00:00.000Z",
        };
        dismissalsByWs[wsId] = [
          ...(dismissalsByWs[wsId] ?? []).filter(
            (d) => d.projectRecordId !== projId,
          ),
          entry,
        ];
        return { dismissal: entry };
      }
      if (method === "defaults.get") {
        return {
          defaults: {
            workspaceConnectionId: wsId,
            memberId: "mem_1",
            connectionGeneration: 1,
            providerId: "claude",
            model: "claude-sonnet-4-6",
            effort: "medium",
            environmentKind: "workspace-only",
            folderPath: null,
            preferWorktree: false,
            localApprovalMode: "standard",
            autoAcceptEditsOptIn: false,
            environmentSelection: null,
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        };
      }
      if (method === "draft.set") {
        return {
          draft: {
            workspaceConnectionId: wsId,
            draftId: String(params?.["draftId"] ?? "draft-1"),
            text: String(params?.["text"] ?? ""),
            attachments: [],
            providerId: (params?.["providerId"] as string | null) ?? null,
            model: (params?.["model"] as string | null) ?? null,
            effort: (params?.["effort"] as string | null) ?? null,
            environmentKind:
              (params?.["environmentKind"] as "workspace-only") ??
              "workspace-only",
            folderPath: (params?.["folderPath"] as string | null) ?? null,
            useWorktree: Boolean(params?.["useWorktree"]),
            localApprovalMode:
              (params?.["localApprovalMode"] as "standard") ?? "standard",
            environmentSelection: params?.["environmentSelection"] ?? null,
            linkedRecords: params?.["linkedRecords"] ?? null,
            fromProjectDefault: Boolean(params?.["fromProjectDefault"]),
            updatedAt: "2026-12-22T00:00:00.000Z",
          },
        };
      }
      if (method === "deviceGrant.grant") {
        const batch = Array.isArray(params?.["batchSpecs"])
          ? (params["batchSpecs"] as Array<Record<string, unknown>>)
          : null;
        if (batch && batch.length > 0) {
          const grants = batch.map((item, idx) => ({
            id: `dg_${rpcCalls.length}_${idx}`,
            workspaceId: String(params?.["workspaceId"] ?? ""),
            memberId: String(params?.["memberId"] ?? "mem_1"),
            scheduleId: String(params?.["scheduleId"] ?? ""),
            commandIdentity: String(item["commandIdentity"] ?? ""),
            workingDir: String(item["workingDir"] ?? ""),
            configVersion: String(params?.["configVersion"] ?? "1"),
            environmentId: (params?.["environmentId"] as string | null) ?? null,
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          }));
          return { grant: grants[0], grants };
        }
        return {
          grant: {
            id: `dg_${rpcCalls.length}`,
            workspaceId: String(params?.["workspaceId"] ?? ""),
            memberId: String(params?.["memberId"] ?? "mem_1"),
            scheduleId: String(params?.["scheduleId"] ?? ""),
            commandIdentity: String(params?.["commandIdentity"] ?? ""),
            workingDir: String(params?.["workingDir"] ?? ""),
            configVersion: String(params?.["configVersion"] ?? "1"),
            environmentId: (params?.["environmentId"] as string | null) ?? null,
            status: "active",
            grantedAt: "2026-12-22T00:00:00.000Z",
            invalidatedAt: null,
          },
        };
      }
      if (method === "deviceGrant.list") {
        return { grants: [] };
      }
      if (method === "deviceGrant.evaluate") {
        const evalMap: Record<string, unknown> = {};
        const scheds = Array.isArray(params?.["schedules"])
          ? (params["schedules"] as Array<{ id: string }>)
          : [];
        for (const s of scheds) {
          evalMap[s.id] = {
            scheduleId: s.id,
            authorized: true,
            failClosedReason: null,
            boundEnvironmentId: "env_proj_1",
            matchedGrantIds: ["dg_eval_1"],
          };
        }
        return { evaluations: evalMap };
      }
      if (method === "connection.list") {
        return {
          connections: [
            {
              id: "ws_proj",
              kind: "paired",
              name: "Projects WS",
              baseUrl: "https://ws-proj.test",
              installationId: "inst_proj",
              memberId: "mem_1",
              memberRole: "owner",
              generation: 1,
              status: "connected",
            },
            {
              id: "ws_other",
              kind: "paired",
              name: "Other WS",
              baseUrl: "https://ws-other.test",
              installationId: "inst_other",
              memberId: "mem_1",
              memberRole: "owner",
              generation: 1,
              status: "connected",
            },
          ],
        };
      }
      return {};
    });

    const store = createCockpitStore(
      {
        ...baseTransport,
        listWorkspaces: async () => [
          {
            id: "ws_proj",
            name: "Projects WS",
            baseUrl: "https://ws-proj.test",
            connected: true,
            hasToken: true,
            lastSyncAt: null,
            lastError: null,
          },
          {
            id: "ws_other",
            name: "Other WS",
            baseUrl: "https://ws-other.test",
            connected: true,
            hasToken: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
      },
      { flushIntervalMs: 10 },
    );

    try {
      await store.selectWorkspace("ws_proj");
      await Promise.all([
        store.loadWorkspaceRepositories("ws_proj"),
        store.loadWorkspaceEnvironments("ws_proj"),
        store.loadWorkspaceEnvironments("ws_proj", { includeArchived: true }),
        store.loadProjectDefaultEnvironments("ws_proj"),
        store.loadProjectDefaultDismissals("ws_proj"),
      ]);

      // 1. workspaceEnvironments stays active-only while allWorkspaceEnvironments includes archived
      assert.deepEqual(
        store.getSnapshot().workspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only", "env_proj_1"],
      );
      assert.deepEqual(
        store.getSnapshot().allWorkspaceEnvironments.map((e) => e.id),
        ["builtin:workspace-only", "env_proj_1", "env_archived_1"],
      );

      // 2. Dismissals CRUD & isolation across workspace switch and unpairWorkspace
      assert.deepEqual(
        store.getSnapshot().projectDefaultDismissals.map((d) => d.projectRecordId),
        ["proj_dismissed_initial"],
      );
      await store.setProjectDefaultDismissal({
        workspaceConnectionId: "ws_proj",
        projectRecordId: "proj_new_dismiss",
        dismissed: true,
      });
      assert.equal(store.getSnapshot().projectDefaultDismissals.length, 2);

      await store.selectWorkspace("ws_other");
      await store.loadProjectDefaultDismissals("ws_other");
      assert.deepEqual(
        store.getSnapshot().projectDefaultDismissals.map((d) => d.projectRecordId),
        ["proj_other"],
      );

      // 3. startProjectThreadDraft resolves active default, skips defaultsByWorkspace mutation, confirms escalation
      await store.selectWorkspace("ws_proj");
      const defaultsSetCountBefore = rpcCalls.filter(
        (c) => c.method === "defaults.set",
      ).length;
      const projDraft = await store.startProjectThreadDraft({
        workspaceConnectionId: "ws_proj",
        projectRecordId: "proj_active",
        projectLabel: "Active Project",
      });
      assert.equal(projDraft.environmentKind, "git-worktree");
      assert.equal(projDraft.folderPath, "/repos/owneverything");
      assert.equal(projDraft.localApprovalMode, "accept-edits");
      assert.equal(projDraft.fromProjectDefault, true);
      assert.deepEqual(projDraft.linkedRecords, [
        {
          module: "projects",
          entity: "project",
          recordId: "proj_active",
          label: "Active Project",
          linkRole: "primary",
        },
      ]);
      assert.equal(
        store.getSnapshot().draftEscalationConfirmedById[projDraft.draftId],
        undefined,
      );
      assert.equal(
        rpcCalls.filter((c) => c.method === "defaults.set").length,
        defaultsSetCountBefore,
      );

      // Switching environments on a draft clears any prior draftEscalationConfirmedById entry
      store.confirmDraftEscalation(projDraft.draftId, true);
      assert.equal(
        store.getSnapshot().draftEscalationConfirmedById[projDraft.draftId],
        true,
      );
      store.updateDraftComposer("ws_proj", {
        environmentKind: "workspace-only",
        folderPath: null,
        useWorktree: false,
        environmentSelection: {
          mode: "workspace",
          environmentId: "builtin:workspace-only",
          primaryRepositoryId: null,
          worktree: false,
          referenceRepositoryIds: [],
        },
        fromProjectDefault: false,
      });
      assert.equal(
        store.getSnapshot().draftEscalationConfirmedById[projDraft.draftId],
        undefined,
      );

      // Archived or missing project default falls back cleanly to workspace-only
      const archFallbackDraft = await store.startProjectThreadDraft({
        workspaceConnectionId: "ws_proj",
        projectRecordId: "proj_arch_default",
        projectLabel: "Archived Default Project",
      });
      assert.equal(archFallbackDraft.environmentKind, "workspace-only");
      assert.equal(archFallbackDraft.fromProjectDefault, false);
      assert.equal(archFallbackDraft.environmentSelection, null);
      assert.equal(archFallbackDraft.linkedRecords?.[0]?.recordId, "proj_arch_default");

      // unpairWorkspace clears dismissals & allWorkspaceEnvironments for ws_proj
      await store.unpairWorkspace("ws_proj");
      assert.equal(
        store.getSnapshot().projectDefaultDismissalsByWorkspace["ws_proj"],
        undefined,
      );
      assert.equal(
        store.getSnapshot().allWorkspaceEnvironmentsByWorkspace["ws_proj"],
        undefined,
      );

      // 4. deriveAutomationCommandSpecs & authorizeAutomationEnvironment
      const baseSchedule = {
        id: "sched_pipe",
        name: "Pipeline",
        enabled: true,
        pausedAt: null,
        pausedReason: null,
        scheduleKind: "cron" as const,
        cronExpression: "0 * * * *",
        timeZone: "UTC",
        runAt: null,
        mode: "script" as const,
        executionTarget: "paired_desktop" as const,
        ownerUserId: "user_1",
        agentId: null,
        threadMode: "fresh" as const,
        threadKey: null,
        prompt: "",
        scriptConfig: {
          workingDir: "/repos/owneverything",
          timeoutMs: 60_000,
          steps: [
            { title: "Action", kind: "action" as const, spec: { action: "crm.deal.search" } },
            { title: "CLI 1", kind: "cli" as const, spec: { preset: "claude" } },
            { title: "CLI Dup", kind: "cli" as const, spec: { preset: "claude" } },
            { title: "Script", kind: "script" as const, spec: { scriptPath: "/repos/owneverything/check.mjs" } },
          ],
        },
        nextRunAt: null,
        lastRunAt: null,
        lastOutcome: null,
        responsibleMemberId: "user_1",
        version: 3,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      };
      assert.deepEqual(
        deriveAutomationCommandSpecs(baseSchedule, {
          claude: "/opt/bin/claude-custom",
        }),
        [
          {
            commandIdentity: "/opt/bin/claude-custom",
            workingDir: "/repos/owneverything",
          },
          {
            commandIdentity: "/repos/owneverything/check.mjs",
            scriptPath: "/repos/owneverything/check.mjs",
            workingDir: "/repos/owneverything",
          },
        ],
      );
      assert.deepEqual(
        deriveAutomationCommandSpecs({
          ...baseSchedule,
          scriptConfig: {
            timeoutMs: 60_000,
            steps: [
              { title: "Only Action", kind: "action" as const, spec: { action: "crm.deal.search" } },
            ],
          },
        }),
        [{ commandIdentity: "pipeline:action" }],
      );

      rpcCalls.length = 0;
      const authorizedGrants = await store.authorizeAutomationEnvironment({
        workspaceId: "ws_other",
        schedule: baseSchedule,
        providerOverrides: { claude: "/opt/bin/claude-custom" },
        environmentId: "env_proj_1",
        workingDir: "/repos/owneverything",
      });
      assert.equal(authorizedGrants.length, 2);
      const grantCalls = rpcCalls.filter((c) => c.method === "deviceGrant.grant");
      assert.equal(grantCalls.length, 1);
      assert.equal(grantCalls[0]?.params["replaceForSchedule"], true);
      assert.deepEqual(grantCalls[0]?.params["batchSpecs"], [
        {
          commandIdentity: "/opt/bin/claude-custom",
          workingDir: "/repos/owneverything",
        },
        {
          commandIdentity: "/repos/owneverything/check.mjs",
          workingDir: "/repos/owneverything",
          scriptPath: "/repos/owneverything/check.mjs",
        },
      ]);
      assert.ok(
        rpcCalls.some(
          (c) =>
            c.method === "env.list" &&
            c.params["workspaceConnectionId"] === "ws_other" &&
            c.params["includeArchived"] === true,
        ),
      );

      // evaluateAutomationGrants populates automationAuthByScheduleId & clears on workspace switch / disconnect / revocation
      await store.refreshConnections();
      await store.selectWorkspace("ws_other");
      await store.evaluateAutomationGrants("ws_other", [baseSchedule], "mem_1");
      assert.deepEqual(
        store.getSnapshot().automationAuthByScheduleId[baseSchedule.id],
        {
          scheduleId: baseSchedule.id,
          authorized: true,
          failClosedReason: null,
          boundEnvironmentId: "env_proj_1",
          matchedGrantIds: ["dg_eval_1"],
        },
      );

      await store.selectWorkspace("ws_proj");
      assert.deepEqual(store.getSnapshot().automationAuthByScheduleId, {});

      await store.evaluateAutomationGrants("ws_proj", [baseSchedule], "mem_1");
      assert.equal(
        store.getSnapshot().automationAuthByScheduleId[baseSchedule.id]?.authorized,
        true,
      );
      await store.unpairWorkspace("ws_proj");
      assert.deepEqual(store.getSnapshot().automationAuthByScheduleId, {});

      // Disconnected evaluateAutomationGrants clears auth cache without throwing
      await store.evaluateAutomationGrants("ws_missing_conn", [baseSchedule], "mem_1");
      assert.deepEqual(store.getSnapshot().automationAuthByScheduleId, {});
    } finally {
      store._disposeTimers();
    }
  });

  it("ADR 0099/0105: startup warms active + non-CLI only, hydrates snapshots, previews quietly with bounded queue, and scopes BYOK refreshes", async () => {
    let release!: () => void;
    let gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fixedDiscoveredAt = "2026-12-30T20:00:00.000Z";
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const transport = makeMockTransport(
      async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "provider.list") {
          return {
            providers: [
              {
                id: "codex",
                displayName: "Codex",
                kind: "codex",
                supportedProfiles: ["business", "code-execution"],
                defaultModel: "gpt-5.4",
                models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
              },
              {
                id: "agy",
                displayName: "Antigravity",
                kind: "agy",
                supportedProfiles: ["business", "code-execution"],
                defaultModel: "gemini-2.5-pro",
                models: [{ id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" }],
              },
              {
                id: "claude",
                displayName: "Claude",
                kind: "claude",
                supportedProfiles: ["business"],
                models: [],
              },
              {
                id: "gemini",
                displayName: "Gemini",
                kind: "gemini",
                supportedProfiles: ["folder-read"],
                models: [],
              },
              {
                id: "byok",
                displayName: "BYOK",
                kind: "byok",
                supportedProfiles: ["business"],
                defaultModel: "anthropic:claude-sonnet-4-5",
                models: [],
              },
            ],
            catalogs: {
              agy: {
                providerId: "agy",
                source: "cached",
                stale: true,
                discoveredAt: "2026-12-30T19:00:00.000Z",
                defaultModel: "neon",
                defaultReasoningEffort: null,
                reasoningLevels: [],
                error: null,
                models: [{ id: "neon", provider: "agy", label: "Neon", ready: true, source: "cached" }],
                health: {
                  available: true,
                  version: null,
                  binaryPath: null,
                  discoveryStatus: "cached",
                },
              },
            },
            overrides: { codex: "/opt/bin/codex" },
          };
        }
        if (method === "provider.listModels") {
          await gate;
          const pid = String(params["providerId"] ?? "");
          return {
            catalogs: pid
              ? {
                  [pid]: {
                    providerId: pid,
                    source: "live",
                    stale: false,
                    discoveredAt: fixedDiscoveredAt,
                    defaultModel: `${pid}-model`,
                    defaultReasoningEffort: null,
                    reasoningLevels: [],
                    error: null,
                    models: [{ id: `${pid}-model`, provider: pid, label: `${pid} Model`, ready: true }],
                    health: {
                      available: true,
                      version: null,
                      binaryPath: null,
                      installed: true,
                      authenticated: true,
                      usable: true,
                      authStatus: "authenticated",
                    },
                  },
                }
              : {},
            providers: [],
          };
        }
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_lazy",
                kind: "paired",
                name: "Lazy Studio",
                baseUrl: "https://lazy.example.com",
                installationId: "inst_lazy",
                memberId: "mem_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              },
            ],
          };
        }
        if (method === "defaults.get") {
          return {
            defaults: {
              providerId: "codex",
              model: "gpt-5.4",
              effort: null,
              environmentKind: "workspace-only",
              folderPath: null,
              preferWorktree: false,
              localApprovalMode: "standard",
              autoAcceptEditsOptIn: false,
            },
          };
        }
        if (method === "draft.get") return { draft: null };
        if (method === "thread.list") return [];
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_lazy",
            name: "Lazy Studio",
            baseUrl: "https://lazy.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
        listByokCredentials: async () => [
          { providerId: "anthropic", configured: false, keyHint: null },
        ],
        setByokCredential: async (providerId, apiKey) => ({
          providerId,
          configured: true,
          keyHint: `...${apiKey.slice(-4)}`,
        }),
        deleteByokCredential: async () => {},
      },
    );

    const store = createCockpitStore(transport);
    try {
      await store.initialize();

      // 1. Zero automatic provider.usage calls (especially NOT agy) and zero provider.probe calls at startup
      assert.equal(
        rpcCalls.some((c) => c.method === "provider.usage"),
        false,
        "initialize() must never call provider.usage automatically",
      );
      assert.equal(
        rpcCalls.some((c) => c.method === "provider.probe"),
        false,
        "initialize() must not probe all CLIs automatically",
      );

      // 2. Startup hydrated providerOverrides and disk-cached inactive CLI snapshot without probing it
      assert.deepEqual(store.getSnapshot().providerOverrides, {
        codex: "/opt/bin/codex",
      });
      assert.equal(store.getSnapshot().providerCatalogs["agy"]?.models[0]?.id, "neon");
      assert.equal(store.getSnapshot().providerCatalogs["agy"]?.stale, true);

      // 3. Startup warms only active ("codex") + non-CLI ("byok"), never inactive CLIs ("agy", "claude", "gemini")
      const requested = () => rpcCalls
        .filter((c) => c.method === "provider.listModels")
        .map((c) => c.params["providerId"]);
      assert.deepEqual(requested(), ["codex", "byok"]);
      // Background startup queue must NOT toggle Settings' manual refresh busy state
      assert.equal(
        store.getSnapshot().operationsByKey["providers:catalog"]?.busy ?? false,
        false,
      );

      // 4. Previewing tabs while slots are busy deduplicates in-flight providers and prioritizes the latest visible tab
      store.previewProviderCatalog("codex");
      store.previewProviderCatalog("claude");
      store.previewProviderCatalog("agy");
      assert.deepEqual(requested(), ["codex", "byok"]);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(requested(), ["codex", "byok", "agy", "claude"]);
      assert.equal(requested().includes("gemini"), false);

      // 5. Previewing an inactive provider updates its catalog quietly without mutating the draft composer or busy state
      rpcCalls.length = 0;
      const draft = store.getSnapshot().draftComposerByWorkspace["ws_lazy"];
      assert.equal(store.getSnapshot().providerCatalogs["agy"]?.models[0]?.id, "agy-model");
      assert.equal(store.getSnapshot().draftComposerByWorkspace["ws_lazy"], draft);

      // 6. Repeating a preview that returns an unchanged catalog does not trigger a redundant store emit
      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications += 1;
      });
      store.previewProviderCatalog("agy");
      await new Promise((resolve) => setImmediate(resolve));
      unsub();
      assert.deepEqual(requested(), ["agy"]);
      assert.equal(notifications, 0);
      assert.equal(
        store.getSnapshot().operationsByKey["providers:catalog"]?.busy ?? false,
        false,
      );

      // 7. Saving/removing a BYOK credential only refreshes "byok", never inactive CLIs or usage
      rpcCalls.length = 0;
      fixedDiscoveredAt = "2026-12-30T20:05:00.000Z";
      await store.saveByokCredential("anthropic", "sk-ant-test-key-1234");
      assert.equal(
        rpcCalls.some((c) => c.method === "provider.usage"),
        false,
      );
      const byokListModels = rpcCalls
        .filter((c) => c.method === "provider.listModels")
        .map((c) => c.params["providerId"]);
      assert.deepEqual(byokListModels, ["byok"]);
      const byokProbes = rpcCalls
        .filter((c) => c.method === "provider.probe")
        .map((c) => c.params["providerId"]);
      assert.deepEqual(byokProbes, ["byok"]);
    } finally {
      store._disposeTimers();
    }
  });

  it("openNewThreadDraftWithPrompt switches from App view to a fresh workspace-only draft pre-filled with the prompt", async () => {
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const transport = makeMockTransport(
      async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "connection.list") {
          return {
            connections: [
              {
                id: "ws_crm",
                kind: "paired",
                name: "HQ",
                baseUrl: "https://hq.example.com",
                installationId: "inst_hq",
                memberId: "mem_1",
                memberRole: "owner",
                generation: 1,
                status: "connected",
              },
            ],
          };
        }
        if (method === "draft.get") return { draft: null };
        if (method === "thread.list") return [];
        return {};
      },
      {
        listWorkspaces: async () => [
          {
            id: "ws_crm",
            name: "HQ",
            baseUrl: "https://hq.example.com",
            hasToken: true,
            connected: true,
            lastSyncAt: null,
            lastError: null,
          },
        ],
      },
    );
    const store = createCockpitStore(transport, { draftDebounceMs: 5 });
    try {
      await store.initialize();
      store.setInlineView("app");
      assert.equal(store.getSnapshot().activeInlineView, "app");

      const draft = await store.openNewThreadDraftWithPrompt(
        "ws_crm",
        "  Add a $20,000 deal for Northwind Logistics.  ",
      );
      const snap = store.getSnapshot();
      assert.equal(snap.activeWorkspaceId, "ws_crm");
      assert.equal(snap.activeInlineView, "threads");
      assert.equal(snap.composeModeByWorkspace["ws_crm"], "draft");
      assert.equal(snap.activeThreadIdByWorkspace["ws_crm"], null);
      assert.equal(draft.text, "Add a $20,000 deal for Northwind Logistics.");
      assert.equal(
        snap.draftComposerByWorkspace["ws_crm"]?.text,
        "Add a $20,000 deal for Northwind Logistics.",
      );
      assert.equal(
        snap.draftComposerByWorkspace["ws_crm"]?.environmentKind,
        "workspace-only",
      );
      const draftSetCall = rpcCalls.find((c) => c.method === "draft.set");
      assert.ok(draftSetCall, "Expected draft.set RPC to persist the prompt");
      assert.equal(
        draftSetCall.params["text"],
        "Add a $20,000 deal for Northwind Logistics.",
      );
      assert.equal(draftSetCall.params["workspaceConnectionId"], "ws_crm");
    } finally {
      store._disposeTimers();
    }
  });
});
