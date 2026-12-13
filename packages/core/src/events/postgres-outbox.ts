import { and, asc, eq, isNull, isNotNull, lte, sql } from "drizzle-orm";
import {
  appIdForPlugin,
  matchesEventPattern,
  type Actor,
  type EventEnvelope,
} from "@owneverything/contracts";
import type { Db, DbExecutor } from "../db/index.ts";
import { outbox } from "../db/schema.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import type {
  EventBus,
  EventHandler,
  PublishOptions,
  Subscription,
} from "./bus.ts";

export type OutboxMode = "event-driven" | "poll";

export interface OutboxOptions {
  /** Rows claimed per poll. */
  batchSize?: number;
  /** Delivery attempts before a row is dead-lettered. */
  maxAttempts?: number;
  /** Backoff schedule in milliseconds, indexed by attempt number. Last value repeats. */
  backoffMs?: readonly number[];
  pollIntervalMs?: number;
  now?: () => Date;
  /**
   * `"event-driven"` (default for single-process `OWNEVERYTHING_EMBEDDED_WORKER=1`):
   * drains once on boot, triggers an in-memory drain on `publish()` / `notify()` / `retryFailed()`,
   * and schedules at most one one-shot retry timer ONLY when pending undelivered, non-dead-lettered
   * rows have a future `nextAttemptAt`. Issues zero DB queries while idle.
   *
   * `"poll"` (used by standalone multi-process `pnpm worker run`): polls every `pollIntervalMs`.
   */
  mode?: OutboxMode;
  /** Optional max delay clamp for `setTimeout` (default `2_147_483_647` ms, Node 32-bit timer max). */
  maxTimerDelayMs?: number;
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const TX_FALLBACK_DEBOUNCE_MS = 25;

const DEFAULTS: Required<OutboxOptions> = {
  batchSize: 50,
  maxAttempts: 8,
  backoffMs: [1_000, 5_000, 30_000, 120_000, 600_000],
  pollIntervalMs: 500,
  now: () => new Date(),
  mode: "event-driven",
  maxTimerDelayMs: MAX_TIMER_DELAY_MS,
};

/**
 * Production bus (ADR 0004). `publish` inserts into the outbox table inside the
 * caller's transaction. `drain` (or `start`) delivers pending rows
 * to subscribers with retries and dead-lettering.
 *
 * Ordering: events for the same aggregate are delivered in `occurred_at`
 * order. A failing event blocks later events for its aggregate until it is
 * delivered or dead-lettered. Multiple workers may run concurrently; they
 * never process the same row twice thanks to `for update skip locked`.
 */
interface Subscriber {
  readonly name: string;
  readonly handler: EventHandler<unknown>;
}

export class PostgresOutboxEventBus implements EventBus {
  readonly #db: Db;
  readonly #opts: Required<OutboxOptions>;
  readonly #handlers = new Map<string, Set<Subscriber>>();
  readonly #patternHandlers = new Set<{
    pattern: string;
    subscriber: Subscriber;
  }>();
  #started = false;
  #mode: OutboxMode;
  #bootTimer: NodeJS.Timeout | undefined;
  #timer: NodeJS.Timeout | undefined;
  #retryAtMs: number | undefined;
  #txFallbackTimer: NodeJS.Timeout | undefined;
  #notifyScheduled = false;
  #draining: Promise<number> | undefined;
  #cycleRunning: Promise<void> | undefined;
  #drainRequestedWhileDraining = false;
  #pendingRetryCheck = false;
  #sawFailureInLastDrain = false;
  #warnedAntiSpin = false;

