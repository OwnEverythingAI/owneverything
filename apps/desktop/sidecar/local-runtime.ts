import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface LocalWorkspaceStatus {
  readonly running: boolean;
  readonly port: number | null;
  readonly origin: string | null;
  readonly mcpUrl: string | null;
}

export interface StartLocalWorkspaceParams {
  readonly databaseUrl: string;
  readonly authSecret: string;
  readonly agentEncryptionKey: string;
  readonly preferredPort?: number | null | undefined;
}

export interface LocalCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
}

export interface LocalWorkspaceRuntimeOptions {
  readonly webRoot?: string | undefined;
  readonly serverCommand?: LocalCommandSpec | undefined;
  readonly migrateCommand?: LocalCommandSpec | null | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly healthPath?: string | undefined;
  readonly healthTimeoutMs?: number | undefined;
  readonly healthPollIntervalMs?: number | undefined;
  readonly stopGraceMs?: number | undefined;
  readonly onDiagnostic?: ((message: string) => void) | undefined;
  readonly attachExitHooks?: boolean | undefined;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 60_000;
const DEFAULT_HEALTH_POLL_INTERVAL_MS = 150;
const DEFAULT_STOP_GRACE_MS = 5_000;
const DEFAULT_ORPHAN_GRACE_MS = 3_000;
const MAX_DIAGNOSTIC_LOG_TAIL = 4_096;

export function scrubSensitiveText(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret) continue;
    const trimmed = secret.trim();
    if (!trimmed) continue;
    result = result.split(trimmed).join("[REDACTED]");
    try {
      const parsed = new URL(trimmed);
      if (parsed.password) {
        result = result.split(parsed.password).join("[REDACTED]");
        result = result
          .split(decodeURIComponent(parsed.password))
          .join("[REDACTED]");
      }
    } catch {
      // Not a URL; literal redaction above is sufficient.
    }
  }
  return result;
}

function tryBindLoopbackPort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", reject);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close(() =>
          reject(new Error("Unable to resolve loopback TCP port")),
        );
        return;
      }
      const boundPort = addr.port;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(boundPort);
      });
    });
  });
}

export async function findFreeLoopbackPort(
  preferredPort?: number | null,
): Promise<number> {
  if (
    typeof preferredPort === "number" &&
    Number.isInteger(preferredPort) &&
    preferredPort >= 1 &&
    preferredPort <= 65_535
  ) {
    try {
      return await tryBindLoopbackPort(preferredPort);
    } catch {
      // Preferred port unavailable; fall back to ephemeral loopback port.
    }
  }
  return tryBindLoopbackPort(0);
}

export function buildLocalWorkspaceEnv(params: {
  readonly databaseUrl: string;
  readonly authSecret: string;
  readonly agentEncryptionKey: string;
  readonly port: number;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
}): NodeJS.ProcessEnv {
  const sourceEnv = params.baseEnv ?? process.env;
  const origin = `http://127.0.0.1:${params.port}`;
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: sourceEnv["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: sourceEnv["HOME"] ?? "",
    LANG: sourceEnv["LANG"] ?? "en_US.UTF-8",
    TERM: sourceEnv["TERM"] ?? "dumb",
    TMPDIR: sourceEnv["TMPDIR"] ?? "/tmp",
    ...(sourceEnv["TZ"] ? { TZ: sourceEnv["TZ"] } : {}),
    ...(sourceEnv["SSL_CERT_FILE"]
      ? { SSL_CERT_FILE: sourceEnv["SSL_CERT_FILE"] }
      : {}),
    ...(sourceEnv["NODE_EXTRA_CA_CERTS"]
      ? { NODE_EXTRA_CA_CERTS: sourceEnv["NODE_EXTRA_CA_CERTS"] }
      : {}),
    NODE_ENV: "production",
    HOST: "127.0.0.1",
    PORT: String(params.port),
    NITRO_HOST: "127.0.0.1",
    NITRO_PORT: String(params.port),
    DATABASE_URL: params.databaseUrl,
    OWNEVERYTHING_AUTH_MODE: "local",
    OWNEVERYTHING_PUBLIC_URL: origin,
    OWNEVERYTHING_ORGANIZATION_ID: "local",
    OWNEVERYTHING_AUTH_SECRET: params.authSecret,
    OWNEVERYTHING_AGENT_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_APP_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_INBOX_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_OPS_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY: params.agentEncryptionKey,
    OWNEVERYTHING_EMBEDDED_WORKER: "1",
  };
  return cleanEnv;
}

function defaultWebRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../web");
}

export function resolveDefaultCommands(webRoot: string, port: number): {
  migrate: LocalCommandSpec | null;
  server: LocalCommandSpec;
} {
  const explicitMigrate =
    process.env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"]?.trim();
  const builtMigrate = path.join(webRoot, ".output-migrate", "migrate.mjs");
  const devMigrate = path.join(webRoot, "scripts", "boot-migrate.ts");

  let migrate: LocalCommandSpec | null = null;
  if (explicitMigrate) {
    if (!existsSync(explicitMigrate)) {
      throw new Error(
        `Configured OWNEVERYTHING_LOCAL_MIGRATE_ENTRY does not exist: ${explicitMigrate}`,
      );
    }
    migrate = {
      command: process.execPath,
      args: [explicitMigrate],
      cwd: webRoot,
    };
  } else if (existsSync(builtMigrate)) {
    migrate = {
      command: process.execPath,
      args: [builtMigrate],
      cwd: webRoot,
    };
  } else if (existsSync(devMigrate)) {
    migrate = {
      command: process.execPath,
      args: ["--import", "tsx", devMigrate],
      cwd: webRoot,
    };
  }

  const explicitServer =
    process.env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"]?.trim();
  const builtServer = path.join(webRoot, ".output", "server", "index.mjs");
  if (explicitServer) {
    if (!existsSync(explicitServer)) {
      throw new Error(
        `Configured OWNEVERYTHING_LOCAL_SERVER_ENTRY does not exist: ${explicitServer}`,
      );
    }
    return {
      migrate,
      server: {
        command: process.execPath,
        args: [explicitServer],
        cwd: webRoot,
      },
    };
  }
  if (existsSync(builtServer)) {
    return {
      migrate,
      server: {
        command: process.execPath,
        args: [builtServer],
        cwd: webRoot,
      },
    };
  }

  const viteBin = path.join(webRoot, "node_modules", "vite", "bin", "vite.js");
  if (existsSync(viteBin)) {
    return {
      migrate,
      server: {
        command: process.execPath,
        args: [
          viteBin,
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--strictPort",
        ],
        cwd: webRoot,
      },
    };
  }

  throw new Error(
    `OwnEverything web server entrypoint not found under ${webRoot}. Build @owneverything/web first.`,
  );
}

function appendTail(existing: string, chunk: string): string {
  const combined = existing + chunk;
  if (combined.length <= MAX_DIAGNOSTIC_LOG_TAIL) return combined;
  return combined.slice(combined.length - MAX_DIAGNOSTIC_LOG_TAIL);
}

async function runMigrationStep(
  spec: LocalCommandSpec,
  env: NodeJS.ProcessEnv,
  secrets: readonly string[],
  onDiagnostic?: (message: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error("Local workspace start aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env,
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let settled = false;
    let outputTail = "";
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void terminateChildProcess(child, DEFAULT_ORPHAN_GRACE_MS).finally(() => {
        reject(new Error("Local workspace start aborted"));
      });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (buf: Buffer) => {
      const text = scrubSensitiveText(buf.toString("utf8"), secrets);
      outputTail = appendTail(outputTail, text);
      if (text.trim()) onDiagnostic?.(`[local-migrate] ${text.trim()}`);
    });
    child.stderr?.on("data", (buf: Buffer) => {
      const text = scrubSensitiveText(buf.toString("utf8"), secrets);
      outputTail = appendTail(outputTail, text);
      if (text.trim()) onDiagnostic?.(`[local-migrate] ${text.trim()}`);
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(
        new Error(
          scrubSensitiveText(
            `Local database migration failed to start: ${err.message}`,
            secrets,
          ),
        ),
      );
    });
    child.once("close", (code, signalName) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (code === 0) {
        resolve();
        return;
      }
      const detail = outputTail.trim()
        ? `: ${outputTail.trim()}`
        : "";
      reject(
        new Error(
          scrubSensitiveText(
            `Local database migration failed (code=${code ?? "null"}, signal=${signalName ?? "none"})${detail}`,
            secrets,
          ),
        ),
      );
    });
  });
}

