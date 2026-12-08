import { z } from "zod";
import { definePort } from "./ports.ts";

export const SlackTeamId = z.string().regex(/^T[A-Z0-9]{2,30}$/);
export const SlackChannelId = z.string().regex(/^[CG][A-Z0-9]{2,30}$/);
export const SlackTimestamp = z.string().regex(/^\d{10}\.\d{6}$/);
export const MemoryChannelInput = z.strictObject({
  teamId: SlackTeamId,
  channelId: SlackChannelId,
  name: z.string().trim().min(1).max(100),
  workspaceUrl: z.string().regex(/^https:\/\/[a-z0-9-]+\.slack\.com$/),
});
export const MemoryChannel = MemoryChannelInput.extend({
  id: z.uuid(),
  ownerId: z.string(),
  enabled: z.boolean(),
  version: z.number().int().positive(),
}).strip();
export const MemoryChange = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const MemoryPageInput = z.strictObject({
  after: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export const BriefContent = z.strictObject({
  title: z.string().trim().min(1).max(200),
  problem: z.string().trim().min(1).max(6000),
  constraints: z.string().max(3000),
  acceptanceCriteria: z.string().trim().min(1).max(3000),
  openQuestions: z.string().max(3000),
});
export const MemoryThread = z.object({
  id: z.uuid(),
  channelId: z.uuid(),
  rootTs: SlackTimestamp,
  version: z.number().int().positive(),
  sourceVersion: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
  brief: BriefContent.nullable(),
  approvedSourceVersion: z.number().int().positive().nullable(),
  approvedBy: z.string().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  agentId: z.string().nullable(),
  ticketId: z.uuid().nullable(),
  sourceUrl: z.url(),
});
export const MemoryMessage = z.object({
  ts: SlackTimestamp,
  authorId: z.string().nullable(),
  text: z.string(),
  deleted: z.boolean(),
});
export const MemoryResult = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
});
// Only the trusted inbound adapter receives this permission. It sends no raw envelope or files.
export const CaptureMemoryMessage = z.strictObject({
  teamId: SlackTeamId,
  channelId: SlackChannelId,
  ts: SlackTimestamp,
  rootTs: SlackTimestamp,
  revision: SlackTimestamp,
  authorId: z.string().max(100).nullable(),
  text: z.string().max(40000),
  deleted: z.boolean(),
});

/** Exact plain text a human saves and approves for one threaded chat reply (ADR 0041). */
export const MemoryReplyText = z.string().trim().min(1).max(4000);
export const MemoryReplyStatus = z.enum([
  "draft",
  "queued",
  "sending",
  "sent",
  "uncertain",
  "cancelled",
]);
export const MemoryReplySave = z.strictObject({
  threadId: z.uuid(),
  /** Omit to create a reply; supply with `expectedVersion` to edit a draft or cancelled reply. */
  id: z.uuid().optional(),
  expectedVersion: z.number().int().positive().optional(),
  text: MemoryReplyText,
  /** Optional opaque work references, validated through Support/Projects public actions. */
  ticketId: z.uuid().nullable().default(null),
  taskId: z.uuid().nullable().default(null),
});
export const MemoryReply = z.object({
  id: z.uuid(),
  /** The captured thread, which is also the brief ID. */
  threadId: z.uuid(),
  text: z.string(),
  status: MemoryReplyStatus,
  version: z.number().int().positive(),
  ticketId: z.uuid().nullable(),
  taskId: z.uuid().nullable(),
  createdBy: z.string(),
  createdAt: z.iso.datetime(),
  approvedBy: z.string().nullable(),
  approvedAt: z.iso.datetime().nullable(),
  approvedSourceVersion: z.number().int().positive().nullable(),
  sentAt: z.iso.datetime().nullable(),
  /** Provider message ID once sent or reconciled as sent. */
  messageId: z.string().nullable(),
  messageUrl: z.url().nullable(),
  error: z.string().nullable(),
});

/**
 * Outbound chat replies (ADR 0041). Post one bounded plain-text message as a
 * reply in a known external thread. There is no recipient, DM or channel
 * creation capability. Resolve with the provider's message ID; throw on any
 * failure, which the caller records as an uncertain outcome and never retries.
 */
