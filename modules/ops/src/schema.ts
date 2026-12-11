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
import type { Actor, AlertRouteSkip as AlertRouteSkipSchema } from "@owneverything/contracts";
import type { z } from "zod";

type AlertRouteSkip = z.infer<typeof AlertRouteSkipSchema>;

/**
 * Named inbound endpoints. `encryptedSecret` is the source's signing secret
 * sealed with AES-256-GCM and bound to the workspace, source and
 * `secretVersion` (ADR 0079); it is null for a source whose secret lives in
 * host configuration. Plaintext is never stored.
 */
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
    autoTask: boolean("auto_task").notNull().default(false),
    taskSeverity: text("task_severity").notNull().default("critical"),
    /** A Projects project ID, validated through Projects' public action when set. */
    taskProjectId: uuid("task_project_id"),
    encryptedSecret: text("encrypted_secret"),
    secretVersion: integer("secret_version").notNull().default(0),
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
    /** Why the latest firing delivery created no automatic task or ticket; null otherwise. */
    taskSkipped: text("task_skipped").$type<AlertRouteSkip>(),
    ticketSkipped: text("ticket_skipped").$type<AlertRouteSkip>(),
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

/** Projects owns tasks; this table records only the reference and who made it. */
export const alertTasks = pgTable(
  "ops_alert_tasks",
  {
    organizationId: text("organization_id").notNull(),
    alertId: uuid("alert_id").notNull(),
    taskId: uuid("task_id").notNull(),
    mode: text("mode").$type<"automatic" | "manual">().notNull(),
    linkedBy: jsonb("linked_by").$type<z.infer<typeof Actor>>().notNull(),
    linkedAt: text("linked_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.alertId, t.taskId] }),
    foreignKey({
      columns: [t.organizationId, t.alertId],
      foreignColumns: [alerts.organizationId, alerts.id],
    }),
  ],
);
