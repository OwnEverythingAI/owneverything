import { appIdForPlugin, type AppId } from "@owneverything/contracts";
import type { ActionRuntime } from "../actions/runtime.ts";
import type { Db, DbExecutor } from "../db/index.ts";
import { isSendBarrierBlocked } from "../security/send-barrier.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import type { PortRegistry } from "./ports.ts";
import type { PluginRegistry } from "./registry.ts";

export interface WorkerLoopWakeContext {
  readonly db: Db;
  readonly organizationId: string;
  readonly ports: PortRegistry;
}

export interface WorkerLoopContext {
  readonly db: Db;
  readonly runtime: ActionRuntime;
  readonly ports: PortRegistry;
  readonly organizationId: string;
  readonly signal: AbortSignal;
  readonly workerId?: string;
}

export type WorkerLoopReadiness =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: string };

export interface WorkerLoopDefinition {
  /** Loop identifier, unique within the owning plugin. */
  readonly id: string;
  readonly description?: string;
  /**
   * Non-throwing readiness check evaluated only when the owning app is enabled.
   * Return `{ ready: false, reason }` without secrets when optional env/ports are absent.
   */
  readiness?(context: { readonly ports: PortRegistry }): WorkerLoopReadiness;
  /**
   * Execute at most one bounded unit of work outside long transactions.
   * Return `true` if work was done (uses `busyIntervalMs`), or `false` if idle (`idleIntervalMs`).
   */
  runOnce(context: WorkerLoopContext): Promise<boolean>;
  /** Polling interval in ms when idle or unready. Defaults to 2000 (minimum 100). */
  readonly idleIntervalMs?: number;
  /** Delay in ms after doing work before the next poll. Defaults to 250 (minimum 0). */
  readonly busyIntervalMs?: number;
  /**
   * When true, the worker loop is paused while `OWNEVERYTHING_SEND_BARRIER`
   * requires suppression reconciliation for the workspace.
   */
  readonly requiresSendBarrierClear?: boolean;
  /**
   * Cross-plugin action names (e.g. `["workspace.externalTool.invoke"]`) that
   * enqueue work for this loop so `onMutationCommitted` (and approved
   * `workspace.approval.approve`/`batchApprove` executions) wake it immediately.
   */
  readonly wakeActions?: readonly string[];
  /**
   * Optional embedded-mode wake predictor. Return the next `Date` when a
   * future scheduled item or lease expiry becomes due, or `null` when idle.
   */
  nextWakeAt?(
    context: WorkerLoopWakeContext,
  ): Promise<Date | null> | Date | null;
}

export interface RegisteredWorkerLoop extends WorkerLoopDefinition {
  readonly plugin: string;
  readonly idleIntervalMs: number;
  readonly busyIntervalMs: number;
}

export interface WorkerLoopStatus {
  readonly plugin: string;
  readonly id: string;
  readonly appId: AppId | null;
  readonly enabled: boolean | null;
  readonly ready: boolean;
  readonly reason?: string;
}

export interface WorkerLoopRunResult {
  readonly plugin: string;
  readonly id: string;
  readonly appId: AppId | null;
  readonly status:
    | "ran"
    | "idle"
    | "skipped_disabled"
    | "skipped_unconfigured"
    | "error";
  readonly reason?: string;
}

function sanitizeLoopError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim().slice(0, 200);
  }
  return "Unknown worker loop error";
}

export class WorkerLoopRegistry {
  readonly #plugins: PluginRegistry;
  readonly #loops = new Map<string, RegisteredWorkerLoop>();

  constructor(plugins: PluginRegistry) {
    this.#plugins = plugins;
  }

