# 0004. Postgres outbox for events

- **Status:** Accepted
- **Date:** 2026-10-27

## Context

Modules communicate through events (ADR 0002) and plugins subscribe to them
(ADR 0003). The first release is a modular monolith with Postgres as the
default store. Events must be durable, ordered per aggregate, and retried on
failure, and must be written atomically with the business change that caused
them. Some customers will eventually want events delivered to their own
message infrastructure.

## Options considered

1. **In-process event emitter.** Simple, but events are lost on crash and
   cannot be retried.
2. **Postgres outbox table plus a worker.** Events are inserted in the same
   transaction as the business change. A worker delivers them to subscribers
   with retries. No extra infrastructure.
3. **Message broker (Kafka, NATS, RabbitMQ, cloud queues).** Scales further and
   integrates with external systems, but adds an operational dependency a
   lean team should not carry before it is needed.

## Decision

Option 2 behind a small `EventBus` interface in core. Modules and plugins see
only the interface. The Postgres implementation is the only one shipped in the
first release.

Delivery to external brokers is a future plugin that reads the outbox and
forwards events. It is not a replacement for the internal transport.

## Consequences

- Zero additional infrastructure for self-hosters; Postgres is already there.
- Exactly-once delivery is not promised. Subscribers must be idempotent, and
  the plugin documentation must say so.
- Swapping the internal transport later means a second implementation of the
  same interface, not changes to modules.
- The outbox table and worker are core components with their own tests and
  operational documentation (backlog depth, dead-letter handling).