export interface MemoryOutbound {
  reply(input: {
    teamId: string;
    channelId: string;
    threadTs: string;
    text: string;
    signal?: AbortSignal;
  }): Promise<{ messageId: string }>;
}
export const MemoryOutboundPort = definePort<MemoryOutbound>(
  "memory.outbound",
  "experimental",
);

// Hermes Shared Business Memory (F21)
export const MemoryEntryKind = z.enum([
  "fact",
  "decision",
  "playbook",
  "learning",
]);
export type MemoryEntryKind = z.infer<typeof MemoryEntryKind>;

export const MemoryScopeKind = z.enum(["workspace", "customer", "project"]);
export type MemoryScopeKind = z.infer<typeof MemoryScopeKind>;

export const MemoryEntryStatus = z.enum(["active", "archived"]);
export type MemoryEntryStatus = z.infer<typeof MemoryEntryStatus>;

export const MemorySourceKind = z.enum([
  "manual",
  "agent",
  "slack_thread",
  "external",
]);
export type MemorySourceKind = z.infer<typeof MemorySourceKind>;

export const MemoryActorKind = z.enum(["user", "agent", "service"]);
export type MemoryActorKind = z.infer<typeof MemoryActorKind>;

export const MemoryRevisionChangeKind = z.enum([
  "created",
  "updated",
  "archived",
  "restored",
  "promoted",
]);
export type MemoryRevisionChangeKind = z.infer<typeof MemoryRevisionChangeKind>;

export const MemoryTag = z.string().trim().min(1).max(60);

