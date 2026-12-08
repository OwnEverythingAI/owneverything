import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function runPnpmCommand(
  repoRoot,
  args,
  { env = {}, timeoutMs = 30_000, stdin = null } = {},
) {
  if (stdin !== null) {
    return new Promise((resolve) => {
      const child = spawn("pnpm", args, {
        cwd: repoRoot,
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out = [];
      const err = [];
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.on("data", (d) => out.push(d.toString("utf8")));
      child.stderr.on("data", (d) => err.push(d.toString("utf8")));
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout: out.join(""),
          stderr: err.join(""),
        });
      });
      child.stdin.write(stdin);
      child.stdin.end();
    });
  }

  try {
    const { stdout, stderr } = await execFileAsync("pnpm", args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? err.message ?? "",
    };
  }
}

export async function runWorkerCli(
  repoRoot,
  workerArgs,
  { databaseUrl, organizationId, extraEnv = {}, omitDatabaseUrl = false, timeoutMs = 30_000 } = {},
) {
  const mergedEnv = { ...process.env, ...extraEnv };
  if (omitDatabaseUrl) delete mergedEnv["DATABASE_URL"];
  else if (databaseUrl) mergedEnv["DATABASE_URL"] = databaseUrl;

  if (organizationId === null) delete mergedEnv["OWNEVERYTHING_ORGANIZATION_ID"];
  else if (organizationId !== undefined)
    mergedEnv["OWNEVERYTHING_ORGANIZATION_ID"] = organizationId;

  return new Promise((resolve) => {
    const child = spawn("pnpm", ["--silent", "worker", ...workerArgs], {
      cwd: repoRoot,
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (d) => out.push(d.toString("utf8")));
    child.stderr.on("data", (d) => err.push(d.toString("utf8")));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? 1,
        stdout: out.join(""),
        stderr: err.join(""),
      });
    });
  });
}

export function startWorkerDaemon(
  repoRoot,
  { databaseUrl, organizationId, extraEnv = {} } = {},
) {
  const env = { ...process.env, ...extraEnv };
  if (databaseUrl) env["DATABASE_URL"] = databaseUrl;
  if (organizationId) env["OWNEVERYTHING_ORGANIZATION_ID"] = organizationId;

  const child = spawn("pnpm", ["--silent", "worker", "run"], {
    cwd: repoRoot,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out = [];
  const err = [];
  child.stdout.on("data", (d) => out.push(d.toString("utf8")));
  child.stderr.on("data", (d) => err.push(d.toString("utf8")));

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once("exit", () => {
      exited = true;
      resolve();
    });
  });

  return {
    getStdout: () => out.join(""),
    getStderr: () => err.join(""),
    async stop() {
      if (exited) return;
      child.kill("SIGTERM");
      await Promise.race([
        exitPromise,
        new Promise((r) => setTimeout(r, 4_000)),
      ]);
      if (!exited) {
        child.kill("SIGKILL");
        await exitPromise;
      }
    },
  };
}

export async function runAuthCli(
  repoRoot,
  authArgs,
  { databaseUrl, baseUrl, authSecret, organizationId, stdin = null, extraEnv = {} } = {},
) {
  const env = {
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: baseUrl,
    OWNEVERYTHING_AUTH_SECRET: authSecret,
    OWNEVERYTHING_ORGANIZATION_ID: organizationId,
    ...extraEnv,
  };
  if (databaseUrl) env["DATABASE_URL"] = databaseUrl;
  return runPnpmCommand(repoRoot, ["auth", ...authArgs], { env, stdin });
}

export async function getComposeServices(repoRoot) {
  const attempts = [
    ["docker", ["compose", "-f", "deploy/docker-compose.yml", "config", "--services"]],
    ["docker-compose", ["-f", "deploy/docker-compose.yml", "config", "--services"]],
  ];
  let lastError = null;
  for (const [cmd, args] of attempts) {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        cwd: repoRoot,
        timeout: 15_000,
      });
      const services = stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("WARNING:"));
      if (services.length > 0) {
        return { services, stderr };
      }
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("Failed to resolve docker compose services");
}
