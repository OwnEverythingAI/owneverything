import { matchesEventPattern, type EventEnvelope } from '@owneverything/contracts';
import type { EventBus, EventHandler, PublishOptions, Subscription } from './bus.ts';

/** Synchronous, non-durable bus for tests and local development. Not for production. */
export class InMemoryEventBus implements EventBus {
  readonly #handlers = new Map<string, Set<EventHandler<unknown>>>();
  readonly #patternHandlers = new Set<{
    pattern: string;
    handler: EventHandler<unknown>;
  }>();

  async publish<P>(event: EventEnvelope<P>, _options?: PublishOptions): Promise<void> {
    const exact = this.#handlers.get(event.type);
    if (exact) {
      for (const handler of exact) {
        await handler(event as EventEnvelope<unknown>);
      }
    }
    for (const entry of this.#patternHandlers) {
      if (matchesEventPattern(entry.pattern, event.type)) {
        await entry.handler(event as EventEnvelope<unknown>);
      }
    }
  }

  subscribe<P = unknown>(type: string, handler: EventHandler<P>): Subscription {
    if (type.includes('*')) {
      const entry = { pattern: type, handler: handler as EventHandler<unknown> };
      this.#patternHandlers.add(entry);
      return { unsubscribe: () => void this.#patternHandlers.delete(entry) };
    }
    const set = this.#handlers.get(type) ?? new Set();
    set.add(handler as EventHandler<unknown>);
    this.#handlers.set(type, set);
    return { unsubscribe: () => void set.delete(handler as EventHandler<unknown>) };
  }
}
