import { z } from "zod";
import { Actor, Id } from "./entities.ts";
import {
  ConfigurationReference,
  ConfigurationRevision,
} from "./configuration.ts";
import {
  CompanyRecord,
  ContactRecord,
  DealListFilters,
  PipelineStageCategory,
  PipelineStageKey,
  RecordId,
} from "./crm.ts";
import { RecordReference } from "./records.ts";

/* Pipeline configuration (ADR 0047, configuration key `crm.pipeline`). */

export const PipelineStage = z.strictObject({
  key: PipelineStageKey,
  label: z.string().trim().min(1).max(60),
  probability: z.number().int().min(0).max(100),
  category: PipelineStageCategory,
});
export const CrmPipelineConfiguration = z
  .strictObject({ stages: z.array(PipelineStage).min(3).max(20) })
  .superRefine((value, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const keys = value.stages.map((stage) => stage.key);
    if (new Set(keys).size !== keys.length) issue("Stage keys must be unique");
    const won = value.stages.filter((stage) => stage.category === "won");
    const lost = value.stages.filter((stage) => stage.category === "lost");
    if (won.length !== 1 || won[0]!.key !== "won" || won[0]!.probability !== 100)
      issue('Keep exactly one won stage, keyed "won", at 100%');
    if (lost.length !== 1 || lost[0]!.key !== "lost" || lost[0]!.probability !== 0)
      issue('Keep exactly one lost stage, keyed "lost", at 0%');
    const firstTerminal = value.stages.findIndex((s) => s.category !== "open");
    if (firstTerminal < 1) issue("Start with at least one open stage");
    else if (
      value.stages.slice(firstTerminal).some((s) => s.category === "open")
    )
      issue("Place open stages before the won and lost stages");
  });
export type CrmPipelineConfiguration = z.infer<typeof CrmPipelineConfiguration>;
/** Removed stage key → open stage key in the new pipeline. */
export const PipelineStageMapping = z
  .record(PipelineStageKey, PipelineStageKey)
  .default({});
export const CrmPipelineState = z.object({
  pipeline: CrmPipelineConfiguration,
  /** Null when the hard-coded default applies. */
  configuration: ConfigurationReference.nullable(),
});
export const PreviewCrmPipeline = z.strictObject({
  content: CrmPipelineConfiguration,
  stageMapping: PipelineStageMapping,
});
export const CrmPipelinePreview = z.object({
  pipeline: CrmPipelineConfiguration,
  removedStages: z.array(
    z.object({
      key: PipelineStageKey,
      label: z.string(),
      dealCount: z.number().int().nonnegative(),
    }),
  ),
  /** Stage keys that still hold deals and have no valid mapping. */
  unmappedKeys: z.array(z.string()),
});
export const PublishCrmPipeline = z.strictObject({
  content: CrmPipelineConfiguration,
  expectedRevision: z.number().int().positive().nullable(),
  stageMapping: PipelineStageMapping,
});
export const RevertCrmPipeline = z.strictObject({
  revisionId: Id,
  expectedRevision: z.number().int().positive(),
  stageMapping: PipelineStageMapping,
});
export const CrmPipelinePublication = z.object({
  revision: ConfigurationRevision,
  movedDeals: z.number().int().nonnegative(),
});
export const CrmConfigurationState = z.object({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  pipeline: CrmPipelineConfiguration,
});

/* Board totals and forecast. Totals are decimal strings of minor units. */

export const MinorUnitTotal = z.string().regex(/^\d{1,30}$/);
export const DealTotal = z.object({
  currency: z.string(),
  count: z.number().int().nonnegative(),
  valueMinor: MinorUnitTotal,
  /** Value × effective probability, rounded to the minor unit. */
  weightedMinor: MinorUnitTotal,
});
export const DealStageSummary = z.object({
  totals: z.array(DealTotal.extend({ stageKey: z.string() })),
});
export const DealForecastInput = z.strictObject({
  fromMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  months: z.number().int().min(1).max(24).default(6),
  ownerId: Id.optional(),
});
/** `YYYY-MM`, `earlier` (expected before the window) or `undated`. */
export const ForecastPeriod = z.string().regex(/^(\d{4}-\d{2}|earlier|undated)$/);
export const DealForecast = z.object({
  /** Always a configured estimate, never a commitment. */
  basis: z.literal("configured-probability"),
  configuration: ConfigurationReference.nullable(),
  byOwner: z.array(
    DealTotal.extend({ ownerId: Id.nullable(), ownerName: z.string().nullable() }),
  ),
  byPeriod: z.array(DealTotal.extend({ period: ForecastPeriod })),
});

/* Personal saved deal views (ADR 0027 semantics, CRM-owned). */

const dealViewBase = {
  name: z.string().trim().min(1).max(60),
  layout: z.enum(["list", "board"]),
  filters: DealListFilters,
};
export const DealViewFields = z.strictObject({
  ...dealViewBase,
  layout: dealViewBase.layout.default("list"),
});
export const DealSavedView = DealViewFields.extend({
  id: z.uuid(),
  version: z.number().int().positive(),
}).strip();
export const UpdateDealView = z.strictObject(dealViewBase).partial().extend({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const DeleteDealView = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});

/* Duplicates and merge. */

export const FindCompanyDuplicates = z.strictObject({
  domain: z.string().trim().min(1).max(300),
  excludeId: RecordId.optional(),
});
export const FindContactDuplicates = z.strictObject({
  emails: z.array(z.email().max(320)).min(1).max(11),
  excludeId: RecordId.optional(),
});
export const CompanyDuplicates = z.object({
  matches: z.array(CompanyRecord).max(10),
});
export const ContactDuplicates = z.object({
  matches: z.array(ContactRecord).max(10),
});
export const MergeContacts = z
  .strictObject({
    sourceId: RecordId,
    sourceVersion: z.number().int().positive(),
    targetId: RecordId,
    targetVersion: z.number().int().positive(),
  })
  .refine((v) => v.sourceId !== v.targetId, "Choose two different contacts");
