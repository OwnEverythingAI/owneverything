import {
  defineEvent,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";

/** Comment and thread changes (ADR 0051). Identifiers and versions only, never comment text. */
export const DocumentCommentChanged = defineEvent(
  "documents.comment.changed",
  z.strictObject({
    documentId: z.uuid(),
    threadId: z.uuid(),
    commentId: z.uuid().nullable(),
    commentVersion: z.number().int().positive().nullable(),
    threadVersion: z.number().int().positive(),
    status: z.enum(["open", "resolved"]),
    change: z.enum(["created", "edited", "deleted", "resolved", "reopened"]),
  }),
);
export const events = [DocumentCommentChanged];
export const manifest: PluginManifest = {
  name: "documents",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Private and shared document spaces, pages, files, revisions, comments, backlinks and templates",
  entities: ["customer"],
  permissions: ["documents:read", "documents:write"],
  publishes: [
    "documents.space.changed",
    "documents.document.changed",
    DocumentCommentChanged.type,
  ],
  subscribes: [],
  actions: [
    "documents.link.list",
    "documents.space.access",
    "documents.space.create",
    "documents.space.list",
    "documents.space.members",
    "documents.space.share",
    "documents.document.create",
    "documents.document.update",
    "documents.document.move",
    "documents.document.get",
    "documents.document.list",
    "documents.document.search",
    "documents.document.stats",
    "documents.revision.list",
    "documents.revision.get",
    "documents.revision.restore",
    "documents.file.create",
    "documents.file.update",
    "documents.file.download",
    "documents.template.list",
    "documents.backlink.list",
    "documents.comment.list",
    "documents.comment.mentionable",
    "documents.comment.create",
    "documents.comment.edit",
    "documents.comment.delete",
    "documents.thread.resolve",
  ],
};
