import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { appIdForPlugin } from "@owneverything/contracts";
import {
  ConfigurationRegistry,
  migrateConfiguration,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  createDb,
  migrateCore,
  migrationPlan,
  readAppliedMigrations,
  AgentPromptRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  ScheduledJobRegistry,
  runScheduledJobs,
  WorkerLoopRegistry,
  inspectWorkerLoops,
  runWorkerLoopsOnce,
  isAppEnabled,
  isSendBarrierBlocked,
  listEnabledAppIds,
  subscribeEmailDispatchClaims,
  withMigrationsDir,
  type CommittedMutationEvent,
  type OutboxMode,
  type OutboxOptions,
  type RegisteredWorkerLoop,
  type ScheduledJob,
  type ServerPlugin,
} from "@owneverything/core";
import {
  LiveEventsBroker,
  hintsFromCommittedMutation,
} from "./live-events.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;

const WORKER_STEP_ACTIONS = new Set([
  "calendar.reminder.deliver",
  "support.sla.sweep",
  "workspace.audit.retention.apply",
  "workspace.approval.expireSweep",
  "workspace.notificationDelivery.claim",
  "workspace.notificationDelivery.finish",
  "crm.enrichment.apply",
  "inbox.email.ingest",
  "inbox.worker.claim",
  "inbox.worker.sync",
  "inbox.worker.finish",
  "memory.worker.claim",
  "memory.worker.finish",
  "support.email.claim",
  "support.email.finish",
  "billing.email.claim",
  "billing.email.finish",
  "billing.paymentLink.claim",
  "billing.paymentLink.finish",
  "broadcasts.delivery.claim",
  "broadcasts.delivery.claimBatch",
  "broadcasts.delivery.finish",
  "broadcasts.delivery.finishBatch",
  "broadcasts.campaign.saveAudienceSnapshot",
  "agents.managed.heartbeat",
  "agents.managed.validationClaim",
  "agents.managed.validationFinish",
  "agents.worker.sweepExpiredRuns",
  "agents.worker.claimRun",
  "agents.worker.reserveAttempt",
  "agents.worker.settleAttempt",
  "agents.worker.finishRun",
  "agents.paired.claimRun",
  "agents.paired.reportRun",
  "remote-plugins.worker.claim",
  "remote-plugins.worker.started",
  "remote-plugins.worker.finish",
  "remote-plugins.app.worker.claimDelivery",
  "remote-plugins.app.worker.finishDelivery",
  "automations.schedule.dispatch",
  "automations.schedule.sweep",
]);

function clampDelayMs(targetMs: number, nowMs = Date.now()): number {
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(1, targetMs - nowMs));
}

export function collectWakeActionNames(event: CommittedMutationEvent): string[] {
  const names = [event.action];
  const resultObj =
    event.result && typeof event.result === "object"
      ? (event.result as Record<string, unknown>)
      : null;

  if (
    event.action === "workspace.approval.approve" ||
    event.action === "workspace.approval.runNow"
  ) {
    const approvedAction = resultObj?.["action"];
    if (typeof approvedAction === "string") {
      names.push(approvedAction);
    } else {
      for (const ref of event.touched) {
        if (ref.module && ref.module !== "workspace") {
          names.push(`${ref.module}.${ref.type}.approvalResolved`);
        }
      }
    }
  } else if (event.action === "workspace.approval.batchApprove") {
    const results = resultObj?.["results"];
    if (Array.isArray(results)) {
      for (const item of results) {
        if (
          item &&
          typeof item === "object" &&
          (item as { ok?: unknown }).ok === true &&
          typeof (item as { approval?: { action?: unknown } }).approval?.action ===
            "string"
        ) {
          names.push(
            (item as { approval: { action: string } }).approval.action,
          );
        }
      }
    }
  } else if (
    event.action === "workspace.approval.reject" &&
    event.input &&
    typeof event.input === "object" &&
    (event.input as { requestRedraft?: unknown }).requestRedraft === true
  ) {
    names.push("workspace.approval.redraft_requested");
  } else if (event.action === "workspace.approval.expireSweep") {
    const expiredCount = Number(resultObj?.["expiredCount"] ?? 0);
    const vetoEscalatedCount = Number(resultObj?.["vetoEscalatedCount"] ?? 0);
    if (
      (Number.isFinite(expiredCount) && expiredCount > 0) ||
      (Number.isFinite(vetoEscalatedCount) && vetoEscalatedCount > 0)
    ) {
      names.push("workspace.approval.expired");
    }
    const executedActions = resultObj?.["executedActions"];
    if (Array.isArray(executedActions)) {
      for (const actionName of executedActions) {
        if (typeof actionName === "string" && actionName.length > 0) {
          names.push(actionName);
        }
      }
    }
    const actionsList = resultObj?.["actions"];
    if (Array.isArray(actionsList)) {
      for (const actionName of actionsList) {
        if (typeof actionName === "string" && actionName.length > 0) {
          names.push(actionName);
        }
      }
    }
    const results = resultObj?.["results"];
    if (Array.isArray(results)) {
      for (const item of results) {
        if (!item || typeof item !== "object") continue;
        const rec = item as {
          ok?: unknown;
          action?: unknown;
          approval?: { action?: unknown };
        };
        if (rec.ok === false) continue;
        if (typeof rec.action === "string" && rec.action.length > 0) {
          names.push(rec.action);
        } else if (
          typeof rec.approval?.action === "string" &&
          rec.approval.action.length > 0
        ) {
          names.push(rec.approval.action);
        }
      }
    }
    for (const ref of event.touched) {
      if (ref.module && ref.module !== "workspace") {
        names.push(`${ref.module}.${ref.type}.vetoElapsed`);
      }
    }
  } else if (
    event.action === "automations.schedule.reportPaired" &&
    typeof resultObj?.["agentRunId"] === "string"
  ) {
    names.push("agents.run.trigger");
  }
  if (
    event.pendingApprovalId ||
    resultObj?.["status"] === "pending_approval" ||
    resultObj?.["status"] === "pending_veto" ||
    typeof resultObj?.["pendingApprovalId"] === "string" ||
    typeof resultObj?.["vetoExpiresAt"] === "string"
  ) {
    names.push("workspace.approval.requested");
  }
  return [...new Set(names)];
}

