import { z } from "zod";
import { Actor, Id } from "./entities.ts";
import { ListRecords, RecordId } from "./crm.ts";
import {
  ConfigurationReference,
  ConfigurationRevision,
} from "./configuration.ts";
import { EmailAddress, EmailProviderId, InboundEmail } from "./email.ts";

/** A status key from the ticket's queue workflow (ADR 0053). */
export const TicketStatusKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const TicketStatus = TicketStatusKey;
/**
 * What a status means to the desk. `pending` pauses SLA clocks; `resolved`
 * and `closed` stop them. Merged tickets move to a `closed` status.
 */
export const TicketStatusCategory = z.enum([
  "new",
  "open",
  "pending",
  "resolved",
  "closed",
]);
/** Categories that stop SLA clocks and leave open-work views. */
export const doneTicketCategories = ["resolved", "closed"] as const;
export const TicketPriority = z.enum(["low", "normal", "high", "urgent"]);
const subject = z.string().trim().min(1).max(200);
const ticketDescription = z.string().max(10000);
const description = ticketDescription.default("");
const queue = z.string().trim().min(1).max(80);
export const SupportQueue = queue;
/** How a ticket arrived: made in the workspace, or opened by a customer's email (ADR 0080). */
export const TicketChannel = z.enum(["internal", "email"]);
export const TicketRequest = z.strictObject({
  subject,
  description,
  companyId: RecordId.nullable().default(null),
  projectId: RecordId.nullable().default(null),
  /** A requested assignee. When omitted or null, configured assignment rules apply (ADR 0053). */
  assigneeId: Id.nullable().optional(),
  /** The customer's address. Email replies go there unless a reply names another recipient (ADR 0080). */
  requesterEmail: EmailAddress.nullable().optional(),
  /** Defaults to `internal`. Inbound email sets `email`. */
  channel: TicketChannel.optional(),
});
export const TicketTemplate = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/),
  version: z.string().min(1).max(50),
  description,
  priority: TicketPriority,
});
export const TicketRoutingInput = TicketRequest.extend({
  template: TicketTemplate,
});
export const TicketRoute = z.strictObject({ queue });
export const TicketAssignmentInput = TicketRoutingInput.extend({
  route: TicketRoute,
});
export const TicketAssignment = z.strictObject({
  assigneeId: Id.nullable(),
  /** Which built-in rule chose the assignee (ADR 0053). Overrides may omit it. */
  rule: z.enum(["requested", "fixed", "round_robin", "none"]).optional(),
});
export const TicketPolicy = z.strictObject({
  template: TicketTemplate,
  route: TicketRoute,
  assignment: TicketAssignment,
  /** The desk configuration revision in effect at creation; null when none was published (ADR 0015). */
  configuration: ConfigurationReference.nullable().optional(),
});
export const TicketFields = TicketRequest.omit({
  assigneeId: true,
  channel: true,
}).extend({
  /** A status in the queue's workflow. */
  status: TicketStatusKey,
  priority: TicketPriority,
  queue,
  assigneeId: Id.nullable(),
});
export const UpdateTicket = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  subject: subject.optional(),
  description: ticketDescription.optional(),
  companyId: RecordId.nullable().optional(),
  projectId: RecordId.nullable().optional(),
  /** A status in the queue's workflow. */
  status: TicketStatusKey.optional(),
  priority: TicketPriority.optional(),
  queue: queue.optional(),
  assigneeId: Id.nullable().optional(),
  requesterEmail: EmailAddress.nullable().optional(),
});
export const BulkTicketChanges = z
  .strictObject({
    /** A status key present in every selected ticket's queue workflow. */
    status: TicketStatusKey.optional(),
    priority: TicketPriority.optional(),
    queue: queue.optional(),
    assigneeId: Id.nullable().optional(),
  })
  .refine(
    (changes) => Object.values(changes).some((value) => value !== undefined),
    "Choose at least one field to change",
  );
