import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  LocalWorkspaceRuntime,
  buildLocalWorkspaceEnv,
  findFreeLoopbackPort,
  resolveDefaultCommands,
} from "./local-runtime.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe("LocalWorkspaceRuntime", () => {
  it("builds strict 127.0.0.1 env with unified encryption keys and embedded worker", () => {
    const agentKey = Buffer.alloc(32, 7).toString("base64");
    const env = buildLocalWorkspaceEnv({
      databaseUrl: "postgres://owneverything:secret@127.0.0.1:5432/owneverything",
      authSecret: "super-secret-local-auth-token-at-least-32-chars",
      agentEncryptionKey: agentKey,
      port: 4321,
      baseEnv: {
        PATH: "/usr/bin",
        OWNEVERYTHING_OIDC_CLIENT_SECRET: "must-not-leak-to-local",
      },
    });

    assert.equal(env["HOST"], "127.0.0.1");
    assert.equal(env["NITRO_HOST"], "127.0.0.1");
    assert.equal(env["PORT"], "4321");
    assert.equal(env["NITRO_PORT"], "4321");
    assert.equal(env["OWNEVERYTHING_AUTH_MODE"], "local");
    assert.equal(env["OWNEVERYTHING_PUBLIC_URL"], "http://127.0.0.1:4321");
    assert.equal(env["OWNEVERYTHING_ORGANIZATION_ID"], "local");
    assert.equal(
      env["OWNEVERYTHING_AUTH_SECRET"],
      "super-secret-local-auth-token-at-least-32-chars",
    );
    assert.equal(env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_APP_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_INBOX_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_OPS_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"], agentKey);
    assert.equal(env["OWNEVERYTHING_EMBEDDED_WORKER"], "1");
    assert.equal(env["OWNEVERYTHING_OIDC_CLIENT_SECRET"], undefined);
  });

  it("starts, reports status, and cleanly stops a local Node server bound to 127.0.0.1", async () => {
    const dir = await makeTempDir("oe-local-rt-");
    const serverScript = path.join(dir, "mock-local-server.mjs");
    const envCaptureFile = path.join(dir, "captured-env.json");

    await writeFile(
      serverScript,
      `
import http from "node:http";
import fs from "node:fs";

fs.writeFileSync(${JSON.stringify(envCaptureFile)}, JSON.stringify(process.env));
const port = Number(process.env.PORT);
const host = process.env.HOST;
const server = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", mode: "local" }));
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, host);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 50,
    });

    assert.deepEqual(runtime.getStatus(), {
      running: false,
      port: null,
      origin: null,
      mcpUrl: null,
    });

    const preferredPort = await findFreeLoopbackPort();
    const agentKey = Buffer.alloc(32, 3).toString("base64");
    const authSecret = "local-auth-secret-with-more-than-32-characters";
    const status = await runtime.start({
      databaseUrl: "postgres://owneverything:pw@127.0.0.1:5432/owneverything",
      authSecret,
      agentEncryptionKey: agentKey,
      preferredPort,
    });

    assert.equal(status.running, true);
    assert.equal(status.port, preferredPort);
    assert.equal(status.origin, `http://127.0.0.1:${preferredPort}`);
    assert.equal(status.mcpUrl, `http://127.0.0.1:${preferredPort}/api/mcp`);
    assert.deepEqual(runtime.getStatus(), status);

    const captured = JSON.parse(
      await (await import("node:fs/promises")).readFile(envCaptureFile, "utf8"),
    ) as Record<string, string>;
    assert.equal(captured["HOST"], "127.0.0.1");
    assert.equal(captured["OWNEVERYTHING_AUTH_MODE"], "local");
    assert.equal(captured["OWNEVERYTHING_EMBEDDED_WORKER"], "1");
    assert.equal(captured["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"], agentKey);

    // Idempotent start returns the same instance.
    const sameStatus = await runtime.start({
      databaseUrl: "postgres://owneverything:pw@127.0.0.1:5432/owneverything",
      authSecret,
      agentEncryptionKey: agentKey,
    });
    assert.deepEqual(sameStatus, status);

    const stopped = await runtime.stop();
    assert.deepEqual(stopped, {
      running: false,
      port: null,
      origin: null,
      mcpUrl: null,
    });
  });

  it("terminates spawned local server automatically when stdin closes (orphan prevention on Rust SIGKILL)", async () => {
    const dir = await makeTempDir("oe-local-orphan-");
    const serverScript = path.join(dir, "mock-child-server.mjs");
    const sidecarDriver = path.join(dir, "sidecar-driver.ts");
    const pidFile = path.join(dir, "child.pid");

    await writeFile(
      serverScript,
      `
import http from "node:http";
import fs from "node:fs";

fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const localRuntimeModuleUrl = new URL("./local-runtime.ts", import.meta.url).href;
    await writeFile(
      sidecarDriver,
      `
import { LocalWorkspaceRuntime, installParentDisconnectGuards } from ${JSON.stringify(localRuntimeModuleUrl)};

const runtime = new LocalWorkspaceRuntime({
  serverCommand: { command: process.execPath, args: [${JSON.stringify(serverScript)}], cwd: ${JSON.stringify(dir)} },
  healthTimeoutMs: 5_000,
  healthPollIntervalMs: 40,
});

installParentDisconnectGuards({
  onShutdown: () => runtime.stop(1_000),
});

// Keep stdin flowing so 'end'/'close' fires immediately when parent closes the pipe.
process.stdin.resume();

const status = await runtime.start({
  databaseUrl: "postgres://owneverything:pw@127.0.0.1:5432/owneverything",
  authSecret: "orphan-test-auth-secret-at-least-32-characters",
  agentEncryptionKey: ${JSON.stringify(Buffer.alloc(32, 9).toString("base64"))},
});
process.stdout.write(JSON.stringify(status) + "\\n");
`,
    );

    const sidecarProc = spawn(
      process.execPath,
      [sidecarDriver],
      {
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    let driverStderr = "";
    sidecarProc.stderr.on("data", (chunk: Buffer) => {
      driverStderr += chunk.toString("utf8");
    });

    const startedLine = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        sidecarProc.kill("SIGKILL");
        reject(new Error(`Timed out waiting for sidecar driver to start: ${driverStderr}`));
      }, 10_000);
      sidecarProc.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      sidecarProc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Sidecar driver exited early with code ${code}: ${driverStderr}`));
      });
    });

    const parsed = JSON.parse(startedLine) as { running: boolean; port: number };
    assert.equal(parsed.running, true);

    const childPid = Number(
      (await (await import("node:fs/promises")).readFile(pidFile, "utf8")).trim(),
    );
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    // Abruptly close stdin (simulating Tauri Rust parent dying with SIGKILL).
    const exitPromise = new Promise<number | null>((resolve) => {
      sidecarProc.once("exit", (code) => resolve(code));
    });
    sidecarProc.stdin.destroy();

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Sidecar did not exit on stdin EOF")), 5_000),
      ),
    ]);
    assert.equal(exitCode, 0);

    // Verify grandchild Node server is also dead (no orphaned process).
    let grandchildAlive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    assert.equal(grandchildAlive, false, "Local server grandchild must not be orphaned");
  });

  it("awaits 3s SIGKILL escalation when child traps SIGTERM and stdin closes (shared shutdownPromise)", async () => {
    const dir = await makeTempDir("oe-local-sigterm-trap-");
    const serverScript = path.join(dir, "stubborn-child.mjs");
    const sidecarDriver = path.join(dir, "stubborn-driver.ts");
    const pidFile = path.join(dir, "stubborn.pid");

    await writeFile(
      serverScript,
      `
import http from "node:http";
import fs from "node:fs";

// Intentionally trap and ignore SIGTERM so only SIGKILL can stop it.
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
server.listen(Number(process.env.PORT), process.env.HOST);
`,
    );

    const localRuntimeModuleUrl = new URL("./local-runtime.ts", import.meta.url).href;
    await writeFile(
      sidecarDriver,
      `
import readline from "node:readline";
import { LocalWorkspaceRuntime, installParentDisconnectGuards } from ${JSON.stringify(localRuntimeModuleUrl)};

const runtime = new LocalWorkspaceRuntime({
  serverCommand: { command: process.execPath, args: [${JSON.stringify(serverScript)}], cwd: ${JSON.stringify(dir)} },
  healthTimeoutMs: 5_000,
  healthPollIntervalMs: 40,
});

let shutdownPromise: Promise<void> | null = null;
const shutdownAll = (graceMs = 3_000): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = Promise.allSettled([runtime.stop(graceMs)]).then(() => {});
  return shutdownPromise;
};

installParentDisconnectGuards({
  onShutdown: () => shutdownAll(3_000),
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  void shutdownAll(3_000).finally(() => process.exit(0));
});

const status = await runtime.start({
  databaseUrl: "postgres://owneverything:pw@127.0.0.1:5432/owneverything",
  authSecret: "stubborn-auth-secret-at-least-32-characters-long",
  agentEncryptionKey: ${JSON.stringify(Buffer.alloc(32, 12).toString("base64"))},
});
process.stdout.write(JSON.stringify(status) + "\\n");
`,
    );

    const sidecarProc = spawn(process.execPath, [sidecarDriver], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    let driverStderr = "";
    sidecarProc.stderr.on("data", (chunk: Buffer) => {
      driverStderr += chunk.toString("utf8");
    });

    const startedLine = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        sidecarProc.kill("SIGKILL");
        reject(new Error(`Timed out waiting for stubborn driver: ${driverStderr}`));
      }, 10_000);
      sidecarProc.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      sidecarProc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Stubborn driver exited early (${code}): ${driverStderr}`));
      });
    });

    const parsed = JSON.parse(startedLine) as { running: boolean };
    assert.equal(parsed.running, true);

    const childPid = Number(
      (await (await import("node:fs/promises")).readFile(pidFile, "utf8")).trim(),
    );
    assert.ok(Number.isInteger(childPid) && childPid > 0);

    const destroyedAt = Date.now();
    const exitPromise = new Promise<number | null>((resolve) => {
      sidecarProc.once("exit", (code) => resolve(code));
    });
    sidecarProc.stdin.destroy();

    const exitCode = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Sidecar did not exit after 3s SIGKILL grace")), 8_000),
      ),
    ]);
    const elapsedMs = Date.now() - destroyedAt;
    assert.equal(exitCode, 0);
    assert.ok(
      elapsedMs >= 2_500,
      `Expected sidecar to wait for 3s SIGKILL grace before exiting, exited in ${elapsedMs}ms`,
    );

    let grandchildAlive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    assert.equal(grandchildAlive, false, "Stubborn SIGTERM-ignoring child must be SIGKILLed");
  });

  it("aborts an in-flight start() immediately when stop() is called during health polling", async () => {
    const dir = await makeTempDir("oe-local-abort-start-");
    const serverScript = path.join(dir, "never-healthy.mjs");
    await writeFile(
      serverScript,
      `
import http from "node:http";
const server = http.createServer((_req, res) => {
  res.writeHead(503);
  res.end();
});
server.listen(Number(process.env.PORT), process.env.HOST);
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    );

    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      healthTimeoutMs: 60_000,
      healthPollIntervalMs: 100,
    });

    const startPromise = runtime.start({
      databaseUrl: "postgres://owneverything:pw@127.0.0.1:5432/owneverything",
      authSecret: "abort-start-auth-secret-at-least-32-characters",
      agentEncryptionKey: Buffer.alloc(32, 13).toString("base64"),
    });

    // Give spawn a moment, then stop() before the 60s healthTimeoutMs elapses.
    await new Promise((r) => setTimeout(r, 150));
    const stopStarted = Date.now();
    const [startOutcome, stopStatus] = await Promise.all([
      startPromise.then(
        () => ({ ok: true as const }),
        (err: Error) => ({ ok: false as const, message: err.message }),
      ),
      runtime.stop(250),
    ]);
    const stopElapsed = Date.now() - stopStarted;

    assert.equal(startOutcome.ok, false);
    if (!startOutcome.ok) {
      assert.match(startOutcome.message, /aborted/i);
    }
    assert.equal(stopStatus.running, false);
    assert.ok(stopElapsed < 3_000, `stop() stalled for ${stopElapsed}ms`);
  });

  it("fails closed when explicit OWNEVERYTHING_LOCAL_*_ENTRY points to a missing path", () => {
    const prevServer = process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"];
    const prevMigrate = process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"];
    try {
      process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"] = "/nonexistent/oe-server.mjs";
      delete process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"];
      assert.throws(
        () => resolveDefaultCommands(os.tmpdir(), 4123),
        /OWNEVERYTHING_LOCAL_SERVER_ENTRY does not exist/,
      );

      delete process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"];
      process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"] = "/nonexistent/oe-migrate.mjs";
      assert.throws(
        () => resolveDefaultCommands(os.tmpdir(), 4123),
        /OWNEVERYTHING_LOCAL_MIGRATE_ENTRY does not exist/,
      );
    } finally {
      if (prevServer === undefined) delete process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"];
      else process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"] = prevServer;
      if (prevMigrate === undefined) delete process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"];
      else process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"] = prevMigrate;
    }
  });

  it("scrubs sensitive secrets if local server fails before becoming healthy", async () => {
    const dir = await makeTempDir("oe-local-scrub-");
    const badServer = path.join(dir, "bad-server.mjs");
    await writeFile(
      badServer,
      `
console.error("Failed connecting with", process.env.DATABASE_URL, process.env.OWNEVERYTHING_AUTH_SECRET, process.env.OWNEVERYTHING_AGENT_ENCRYPTION_KEY);
process.exit(1);
`,
    );

    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [badServer], cwd: dir },
      healthTimeoutMs: 2_000,
      healthPollIntervalMs: 50,
    });

    const dbPassword = "super_secret_pg_password_999";
    const authSecret = "super_secret_local_auth_secret_32_plus_chars";
    const agentKey = Buffer.alloc(32, 11).toString("base64");

    await assert.rejects(
      () =>
        runtime.start({
          databaseUrl: `postgres://owneverything:${dbPassword}@127.0.0.1:5432/owneverything`,
          authSecret,
          agentEncryptionKey: agentKey,
        }),
      (err: Error) => {
        assert.equal(err.message.includes(dbPassword), false);
        assert.equal(err.message.includes(authSecret), false);
        assert.equal(err.message.includes(agentKey), false);
        assert.ok(err.message.includes("[REDACTED]"));
        return true;
      },
    );
  });
});
