import type { ProcessLedger } from "../process-ledger.ts";
import type { ProviderSessionHandle } from "./types.ts";

export const DEFAULT_MAX_CONCURRENT_TURNS = 2;
export const DEFAULT_MAX_WARM_PROCESSES = 4;
export const DEFAULT_IDLE_EVICTION_MS = 5 * 60 * 1_000;

export type SessionEvictionReason =
  | "idle"
  | "capacity"
  | "connection_revoked"
  | "manual"
  | "shutdown";

export interface TrackedChildProcess {
  readonly pid: number;
  readonly pgid: number | null;
  readonly startedAtMs: number;
  readonly kind: string;
  readonly commandName?: string | null;
  readonly marker?: string | null;
}

export interface PooledSessionEviction {
  readonly sessionId: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly workspaceConnectionId: string;
  readonly gatewayToken: string | null;
  readonly reason: SessionEvictionReason;
}

export interface PooledSessionRegistration {
  readonly sessionId: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly workspaceConnectionId: string;
  readonly handle: ProviderSessionHandle;
  readonly gatewayToken?: string | null;
  readonly childProcess?: TrackedChildProcess | null;
  readonly onEvict?: ((
    eviction: PooledSessionEviction,
  ) => Promise<void> | void) | undefined;
}

export interface PooledSessionInfo {
  readonly sessionId: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly workspaceConnectionId: string;
  readonly activeTurnCount: number;
  readonly lastActiveAt: number;
  readonly childProcess: TrackedChildProcess | null;
}

export interface SessionPoolOptions {
  readonly maxConcurrentTurns?: number;
  readonly maxWarmProcesses?: number;
  readonly idleEvictionMs?: number;
  readonly processLedger?: ProcessLedger;
  readonly onEvict?: ((
    eviction: PooledSessionEviction,
  ) => Promise<void> | void) | undefined;
  readonly now?: () => number;
}

export interface SessionPoolStats {
  readonly activeTurns: number;
  readonly warmIdleCount: number;
  readonly totalSessions: number;
  readonly queuedWaiters: number;
}

interface InternalSessionEntry {
  readonly sessionId: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly workspaceConnectionId: string;
  readonly handle: ProviderSessionHandle;
  readonly gatewayToken: string | null;
  childProcess: TrackedChildProcess | null;
  childExited: boolean;
  readonly onEvict?: ((
    eviction: PooledSessionEviction,
  ) => Promise<void> | void) | undefined;
  activeTurnCount: number;
  pendingWaiterCount: number;
  lastActiveAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  evicting: boolean;
}

interface TurnSlotWaiter {
  readonly sessionId: string;
  readonly resolve: (release: () => void) => void;
  readonly reject: (err: Error) => void;
  readonly signal?: AbortSignal | undefined;
  readonly onAbort?: (() => void) | undefined;
}

