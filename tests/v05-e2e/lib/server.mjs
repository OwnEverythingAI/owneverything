import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function waitForHealth(baseUrl, { timeoutMs = 20_000, expectStatus = 200 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.status === expectStatus || (expectStatus === "any" && res.status > 0)) {
        const body = await res.json().catch(() => null);
        return { status: res.status, headers: res.headers, body };
      }
      lastError = new Error(`GET /api/health returned ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for ${baseUrl}/api/health (${lastError?.message ?? "unknown"})`,
  );
}

export async function startOwnEverythingServer(
  repoRoot,
  {
    databaseUrl,
    port = null,
    mode = "local",
    organizationId = `e2e-${randomUUID().slice(0, 8)}`,
    authSecret = randomBytes(48).toString("base64url"),
    agentEncryptionKey = randomBytes(32).toString("base64"),
    appEncryptionKey = randomBytes(32).toString("base64"),
    embeddedWorker = "1",
    embeddedWorkerLoops = "1",
    extraEnv = {},
    omitKeys = [],
    secretRegistry = null,
    waitHealthStatus = 200,
    waitForSetupCode = mode !== "demo" && waitHealthStatus === 200,
  } = {},
) {
  const serverEntry = path.join(repoRoot, "apps/web/.output/server/index.mjs");
  if (!fs.existsSync(serverEntry)) {
    throw new Error(
      `Missing production server build at ${serverEntry}. Run "pnpm build" in ${repoRoot} first.`,
    );
  }

  const chosenPort = port ?? (await getFreePort());
  const baseUrl = `http://127.0.0.1:${chosenPort}`;

  if (secretRegistry) {
    if (authSecret) secretRegistry.add("OWNEVERYTHING_AUTH_SECRET", authSecret);
    if (agentEncryptionKey)
      secretRegistry.add("OWNEVERYTHING_AGENT_ENCRYPTION_KEY", agentEncryptionKey);
    if (appEncryptionKey)
      secretRegistry.add("OWNEVERYTHING_APP_ENCRYPTION_KEY", appEncryptionKey);
  }

  const env = {
    ...process.env,
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(chosenPort),
    OWNEVERYTHING_EMBEDDED_WORKER: String(embeddedWorker),
    OWNEVERYTHING_EMBEDDED_WORKER_LOOPS: String(embeddedWorkerLoops),
  };

  if (mode === "demo") {
    delete env["DATABASE_URL"];
    delete env["OWNEVERYTHING_AUTH_MODE"];
    delete env["OWNEVERYTHING_PUBLIC_URL"];
    delete env["OWNEVERYTHING_AUTH_SECRET"];
    delete env["OWNEVERYTHING_ORGANIZATION_ID"];
    delete env["OWNEVERYTHING_OIDC_ISSUER"];
    delete env["OWNEVERYTHING_OIDC_CLIENT_ID"];
    delete env["OWNEVERYTHING_OIDC_CLIENT_SECRET"];
  } else {
    if (databaseUrl) env["DATABASE_URL"] = databaseUrl;
    else delete env["DATABASE_URL"];
    env["OWNEVERYTHING_AUTH_MODE"] = mode;
    env["OWNEVERYTHING_PUBLIC_URL"] = baseUrl;
    env["OWNEVERYTHING_AUTH_SECRET"] = authSecret;
    env["OWNEVERYTHING_ORGANIZATION_ID"] = organizationId;
    if (agentEncryptionKey !== null) {
      env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"] = agentEncryptionKey;
    } else {
      delete env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"];
    }
    if (appEncryptionKey !== null) {
      env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = appEncryptionKey;
    } else {
      delete env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    }
  }

  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined || v === null) delete env[k];
    else {
      env[k] = String(v);
      if (secretRegistry && /SECRET|KEY|TOKEN|PASSWORD/i.test(k)) {
        secretRegistry.add(k, String(v));
      }
    }
  }
  for (const k of omitKeys) {
    delete env[k];
  }

  const stdoutChunks = [];
  const stderrChunks = [];
  const child = spawn(process.execPath, [serverEntry], {
    cwd: path.join(repoRoot, "apps/web"),
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (chunk) => stdoutChunks.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  const getStdout = () => stdoutChunks.join("");
  const getStderr = () => stderrChunks.join("");

  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  try {
    const health = await waitForHealth(baseUrl, {
      timeoutMs: 20_000,
      expectStatus: waitHealthStatus,
    });

    let setupCode = null;
    if (waitForSetupCode) {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const match = /Workspace setup code:\s*([a-f0-9]{64})/i.exec(getStdout());
        if (match) {
          setupCode = match[1];
          break;
        }
        if (exited) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    return {
      baseUrl,
      port: chosenPort,
      organizationId,
      agentEncryptionKey: env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"] ?? null,
      appEncryptionKey: env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ?? null,
      setupCode,
      health,
      getStdout,
      getStderr,
      async stop() {
        if (exited) return;
        child.kill("SIGTERM");
        await Promise.race([
          new Promise((resolve) => child.once("exit", resolve)),
          new Promise((resolve) => setTimeout(resolve, 4_000)),
        ]);
        if (!exited) {
          child.kill("SIGKILL");
          await new Promise((resolve) => child.once("exit", resolve));
        }
      },
    };
  } catch (err) {
    if (!exited) child.kill("SIGKILL");
    const out = getStdout();
    const errText = getStderr();
    throw new Error(
      `Failed to start OwnEverything server on ${baseUrl}: ${err.message}\nSTDOUT:\n${out}\nSTDERR:\n${errText}`,
    );
  }
}
