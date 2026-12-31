import { z } from "zod";
import { PersonalAiChannel, UiPluginChannel } from "./entities.ts";
import { RecordReference } from "./records.ts";

/**
 * The audit surface (ADR 0060). Core exposes action receipts, refused or
 * failed mutation attempts and outbox events through `workspace.audit.*`
 * read actions. Every row is identifiers and outcomes only: an action name, an
 * actor, a time, an outcome code, a short retry key hash and the record
 * references an action declared it touched. Receipt input and result bodies,
 * event payloads and error messages are never returned.
 */

export const AuditActorKind = z.enum(["user", "agent", "service"]);
/** The kind of audit row: a committed mutation receipt or a recorded failed attempt. */
export const AuditOutcomeFilter = z.enum(["ok", "failed"]);
/** `ok` for a committed receipt; otherwise the error code of a failed attempt. */
export const AuditOutcome = z.enum([
  "ok",
  "FORBIDDEN",
  "NOT_FOUND",
  "CONFLICT",
  "INVALID_INPUT",
  "ERROR",
]);
export const AuditDelivery = z.enum(["pending", "delivered", "deadLettered"]);

/** An opaque keyset cursor returned as `next`; pass it back as `cursor`. */
export const AuditCursor = z
  .string()
  .max(300)
  .regex(/^[0-9TZ:.\-]{20,40}\|[a-z]:[A-Za-z0-9_.:\-]{1,200}$/, "Invalid audit cursor");

const Window = {
  /** Inclusive lower bound. */
  from: z.iso.datetime().optional(),
  /** Exclusive upper bound. */
  to: z.iso.datetime().optional(),
  actorKind: AuditActorKind.optional(),
  actorId: z.string().min(1).max(200).optional(),
  /** An agent run (ADR 0044). */
  runId: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: AuditCursor.optional(),
};
/** A dotted name prefix such as `support.` or `support.ticket.update`. */
const NamePrefix = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[a-zA-Z0-9.-]+$/, "Use letters, digits, dots and dashes");

export const ListAuditEntries = z.strictObject({
  ...Window,
  actionPrefix: NamePrefix.optional(),
  outcome: AuditOutcomeFilter.optional(),
  /** Receipts whose action declared it touched this record. */
  record: RecordReference.optional(),
});
export const ListAuditEvents = z.strictObject({
  ...Window,
  typePrefix: NamePrefix.optional(),
  delivery: AuditDelivery.optional(),
  aggregateId: z.string().min(1).max(200).optional(),
});
export const RecordActivityInput = z.strictObject({
  record: RecordReference,
  limit: z.number().int().min(1).max(100).default(50),
  cursor: AuditCursor.optional(),
});

export const AuditActor = z.object({
  kind: AuditActorKind,
  id: z.string(),
  /** Current member display name for people; null for agents, services and former members. */
  name: z.string().nullable(),
  runId: z.string().nullable(),
  /** Present when a typed automation acted with this member's permissions (ADR 0043). */
  automationId: z.string().nullable(),
  /** Present when a member acted through a Personal AI Connection (ADR 0062). */
  personalAi: PersonalAiChannel.nullable().optional(),
  /** Present when a member acted through a sandboxed Runtime UI Plugin (ADR 0107). */
  uiPlugin: UiPluginChannel.nullable().optional(),
});

export const AuditEntry = z.object({
  kind: z.literal("action"),
  id: z.string(),
  action: z.string(),
  actor: AuditActor,
  at: z.iso.datetime(),
  outcome: AuditOutcome,
  /** First 12 hex characters of the SHA-256 of the retry key; never the key. */
  retryKeyHash: z.string().nullable(),
  /** Records the action declared it touched. Empty when the action does not record them. */
  records: z.array(RecordReference),
});
export const AuditEvent = z.object({
  kind: z.literal("event"),
  id: z.string(),
  type: z.string(),
  aggregateId: z.string(),
  actor: AuditActor,
  at: z.iso.datetime(),
  delivery: AuditDelivery,
  attempts: z.number().int(),
});
export const AuditEntryPage = z.object({
  rows: z.array(AuditEntry),
  next: AuditCursor.nullable(),
});
export const AuditEventPage = z.object({
  rows: z.array(AuditEvent),
  next: AuditCursor.nullable(),
});
export const RecordActivityPage = z.object({
  rows: z.array(z.discriminatedUnion("kind", [AuditEntry, AuditEvent])),
  next: AuditCursor.nullable(),
});

/** `workspace.audit` configuration (ADR 0015). Null keeps rows forever, the default. */
export const AuditConfiguration = z.strictObject({
  /** Days to keep action receipts and failed attempts; deleting a receipt ends replay protection for its key. */
  receiptRetentionDays: z.number().int().min(30).max(36_500).nullable().default(null),
  /** Days to keep delivered outbox events. Pending and dead-lettered events are never deleted. */
  eventRetentionDays: z.number().int().min(30).max(36_500).nullable().default(null),
});
export const AuditConfigurationState = z.object({
  /** Null until a revision is published. */
  revision: z.number().int().nullable(),
  content: AuditConfiguration,
});
export const PublishAuditConfiguration = z.strictObject({
  content: AuditConfiguration,
  expectedRevision: z.number().int().positive().nullable(),
});

export const ApplyAuditRetention = z.strictObject({
  /** The sweep time; defaults to now. Tests pass a fixed instant. */
  at: z.iso.datetime().optional(),
  /** Rows deleted per table in this run. */
  batchSize: z.number().int().min(1).max(5_000).default(1_000),
});
export const ApplyAuditRetentionResult = z.object({
  receipts: z.number().int(),
  failures: z.number().int(),
  events: z.number().int(),
  /** A table had more rows beyond its window than this batch removed. */
  more: z.boolean(),
});
