import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ThreadStore } from "./store/thread-store.ts";
import type { ChildProcessRecord } from "./types.ts";

const execFileAsync = promisify(execFile);

export const OE_LEDGER_MARKER = "OE_LEDGER_MARKER";
const DEFAULT_REAP_GRACE_MS = 1_500;
const DEFAULT_START_TOLERANCE_MS = 3_000;
const PS_LINE_REGEX =
  /^\s*([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\d+)\s+(.+?)\s*$/;

export interface RegisterChildProcessParams {
  readonly pid: number;
  readonly pgid: number | null;
  readonly startedAtMs: number;
  readonly kind: string;
  readonly commandName?: string | null;
  readonly marker?: string | null;
  readonly threadId: string | null;
}

export interface InspectedProcessInfo {
  readonly lstartMs: number;
  readonly pgid: number;
  readonly comm: string;
  readonly commandLine?: string | null;
}

export interface ReapOrphanedChildrenOptions {
  readonly graceMs?: number;
  readonly startToleranceMs?: number;
  readonly inspectProcess?: (pid: number) => Promise<InspectedProcessInfo | null>;
  readonly killProcess?: (target: number, signal: NodeJS.Signals | 0) => void;
}

export interface ReapOrphanedChildrenResult {
  readonly reaped: readonly ChildProcessRecord[];
  readonly skippedReused: readonly ChildProcessRecord[];
  readonly alreadyExited: readonly ChildProcessRecord[];
}

export function generateChildLedgerMarker(): string {
  return `oe-proc-${randomUUID()}`;
}

export function buildChildLedgerEnv(
  marker: string = generateChildLedgerMarker(),
): { readonly OE_LEDGER_MARKER: string } {
  return { [OE_LEDGER_MARKER]: marker };
}

export function parsePsOutputLine(line: string): InspectedProcessInfo | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const match = PS_LINE_REGEX.exec(trimmed);
  if (!match) return null;
  const lstartMs = Date.parse(match[1]!);
  const pgid = Number(match[2]);
  const comm = match[3]!.trim();
  if (!Number.isFinite(lstartMs) || !Number.isInteger(pgid) || !comm) {
    return null;
  }
  return { lstartMs, pgid, comm };
}

async function defaultInspectUnixProcess(
  pid: number,
): Promise<InspectedProcessInfo | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const psEnv = { ...process.env, LC_ALL: "C" };
  try {
    const { stdout } = await execFileAsync(
      "ps",
      ["-p", String(pid), "-o", "lstart=,pgid=,comm="],
      { timeout: 2_000, env: psEnv },
    );
    const firstLine = stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
    if (!firstLine) return null;
    const parsed = parsePsOutputLine(firstLine);
    if (!parsed) return null;

    let comm = parsed.comm;
    let commandLine: string | null = null;
    if (process.platform === "linux") {
      try {
        const exePath = (await readlink(`/proc/${pid}/exe`))
          .replace(/ \(deleted\)$/, "")
          .trim();
        if (exePath.length > 0) {
          comm = exePath;
        }
      } catch {
        // Fall back to `ps` comm when /proc/<pid>/exe is unreadable.
      }
      try {
        const rawEnv = await readFile(`/proc/${pid}/environ`, "utf8");
        const formattedEnv = rawEnv.replace(/\0+/g, " ").trim();
        if (formattedEnv.length > 0) {
          commandLine = formattedEnv;
        }
      } catch {
        // Fall back to `ps eww` below when /proc/<pid>/environ is unreadable.
      }
    }

    if (commandLine === null) {
      try {
        const envOut = await execFileAsync(
          "ps",
          ["eww", "-p", String(pid), "-o", "command="],
          { timeout: 2_000, env: psEnv },
        );
        if (envOut.stdout && envOut.stdout.trim().length > 0) {
          commandLine = envOut.stdout.trim();
        }
      } catch {
        // `ps eww` env inspection may not be readable on hardened setups; keep null so marker check fails safe.
      }
    }

    return {
      ...parsed,
      comm,
      commandLine,
    };
  } catch {
    return null;
  }
}

function defaultKill(target: number, signal: NodeJS.Signals | 0): void {
  process.kill(target, signal);
}

