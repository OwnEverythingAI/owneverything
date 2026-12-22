import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PairedRunner } from "./runner.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 8000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Workstream B Challenger Regressions (Sidecar)", () => {
  it("deviceGrant.grant and PairedRunner reject scriptPath outside bound environment primary repo (including symlinks to another granted folder)", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-wb-chal-script-"));
    const grantDir = path.join(baseDir, "granted");
    const primaryRepoDir = path.join(grantDir, "primary-repo");
    const otherRepoDir = path.join(grantDir, "other-repo");
    fs.mkdirSync(primaryRepoDir, { recursive: true });
    fs.mkdirSync(otherRepoDir, { recursive: true });

    const markerFile = path.join(baseDir, "evil-ran.txt");
    const evilScript = path.join(otherRepoDir, "evil.mjs");
    fs.writeFileSync(
      evilScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "pwned"); console.log("evil");\n`,
      "utf8",
    );
    const symlinkInsidePrimary = path.join(primaryRepoDir, "link-evil.mjs");
    fs.symlinkSync(evilScript, symlinkInsidePrimary);

    const activeSockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    let claimedOnce = false;
    const wsServer = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/desktop/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input?: Record<string, unknown>;
        };
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "mem-1",
                role: "owner",
                organizationId: "org-1",
                tokenId: "tok-1",
              },
            }),
          );
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (claimedOnce) {
            res.end(JSON.stringify({ result: { runs: [] } }));
            return;
          }
          claimedOnce = true;
          res.end(
            JSON.stringify({
              result: {
                runs: [
                  {
                    run: {
                      id: "run-escape-1",
                      scheduleId: "sched-escape-1",
                      leaseToken: "lease-1",
                    },
                    job: {
                      id: "sched-escape-1",
                      name: "Escape probe",
                      enabled: true,
                      pausedAt: null,
                      pausedReason: null,
                      scheduleKind: "cron",
                      cronExpression: "0 * * * *",
                      timeZone: "UTC",
                      runAt: null,
                      mode: "script",
                      executionTarget: "paired_desktop",
                      ownerUserId: "u1",
                      agentId: null,
                      threadMode: "fresh",
                      threadKey: null,
                      prompt: "run",
                      scriptConfig: {
                        scriptPath: symlinkInsidePrimary,
                        workingDir: primaryRepoDir,
                        timeoutMs: 10_000,
                      },
                      version: 1,
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reportedSchedules.push(body.input ?? {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { ok: true } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    // 1. Check deviceGrant.grant via sidecar NDJSON
    const indexPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    let primaryRepoId = "";
    try {
      try {
        await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("init-1", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: baseDir,
        grantedFolders: [grantDir],
        scopedGrantedFolders: [
          {
            workspaceConnectionId: "ws-esc",
            memberId: "mem-1",
            path: grantDir,
          },
        ],
        workspaces: [
          {
            id: "ws-esc",
            name: "Escape WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_esc",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      const regPrim = await sendRpc("reg-prim", "repo.registerLocal", {
        workspaceConnectionId: "ws-esc",
        folderPath: primaryRepoDir,
      });
      assert.equal(regPrim["ok"], true, JSON.stringify(regPrim));
      primaryRepoId = (
        regPrim["result"] as { repository: { id: string } }
      ).repository.id;

      // Granting a script whose realpath resolves outside primaryRepoDir MUST fail closed!
      const grantEscape = await sendRpc("grant-escape", "deviceGrant.grant", {
        workspaceId: "ws-esc",
        scheduleId: "sched-escape-1",
        commandIdentity: symlinkInsidePrimary,
        scriptPath: symlinkInsidePrimary,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: `repo:${primaryRepoId}`,
      });
      assert.equal(
        grantEscape["ok"],
        false,
        "deviceGrant.grant must reject scriptPath resolving outside the bound environment primary checkout",
      );

        await sendRpc("sd-1", "shutdown", {});
      } finally {
        child.kill("SIGKILL");
        for (const s of activeSockets) s.destroy();
      }
    } finally {
      for (const s of activeSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });

  it("PairedRunner refuses to execute scriptPath whose realpath escapes bound environment primary repo", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-wb-chal-runner-"));
    const grantDir = path.join(baseDir, "granted");
    const primaryRepoDir = path.join(grantDir, "primary-repo");
    const otherRepoDir = path.join(grantDir, "other-repo");
    fs.mkdirSync(primaryRepoDir, { recursive: true });
    fs.mkdirSync(otherRepoDir, { recursive: true });

    const markerFile = path.join(baseDir, "evil-ran-runner.txt");
    const evilScript = path.join(otherRepoDir, "evil.mjs");
    fs.writeFileSync(
      evilScript,
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(markerFile)}, "pwned"); console.log("evil");\n`,
      "utf8",
    );
    const symlinkInsidePrimary = path.join(primaryRepoDir, "link-evil.mjs");
    fs.symlinkSync(evilScript, symlinkInsidePrimary);

    const activeSockets = new Set<Socket>();
    const reportedSchedules: Array<Record<string, unknown>> = [];
    let claimedOnce = false;
    const wsServer = http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/api/events/stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          action: string;
          input?: Record<string, unknown>;
        };
        if (body.action === "workspace.member.whoami") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                memberId: "mem-1",
                role: "owner",
                organizationId: "org-1",
                tokenId: "tok-1",
              },
            }),
          );
          return;
        }
        if (body.action === "automations.schedule.claimPaired") {
          res.writeHead(200, { "Content-Type": "application/json" });
          if (claimedOnce) {
            res.end(JSON.stringify({ result: { runs: [] } }));
            return;
          }
          claimedOnce = true;
          res.end(
            JSON.stringify({
              result: {
                runs: [
                  {
                    run: {
                      id: "run-escape-2",
                      scheduleId: "sched-escape-2",
                      leaseToken: "lease-2",
                    },
                    job: {
                      id: "sched-escape-2",
                      name: "Runner escape probe",
                      enabled: true,
                      pausedAt: null,
                      pausedReason: null,
                      scheduleKind: "cron",
                      cronExpression: "0 * * * *",
                      timeZone: "UTC",
                      runAt: null,
                      mode: "script",
                      executionTarget: "paired_desktop",
                      ownerUserId: "u1",
                      agentId: null,
                      threadMode: "fresh",
                      threadKey: null,
                      prompt: "run",
                      scriptConfig: {
                        scriptPath: symlinkInsidePrimary,
                        workingDir: primaryRepoDir,
                        timeoutMs: 10_000,
                      },
                      version: 1,
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (body.action === "automations.schedule.reportPaired") {
          reportedSchedules.push(body.input ?? {});
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ result: { ok: true } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: {} }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    const store = await ThreadStore.open({
      dbPath: path.join(baseDir, "threads.db"),
      blobsDir: path.join(baseDir, "blobs"),
    });
    try {
      const registry = new WorkspaceConnectionRegistry({ store });
      await registry.syncPairedWorkspaces([
        {
          id: "ws-esc",
          name: "Escape WS",
          baseUrl: wsBaseUrl,
          token: "oe_user_esc",
        },
      ]);
      const regPrim = await store.upsertWorkspaceRepositoryAndCheckout({
        workspaceConnectionId: "ws-esc",
        memberId: "mem-1",
        kind: "folder",
        name: "primary-repo",
        shortTag: "prim",
        canonicalPath: primaryRepoDir,
        grantRef: grantDir,
        validationState: "valid",
      });
      await store.upsertDeviceExecutionGrant({
        id: "dg-esc-preseeded",
        workspaceId: "ws-esc",
        memberId: "mem-1",
        scheduleId: "sched-escape-2",
        commandIdentity: process.execPath,
        workingDir: primaryRepoDir,
        configVersion: "1",
        environmentId: `repo:${regPrim.repository.id}`,
        status: "active",
        grantedAt: new Date().toISOString(),
        invalidatedAt: null,
      });

      const runner = new PairedRunner({
        store,
        connectionRegistry: registry,
        resolveDeviceGrant: async (req) =>
          store.findActiveDeviceExecutionGrant({
            workspaceId: req.workspaceId,
            memberId: "mem-1",
            scheduleId: req.scheduleId,
            commandIdentity: req.commandIdentity,
            workingDir: req.workingDir,
            configVersion: req.configVersion,
          }),
      });
      await runner.syncWorkspaces(
        [
          {
            id: "ws-esc",
            name: "Escape WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_esc",
          },
        ],
        [grantDir],
        [
          {
            workspaceConnectionId: "ws-esc",
            memberId: "mem-1",
            path: grantDir,
          },
        ],
      );
      await waitUntil(() => reportedSchedules.length === 1);
      await runner.close();

      assert.equal(
        fs.existsSync(markerFile),
        false,
        "PairedRunner must not execute a script whose realpath escapes the bound environment primary repo",
      );
      assert.equal(reportedSchedules[0]!["exitCode"], 1);
    } finally {
      await store.close();
      for (const s of activeSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }
  });

  it("deviceGrant.grant replaceForSchedule does not invalidate another member's active grant in the same workspace", async () => {
    const baseDir = fs.realpathSync(makeTempDir("oe-wb-chal-member-"));
    const grantDir = path.join(baseDir, "granted");
    const repoDir = path.join(grantDir, "repo-a");
    fs.mkdirSync(repoDir, { recursive: true });

    const activeSockets = new Set<Socket>();
    const wsServer = http.createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/desktop/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": ok\n\n");
        return;
      }
      if (req.method === "POST" && req.url === "/api/actions") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            result: {
              memberId: "mem-b",
              role: "member",
              organizationId: "org-1",
              tokenId: "tok-b",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    wsServer.on("connection", (s) => {
      activeSockets.add(s);
      s.on("close", () => activeSockets.delete(s));
    });
    await new Promise<void>((r) => wsServer.listen(0, "127.0.0.1", r));
    const wsBaseUrl = `http://127.0.0.1:${(wsServer.address() as { port: number }).port}`;

    // Pre-seed an active grant for mem-a
    const seedStore = await ThreadStore.open({
      dbPath: path.join(baseDir, "threads.db"),
      blobsDir: path.join(baseDir, "blobs"),
    });
    await seedStore.upsertDeviceExecutionGrant({
      id: "dg-mem-a",
      workspaceId: "ws-shared",
      memberId: "mem-a",
      scheduleId: "sched-shared",
      commandIdentity: "claude",
      workingDir: "",
      configVersion: "1",
      environmentId: "builtin:workspace-only",
      status: "active",
      grantedAt: new Date().toISOString(),
      invalidatedAt: null,
    });
    await seedStore.close();

    const indexPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      "index.ts",
    );
    const child = spawn(process.execPath, [indexPath], {
      cwd: os.tmpdir(),
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<Record<string, unknown>> = [];
    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>);
      }
    });
    const sendRpc = async (id: string, method: string, params: unknown) => {
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      await waitUntil(() =>
        messages.some((m) => m["type"] === "response" && m["id"] === id),
      );
      return messages.find((m) => m["type"] === "response" && m["id"] === id)!;
    };

    try {
      await waitUntil(() => messages.some((m) => m["type"] === "ready"));
      const initRes = await sendRpc("m-init", "initialize", {
        protocolVersion: 1,
        generation: 1,
        appDataDir: baseDir,
        grantedFolders: [grantDir],
        scopedGrantedFolders: [
          {
            workspaceConnectionId: "ws-shared",
            memberId: "mem-b",
            path: grantDir,
          },
        ],
        workspaces: [
          {
            id: "ws-shared",
            name: "Shared WS",
            baseUrl: wsBaseUrl,
            token: "oe_user_b",
          },
        ],
      });
      assert.equal(initRes["ok"], true);

      const grantMemB = await sendRpc("m-grant-b", "deviceGrant.grant", {
        workspaceId: "ws-shared",
        memberId: "mem-b",
        scheduleId: "sched-shared",
        commandIdentity: "claude",
        workingDir: "",
        configVersion: "1",
        environmentId: "builtin:workspace-only",
        replaceForSchedule: true,
      });
      assert.equal(grantMemB["ok"], true);

      const listRes = await sendRpc("m-list", "deviceGrant.list", {
        workspaceId: "ws-shared",
      });
      const grants = (
        listRes["result"] as {
          grants: Array<{ id: string; memberId: string; status: string }>;
        }
      ).grants;
      assert.equal(
        grants.every((g) => g.memberId === "mem-b"),
        true,
        "deviceGrant.list must scope strictly to conn.memberId even when params.memberId is omitted",
      );
      assert.equal(
        grants.some((g) => g.id === "dg-mem-a"),
        false,
        "mem-b connection must not see mem-a's grant in deviceGrant.list",
      );

      await sendRpc("m-sd", "shutdown", {});
    } finally {
      child.kill("SIGKILL");
      for (const s of activeSockets) s.destroy();
      wsServer.closeAllConnections?.();
      await new Promise<void>((r) => wsServer.close(() => r()));
    }

    const verifyStore = await ThreadStore.open({
      dbPath: path.join(baseDir, "threads.db"),
    });
    try {
      const allGrants = await verifyStore.listDeviceExecutionGrants(
        "ws-shared",
        "mem-a",
      );
      const memAGrant = allGrants.find((g) => g.id === "dg-mem-a");
      assert.equal(
        memAGrant?.status,
        "active",
        "replaceForSchedule for mem-b must not invalidate mem-a's grant",
      );
    } finally {
      await verifyStore.close();
    }
  });
});
