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
          recorded.push({ cmd, args });
          if (cmd === "desktop_list_workspaces") return [];
          if (cmd === "plugin:dialog|open") return "/Users/example/work";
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
        ],
      );
    } finally {
      globalObj.window = prevWindow;
    }
  });
});
