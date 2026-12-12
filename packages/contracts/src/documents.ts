import { z } from "zod";
import { Actor } from "./entities.ts";
export const DocumentSpace = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  name: z.string(),
  visibility: z.enum(["workspace", "private"]),
  ownerId: z.string(),
  version: z.number().int(),
});
export const CreateDocumentSpace = z.strictObject({
  name: z.string().trim().min(1).max(120),
  visibility: z.enum(["workspace", "private"]),
});
export const DOCUMENT_BODY_MAX_LENGTH = 500_000;
export const DocumentPosition = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[0-9a-z]+$/);

export const DocumentCover = z.strictObject({
  type: z.enum(["color", "gradient", "image"]),
  value: z.string().trim().min(1).max(500),
});
export type DocumentCover = z.infer<typeof DocumentCover>;

export const DocumentRevisionMode = z.enum(["auto", "checkpoint"]);
export type DocumentRevisionMode = z.infer<typeof DocumentRevisionMode>;

export const DocumentFields = z.object({
  title: z.string().trim().min(1).max(200),
  folder: z.string().trim().max(200).default(""),
  companyId: z.uuid().nullable().default(null),
  projectId: z.uuid().nullable().default(null),
  ticketId: z.uuid().nullable().default(null),
  parentId: z.uuid().nullable().default(null),
  icon: z.string().trim().min(1).max(64).nullable().default(null),
  cover: DocumentCover.nullable().default(null),
});
export const DocumentRecord = DocumentFields.extend({
  id: z.uuid(),
  organizationId: z.string(),
  spaceId: z.uuid(),
  kind: z.enum(["page", "file"]),
  /** Offered by "New from template" within its space (ADR 0051). */
  template: z.boolean().default(false),
  position: z.string().min(1).max(200).default("a0"),
  version: z.number().int(),
  updatedAt: z.string(),
});
export const CreateDocument = DocumentFields.extend({
  spaceId: z.uuid(),
  position: DocumentPosition.optional(),
  body: z.string().max(DOCUMENT_BODY_MAX_LENGTH).default(""),
  /** Mark the new page as a template in its space. */
  template: z.boolean().default(false),
  /**
   * Copy a readable template page's body, substituting `{{title}}`, `{{date}}`
   * and `{{author}}` once at creation. Requires an empty `body`.
   */
  templateId: z.uuid().optional(),
});
export const UpdateDocument = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  title: z.string().trim().min(1).max(200).optional(),
  folder: z.string().trim().max(200).optional(),
  companyId: z.uuid().nullable().optional(),
  projectId: z.uuid().nullable().optional(),
  ticketId: z.uuid().nullable().optional(),
  parentId: z.uuid().nullable().optional(),
  position: DocumentPosition.optional(),
  icon: z.string().trim().min(1).max(64).nullable().optional(),
  cover: DocumentCover.nullable().optional(),
  body: z.string().max(DOCUMENT_BODY_MAX_LENGTH).optional(),
  /** Omit to keep the current template flag. Only pages can be templates. */
  template: z.boolean().optional(),
  /** Omit or "checkpoint" always appends a revision; "auto" coalesces within 5 min for same author. */
  revisionMode: DocumentRevisionMode.optional(),
});
export const MoveDocument = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  parentId: z.uuid().nullable(),
  position: DocumentPosition.optional(),
  beforeId: z.uuid().optional(),
  afterId: z.uuid().optional(),
});
export const FileContent = z.strictObject({
  fileName: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^/\\\x00-\x1f\x7f]+$/),
  data: z
    .string()
    .max(6990508)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
});
export const CreateDocumentFile = DocumentFields.extend({
  spaceId: z.uuid(),
  position: DocumentPosition.optional(),
  file: FileContent,
});
export const UpdateDocumentFile = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  file: FileContent,
});
export const DocumentRevision = z.object({
  documentId: z.uuid(),
  version: z.number().int(),
  title: z.string(),
  body: z.string(),
  fileName: z.string().nullable(),
  revisionMode: DocumentRevisionMode.default("checkpoint"),
  createdAt: z.string(),
  updatedAt: z.string().nullable().optional(),
  author: Actor,
});
export const DocumentId = z.strictObject({ id: z.uuid() });
export const RevisionId = DocumentId.extend({
  version: z.number().int().positive(),
});
export const ListDocuments = z.strictObject({
  spaceId: z.uuid().optional(),
  query: z.string().max(200).default(""),
  folder: z.string().max(200).optional(),
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
/** Human workspace search applies current space visibility before pagination. */
export const SearchDocuments = z.strictObject({
  query: z.string().trim().min(1).max(200),
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const DocumentSearchRow = DocumentRecord.extend({
  spaceName: z.string(),
});
export const DocumentSearchPage = z.strictObject({
  rows: z.array(DocumentSearchRow),
  nextCursor: z.uuid().nullable(),
});

/* Comments, mentions, backlinks and templates (ADR 0051). */
export const DocumentCommentBody = z.string().trim().min(1).max(4000);
export const DocumentCommentMention = z.object({
  id: z.string(),
  name: z.string(),
});
/** A deleted comment keeps its place as a tombstone with an empty body. */
export const DocumentComment = z.object({
  id: z.uuid(),
  threadId: z.uuid(),
  documentId: z.uuid(),
  authorId: z.string(),
  authorName: z.string(),
  body: z.string(),
  mentions: z.array(DocumentCommentMention),
  createdAt: z.string(),
  editedAt: z.string().nullable(),
  deletedAt: z.string().nullable(),
  version: z.number().int(),
});
export const DocumentThreadSummary = z.object({
  id: z.uuid(),
  documentId: z.uuid(),
  status: z.enum(["open", "resolved"]),
  createdBy: z.string(),
  createdAt: z.string(),
  lastActivityAt: z.string(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  anchorQuote: z.string().nullable().default(null),
  anchorPrefix: z.string().nullable().default(null),
  anchorSuffix: z.string().nullable().default(null),
  version: z.number().int(),
});
export const DocumentCommentThread = DocumentThreadSummary.extend({
  comments: z.array(DocumentComment),
});
export const ListDocumentComments = z.strictObject({
  documentId: z.uuid(),
  status: z.enum(["open", "resolved", "all"]).default("all"),
  /** Thread ID cursor from the previous page; threads are newest activity first. */
  before: z.uuid().optional(),
  limit: z.number().int().min(1).max(50).default(25),
});
export const DocumentCommentPage = z.strictObject({
  threads: z.array(DocumentCommentThread),
  nextCursor: z.uuid().nullable(),
  /** The reader, so a browser can offer edit and delete on its own comments only. */
  viewerId: z.string(),
});
/** Start a thread (no `threadId`) or reply to one. Mentioned members must be able to read the document. */
export const CreateDocumentComment = z.strictObject({
  documentId: z.uuid(),
  threadId: z.uuid().optional(),
  body: DocumentCommentBody,
  mentionIds: z.array(z.string().min(1).max(200)).max(20).default([]),
  anchorQuote: z.string().min(1).max(1000).nullable().optional(),
  anchorPrefix: z.string().max(200).nullable().optional(),
  anchorSuffix: z.string().max(200).nullable().optional(),
});
export const EditDocumentComment = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  body: DocumentCommentBody,
});
export const DeleteDocumentComment = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const ResolveDocumentThread = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  resolved: z.boolean(),
});
export const DocumentCommentResult = z.strictObject({
  comment: DocumentComment,
  thread: DocumentThreadSummary,
});
/** Members who can currently read a document, for the mention picker. */
export const DocumentMentionCandidates = z.array(DocumentCommentMention);
const ReferenceId = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\s\u0000-\u001f\u007f]+$/);
/** A record or document that pages link to with a workspace record link. */
export const DocumentReferenceTarget = z.strictObject({
  module: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  type: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  /** One record can have two addresses, such as a task's UUID and its identifier. */
  ids: z.array(ReferenceId).min(1).max(2),
});
export const ListDocumentBacklinks = z.strictObject({
  target: DocumentReferenceTarget,
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const DocumentBacklink = z.object({
  id: z.uuid(),
  spaceId: z.uuid(),
  spaceName: z.string(),
  title: z.string(),
  folder: z.string(),
  kind: z.enum(["page", "file"]),
  version: z.number().int(),
  updatedAt: z.string(),
});
export const DocumentBacklinkPage = z.strictObject({
  rows: z.array(DocumentBacklink),
  nextCursor: z.uuid().nullable(),
});
export const ListDocumentTemplates = z.strictObject({
  spaceId: z.uuid(),
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(100),
});
