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
import type { Actor, DocumentCover } from "@owneverything/contracts";
export const spaces = pgTable(
  "document_spaces",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    visibility: text("visibility", {
      enum: ["workspace", "private"],
    }).notNull(),
    ownerId: text("owner_id").notNull(),
    version: integer("version").notNull().default(1),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.id] })],
);
export const grants = pgTable(
  "document_space_grants",
  {
    organizationId: text("organization_id").notNull(),
    spaceId: uuid("space_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role", { enum: ["viewer", "editor"] }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.spaceId, t.userId] }),
    foreignKey({
      columns: [t.organizationId, t.spaceId],
      foreignColumns: [spaces.organizationId, spaces.id],
    }),
  ],
);
export const documents = pgTable(
  "documents",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    spaceId: uuid("space_id").notNull(),
    parentId: uuid("parent_id"),
    position: text("position").notNull().default("a0"),
    icon: text("icon"),
    cover: jsonb("cover").$type<DocumentCover>(),
    title: text("title").notNull(),
    folder: text("folder").notNull(),
    kind: text("kind", { enum: ["page", "file"] }).notNull(),
    body: text("body").notNull(),
    companyId: uuid("company_id"),
    projectId: uuid("project_id"),
    ticketId: uuid("ticket_id"),
    /** A page offered by "New from template" in its space (ADR 0051). */
    template: boolean("is_template").notNull().default(false),
    version: integer("version").notNull().default(1),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.spaceId],
      foreignColumns: [spaces.organizationId, spaces.id],
    }),
    uniqueIndex("documents_org_space_id_idx").on(
      t.organizationId,
      t.spaceId,
      t.id,
    ),
    foreignKey({
      name: "documents_parent_space_fk",
      columns: [t.organizationId, t.spaceId, t.parentId],
      foreignColumns: [t.organizationId, t.spaceId, t.id],
    }),
    index("documents_space_idx").on(t.organizationId, t.spaceId, t.id),
    index("documents_space_parent_pos_idx").on(
      t.organizationId,
      t.spaceId,
      t.parentId,
      t.position,
      t.id,
    ),
  ],
);
export const revisions = pgTable(
  "document_revisions",
  {
    organizationId: text("organization_id").notNull(),
    documentId: uuid("document_id").notNull(),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    fileName: text("file_name"),
    data: text("data"),
    revisionMode: text("revision_mode", { enum: ["auto", "checkpoint"] })
      .notNull()
      .default("checkpoint"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at"),
    author: jsonb("author").$type<Actor>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.documentId, t.version] }),
    foreignKey({
      columns: [t.organizationId, t.documentId],
      foreignColumns: [documents.organizationId, documents.id],
    }),
  ],
);
/** A document-level comment thread (ADR 0051). Resolution lives on the thread. */
export const threads = pgTable(
  "document_comment_threads",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    documentId: uuid("document_id").notNull(),
    status: text("status", { enum: ["open", "resolved"] }).notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: text("created_at").notNull(),
    lastActivityAt: text("last_activity_at").notNull(),
    resolvedBy: text("resolved_by"),
    resolvedAt: text("resolved_at"),
    anchorQuote: text("anchor_quote"),
    anchorPrefix: text("anchor_prefix"),
    anchorSuffix: text("anchor_suffix"),
    commentCount: integer("comment_count").notNull().default(0),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ name: "document_threads_document_fk",
      columns: [t.organizationId, t.documentId],
      foreignColumns: [documents.organizationId, documents.id],
    }),
    index("document_threads_document_idx").on(
      t.organizationId,
      t.documentId,
      t.lastActivityAt,
    ),
  ],
);
export const comments = pgTable(
  "document_comments",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    threadId: uuid("thread_id").notNull(),
    documentId: uuid("document_id").notNull(),
    authorId: text("author_id").notNull(),
    authorName: text("author_name").notNull(),
    body: text("body").notNull(),
    mentions: jsonb("mentions")
      .$type<{ id: string; name: string }[]>()
      .notNull()
      .default([]),
    createdAt: text("created_at").notNull(),
    editedAt: text("edited_at"),
    deletedAt: text("deleted_at"),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ name: "document_comments_thread_fk",
      columns: [t.organizationId, t.threadId],
      foreignColumns: [threads.organizationId, threads.id],
    }),
    index("document_comments_thread_idx").on(
      t.organizationId,
      t.threadId,
      t.createdAt,
    ),
  ],
);
/** Record and document references found in a page's current Markdown. */
export const references = pgTable(
  "document_references",
  {
    organizationId: text("organization_id").notNull(),
    documentId: uuid("document_id").notNull(),
    targetModule: text("target_module").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id").notNull(),
  },
  (t) => [
    primaryKey({ name: "document_references_pk",
      columns: [
        t.organizationId,
        t.documentId,
        t.targetModule,
        t.targetType,
        t.targetId,
      ],
    }),
    foreignKey({ name: "document_references_document_fk",
      columns: [t.organizationId, t.documentId],
      foreignColumns: [documents.organizationId, documents.id],
    }),
    index("document_references_target_idx").on(
      t.organizationId,
      t.targetModule,
      t.targetType,
      t.targetId,
    ),
  ],
);