export const BulkUpdateTickets = z
  .strictObject({
    tickets: z
      .array(
        z.strictObject({
          id: RecordId,
          expectedVersion: z.number().int().positive(),
        }),
      )
      .min(1)
      .max(50),
    changes: BulkTicketChanges,
  })
  .refine(
    (input) =>
      new Set(input.tickets.map((ticket) => ticket.id.toLowerCase())).size ===
      input.tickets.length,
    "Select each ticket only once",
  );

/* ---- Business calendar (ADR 0053) ---- */
const clock = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, "Use HH:MM, 00:00 to 24:00");
export const BusinessHours = z
  .strictObject({ start: clock, end: clock })
  .refine((hours) => hours.start < hours.end, "End after the start time");
export const weekdays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
/** Weekly business hours in one IANA time zone. Holidays are not modelled in this slice. */
export const BusinessCalendar = z
  .strictObject({
    timeZone: z
      .string()
      .min(1)
      .max(64)
      .refine(isTimeZone, "Use an IANA time zone such as Europe/London"),
    hours: z.strictObject({
      monday: BusinessHours.nullable(),
      tuesday: BusinessHours.nullable(),
      wednesday: BusinessHours.nullable(),
      thursday: BusinessHours.nullable(),
      friday: BusinessHours.nullable(),
      saturday: BusinessHours.nullable(),
      sunday: BusinessHours.nullable(),
    }),
  })
  .refine(
    (calendar) => weekdays.some((day) => calendar.hours[day] !== null),
    "Open the desk on at least one day",
  );

const instant = z.iso.datetime().nullable();
/** Business calendar and targets copied onto a ticket when its SLA is computed. */
export const TicketSlaPolicy = z.strictObject({
  firstResponseMinutes: z.number().int().positive().nullable(),
  resolutionMinutes: z.number().int().positive().nullable(),
  calendar: BusinessCalendar,
  configuration: ConfigurationReference.nullable(),
});
/**
 * Stored SLA state (ADR 0053). Due times are business-hour targets counted
 * from creation and extended by business time spent pending, resolved or closed.
 */
export const TicketSla = z.strictObject({
  policy: TicketSlaPolicy.nullable(),
  firstResponseDueAt: instant,
  resolutionDueAt: instant,
  firstRespondedAt: instant,
  resolvedAt: instant,
  pausedAt: instant,
  pausedMinutes: z.number().int().nonnegative(),
  firstResponseBreachedAt: instant,
  resolutionBreachedAt: instant,
});
export const TicketRecord = TicketFields.extend({
  id: RecordId,
  statusCategory: TicketStatusCategory,
  version: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  createdBy: Actor,
  policy: TicketPolicy,
  sla: TicketSla,
  /** Set while this ticket is merged into another (ADR 0053). */
  mergedIntoId: RecordId.nullable(),
  /** Stored in lower case. Null until someone names the customer's address. */
  requesterEmail: z.string().nullable().default(null),
  /** The core contact whose email matched an inbound message; a soft reference. */
  requesterContactId: RecordId.nullable().default(null),
  channel: TicketChannel.default("internal"),
}).strip();
export const TicketSlaState = z.enum([
  "breached",
  "due_soon",
  "on_track",
  "paused",
  "none",
]);
export const ListTickets = ListRecords.extend({
  /** A workflow status key. */
  status: TicketStatusKey.optional(),
  statusCategory: TicketStatusCategory.optional(),
  /** Open tickets by stored SLA state at request time; `due_soon` is due within one hour. */
  sla: z.enum(["breached", "due_soon", "on_track", "paused"]).optional(),
  priority: TicketPriority.optional(),
  assignment: z.enum(["any", "mine", "unassigned"]).optional(),
  query: z.string().trim().max(200).optional(),
  queue: queue.optional(),
  companyId: RecordId.optional(),
  projectId: RecordId.optional(),
});
/**
 * Finding tickets (ADR 0076): the same filters as the list, most recent first,
 * a smaller page, the count of everything that matches, and each ticket's own
 * facts with names in place of the desk policy a full record carries.
 */
