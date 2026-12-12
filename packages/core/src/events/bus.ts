import type { EventEnvelope } from '@owneverything/contracts';
import type { DbExecutor } from '../db/index.ts';

/**
 * The only way modules and plugins publish or receive events (ADR 0004).
 * Implementations: InMemoryEventBus (tests, dev) and PostgresOutboxEventBus
 * (production). Delivery is at-least-once; subscribers must be idempotent.
 */
export interface EventBus {
  /**
   * Enqueue an event. Pass the transaction you wrote your business rows in so
   * the event is committed or rolled back with them.
   */
  publish<P>(event: EventEnvelope<P>, options?: PublishOptions): Promise<void>;
  /** Register a handler for an event type. Returns a handle to unsubscribe. */
  subscribe<P = unknown>(type: string, handler: EventHandler<P>): Subscription;
  /**
   * Wake an event-driven bus after an outbox insert commits. Optional so
   * in-memory and test buses need not implement it.
   */
  notify?(): void;
}

export interface PublishOptions {
  tx?: DbExecutor;
}

export type EventHandler<P> = (event: EventEnvelope<P>) => Promise<void>;

export interface Subscription {
  unsubscribe(): void;
}
