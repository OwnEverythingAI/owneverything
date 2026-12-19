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

/** Connected GitHub App installations scoped to a workspace. Credentials stay on the server. */
export const installations = pgTable(
  "github_installations",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    githubInstallationId: text("github_installation_id").notNull(),
    accountLogin: text("account_login"),
    accountType: text("account_type"),
    repositorySelection: text("repository_selection").notNull().default("selected"),
    syncPrsEnabled: boolean("sync_prs_enabled").notNull().default(true),
    suspendedAt: text("suspended_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("github_installation_external_idx").on(
      t.organizationId,
      t.githubInstallationId,
    ),
  ],
);

/** Repositories a workspace owner connected. The webhook secret lives in host configuration. */
export const repositories = pgTable(
  "github_repositories",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    /** Lowercase `owner/name`; GitHub treats repository names case-insensitively. */
    fullName: text("full_name").notNull(),
    hookId: text("hook_id"),
    enabled: boolean("enabled").notNull().default(true),
    autoLink: boolean("auto_link").notNull().default(true),
    installationId: uuid("installation_id"),
    externalId: text("external_id"),
    installationAvailable: boolean("installation_available").notNull().default(true),
    workspaceSelected: boolean("workspace_selected").notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("github_repository_name_idx").on(t.organizationId, t.fullName),
    foreignKey({
      name: "github_repositories_installation_fk",
      columns: [t.organizationId, t.installationId],
      foreignColumns: [installations.organizationId, installations.id],
    }),
    index("github_repository_installation_idx").on(
      t.organizationId,
      t.installationId,
    ),
    index("github_repository_external_idx").on(t.organizationId, t.externalId),
  ],
);

/** One pull request, issue, release or workflow run, with only the fields the workspace needs. */
export const items = pgTable(
  "github_items",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    repositoryId: uuid("repository_id").notNull(),
    kind: text("kind").notNull(),
    /** Number for pull requests and issues, release or run ID otherwise. */
    externalKey: text("external_key").notNull(),
    number: integer("number"),
    title: text("title").notNull(),
    body: text("body"),
    bodyTruncated: boolean("body_truncated").notNull().default(false),
    state: text("state").notNull(),
    draft: boolean("draft").notNull().default(false),
    merged: boolean("merged").notNull().default(false),
    authorLogin: text("author_login"),
    url: text("url").notNull(),
    headRef: text("head_ref"),
    headSha: text("head_sha"),
    tag: text("tag"),
    target: text("target"),
    workflowName: text("workflow_name"),
    conclusion: text("conclusion"),
    checksConclusion: text("checks_conclusion"),
    requestedReviewers: jsonb("requested_reviewers")
      .$type<string[]>()
      .notNull()
      .default([]),
    /** The latest applied action timestamp; older deliveries never overwrite it. */
    occurredAt: text("occurred_at").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("github_item_identity_idx").on(
      t.organizationId,
      t.repositoryId,
      t.kind,
      t.externalKey,
    ),
    foreignKey({
      name: "github_items_repository_fk",
      columns: [t.organizationId, t.repositoryId],
      foreignColumns: [repositories.organizationId, repositories.id],
    }),
    index("github_item_recent_idx").on(t.organizationId, t.updatedAt, t.id),
  ],
);

/** Accepted deliveries: identifiers and timing only, never payloads. */
export const sourceEvents = pgTable(
  "github_events",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    repositoryId: uuid("repository_id").notNull(),
    itemId: uuid("item_id").notNull(),
    deliveryId: text("delivery_id").notNull(),
    action: text("action").notNull(),
    /** Repository, kind, number, action, timestamp and reviewer: one GitHub occurrence. */
    identity: text("identity").notNull(),
    occurredAt: text("occurred_at").notNull(),
    receivedAt: text("received_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("github_event_delivery_idx").on(t.organizationId, t.deliveryId),
    uniqueIndex("github_event_identity_idx").on(
      t.organizationId,
      t.repositoryId,
      t.identity,
    ),
    foreignKey({
      name: "github_events_item_fk",
      columns: [t.organizationId, t.itemId],
      foreignColumns: [items.organizationId, items.id],
    }),
    index("github_event_item_idx").on(t.organizationId, t.itemId, t.occurredAt),
  ],
);

/** Projects and Support own their records; this table holds only references. */
export const links = pgTable(
  "github_links",
  {
    organizationId: text("organization_id").notNull(),
    itemId: uuid("item_id").notNull(),
    targetType: text("target_type").$type<"task" | "ticket">().notNull(),
    targetId: uuid("target_id").notNull(),
    mode: text("mode").$type<"automatic" | "manual">().notNull(),
    linkedBy: jsonb("linked_by").$type<z.infer<typeof Actor>>().notNull(),
    linkedAt: text("linked_at").notNull(),
    /** Set by an unlink. Automatic detection never restores a removed link. */
    removedAt: text("removed_at"),
    /** When `github.pull_request.merged` was written for this pair; at most once. */
    mergedEventAt: text("merged_event_at"),
  },
  (t) => [
    primaryKey({
      columns: [t.organizationId, t.itemId, t.targetType, t.targetId],
    }),
    foreignKey({
      name: "github_links_item_fk",
      columns: [t.organizationId, t.itemId],
      foreignColumns: [items.organizationId, items.id],
    }),
    index("github_link_target_idx").on(
      t.organizationId,
      t.targetType,
      t.targetId,
    ),
  ],
);

/** A member's own GitHub login, used only for their review count. */
export const memberLogins = pgTable(
  "github_member_logins",
  {
    organizationId: text("organization_id").notNull(),
    memberId: text("member_id").notNull(),
    login: text("login").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.memberId] })],
);

/** One-use nonces for GitHub App installation callback entitlement proofs. */
export const entitlementNonces = pgTable(
  "github_entitlement_nonces",
  {
    organizationId: text("organization_id").notNull(),
    nonceHash: text("nonce_hash").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.nonceHash] }),
    index("github_entitlement_nonce_expires_idx").on(t.expiresAt),
  ],
);