export const SearchTickets = ListTickets.omit({ after: true, limit: true }).extend({
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).max(5000).default(0),
  /** Newest change first, or newest ticket first. */
  sort: z.enum(["updated", "created"]).default("updated"),
});
export const TicketSearchRow = z.object({
  id: RecordId,
  /** `support.ticket.update` takes it as `expectedVersion`. */
  version: z.number().int().positive(),
  subject: z.string(),
  description: z.string(),
  status: TicketStatusKey,
  statusCategory: TicketStatusCategory,
  priority: TicketPriority,
  queue: z.string(),
  assigneeId: Id.nullable(),
  /** Null when unassigned or when the assignee has left the workspace. */
  assigneeName: z.string().nullable(),
  companyId: RecordId.nullable(),
  /** Null without a company, or when the caller cannot read companies. */
  companyName: z.string().nullable(),
  projectId: RecordId.nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** The SLA state at request time; `none` without a policy or once resolved. */
  slaState: TicketSlaState,
  firstResponseDueAt: instant,
  resolutionDueAt: instant,
  firstRespondedAt: instant,
  resolvedAt: instant,
  mergedIntoId: RecordId.nullable(),
});
export const TicketSearchPage = z.object({
  rows: z.array(TicketSearchRow),
  /** Every ticket that matches, not only this page. */
  total: z.number().int().nonnegative(),
  /** Pass as `offset` for the next page; null on the last one. */
  nextOffset: z.number().int().nonnegative().nullable(),
});
export const AddTicketNote = z.strictObject({
  ticketId: RecordId,
  body: z.string().trim().min(1).max(10000),
});
export const TicketNote = AddTicketNote.extend({
  id: RecordId,
  author: Actor,
  createdAt: z.iso.datetime(),
}).strip();
export const ListTicketNotes = ListRecords.extend({ ticketId: RecordId });
export const SupportProject = z.object({
  id: RecordId,
  name: z.string(),
  companyId: RecordId.nullable(),
});

/* ---- Desk configuration (ADR 0053, configured under ADR 0015) ---- */
export const TicketWorkflowStatus = z.strictObject({
  key: TicketStatusKey,
  name: z.string().trim().min(1).max(40),
  category: TicketStatusCategory,
});
const startable = ["new", "open"];
export const TicketWorkflow = z
  .strictObject({
    statuses: z.array(TicketWorkflowStatus).min(2).max(20),
    defaultStatus: TicketStatusKey,
    /** A recorded customer reply moves a pending or resolved ticket here; null leaves it unchanged. */
    reopenStatus: TicketStatusKey.nullable(),
  })
  .superRefine((value, issue) => {
    const fail = (message: string, path: string) =>
      issue.addIssue({ code: "custom", message, path: [path] });
    const keys = value.statuses.map((status) => status.key);
    if (new Set(keys).size !== keys.length)
      fail("Status keys must be unique", "statuses");
    const names = value.statuses.map((status) => status.name.toLowerCase());
    if (new Set(names).size !== names.length)
      fail("Status names must be unique", "statuses");
    const initial = value.statuses.find((s) => s.key === value.defaultStatus);
    if (!initial || !startable.includes(initial.category))
      fail(
        "The default status must be a new or open status in this workflow",
        "defaultStatus",
      );
    if (value.reopenStatus !== null) {
      const reopen = value.statuses.find((s) => s.key === value.reopenStatus);
      if (!reopen || !startable.includes(reopen.category))
        fail(
          "Reopen into a new or open status in this workflow",
          "reopenStatus",
        );
    }
    if (!value.statuses.some((status) => status.category === "closed"))
      fail("Include at least one closed status for merged tickets", "statuses");
  });
