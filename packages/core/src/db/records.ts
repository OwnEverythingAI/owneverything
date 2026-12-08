import {
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
  foreignKey,
  timestamp,
  index,
} from "drizzle-orm/pg-core";
import type { Actor, RecordReference } from "@owneverything/contracts";

const identity = () => ({
  organizationId: text("organization_id").notNull(),
  id: uuid("id").notNull(),
  version: integer("version").notNull().default(1),
  attributes: jsonb("attributes")
    .$type<Record<string, unknown>>()
    .notNull()
    .default({}),
});
/** Shared companies/customers and people; CRM does not own these tables. */
export const companies = pgTable(
  "companies",
  { ...identity(), name: text("name").notNull() },
  (t) => [primaryKey({ columns: [t.organizationId, t.id] })],
);
export const contacts = pgTable(
  "contacts",
  {
    ...identity(),
    displayName: text("display_name").notNull(),
    email: text("email"),
    companyId: uuid("company_id"),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
  ],
);
export const actionReceipts = pgTable(
  "action_receipts",
  {
    organizationId: text("organization_id").notNull(),
    key: text("key").notNull(),
    action: text("action").notNull(),
    fingerprint: text("fingerprint").notNull(),
    result: jsonb("result").notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /** Record references the action declared it touched (ADR 0060). */
    touched: jsonb("touched")
      .$type<RecordReference[]>()
      .notNull()
      .default([]),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.key] }),
    index("action_receipts_created_idx").on(t.organizationId, t.createdAt),
    index("action_receipts_touched_idx").using(
      "gin",
      t.touched.op("jsonb_path_ops"),
    ),
  ],
);

/**
 * Refused or failed mutation attempts (ADR 0060). Written after the action's
 * transaction rolled back, so they never hold a retry key, input, result or
 * error message: only the action, actor, outcome code and a key hash prefix.
 */
export const actionFailures = pgTable(
  "action_failures",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    action: text("action").notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    outcome: text("outcome").notNull(),
    keyHash: text("key_hash"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("action_failures_created_idx").on(t.organizationId, t.createdAt),
  ],
);
