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

export interface OutboxOptions {
  /** Rows claimed per poll. */
  batchSize?: number;
  /** Delivery attempts before a row is dead-lettered. */
  maxAttempts?: number;
  /** Backoff schedule in milliseconds, indexed by attempt number. Last value repeats. */
  backoffMs?: readonly number[];
  pollIntervalMs?: number;
  now?: () => Date;
}

const DEFAULTS: Required<OutboxOptions> = {
  batchSize: 50,
  maxAttempts: 8,
  backoffMs: [1_000, 5_000, 30_000, 120_000, 600_000],
  pollIntervalMs: 500,
  now: () => new Date(),
};

/**
 * Production bus (ADR 0004). `publish` inserts into the outbox table inside the
 * caller's transaction. `drain` (or the polling `start`) delivers pending rows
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
  #timer: NodeJS.Timeout | undefined;
  #draining: Promise<number> | undefined;

  constructor(db: Db, options: OutboxOptions = {}) {
    this.#db = db;
    this.#opts = { ...DEFAULTS, ...options };
  }

  forSubscriber(name: string): EventBus {
    return {
      publish: (event, options) => this.publish(event, options),
      subscribe: (type, handler) => this.#subscribe(name, type, handler),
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

  /** Start polling. Idempotent. */
  start(): void {
    if (this.#timer) return;
    const tick = async () => {
      try {
        await this.drain();
      } catch (error) {
        // Keep polling after transient database failures; never leave an unhandled rejection.
        console.error(
          "Outbox poll failed; will retry",
          error instanceof Error ? error.message : "unknown error",
        );
      } finally {
        if (this.#timer)
          this.#timer = setTimeout(tick, this.#opts.pollIntervalMs).unref();
      }
    };
    this.#timer = setTimeout(tick, 0).unref();
  }

  async stop(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#draining;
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
    return rows.length === 1;
  }

  /** Deliver every pending row that is due. Returns the number of rows processed. */
  drain(): Promise<number> {
    if (this.#draining) return this.#draining;
    this.#draining = this.#drainOnce().finally(
      () => (this.#draining = undefined),
    );
    return this.#draining;
  }

  async #drainOnce(): Promise<number> {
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