export const SlaPolicy = z
  .strictObject({
    /** Exact queue label, or null for any queue. */
    queue: queue.nullable(),
    /** Null for any priority. */
    priority: TicketPriority.nullable(),
    firstResponseMinutes: z.number().int().min(1).max(525600).nullable(),
    resolutionMinutes: z.number().int().min(1).max(525600).nullable(),
  })
  .refine(
    (policy) =>
      policy.firstResponseMinutes !== null || policy.resolutionMinutes !== null,
    "Set a first-response or resolution target",
  );
const uniqueMembers = z
  .array(Id)
  .min(1)
  .max(50)
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "List each member only once",
  );
export const AssignmentRule = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("round_robin"),
    queue: queue.nullable(),
    memberIds: uniqueMembers,
  }),
  z.strictObject({
    kind: z.literal("fixed"),
    queue: queue.nullable(),
    assigneeId: Id,
  }),
]);
export const SupportDeskConfiguration = z
  .strictObject({
    workflows: z.strictObject({
      /** Applies to every queue without its own workflow. */
      default: TicketWorkflow,
      queues: z
        .array(z.strictObject({ queue, workflow: TicketWorkflow }))
        .max(50),
    }),
    calendar: BusinessCalendar,
    /** The first matching policy applies. */
    slaPolicies: z.array(SlaPolicy).max(100),
    /** The first matching rule applies when a ticket is created without an assignee. */
    assignmentRules: z.array(AssignmentRule).max(50),
  })
  .superRefine((value, issue) => {
    const queues = value.workflows.queues.map((entry) => entry.queue);
    if (new Set(queues).size !== queues.length)
      issue.addIssue({
        code: "custom",
        message: "Configure each queue's workflow once",
        path: ["workflows", "queues"],
      });
  });
/** Where tickets in removed statuses move, per queue. `to` must be in that queue's new workflow. */
export const TicketStatusMapping = z
  .array(
    z.strictObject({ queue, from: TicketStatusKey, to: TicketStatusKey }),
  )
  .max(500)
  .default([]);
export const PreviewSupportDesk = z.strictObject({
  content: SupportDeskConfiguration,
  statusMapping: TicketStatusMapping,
});
export const PublishSupportDesk = PreviewSupportDesk.extend({
  expectedRevision: z.number().int().positive().nullable(),
});
export const RevertSupportDesk = z.strictObject({
  revisionId: Id,
  expectedRevision: z.number().int().positive(),
  statusMapping: TicketStatusMapping,
});
const queueStatusCount = z.strictObject({
  queue: z.string(),
  status: TicketStatusKey,
  tickets: z.number().int().positive(),
});
export const SupportDeskPreview = z.strictObject({
  content: SupportDeskConfiguration,
  /** Tickets that publication would move. */
  moves: z.array(queueStatusCount.extend({ to: TicketStatusKey })),
  /** Removed statuses still holding tickets without a valid mapping. Publication fails while any remain. */
  unmapped: z.array(queueStatusCount),
  /** Tickets whose status remains but whose category changes. */
  recategorized: z.number().int().nonnegative(),
});
export const SupportDeskState = z.strictObject({
  configuration: SupportDeskConfiguration,
  current: ConfigurationRevision.nullable(),
});
export const SupportDeskHistory = z.strictObject({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  inUse: z.array(queueStatusCount),
});

/* ---- Replies, merging and relations (ADR 0053) ---- */
export const RecordTicketReply = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  /** `agent`: the desk responded to the customer. `customer`: the customer replied. Nothing is sent. */
  direction: z.enum(["agent", "customer"]),
});
export const MergeTickets = z
  .strictObject({
    sourceId: RecordId,
    sourceExpectedVersion: z.number().int().positive(),
    targetId: RecordId,
    targetExpectedVersion: z.number().int().positive(),
  })
  .refine(
    (input) => input.sourceId.toLowerCase() !== input.targetId.toLowerCase(),
    "Choose a different ticket to merge into",
  );
