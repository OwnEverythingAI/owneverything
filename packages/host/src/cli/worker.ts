import { createPlatform } from "../server/platform.ts";
import type { ServerHost } from "../server/host.ts";

/** Standalone unified worker: `pnpm worker [run | once | status | retry <event-id>]`. */
export async function runWorkerCli(
  host: ServerHost,
  args: readonly string[] = process.argv.slice(2),
) {
  const url = process.env["DATABASE_URL"];
  if (!url)
    throw new Error("Set DATABASE_URL to an explicitly selected database");
  const platform = createPlatform(url, host.plugins);
  // Scheduled jobs (ADR 0053) and enabled module worker loops run beside the outbox.
  const organizationId =
    process.env["OWNEVERYTHING_ORGANIZATION_ID"]?.trim() || undefined;
  try {
    const command = args[0] ?? "run";
    if (command === "once")
      console.log(
        JSON.stringify({
          processed: await platform.events.drain(),
          ...(organizationId
            ? {
                jobs: await platform.jobs.runDue(organizationId),
                workers: await platform.workers.runOnce(organizationId),
              }
            : {}),
        }),
      );
    else if (command === "status") {
      const eventsStatus = await platform.events.inspect();
      console.log(
        JSON.stringify(
          {
            ...eventsStatus,
            organizationId: organizationId ?? null,
            embeddedWorker: process.env["OWNEVERYTHING_EMBEDDED_WORKER"] !== "0",
            jobs: platform.jobs.list().map((job) => ({
              plugin: job.plugin,
              action: job.action,
              intervalMs: job.intervalMs,
            })),
            workers: await platform.workers.inspect(organizationId),
          },
          null,
          2,
        ),
      );
    } else if (command === "retry" && args[1]) {
      if (!(await platform.events.retryFailed(args[1])))
        throw new Error("No failed event with that ID");
      console.log("Event queued for retry");
    } else if (command === "run") {
      const stopController = new AbortController();
      await new Promise<void>((resolve) => {
        // Keep the standalone worker alive even when its polling timers are unreferenced.
        const keepAlive = setInterval(() => {}, 60_000);
        const onSignal = () => {
          stopController.abort();
          clearInterval(keepAlive);
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
          resolve();
        };
        process.once("SIGINT", onSignal);
        process.once("SIGTERM", onSignal);
        platform.events.start({ mode: "poll" });
        if (organizationId) {
          platform.jobs.start(organizationId, { mode: "poll" });
          platform.workers.start(organizationId, {
            signal: stopController.signal,
            mode: "poll",
          });
        } else if (
          platform.jobs.list().length ||
          platform.workers.list().length
        ) {
          console.warn(
            "Set OWNEVERYTHING_ORGANIZATION_ID to run scheduled jobs and module worker loops",
          );
        }
      });
    } else
      throw new Error(
        "Usage: pnpm worker [run | once | status | retry <event-id>]",
      );
  } finally {
    await platform.close();
  }
}
