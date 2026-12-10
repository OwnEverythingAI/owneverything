import { z } from "zod";
import {
  defineEvent,
  PLUGIN_API_VERSION,
  TicketPriority,
  type PluginManifest,
} from "@owneverything/contracts";

/** Metadata only: no subject, description or customer data (ADR 0053). */
export const SupportSlaBreached = defineEvent(
  "support.sla.breached",
  z.object({
    ticketId: z.uuid(),
    target: z.enum(["first_response", "resolution"]),
    dueAt: z.iso.datetime(),
    breachedAt: z.iso.datetime(),
    queue: z.string(),
    priority: TicketPriority,
  }),
);
export const SupportTicketMerged = defineEvent(
  "support.ticket.merged",
  z.object({ sourceId: z.uuid(), targetId: z.uuid() }),
);
export const SupportTicketUnmerged = defineEvent(
  "support.ticket.unmerged",
  z.object({ sourceId: z.uuid(), targetId: z.uuid() }),
);
export const SupportRelationChanged = defineEvent(
  "support.relation.changed",
  z.object({ ticketId: z.uuid(), relatedId: z.uuid(), linked: z.boolean() }),
);
export const SupportCannedReplyChanged = defineEvent(
  "support.cannedReply.changed",
  z.object({ id: z.uuid(), version: z.number().int() }),
);
export const events = [
  SupportSlaBreached,
  SupportTicketMerged,
  SupportTicketUnmerged,
  SupportRelationChanged,
  SupportCannedReplyChanged,
];

export const manifest: PluginManifest = {
  name: "support",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Customer support tickets, internal notes, configurable intake, queue workflows, SLAs, canned replies and merging.",
  entities: ["customer", "person"],
  permissions: [
    "support:read",
    "support:write",
    "support:sla",
    "configuration:publish",
  ],
  publishes: [
    "support.ticket.created",
    "support.ticket.changed",
    "support.note.created",
    "support.configuration.published",
    ...events.map((event) => event.type),
  ],
  subscribes: [],
  actions: [
    "support.ticket.create",
    "support.ticket.update",
    "support.ticket.bulkUpdate",
    "support.ticket.get",
    "support.ticket.list",
    "support.ticket.search",
    "support.ticket.recordReply",
    "support.ticket.merge",
    "support.ticket.unmerge",
    "support.ticket.relate",
    "support.ticket.unrelate",
    "support.ticket.relations",
    "support.ticket.stats",
    "support.note.create",
    "support.note.list",
    "support.intake.template",
    "support.intake.route",
    "support.intake.assign",
    "support.project.list",
    "support.desk.get",
    "support.desk.history",
    "support.desk.revision.get",
    "support.desk.preview",
    "support.desk.publish",
    "support.desk.revert",
    "support.dashboard.get",
    "support.sla.sweep",
    "support.cannedReply.list",
    "support.cannedReply.create",
    "support.cannedReply.update",
    "support.cannedReply.render",
  ],
};
