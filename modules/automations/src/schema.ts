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

/** One row per automation, revision and event. Retries update the same row. */
export const runs = pgTable(
  "automation_runs",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    automationId: uuid("automation_id").notNull(),
    revisionId: uuid("revision_id").notNull(),
    eventId: text("event_id").notNull(),
    eventType: text("event_type").notNull(),
    action: text("action").notNull(),
    responsibleMemberId: text("responsible_member_id").notNull(),
    outcome: text("outcome").$type<"succeeded" | "failed">().notNull(),
    error: text("error"),
    attempts: integer("attempts").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("automation_runs_event_idx").on(
      t.organizationId,
      t.automationId,
      t.revisionId,
      t.eventId,
    ),
    index("automation_runs_recent_idx").on(t.organizationId, t.updatedAt),
  ],
);
