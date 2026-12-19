import {
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Out-of-app alert deliveries (ADR 0063). One row per alert and destination.
 * A row names what the alert is about and where it goes; it never copies the
 * alert's content or holds a credential. The worker claims a row with a
 * lease, calls the `notifications.delivery` adapter outside any transaction
 * and records the outcome. An outcome that cannot be confirmed stays
 * `uncertain` and is never retried.
 */
export const workspaceNotificationDeliveries = pgTable(
  "workspace_notification_deliveries",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    kind: text("kind", {
      enum: ["approval-requested", "approval-veto-window"],
    }).notNull(),
    /** Connection provider the alert is sent through, for example `slack`. */
    provider: text("provider").notNull(),
    /** The workspace-scoped connection whose credential sends it. */
    connectionId: text("connection_id").notNull(),
    subjectId: uuid("subject_id").notNull(),
    subjectVersion: integer("subject_version").notNull(),
    /** The member this destination reaches; null for a shared destination. */
    recipientId: text("recipient_id"),
    /** The destination in the provider's own terms. */
    address: text("address").notNull(),
    status: text("status", {
      enum: ["queued", "sending", "sent", "failed", "uncertain", "cancelled"],
    })
      .notNull()
      .default("queued"),
    version: integer("version").notNull().default(1),
    /** Calls the provider answered with a rate limit; such a call posted nothing. */
    attempts: integer("attempts").notNull().default(0),
    /** A rate-limited delivery waits here until the provider's retry time. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    messageId: text("message_id"),
    conversationId: text("conversation_id"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    // One alert per subject and destination, however often its event is delivered.
    uniqueIndex("workspace_notification_deliveries_destination_idx").on(
      t.organizationId,
      t.kind,
      t.subjectId,
      t.provider,
      t.address,
    ),
    index("workspace_notification_deliveries_status_idx").on(
      t.organizationId,
      t.status,
      t.createdAt,
      t.id,
    ),
  ],
);