export type OutboxAndWorkerMode = "off" | OutboxMode;

/**
 * Resolves the embedded outbox and worker scheduling mode from environment variables:
 * - `OWNEVERYTHING_EMBEDDED_WORKER=0` disables the embedded worker (`"off"`).
 * - `OWNEVERYTHING_OUTBOX_MODE=poll` forces `"poll"` mode even when `OWNEVERYTHING_EMBEDDED_WORKER=1`.
 * - `OWNEVERYTHING_OUTBOX_MODE=event-driven` or `OWNEVERYTHING_EMBEDDED_WORKER=1` selects `"event-driven"`.
 * - Bare self-host with both unset defaults to `"poll"` so multi-process CLI writers never strand outbox rows.
 * Fails fast on unrecognized values so configuration typos never silently fall back.
 */
export function resolveOutboxAndWorkerMode(
  env: NodeJS.ProcessEnv,
): OutboxAndWorkerMode {
  const embeddedRaw = env["OWNEVERYTHING_EMBEDDED_WORKER"]?.trim() ?? "";
  if (embeddedRaw !== "" && embeddedRaw !== "0" && embeddedRaw !== "1") {
    throw new Error(
      `Invalid OWNEVERYTHING_EMBEDDED_WORKER="${env["OWNEVERYTHING_EMBEDDED_WORKER"]}"; expected "0" or "1"`,
    );
  }
  const outboxRaw = env["OWNEVERYTHING_OUTBOX_MODE"]?.trim() ?? "";
  if (
    outboxRaw !== "" &&
    outboxRaw !== "poll" &&
    outboxRaw !== "event-driven"
  ) {
    throw new Error(
      `Invalid OWNEVERYTHING_OUTBOX_MODE="${env["OWNEVERYTHING_OUTBOX_MODE"]}"; expected "poll" or "event-driven"`,
    );
  }
  if (embeddedRaw === "0") {
    return "off";
  }
  if (outboxRaw === "poll") {
    return "poll";
  }
  if (outboxRaw === "event-driven" || embeddedRaw === "1") {
    return "event-driven";
  }
  return "poll";
}

/**
 * Build the runtime from the customer's explicit, ordered plugin list.
 * The host never chooses plugins itself; the composition root does.
 */