function sendSignalToChild(child: ChildProcess, sig: NodeJS.Signals): boolean {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      // Fall back to direct child kill if process group no longer exists.
    }
  }
  try {
    return child.kill(sig);
  } catch {
    return false;
  }
}

async function terminateChildProcess(
  child: ChildProcess,
  graceMs: number,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const done = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      child.removeListener("close", done);
      child.removeListener("exit", done);
      resolve();
    };

    child.once("close", done);
    child.once("exit", done);

    if (!sendSignalToChild(child, "SIGTERM")) {
      done();
      return;
    }

    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        sendSignalToChild(child, "SIGKILL");
      }
      // Guarantee resolution shortly after SIGKILL even if stdio stays open briefly.
      const fallback = setTimeout(done, 500);
      fallback.unref?.();
    }, Math.max(50, graceMs));
    killTimer.unref?.();
  });
}

export interface ParentDisconnectGuardOptions {
  readonly onShutdown: () => Promise<unknown> | void;
  readonly stdin?: NodeJS.ReadStream | undefined;
  readonly exit?: ((code: number) => void) | undefined;
}

/**
 * Registers orphan-prevention hooks so if the parent Rust process dies (e.g., SIGKILL),
 * stdin EOF/close or SIGHUP/SIGTERM/SIGINT triggers immediate Local Node child shutdown.
 */
export function installParentDisconnectGuards(
  options: ParentDisconnectGuardOptions,
): () => void {
  const stdin = options.stdin ?? process.stdin;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  let shuttingDown = false;

  const trigger = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    void Promise.resolve(options.onShutdown())
      .catch(() => {})
      .finally(() => {
        exit(0);
      });
  };

  const onEnd = () => trigger();
  const onClose = () => trigger();
  const onSigHup = () => trigger();
  const onSigTerm = () => trigger();
  const onSigInt = () => trigger();

  stdin.on("end", onEnd);
  stdin.on("close", onClose);
  process.on("SIGHUP", onSigHup);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  return () => {
    stdin.removeListener("end", onEnd);
    stdin.removeListener("close", onClose);
    process.removeListener("SIGHUP", onSigHup);
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGINT", onSigInt);
  };
}

interface ActiveLocalServer {
  readonly child: ChildProcess;
  readonly port: number;
  readonly origin: string;
  readonly mcpUrl: string;
  readonly configKey: string;
}

export class LocalWorkspaceRuntime {
  readonly #options: LocalWorkspaceRuntimeOptions;
  readonly #fetch: typeof fetch;
  #active: ActiveLocalServer | null = null;
  #lifecycleQueue: Promise<unknown> = Promise.resolve();
  #startAbortController: AbortController | null = null;
  #abortedStopGraceMs: number | undefined;
  #uninstallGuards: (() => void) | null = null;