export const UnmergeTicket = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});
export const TicketMergeResult = z.strictObject({
  source: TicketRecord,
  target: TicketRecord,
});
export const TicketRelationChange = z
  .strictObject({ id: RecordId, relatedId: RecordId })
  .refine(
    (input) => input.id.toLowerCase() !== input.relatedId.toLowerCase(),
    "A ticket cannot be related to itself",
  );
export const TicketSummary = z.strictObject({
  id: RecordId,
  subject: z.string(),
  status: TicketStatusKey,
  statusCategory: TicketStatusCategory,
  queue: z.string(),
  version: z.number().int().positive(),
});
export const TicketRelations = z.strictObject({
  mergedInto: TicketSummary.nullable(),
  merged: z.array(TicketSummary),
  related: z.array(TicketSummary),
});

/* ---- Queue dashboard (ADR 0053) ---- */
const categoryCounts = z.strictObject({
  new: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  closed: z.number().int().nonnegative(),
});
const slaCounts = z.strictObject({
  breached: z.number().int().nonnegative(),
  due_soon: z.number().int().nonnegative(),
  on_track: z.number().int().nonnegative(),
  paused: z.number().int().nonnegative(),
  none: z.number().int().nonnegative(),
});
export const SupportDashboardInput = z.strictObject({
  assignment: z.enum(["any", "mine"]).default("any"),
});
export const SupportDashboard = z.strictObject({
  generatedAt: z.iso.datetime(),
  queues: z.array(
    z.strictObject({
      queue: z.string(),
      total: z.number().int().nonnegative(),
      categories: categoryCounts,
      statuses: z.array(
        z.strictObject({
          status: TicketStatusKey,
          tickets: z.number().int().positive(),
        }),
      ),
      /** SLA state of tickets that are not resolved or closed. */
      sla: slaCounts,
    }),
  ),
});
export const SlaSweepResult = z.strictObject({
  breaches: z.number().int().nonnegative(),
});

