import { z } from "zod";
import {
  defineEvent,
  PLUGIN_API_VERSION,
  TicketMessageStatus,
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
/** Metadata only: never the sender, recipient, subject or text (ADR 0080). */
export const SupportMessageReceived = defineEvent(
  "support.message.received",
  z.object({
    id: z.uuid(),
    ticketId: z.uuid(),
    /** True when the message opened the ticket rather than joining one. */
    opened: z.boolean(),
    /** True when it joined a ticket from an address other than the ticket's requester. */
    senderMismatch: z.boolean(),
  }),
);
export const SupportMessageChanged = defineEvent(
  "support.message.changed",
  z.object({
    id: z.uuid(),
    ticketId: z.uuid(),
    status: TicketMessageStatus,
    version: z.number().int(),
  }),
);
export const events = [
  SupportSlaBreached,
  SupportTicketMerged,
  SupportTicketUnmerged,
  SupportRelationChanged,
  SupportCannedReplyChanged,
  SupportMessageReceived,
  SupportMessageChanged,
];

export const manifest: PluginManifest = {
  name: "support",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Customer support tickets, an email conversation with the customer, internal notes, configurable intake, queue workflows, SLAs, canned replies and merging.",
  entities: ["customer", "person"],
  permissions: [
    "support:read",
    "support:write",
    "support:send",
    "support:manage",
    "support:sla",
    "support:mail",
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
    "support.reply.save",
    "support.reply.send",
    "support.reply.cancel",
    "support.reply.reconcile",
    "support.message.list",
    "support.email.status",
    "support.email.ingest",
    "support.email.pending",
    "support.email.claim",
    "support.email.authorize",
    "support.email.finish",
  ],
};