  constructor(options: LocalWorkspaceRuntimeOptions = {}) {
    this.#options = options;
    this.#fetch = options.fetchFn ?? globalThis.fetch;
    if (options.attachExitHooks) {
      this.#uninstallGuards = installParentDisconnectGuards({
        onShutdown: () => this.stop(DEFAULT_ORPHAN_GRACE_MS),
      });
    }
  }

  getStatus(): LocalWorkspaceStatus {
    if (
      !this.#active ||
      this.#active.child.exitCode !== null ||
      this.#active.child.signalCode !== null
    ) {
      return {
        running: false,
        port: null,
        origin: null,
        mcpUrl: null,
      };
    }
    return {
      running: true,
      port: this.#active.port,
      origin: this.#active.origin,
      mcpUrl: this.#active.mcpUrl,
    };
  }

  start(params: StartLocalWorkspaceParams): Promise<LocalWorkspaceStatus> {
    return this.#enqueue(() => this.#startInternal(params));
  }

  stop(graceMs?: number): Promise<LocalWorkspaceStatus> {
    if (
      this.#startAbortController &&
      !this.#startAbortController.signal.aborted
    ) {
      this.#abortedStopGraceMs = graceMs;
      this.#startAbortController.abort();
    }
    return this.#enqueue(() => this.#stopInternal(graceMs));
  }

  dispose(): Promise<LocalWorkspaceStatus> {
    this.#uninstallGuards?.();
    this.#uninstallGuards = null;
    return this.stop(DEFAULT_ORPHAN_GRACE_MS);
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#lifecycleQueue.then(fn, fn);
    this.#lifecycleQueue = run.catch(() => {});
    return run;
  }

  async #startInternal(
    params: StartLocalWorkspaceParams,
  ): Promise<LocalWorkspaceStatus> {
    const databaseUrl = params.databaseUrl?.trim() ?? "";
    const authSecret = params.authSecret?.trim() ?? "";
    const agentEncryptionKey = params.agentEncryptionKey?.trim() ?? "";

    if (!databaseUrl) {
      throw new Error("Local workspace databaseUrl is required");
    }
    if (authSecret.length < 32) {
      throw new Error(
        "Local workspace authSecret must be at least 32 characters",
      );
    }
    if (!agentEncryptionKey) {
      throw new Error("Local workspace agentEncryptionKey is required");
    }

    const secrets = [databaseUrl, authSecret, agentEncryptionKey];
    const configKey = JSON.stringify([
      databaseUrl,
      authSecret,
      agentEncryptionKey,
    ]);

    if (
      this.#active &&
      this.#active.child.exitCode === null &&
      this.#active.child.signalCode === null
    ) {
      if (this.#active.configKey === configKey) {
        return this.getStatus();
      }
      await this.#stopInternal();
    }

    const startAbort = new AbortController();
    this.#startAbortController = startAbort;
    this.#abortedStopGraceMs = undefined;

    try {
      const port = await findFreeLoopbackPort(params.preferredPort);
      if (startAbort.signal.aborted) {
        throw new Error("Local workspace start aborted");
      }
      const origin = `http://127.0.0.1:${port}`;
      const mcpUrl = `${origin}/api/mcp`;
      const env = buildLocalWorkspaceEnv({
        databaseUrl,
        authSecret,
        agentEncryptionKey,
        port,
      });

      const webRoot = this.#options.webRoot ?? defaultWebRoot();
      const defaults = this.#options.serverCommand
        ? { migrate: null, server: this.#options.serverCommand }
        : resolveDefaultCommands(webRoot, port);
      const migrateSpec =
        this.#options.migrateCommand === null
          ? null
          : (this.#options.migrateCommand ?? defaults.migrate);
      const serverSpec = defaults.server;

      if (migrateSpec) {
        await runMigrationStep(
          migrateSpec,
          env,
          secrets,
          this.#options.onDiagnostic,
          startAbort.signal,
        );
      }

      if (startAbort.signal.aborted) {
        throw new Error("Local workspace start aborted");
      }

      const child = spawn(serverSpec.command, [...serverSpec.args], {
        cwd: serverSpec.cwd ?? webRoot,
        env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });

      let logTail = "";
      let childExitedMessage: string | null = null;

      child.stdout?.on("data", (buf: Buffer) => {
        const scrubbed = scrubSensitiveText(buf.toString("utf8"), secrets);
        logTail = appendTail(logTail, scrubbed);
        if (scrubbed.trim()) {
          this.#options.onDiagnostic?.(`[local-web] ${scrubbed.trim()}`);
        }
      });
      child.stderr?.on("data", (buf: Buffer) => {
        const scrubbed = scrubSensitiveText(buf.toString("utf8"), secrets);
        logTail = appendTail(logTail, scrubbed);
        if (scrubbed.trim()) {
          this.#options.onDiagnostic?.(`[local-web] ${scrubbed.trim()}`);
        }
      });

      child.once("error", (err) => {
        childExitedMessage = scrubSensitiveText(err.message, secrets);
      });
      child.once("close", (code, signal) => {
        childExitedMessage = `Local server exited (code=${code ?? "null"}, signal=${signal ?? "none"})`;
        if (this.#active?.child === child) {
          this.#active = null;
        }
      });

      const healthPath = this.#options.healthPath ?? "/api/health";
      const healthUrl = `${origin}${healthPath.startsWith("/") ? healthPath : `/${healthPath}`}`;
      const timeoutMs =
        this.#options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
      const pollIntervalMs =
        this.#options.healthPollIntervalMs ?? DEFAULT_HEALTH_POLL_INTERVAL_MS;
      const deadline = Date.now() + timeoutMs;

      try {
        while (Date.now() < deadline) {
          if (startAbort.signal.aborted) {
            throw new Error("Local workspace start aborted");
          }
          if (
            childExitedMessage !== null ||
            child.exitCode !== null ||
            child.signalCode !== null
          ) {
            const detail = logTail.trim() ? `: ${logTail.trim()}` : "";
            throw new Error(
              scrubSensitiveText(
                `${childExitedMessage ?? "Local server exited before becoming healthy"}${detail}`,
                secrets,
              ),
            );
          }

          try {
            const controller = new AbortController();
            const abortHandler = () => controller.abort();
            startAbort.signal.addEventListener("abort", abortHandler, {
              once: true,
            });
            const reqTimer = setTimeout(() => controller.abort(), 1_500);
            reqTimer.unref?.();
            try {
              const res = await this.#fetch(healthUrl, {
                method: "GET",
                signal: controller.signal,
              });
              if (res.ok) {
                if (startAbort.signal.aborted) {
                  throw new Error("Local workspace start aborted");
                }
                this.#active = {
                  child,
                  port,
                  origin,
                  mcpUrl,
                  configKey,
                };
                return this.getStatus();
              }
            } finally {
              clearTimeout(reqTimer);
              startAbort.signal.removeEventListener("abort", abortHandler);
            }
          } catch (err) {
            if (startAbort.signal.aborted) {
              throw new Error("Local workspace start aborted");
            }
            if (err instanceof Error && err.message === "Local workspace start aborted") {
              throw err;
            }
            // Server still starting; retry until deadline.
          }

          await new Promise<void>((resolve) => {
            if (startAbort.signal.aborted) {
              resolve();
              return;
            }
            const onAbort = () => {
              clearTimeout(t);
              resolve();
            };
            const t = setTimeout(() => {
              startAbort.signal.removeEventListener("abort", onAbort);
              resolve();
            }, pollIntervalMs);
            startAbort.signal.addEventListener("abort", onAbort, { once: true });
          });
        }

        const detail = logTail.trim() ? `: ${logTail.trim()}` : "";
        throw new Error(
          scrubSensitiveText(
            `Timed out waiting for local workspace health at ${healthUrl}${detail}`,
            secrets,
          ),
        );
      } catch (err) {
        await terminateChildProcess(
          child,
          this.#abortedStopGraceMs ??
            this.#options.stopGraceMs ??
            DEFAULT_ORPHAN_GRACE_MS,
        );
        this.#active = null;
        throw err;
      }
    } finally {
      if (this.#startAbortController === startAbort) {
        this.#startAbortController = null;
      }
      this.#abortedStopGraceMs = undefined;
    }
  }

  async #stopInternal(graceMs?: number): Promise<LocalWorkspaceStatus> {
    const current = this.#active;
    this.#active = null;
    if (current) {
      await terminateChildProcess(
        current.child,
        graceMs ?? this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
      );
    }
    return this.getStatus();
  }
}
