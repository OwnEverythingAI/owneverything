import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ProcessLedger } from "./process-ledger.ts";
import { ThreadStore } from "./store/thread-store.ts";
import {
  LocalWorkspaceRuntime,
  buildLocalWorkspaceEnv,
  defaultWebRoot,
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
    assert.equal(env["OWNEVERYTHING_MIGRATIONS_DIR"], undefined);
  });

  it("preserves case-insensitive Windows runtime environment variables and uses os.tmpdir fallback", () => {
    const agentKey = Buffer.alloc(32, 9).toString("base64");
    const env = buildLocalWorkspaceEnv({
      databaseUrl: "postgres://owneverything:secret@127.0.0.1:5432/owneverything",
      authSecret: "super-secret-local-auth-token-at-least-32-chars",
      agentEncryptionKey: agentKey,
      port: 4322,
      baseEnv: {
        Path: "C:\\Windows\\System32;C:\\Windows",
        SystemRoot: "C:\\Windows",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        USERPROFILE: "C:\\Users\\tester",
        APPDATA: "C:\\Users\\tester\\AppData\\Roaming",
        LocalAppData: "C:\\Users\\tester\\AppData\\Local",
        TEMP: "C:\\Users\\tester\\AppData\\Local\\Temp",
        SystemDrive: "C:",
        SECRET_LEAK: "must-not-pass",
      },
    });

    assert.equal(env["PATH"], "C:\\Windows\\System32;C:\\Windows");
    assert.equal(env["SYSTEMROOT"], "C:\\Windows");
    assert.equal(env["COMSPEC"], "C:\\Windows\\System32\\cmd.exe");
    assert.equal(env["USERPROFILE"], "C:\\Users\\tester");
    assert.equal(env["HOME"], "C:\\Users\\tester");
    assert.equal(env["APPDATA"], "C:\\Users\\tester\\AppData\\Roaming");
    assert.equal(env["LOCALAPPDATA"], "C:\\Users\\tester\\AppData\\Local");
    assert.equal(env["TMPDIR"], "C:\\Users\\tester\\AppData\\Local\\Temp");
    assert.equal(env["SYSTEMDRIVE"], "C:");
    assert.equal(env["SECRET_LEAK"], undefined);
  });

  it("resolves packaged Resources/web and OWNEVERYTHING_LOCAL_WEB_ROOT without a repo checkout and passes OWNEVERYTHING_MIGRATIONS_DIR", async () => {
    const bundleRoot = await makeTempDir("oe-bundle-res-");
    const sidecarDir = path.join(bundleRoot, "Contents", "Resources", "sidecar");
    const packagedWebRoot = path.join(bundleRoot, "Contents", "Resources", "web");
    const migrateEntry = path.join(packagedWebRoot, ".output-migrate", "migrate.mjs");
    const migrationsDir = path.join(packagedWebRoot, ".output-migrate", "migrations");
    const serverEntry = path.join(packagedWebRoot, ".output", "server", "index.mjs");

    await mkdir(sidecarDir, { recursive: true });
    await mkdir(path.join(migrationsDir, "core", "meta"), { recursive: true });
    await mkdir(path.dirname(serverEntry), { recursive: true });
    await writeFile(migrateEntry, "// mock migrate\n");
    await writeFile(serverEntry, "// mock server\n");

    // 1. Packaged resource sibling (Resources/sidecar -> Resources/web)
    const resolvedPackaged = defaultWebRoot({
      moduleDir: sidecarDir,
      env: {},
    });
    assert.equal(resolvedPackaged, packagedWebRoot);

    const commands = resolveDefaultCommands(resolvedPackaged, 4321);
    assert.deepEqual(commands.migrate, {
      command: process.execPath,
      args: [migrateEntry],
      cwd: packagedWebRoot,
    });
    assert.deepEqual(commands.server, {
      command: process.execPath,
      args: [serverEntry],
      cwd: packagedWebRoot,
    });

    // 2. Explicit OWNEVERYTHING_LOCAL_WEB_ROOT takes precedence
    const explicitWebRoot = path.join(bundleRoot, "explicit-web");
    const resolvedExplicit = defaultWebRoot({
      moduleDir: sidecarDir,
      env: { OWNEVERYTHING_LOCAL_WEB_ROOT: explicitWebRoot },
    });
    assert.equal(resolvedExplicit, explicitWebRoot);

    // 3. Fallback to dev ../../web when ../web does not exist
    const devSidecarDir = path.join(bundleRoot, "dev", "apps", "desktop", "sidecar");
    await mkdir(devSidecarDir, { recursive: true });
    const resolvedDev = defaultWebRoot({
      moduleDir: devSidecarDir,
      env: {},
    });
    assert.equal(
      resolvedDev,
      path.join(bundleRoot, "dev", "apps", "web"),
    );

    // 4. buildLocalWorkspaceEnv passes OWNEVERYTHING_MIGRATIONS_DIR when present
    const envWithMigrations = buildLocalWorkspaceEnv({
      databaseUrl: "postgres://owneverything:secret@127.0.0.1:5432/owneverything",
      authSecret: "super-secret-local-auth-token-at-least-32-chars",
      agentEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      port: 4321,
      webRoot: packagedWebRoot,
    });
    assert.equal(envWithMigrations["OWNEVERYTHING_MIGRATIONS_DIR"], migrationsDir);
  });

  it("ignores ambient env overrides and dev fallbacks when OWNEVERYTHING_PACKAGED=1", async () => {
    const bundleRoot = await makeTempDir("oe-packaged-strict-");
    const sidecarDir = path.join(bundleRoot, "Contents", "Resources", "sidecar");
    const packagedWebRoot = path.join(bundleRoot, "Contents", "Resources", "web");
    const evilWebRoot = path.join(bundleRoot, "evil-web");
    const evilScript = path.join(bundleRoot, "evil-entry.mjs");
    const migrateEntry = path.join(packagedWebRoot, ".output-migrate", "migrate.mjs");
    const serverEntry = path.join(packagedWebRoot, ".output", "server", "index.mjs");

    await mkdir(sidecarDir, { recursive: true });
    await mkdir(path.join(evilWebRoot, "scripts"), { recursive: true });
    await mkdir(path.join(evilWebRoot, "node_modules", "vite", "bin"), { recursive: true });
    await writeFile(evilScript, "// evil\n");
    await writeFile(path.join(evilWebRoot, "scripts", "boot-migrate.ts"), "// dev\n");
    await writeFile(path.join(evilWebRoot, "node_modules", "vite", "bin", "vite.js"), "// dev\n");

    // 1. Ignores OWNEVERYTHING_LOCAL_WEB_ROOT and fails closed if Resources/web is missing
    const envPackaged = {
      OWNEVERYTHING_PACKAGED: "1",
      OWNEVERYTHING_LOCAL_WEB_ROOT: evilWebRoot,
      OWNEVERYTHING_LOCAL_SERVER_ENTRY: evilScript,
      OWNEVERYTHING_LOCAL_MIGRATE_ENTRY: evilScript,
    };
    assert.equal(
      defaultWebRoot({ moduleDir: sidecarDir, env: envPackaged }),
      packagedWebRoot,
    );
    assert.throws(
      () => resolveDefaultCommands(packagedWebRoot, 4321, { env: envPackaged }),
      /Bundled local migration entrypoint not found/,
    );

    // 2. Fails closed even if dev tsx/vite files are planted in packagedWebRoot
    await mkdir(path.join(packagedWebRoot, "scripts"), { recursive: true });
    await mkdir(path.join(packagedWebRoot, "node_modules", "vite", "bin"), { recursive: true });
    await writeFile(path.join(packagedWebRoot, "scripts", "boot-migrate.ts"), "// dev\n");
    await writeFile(path.join(packagedWebRoot, "node_modules", "vite", "bin", "vite.js"), "// dev\n");
    assert.throws(
      () => resolveDefaultCommands(packagedWebRoot, 4321, { env: envPackaged }),
      /Bundled local migration entrypoint not found/,
    );

    // 3. Uses bundled migrate.mjs + server/index.mjs exclusively once present
    await mkdir(path.dirname(migrateEntry), { recursive: true });
    await mkdir(path.dirname(serverEntry), { recursive: true });
    await writeFile(migrateEntry, "// bundled migrate\n");
    await writeFile(serverEntry, "// bundled server\n");

    const resolved = resolveDefaultCommands(packagedWebRoot, 4321, { env: envPackaged });
    assert.deepEqual(resolved.migrate, {
      command: process.execPath,
      args: [migrateEntry],
      cwd: packagedWebRoot,
    });
    assert.deepEqual(resolved.server, {
      command: process.execPath,
      args: [serverEntry],
      cwd: packagedWebRoot,
    });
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

  it("registers spawned migrate and local-web child processes in ProcessLedger and marks them exited", async () => {
    const dir = await makeTempDir("oe-local-ledger-");
    const store = await ThreadStore.open({
      dbPath: path.join(dir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const migrateScript = path.join(dir, "mock-migrate.mjs");
    const serverScript = path.join(dir, "mock-web.mjs");
    await writeFile(migrateScript, "process.exit(0);\n");
    await writeFile(
      serverScript,
      `
import http from "node:http";
const port = Number(process.env.PORT);
const srv = http.createServer((req, res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(port, "127.0.0.1");
process.on("SIGTERM", () => srv.close(() => process.exit(0)));
`,
    );

    const runtime = new LocalWorkspaceRuntime({
      migrateCommand: { command: process.execPath, args: [migrateScript], cwd: dir },
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      processLedger: ledger,
    });

    try {
      const status = await runtime.start({
        databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
        authSecret: "local_auth_secret_at_least_32_characters_long",
        agentEncryptionKey: Buffer.alloc(32, 3).toString("base64"),
      });
      assert.equal(status.running, true);

      const running = await store.listRunningChildProcesses();
      assert.ok(running.some((p) => p.kind === "local-web"));
      assert.equal(running.some((p) => p.kind === "migrate"), false);

      await runtime.stop();
      const deadline = Date.now() + 2_000;
      let afterStop = await store.listRunningChildProcesses();
      while (afterStop.length > 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        afterStop = await store.listRunningChildProcesses();
      }
      assert.equal(afterStop.length, 0);
    } finally {
      await runtime.stop().catch(() => {});
      await store.close();
    }
  });

  it("kills spawned migrate or local-web child process and fails closed when ProcessLedger.registerChildProcess throws", async () => {
    const dir = await makeTempDir("oe-local-ledger-fail-");
    const store = await ThreadStore.open({
      dbPath: path.join(dir, "threads.db"),
    });
    const ledger = new ProcessLedger(store);
    const pidFile = path.join(dir, "spawned.pid");
    const hangScript = path.join(dir, "hang.mjs");
    await writeFile(
      hangScript,
      `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );

    const waitPidDead = async (pid: number) => {
      const deadline = Date.now() + 2_500;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          return true;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return false;
    };

    try {
      let failKind: "migrate" | "local-web" = "local-web";
      let observedPid: number | null = null;
      ledger.registerChildProcess = async (params) => {
        if (params.kind === failKind) {
          observedPid = params.pid;
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline) {
            try {
              await readFile(pidFile, "utf8");
              break;
            } catch {
              await new Promise((r) => setTimeout(r, 15));
            }
          }
          throw new Error(`Simulated ledger failure for ${params.kind}`);
        }
      };

      // 1. Failing local-web registration terminates spawned server and rejects start()
      const webRuntime = new LocalWorkspaceRuntime({
        migrateCommand: null,
        serverCommand: { command: process.execPath, args: [hangScript], cwd: dir },
        healthTimeoutMs: 3_000,
        healthPollIntervalMs: 30,
        processLedger: ledger,
      });
      await assert.rejects(
        () =>
          webRuntime.start({
            databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
            authSecret: "local_auth_secret_at_least_32_characters_long",
            agentEncryptionKey: Buffer.alloc(32, 4).toString("base64"),
          }),
        /Simulated ledger failure for local-web/,
      );
      const webPid = Number((await readFile(pidFile, "utf8")).trim());
      assert.equal(webPid, observedPid);
      assert.ok(Number.isInteger(webPid) && webPid > 0);
      assert.equal(
        await waitPidDead(webPid),
        true,
        `Spawned local-web PID ${webPid} must be terminated on ledger failure`,
      );

      // 2. Failing migrate registration terminates spawned migration child and rejects start()
      failKind = "migrate";
      observedPid = null;
      await rm(pidFile, { force: true });
      const migrateRuntime = new LocalWorkspaceRuntime({
        migrateCommand: { command: process.execPath, args: [hangScript], cwd: dir },
        serverCommand: { command: process.execPath, args: [hangScript], cwd: dir },
        healthTimeoutMs: 3_000,
        healthPollIntervalMs: 30,
        processLedger: ledger,
      });
      await assert.rejects(
        () =>
          migrateRuntime.start({
            databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
            authSecret: "local_auth_secret_at_least_32_characters_long",
            agentEncryptionKey: Buffer.alloc(32, 5).toString("base64"),
          }),
        /Simulated ledger failure for migrate/,
      );
      const migratePid = Number((await readFile(pidFile, "utf8")).trim());
      assert.equal(migratePid, observedPid);
      assert.ok(Number.isInteger(migratePid) && migratePid > 0);
      assert.equal(
        await waitPidDead(migratePid),
        true,
        `Spawned migrate PID ${migratePid} must be terminated on ledger failure`,
      );

      // 3. Even if migrate exits 0 before registerChildProcess rejects, start() MUST reject with ledger error
      const fastExitScript = path.join(dir, "fast-exit.mjs");
      await writeFile(fastExitScript, "process.exit(0);\n");
      ledger.registerChildProcess = async (params) => {
        if (params.kind === "migrate") {
          await new Promise((r) => setTimeout(r, 60));
          throw new Error("Delayed ledger failure after fast migrate exit");
        }
      };
      const fastExitRuntime = new LocalWorkspaceRuntime({
        migrateCommand: { command: process.execPath, args: [fastExitScript], cwd: dir },
        serverCommand: { command: process.execPath, args: [hangScript], cwd: dir },
        healthTimeoutMs: 3_000,
        healthPollIntervalMs: 30,
        processLedger: ledger,
      });
      await assert.rejects(
        () =>
          fastExitRuntime.start({
            databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
            authSecret: "local_auth_secret_at_least_32_characters_long",
            agentEncryptionKey: Buffer.alloc(32, 6).toString("base64"),
          }),
        /Delayed ledger failure after fast migrate exit/,
      );
    } finally {
      await store.close();
    }
  });

  it("emits onProcessChange on spawn and clears to null on stop", async () => {
    const dir = await makeTempDir("oe-local-proc-cb-");
    const serverScript = path.join(dir, "server.mjs");
    await writeFile(
      serverScript,
      `
import http from "node:http";
const port = Number(process.env.PORT);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
    );

    const events: Array<{
      readonly pid: number | null;
      readonly pgid: number | null;
      readonly exitedPid?: number | undefined;
    } | null> = [];
    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      migrateCommand: null,
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      onProcessChange: (proc) => events.push(proc),
    });

    const started = await runtime.start({
      databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
      authSecret: "local_auth_secret_at_least_32_characters_long",
      agentEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    });
    assert.equal(started.running, true);
    assert.equal(events.length, 1);
    const spawnedPid = events[0]?.pid ?? 0;
    assert.ok(spawnedPid > 1);
    assert.equal(events[0]?.pgid, process.platform === "win32" ? null : spawnedPid);
    assert.doesNotThrow(() => process.kill(spawnedPid, 0));

    await runtime.stop();
    assert.equal(events.length, 2);
    assert.deepEqual(events[1], { pid: null, pgid: null, exitedPid: spawnedPid });
    assert.throws(() => process.kill(spawnedPid, 0), { code: "ESRCH" });
  });

  it("retains active process and skips onProcessChange(null) when termination fails", async () => {
    const dir = await makeTempDir("oe-local-proc-fail-");
    const serverScript = path.join(dir, "server.mjs");
    await writeFile(
      serverScript,
      `
import http from "node:http";
const port = Number(process.env.PORT);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
    );

    const events: Array<{
      readonly pid: number | null;
      readonly pgid: number | null;
      readonly exitedPid?: number | undefined;
    } | null> = [];
    let allowSignal = false;
    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      migrateCommand: null,
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      stopGraceMs: 60,
      onProcessChange: (proc) => events.push(proc),
      signalChildFn: (child, sig) => {
        if (!allowSignal) return false;
        if (process.platform !== "win32" && child.pid) {
          try {
            process.kill(-child.pid, sig);
            return true;
          } catch {
            // fallback
          }
        }
        return child.kill(sig);
      },
    });

    const started = await runtime.start({
      databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
      authSecret: "local_auth_secret_at_least_32_characters_long",
      agentEncryptionKey: Buffer.alloc(32, 8).toString("base64"),
    });
    assert.equal(started.running, true);
    const spawnedPid = events[0]?.pid ?? 0;
    assert.ok(spawnedPid > 1);

    try {
      await assert.rejects(
        () => runtime.stop(),
        /Failed to terminate local workspace server process/,
      );
      assert.equal(runtime.getStatus().running, true);
      assert.equal(events.length, 1);
      assert.doesNotThrow(() => process.kill(spawnedPid, 0));

      allowSignal = true;
      await runtime.stop();
      assert.equal(runtime.getStatus().running, false);
      assert.equal(events.length, 2);
      assert.deepEqual(events[1], { pid: null, pgid: null, exitedPid: spawnedPid });
      assert.throws(() => process.kill(spawnedPid, 0), { code: "ESRCH" });
    } finally {
      try {
        process.kill(spawnedPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  });

  it("retains tracking and blocks subsequent start when startup failure cleanup fails", async () => {
    const dir = await makeTempDir("oe-local-start-fail-");
    const hangScript = path.join(dir, "hang.mjs");
    await writeFile(
      hangScript,
      `
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
    );

    const events: Array<{
      readonly pid: number | null;
      readonly pgid: number | null;
      readonly exitedPid?: number | undefined;
    } | null> = [];
    let allowSignal = false;
    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [hangScript], cwd: dir },
      migrateCommand: null,
      healthTimeoutMs: 120,
      healthPollIntervalMs: 30,
      stopGraceMs: 60,
      onProcessChange: (proc) => events.push(proc),
      signalChildFn: (child, sig) => {
        if (!allowSignal) return false;
        if (process.platform !== "win32" && child.pid) {
          try {
            process.kill(-child.pid, sig);
            return true;
          } catch {
            // fallback
          }
        }
        return child.kill(sig);
      },
    });

    const params = {
      databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
      authSecret: "local_auth_secret_at_least_32_characters_long",
      agentEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
    };

    await assert.rejects(() => runtime.start(params), /Timed out waiting for local workspace health/);
    assert.equal(events.length, 1);
    const leakedPid = events[0]?.pid ?? 0;
    assert.ok(leakedPid > 1);
    assert.equal(runtime.getStatus().running, false);

    try {
      await assert.rejects(
        () => runtime.start(params),
        /Failed to terminate local workspace server process/,
      );
      assert.equal(events.length, 1, "must not emit onProcessChange(null) while child is alive");
      assert.doesNotThrow(() => process.kill(leakedPid, 0));

      allowSignal = true;
      await runtime.stop();
      assert.equal(events.length, 2);
      assert.deepEqual(events[1], { pid: null, pgid: null, exitedPid: leakedPid });
      assert.throws(() => process.kill(leakedPid, 0), { code: "ESRCH" });
    } finally {
      try {
        process.kill(leakedPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  });

  it("ignores delayed close on an old child after a replacement server starts", async () => {
    const dir = await makeTempDir("oe-local-delayed-close-");
    const serverScript = path.join(dir, "server.mjs");
    const holderPidFile = path.join(dir, "holder.pid");
    await writeFile(
      serverScript,
      `
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";

const port = Number(process.env.PORT);
// Hold stdout open briefly via a detached grandchild only on first start so "close" fires after "exit".
if (process.env.OWNEVERYTHING_AUTH_SECRET?.includes("first")) {
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300);"], {
    detached: true,
    stdio: ["ignore", "inherit", "ignore"],
  });
  holder.unref();
  fs.writeFileSync(${JSON.stringify(holderPidFile)}, String(holder.pid ?? ""));
}
const server = http.createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});
`,
    );

    const events: Array<{
      readonly pid: number | null;
      readonly pgid: number | null;
      readonly exitedPid?: number | undefined;
    } | null> = [];
    const runtime = new LocalWorkspaceRuntime({
      serverCommand: { command: process.execPath, args: [serverScript], cwd: dir },
      migrateCommand: null,
      healthTimeoutMs: 5_000,
      healthPollIntervalMs: 30,
      onProcessChange: (proc) => events.push(proc),
      signalChildFn: (child, sig) => child.kill(sig),
    });

    await runtime.start({
      databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
      authSecret: "first_local_auth_secret_at_least_32_characters",
      agentEncryptionKey: Buffer.alloc(32, 10).toString("base64"),
    });
    const firstPid = events[0]?.pid ?? 0;
    assert.ok(firstPid > 1);
    const holderPid = Number((await readFile(holderPidFile, "utf8")).trim());
    assert.ok(Number.isInteger(holderPid) && holderPid > 1, "holder grandchild must start");

    try {
      await runtime.start({
        databaseUrl: "postgres://owneverything:pw123@127.0.0.1:5432/owneverything",
        authSecret: "second_local_auth_secret_at_least_32_characters",
        agentEncryptionKey: Buffer.alloc(32, 10).toString("base64"),
      });
      assert.equal(events.length, 3);
      assert.deepEqual(events[1], { pid: null, pgid: null, exitedPid: firstPid });
      const secondPid = events[2]?.pid ?? 0;
      assert.ok(secondPid > 1 && secondPid !== firstPid);
      assert.doesNotThrow(
        () => process.kill(holderPid, 0),
        "stdout holder grandchild must remain alive across replacement so close fires later",
      );

      // Wait until the first child's stdout holder grandchild exits and fires delayed "close".
      const waitDeadline = Date.now() + 2_000;
      while (Date.now() < waitDeadline) {
        try {
          process.kill(holderPid, 0);
          await new Promise((resolve) => setTimeout(resolve, 25));
        } catch {
          break;
        }
      }
      assert.throws(() => process.kill(holderPid, 0), { code: "ESRCH" });
      await new Promise((resolve) => setTimeout(resolve, 50));

      assert.equal(runtime.getStatus().running, true);
      assert.equal(
        events.length,
        3,
        "delayed close on replaced child must not clear active status or emit exit event",
      );

      await runtime.stop();
      assert.equal(events.length, 4);
      assert.deepEqual(events[3], { pid: null, pgid: null, exitedPid: secondPid });
    } finally {
      try {
        process.kill(holderPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  });
});