export class SessionPool {
  readonly #maxConcurrentTurns: number;
  readonly #maxWarmProcesses: number;
  readonly #idleEvictionMs: number;
  readonly #processLedger?: ProcessLedger | undefined;
  readonly #onEvict?: ((
    eviction: PooledSessionEviction,
  ) => Promise<void> | void) | undefined;
  readonly #now: () => number;

  readonly #sessions = new Map<string, InternalSessionEntry>();
  readonly #waitQueue: TurnSlotWaiter[] = [];
  #activeTurns = 0;
  #closed = false;

  constructor(options: SessionPoolOptions = {}) {
    const maxConcurrentTurns =
      options.maxConcurrentTurns ?? DEFAULT_MAX_CONCURRENT_TURNS;
    const maxWarmProcesses =
      options.maxWarmProcesses ?? DEFAULT_MAX_WARM_PROCESSES;
    const idleEvictionMs =
      options.idleEvictionMs ?? DEFAULT_IDLE_EVICTION_MS;

    if (!Number.isInteger(maxConcurrentTurns) || maxConcurrentTurns < 1) {
      throw new Error(
        `maxConcurrentTurns must be an integer >= 1 (received ${maxConcurrentTurns})`,
      );
    }
    if (!Number.isInteger(maxWarmProcesses) || maxWarmProcesses < 0) {
      throw new Error(
        `maxWarmProcesses must be an integer >= 0 (received ${maxWarmProcesses})`,
      );
    }
    if (!Number.isFinite(idleEvictionMs) || idleEvictionMs < 0) {
      throw new Error(
        `idleEvictionMs must be a finite number >= 0 (received ${idleEvictionMs})`,
      );
    }

    this.#maxConcurrentTurns = maxConcurrentTurns;
    this.#maxWarmProcesses = maxWarmProcesses;
    this.#idleEvictionMs = idleEvictionMs;
    this.#processLedger = options.processLedger;
    this.#onEvict = options.onEvict;
    this.#now = options.now ?? (() => Date.now());
  }

  get maxConcurrentTurns(): number {
    return this.#maxConcurrentTurns;
  }

  get maxWarmProcesses(): number {
    return this.#maxWarmProcesses;
  }

  get idleEvictionMs(): number {
    return this.#idleEvictionMs;
  }

  getStats(): SessionPoolStats {
    let warmIdleCount = 0;
    for (const entry of this.#sessions.values()) {
      if (entry.activeTurnCount === 0 && entry.pendingWaiterCount === 0) {
        warmIdleCount += 1;
      }
    }
    return {
      activeTurns: this.#activeTurns,
      warmIdleCount,
      totalSessions: this.#sessions.size,
      queuedWaiters: this.#waitQueue.length,
    };
  }

  getSession(sessionId: string): PooledSessionInfo | undefined {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return undefined;
    return {
      sessionId: entry.sessionId,
      threadId: entry.threadId,
      providerId: entry.providerId,
      workspaceConnectionId: entry.workspaceConnectionId,
      activeTurnCount: entry.activeTurnCount,
      lastActiveAt: entry.lastActiveAt,
      childProcess: entry.childProcess,
    };
  }

  async registerSession(reg: PooledSessionRegistration): Promise<void> {
    if (this.#closed) {
      throw new Error("SessionPool is closed");
    }
    if (this.#sessions.has(reg.sessionId)) {
      await this.evictSession(reg.sessionId, "manual");
    }

    const entry: InternalSessionEntry = {
      sessionId: reg.sessionId,
      threadId: reg.threadId,
      providerId: reg.providerId,
      workspaceConnectionId: reg.workspaceConnectionId,
      handle: reg.handle,
      gatewayToken: reg.gatewayToken ?? null,
      childProcess: reg.childProcess ?? null,
      childExited: false,
      onEvict: reg.onEvict,
      activeTurnCount: 0,
      pendingWaiterCount: 0,
      lastActiveAt: this.#now(),
      idleTimer: null,
      evicting: false,
    };

    if (entry.childProcess && this.#processLedger) {
      await this.#processLedger.registerChildProcess({
        pid: entry.childProcess.pid,
        pgid: entry.childProcess.pgid,
        startedAtMs: entry.childProcess.startedAtMs,
        kind: entry.childProcess.kind,
        commandName: entry.childProcess.commandName ?? null,
        marker: entry.childProcess.marker ?? null,
        threadId: entry.threadId,
      });
    }

    this.#sessions.set(reg.sessionId, entry);
    this.#scheduleIdleTimer(entry);
    await this.#evictExcessIdleSessions(reg.sessionId);
  }

  async trackChildProcess(
    sessionId: string,
    child: TrackedChildProcess,
  ): Promise<void> {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return;
    entry.childProcess = child;
    entry.childExited = false;
    if (this.#processLedger) {
      await this.#processLedger.registerChildProcess({
        pid: child.pid,
        pgid: child.pgid,
        startedAtMs: child.startedAtMs,
        kind: child.kind,
        commandName: child.commandName ?? null,
        marker: child.marker ?? null,
        threadId: entry.threadId,
      });
    }
  }

  async markChildExited(sessionId: string): Promise<void> {
    const entry = this.#sessions.get(sessionId);
    if (!entry) return;
    await this.#markEntryChildExited(entry);
  }

  async acquireTurnSlot(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (this.#closed) {
      throw new Error("SessionPool is closed");
    }
    if (signal?.aborted) {
      throw new Error("Turn slot acquisition aborted");
    }
    const entry = this.#sessions.get(sessionId);
    if (!entry || entry.evicting) {
      throw new Error(`Session '${sessionId}' is not registered in pool`);
    }

    this.#clearIdleTimer(entry);

    if (this.#activeTurns < this.#maxConcurrentTurns) {
      return this.#grantSlot(entry);
    }

    entry.pendingWaiterCount += 1;
    return new Promise<() => void>((resolve, reject) => {
      const waiter: TurnSlotWaiter = {
        sessionId,
        resolve,
        reject,
        signal,
        onAbort: () => {
          const idx = this.#waitQueue.indexOf(waiter);
          if (idx !== -1) {
            this.#waitQueue.splice(idx, 1);
          }
          entry.pendingWaiterCount = Math.max(0, entry.pendingWaiterCount - 1);
          if (entry.activeTurnCount === 0 && entry.pendingWaiterCount === 0) {
            this.#scheduleIdleTimer(entry);
          }
          reject(new Error("Turn slot acquisition aborted"));
        },
      };
      if (signal && waiter.onAbort) {
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#waitQueue.push(waiter);
    });
  }

  async runWithTurnSlot<T>(
    sessionId: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await this.acquireTurnSlot(sessionId, signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async evictSession(
    sessionId: string,
    reason: SessionEvictionReason = "manual",
  ): Promise<boolean> {
    const entry = this.#sessions.get(sessionId);
    if (!entry || entry.evicting) {
      return false;
    }
    entry.evicting = true;
    this.#clearIdleTimer(entry);
    this.#sessions.delete(sessionId);

    // Reject any pending slot waiters for this session
    for (let i = this.#waitQueue.length - 1; i >= 0; i--) {
      const waiter = this.#waitQueue[i]!;
      if (waiter.sessionId === sessionId) {
        this.#waitQueue.splice(i, 1);
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        entry.pendingWaiterCount = Math.max(0, entry.pendingWaiterCount - 1);
        waiter.reject(new Error(`Session '${sessionId}' evicted (${reason})`));
      }
    }

    const eviction: PooledSessionEviction = {
      sessionId: entry.sessionId,
      threadId: entry.threadId,
      providerId: entry.providerId,
      workspaceConnectionId: entry.workspaceConnectionId,
      gatewayToken: entry.gatewayToken,
      reason,
    };

    // Revoke bearer token / run eviction hooks BEFORE or alongside closing handle
    await Promise.allSettled([
      Promise.resolve().then(() => this.#onEvict?.(eviction)),
      Promise.resolve().then(() => entry.onEvict?.(eviction)),
    ]);

    await entry.handle.close().catch(() => {});
    await this.#markEntryChildExited(entry).catch(() => {});
    return true;
  }

  async evictByConnection(workspaceConnectionId: string): Promise<string[]> {
    const matching: string[] = [];
    for (const entry of this.#sessions.values()) {
      if (entry.workspaceConnectionId === workspaceConnectionId) {
        matching.push(entry.sessionId);
      }
    }
    const results = await Promise.all(
      matching.map(async (id) => ((await this.evictSession(id, "connection_revoked")) ? id : null)),
    );
    return results.filter((id): id is string => id !== null);
  }

  async evictByThread(threadId: string): Promise<string[]> {
    const matching: string[] = [];
    for (const entry of this.#sessions.values()) {
      if (entry.threadId === threadId) {
        matching.push(entry.sessionId);
      }
    }
    const results = await Promise.all(
      matching.map(async (id) => ((await this.evictSession(id, "manual")) ? id : null)),
    );
    return results.filter((id): id is string => id !== null);
  }

  async sweepIdle(): Promise<string[]> {
    const now = this.#now();
    const expired: string[] = [];
    for (const entry of this.#sessions.values()) {
      if (
        !entry.evicting &&
        entry.activeTurnCount === 0 &&
        entry.pendingWaiterCount === 0 &&
        now - entry.lastActiveAt >= this.#idleEvictionMs
      ) {
        expired.push(entry.sessionId);
      }
    }
    const results = await Promise.all(
      expired.map(async (id) => ((await this.evictSession(id, "idle")) ? id : null)),
    );
    return results.filter((id): id is string => id !== null);
  }

  async close(): Promise<void> {
    this.#closed = true;
    while (this.#waitQueue.length > 0) {
      const waiter = this.#waitQueue.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(new Error("SessionPool closed"));
    }
    const allIds = Array.from(this.#sessions.keys());
    await Promise.allSettled(
      allIds.map((id) => this.evictSession(id, "shutdown")),
    );
  }

  #grantSlot(entry: InternalSessionEntry): () => void {
    this.#clearIdleTimer(entry);
    this.#activeTurns += 1;
    entry.activeTurnCount += 1;
    entry.lastActiveAt = this.#now();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeTurns = Math.max(0, this.#activeTurns - 1);
      entry.activeTurnCount = Math.max(0, entry.activeTurnCount - 1);
      entry.lastActiveAt = this.#now();

      this.#drainWaitQueue();

      if (
        !entry.evicting &&
        this.#sessions.has(entry.sessionId) &&
        entry.activeTurnCount === 0 &&
        entry.pendingWaiterCount === 0
      ) {
        this.#scheduleIdleTimer(entry);
        void this.#evictExcessIdleSessions();
      }
    };
  }

  #drainWaitQueue(): void {
    while (
      this.#activeTurns < this.#maxConcurrentTurns &&
      this.#waitQueue.length > 0
    ) {
      const waiter = this.#waitQueue.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      const entry = this.#sessions.get(waiter.sessionId);
      if (!entry || entry.evicting) {
        waiter.reject(
          new Error(`Session '${waiter.sessionId}' is no longer available`),
        );
        continue;
      }
      entry.pendingWaiterCount = Math.max(0, entry.pendingWaiterCount - 1);
      if (waiter.signal?.aborted) {
        if (entry.activeTurnCount === 0 && entry.pendingWaiterCount === 0) {
          this.#scheduleIdleTimer(entry);
        }
        waiter.reject(new Error("Turn slot acquisition aborted"));
        continue;
      }
      waiter.resolve(this.#grantSlot(entry));
    }
  }

  #clearIdleTimer(entry: InternalSessionEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  #scheduleIdleTimer(entry: InternalSessionEntry): void {
    this.#clearIdleTimer(entry);
    if (
      this.#closed ||
      entry.evicting ||
      entry.activeTurnCount > 0 ||
      entry.pendingWaiterCount > 0
    ) {
      return;
    }
    if (this.#idleEvictionMs <= 0) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      void this.evictSession(entry.sessionId, "idle");
    }, this.#idleEvictionMs);
    entry.idleTimer.unref?.();
  }

  async #evictExcessIdleSessions(preserveSessionId?: string): Promise<void> {
    const idleEntries = Array.from(this.#sessions.values())
      .filter(
        (e) =>
          !e.evicting &&
          e.activeTurnCount === 0 &&
          e.pendingWaiterCount === 0,
      )
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

    let excess = idleEntries.length - this.#maxWarmProcesses;
    if (excess <= 0) return;

    for (const candidate of idleEntries) {
      if (excess <= 0) break;
      if (
        preserveSessionId &&
        candidate.sessionId === preserveSessionId &&
        idleEntries.length > 1
      ) {
        continue;
      }
      const evicted = await this.evictSession(candidate.sessionId, "capacity");
      if (evicted) {
        excess -= 1;
      }
    }
  }

  async #markEntryChildExited(entry: InternalSessionEntry): Promise<void> {
    if (entry.childExited || !entry.childProcess || !this.#processLedger) {
      return;
    }
    entry.childExited = true;
    await this.#processLedger.markChildExited(
      entry.childProcess.pid,
      entry.childProcess.startedAtMs,
    );
  }
}