export function createPlatform(
  databaseUrl: string,
  contributions: readonly ServerPlugin[],
  outboxOptions: OutboxOptions = {},
  platformOptions: { enablePostgresListen?: boolean } = {},
) {
  const connection = createDb(databaseUrl);
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(connection.db, outboxOptions);
  const ports = new PortRegistry(plugins);
  const liveEvents = new LiveEventsBroker({
    connectionString: databaseUrl,
    db: connection.db,
    enablePostgresListen:
      platformOptions.enablePostgresListen ??
      resolveOutboxAndWorkerMode(process.env) !== "event-driven",
  });
  const enabledAppsByOrg = new Map<string, Set<string>>();
  const enabledAppsInFlight = new Map<string, Promise<Set<string>>>();
  const enabledAppsGenByOrg = new Map<string, number>();
  const activeScheduledJobStorage = new AsyncLocalStorage<string>();
  const activeWorkerLoopStorage = new AsyncLocalStorage<string>();

  const withoutActiveWorkerContext = <T>(fn: () => T): T =>
    activeWorkerLoopStorage.exit(() => activeScheduledJobStorage.exit(fn));

  const scheduleUnrefTimeout = (
    fn: () => void,
    delayMs: number,
  ): NodeJS.Timeout =>
    withoutActiveWorkerContext(() =>
      setTimeout(() => withoutActiveWorkerContext(fn), delayMs).unref(),
    );

  const bumpEnabledAppsGen = (organizationId: string): number => {
    const next = (enabledAppsGenByOrg.get(organizationId) ?? 0) + 1;
    enabledAppsGenByOrg.set(organizationId, next);
    return next;
  };

  const invalidateEnabledApps = (organizationId?: string) => {
    if (organizationId === undefined) {
      for (const orgId of new Set([
        ...enabledAppsByOrg.keys(),
        ...enabledAppsInFlight.keys(),
        ...enabledAppsGenByOrg.keys(),
      ])) {
        bumpEnabledAppsGen(orgId);
      }
      enabledAppsByOrg.clear();
      enabledAppsInFlight.clear();
      return;
    }
    bumpEnabledAppsGen(organizationId);
    enabledAppsByOrg.delete(organizationId);
    enabledAppsInFlight.delete(organizationId);
  };

  const fetchEnabledApps = (
    organizationId: string,
    gen: number,
  ): Promise<Set<string>> => {
    let refresh!: Promise<Set<string>>;
    refresh = listEnabledAppIds(connection.db, organizationId)
      .then((ids): Set<string> | Promise<Set<string>> => {
        const set = new Set<string>(ids);
        if ((enabledAppsGenByOrg.get(organizationId) ?? 0) === gen) {
          enabledAppsByOrg.set(organizationId, set);
          return set;
        }
        const cached = enabledAppsByOrg.get(organizationId);
        if (cached) return cached;
        const newer = enabledAppsInFlight.get(organizationId);
        if (newer && newer !== refresh) return newer;
        return set;
      })
      .finally(() => {
        if (enabledAppsInFlight.get(organizationId) === refresh) {
          enabledAppsInFlight.delete(organizationId);
        }
      });
    enabledAppsInFlight.set(organizationId, refresh);
    return refresh;
  };

  const refreshEnabledApps = (organizationId: string): Promise<Set<string>> => {
    const gen = bumpEnabledAppsGen(organizationId);
    enabledAppsByOrg.delete(organizationId);
    return fetchEnabledApps(organizationId, gen);
  };

  const getEnabledApps = async (
    organizationId: string,
    forceRefresh = false,
  ): Promise<Set<string>> => {
    if (forceRefresh) {
      return refreshEnabledApps(organizationId);
    }
    const cached = enabledAppsByOrg.get(organizationId);
    if (cached) return cached;
    const inFlight = enabledAppsInFlight.get(organizationId);
    if (inFlight) return inFlight;
    return fetchEnabledApps(
      organizationId,
      enabledAppsGenByOrg.get(organizationId) ?? 0,
    );
  };
  const isPluginEnabledCached = async (
    organizationId: string,
    plugin: string,
  ): Promise<boolean> => {
    const appId = appIdForPlugin(plugin);
    if (!appId) return true;
    const enabled = await getEnabledApps(organizationId);
    return enabled.has(appId);
  };

  let dispatchMutationWakes: (event: CommittedMutationEvent) => void = () => {};
  const runtime = new ActionRuntime(connection.db, actions, bus, ports, {
    onMutationCommitted: async (event) => {
      try {
        dispatchMutationWakes(event);
      } catch {
        // Best effort: never block invalidation hints or action return.
      }
      await liveEvents.publish(hintsFromCommittedMutation(event));
    },
  });
  const schedules = new ScheduledJobRegistry(plugins);
  const workersRegistry = new WorkerLoopRegistry(plugins);
  const prompts = new AgentPromptRegistry(plugins);
  for (const plugin of contributions) {
    plugins.register(plugin.manifest);
    plugin.install({
      actions,
      configurations,
      attributes,
      // Deliveries to this plugin's subscribers are recorded under its name.
      bus: bus.forSubscriber(plugin.manifest.name),
      execute: runtime.execute.bind(runtime),
      ports,
      schedules,
      workers: workersRegistry,
      prompts,
    });
  }
  let jobTimer: NodeJS.Timeout | undefined;
  let jobRun: Promise<unknown> | undefined;
  let jobModeActive = false;
  let jobOrgId: string | undefined;
  interface EventJobEntry {
    readonly job: ScheduledJob;
    timer: NodeJS.Timeout | undefined;
    inFlight: Promise<void> | undefined;
    pendingTrigger: "eval" | "run" | undefined;
    lastRunAt: Date | undefined;
    lastRunAtGen: number;
  }
  const eventJobs = new Map<string, EventJobEntry>();
  const jobInFlight = new Set<Promise<unknown>>();

  const clearJobTimer = (entry: EventJobEntry) => {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  };

  const armJobTimer = (
    entry: EventJobEntry,
    delayMs: number,
    trigger: "eval" | "timer",
  ) => {
    clearJobTimer(entry);
    if (!jobModeActive) return;
    entry.timer = scheduleUnrefTimeout(() => {
      entry.timer = undefined;
      if (!jobModeActive) return;
      triggerJob(entry, trigger);
    }, delayMs);
  };

  const triggerJob = (
    entry: EventJobEntry,
    initialTrigger: "boot" | "timer" | "eval" | "run",
  ) => {
    if (!jobModeActive || !jobOrgId) return;
    const organizationId = jobOrgId;
    if (entry.inFlight) {
      if (initialTrigger === "run" || initialTrigger === "timer") {
        entry.pendingTrigger = "run";
      } else if (!entry.pendingTrigger) {
        entry.pendingTrigger = "eval";
      }
      return;
    }
    clearJobTimer(entry);
    const run = withoutActiveWorkerContext(() =>
      (async () => {
      let nextTrigger: "boot" | "timer" | "eval" | "run" | null = initialTrigger;
      while (nextTrigger && jobModeActive && jobOrgId === organizationId) {
        const currentTrigger = nextTrigger;
        nextTrigger = null;
        entry.pendingTrigger = undefined;

        const enabled = await isPluginEnabledCached(
          organizationId,
          entry.job.plugin,
        );
        if (!enabled) {
          clearJobTimer(entry);
          break;
        }

        let runErrored = false;
        let ranAction = false;
        const shouldRunAction =
          currentTrigger === "boot" ||
          currentTrigger === "timer" ||
          currentTrigger === "run";

        if (shouldRunAction) {
          const runStartedAt = new Date();
          const runAtGen = entry.lastRunAtGen;
          const idempotencyKey =
            currentTrigger === "boot"
              ? `schedule:${entry.job.action}:${Math.floor(runStartedAt.getTime() / entry.job.intervalMs)}`
              : `wake:${entry.job.action}:${randomUUID()}`;
          try {
            await activeScheduledJobStorage.run(entry.job.action, () =>
              runtime.execute(
                entry.job.action,
                {},
                {
                  organizationId,
                  actor: {
                    kind: "service",
                    id: `schedule:${entry.job.action}`,
                  },
                  permissions: [...entry.job.permissions],
                },
                idempotencyKey,
              ),
            );
            if (entry.lastRunAtGen === runAtGen) {
              entry.lastRunAt = runStartedAt;
            }
            ranAction = true;
          } catch (error) {
            runErrored = true;
            console.error(
              `Scheduled job ${entry.job.action} failed; will retry`,
              error instanceof Error ? error.message : "unknown error",
            );
          }
        }

        if (!jobModeActive || jobOrgId !== organizationId) break;

        if (entry.pendingTrigger) {
          nextTrigger = entry.pendingTrigger;
          continue;
        }

        if (entry.job.nextWakeAt) {
          if (runErrored) {
            armJobTimer(
              entry,
              clampDelayMs(Date.now() + entry.job.intervalMs),
              "timer",
            );
            break;
          }
          let wakeAt: Date | null = null;
          try {
            wakeAt = await entry.job.nextWakeAt({
              db: connection.db,
              organizationId,
              ...(entry.lastRunAt ? { lastRunAt: entry.lastRunAt } : {}),
            });
          } catch (error) {
            console.error(
              `Scheduled job ${entry.job.action} nextWakeAt failed; will retry`,
              error instanceof Error ? error.message : "unknown error",
            );
            armJobTimer(
              entry,
              clampDelayMs(Date.now() + entry.job.intervalMs),
              "timer",
            );
            break;
          }

          if (!jobModeActive || jobOrgId !== organizationId) break;
          if (entry.pendingTrigger) {
            nextTrigger = entry.pendingTrigger;
            continue;
          }
          if (!wakeAt) {
            clearJobTimer(entry);
            break;
          }
          const targetMs = wakeAt.getTime();
          const nowMs = Date.now();
          if (targetMs <= nowMs) {
            if (ranAction) {
              armJobTimer(
                entry,
                clampDelayMs(nowMs + entry.job.intervalMs),
                "timer",
              );
              break;
            }
            nextTrigger = "run";
            continue;
          }
          armJobTimer(entry, clampDelayMs(targetMs, nowMs), "eval");
          break;
        } else {
          armJobTimer(
            entry,
            clampDelayMs(Date.now() + entry.job.intervalMs),
            "timer",
          );
          break;
        }
      }
      })(),
    ).finally(() => {
      if (entry.inFlight === run) {
        entry.inFlight = undefined;
      }
      jobInFlight.delete(run);
    });
    entry.inFlight = run;
    jobInFlight.add(run);
  };

  const jobs = {
    list: () => schedules.list(),
    /** Run every job whose interval changed since `last` for one workspace. */
    runDue: (
      organizationId: string,
      now = new Date(),
      last?: Map<string, number>,
    ) => runScheduledJobs(runtime, schedules.list(), organizationId, now, last),
    /**
     * Start scheduled jobs in `"poll"` (15s interval, default for standalone
     * `pnpm worker`) or `"event-driven"` (embedded mode, zero idle queries).
     * Idempotent.
     */
    start(organizationId: string, options: { mode?: OutboxMode } = {}) {
      if (jobTimer || jobModeActive || !schedules.list().length) return;
      const mode = options.mode ?? "poll";
      if (mode === "poll") {
        const last = new Map<string, number>();
        const tick = () => {
          jobRun = jobs
            .runDue(organizationId, new Date(), last)
            .catch(() => console.error("Scheduled jobs failed; will retry"))
            .finally(() => {
              if (jobTimer) jobTimer = scheduleUnrefTimeout(tick, 15_000);
            });
        };
        jobTimer = scheduleUnrefTimeout(tick, 0);
        return;
      }

      jobModeActive = true;
      jobOrgId = organizationId;
      eventJobs.clear();
      for (const job of schedules.list()) {
        const entry: EventJobEntry = {
          job,
          timer: undefined,
          inFlight: undefined,
          pendingTrigger: undefined,
          lastRunAt: undefined,
          lastRunAtGen: 0,
        };
        eventJobs.set(job.action, entry);
        triggerJob(entry, "boot");
      }
    },
    async stop() {
      if (jobTimer) clearTimeout(jobTimer);
      jobTimer = undefined;
      jobModeActive = false;
      jobOrgId = undefined;
      for (const entry of eventJobs.values()) {
        clearJobTimer(entry);
        entry.pendingTrigger = undefined;
      }
      eventJobs.clear();
      await Promise.allSettled([
        ...(jobRun ? [jobRun] : []),
        ...jobInFlight,
      ]);
      invalidateEnabledApps();
    },
  };

  let workerStopController: AbortController | undefined;
  let workerModeActive = false;
  let workerOrgId: string | undefined;
  const workerTimers = new Set<NodeJS.Timeout>();
  const workerInFlight = new Set<Promise<unknown>>();
  let unsubscribeEmailClaimWake: (() => void) | undefined;
  interface EventLoopEntry {
    readonly loop: RegisteredWorkerLoop;
    timer: NodeJS.Timeout | undefined;
    timerTargetMs: number | undefined;
    inFlight: Promise<void> | undefined;
    wakeRequested: boolean;
    lastWarning: string | null;
    consecutiveEmptyImmediateWakes: number;
  }
  const eventLoops = new Map<string, EventLoopEntry>();

  const clearLoopTimer = (entry: EventLoopEntry) => {
    if (entry.timer) {
      clearTimeout(entry.timer);
      workerTimers.delete(entry.timer);
      entry.timer = undefined;
      entry.timerTargetMs = undefined;
    }
  };

  const armLoopTimer = (
    entry: EventLoopEntry,
    controller: AbortController,
    delayMs: number,
    targetMs?: number,
  ) => {
    clearLoopTimer(entry);
    if (controller.signal.aborted || workerStopController !== controller) {
      return;
    }
    let timer!: NodeJS.Timeout;
    timer = scheduleUnrefTimeout(() => {
      workerTimers.delete(timer);
      if (entry.timer === timer) {
        entry.timer = undefined;
        entry.timerTargetMs = undefined;
      }
      if (controller.signal.aborted || workerStopController !== controller) {
        return;
      }
      triggerLoop(entry, controller);
    }, delayMs);
    entry.timer = timer;
    entry.timerTargetMs = targetMs ?? Date.now() + delayMs;
    workerTimers.add(timer);
  };

  const triggerLoop = (entry: EventLoopEntry, controller: AbortController) => {
    if (
      !workerModeActive ||
      !workerOrgId ||
      controller.signal.aborted ||
      workerStopController !== controller
    ) {
      return;
    }
    const organizationId = workerOrgId;
    if (entry.inFlight) {
      entry.wakeRequested = true;
      return;
    }
    clearLoopTimer(entry);
    const run = withoutActiveWorkerContext(() =>
      (async () => {
      for (;;) {
        if (
          !workerModeActive ||
          workerOrgId !== organizationId ||
          controller.signal.aborted ||
          workerStopController !== controller
        ) {
          break;
        }
        entry.wakeRequested = false;

        let enabled: boolean;
        try {
          enabled = await isPluginEnabledCached(
            organizationId,
            entry.loop.plugin,
          );
        } catch (error) {
          console.error(
            `Worker loop ${entry.loop.plugin}:${entry.loop.id} enablement check failed; will retry`,
            error instanceof Error ? error.message : "unknown error",
          );
          armLoopTimer(
            entry,
            controller,
            clampDelayMs(Date.now() + entry.loop.idleIntervalMs),
          );
          break;
        }
        if (!enabled) {
          entry.lastWarning = null;
          entry.consecutiveEmptyImmediateWakes = 0;
          if (entry.wakeRequested) continue;
          break;
        }

        const readiness = entry.loop.readiness
          ? entry.loop.readiness({ ports })
          : ({ ready: true } as const);
        if (!readiness.ready) {
          if (entry.lastWarning !== readiness.reason) {
            entry.lastWarning = readiness.reason;
            console.warn(
              `Worker loop ${entry.loop.plugin}:${entry.loop.id} skipped: ${readiness.reason}`,
            );
          }
          entry.consecutiveEmptyImmediateWakes = 0;
          if (entry.wakeRequested) continue;
          break;
        }
        if (entry.loop.requiresSendBarrierClear) {
          let barrierBlocked = true;
          try {
            barrierBlocked = await isSendBarrierBlocked(
              connection.db,
              organizationId,
            );
          } catch (error) {
            console.error(
              `Worker loop ${entry.loop.plugin}:${entry.loop.id} send barrier check failed; will retry`,
              error instanceof Error ? error.message : "unknown error",
            );
            armLoopTimer(
              entry,
              controller,
              clampDelayMs(Date.now() + entry.loop.idleIntervalMs),
            );
            break;
          }
          if (barrierBlocked) {
            const barrierReason =
              "Send barrier active pending suppression reconciliation";
            if (entry.lastWarning !== barrierReason) {
              entry.lastWarning = barrierReason;
              console.warn(
                `Worker loop ${entry.loop.plugin}:${entry.loop.id} paused: ${barrierReason}`,
              );
            }
            entry.consecutiveEmptyImmediateWakes = 0;
            if (entry.wakeRequested) continue;
            break;
          }
        }
        entry.lastWarning = null;

        let anyWorked = false;
        const loopKey = `${entry.loop.plugin}:${entry.loop.id}`;
        try {
          await activeWorkerLoopStorage.run(loopKey, async () => {
            for (;;) {
              if (
                !workerModeActive ||
                workerOrgId !== organizationId ||
                controller.signal.aborted ||
                workerStopController !== controller
              ) {
                break;
              }
              entry.wakeRequested = false;
              const worked = await entry.loop.runOnce({
                db: connection.db,
                runtime,
                ports,
                organizationId,
                signal: controller.signal,
              });
              if (!worked) break;
              anyWorked = true;
            }
          });
        } catch (error) {
          console.error(
            `Worker loop ${entry.loop.plugin}:${entry.loop.id} failed; will retry`,
            error instanceof Error ? error.message : "unknown error",
          );
          armLoopTimer(
            entry,
            controller,
            clampDelayMs(Date.now() + entry.loop.idleIntervalMs),
          );
          break;
        }

        if (
          !workerModeActive ||
          workerOrgId !== organizationId ||
          controller.signal.aborted ||
          workerStopController !== controller
        ) {
          break;
        }
        if (entry.wakeRequested) continue;

        if (!entry.loop.nextWakeAt) {
          entry.consecutiveEmptyImmediateWakes = 0;
          break;
        }

        let wakeAt: Date | null = null;
        try {
          wakeAt = await entry.loop.nextWakeAt({
            db: connection.db,
            organizationId,
            ports,
          });
        } catch (error) {
          console.error(
            `Worker loop ${entry.loop.plugin}:${entry.loop.id} nextWakeAt failed; will retry`,
            error instanceof Error ? error.message : "unknown error",
          );
          armLoopTimer(
            entry,
            controller,
            clampDelayMs(Date.now() + entry.loop.idleIntervalMs),
          );
          break;
        }

        if (
          !workerModeActive ||
          workerOrgId !== organizationId ||
          controller.signal.aborted ||
          workerStopController !== controller
        ) {
          break;
        }
        if (entry.wakeRequested) continue;

        if (!wakeAt) {
          entry.consecutiveEmptyImmediateWakes = 0;
          break;
        }

        const targetMs = wakeAt.getTime();
        const nowMs = Date.now();
        if (targetMs <= nowMs) {
          if (anyWorked) {
            entry.consecutiveEmptyImmediateWakes = 0;
            armLoopTimer(entry, controller, 0);
          } else {
            entry.consecutiveEmptyImmediateWakes += 1;
            if (entry.consecutiveEmptyImmediateWakes === 1) {
              armLoopTimer(entry, controller, 1);
            } else {
              armLoopTimer(
                entry,
                controller,
                clampDelayMs(nowMs + entry.loop.idleIntervalMs),
              );
            }
          }
          break;
        }

        entry.consecutiveEmptyImmediateWakes = 0;
        armLoopTimer(entry, controller, clampDelayMs(targetMs, nowMs));
        break;
      }
      })(),
    ).finally(() => {
      if (entry.inFlight === run) {
        entry.inFlight = undefined;
      }
      workerInFlight.delete(run);
    });
    entry.inFlight = run;
    workerInFlight.add(run);
  };

  dispatchMutationWakes = (event: CommittedMutationEvent) => {
    const actionNames = collectWakeActionNames(event);
    const appCatalogMutated = actionNames.some((name) =>
      name.startsWith("workspace.app."),
    );

    if (appCatalogMutated) {
      const prevEnabled = enabledAppsByOrg.get(event.organizationId);
      const targetAppId = (event.input as { appId?: unknown } | null)?.appId;
      invalidateEnabledApps(event.organizationId);

      void refreshEnabledApps(event.organizationId)
        .then((nextEnabled) =>
          withoutActiveWorkerContext(() => {
            if (jobModeActive && jobOrgId === event.organizationId) {
              for (const entry of eventJobs.values()) {
                const appId = appIdForPlugin(entry.job.plugin);
                if (!appId) continue;
                const isNowEnabled = nextEnabled.has(appId);
                const wasEnabled = prevEnabled ? prevEnabled.has(appId) : false;
                if (!isNowEnabled) {
                  clearJobTimer(entry);
                } else if (
                  !wasEnabled ||
                  (event.action === "workspace.app.configure" &&
                    targetAppId === appId)
                ) {
                  triggerJob(entry, entry.job.nextWakeAt ? "eval" : "boot");
                }
              }
            }
            if (
              workerModeActive &&
              workerOrgId === event.organizationId &&
              workerStopController &&
              !workerStopController.signal.aborted
            ) {
              for (const entry of eventLoops.values()) {
                const appId = appIdForPlugin(entry.loop.plugin);
                if (!appId) continue;
                const isNowEnabled = nextEnabled.has(appId);
                const wasEnabled = prevEnabled ? prevEnabled.has(appId) : false;
                if (!isNowEnabled) {
                  clearLoopTimer(entry);
                } else if (
                  !wasEnabled ||
                  (event.action === "workspace.app.configure" &&
                    targetAppId === appId)
                ) {
                  triggerLoop(entry, workerStopController);
                }
              }
            }
          }),
        )
        .catch(() => {});
    }

    const activeLoopKey = activeWorkerLoopStorage.getStore();
    const wakeSpecificLoop = (key: string) => {
      if (
        !workerModeActive ||
        workerOrgId !== event.organizationId ||
        !workerStopController ||
        workerStopController.signal.aborted ||
        key === activeLoopKey
      ) {
        return;
      }
      const entry = eventLoops.get(key);
      if (entry) triggerLoop(entry, workerStopController);
    };

    const routedActionNames: string[] = [];
    for (const actionName of actionNames) {
      if (actionName === "billing.paymentLink.finish") {
        if ((event.result as { emailQueued?: unknown } | null)?.emailQueued === true) {
          wakeSpecificLoop("billing:email-deliveries");
        }
        continue;
      }
      if (WORKER_STEP_ACTIONS.has(actionName)) {
        continue;
      }
      if (
        actionName === "agents.worker.tickHeartbeats" ||
        actionName === "agents.worker.enqueueFromEvent"
      ) {
        const enqueued = (event.result as { enqueued?: unknown } | null)
          ?.enqueued;
        if (typeof enqueued === "number" && enqueued > 0) {
          wakeSpecificLoop("agents:agent-runs");
        }
        continue;
      }
      if (actionName === "remote-plugins.app.worker.enqueueEvent") {
        const enqueued = (event.result as { enqueued?: unknown } | null)
          ?.enqueued;
        if (typeof enqueued === "number" && enqueued > 0) {
          wakeSpecificLoop("remote-plugins:external-app-webhooks");
        }
        continue;
      }
      if (actionName === "workspace.notificationDelivery.enqueue") {
        wakeSpecificLoop("workspace:notification-delivery");
        continue;
      }
      if (actionName === "inbox.gmail.notifyPush") {
        const triggered = (event.result as { triggered?: unknown } | null)
          ?.triggered;
        if (typeof triggered === "number" && triggered > 0) {
          wakeSpecificLoop("inbox:mailbox-sync");
        }
        continue;
      }
      if (actionName === "workspace.suppression.reconcile") {
        for (const entry of eventLoops.values()) {
          if (entry.loop.requiresSendBarrierClear) {
            wakeSpecificLoop(`${entry.loop.plugin}:${entry.loop.id}`);
          }
        }
        continue;
      }
      if (
        event.action === "agents.run.trigger" &&
        actionName === "agents.run.trigger" &&
        (event.result as { executionTarget?: unknown } | null)?.executionTarget ===
          "paired_desktop"
      ) {
        continue;
      }
      routedActionNames.push(actionName);
    }

    if (!routedActionNames.length) return;

    const prefixes = new Set(
      routedActionNames.map((name) => name.split(".")[0] ?? "").filter(Boolean),
    );

    const activeJobAction = activeScheduledJobStorage.getStore();
    if (jobModeActive && jobOrgId === event.organizationId) {
      for (const entry of eventJobs.values()) {
        if (entry.job.action === activeJobAction) continue;
        if (!prefixes.has(entry.job.plugin)) continue;
        if (entry.job.plugin === "calendar") {
          entry.lastRunAtGen += 1;
          entry.lastRunAt = undefined;
        }
        if (entry.job.nextWakeAt) {
          triggerJob(entry, "eval");
        }
      }
    }

    if (
      workerModeActive &&
      workerOrgId === event.organizationId &&
      workerStopController &&
      !workerStopController.signal.aborted
    ) {
      for (const entry of eventLoops.values()) {
        const loopKey = `${entry.loop.plugin}:${entry.loop.id}`;
        if (loopKey === activeLoopKey) continue;
        const matches =
          prefixes.has(entry.loop.plugin) ||
          routedActionNames.some((name) => entry.loop.wakeActions?.includes(name));
        if (matches) {
          triggerLoop(entry, workerStopController);
        }
      }
    }
  };

  const workers = {
    list: () => workersRegistry.list(),
    inspect: (organizationId?: string) =>
      inspectWorkerLoops(
        connection.db,
        workersRegistry.list(),
        ports,
        organizationId,
      ),
    runOnce: (organizationId: string, signal?: AbortSignal) =>
      runWorkerLoopsOnce(
        {
          db: connection.db,
          runtime,
          ports,
          organizationId,
          signal: signal ?? new AbortController().signal,
        },
        workersRegistry.list(),
      ),
    start(
      organizationId: string,
      options: { signal?: AbortSignal; mode?: OutboxMode } = {},
    ) {
      if (workerStopController || !workersRegistry.list().length) return;
      const mode = options.mode ?? "poll";
      const controller = new AbortController();
      workerStopController = controller;
      const onExternalAbort = () => controller.abort();
      if (options.signal) {
        if (options.signal.aborted) {
          controller.abort();
          workerStopController = undefined;
          return;
        }
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
      controller.signal.addEventListener(
        "abort",
        () => options.signal?.removeEventListener("abort", onExternalAbort),
        { once: true },
      );

      if (mode === "poll") {
        for (const loop of workersRegistry.list()) {
          let timer: NodeJS.Timeout | undefined;
          let lastWarning: string | null = null;
          const scheduleNext = (delayMs: number) => {
            if (controller.signal.aborted || workerStopController !== controller) {
              return;
            }
            timer = scheduleUnrefTimeout(tick, delayMs);
            workerTimers.add(timer);
          };
          const tick = () => {
            if (timer) {
              workerTimers.delete(timer);
              timer = undefined;
            }
            if (controller.signal.aborted || workerStopController !== controller) {
              return;
            }
            let nextDelay = loop.idleIntervalMs;
            const run = (async () => {
              const enabled = await isAppEnabled(
                connection.db,
                organizationId,
                loop.plugin,
              );
              if (!enabled) {
                lastWarning = null;
                return;
              }
              const readiness = loop.readiness
                ? loop.readiness({ ports })
                : ({ ready: true } as const);
              if (!readiness.ready) {
                if (lastWarning !== readiness.reason) {
                  lastWarning = readiness.reason;
                  console.warn(
                    `Worker loop ${loop.plugin}:${loop.id} skipped: ${readiness.reason}`,
                  );
                }
                return;
              }
              if (
                loop.requiresSendBarrierClear &&
                (await isSendBarrierBlocked(connection.db, organizationId))
              ) {
                const barrierReason =
                  "Send barrier active pending suppression reconciliation";
                if (lastWarning !== barrierReason) {
                  lastWarning = barrierReason;
                  console.warn(
                    `Worker loop ${loop.plugin}:${loop.id} paused: ${barrierReason}`,
                  );
                }
                return;
              }
              lastWarning = null;
              const worked = await loop.runOnce({
                db: connection.db,
                runtime,
                ports,
                organizationId,
                signal: controller.signal,
              });
              nextDelay = worked ? loop.busyIntervalMs : loop.idleIntervalMs;
            })()
              .catch((error) => {
                console.error(
                  `Worker loop ${loop.plugin}:${loop.id} failed; will retry`,
                  error instanceof Error ? error.message : "unknown error",
                );
              })
              .finally(() => {
                workerInFlight.delete(run);
                scheduleNext(nextDelay);
              });
            workerInFlight.add(run);
          };
          scheduleNext(0);
        }
        return;
      }

      workerModeActive = true;
      workerOrgId = organizationId;
      eventLoops.clear();
      unsubscribeEmailClaimWake?.();
      unsubscribeEmailClaimWake = subscribeEmailDispatchClaims(
        ({ organizationId: claimOrgId, leaseExpiresAt }) => {
          if (
            !workerModeActive ||
            workerOrgId !== claimOrgId ||
            controller.signal.aborted ||
            workerStopController !== controller
          ) {
            return;
          }
          const reconcileEntry = eventLoops.get("workspace:email-reconcile");
          if (!reconcileEntry) return;
          const targetMs = leaseExpiresAt.getTime() + 5;
          if (reconcileEntry.inFlight) {
            reconcileEntry.wakeRequested = true;
            return;
          }
          if (
            !reconcileEntry.timer ||
            reconcileEntry.timerTargetMs === undefined ||
            targetMs < reconcileEntry.timerTargetMs
          ) {
            armLoopTimer(
              reconcileEntry,
              controller,
              clampDelayMs(targetMs, Date.now()),
              targetMs,
            );
          }
        },
      );
      for (const loop of workersRegistry.list()) {
        const entry: EventLoopEntry = {
          loop,
          timer: undefined,
          timerTargetMs: undefined,
          inFlight: undefined,
          wakeRequested: false,
          lastWarning: null,
          consecutiveEmptyImmediateWakes: 0,
        };
        eventLoops.set(`${loop.plugin}:${loop.id}`, entry);
        triggerLoop(entry, controller);
      }
    },
    async stop() {
      unsubscribeEmailClaimWake?.();
      unsubscribeEmailClaimWake = undefined;
      const controller = workerStopController;
      workerStopController = undefined;
      workerModeActive = false;
      workerOrgId = undefined;
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
      for (const timer of workerTimers) {
        clearTimeout(timer);
      }
      workerTimers.clear();
      for (const entry of eventLoops.values()) {
        entry.timer = undefined;
        entry.timerTargetMs = undefined;
        entry.wakeRequested = false;
      }
      eventLoops.clear();
      await Promise.allSettled([...workerInFlight]);
      invalidateEnabledApps();
    },
    wakeRequiresSendBarrierClear(organizationId: string) {
      if (
        !workerModeActive ||
        workerOrgId !== organizationId ||
        !workerStopController ||
        workerStopController.signal.aborted
      ) {
        return;
      }
      const activeLoopKey = activeWorkerLoopStorage.getStore();
      for (const entry of eventLoops.values()) {
        if (!entry.loop.requiresSendBarrierClear) continue;
        const key = `${entry.loop.plugin}:${entry.loop.id}`;
        if (key === activeLoopKey) continue;
        triggerLoop(entry, workerStopController);
      }
    },
  };
  return {
    db: connection.db,
    configurations,
    ports,
    actions,
    attributes,
    runtime,
    events: bus,
    liveEvents,
    jobs,
    workers,
    prompts,
    async close() {
      try {
        await liveEvents.close();
        await workers.stop();
        await jobs.stop();
        await bus.stop();
      } finally {
        await connection.close();
      }
    },
    migrate(options?: { migrationsDir?: string }) {
      return withMigrationsDir(options?.migrationsDir, async () => {
        // Preserve legacy migrate callbacks. The guarded installation command
        // requires metadata for every callback before reaching this method.
        const planned = migrationPlan(contributions, { allowOpaque: true });
        const applied = await readAppliedMigrations(connection.db);
        for (const [table, entries] of Object.entries(applied)) {
          const target = planned[table];
          // Disabled plugins retain journals and data; no migrations are run for them.
          if (!target) continue;
          if (
            entries.some(
              (entry, i) =>
                entry.hash !== target[i]?.hash ||
                entry.timestamp !== target[i]?.timestamp,
            )
          )
            throw new Error(`Migration history mismatch for ${table}`);
        }
        const configurationMigrations = await configurations.plan(
          connection.db,
          contributions.map((p) => p.manifest.name),
        );
        await migrateCore(connection.db);
        for (const plugin of contributions) await plugin.migrate?.(connection.db);
        await connection.db.transaction(async (tx) => {
          for (const change of configurationMigrations) {
            const receiptKey = `configuration-migration:${change.key}:${change.expectedRevision}:${change.schemaVersion}`;
            await migrateConfiguration(
              {
                tx,
                organizationId: change.organizationId,
                actor: { kind: "service", id: "installation.migrate" },
                permissions: [],
                receiptKey,
              },
              bus,
              change,
            );
          }
        });
        try {
          bus.notify?.();
        } catch {
          // Best effort: never fail migrate() if outbox wake errors.
        }
      });
    },
  };
}

export type Platform = ReturnType<typeof createPlatform>;
