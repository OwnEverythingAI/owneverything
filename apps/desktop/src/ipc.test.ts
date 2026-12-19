import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import {
  FRAME_GAP_TIMEOUT_MS,
  MAX_PENDING_FRAMES,
  type TauriChannelHandle,
  createTauriChannel,
  desktopIpc,
  desktopThreadRpc,
  isTauriRuntime,
} from "./ipc.ts";

function collectSourceFiles(dir: string): string[] {
  const collected: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectSourceFiles(fullPath));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx")
    ) {
      collected.push(fullPath);
    }
  }
  return collected;
}

describe("Cockpit IPC isolation boundary", () => {
  it("contains zero direct fetch() calls in src/ UI code", () => {
    const srcDir = path.dirname(new URL(import.meta.url).pathname);
    const files = collectSourceFiles(srcDir);
    assert.ok(files.length >= 3);

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(srcDir, file);
      assert.equal(
        /\bfetch\s*\(/.test(content),
        false,
        `Cockpit source file ${rel} must never call fetch() directly`,
      );
    }
  });

  it("routes commands exclusively through window.__TAURI_INTERNALS__.invoke", async () => {
    assert.equal(isTauriRuntime(), false);
    const recorded: Array<{ cmd: string; args: unknown }> = [];
    const callbacks = new Map<number, (payload: unknown) => void>();
    let nextCbId = 1;
    const globalObj = globalThis as unknown as {
      window?:
        | {
            __TAURI_INTERNALS__?: {
              invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
              transformCallback?: (cb: (payload: unknown) => void) => number;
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
        invoke: async (cmd, args) => {
          recorded.push({ cmd, args });
          if (cmd === "desktop_list_workspaces") return [];
          if (cmd === "plugin:dialog|open") return "/Users/example/work";
          if (cmd === "plugin:event|listen") return 77;
          if (cmd === "desktop_start_oauth_pairing") {
            return {
              flowId: "flow_1",
              baseUrl: "https://workspace.example.com",
            };
          }
          return [];
        },
      },
    };

    try {
      assert.equal(isTauriRuntime(), true);
      await desktopIpc.listWorkspaces();
      const picked = await desktopIpc.pickDirectory();
      assert.equal(picked, "/Users/example/work");
      await desktopIpc.getLocalModeStatus();
      await desktopIpc.startLocalMode();
      await desktopIpc.stopLocalMode();
      await desktopIpc.openLocalWorkspaceWindow();
      await desktopIpc.migrateLocalToCloud({
        cloudApiUrl: "https://api.example.com",
        workspaceId: "ws_123",
        cloudAuthToken: "session_token",
        ownerEmail: "owner@example.com",
        ownerPassword: "password123456",
      });
      await desktopIpc.setViewState({ threadId: "th_1", scrollOffset: 120 });
      await desktopIpc.searchThreads({ query: "acme", limit: 10 });
      await desktopIpc.saveThreadAttachment({
        threadId: "th_1",
        name: "note.txt",
        mimeType: "text/plain",
        dataBase64: "SGVsbG8=",
      });
      await desktopIpc.deleteThreadAttachment({
        threadId: "th_1",
        attachmentId: "att_1",
      });
      await desktopIpc.getProviderUsage("claude");
      await desktopIpc.triggerAutomation({
        workspaceId: "ws_123",
        scheduleId: "sched_1",
      });
      await desktopIpc.pauseAutomation({
        workspaceId: "ws_123",
        scheduleId: "sched_1",
        expectedVersion: 2,
        reason: "Paused by user",
      });
      await desktopIpc.resumeAutomation({
        workspaceId: "ws_123",
        scheduleId: "sched_1",
        expectedVersion: 3,
      });
      await desktopIpc.listAutomationRuns({
        workspaceId: "ws_123",
        scheduleId: "sched_1",
        limit: 20,
      });
      await desktopIpc.getNotificationPrefs();
      await desktopIpc.setNotificationPrefs(
        {
          enabled: true,
          notifyOnCompletion: true,
          notifyOnFailure: true,
          notifyWhenFocused: false,
        },
        true,
      );
      await desktopIpc.setAttentionBadge(3);
      await desktopIpc.listByokCredentials();
      await desktopIpc.setByokCredential("anthropic", "sk-ant-test-123456");
      await desktopIpc.deleteByokCredential("anthropic");
      await desktopIpc.inspectGitRepo("/Users/example/repo");
      await desktopIpc.threadGitStatus("th_1");
      await desktopIpc.threadGitDiff({ threadId: "th_1", scope: "all" });
      await desktopIpc.threadGitStage({ threadId: "th_1", filePaths: ["a.ts"] });
      await desktopIpc.threadGitUnstage({ threadId: "th_1", filePaths: ["a.ts"] });
      await desktopIpc.threadGitRevertFile({
        threadId: "th_1",
        filePath: "a.ts",
        includeUntracked: false,
      });
      await desktopIpc.inspectThreadWorktree("th_1");
      await desktopIpc.removeThreadWorktree({ threadId: "th_1", force: false });
      await desktopIpc.updateThreadEnvironment({
        threadId: "th_1",
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        environmentConfig: { cwd: "/Users/example/repo" },
        confirmEscalation: true,
      });
      await desktopIpc.setInlineWorkspaceView({
        visible: true,
        workspaceId: "ws_123",
        route: { module: "projects", recordType: "task", recordId: "t_1" },
        bounds: { x: 48, y: 0, width: 960, height: 720 },
      });
      await desktopIpc.reloadInlineWorkspaceView("ws_123");
      const oauthRes = await desktopIpc.startOAuthPairing({
        baseUrl: "https://workspace.example.com",
        name: "Northstar",
        bounds: { x: 48, y: 44, width: 960, height: 676 },
      });
      assert.equal(oauthRes.flowId, "flow_1");
      await desktopIpc.cancelOAuthPairing("flow_1");

      let activeTurnsSeen = 0;
      const unlisten = await desktopIpc.listen<{ activeTurnsCount: number; keepAwakeActive: boolean }>(
        "desktop://active-turns",
        (p) => {
          if (p.activeTurnsCount === 2 && p.keepAwakeActive) activeTurnsSeen += 1;
        },
      );
      callbacks.get(1)?.({
        payload: { activeTurnsCount: 2, keepAwakeActive: true },
      });
      assert.equal(activeTurnsSeen, 1);
      unlisten();

      let notifClickedSeen = 0;
      const unlistenNotif = await desktopIpc.listen<{
        workspaceId?: string;
        threadId?: string;
        view?: string;
      }>("desktop://notification-clicked", (p) => {
        if (p.workspaceId === "ws_123" && p.threadId === "th_1") {
          notifClickedSeen += 1;
        }
      });
      callbacks.get(2)?.({
        payload: { workspaceId: "ws_123", threadId: "th_1", view: "threads" },
      });
      assert.equal(notifClickedSeen, 1);
      unlistenNotif();

      let traySeen = 0;
      const unlistenTray = await desktopIpc.listen<{ action: string }>(
        "desktop://tray-action",
        (p) => {
          if (p.action === "approvals") traySeen += 1;
        },
      );
      callbacks.get(3)?.({ payload: { action: "approvals" } });
      assert.equal(traySeen, 1);
      unlistenTray();

      let oauthSeen = 0;
      const unlistenOAuth = await desktopIpc.listen<{
        status: string;
        flowId: string;
        baseUrl: string;
      }>("desktop://oauth-pairing-state", (p) => {
        if (p.status === "awaiting_user" && p.flowId === "flow_1") {
          oauthSeen += 1;
        }
      });
      callbacks.get(4)?.({
        payload: {
          status: "awaiting_user",
          flowId: "flow_1",
          baseUrl: "https://workspace.example.com",
        },
      });
      assert.equal(oauthSeen, 1);
      unlistenOAuth();

      assert.deepEqual(
        recorded.map((r) => r.cmd),
        [
          "desktop_list_workspaces",
          "plugin:dialog|open",
          "desktop_get_local_mode_status",
          "desktop_start_local_mode",
          "desktop_stop_local_mode",
          "desktop_open_local_workspace_window",
          "desktop_migrate_local_to_cloud",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_get_notification_prefs",
          "desktop_set_notification_prefs",
          "desktop_set_attention_badge",
          "desktop_list_byok_credentials",
          "desktop_set_byok_credential",
          "desktop_delete_byok_credential",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_thread_rpc",
          "desktop_set_inline_workspace_view",
          "desktop_reload_inline_workspace_view",
          "desktop_start_oauth_pairing",
          "desktop_cancel_oauth_pairing",
          "plugin:event|listen",
          "plugin:event|unlisten",
          "plugin:event|listen",
          "plugin:event|unlisten",
          "plugin:event|listen",
          "plugin:event|unlisten",
          "plugin:event|listen",
          "plugin:event|unlisten",
        ],
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("bounds pending channel buffer (> MAX_PENDING_FRAMES), emits synthetic channel_gap reset, and disposes", () => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    const unregistered: number[] = [];
    let nextCbId = 100;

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
        invoke: async () => ({}),
      },
    };

    try {
      const received: unknown[] = [];
      const handle = createTauriChannel<Record<string, unknown>>(
        (msg) => received.push(msg),
        { resetMeta: { threadId: "th_overflow" } },
      );
      const cb = callbacks.get(handle.id);
      assert.ok(cb);

      // Buffer MAX_PENDING_FRAMES (512) out-of-order frames (skipping index 0).
      for (let i = 1; i <= MAX_PENDING_FRAMES; i += 1) {
        cb({ index: i, message: { type: "stream_delta", seq: i } });
      }
      assert.equal(received.length, 0);
      assert.equal(unregistered.length, 0);

      // Frame 513 exceeds MAX_PENDING_FRAMES -> emits channel_gap subscription_reset and disposes.
      cb({
        index: MAX_PENDING_FRAMES + 1,
        message: { type: "stream_delta", seq: MAX_PENDING_FRAMES + 1 },
      });
      assert.deepEqual(received, [
        {
          type: "subscription_reset",
          reason: "channel_gap",
          threadId: "th_overflow",
        },
      ]);
      assert.deepEqual(unregistered, [handle.id]);

      // Subsequent frames (including index 0) are ignored after disposal.
      cb({ index: 0, message: { type: "stream_delta", seq: 0 } });
      assert.equal(received.length, 1);
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("emits synthetic channel_gap reset and disposes when frame gap persists past FRAME_GAP_TIMEOUT_MS", (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const callbacks = new Map<number, (payload: unknown) => void>();
    const unregistered: number[] = [];
    let nextCbId = 200;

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
        invoke: async () => ({}),
      },
    };

    try {
      const received: unknown[] = [];
      const handle = createTauriChannel<Record<string, unknown>>(
        (msg) => received.push(msg),
        { resetMeta: { workspaceConnectionId: "ws_gap" } },
      );
      const cb = callbacks.get(handle.id);
      assert.ok(cb);

      // Deliver index 1 before index 0 and advance past FRAME_GAP_TIMEOUT_MS.
      cb({ index: 1, message: { type: "workspace_thread_updated" } });
      assert.equal(received.length, 0);

      t.mock.timers.tick(FRAME_GAP_TIMEOUT_MS - 1);
      assert.equal(received.length, 0);
      assert.equal(unregistered.length, 0);

      t.mock.timers.tick(1);
      assert.deepEqual(received, [
        {
          type: "subscription_reset",
          reason: "channel_gap",
          workspaceConnectionId: "ws_gap",
        },
      ]);
      assert.deepEqual(unregistered, [handle.id]);
    } finally {
      globalObj.window = prevWindow;
      t.mock.timers.reset();
    }
  });

  it("exposes onChannel handles for disposal and routes Stage 1 workspace/thread pagination & blob RPCs", async () => {
    const callbacks = new Map<number, (payload: unknown) => void>();
    const unregistered: number[] = [];
    const recorded: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let nextCbId = 300;
    let shouldFailRpc = false;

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
          if (shouldFailRpc) {
            throw new Error("RPC rejected");
          }
          return { ok: true };
        },
      },
    };

    try {
      let capturedHandle: TauriChannelHandle | null = null;
      const wsEvents: unknown[] = [];
      await desktopIpc.workspaceSubscribe(
        { workspaceConnectionId: "ws_1" },
        (ev) => wsEvents.push(ev),
        {
          onChannel: (handle) => {
            capturedHandle = handle;
          },
        },
      );
      assert.ok(capturedHandle);
      const handle = capturedHandle as TauriChannelHandle;
      assert.equal(recorded[0]?.cmd, "desktop_thread_rpc");
      assert.equal(recorded[0]?.args?.["method"], "workspace.subscribe");
      assert.deepEqual(recorded[0]?.args?.["params"], {
        workspaceConnectionId: "ws_1",
      });
      assert.equal(recorded[0]?.args?.["onEvent"], handle.serialize());

      // Deliver frame 0 before disposing, then dispose handle and confirm frame 1 is ignored.
      const cb = callbacks.get(handle.id);
      assert.ok(cb);
      cb({ index: 0, message: { type: "workspace_thread_removed", threadId: "t1" } });
      assert.equal(wsEvents.length, 1);

      handle.dispose();
      assert.deepEqual(unregistered, [handle.id]);
      cb({ index: 1, message: { type: "workspace_thread_removed", threadId: "t2" } });
      assert.equal(wsEvents.length, 1);

      await desktopIpc.workspaceUnsubscribe({
        workspaceConnectionId: "ws_1",
        subscriptionId: "wsub_1",
      });
      await desktopIpc.getThreadEvents({
        threadId: "th_1",
        afterSeq: 5,
        limit: 100,
      });
      await desktopIpc.getThreadMessages({
        threadId: "th_1",
        beforeSeq: 25,
        limit: 50,
      });
      await desktopIpc.getMessageBlob({
        threadId: "th_1",
        messageId: "msg_big",
      });

      assert.deepEqual(
        recorded.slice(1).map((r) => ({
          method: r.args?.["method"],
          params: r.args?.["params"],
        })),
        [
          {
            method: "workspace.unsubscribe",
            params: { workspaceConnectionId: "ws_1", subscriptionId: "wsub_1" },
          },
          {
            method: "thread.getEvents",
            params: { threadId: "th_1", afterSeq: 5, limit: 100 },
          },
          {
            method: "thread.getMessages",
            params: { threadId: "th_1", beforeSeq: 25, limit: 50 },
          },
          {
            method: "thread.getMessageBlob",
            params: { threadId: "th_1", messageId: "msg_big" },
          },
        ],
      );

      // Rejected RPC auto-disposes the opened channel handle.
      shouldFailRpc = true;
      let failedHandle: TauriChannelHandle | null = null;
      await assert.rejects(
        () =>
          desktopThreadRpc(
            "thread.subscribe",
            { threadId: "th_fail" },
            () => {},
            {
              onChannel: (h) => {
                failedHandle = h;
              },
            },
          ),
        /RPC rejected/,
      );
      assert.ok(failedHandle);
      assert.ok(unregistered.includes((failedHandle as TauriChannelHandle).id));
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("routes Stage 2 lazy compose, draft, attachment, defaults, and localApprovalMode RPCs through desktop_thread_rpc", async () => {
    const recorded: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const globalObj = globalThis as unknown as {
      window?:
        | {
            __TAURI_INTERNALS__?: {
              invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
            };
          }
        | undefined;
    };
    const prevWindow = globalObj.window;
    globalObj.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => {
          recorded.push({ cmd, ...(args !== undefined ? { args } : {}) });
          return {};
        },
      },
    };

    try {
      await desktopIpc.getDraft("ws_1");
      await desktopIpc.setDraft({
        workspaceConnectionId: "ws_1",
        draftId: "draft-1",
        text: "Hello",
        environmentKind: "granted-folder",
        folderPath: "/repo",
        useWorktree: false,
        localApprovalMode: "accept-edits",
      });
      await desktopIpc.saveDraftAttachment({
        workspaceConnectionId: "ws_1",
        draftId: "draft-1",
        name: "spec.md",
        mimeType: "text/markdown",
        dataBase64: "IyBTcGVj",
      });
      await desktopIpc.deleteDraftAttachment({
        workspaceConnectionId: "ws_1",
        draftId: "draft-1",
        attachmentId: "att_d1",
      });
      await desktopIpc.getComposerDefaults("ws_1");
      await desktopIpc.setComposerDefaults({
        workspaceConnectionId: "ws_1",
        providerId: "codex",
        environmentKind: "git-worktree",
        folderPath: "/repo",
        preferWorktree: true,
        localApprovalMode: "accept-edits",
        autoAcceptEditsOptIn: true,
      });
      await desktopIpc.createAndSendThread({
        workspaceConnectionId: "ws_1",
        text: "Start work",
        clientRequestId: "req_1",
        environmentKind: "granted-folder",
        capabilityProfile: "folder-write",
        localApprovalMode: "accept-edits",
        confirmEscalation: true,
      });
      await desktopIpc.updateThreadEnvironment({
        threadId: "th_1",
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
        localApprovalMode: "full-access",
        confirmEscalation: true,
      });

      assert.equal(
        recorded.every((r) => r.cmd === "desktop_thread_rpc"),
        true,
      );
      assert.deepEqual(
        recorded.map((r) => r.args?.["method"]),
        [
          "draft.get",
          "draft.set",
          "draft.attachment.save",
          "draft.attachment.delete",
          "defaults.get",
          "defaults.set",
          "thread.createAndSend",
          "thread.updateEnvironment",
        ],
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("routes Stage 3 provider.listModels, sendTurn, and enqueueFollowUp while preserving explicit null resets", async () => {
    const recorded: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    const globalObj = globalThis as unknown as {
      window?:
        | {
            __TAURI_INTERNALS__?: {
              invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
            };
          }
        | undefined;
    };
    const prevWindow = globalObj.window;
    globalObj.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd, args) => {
          recorded.push({ cmd, ...(args !== undefined ? { args } : {}) });
          return {};
        },
      },
    };

    try {
      await desktopIpc.listProviderModels({
        providerId: "claude",
        forceRefresh: true,
      });
      await desktopIpc.sendTurn({
        threadId: "th_1",
        text: "Reset model and effort",
        providerId: "codex",
        model: null,
        effort: null,
      });
      await desktopIpc.enqueueFollowUp({
        threadId: "th_1",
        text: "Queued with effort",
        providerId: "claude",
        modelOverride: null,
        effort: "high",
        localApprovalMode: "accept-edits",
      });

      assert.equal(
        recorded.every((r) => r.cmd === "desktop_thread_rpc"),
        true,
      );
      assert.deepEqual(
        recorded.map((r) => r.args?.["method"]),
        ["provider.listModels", "thread.sendTurn", "thread.enqueueFollowUp"],
      );
      const sendParams = recorded[1]?.args?.["params"] as Record<string, unknown>;
      assert.equal(sendParams["model"], null);
      assert.equal(sendParams["effort"], null);
      assert.equal(Object.hasOwn(sendParams, "model"), true);
      assert.equal(Object.hasOwn(sendParams, "effort"), true);

      const queueParams = recorded[2]?.args?.["params"] as Record<string, unknown>;
      assert.equal(queueParams["providerId"], "claude");
      assert.equal(queueParams["modelOverride"], null);
      assert.equal(queueParams["effort"], "high");
      assert.equal(queueParams["localApprovalMode"], "accept-edits");
      assert.equal(Object.hasOwn(queueParams, "modelOverride"), true);
    } finally {
      globalObj.window = prevWindow;
    }
  });
});
