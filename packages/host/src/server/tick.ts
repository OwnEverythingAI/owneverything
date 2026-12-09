import { z } from "zod";
import {
  verifyTimestampedHmac,
  type WorkerLoopRunResult,
} from "@owneverything/core";
import { PayloadTooLargeError, readBoundedBytes } from "./hooks.ts";
import type { Workspace } from "./workspace.ts";

/** A tick carries a few identifiers, never business data. */
export const MAX_TICK_BYTES = 16 * 1024;
/** Shorter than the 15 seconds a scheduler typically waits for the response. */
export const DEFAULT_TICK_BUDGET_MS = 10_000;
/** A hard stop beside the time budget, so a misbehaving loop cannot spin a tick. */
const MAX_TICK_ROUNDS = 100;

const noStore = { "Cache-Control": "no-store" };

/** What a tick needs from the platform: the same three calls as `pnpm worker once`. */
export interface TickPlatform {
  events: { drain(): Promise<number> };
  jobs: { runDue(organizationId: string): Promise<string[]> };
  workers: {
    runOnce(organizationId: string): Promise<readonly WorkerLoopRunResult[]>;
  };
}

export interface TickSummary {
  /** Outbox rows delivered or rescheduled. */
  outbox: { processed: number };
  /** Scheduled job actions that were due. */
  jobs: string[];
  /** The last status of each worker loop, and how many units of work it did. */
  workers: Array<{
    plugin: string;
    id: string;
    status: WorkerLoopRunResult["status"];
    runs: number;
  }>;
  rounds: number;
  /** True when the budget ended the tick while it was still finding work. */
  more: boolean;
  durationMs: number;
}

export interface RunTickOptions {
  budgetMs?: number;
  now?: () => number;
}

const inFlight = new WeakMap<object, Map<string, Promise<TickSummary>>>();

/**
 * Does the work an always-on worker would have done since the last tick
 * (ADR 0063): run due scheduled jobs, then alternate delivering the outbox and
 * running each enabled worker loop until a round finds nothing to do or the
 * budget is spent.
 *
 * Safe to call at any time and from several processes. Outbox rows are claimed
 * with `skip locked`, scheduled jobs carry one retry key per interval, and
 * worker loops lease their own work. A unit of work that has started is never
 * interrupted; the budget only stops the tick from starting another round.
 * Concurrent calls for one workspace in this process share one run.
 */
export function runTick(
  platform: TickPlatform,
  organizationId: string,
  options: RunTickOptions = {},
): Promise<TickSummary> {
  let byWorkspace = inFlight.get(platform);
  if (!byWorkspace) {
    byWorkspace = new Map();
    inFlight.set(platform, byWorkspace);
  }
  const running = byWorkspace.get(organizationId);
  if (running) return running;
  const run = tick(platform, organizationId, options).finally(() =>
    byWorkspace.delete(organizationId),
  );
  byWorkspace.set(organizationId, run);
  return run;
}

async function tick(
  platform: TickPlatform,
  organizationId: string,
  options: RunTickOptions,
): Promise<TickSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + (options.budgetMs ?? DEFAULT_TICK_BUDGET_MS);
  const loops = new Map<string, TickSummary["workers"][number]>();
  let processed = 0;
  let rounds = 0;
  let more = false;

  // Once is enough: each job runs at most once per interval however often it is asked.
  const jobs = await platform.jobs.runDue(organizationId);
  for (;;) {
    rounds += 1;
    // Deliver first, so work that events enqueue is picked up by the loops below.
    const delivered = await platform.events.drain();
    processed += delivered;
    let worked = false;
    for (const result of await platform.workers.runOnce(organizationId)) {
      const key = `${result.plugin}:${result.id}`;
      const ran = result.status === "ran";
      worked ||= ran;
      loops.set(key, {
        plugin: result.plugin,
        id: result.id,
        status: result.status,
        runs: (loops.get(key)?.runs ?? 0) + (ran ? 1 : 0),
      });
    }
    if (!worked && delivered === 0) break;
    if (now() >= deadline || rounds >= MAX_TICK_ROUNDS) {
      more = true;
      break;
    }
  }
  // Events published by the last round's loops leave with this tick, not the next.
  if (more) processed += await platform.events.drain();

  return {
    outbox: { processed },
    jobs: [...jobs],
    workers: [...loops.values()],
    rounds,
    more,
    durationMs: Math.max(0, now() - startedAt),
  };
}