  register(plugin: string, loop: WorkerLoopDefinition) {
    const manifest = this.#plugins.get(plugin);
    const id = loop.id.trim();
    const key = `${plugin}:${id}`;
    const idleIntervalMs = loop.idleIntervalMs ?? 2000;
    const busyIntervalMs = loop.busyIntervalMs ?? 250;
    if (
      !manifest ||
      !id ||
      id.includes(":") ||
      this.#loops.has(key) ||
      !Number.isSafeInteger(idleIntervalMs) ||
      idleIntervalMs < 100 ||
      !Number.isSafeInteger(busyIntervalMs) ||
      busyIntervalMs < 0
    ) {
      throw new Error(`Invalid worker loop: ${plugin}:${loop.id}`);
    }
    this.#loops.set(key, {
      ...loop,
      id,
      plugin,
      idleIntervalMs,
      busyIntervalMs,
    });
  }

  list(): RegisteredWorkerLoop[] {
    return [...this.#loops.values()];
  }
}

export async function inspectWorkerLoops(
  db: DbExecutor,
  loops: readonly RegisteredWorkerLoop[],
  ports: PortRegistry,
  organizationId?: string,
): Promise<WorkerLoopStatus[]> {
  const enabledApps = organizationId
    ? new Set(await listEnabledAppIds(db, organizationId))
    : null;
  const statuses: WorkerLoopStatus[] = [];

  for (const loop of loops) {
    const appId = appIdForPlugin(loop.plugin);
    const enabled = appId ? (enabledApps ? enabledApps.has(appId) : null) : true;
    if (enabled === false) {
      statuses.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        enabled: false,
        ready: false,
        reason: `App "${appId}" is disabled`,
      });
      continue;
    }

    try {
      const readiness = loop.readiness
        ? loop.readiness({ ports })
        : ({ ready: true } as const);
      if (!readiness.ready) {
        statuses.push({
          plugin: loop.plugin,
          id: loop.id,
          appId,
          enabled,
          ready: false,
          reason: readiness.reason,
        });
      } else {
        statuses.push({
          plugin: loop.plugin,
          id: loop.id,
          appId,
          enabled,
          ready: true,
        });
      }
    } catch (error) {
      statuses.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        enabled,
        ready: false,
        reason: sanitizeLoopError(error),
      });
    }
  }

  return statuses;
}

export async function runWorkerLoopsOnce(
  ctx: WorkerLoopContext,
  loops: readonly RegisteredWorkerLoop[],
): Promise<WorkerLoopRunResult[]> {
  const enabledApps = new Set(
    await listEnabledAppIds(ctx.db, ctx.organizationId),
  );
  const results: WorkerLoopRunResult[] = [];

  for (const loop of loops) {
    if (ctx.signal.aborted) break;
    const appId = appIdForPlugin(loop.plugin);
    if (appId && !enabledApps.has(appId)) {
      results.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        status: "skipped_disabled",
        reason: `App "${appId}" is disabled`,
      });
      continue;
    }

    let readiness: WorkerLoopReadiness;
    try {
      readiness = loop.readiness
        ? loop.readiness({ ports: ctx.ports })
        : { ready: true };
    } catch (error) {
      results.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        status: "skipped_unconfigured",
        reason: sanitizeLoopError(error),
      });
      continue;
    }

    if (!readiness.ready) {
      results.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        status: "skipped_unconfigured",
        reason: readiness.reason,
      });
      continue;
    }

    if (loop.requiresSendBarrierClear) {
      let blocked = true;
      try {
        blocked = await isSendBarrierBlocked(ctx.db, ctx.organizationId);
      } catch (error) {
        results.push({
          plugin: loop.plugin,
          id: loop.id,
          appId,
          status: "error",
          reason: sanitizeLoopError(error),
        });
        continue;
      }
      if (blocked) {
        results.push({
          plugin: loop.plugin,
          id: loop.id,
          appId,
          status: "skipped_unconfigured",
          reason: "Send barrier active pending suppression reconciliation",
        });
        continue;
      }
    }

    try {
      const worked = await loop.runOnce(ctx);
      results.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        status: worked ? "ran" : "idle",
      });
    } catch (error) {
      results.push({
        plugin: loop.plugin,
        id: loop.id,
        appId,
        status: "error",
        reason: sanitizeLoopError(error),
      });
    }
  }

  return results;
}
