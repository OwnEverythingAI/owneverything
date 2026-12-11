import {
  defineEvent,
  MemoryEntryKind,
  MemoryEntryStatus,
  MemoryScopeKind,
  MemorySourceKind,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";
import { z } from "zod";
export const MemoryChanged = defineEvent(
  "memory.changed",
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(["channel", "source", "draft", "approved"]),
    version: z.number().int().positive(),
  }),
);
/** Metadata only: reply text never enters the outbox (ADR 0041). */
export const MemoryReplyChanged = defineEvent(
  "memory.reply.changed",
  z.strictObject({
    id: z.uuid(),
    threadId: z.uuid(),
    status: z.enum([
      "draft",
      "queued",
      "sending",
      "sent",
      "uncertain",
      "cancelled",
    ]),
    version: z.number().int().positive(),
  }),
);
export const MemoryEntryEventPayload = z.strictObject({
  id: z.uuid(),
  kind: MemoryEntryKind,
  scopeKind: MemoryScopeKind,
  scopeId: z.string().nullable(),
  status: MemoryEntryStatus,
  sourceKind: MemorySourceKind,
  version: z.number().int().positive(),
});
export const MemoryEntryCreated = defineEvent(
  "memory.entry.created",
  MemoryEntryEventPayload,
);
export const MemoryEntryUpdated = defineEvent(
  "memory.entry.updated",
  MemoryEntryEventPayload,
);
export const MemoryEntryArchived = defineEvent(
  "memory.entry.archived",
  MemoryEntryEventPayload,
);
export const events = [
  MemoryChanged,
  MemoryReplyChanged,
  MemoryEntryCreated,
  MemoryEntryUpdated,
  MemoryEntryArchived,
];
export const manifest: PluginManifest = {
  name: "memory",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Shared business memory (facts, decisions, playbooks, learnings), opt-in conversation capture, reviewed briefs, and approved replies.",
  entities: ["customer"],
  permissions: [
    "memory:read",
    "memory:write",
    "memory:configure",
    "memory:capture",
    "memory:reply",
    "memory:send",
  ],
  actions: [
    "memory.channel.create",
    "memory.channel.list",
    "memory.channel.setEnabled",
    "memory.message.capture",
    "memory.source.disconnect",
    "memory.source.attention",
    "memory.thread.list",
    "memory.thread.get",
    "memory.message.list",
    "memory.brief.save",
    "memory.brief.approve",
    "memory.brief.revoke",
    "memory.brief.list",
    "memory.brief.get",
    "memory.reply.list",
    "memory.reply.save",
    "memory.reply.approve",
    "memory.reply.cancel",
    "memory.reply.reconcile",
    "memory.worker.pending",
    "memory.worker.claim",
    "memory.worker.authorize",
    "memory.worker.finish",
    "memory.entry.list",
    "memory.entry.get",
    "memory.entry.search",
    "memory.entry.revisions",
    "memory.entry.create",
    "memory.entry.update",
    "memory.entry.archive",
    "memory.entry.promoteThread",
  ],
  publishes: [
    MemoryChanged.type,
    MemoryReplyChanged.type,
    MemoryEntryCreated.type,
    MemoryEntryUpdated.type,
    MemoryEntryArchived.type,
  ],
  subscribes: [],
};
