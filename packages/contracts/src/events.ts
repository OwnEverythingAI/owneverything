import { z } from 'zod';
import { Actor, Id } from './entities.ts';

/**
 * Envelope for every event on the bus. Payload schemas are declared by the
 * publishing module in its manifest and registered with core at startup.
 */
export const EventEnvelope = z.object({
  id: Id,
  type: z.string().regex(/^[a-z0-9_-]+\.[a-z0-9_.-]+$/, 'expected "<module>.<event>"'),
  organizationId: Id,
  occurredAt: z.iso.datetime(),
  actor: Actor,
  /** Aggregate the event belongs to; ordering is guaranteed per aggregate only. */
  aggregateId: Id,
  payload: z.unknown(),
});
export type EventEnvelope<P = unknown> = Omit<z.infer<typeof EventEnvelope>, 'payload'> & {
  payload: P;
};

/** Helper to declare a typed event in a module manifest. */
export function defineEvent<T extends string, S extends z.ZodType>(type: T, payload: S) {
  return { type, payload } as const;
}
export type EventDefinition = ReturnType<typeof defineEvent>;
