import type { EmailConnectionDiscovery } from "@owneverything/contracts";
import {
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * One mail provider account a workspace connected (ADR 0089). The API key and
 * the webhook signing secret are sealed with AES-256-GCM. The key never
 * changes for the life of a row, so its associated data is
 * `[organizationId, id, "api-key"]`; the signing secret can be replaced, so
 * its associated data also carries `webhookSecretVersion`. A ciphertext cannot
 * be moved to another row or column. Every other column is safe to show an
 * owner. A disconnected row is kept, without ciphertext, and never reused.
 */
export const workspaceEmailConnections = pgTable(
  "workspace_email_connections",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    provider: text("provider").notNull(),
    label: text("label").notNull(),
    status: text("status", { enum: ["active", "error", "disconnected"] })
      .notNull()
      .default("active"),
    apiKeyEncrypted: text("api_key_encrypted"),
    webhookSecretEncrypted: text("webhook_secret_encrypted"),
    webhookSecretVersion: integer("webhook_secret_version").notNull().default(1),
    /** `auto` when this server registered the webhook, `manual` when a person pasted its secret. */
    webhookMode: text("webhook_mode", { enum: ["auto", "manual"] }),
    /** The provider's ID of the webhook this server registered. */
    webhookProviderId: text("webhook_provider_id"),
    webhookEventTypes: jsonb("webhook_event_types")
      .$type<string[]>()
      .notNull()
      .default([]),
    /** When the last correctly signed delivery arrived. Written at most once a minute. */
    webhookVerifiedAt: timestamp("webhook_verified_at", { withTimezone: true }),
    /** Held while one request registers the webhook at the provider. */
    webhookLeaseToken: uuid("webhook_lease_token"),
    webhookLeaseExpiresAt: timestamp("webhook_lease_expires_at", {
      withTimezone: true,
    }),
    /** The last discovery answer: inboxes and domains, never a credential. */
    discoveryJson: jsonb("discovery_json").$type<EmailConnectionDiscovery | null>(),
    discoveredAt: timestamp("discovered_at", { withTimezone: true }),
    /** A code from a fixed list, never the provider's own text. */
    lastErrorCode: text("last_error_code"),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    /**
     * Members who supplied this account's key themselves: whoever connected
     * it, and any owner who pasted the same key later. Holding the key already
     * lets a person read the account's mail, so only they may point a private
     * Inbox mailbox at it (ADR 0036).
     */
    keyHolderIds: jsonb("key_holder_ids").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("workspace_email_connections_provider_idx").on(
      t.organizationId,
      t.provider,
    ),
  ],
);
