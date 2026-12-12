import { appIdForPlugin } from "@owneverything/contracts";
import type { ActionRuntime } from "../actions/runtime.ts";
import type { Db } from "../db/index.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import type { PluginRegistry } from "./registry.ts";

export interface ScheduledJobWakeContext {
  readonly db: Db;
  readonly organizationId: string;
  readonly lastRunAt?: Date;
}

/**
 * A periodic action run by the worker that delivers the outbox (ADR 0003's
 * "scheduled jobs" extension point, first used by ADR 0053). The host invokes
 * the named mutation with `{}`, a service principal holding `permissions`, and
 * one retry key per workspace and interval, so concurrent workers run each
 * interval once. Jobs must be idempotent and must not call external services.
 */
export interface ScheduledJobDefinition {
  /** A mutation action registered by the same plugin. */
  readonly action: string;
  /** Interval in milliseconds, at least one minute. */
  readonly intervalMs: number;
  /** Permissions for the job's service principal; each must be declared by the plugin manifest. */
  readonly permissions: readonly string[];
  /**
   * Optional embedded-mode wake predictor. Return the next `Date` when work
   * is expected (e.g. `new Date(0)` if work is due now), or `null` when idle
   * with no upcoming scheduled work (issuing zero timers/DB queries until the
   * next relevant mutation commits).
   */
  nextWakeAt?(
    context: ScheduledJobWakeContext,
  ): Promise<Date | null> | Date | null;
}
export interface ScheduledJob extends ScheduledJobDefinition {
  readonly plugin: string;
}

export class ScheduledJobRegistry {
  readonly #plugins: PluginRegistry;
  readonly #jobs = new Map<string, ScheduledJob>();
  constructor(plugins: PluginRegistry) {
    this.#plugins = plugins;
  }
  register(plugin: string, job: ScheduledJobDefinition) {
    const manifest = this.#plugins.get(plugin);
    if (
      !manifest ||
      !job.action.startsWith(`${plugin}.`) ||
      !manifest.actions.includes(job.action) ||
      this.#jobs.has(job.action) ||
      !Number.isSafeInteger(job.intervalMs) ||
      job.intervalMs < 60_000 ||
      job.permissions.some((p) => !manifest.permissions.includes(p))
    )
      throw new Error(`Invalid scheduled job: ${job.action}`);
    this.#jobs.set(job.action, { ...job, plugin });
  }
  list(): ScheduledJob[] {
    return [...this.#jobs.values()];
  }
}

/**
 * Runs every job whose interval bucket changed since `last`. Errors are
 * reported per job and never stop the others. Returns the jobs that ran.
 */
export async function runScheduledJobs(
  runtime: ActionRuntime,
  jobs: readonly ScheduledJob[],
  organizationId: string,
  now: Date,
  last: Map<string, number> = new Map(),
) {
  const ran: string[] = [];
  const enabledApps = new Set(
    await listEnabledAppIds(runtime.db, organizationId),
  );
  for (const job of jobs) {
    const appId = appIdForPlugin(job.plugin);
    if (appId && !enabledApps.has(appId)) continue;
    const bucket = Math.floor(now.getTime() / job.intervalMs);
    if (last.get(job.action) === bucket) continue;
    try {
      await runtime.execute(
        job.action,
        {},
        {
          organizationId,
          actor: { kind: "service", id: `schedule:${job.action}` },
          permissions: [...job.permissions],
        },
        `schedule:${job.action}:${bucket}`,
      );
      last.set(job.action, bucket);
      ran.push(job.action);
    } catch (error) {
      console.error(
        `Scheduled job ${job.action} failed; will retry`,
        error instanceof Error ? error.message : "unknown error",
      );
    }
  }
  return ran;
}