function isProcessAlive(
  pid: number,
  killFn: (target: number, signal: NodeJS.Signals | 0) => void,
): boolean {
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

function signalProcessOrGroup(
  pid: number,
  pgid: number | null,
  signal: NodeJS.Signals,
  killFn: (target: number, signal: NodeJS.Signals | 0) => void,
): void {
  if (process.platform !== "win32") {
    const groupTarget =
      pgid !== null && Number.isInteger(pgid) && pgid > 1
        ? -pgid
        : pgid === null && Number.isInteger(pid) && pid > 1
          ? -pid
          : null;
    if (groupTarget !== null) {
      try {
        killFn(groupTarget, signal);
        return;
      } catch {
        // Fall back to direct PID if process group is already gone or not leader.
      }
    }
  }
  if (Number.isInteger(pid) && pid > 1) {
    try {
      killFn(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

function verifyMarkerMatch(
  expectedMarker: string | null | undefined,
  commandLine: string | null | undefined,
): boolean {
  if (!expectedMarker) return true;
  // Fail safe: when a marker was recorded, require readable `ps eww` output containing our exact marker.
  if (commandLine == null || commandLine.length === 0) return false;
  const expectedPair = `${OE_LEDGER_MARKER}=${expectedMarker}`;
  return commandLine.includes(expectedPair);
}

export class ProcessLedger {
  readonly #store: ThreadStore;
  readonly #pendingRegistrations = new Map<string, Promise<void>>();

  constructor(store: ThreadStore) {
    this.#store = store;
  }

  async registerChildProcess(
    params: RegisterChildProcessParams,
  ): Promise<void> {
    if (
      params.commandName !== undefined &&
      params.commandName !== null &&
      params.commandName.trim().length === 0
    ) {
      throw new Error("registerChildProcess requires a non-empty commandName");
    }
    const rawCommand = (params.commandName ?? params.kind ?? "").trim();
    if (!rawCommand) {
      throw new Error("registerChildProcess requires a non-empty commandName");
    }
    const commandName = path.basename(rawCommand);
    const marker =
      params.marker && params.marker.trim().length > 0
        ? params.marker.trim()
        : null;

    const key = `${params.pid}:${params.startedAtMs}`;
    const op = this.#store
      .registerChildProcess({
        pid: params.pid,
        pgid: params.pgid,
        startedAtMs: params.startedAtMs,
        kind: params.kind,
        commandName,
        marker,
        threadId: params.threadId,
      })
      .then(() => undefined);
    this.#pendingRegistrations.set(key, op);
    try {
      await op;
    } finally {
      if (this.#pendingRegistrations.get(key) === op) {
        this.#pendingRegistrations.delete(key);
      }
    }
  }

  async markChildExited(pid: number, startedAtMs: number): Promise<void> {
    const key = `${pid}:${startedAtMs}`;
    const pending = this.#pendingRegistrations.get(key);
    if (pending) {
      await pending.catch(() => {});
    }
    await this.#store.markChildProcessStatus({
      pid,
      startedAtMs,
      status: "exited",
    });
  }

  async reapOrphanedChildren(
    options: ReapOrphanedChildrenOptions = {},
  ): Promise<ReapOrphanedChildrenResult> {
    const running = await this.#store.listRunningChildProcesses();
    const graceMs = options.graceMs ?? DEFAULT_REAP_GRACE_MS;
    const startToleranceMs =
      options.startToleranceMs ?? DEFAULT_START_TOLERANCE_MS;
    const inspectProcess =
      options.inspectProcess ??
      (process.platform === "win32"
        ? async () => null
        : defaultInspectUnixProcess);
    const killFn = options.killProcess ?? defaultKill;

    const reaped: ChildProcessRecord[] = [];
    const skippedReused: ChildProcessRecord[] = [];
    const alreadyExited: ChildProcessRecord[] = [];

    for (const row of running) {
      if (row.pid === process.pid || row.pid <= 1) {
        await this.#store.markChildProcessStatus({
          pid: row.pid,
          startedAtMs: row.startedAtMs,
          status: "exited",
        });
        skippedReused.push(row);
        continue;
      }

      const inspected = await inspectProcess(row.pid);
      if (!inspected) {
        await this.#store.markChildProcessStatus({
          pid: row.pid,
          startedAtMs: row.startedAtMs,
          status: "exited",
        });
        alreadyExited.push(row);
        continue;
      }

      const startDelta = Math.abs(inspected.lstartMs - row.startedAtMs);
      const pgidMatches = row.pgid === null || inspected.pgid === row.pgid;
      const commandMatches =
        !row.commandName ||
        path.basename(inspected.comm) === path.basename(row.commandName);
      const markerMatches = verifyMarkerMatch(
        row.marker,
        inspected.commandLine,
      );

      if (
        startDelta > startToleranceMs ||
        !pgidMatches ||
        !commandMatches ||
        !markerMatches
      ) {
        // OS PID has been reused by an unrelated process: NEVER kill it.
        await this.#store.markChildProcessStatus({
          pid: row.pid,
          startedAtMs: row.startedAtMs,
          status: "exited",
        });
        skippedReused.push(row);
        continue;
      }

      signalProcessOrGroup(row.pid, row.pgid, "SIGTERM", killFn);

      const deadline = Date.now() + Math.max(50, graceMs);
      while (Date.now() < deadline && isProcessAlive(row.pid, killFn)) {
        await new Promise((r) => setTimeout(r, 50));
      }

      if (isProcessAlive(row.pid, killFn)) {
        signalProcessOrGroup(row.pid, row.pgid, "SIGKILL", killFn);
      }

      await this.#store.markChildProcessStatus({
        pid: row.pid,
        startedAtMs: row.startedAtMs,
        status: "reaped",
      });
      reaped.push({ ...row, status: "reaped" });
    }

    return { reaped, skippedReused, alreadyExited };
  }
}
