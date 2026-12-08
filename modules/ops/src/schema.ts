import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Actor } from "@owneverything/contracts";
import type { z } from "zod";

/** Named inbound endpoints. Secrets live in host configuration, never here. */
export const sources = pgTable(
  "ops_sources",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    key: text("key").notNull(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    autoTicket: boolean("auto_ticket").notNull().default(false),
    ticketSeverity: text("ticket_severity").notNull().default("critical"),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("ops_source_key_idx").on(t.organizationId, t.key),
  ],
);

export const alerts = pgTable(
  "ops_alerts",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    sourceId: uuid("source_id").notNull(),
    fingerprint: text("fingerprint").notNull(),
    name: text("name").notNull(),
    severity: text("severity").notNull(),
    status: text("status").notNull(),
    title: text("title").notNull(),
    summary: text("summary").notNull(),
    labels: jsonb("labels").$type<Record<string, string>>().notNull(),
    service: text("service"),
    release: text("release"),
    environment: text("environment"),
    url: text("url"),
    firstSeenAt: text("first_seen_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    observedAt: text("observed_at").notNull(),
    resolvedAt: text("resolved_at"),
    deliveryCount: integer("delivery_count").notNull().default(1),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("ops_alert_fingerprint_idx").on(
      t.organizationId,
      t.sourceId,
      t.fingerprint,
    ),
    foreignKey({
      columns: [t.organizationId, t.sourceId],
      foreignColumns: [sources.organizationId, sources.id],
    }),
    index("ops_alert_recent_idx").on(t.organizationId, t.lastSeenAt, t.id),
    index("ops_alert_status_idx").on(t.organizationId, t.status, t.severity),
  ],
);

/** Support owns tickets; this table records only the reference and who made it. */
export const alertTickets = pgTable(
  "ops_alert_tickets",
  {
    organizationId: text("organization_id").notNull(),
    alertId: uuid("alert_id").notNull(),
    ticketId: uuid("ticket_id").notNull(),
    mode: text("mode").$type<"automatic" | "manual">().notNull(),
    linkedBy: jsonb("linked_by").$type<z.infer<typeof Actor>>().notNull(),
    linkedAt: text("linked_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.alertId, t.ticketId] }),
    foreignKey({
      columns: [t.organizationId, t.alertId],
      foreignColumns: [alerts.organizationId, alerts.id],
    }),
  ],
);
