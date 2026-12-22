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
  formatIpcError,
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

  it("formatIpcError handles Error, string, { message } objects, and fallbacks", () => {
    assert.equal(
      formatIpcError(new Error("  NOT_A_GIT_REPO: bad path "), "Fallback"),
      "NOT_A_GIT_REPO: bad path",
    );
    assert.equal(formatIpcError(new Error("   "), "Fallback"), "Fallback");
    assert.equal(
      formatIpcError("  WORKTREE_NOT_OWNED: foreign worktree  ", "Fallback"),
      "WORKTREE_NOT_OWNED: foreign worktree",
    );
    assert.equal(formatIpcError("   ", "Fallback"), "Fallback");
    assert.equal(
      formatIpcError({ message: " CONFLICT: branch exists " }, "Fallback"),
      "CONFLICT: branch exists",
    );
    assert.equal(formatIpcError({ message: "" }, "Fallback"), "Fallback");
    assert.equal(formatIpcError(null, "Fallback"), "Fallback");
    assert.equal(formatIpcError(42, "Fallback"), "Fallback");
  });

  it("normalizes raw string and object Tauri rejections into Error instances with optional .code", async () => {
    let nextRejection: unknown = "NOT_A_GIT_REPO: /tmp/plain is not a git repo";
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
        invoke: async () => {
          throw nextRejection;
        },
      },
    };

    try {
      await assert.rejects(
        () =>
          desktopIpc.updateThreadEnvironment({
            threadId: "th_1",
            capabilityProfile: "code-execution",
            environmentKind: "git-worktree",
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message,
            "NOT_A_GIT_REPO: /tmp/plain is not a git repo",
          );
          assert.equal((err as { code?: string }).code, "NOT_A_GIT_REPO");
          return true;
        },
      );

      nextRejection = "[CONFLICT] Active checkout already exists";
      await assert.rejects(
        () =>
          desktopIpc.registerLocalRepository({
            workspaceConnectionId: "ws_1",
            folderPath: "/tmp/repo",
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(
            err.message,
            "[CONFLICT] Active checkout already exists",
          );
          assert.equal((err as { code?: string }).code, "CONFLICT");
          return true;
        },
      );

      nextRejection = "Plain string rejection";
      await assert.rejects(
        () => desktopIpc.listWorkspaces(),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, "Plain string rejection");
          assert.equal((err as { code?: string }).code, undefined);
          return true;
        },
      );

      nextRejection = { message: "WORKTREE_NOT_OWNED: cannot remove" };
      await assert.rejects(
        () => desktopIpc.removeThreadWorktree({ threadId: "th_1" }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, "WORKTREE_NOT_OWNED: cannot remove");
          assert.equal((err as { code?: string }).code, "WORKTREE_NOT_OWNED");
          return true;
        },
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("routes workspace-scoped folder grants and Phase 1/2/3 repo + subthread RPCs", async () => {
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
      await desktopIpc.listGrantedFolders();
      await desktopIpc.listGrantedFolders("ws_1", "mem_1");
      await desktopIpc.listScopedGrantedFolders();
      await desktopIpc.addGrantedFolder("/repos/oe", "ws_1", "mem_1");
      await desktopIpc.prepareCloneFolder("/repos", "new-repo", "ws_1", "mem_1");
      await desktopIpc.removeGrantedFolder("/repos/oe", "ws_1", "mem_1");

      await desktopIpc.listRepositories({ workspaceConnectionId: "ws_1" });
      await desktopIpc.registerLocalRepository({
        workspaceConnectionId: "ws_1",
        folderPath: "/repos/oe",
        name: "OwnEverything",
        shortTag: "oe",
      });
      await desktopIpc.updateRepository({
        workspaceConnectionId: "ws_1",
        repositoryId: "wrep_1",
        shortTag: "oe-main",
      });
      await desktopIpc.removeRepositoryCheckout({
        workspaceConnectionId: "ws_1",
        checkoutId: "chk_1",
      });
      await desktopIpc.ghProbe();
      await desktopIpc.ghList({ org: "owneverythingai", query: "oe", limit: 10 });
      await desktopIpc.ghClone({
        workspaceConnectionId: "ws_1",
        ownerWithName: "owneverythingai/owneverything",
        targetParentDir: "/repos",
      });
      await desktopIpc.spawnChildThread({
        parentThreadId: "th_parent",
        confirmEscalation: true,
        spec: {
          clientRequestId: "child_req_1",
          title: "Backend fix",
          prompt: "Fix endpoint",
          repositoryId: "wrep_1",
          useWorktree: true,
        },
      });
      await desktopIpc.spawnChildBatch({
        parentThreadId: "th_parent",
        idempotencyKey: "batch_1",
        confirmEscalation: true,
        maxConcurrency: 2,
        specs: [
          {
            clientRequestId: "child_req_2",
            title: "Frontend fix",
            prompt: "Fix UI",
          },
        ],
      });
      await desktopIpc.setThreadLead({ threadId: "th_parent", isLead: true });
      await desktopIpc.setThreadResolution({
        threadId: "th_child",
        resolutionState: "resolved",
        outcome: { summary: "Done" },
      });
      await desktopIpc.listChildThreads({ parentThreadId: "th_parent" });
      await desktopIpc.attachThreadRecord({
        threadId: "th_parent",
        module: "projects",
        entity: "task",
        recordId: "task_1",
        label: "PROD-31",
        linkRole: "primary",
      });
      await desktopIpc.getGitHubStatus({ workspaceConnectionId: "ws_1" });
      await desktopIpc.startGitHubConnect({
        workspaceConnectionId: "ws_1",
        returnTo: "/github?view=repositories",
      });
      await desktopIpc.selectGitHubRepos({
        workspaceConnectionId: "ws_1",
        installationId: "inst_1",
        expectedVersion: 1,
        addRepositoryIds: ["1001"],
        removeRepositoryIds: ["1002"],
      });
      await desktopIpc.setGitHubSync({
        workspaceConnectionId: "ws_1",
        syncEnabled: true,
      });
      await desktopIpc.disconnectGitHub({
        workspaceConnectionId: "ws_1",
        installationId: "inst_1",
        expectedVersion: 2,
      });
      await desktopIpc.syncThreadGitHubPr({
        workspaceConnectionId: "ws_1",
        threadId: "th_1",
        repositoryId: "wrep_1",
        headRef: "feat/m5b",
      });
      await desktopIpc.discoverGitHub({
        workspaceConnectionId: "ws_1",
        installationId: "inst_1",
        cursor: "cursor_2",
        limit: 25,
      });
      await desktopIpc.retargetQueuedInput({
        threadId: "th_1",
        inputId: "qin_1",
      });
      await desktopIpc.inspectGitRepo("/repos/oe", "ws_1");
      await desktopIpc.listEnvironments({ workspaceConnectionId: "ws_1" });
      await desktopIpc.createEnvironment({
        workspaceConnectionId: "ws_1",
        name: "Full-stack",
        runtimeKind: "git-worktree",
        primaryRepositoryId: "repo_1",
        referenceRepositoryIds: ["repo_2"],
      });
      await desktopIpc.updateEnvironment({
        workspaceConnectionId: "ws_1",
        environmentId: "env_1",
        name: "Full-stack v2",
      });
      await desktopIpc.archiveEnvironment({
        workspaceConnectionId: "ws_1",
        environmentId: "env_1",
        archived: true,
      });
      await desktopIpc.listProjectDefaultEnvironments({
        workspaceConnectionId: "ws_1",
      });
      await desktopIpc.setProjectDefaultEnvironment({
        workspaceConnectionId: "ws_1",
        projectRecordId: "proj_1",
        environmentId: "env_1",
      });

      assert.deepEqual(recorded.slice(0, 6), [
        { cmd: "desktop_list_granted_folders" },
        {
          cmd: "desktop_list_granted_folders",
          args: { workspaceId: "ws_1", memberId: "mem_1" },
        },
        { cmd: "desktop_list_scoped_granted_folders" },
        {
          cmd: "desktop_add_granted_folder",
          args: { path: "/repos/oe", workspaceId: "ws_1", memberId: "mem_1" },
        },
        {
          cmd: "desktop_prepare_clone_folder",
          args: {
            parentDir: "/repos",
            repoName: "new-repo",
            workspaceId: "ws_1",
            memberId: "mem_1",
          },
        },
        {
          cmd: "desktop_remove_granted_folder",
          args: { path: "/repos/oe", workspaceId: "ws_1", memberId: "mem_1" },
        },
      ]);

      assert.deepEqual(
        recorded.slice(6).map((r) => ({
          cmd: r.cmd,
          method: r.args?.["method"],
        })),
        [
          { cmd: "desktop_thread_rpc", method: "repo.list" },
          { cmd: "desktop_thread_rpc", method: "repo.registerLocal" },
          { cmd: "desktop_thread_rpc", method: "repo.update" },
          { cmd: "desktop_thread_rpc", method: "repo.removeCheckout" },
          { cmd: "desktop_thread_rpc", method: "repo.ghProbe" },
          { cmd: "desktop_thread_rpc", method: "repo.ghList" },
          { cmd: "desktop_thread_rpc", method: "repo.ghClone" },
          { cmd: "desktop_thread_rpc", method: "thread.spawnChild" },
          { cmd: "desktop_thread_rpc", method: "thread.spawnBatch" },
          { cmd: "desktop_thread_rpc", method: "thread.setLead" },
          { cmd: "desktop_thread_rpc", method: "thread.setResolution" },
          { cmd: "desktop_thread_rpc", method: "thread.listChildren" },
          { cmd: "desktop_thread_rpc", method: "thread.attachRecord" },
          { cmd: "desktop_thread_rpc", method: "github.status" },
          { cmd: "desktop_thread_rpc", method: "github.connectStart" },
          { cmd: "desktop_thread_rpc", method: "github.selectRepos" },
          { cmd: "desktop_thread_rpc", method: "github.setSync" },
          { cmd: "desktop_thread_rpc", method: "github.disconnect" },
          { cmd: "desktop_thread_rpc", method: "github.syncThreadPr" },
          { cmd: "desktop_thread_rpc", method: "github.discover" },
          { cmd: "desktop_thread_rpc", method: "thread.retargetQueuedInput" },
          { cmd: "desktop_thread_rpc", method: "git.inspectRepo" },
          { cmd: "desktop_thread_rpc", method: "env.list" },
          { cmd: "desktop_thread_rpc", method: "env.create" },
          { cmd: "desktop_thread_rpc", method: "env.update" },
          { cmd: "desktop_thread_rpc", method: "env.archive" },
          { cmd: "desktop_thread_rpc", method: "env.projectDefault.list" },
          { cmd: "desktop_thread_rpc", method: "env.projectDefault.set" },
        ],
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("enforces Rust ALLOWED_THREAD_RPC_METHODS parity for projectDefaultDismissal and forwards draft linkedRecords + fromProjectDefault", async () => {
    const ipcPolicyRs = fs.readFileSync(
      path.resolve(
        path.dirname(new URL(import.meta.url).pathname),
        "../src-tauri/src/ipc_policy.rs",
      ),
      "utf8",
    );
    const allowlistBlockMatch = ipcPolicyRs.match(
      /pub const ALLOWED_THREAD_RPC_METHODS:[\s\S]*?=\s*&\[([\s\S]*?)\];/,
    );
    assert.ok(allowlistBlockMatch, "Missing ALLOWED_THREAD_RPC_METHODS in ipc_policy.rs");
    const allowlistedMethods = new Set(
      Array.from(allowlistBlockMatch[1]!.matchAll(/"([^"]+)"/g)).map(
        (m) => m[1]!,
      ),
    );
    for (const requiredMethod of [
      "env.projectDefaultDismissal.list",
      "env.projectDefaultDismissal.set",
      "env.projectDefault.list",
      "env.projectDefault.set",
      "draft.set",
      "thread.createAndSend",
      "deviceGrant.grant",
      "deviceGrant.evaluate",
    ]) {
      assert.equal(
        allowlistedMethods.has(requiredMethod),
        true,
        `Method ${requiredMethod} must be allowlisted in Rust ipc_policy.rs`,
      );
    }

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
      await desktopIpc.listProjectDefaultDismissals({
        workspaceConnectionId: "ws_1",
      });
      await desktopIpc.setProjectDefaultDismissal({
        workspaceConnectionId: "ws_1",
        projectRecordId: "proj_1",
        dismissed: true,
      });
      await desktopIpc.setDraft({
        workspaceConnectionId: "ws_1",
        draftId: "draft-proj",
        text: "Investigate project",
        environmentKind: "git-worktree",
        folderPath: "/repos/oe",
        useWorktree: true,
        localApprovalMode: "accept-edits",
        linkedRecords: [
          {
            module: "projects",
            entity: "project",
            recordId: "proj_1",
            label: "Launch Q4",
            linkRole: "primary",
          },
        ],
        fromProjectDefault: true,
      });
      await desktopIpc.evaluateDeviceGrants({
        workspaceId: "ws_1",
        memberId: "mem_1",
        schedules: [
          {
            id: "sched_1",
            mode: "agent",
            version: 2,
            scriptConfig: { commandId: "claude" },
          },
        ],
      });

      assert.deepEqual(
        recorded.map((r) => ({
          cmd: r.cmd,
          method: r.args?.["method"],
          params: r.args?.["params"],
        })),
        [
          {
            cmd: "desktop_thread_rpc",
            method: "env.projectDefaultDismissal.list",
            params: { workspaceConnectionId: "ws_1" },
          },
          {
            cmd: "desktop_thread_rpc",
            method: "env.projectDefaultDismissal.set",
            params: {
              workspaceConnectionId: "ws_1",
              projectRecordId: "proj_1",
              dismissed: true,
            },
          },
          {
            cmd: "desktop_thread_rpc",
            method: "draft.set",
            params: {
              workspaceConnectionId: "ws_1",
              draftId: "draft-proj",
              text: "Investigate project",
              environmentKind: "git-worktree",
              folderPath: "/repos/oe",
              useWorktree: true,
              localApprovalMode: "accept-edits",
              linkedRecords: [
                {
                  module: "projects",
                  entity: "project",
                  recordId: "proj_1",
                  label: "Launch Q4",
                  linkRole: "primary",
                },
              ],
              fromProjectDefault: true,
            },
          },
          {
            cmd: "desktop_thread_rpc",
            method: "deviceGrant.evaluate",
            params: {
              workspaceId: "ws_1",
              memberId: "mem_1",
              schedules: [
                {
                  id: "sched_1",
                  mode: "agent",
                  version: 2,
                  scriptConfig: { commandId: "claude" },
                },
              ],
            },
          },
        ],
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });

  it("routes legacy Keychain import and secret storage recovery reset commands through desktop IPC", async () => {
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
          if (cmd === "desktop_import_legacy_keychain_secrets") {
            return {
              importedKeys: 3,
              skippedExisting: 0,
              hasLocalSecrets: true,
              importedInstallationId: "11111111-2222-4333-8444-555555555555",
            };
          }
          return {
            ok: true,
            relaunchRequired: false,
            message: "reset",
            status: {
              mode: "paired",
              initialized: false,
              pgRunning: false,
              pgPort: null,
              localOrigin: null,
              mcpUrl: null,
              nodeRunning: false,
              hasLocalKeys: false,
              dataDir: "/tmp/oe",
              secretStorageBackend: "local_file",
              secretStorageState: "empty",
              secretStorageMessage: null,
            },
          };
        },
      },
    };

    try {
      const imported = await desktopIpc.importLegacyKeychainSecrets();
      assert.equal(imported.importedKeys, 3);
      assert.equal(imported.hasLocalSecrets, true);

      const reset = await desktopIpc.resetSecretStorageRecovery(true);
      assert.equal(reset.ok, true);

      assert.deepEqual(recorded, [
        { cmd: "desktop_import_legacy_keychain_secrets" },
        { cmd: "desktop_reset_secret_storage_recovery", args: { confirm: true } },
      ]);
    } finally {
      globalObj.window = prevWindow;
    }
  });
});