const TickBody = z.looseObject({
  organizationId: z.string().min(1).max(200).optional(),
});

export interface TickHandlerOptions {
  /** Shared secret for the `v1` signature. Defaults to `OWNEVERYTHING_TICK_SECRET`. */
  secret?: string | undefined;
  /** Defaults to `OWNEVERYTHING_TICK_BUDGET_MS`, then ten seconds. */
  budgetMs?: number;
  now?: () => number;
}

function configuredBudget(raw: string | undefined): number | undefined {
  if (!raw || !/^\d{1,7}$/.test(raw.trim())) return undefined;
  const value = Number(raw.trim());
  return value >= 1_000 && value <= 600_000 ? value : undefined;
}

function reply(status: number, body: object, headers: HeadersInit = {}) {
  return Response.json(body, { status, headers: { ...noStore, ...headers } });
}

/**
 * `POST /api/internal/tick` (ADR 0063): the scale-to-zero replacement for a
 * polling worker. An external scheduler signs each request with the shared
 * tick secret:
 *
 * - `X-OwnEverything-Timestamp`: unix seconds, within five minutes of now;
 * - `X-OwnEverything-Signature`: `v1=` + hex HMAC-SHA256 of
 *   `v1:<timestamp>:<raw body>`.
 *
 * The body is optional JSON. When it names an `organizationId`, that must be
 * this installation's workspace. Without a configured secret the endpoint
 * answers 503 and does nothing. The response reports counts and statuses
 * only, never record content or error text.
 */
export async function handleTick(
  request: Request,
  workspace: Workspace,
  options: TickHandlerOptions = {},
): Promise<Response> {
  if (request.method !== "POST")
    return reply(405, { error: "Method not allowed" }, { Allow: "POST" });
  const secret = (
    options.secret ?? process.env["OWNEVERYTHING_TICK_SECRET"]
  )?.trim();
  if (!secret || secret.length < 16)
    return reply(503, { error: "Tick is not configured" });

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBytes(request, MAX_TICK_BYTES);
  } catch (error) {
    return error instanceof PayloadTooLargeError
      ? reply(413, { error: "Payload too large" })
      : reply(400, { error: "Unable to read request" });
  }
  const now = options.now ?? Date.now;
  if (
    !verifyTimestampedHmac({
      scheme: "v1",
      secret,
      timestamp: request.headers.get("x-owneverything-timestamp"),
      signature: request.headers.get("x-owneverything-signature"),
      rawBody,
      nowMs: now(),
    })
  )
    return reply(401, { error: "Invalid tick signature" });
  if (!workspace) return reply(503, { error: "Workspace is not configured" });

  let body: z.infer<typeof TickBody> = {};
  if (rawBody.byteLength > 0) {
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString("utf8"));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }
    const parsed = TickBody.safeParse(json);
    if (!parsed.success) return reply(400, { error: "Invalid tick request" });
    body = parsed.data;
  }
  const organizationId = workspace.config.organizationId;
  // A correctly signed tick for another workspace is a routing mistake upstream.
  if (body.organizationId !== undefined && body.organizationId !== organizationId)
    return reply(403, { error: "Tick is addressed to a different workspace" });

  try {
    const summary = await runTick(workspace.platform, organizationId, {
      budgetMs:
        options.budgetMs ??
        configuredBudget(process.env["OWNEVERYTHING_TICK_BUDGET_MS"]) ??
        DEFAULT_TICK_BUDGET_MS,
      now,
    });
    return reply(200, { ok: true, ...summary });
  } catch {
    // Database errors and their text stay on the server; the scheduler retries later.
    console.error("Tick failed; the next tick will retry");
    return reply(503, { error: "Tick could not complete" });
  }
}
