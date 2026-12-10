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
  withMigrationsDir,
  type ServerPlugin,
  type OutboxOptions,
} from "@owneverything/core";
import {
  LiveEventsBroker,
  hintsFromCommittedMutation,
} from "./live-events.ts";

/**
 * Build the runtime from the customer's explicit, ordered plugin list.
 * The host never chooses plugins itself; the composition root does.
 */
export function createPlatform(
  databaseUrl: string,
  contributions: readonly ServerPlugin[],
  outboxOptions: OutboxOptions = {},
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
  });
  const runtime = new ActionRuntime(connection.db, actions, bus, ports, {
    onMutationCommitted: (event) =>
      liveEvents.publish(hintsFromCommittedMutation(event)),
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
  const jobs = {
    list: () => schedules.list(),
    /** Run every job whose interval changed since `last` for one workspace. */
    runDue: (
      organizationId: string,
      now = new Date(),
      last?: Map<string, number>,
    ) => runScheduledJobs(runtime, schedules.list(), organizationId, now, last),
    /**
     * Check scheduled jobs every 15 seconds beside the outbox poll. Each job
     * still runs at most once per interval per workspace. Idempotent.
     */
    start(organizationId: string) {
      if (jobTimer || !schedules.list().length) return;
      const last = new Map<string, number>();
      const tick = () => {
        jobRun = jobs
          .runDue(organizationId, new Date(), last)
          .catch(() => console.error("Scheduled jobs failed; will retry"))
          .finally(() => {
            if (jobTimer) jobTimer = setTimeout(tick, 15_000).unref();
          });
      };
      jobTimer = setTimeout(tick, 0).unref();
    },
    async stop() {
      if (jobTimer) clearTimeout(jobTimer);
      jobTimer = undefined;
      await jobRun;
    },
  };
  let workerStopController: AbortController | undefined;
  const workerTimers = new Set<NodeJS.Timeout>();
  const workerInFlight = new Set<Promise<unknown>>();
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
    start(organizationId: string, options: { signal?: AbortSignal } = {}) {
      if (workerStopController || !workersRegistry.list().length) return;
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

      for (const loop of workersRegistry.list()) {
        let timer: NodeJS.Timeout | undefined;
        let lastWarning: string | null = null;
        const scheduleNext = (delayMs: number) => {
          if (controller.signal.aborted || workerStopController !== controller) {
            return;
          }
          timer = setTimeout(tick, delayMs).unref();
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
    },
    async stop() {
      const controller = workerStopController;
      workerStopController = undefined;
      if (controller && !controller.signal.aborted) {
        controller.abort();
      }
      for (const timer of workerTimers) {
        clearTimeout(timer);
      }
      workerTimers.clear();
      await Promise.allSettled([...workerInFlight]);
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
      });
    },
  };
}

export type Platform = ReturnType<typeof createPlatform>;