export const ContactMerge = z.object({
  source: ContactRecord,
  target: ContactRecord,
  movedDeals: z.number().int().nonnegative(),
});

/* Activities (notes, calls, meetings and reminders). */

export const CrmSubjectType = z.enum(["company", "contact", "deal"]);
export const CrmSubject = z.strictObject({ type: CrmSubjectType, id: RecordId });
const interaction = {
  /** Markdown summary. */
  body: z.string().trim().max(20000).default(""),
  occurredAt: z.iso.datetime({ offset: true }),
  durationMinutes: z.number().int().min(0).max(1440).nullable().default(null),
  participantIds: z.array(RecordId).max(50).default([]),
  outcome: z.string().trim().max(2000).default(""),
};
export const ActivityContent = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("note"),
    body: z.string().trim().min(1).max(20000),
  }),
  z.strictObject({ kind: z.literal("call"), ...interaction }),
  z.strictObject({ kind: z.literal("meeting"), ...interaction }),
  z.strictObject({
    kind: z.literal("reminder"),
    body: z.string().trim().min(1).max(2000),
    dueDate: z.iso.date(),
    /** Defaults to the author. */
    assigneeId: Id.nullable().default(null),
  }),
]);
export type ActivityContent = z.infer<typeof ActivityContent>;
export const CreateActivity = z.strictObject({
  subject: CrmSubject,
  content: ActivityContent,
});
export const UpdateActivity = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  content: ActivityContent,
});
export const ActivityChange = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const CompleteReminder = ActivityChange.extend({
  completed: z.boolean(),
});
export const ActivityRecord = z.object({
  id: z.uuid(),
  subject: CrmSubject,
  content: ActivityContent,
  author: Actor,
  authorName: z.string().nullable(),
  assigneeName: z.string().nullable(),
  /** Names only when the caller can read contacts. */
  participants: z.array(z.object({ id: z.uuid(), name: z.string().nullable() })),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
  version: z.number().int().positive(),
  /** Whether the caller wrote it and so may edit or delete it. */
  viewerIsAuthor: z.boolean(),
  /** Whether the caller may complete or reopen it (reminders only). */
  viewerCanComplete: z.boolean(),
});
export const ActivityRevision = z.object({
  version: z.number().int().positive(),
  content: ActivityContent,
  editor: Actor,
  editedAt: z.iso.datetime({ offset: true }),
});
export const ListReminders = z.strictObject({
  includeCompleted: z.boolean().default(false),
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.strictObject({ dueDate: z.iso.date(), id: z.uuid() }).optional(),
});
export const ReminderPage = z.object({
  rows: z.array(
    ActivityRecord.extend({ subjectName: z.string().nullable() }),
  ),
  nextCursor: z
    .object({ dueDate: z.iso.date(), id: z.uuid() })
    .nullable(),
});

/* References to other modules' records, and the timeline. */

export const RecordLink = z.object({
  id: z.uuid(),
  subject: CrmSubject,
  target: RecordReference,
  origin: z.enum(["created", "linked"]),
  actor: Actor,
  createdAt: z.iso.datetime({ offset: true }),
  /** `restricted`: the caller cannot read the target. `unavailable`: missing or not installed. */
  access: z.enum(["visible", "restricted", "unavailable"]),
  title: z.string().nullable(),
  status: z.string().nullable(),
});
export const CreateRecordLink = z.strictObject({
  subject: CrmSubject,
  target: RecordReference,
});
export const RemoveRecordLink = z.strictObject({ id: z.uuid() });
export const ListRecordLinks = z.strictObject({
  subject: CrmSubject,
  limit: z.number().int().min(1).max(50).default(25),
  after: z.uuid().optional(),
});
export const RecordLinkPage = z.object({
  rows: z.array(RecordLink),
  nextCursor: z.uuid().nullable(),
});
export const CreateTicketFromDeal = z.strictObject({
  dealId: RecordId,
  subject: z.string().trim().min(1).max(200),
  description: z.string().max(10000).default(""),
});
export const CreateTaskFromDeal = z.strictObject({
  dealId: RecordId,
  projectId: RecordId,
  title: z.string().trim().min(1).max(200),
  description: z.string().max(4000).default(""),
  assigneeId: Id.nullable().default(null),
  dueDate: z.iso.date().nullable().default(null),
});
export const TimelineCursor = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  id: z.uuid(),
});
export const ListTimeline = z.strictObject({
  subject: CrmSubject,
  limit: z.number().int().min(1).max(50).default(25),
  cursor: TimelineCursor.optional(),
});
export const TimelineEntry = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("activity"),
    id: z.uuid(),
    at: z.iso.datetime({ offset: true }),
    activity: ActivityRecord,
  }),
  z.object({
    kind: z.literal("link"),
    id: z.uuid(),
    at: z.iso.datetime({ offset: true }),
    link: RecordLink,
  }),
  z.object({
    kind: z.literal("company-change"),
    id: z.uuid(),
    at: z.iso.datetime({ offset: true }),
    actor: Actor,
    contactId: z.uuid(),
    contactName: z.string().nullable(),
    fromCompanyId: z.uuid().nullable(),
    fromCompanyName: z.string().nullable(),
    toCompanyId: z.uuid().nullable(),
    toCompanyName: z.string().nullable(),
  }),
]);
export const TimelinePage = z.object({
  entries: z.array(TimelineEntry),
  nextCursor: TimelineCursor.nullable(),
});
