import {
  pgTable,
  text,
  uuid,
  integer,
  jsonb,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import type { Actor } from "@owneverything/contracts";
export const configurationRevisions = pgTable(
  "configuration_revisions",
  {
    id: uuid("id").primaryKey(),
    organizationId: text("organization_id").notNull(),
    key: text("key").notNull(),
    revision: integer("revision").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    content: jsonb("content").notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    receiptKey: text("receipt_key").notNull(),
  },
  (t) => [unique().on(t.organizationId, t.key, t.revision)],
);
