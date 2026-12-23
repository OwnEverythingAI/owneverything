import fs from "node:fs";
import path from "node:path";
import { isPathContainedWithin } from "./policy.ts";

interface ActiveLease {
  readonly id: number;
  readonly paths: readonly string[];
}

interface PendingWaiter {
  readonly id: number;
  readonly paths: readonly string[];
  readonly resolve: (release: () => void) => void;
  readonly reject: (err: Error) => void;
  readonly cleanupAbort?: () => void;
}

function normalizeLeasePaths(rawPaths: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const raw of rawPaths) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const trimmed = raw.trim();
    let canonical: string;
    try {
      canonical = fs.realpathSync(trimmed);
    } catch {
      canonical = path.resolve(trimmed);
    }
    unique.add(canonical);
  }
  return Array.from(unique).sort();
}

export function leasePathsConflict(
  pathsA: readonly string[],
  pathsB: readonly string[],
): boolean {
  for (const a of pathsA) {
    for (const b of pathsB) {
      if (
        a === b ||
        isPathContainedWithin(a, b) ||
        isPathContainedWithin(b, a)
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Atomic, FIFO-fair, ancestor-aware checkout lease manager (ADR 0101 §5).
 *
 * - Acquires all non-worktree writable canonical paths for an operation atomically
 *   as a single lease set so multi-root deadlocks are mathematically impossible.
 * - Parent folders and child repositories conflict via ancestor/descendant containment.
 * - FIFO fairness: a pending waiter yields if ANY active lease OR any earlier
 *   pending waiter conflicts with it, preventing parent-folder starvation.
 */
export class CheckoutLeaseManager {
  #nextId = 1;
  readonly #active = new Map<number, ActiveLease>();
  readonly #waiters: PendingWaiter[] = [];

  get activeLeaseCount(): number {
    return this.#active.size;
  }

  get pendingWaiterCount(): number {
    return this.#waiters.length;
  }

  hasConflict(rawPaths: readonly string[]): boolean {
    const normalized = normalizeLeasePaths(rawPaths);
    if (normalized.length === 0) return false;
    for (const lease of this.#active.values()) {
      if (leasePathsConflict(normalized, lease.paths)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Non-blocking atomic acquisition: immediately returns a release callback if
   * no active lease or earlier waiter conflicts with `rawPaths`, or `null` if
   * any conflicting operation is currently in progress or queued.
   */
  tryAcquire(rawPaths: readonly string[]): (() => void) | null {
    const normalized = normalizeLeasePaths(rawPaths);
    if (normalized.length === 0) {
      return () => {};
    }
    if (!this.#canGrantImmediately(normalized)) {
      return null;
    }
    const leaseId = this.#nextId++;
    return this.#activateLease(leaseId, normalized);
  }

  acquire(
    rawPaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<() => void> {
    const normalized = normalizeLeasePaths(rawPaths);
    if (normalized.length === 0) {
      return Promise.resolve(() => {});
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Aborted while waiting for checkout lease"));
    }

    const leaseId = this.#nextId++;
    if (this.#canGrantImmediately(normalized)) {
      return Promise.resolve(this.#activateLease(leaseId, normalized));
    }

    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const idx = this.#waiters.findIndex((w) => w.id === leaseId);
        if (idx >= 0) {
          this.#waiters.splice(idx, 1);
        }
        this.#drainWaiters();
        reject(new Error("Aborted while waiting for checkout lease"));
      };
      let cleanupAbort: (() => void) | undefined;
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }

      const waiter: PendingWaiter = {
        id: leaseId,
        paths: normalized,
        resolve: (release) => {
          if (settled) {
            release();
            return;
          }
          settled = true;
          cleanupAbort?.();
          resolve(release);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanupAbort?.();
          reject(err);
        },
        ...(cleanupAbort ? { cleanupAbort } : {}),
      };
      this.#waiters.push(waiter);
    });
  }

  #canGrantImmediately(paths: readonly string[]): boolean {
    for (const lease of this.#active.values()) {
      if (leasePathsConflict(paths, lease.paths)) {
        return false;
      }
    }
    for (const waiter of this.#waiters) {
      if (leasePathsConflict(paths, waiter.paths)) {
        return false;
      }
    }
    return true;
  }

  #activateLease(id: number, paths: readonly string[]): () => void {
    this.#active.set(id, { id, paths });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.#active.delete(id)) {
        this.#drainWaiters();
      }
    };
  }

  #drainWaiters(): void {
    // Scan in strict FIFO order; a waiter may run only if it conflicts with no
    // active lease AND no earlier still-waiting entry.
    let i = 0;
    while (i < this.#waiters.length) {
      const candidate = this.#waiters[i]!;
      let blocked = false;
      for (const lease of this.#active.values()) {
        if (leasePathsConflict(candidate.paths, lease.paths)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        for (let j = 0; j < i; j++) {
          if (leasePathsConflict(candidate.paths, this.#waiters[j]!.paths)) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) {
        this.#waiters.splice(i, 1);
        const release = this.#activateLease(candidate.id, candidate.paths);
        candidate.resolve(release);
      } else {
        i += 1;
      }
    }
  }
}