export const MemoryEntry = z.strictObject({
  id: z.uuid(),
  kind: MemoryEntryKind,
  title: z.string(),
  body: z.string(),
  scopeKind: MemoryScopeKind,
  scopeId: z.string().nullable(),
  scopeLabel: z.string().nullable(),
  tags: z.array(z.string()),
  status: MemoryEntryStatus,
  version: z.number().int().positive(),
  sourceKind: MemorySourceKind,
  sourceRef: z.string().nullable(),
  threadId: z.uuid().nullable(),
  createdByKind: MemoryActorKind,
  createdById: z.string(),
  createdByName: z.string().nullable(),
  createdRunId: z.string().nullable(),
  updatedByKind: MemoryActorKind,
  updatedById: z.string(),
  updatedByName: z.string().nullable(),
  updatedRunId: z.string().nullable(),
  archivedByKind: MemoryActorKind.nullable(),
  archivedById: z.string().nullable(),
  archivedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type MemoryEntry = z.infer<typeof MemoryEntry>;

export const MemoryEntrySearchHit = MemoryEntry.extend({
  rank: z.number(),
});
export type MemoryEntrySearchHit = z.infer<typeof MemoryEntrySearchHit>;

export const MemoryEntryRevision = z.strictObject({
  entryId: z.uuid(),
  version: z.number().int().positive(),
  changeKind: MemoryRevisionChangeKind,
  kind: MemoryEntryKind,
  title: z.string(),
  body: z.string(),
  scopeKind: MemoryScopeKind,
  scopeId: z.string().nullable(),
  scopeLabel: z.string().nullable(),
  tags: z.array(z.string()),
  status: MemoryEntryStatus,
  sourceKind: MemorySourceKind,
  sourceRef: z.string().nullable(),
  authorActorKind: MemoryActorKind,
  authorActorId: z.string(),
  authorName: z.string().nullable(),
  runId: z.string().nullable(),
  changeNote: z.string().nullable(),
  createdAt: z.iso.datetime(),
});
export type MemoryEntryRevision = z.infer<typeof MemoryEntryRevision>;

export const CreateMemoryEntry = z.strictObject({
  kind: MemoryEntryKind.default("fact"),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20000),
  scopeKind: MemoryScopeKind.default("workspace"),
  scopeId: z.string().trim().min(1).max(200).nullable().optional(),
  scopeLabel: z.string().trim().min(1).max(200).nullable().optional(),
  tags: z.array(MemoryTag).max(30).default([]),
  sourceKind: MemorySourceKind.optional(),
  sourceRef: z.string().trim().min(1).max(500).nullable().optional(),
  runId: z.string().trim().min(1).max(200).nullable().optional(),
  changeNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type CreateMemoryEntry = z.infer<typeof CreateMemoryEntry>;

export const UpdateMemoryEntry = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  kind: MemoryEntryKind.optional(),
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(20000).optional(),
  scopeKind: MemoryScopeKind.optional(),
  scopeId: z.string().trim().min(1).max(200).nullable().optional(),
  scopeLabel: z.string().trim().min(1).max(200).nullable().optional(),
  tags: z.array(MemoryTag).max(30).optional(),
  sourceKind: MemorySourceKind.optional(),
  sourceRef: z.string().trim().min(1).max(500).nullable().optional(),
  runId: z.string().trim().min(1).max(200).nullable().optional(),
  changeNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type UpdateMemoryEntry = z.infer<typeof UpdateMemoryEntry>;

export const ArchiveMemoryEntry = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  archived: z.boolean().default(true),
  runId: z.string().trim().min(1).max(200).nullable().optional(),
  changeNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type ArchiveMemoryEntry = z.infer<typeof ArchiveMemoryEntry>;

export const GetMemoryEntry = z.strictObject({
  id: z.uuid(),
});
export type GetMemoryEntry = z.infer<typeof GetMemoryEntry>;

export const ListMemoryEntries = z.strictObject({
  kind: MemoryEntryKind.optional(),
  scopeKind: MemoryScopeKind.optional(),
  scopeId: z.string().trim().min(1).max(200).optional(),
  tag: MemoryTag.optional(),
  status: z.enum(["active", "archived", "all"]).default("active"),
  after: z.string().trim().min(1).max(300).optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export type ListMemoryEntries = z.infer<typeof ListMemoryEntries>;

export const ListMemoryEntriesResult = z.strictObject({
  rows: z.array(MemoryEntry),
  nextAfter: z.string().nullable(),
});
export type ListMemoryEntriesResult = z.infer<typeof ListMemoryEntriesResult>;

export const SearchMemoryEntries = z.strictObject({
  query: z.string().trim().max(300).optional(),
  kind: MemoryEntryKind.optional(),
  scopeKind: MemoryScopeKind.optional(),
  scopeId: z.string().trim().min(1).max(200).optional(),
  tag: MemoryTag.optional(),
  status: z.enum(["active", "archived", "all"]).default("active"),
  after: z.string().trim().min(1).max(300).optional(),
  limit: z.number().int().min(1).max(100).default(20),
});
export type SearchMemoryEntries = z.infer<typeof SearchMemoryEntries>;

export const SearchMemoryEntriesResult = z.strictObject({
  rows: z.array(MemoryEntrySearchHit),
  nextAfter: z.string().nullable(),
});
export type SearchMemoryEntriesResult = z.infer<typeof SearchMemoryEntriesResult>;

export const ListMemoryEntryRevisions = z.strictObject({
  id: z.uuid(),
  after: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type ListMemoryEntryRevisions = z.infer<typeof ListMemoryEntryRevisions>;

export const ListMemoryEntryRevisionsResult = z.strictObject({
  rows: z.array(MemoryEntryRevision),
  nextAfter: z.number().int().positive().nullable(),
});
export type ListMemoryEntryRevisionsResult = z.infer<typeof ListMemoryEntryRevisionsResult>;

export const PromoteThreadToMemoryEntry = z.strictObject({
  threadId: z.uuid(),
  kind: MemoryEntryKind.default("decision"),
  title: z.string().trim().min(1).max(200).optional(),
  body: z.string().trim().min(1).max(20000).optional(),
  scopeKind: MemoryScopeKind.default("workspace"),
  scopeId: z.string().trim().min(1).max(200).nullable().optional(),
  scopeLabel: z.string().trim().min(1).max(200).nullable().optional(),
  tags: z.array(MemoryTag).max(30).default([]),
  changeNote: z.string().trim().min(1).max(500).nullable().optional(),
});
export type PromoteThreadToMemoryEntry = z.infer<typeof PromoteThreadToMemoryEntry>;
