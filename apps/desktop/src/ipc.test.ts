import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { desktopIpc, isTauriRuntime } from "./ipc.ts";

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
});