/* ---- Canned replies (ADR 0053) ---- */
export const CannedReplyFields = z.strictObject({
  title: z.string().trim().min(1).max(120),
  body: z.string().trim().min(1).max(10000),
});
export const UpdateCannedReply = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  title: z.string().trim().min(1).max(120).optional(),
  body: z.string().trim().min(1).max(10000).optional(),
  /** Archived replies stay readable to their author but leave the shared picker. */
  archived: z.boolean().optional(),
});
export const CannedReplyRecord = CannedReplyFields.extend({
  id: RecordId,
  author: Actor,
  version: z.number().int().positive(),
  archived: z.boolean(),
  /** Whether the reader is the human author who may edit it. */
  editable: z.boolean(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
}).strip();
export const ListCannedReplies = ListRecords.extend({
  includeArchived: z.boolean().default(false),
});
export const CannedReplyPlaceholder = z.enum(["customer", "ticket", "agent"]);
export const RenderCannedReply = z.strictObject({
  id: RecordId,
  ticketId: RecordId.nullable().default(null),
});
export const RenderedCannedReply = z.strictObject({
  body: z.string(),
  /** Placeholders left in the text because no value was available. */
  missing: z.array(CannedReplyPlaceholder),
});

/* ---- Email channel: conversation, replies and inbound mail (ADR 0080) ---- */
export const TicketMessageDirection = z.enum(["inbound", "outbound"]);
/**
 * `received` is an inbound message. A reply moves draft → queued → sending →
 * sent. `uncertain` means the provider call may or may not have delivered; a
 * person reconciles it and it is never retried (ADR 0036).
 */
export const TicketMessageStatus = z.enum([
  "received",
  "draft",
  "queued",
  "sending",
  "sent",
  "uncertain",
  "cancelled",
]);
const expectedVersion = z.number().int().positive();
export const SaveTicketReply = z.strictObject({
  ticketId: RecordId,
  /** Omit to start a draft. With `expectedVersion`, edits a draft or a cancelled reply. */
  id: RecordId.optional(),
  expectedVersion: expectedVersion.optional(),
  /** Defaults to the ticket's requester email. */
  to: EmailAddress.optional(),
  /** Plain text. */
  body: z.string().trim().min(1).max(20000),
});
export const TicketReplyChange = z.strictObject({
  id: RecordId,
  expectedVersion,
});
export const ReconcileTicketReply = TicketReplyChange.extend({
  /** What the provider's own record shows. */
  sent: z.boolean(),
  /** The provider's message ID when `sent` is true. */
  providerMessageId: z.string().trim().min(1).max(998).nullable(),
  confirmed: z.literal(true),
});
/** What a reply mutation returns: never the text, so receipts hold none. */
export const TicketReplyResult = z
  .object({
    id: RecordId,
    ticketId: RecordId,
    status: TicketMessageStatus,
    version: expectedVersion,
    to: z.string(),
  })
  .strip();
export const TicketMessage = z
  .object({
    id: RecordId,
    ticketId: RecordId,
    direction: TicketMessageDirection,
    status: TicketMessageStatus,
    /** The sender as received, or the sending inbox once a reply is queued. */
    from: z.string(),
    to: z.string(),
    subject: z.string(),
    body: z.string(),
    /**
     * An inbound message that joined this ticket from an address other than
     * its requester. It is kept, and never changes who replies go to.
     */
    senderMismatch: z.boolean().default(false),
    /** The inbound text was cut, or the provider left the body out. */
    truncated: z.boolean(),
    hasAttachments: z.boolean(),
    /** `support.reply.send`, `.cancel` and `.reconcile` take it as `expectedVersion`. */
    version: expectedVersion,
    createdBy: Actor,
    /** The member who sent the reply or approved an agent's send. */
    approvedBy: z.string().nullable(),
    approvedAt: z.iso.datetime().nullable(),
    /** When the provider accepted a reply, or when an inbound message was sent. */
    sentAt: z.iso.datetime().nullable(),
    providerMessageId: z.string().nullable(),
    /** Why a reply was cancelled or is uncertain. Fixed wording, never provider text. */
    error: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strip();
export const ListTicketMessages = z.strictObject({
  ticketId: RecordId,
  limit: z.number().int().min(1).max(200).default(100),
  /** Counted back from the newest message. */
  offset: z.number().int().min(0).max(5000).default(0),
});
export const TicketMessagePage = z.object({
  /** The newest `limit` messages after `offset`, oldest first. */
  rows: z.array(TicketMessage),
  total: z.number().int().nonnegative(),
  /** Pass as `offset` for older messages; null when there are none. */
  nextOffset: z.number().int().nonnegative().nullable(),
});
export const SupportEmailStatus = z.object({
  /** The installed mail adapter, or null when none is composed. */
  provider: EmailProviderId.nullable(),
  /** The configured inbox. */
  inbox: z.string().nullable(),
  /** Labels of the app settings still to fill in. Never their values. */
  missing: z.array(z.string()),
  /** When the last verified inbound message was recorded; null when none has been. */
  lastInboundAt: z.iso.datetime().nullable(),
  /** The worker can check a sender's current role, so approved replies are sent. */
  sendAuthority: z.boolean(),
  ready: z.boolean(),
});
/** Only the host's verified inbound webhook calls this (ADR 0080). */
export const IngestSupportEmail = z.strictObject({ message: InboundEmail });
export const IngestSupportEmailResult = z.object({
  outcome: z.enum(["created", "appended", "duplicate", "ignored"]),
  ticketId: RecordId.nullable(),
  messageId: RecordId.nullable(),
});
/** The Support app settings (`workspace.app.configure`) the email channel reads. */
export const SUPPORT_EMAIL_SETTINGS = {
  inbox: "emailInbox",
  apiKey: "emailApiKey",
  webhookSecret: "emailWebhookSecret",
} as const;
