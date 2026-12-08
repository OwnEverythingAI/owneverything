import { z } from "zod";
import { Actor } from "./entities.ts";

export const ChannelRecord = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  name: z.string(),
  visibility: z.enum(["workspace", "private", "direct"]),
  ownerId: z.string(),
  version: z.number().int().positive(),
  lastSequence: z.number().int().nonnegative(),
  projectId: z.uuid().nullable(),
  createdAt: z.string(),
});
export const ChannelSummary = ChannelRecord.extend({
  readSequence: z.number().int().nonnegative(),
  unread: z.number().int().nonnegative(),
});
export const ChannelAccess = z.object({
  userId: z.string(),
  write: z.boolean(),
  manage: z.boolean(),
});
export const CreateChannel = z.strictObject({
  name: z.string().trim().min(1).max(80),
  visibility: z.enum(["workspace", "private"]),
  projectId: z.uuid().nullable().default(null),
});
export const ChannelId = z.strictObject({ channelId: z.uuid() });
export const MessageRecord = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  channelId: z.uuid(),
  sequence: z.number().int().positive(),
  parentId: z.uuid().nullable(),
  author: Actor,
  authorName: z.string(),
  mentions: z.array(z.object({ id: z.string(), name: z.string() })),
  body: z.string(),
  documentId: z.uuid().nullable(),
  createdAt: z.string(),
  /** Optimistic version for author edits and deletion (ADR 0045). */
  version: z.number().int().positive().default(1),
  editedAt: z.string().nullable().default(null),
  /** A deleted message is a tombstone: empty body, no mentions or link. */
  deletedAt: z.string().nullable().default(null),
});
/** One emoji per member per message; `mine` is relative to the reader. */
export const MessageReaction = z.object({
  emoji: z.string(),
  count: z.number().int().positive(),
  mine: z.boolean(),
});
export const MessageView = MessageRecord.extend({
  replies: z.number().int().nonnegative(),
  reactions: z.array(MessageReaction).default([]),
});
const MessageTarget = ChannelId.extend({ id: z.uuid() });
export const EditMessage = MessageTarget.extend({
  body: z.string().trim().min(1).max(8000),
  expectedVersion: z.number().int().positive(),
});
export const DeleteMessage = MessageTarget.extend({
  expectedVersion: z.number().int().positive(),
});
/** A single emoji sequence; no text, markup or custom images. */
export const ReactionEmoji = z
  .string()
  .min(1)
  .max(16)
  .regex(/^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200d|\ufe0f)+$/u)
  .refine(
    (value) =>
      [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)]
        .length === 1,
    "Choose one emoji",
  );
export const ReactToMessage = MessageTarget.extend({
  emoji: ReactionEmoji,
  add: z.boolean(),
});
export const SendMessage = ChannelId.extend({
  body: z.string().trim().min(1).max(8000),
  mentionIds: z.array(z.string().min(1).max(200)).max(20).default([]),
  parentId: z.uuid().nullable().default(null),
  documentId: z.uuid().nullable().default(null),
});
export const MessagePage = ChannelId.extend({
  parentId: z.uuid().nullable().default(null),
  before: z.number().int().positive().optional(),
  fromSequence: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const MessagingMember = z.object({ id: z.string(), name: z.string() });
export const MessagingPage = z.strictObject({
  after: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(100),
});

/** Explicit channel grants for trusted service publishers; never a human role grant. */
export const ServiceId = z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/);
export const ChannelServiceGrant = z.strictObject({
  serviceId: ServiceId,
});
export const SetChannelService = ChannelId.extend({
  serviceId: ServiceId,
  add: z.boolean(),
  expectedVersion: z.number().int().positive(),
});
export const ServiceChannelPage = z.strictObject({
  channelId: z.uuid().optional(),
  projectId: z.uuid().optional(),
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(100),
});
export const ServiceMessage = ChannelId.extend({
  body: z.string().trim().min(1).max(8000),
});

/** Workspace-wide history search; channel visibility is checked before pagination. */
export const WorkspaceMessageCursor = z.strictObject({
  createdAt: z.iso.datetime(),
  id: z.uuid(),
});
export const WorkspaceMessageQuery = z.strictObject({
  query: z.string().trim().min(1).max(200),
  cursor: WorkspaceMessageCursor.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export const WorkspaceMessageHit = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  channelName: z.string(),
  visibility: z.enum(["workspace", "private", "direct"]),
  parentId: z.uuid().nullable(),
  authorName: z.string(),
  excerpt: z.string().max(400),
  createdAt: z.iso.datetime(),
});
export const WorkspaceMessageResults = z.object({
  rows: z.array(WorkspaceMessageHit).max(100),
  nextCursor: WorkspaceMessageCursor.nullable(),
});
export const MessageContext = z.object({
  message: MessageView,
  channel: ChannelRecord,
  access: ChannelAccess,
});
