import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OE_LEDGER_MARKER, type ProcessLedger } from "./process-ledger.ts";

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
  readonly localStorageDir?: string | null | undefined;
}

export interface LocalCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string | undefined;
}

export interface LocalWebProcessInfo {
  readonly pid: number | null;
  readonly pgid: number | null;
  readonly exitedPid?: number | undefined;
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
  readonly onProcessChange?:
    | ((proc: LocalWebProcessInfo | null) => void)
    | undefined;
  readonly attachExitHooks?: boolean | undefined;
  readonly processLedger?: ProcessLedger | undefined;
  readonly signalChildFn?:
    | ((child: ChildProcess, signal: NodeJS.Signals) => boolean)
    | undefined;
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

const WINDOWS_RUNTIME_ENV_KEYS = [
  "SYSTEMROOT",
  "COMSPEC",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "PATHEXT",
  "WINDIR",
  "SYSTEMDRIVE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
] as const;

function lookupEnvCaseInsensitive(
  sourceEnv: NodeJS.ProcessEnv,
  targetKey: string,
): string | undefined {
  if (sourceEnv[targetKey] !== undefined) {
    return sourceEnv[targetKey];
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toLowerCase() === lower && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

export function buildLocalWorkspaceEnv(params: {
  readonly databaseUrl: string;
  readonly authSecret: string;
  readonly agentEncryptionKey: string;
  readonly port: number;
  readonly webRoot?: string | undefined;
  readonly localStorageDir?: string | null | undefined;
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
}): NodeJS.ProcessEnv {
  const sourceEnv = params.baseEnv ?? process.env;
  const origin = `http://127.0.0.1:${params.port}`;
  const bundledMigrationsDir = params.webRoot
    ? path.join(params.webRoot, ".output-migrate", "migrations")
    : null;
  const hasBundledMigrationsDir =
    bundledMigrationsDir !== null && existsSync(bundledMigrationsDir);
  const pathVal =
    lookupEnvCaseInsensitive(sourceEnv, "PATH") ??
    (process.platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin");
  const windowsEnv: NodeJS.ProcessEnv = {};
  for (const winKey of WINDOWS_RUNTIME_ENV_KEYS) {
    const val = lookupEnvCaseInsensitive(sourceEnv, winKey);
    if (val !== undefined) {
      windowsEnv[winKey] = val;
    }
  }
  const cleanEnv: NodeJS.ProcessEnv = {
    ...windowsEnv,
    PATH: pathVal,
    HOME:
      sourceEnv["HOME"] ??
      lookupEnvCaseInsensitive(sourceEnv, "USERPROFILE") ??
      "",
    LANG: sourceEnv["LANG"] ?? "en_US.UTF-8",
    TERM: sourceEnv["TERM"] ?? "dumb",
    TMPDIR:
      sourceEnv["TMPDIR"] ??
      lookupEnvCaseInsensitive(sourceEnv, "TEMP") ??
      lookupEnvCaseInsensitive(sourceEnv, "TMP") ??
      os.tmpdir(),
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
    ...(params.localStorageDir?.trim()
      ? { OWNEVERYTHING_LOCAL_STORAGE_DIR: params.localStorageDir.trim() }
      : {}),
    ...(hasBundledMigrationsDir
      ? { OWNEVERYTHING_MIGRATIONS_DIR: bundledMigrationsDir }
      : {}),
  };
  return cleanEnv;
}

export function isPackagedRuntime(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env["OWNEVERYTHING_PACKAGED"] === "1";
}

export function defaultWebRoot(options?: {
  readonly moduleDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}): string {
  const env = options?.env ?? process.env;
  const here = options?.moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const packagedWebRoot = path.resolve(here, "../web");
  if (isPackagedRuntime(env)) {
    return packagedWebRoot;
  }
  const explicit = env["OWNEVERYTHING_LOCAL_WEB_ROOT"]?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  if (existsSync(packagedWebRoot)) {
    return packagedWebRoot;
  }
  return path.resolve(here, "../../web");
}

export function resolveDefaultCommands(
  webRoot: string,
  port: number,
  options?: {
    readonly env?: NodeJS.ProcessEnv | undefined;
  },
): {
  migrate: LocalCommandSpec | null;
  server: LocalCommandSpec;
} {
  const env = options?.env ?? process.env;
  const packaged = isPackagedRuntime(env);
  const builtMigrate = path.join(webRoot, ".output-migrate", "migrate.mjs");
  const builtServer = path.join(webRoot, ".output", "server", "index.mjs");

  if (packaged) {
    if (!existsSync(builtMigrate)) {
      throw new Error(
        `Bundled local migration entrypoint not found under packaged web root: ${builtMigrate}`,
      );
    }
    if (!existsSync(builtServer)) {
      throw new Error(
        `Bundled local web server entrypoint not found under packaged web root: ${builtServer}`,
      );
    }
    return {
      migrate: {
        command: process.execPath,
        args: [builtMigrate],
        cwd: webRoot,
      },
      server: {
        command: process.execPath,
        args: [builtServer],
        cwd: webRoot,
      },
    };
  }

  const explicitMigrate = env["OWNEVERYTHING_LOCAL_MIGRATE_ENTRY"]?.trim();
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

  const explicitServer = env["OWNEVERYTHING_LOCAL_SERVER_ENTRY"]?.trim();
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
  processLedger?: ProcessLedger,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error("Local workspace start aborted");
  }
  await new Promise<void>((resolve, reject) => {
    const migrateMarker = `local-migrate:${Date.now()}`;
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: {
        ...env,
        [OE_LEDGER_MARKER]: migrateMarker,
      },
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const startedAtMs = Date.now();
    const pid = child.pid ?? null;
    const registerPromise =
      pid && processLedger
        ? processLedger.registerChildProcess({
            pid,
            pgid: process.platform !== "win32" ? pid : null,
            startedAtMs,
            kind: "migrate",
            commandName: path.basename(spec.command),
            marker: migrateMarker,
            threadId: null,
          })
        : Promise.resolve();
    const markExited = async (): Promise<Error | null> => {
      try {
        await registerPromise;
      } catch (regErr) {
        return regErr instanceof Error
          ? regErr
          : new Error("Failed to register migrate child process in ledger");
      }
      if (pid && processLedger) {
        await processLedger.markChildExited(pid, startedAtMs).catch(() => {});
      }
      return null;
    };
    let settled = false;
    let outputTail = "";
    const onAbort = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void terminateChildProcess(child, DEFAULT_ORPHAN_GRACE_MS)
        .then(() => markExited())
        .finally(() => {
          reject(new Error("Local workspace start aborted"));
        });
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    registerPromise.catch((regErr) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void terminateChildProcess(child, DEFAULT_ORPHAN_GRACE_MS).finally(() => {
        reject(
          regErr instanceof Error
            ? regErr
            : new Error("Failed to register migrate child process in ledger"),
        );
      });
    });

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
      void markExited().finally(() => {
        reject(
          new Error(
            scrubSensitiveText(
              `Local database migration failed to start: ${err.message}`,
              secrets,
            ),
          ),
        );
      });
    });
    child.once("close", (code, signalName) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      void markExited().then((regFailure) => {
        if (regFailure) {
          reject(regFailure);
          return;
        }
        if (code === 0) {
          resolve();
          return;
        }
        const detail = outputTail.trim() ? `: ${outputTail.trim()}` : "";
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

function isChildProcessExited(child: ChildProcess): boolean {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  if (!child.pid) {
    return true;
  }
  try {
    process.kill(child.pid, 0);
    return false;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    return code === "ESRCH";
  }
}

async function terminateChildProcess(
  child: ChildProcess,
  graceMs: number,
  signalFn: (child: ChildProcess, sig: NodeJS.Signals) => boolean = sendSignalToChild,
): Promise<boolean> {
  if (isChildProcessExited(child)) {
    return true;
  }

  return await new Promise<boolean>((resolve) => {
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (terminated: boolean) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      child.removeListener("close", onExit);
      child.removeListener("exit", onExit);
      resolve(terminated);
    };

    const onExit = () => {
      finish(true);
    };

    child.once("close", onExit);
    child.once("exit", onExit);

    if (!signalFn(child, "SIGTERM")) {
      finish(isChildProcessExited(child));
      return;
    }

    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        signalFn(child, "SIGKILL");
      }
      // Re-check actual process liveness shortly after SIGKILL.
      fallbackTimer = setTimeout(() => finish(isChildProcessExited(child)), 500);
      fallbackTimer.unref?.();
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
  readonly notifyProcessExited: (exitedPid?: number) => void;
  readonly failedCleanup?: boolean | undefined;
}

export class LocalWorkspaceRuntime {
  readonly #options: LocalWorkspaceRuntimeOptions;
  readonly #fetch: typeof fetch;
  #processLedger: ProcessLedger | undefined;
  #active: ActiveLocalServer | null = null;
  #latestSpawnedChild: ChildProcess | null = null;
  #lifecycleQueue: Promise<unknown> = Promise.resolve();
  #startAbortController: AbortController | null = null;
  #abortedStopGraceMs: number | undefined;
  #uninstallGuards: (() => void) | null = null;

  constructor(options: LocalWorkspaceRuntimeOptions = {}) {
    this.#options = options;
    this.#fetch = options.fetchFn ?? globalThis.fetch;
    this.#processLedger = options.processLedger;
    if (options.attachExitHooks) {
      this.#uninstallGuards = installParentDisconnectGuards({
        onShutdown: () => this.stop(DEFAULT_ORPHAN_GRACE_MS),
      });
    }
  }

  setProcessLedger(processLedger: ProcessLedger | undefined): void {
    this.#processLedger = processLedger;
  }

  getStatus(): LocalWorkspaceStatus {
    if (
      !this.#active ||
      this.#active.failedCleanup ||
      isChildProcessExited(this.#active.child)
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

    if (this.#active && !isChildProcessExited(this.#active.child)) {
      if (!this.#active.failedCleanup && this.#active.configKey === configKey) {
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
      const webRoot = this.#options.webRoot ?? defaultWebRoot();
      const env = buildLocalWorkspaceEnv({
        databaseUrl,
        authSecret,
        agentEncryptionKey,
        port,
        webRoot,
        localStorageDir: params.localStorageDir,
      });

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
          this.#processLedger,
        );
      }

      if (startAbort.signal.aborted) {
        throw new Error("Local workspace start aborted");
      }

      const webMarker = `local-web:${Date.now()}`;
      const child = spawn(serverSpec.command, [...serverSpec.args], {
        cwd: serverSpec.cwd ?? webRoot,
        env: {
          ...env,
          [OE_LEDGER_MARKER]: webMarker,
        },
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      this.#latestSpawnedChild = child;
      const webStartedAtMs = Date.now();
      const webPid = child.pid ?? null;
      let notifiedProcessExit = false;
      const notifyProcessExited = (exitedPid?: number) => {
        if (notifiedProcessExit) return;
        notifiedProcessExit = true;
        this.#options.onProcessChange?.({
          pid: null,
          pgid: null,
          ...(exitedPid !== undefined ? { exitedPid } : {}),
        });
      };
      if (webPid) {
        this.#options.onProcessChange?.({
          pid: webPid,
          pgid: process.platform !== "win32" ? webPid : null,
        });
      }
      const webRegPromise =
        webPid && this.#processLedger
          ? this.#processLedger.registerChildProcess({
              pid: webPid,
              pgid: process.platform !== "win32" ? webPid : null,
              startedAtMs: webStartedAtMs,
              kind: "local-web",
              commandName: path.basename(serverSpec.command),
              marker: webMarker,
              threadId: null,
            })
          : Promise.resolve();
      const markWebExited = (exitedChild: ChildProcess) => {
        if (this.#active && this.#active.child !== exitedChild) {
          return;
        }
        if (!this.#active && this.#latestSpawnedChild !== exitedChild) {
          return;
        }
        notifyProcessExited(exitedChild.pid ?? undefined);
        if (webPid) {
          void webRegPromise
            .then(
              () => this.#processLedger?.markChildExited(webPid, webStartedAtMs),
              () => {},
            )
            .catch(() => {});
        }
      };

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
        if (isChildProcessExited(child)) {
          markWebExited(child);
          if (this.#active?.child === child) {
            this.#active = null;
          }
        }
      });
      child.once("close", (code, signal) => {
        childExitedMessage = `Local server exited (code=${code ?? "null"}, signal=${signal ?? "none"})`;
        if (isChildProcessExited(child)) {
          markWebExited(child);
          if (this.#active?.child === child) {
            this.#active = null;
          }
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
        await webRegPromise;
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
                  notifyProcessExited,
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
        const terminated = await terminateChildProcess(
          child,
          this.#abortedStopGraceMs ??
            this.#options.stopGraceMs ??
            DEFAULT_ORPHAN_GRACE_MS,
          this.#options.signalChildFn,
        );
        if (terminated) {
          notifyProcessExited(child.pid ?? undefined);
          if (this.#active?.child === child) {
            this.#active = null;
          }
        } else {
          // Retain child tracking so stop() and subsequent start() cannot abandon
          // or overwrite an unconfirmed orphan process, and Rust keeps its PID.
          this.#active = {
            child,
            port,
            origin,
            mcpUrl,
            configKey,
            notifyProcessExited,
            failedCleanup: true,
          };
        }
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
    if (current) {
      const terminated = await terminateChildProcess(
        current.child,
        graceMs ?? this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
        this.#options.signalChildFn,
      );
      if (!terminated) {
        throw new Error(
          `Failed to terminate local workspace server process (pid ${current.child.pid ?? "unknown"})`,
        );
      }
      this.#active = null;
      current.notifyProcessExited(current.child.pid ?? undefined);
    }
    return this.getStatus();
  }
}