  constructor(db: Db, options: OutboxOptions = {}) {
    this.#db = db;
    this.#opts = {
      batchSize: options.batchSize ?? DEFAULTS.batchSize,
      maxAttempts: options.maxAttempts ?? DEFAULTS.maxAttempts,
      backoffMs: options.backoffMs ?? DEFAULTS.backoffMs,
      pollIntervalMs: options.pollIntervalMs ?? DEFAULTS.pollIntervalMs,
      now: options.now ?? DEFAULTS.now,
      mode: options.mode ?? DEFAULTS.mode,
      maxTimerDelayMs: Math.max(
        1,
        options.maxTimerDelayMs ?? DEFAULTS.maxTimerDelayMs,
      ),
    };
    this.#mode = this.#opts.mode;
  }

  forSubscriber(name: string): EventBus {
    return {
      publish: (event, options) => this.publish(event, options),
      subscribe: (type, handler) => this.#subscribe(name, type, handler),
      notify: () => this.notify(),
    };
  }

  async publish<P>(
    event: EventEnvelope<P>,
    options: PublishOptions = {},
  ): Promise<void> {
    const executor: DbExecutor = options.tx ?? this.#db;
    await executor.insert(outbox).values({
      id: event.id,
      organizationId: event.organizationId,
      aggregateId: event.aggregateId,
      type: event.type,
      occurredAt: new Date(event.occurredAt),
      actor: event.actor,
      payload: event.payload ?? null,
      nextAttemptAt: this.#opts.now(),
    });
    if (this.#started && this.#mode === "event-driven") {
      if (options.tx) {
        if (!this.#txFallbackTimer) {
          this.#txFallbackTimer = setTimeout(() => {
            this.#txFallbackTimer = undefined;
            this.notify();
          }, TX_FALLBACK_DEBOUNCE_MS).unref();
        }
      } else {
        this.notify();
      }
    }
  }

  subscribe<P = unknown>(type: string, handler: EventHandler<P>): Subscription {
    return this.#subscribe("unnamed", type, handler);
  }

  #subscribe<P>(
    name: string,
    type: string,
    handler: EventHandler<P>,
  ): Subscription {
    const subscriber = { name, handler: handler as EventHandler<unknown> };
    if (type.includes("*")) {
      const entry = { pattern: type, subscriber };
      this.#patternHandlers.add(entry);
      return { unsubscribe: () => void this.#patternHandlers.delete(entry) };
    }
    const set = this.#handlers.get(type) ?? new Set();
    set.add(subscriber);
    this.#handlers.set(type, set);
    return { unsubscribe: () => void set.delete(subscriber) };
  }

  /** Start delivering events in `"event-driven"` (default) or `"poll"` mode. Idempotent. */
  start(options?: { mode?: OutboxMode }): void {
    if (this.#started) return;
    this.#started = true;
    if (options?.mode !== undefined) {
      this.#mode = options.mode;
    }

    if (this.#mode === "poll") {
      const tick = async () => {
        this.#timer = undefined;
        if (!this.#started || this.#mode !== "poll") return;
        try {
          await this.drain();
        } catch (error) {
          // Keep polling after transient database failures; never leave an unhandled rejection.
          console.error(
            "Outbox poll failed; will retry",
            error instanceof Error ? error.message : "unknown error",
          );
        } finally {
          if (this.#started && this.#mode === "poll") {
            this.#timer = setTimeout(tick, this.#opts.pollIntervalMs).unref();
          }
        }
      };
      this.#timer = setTimeout(tick, 0).unref();
      return;
    }

    this.#pendingRetryCheck = true;
    this.#bootTimer = setTimeout(() => {
      this.#bootTimer = undefined;
      if (!this.#started || this.#mode !== "event-driven") return;
      void this.#runEventDrivenCycle({ checkPendingRetries: true });
    }, 0).unref();
  }

  /** Wake an event-driven bus immediately after an outbox insert commits. No-op when stopped or polling. */
  notify(): void {
    if (!this.#started || this.#mode !== "event-driven") return;
    if (this.#txFallbackTimer) {
      clearTimeout(this.#txFallbackTimer);
      this.#txFallbackTimer = undefined;
    }
    if (this.#cycleRunning) {
      this.#drainRequestedWhileDraining = true;
      return;
    }
    if (this.#notifyScheduled) return;
    this.#notifyScheduled = true;
    queueMicrotask(() => {
      this.#notifyScheduled = false;
      if (!this.#started || this.#mode !== "event-driven") return;
      if (this.#cycleRunning) {
        this.#drainRequestedWhileDraining = true;
        return;
      }
      void this.#runEventDrivenCycle({ checkPendingRetries: false });
    });
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#drainRequestedWhileDraining = false;
    this.#pendingRetryCheck = false;
    this.#notifyScheduled = false;
    this.#warnedAntiSpin = false;
    if (this.#bootTimer) {
      clearTimeout(this.#bootTimer);
      this.#bootTimer = undefined;
    }
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    if (this.#txFallbackTimer) {
      clearTimeout(this.#txFallbackTimer);
      this.#txFallbackTimer = undefined;
    }
    this.#retryAtMs = undefined;
    const pending: Promise<unknown>[] = [];
    if (this.#cycleRunning) pending.push(this.#cycleRunning);
    if (this.#draining) pending.push(this.#draining);
    await Promise.allSettled(pending);
  }

  async dispose(): Promise<void> {
    await this.stop();
  }

  /** Operator diagnostics; not a public HTTP endpoint. */
  async inspect() {
    const [counts] = await this.#db
      .select({
        pending: sql<number>`count(*) filter (where delivered_at is null and dead_lettered_at is null)::int`,
        failed: sql<number>`count(*) filter (where dead_lettered_at is not null)::int`,
      })
      .from(outbox);
    const failures = await this.#db
      .select({
        id: outbox.id,
        type: outbox.type,
        organizationId: outbox.organizationId,
        attempts: outbox.attempts,
        lastError: outbox.lastError,
      })
      .from(outbox)
      .where(isNotNull(outbox.deadLetteredAt))
      .orderBy(asc(outbox.occurredAt))
      .limit(50);
    return { ...counts, failures };
  }

  /** Requeue a failed event after fixing its cause. Subscriber retry keys still apply. */
  async retryFailed(id: string): Promise<boolean> {
    const rows = await this.#db
      .update(outbox)
      .set({
        deadLetteredAt: null,
        attempts: 0,
        lastError: null,
        nextAttemptAt: this.#opts.now(),
      })
      .where(
        and(
          eq(outbox.id, id),
          isNull(outbox.deliveredAt),
          isNotNull(outbox.deadLetteredAt),
        ),
      )
      .returning({ id: outbox.id });
    const retried = rows.length === 1;
    if (retried && this.#started && this.#mode === "event-driven") {
      this.notify();
    }
    return retried;
  }

  /** Deliver every pending row that is due. Returns the number of rows processed. */
  drain(): Promise<number> {
    if (this.#draining) return this.#draining;
    this.#draining = this.#drainOnce()
      .then((processed) => {
        if (processed > 0) {
          this.#warnedAntiSpin = false;
        }
        return processed;
      })
      .finally(() => {
      this.#draining = undefined;
      if (
        this.#started &&
        this.#mode === "event-driven" &&
        !this.#cycleRunning &&
        this.#sawFailureInLastDrain
      ) {
        queueMicrotask(() => {
          if (
            this.#started &&
            this.#mode === "event-driven" &&
            !this.#cycleRunning &&
            this.#sawFailureInLastDrain
          ) {
            void this.#runEventDrivenCycle({ checkPendingRetries: true });
          }
        });
      }
    });
    return this.#draining;
  }

  async #runEventDrivenCycle(options: {
    checkPendingRetries: boolean;
  }): Promise<void> {
    if (this.#cycleRunning) {
      if (options.checkPendingRetries) {
        this.#pendingRetryCheck = true;
      }
      this.#drainRequestedWhileDraining = true;
      return this.#cycleRunning;
    }

    if (this.#bootTimer) {
      clearTimeout(this.#bootTimer);
      this.#bootTimer = undefined;
    }

    let run!: Promise<void>;
    run = (async () => {
      let checkPendingRetries = options.checkPendingRetries;
      let consecutiveZeroDueLoops = 0;
      try {
        if (this.#draining) {
          try {
            await this.#draining;
          } catch {
            // A fresh drain() below will surface or retry any transient failure.
          }
          if (!this.#started || this.#mode !== "event-driven") {
            return;
          }
          if (this.#sawFailureInLastDrain) {
            checkPendingRetries = true;
          }
        }
        while (this.#started && this.#mode === "event-driven") {
          this.#drainRequestedWhileDraining = false;
          let processed = 0;
          let transientError = false;

          try {
            processed = await this.drain();
            if (processed > 0) {
              this.#warnedAntiSpin = false;
            }
          } catch (error) {
            transientError = true;
            console.error(
              "Outbox drain failed; will retry",
              error instanceof Error ? error.message : "unknown error",
            );
          }

          if (!this.#started || this.#mode !== "event-driven") {
            break;
          }

          if (this.#sawFailureInLastDrain || this.#pendingRetryCheck) {
            checkPendingRetries = true;
            this.#pendingRetryCheck = false;
          }

          if (this.#drainRequestedWhileDraining) {
            consecutiveZeroDueLoops = 0;
            continue;
          }

          if (transientError) {
            this.#armRetryTimer(
              this.#opts.now().getTime() + this.#opts.pollIntervalMs,
            );
            break;
          }

          const shouldCheckRetries =
            checkPendingRetries || this.#retryAtMs !== undefined;

          if (!shouldCheckRetries) {
            break;
          }

          let nextAt: Date | null = null;
          try {
            nextAt = await this.#queryEarliestPendingAttempt();
          } catch (error) {
            transientError = true;
            console.error(
              "Outbox retry check failed; will retry",
              error instanceof Error ? error.message : "unknown error",
            );
          }

          if (!this.#started || this.#mode !== "event-driven") {
            break;
          }

          if (this.#drainRequestedWhileDraining) {
            checkPendingRetries = true;
            consecutiveZeroDueLoops = 0;
            continue;
          }

          this.#clearRetryTimer();
          checkPendingRetries = false;

          if (transientError) {
            this.#armRetryTimer(
              this.#opts.now().getTime() + this.#opts.pollIntervalMs,
            );
            break;
          }

          if (!nextAt) {
            break;
          }

          const nowMs = this.#opts.now().getTime();
          const targetMs = nextAt.getTime();
          if (targetMs <= nowMs) {
            if (processed === 0 && consecutiveZeroDueLoops >= 1) {
              const backoffMs = Math.max(25, this.#opts.pollIntervalMs);
              if (!this.#warnedAntiSpin) {
                this.#warnedAntiSpin = true;
                console.warn(
                  `Outbox event-driven cycle saw due rows with 0 processed across ${consecutiveZeroDueLoops + 1} consecutive loops; backing off to ${backoffMs}ms retry timer`,
                );
              }
              this.#armRetryTimer(nowMs + backoffMs);
              break;
            }
            consecutiveZeroDueLoops =
              processed === 0 ? consecutiveZeroDueLoops + 1 : 0;
            checkPendingRetries = true;
            continue;
          }

          consecutiveZeroDueLoops = 0;
          this.#armRetryTimer(targetMs);
          break;
        }
      } finally {
        if (this.#cycleRunning === run) {
          this.#cycleRunning = undefined;
        }
      }
    })();

    this.#cycleRunning = run;
    return run;
  }

  #clearRetryTimer(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#retryAtMs = undefined;
  }

  #armRetryTimer(targetMs: number): void {
    this.#clearRetryTimer();
    const nowMs = this.#opts.now().getTime();
    const delayMs = Math.min(
      this.#opts.maxTimerDelayMs,
      Math.max(1, targetMs - nowMs),
    );
    this.#retryAtMs = targetMs;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#retryAtMs = undefined;
      if (!this.#started || this.#mode !== "event-driven") return;
      void this.#runEventDrivenCycle({ checkPendingRetries: true });
    }, delayMs).unref();
  }

  async #queryEarliestPendingAttempt(): Promise<Date | null> {
    const earlierPending = this.#db
      .select({ one: sql`1` })
      .from(sql`${outbox} as earlier`)
      .where(
        and(
          sql`earlier.aggregate_id = ${outbox.aggregateId}`,
          sql`earlier.organization_id = ${outbox.organizationId}`,
          sql`earlier.delivered_at is null`,
          sql`earlier.dead_lettered_at is null`,
          sql`(earlier.occurred_at, earlier.id) < (${outbox.occurredAt}, ${outbox.id})`,
        ),
      );

    const [row] = await this.#db
      .select({
        nextAt: sql<Date | string | null>`min(${outbox.nextAttemptAt})`,
      })
      .from(outbox)
      .where(
        and(
          isNull(outbox.deliveredAt),
          isNull(outbox.deadLetteredAt),
          sql`not exists ${earlierPending}`,
        ),
      );
    const raw = row?.nextAt;
    if (!raw) return null;
    const parsed = raw instanceof Date ? raw : new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  async #drainOnce(): Promise<number> {
    this.#sawFailureInLastDrain = false;
    let processed = 0;
    for (;;) {
      const n = await this.#processBatch();
      processed += n;
      if (n === 0) return processed;
    }
  }

  async #processBatch(): Promise<number> {
    const now = this.#opts.now();
    // Claim a batch: due, undelivered, not dead-lettered, and with no earlier
    // undelivered event for the same aggregate. Locked for the life of the tx.
    return this.#db.transaction(async (tx) => {
      const earlierPending = tx
        .select({ one: sql`1` })
        .from(sql`${outbox} as earlier`)
        .where(
          and(
            sql`earlier.aggregate_id = ${outbox.aggregateId}`,
            sql`earlier.organization_id = ${outbox.organizationId}`,
            sql`earlier.delivered_at is null`,
            sql`earlier.dead_lettered_at is null`,
            sql`(earlier.occurred_at, earlier.id) < (${outbox.occurredAt}, ${outbox.id})`,
          ),
        );

      const rows = await tx
        .select()
        .from(outbox)
        .where(
          and(
            isNull(outbox.deliveredAt),
            isNull(outbox.deadLetteredAt),
            lte(outbox.nextAttemptAt, now),
            sql`not exists ${earlierPending}`,
          ),
        )
        .orderBy(asc(outbox.occurredAt), asc(outbox.id))
        .limit(this.#opts.batchSize)
        .for("update", { skipLocked: true });

      const enabledAppsByOrg = new Map<string, Set<string>>();
      for (const row of rows) {
        const event: EventEnvelope = {
          id: row.id,
          type: row.type,
          organizationId: row.organizationId,
          aggregateId: row.aggregateId,
          occurredAt: row.occurredAt.toISOString(),
          actor: row.actor as Actor,
          payload: row.payload,
        };
        try {
          const matchingSubscribers: Subscriber[] = [
            ...(this.#handlers.get(row.type) ?? []),
          ];
          for (const entry of this.#patternHandlers) {
            if (matchesEventPattern(entry.pattern, row.type)) {
              matchingSubscribers.push(entry.subscriber);
            }
          }
          for (const subscriber of matchingSubscribers) {
            const appId = appIdForPlugin(subscriber.name);
            if (appId) {
              let enabledSet = enabledAppsByOrg.get(row.organizationId);
              if (!enabledSet) {
                enabledSet = new Set(
                  await listEnabledAppIds(tx, row.organizationId),
                );
                enabledAppsByOrg.set(row.organizationId, enabledSet);
              }
              if (!enabledSet.has(appId)) continue;
            }
            await subscriber.handler(event);
          }
          await tx
            .update(outbox)
            .set({ deliveredAt: this.#opts.now() })
            .where(eq(outbox.id, row.id));
        } catch (err) {
          const attempts = row.attempts + 1;
          const message = err instanceof Error ? err.message : String(err);
          if (attempts >= this.#opts.maxAttempts) {
            await tx
              .update(outbox)
              .set({
                attempts,
                lastError: message,
                deadLetteredAt: this.#opts.now(),
              })
              .where(eq(outbox.id, row.id));
          } else {
            const backoff =
              this.#opts.backoffMs[
                Math.min(attempts - 1, this.#opts.backoffMs.length - 1)
              ] ?? 0;
            this.#sawFailureInLastDrain = true;
            await tx
              .update(outbox)
              .set({
                attempts,
                lastError: message,
                nextAttemptAt: new Date(this.#opts.now().getTime() + backoff),
              })
              .where(eq(outbox.id, row.id));
          }
        }
      }
      return rows.length;
    });
  }
}
