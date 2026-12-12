import {
  ConfigurationReference,
  ConfigurationRevision,
} from "./configuration.ts";
import { z } from "zod";
import { Actor, Id } from "./entities.ts";
import { RecordId, ListRecords, DealWonPayload } from "./crm.ts";
import { RecordReference } from "./records.ts";

export const OnboardingInput = z.strictObject({
  eventId: Id,
  occurredAt: z.iso.datetime(),
  deal: DealWonPayload,
  triggeredBy: Actor,
});
const title = z.string().trim().min(1).max(200);
const taskDescription = z.string().max(4000);
const description = taskDescription.default("");
/** A status key from the task's project workflow (ADR 0046). */
export const TaskStatusKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/);
export const TaskStatus = TaskStatusKey;
export const WorkflowStatusCategory = z.enum([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "cancelled",
]);
/** Categories that close a task: it leaves open-work queues and overdue counts. */
export const closedStatusCategories = ["completed", "cancelled"] as const;
export const TaskPriority = z.enum(["none", "low", "medium", "high", "urgent"]);
/** Uppercase project key used in task identifiers such as `ONB-12`. */
export const ProjectKey = z
  .string()
  .regex(
    /^[A-Z][A-Z0-9]{1,9}$/,
    "Use 2–10 uppercase letters or digits, starting with a letter",
  );
export const TaskIdentifier = z
  .string()
  .regex(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/);
export const TaskEstimate = z.number().int().min(0).max(100);
const uniqueIds = (message: string) =>
  z
    .array(RecordId)
    .max(20)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      message,
    );
export const TriageState = z.enum(["pending", "accepted", "declined", "snoozed"]);
export type TriageState = z.infer<typeof TriageState>;

export const TriageResolution = z.enum([
  "accept",
  "decline",
  "duplicate",
  "snooze",
]);
export type TriageResolution = z.infer<typeof TriageResolution>;

export const CycleStatus = z.enum(["upcoming", "active", "completed"]);
export type CycleStatus = z.infer<typeof CycleStatus>;

export const MilestoneStatus = z.enum(["planned", "active", "completed"]);
export type MilestoneStatus = z.infer<typeof MilestoneStatus>;

/**
 * Issue-tracking fields added by ADR 0046 (and extended in ADR 0066). They are
 * optional on input: create applies the record defaults and update keeps the
 * stored value when omitted.
 */
const TaskIssueFields = {
  priority: TaskPriority.optional(),
  labelIds: uniqueIds("Choose each label only once").optional(),
  estimate: TaskEstimate.nullable().optional(),
  parentId: RecordId.nullable().optional(),
  blockedByIds: uniqueIds("List each blocking task only once").optional(),
  references: z.array(RecordReference).max(10).optional(),
  cycleId: RecordId.nullable().optional(),
  milestoneId: RecordId.nullable().optional(),
  triageState: TriageState.nullable().optional(),
};
export const TaskFields = z.strictObject({
  title,
  description,
  /** A status key from the project's workflow; defaults to the workflow's defaultStatus on create, and keeps the current status on update. */
  status: TaskStatusKey.optional(),
  assigneeId: Id.nullable().default(null),
  dueDate: z.iso.date().nullable().default(null),
  ...TaskIssueFields,
});
export const OnboardingTemplateConfiguration = z
  .strictObject({
    key: z.string().regex(/^[a-z][a-z0-9.-]{0,99}$/),
    version: z.string().min(1).max(50),
    name: title,
    description,
    tasks: z
      .array(
        z.strictObject({
          key: z.string().regex(/^[a-z][a-z0-9-]{0,49}$/),
          title,
          description,
          dueAfterDays: z
            .number()
            .int()
            .min(0)
            .max(3650)
            .nullable()
            .default(null),
        }),
      )
      .max(50),
  })
  .refine(
    (value) =>
      new Set(value.tasks.map((task) => task.key)).size === value.tasks.length,
    "Template task keys must be unique",
  );
// Optional provenance preserves existing plugin output and historical snapshots.
export const OnboardingTemplate = OnboardingTemplateConfiguration.safeExtend({
  configuration: ConfigurationReference.nullable().optional(),
});
export const PublishOnboardingTemplate = z.strictObject({
  expectedRevision: z.number().int().positive().nullable(),
  content: OnboardingTemplateConfiguration,
});
export const RevertOnboardingTemplate = z.strictObject({
  expectedRevision: z.number().int().positive(),
  revisionId: Id,
});
export const OnboardingConfigurationState = z.object({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  override: z.string().nullable(),
  configuredTemplate: OnboardingTemplateConfiguration,
});
export const OnboardingAssignmentInput = OnboardingInput.extend({
  template: OnboardingTemplate,
});
export const OnboardingAssignments = z.strictObject({
  ownerId: Id.nullable(),
  taskAssignees: z.record(z.string(), Id.nullable()),
});
export const OnboardingSnapshot = OnboardingInput.extend({
  template: OnboardingTemplate,
  assignments: OnboardingAssignments,
});
export const ProjectFields = z.strictObject({
  name: title,
  /** Omitted on create: derived from the name. Changeable once afterwards (ADR 0046). */
  key: ProjectKey.optional(),
  description,
  companyId: RecordId.nullable().default(null),
  ownerId: Id.nullable().default(null),
  status: z
    .enum(["planned", "active", "completed", "archived"])
    .default("active"),
});
export const CreateProject = ProjectFields.extend({
  tasks: z.array(TaskFields).max(50).default([]),
  onboarding: OnboardingSnapshot.optional(),
});
export const UpdateProject = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: title.optional(),
  /** Changeable once afterwards (ADR 0046). */
  key: ProjectKey.optional(),
  description: taskDescription.optional(),
  companyId: RecordId.nullable().optional(),
  ownerId: Id.nullable().optional(),
  status: z.enum(["planned", "active", "completed", "archived"]).optional(),
});
export const ProjectRecord = ProjectFields.extend({
  id: RecordId,
  key: ProjectKey,
  /** False after the one permitted key change; the earlier key keeps resolving. */
  keyEditable: z.boolean(),
  version: z.number().int().positive(),
  sourceDealId: RecordId.nullable(),
  onboarding: OnboardingSnapshot.nullable(),
}).strip();
export const CreateTask = TaskFields.extend({ projectId: RecordId });
export const UpdateTask = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  title: title.optional(),
  description: taskDescription.optional(),
  /** A status key from the project's workflow; keeps the current status when omitted. */
  status: TaskStatusKey.optional(),
  assigneeId: Id.nullable().optional(),
  dueDate: z.iso.date().nullable().optional(),
  ...TaskIssueFields,
});
export const TaskRecord = CreateTask.extend({
  id: RecordId,
  version: z.number().int().positive(),
  number: z.number().int().positive(),
  identifier: TaskIdentifier,
  status: TaskStatusKey,
  statusCategory: WorkflowStatusCategory,
  priority: TaskPriority,
  labelIds: z.array(RecordId),
  estimate: TaskEstimate.nullable(),
  parentId: RecordId.nullable(),
  blockedByIds: z.array(RecordId),
  references: z.array(RecordReference),
  cycleId: RecordId.nullable(),
  milestoneId: RecordId.nullable(),
  triageState: TriageState.nullable(),
}).strip();
export type ProjectTask = z.infer<typeof TaskRecord>;
export const ListTasks = ListRecords.extend({
  projectId: RecordId.optional(),
});

/* ---- Workflows (ADR 0046, configured under ADR 0015) ---- */
export const WorkflowStatus = z.strictObject({
  key: TaskStatusKey,
  name: z.string().trim().min(1).max(40),
  category: WorkflowStatusCategory,
});
export const TaskWorkflowConfiguration = z
  .strictObject({
    statuses: z.array(WorkflowStatus).min(1).max(30),
    defaultStatus: TaskStatusKey,
    /** Closed categories counted as done in project progress. */
    doneCategories: z
      .array(z.enum(closedStatusCategories))
      .min(1)
      .max(2)
      .default(["completed", "cancelled"]),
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
    const initial = value.statuses.find(
      (status) => status.key === value.defaultStatus,
    );
    if (!initial)
      fail("The default status must be one of the workflow statuses", "defaultStatus");
    else if ((closedStatusCategories as readonly string[]).includes(initial.category))
      fail("New tasks cannot start in a completed or cancelled status", "defaultStatus");
    if (!value.statuses.some((status) => status.category === "completed"))
      fail("Include at least one completed status", "statuses");
    if (!value.doneCategories.includes("completed"))
      fail("Completed work always counts as done", "doneCategories");
    if (new Set(value.doneCategories).size !== value.doneCategories.length)
      fail("List each done category once", "doneCategories");
  });
/** Where tasks in removed statuses move. Keys are removed statuses; values are statuses in the new workflow. */
export const WorkflowStatusMapping = z
  .record(TaskStatusKey, TaskStatusKey)
  .default({});
export const PreviewTaskWorkflow = z.strictObject({
  projectId: RecordId,
  content: TaskWorkflowConfiguration,
  statusMapping: WorkflowStatusMapping,
});
export const PublishTaskWorkflow = PreviewTaskWorkflow.extend({
  expectedRevision: z.number().int().positive().nullable(),
});
export const RevertTaskWorkflow = z.strictObject({
  projectId: RecordId,
  expectedRevision: z.number().int().positive(),
  revisionId: Id,
  statusMapping: WorkflowStatusMapping,
});
export const TaskWorkflowPreview = z.strictObject({
  content: TaskWorkflowConfiguration,
  /** Tasks that publication would move, by status. */
  moves: z.array(
    z.strictObject({
      from: TaskStatusKey,
      to: TaskStatusKey,
      tasks: z.number().int().positive(),
    }),
  ),
  /** Removed statuses still holding tasks without a valid mapping. Publication fails while any remain. */
  unmapped: z.array(
    z.strictObject({ status: TaskStatusKey, tasks: z.number().int().positive() }),
  ),
  /** Tasks whose status remains but whose category changes. */
  recategorized: z.number().int().nonnegative(),
});
export const TaskWorkflowState = z.strictObject({
  projectId: RecordId,
  workflow: TaskWorkflowConfiguration,
  current: ConfigurationRevision.nullable(),
});
export const TaskWorkflowHistory = z.strictObject({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  inUse: z.array(
    z.strictObject({ status: TaskStatusKey, tasks: z.number().int().positive() }),
  ),
});

/* ---- Labels, relations and activity (ADR 0046) ---- */
export const LabelColor = z.enum([
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "teal",
  "blue",
  "purple",
  "pink",
]);
export const LabelFields = z.strictObject({
  name: z.string().trim().min(1).max(40),
  color: LabelColor.default("gray"),
  description: z.string().max(200).default(""),
});
export const UpdateLabel = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(40).optional(),
  color: LabelColor.optional(),
  description: z.string().max(200).optional(),
  /** Archived labels stay on existing tasks but cannot be newly applied. */
  archived: z.boolean().optional(),
});
export const LabelRecord = LabelFields.extend({
  id: RecordId,
  archived: z.boolean(),
  version: z.number().int().positive(),
}).strip();
export const ListLabels = ListRecords.extend({
  includeArchived: z.boolean().default(false),
});
export const TaskRelationSummary = z.strictObject({
  id: RecordId,
  identifier: TaskIdentifier,
  title: z.string(),
  status: TaskStatusKey,
  statusCategory: WorkflowStatusCategory,
});
export const TaskRelations = z.strictObject({
  parent: TaskRelationSummary.nullable(),
  children: z.array(TaskRelationSummary),
  blockedBy: z.array(TaskRelationSummary),
  blocks: z.array(TaskRelationSummary),
});
export const TaskActivityField = z.enum([
  "created",
  "title",
  "description",
  "status",
  "assignee",
  "dueDate",
  "priority",
  "labels",
  "estimate",
  "parent",
  "blockedBy",
  "references",
  "cycle",
  "milestone",
  "triageState",
]);
export const TaskActivityChange = z.strictObject({
  field: TaskActivityField,
  from: z.unknown().optional(),
  to: z.unknown().optional(),
});
export const TaskActivityEntry = z.strictObject({
  id: RecordId,
  taskId: RecordId,
  version: z.number().int().positive(),
  actor: Actor,
  occurredAt: z.iso.datetime({ offset: true }),
  changes: z.array(TaskActivityChange),
});
export const ListTaskActivity = z.strictObject({
  taskId: RecordId,
  beforeVersion: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const ResolveTaskIdentifier = z.strictObject({
  identifier: z.string().trim().min(3).max(20),
});
export const ListProjects = ListRecords.extend({
  companyId: RecordId.optional(),
  sourceDealId: RecordId.optional(),
});

export const ProjectPortfolioFilters = z.strictObject({
  query: z.string().max(200).default(""),
  status: ProjectFields.shape.status.removeDefault().optional(),
  ownership: z.enum(["any", "mine", "unassigned"]).default("any"),
  overdueOnly: z.boolean().default(false),
  companyId: RecordId.optional(),
});
export const SearchProjects = ProjectPortfolioFilters.extend({
  today: z.iso.date(),
  after: RecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const ProjectSearchRow = ProjectRecord.omit({ onboarding: true }).extend(
  {
    companyName: z.string().nullable(),
    ownerName: z.string().nullable(),
    totalTasks: z.number().int().nonnegative(),
    completedTasks: z.number().int().nonnegative(),
    overdueTasks: z.number().int().nonnegative(),
    nextDueDate: z.iso.date().nullable(),
  },
);
export const ProjectSearchResult = z.object({
  rows: z.array(ProjectSearchRow).max(100),
  nextCursor: RecordId.nullable(),
});

/* ---- Cycles, milestones, triage, and comments (ADR 0066) ---- */

export const CreateCycle = z
  .strictObject({
    name: z.string().trim().min(1).max(100).optional(),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    status: z.enum(["upcoming", "active"]).default("upcoming"),
    autoRollover: z.boolean().default(true),
  })
  .refine((value) => value.startDate <= value.endDate, {
    message: "End date must not precede start date",
    path: ["endDate"],
  });

export const UpdateCycle = z
  .strictObject({
    id: RecordId,
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(100).optional(),
    startDate: z.iso.date().optional(),
    endDate: z.iso.date().optional(),
    status: z.enum(["upcoming", "active"]).optional(),
    autoRollover: z.boolean().optional(),
  })
  .refine(
    (value) =>
      !value.startDate || !value.endDate || value.startDate <= value.endDate,
    { message: "End date must not precede start date", path: ["endDate"] },
  );

export const CompleteCycle = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  /** Explicit rollover target cycle; null sends unfinished tasks to backlog (cycleId=null); undefined uses autoRollover -> earliest upcoming cycle. */
  targetCycleId: RecordId.nullable().optional(),
  /** When true and a target cycle is rolled into, activates the target cycle atomically. */
  activateTarget: z.boolean().default(false),
});

export const ListCycles = z.strictObject({
  status: CycleStatus.optional(),
  after: RecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const ProjectCycle = z
  .object({
    id: RecordId,
    number: z.number().int().positive(),
    name: z.string(),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    status: CycleStatus,
    autoRollover: z.boolean(),
    version: z.number().int().positive(),
    totalTasks: z.number().int().nonnegative(),
    completedTasks: z.number().int().nonnegative(),
  })
  .strip();
export type ProjectCycle = z.infer<typeof ProjectCycle>;

export const CompleteCycleResult = z.strictObject({
  completedCycle: ProjectCycle,
  targetCycle: ProjectCycle.nullable(),
  rolledOverCount: z.number().int().nonnegative(),
});

export const CreateMilestone = z.strictObject({
  projectId: RecordId,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(4000).default(""),
  targetDate: z.iso.date().nullable().default(null),
  status: MilestoneStatus.default("planned"),
  position: z.number().int().nonnegative().optional(),
});

export const UpdateMilestone = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().max(4000).optional(),
  targetDate: z.iso.date().nullable().optional(),
  status: MilestoneStatus.optional(),
  position: z.number().int().nonnegative().optional(),
});

export const DeleteMilestone = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});

export const ListMilestones = z.strictObject({
  projectId: RecordId,
  status: MilestoneStatus.optional(),
  after: RecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});

export const ProjectMilestone = z
  .object({
    id: RecordId,
    projectId: RecordId,
    name: z.string(),
    description: z.string(),
    targetDate: z.iso.date().nullable(),
    status: MilestoneStatus,
    position: z.number().int().nonnegative(),
    version: z.number().int().positive(),
    totalTasks: z.number().int().nonnegative(),
    completedTasks: z.number().int().nonnegative(),
  })
  .strip();
export type ProjectMilestone = z.infer<typeof ProjectMilestone>;

export const TriageTask = z
  .strictObject({
    id: RecordId,
    expectedVersion: z.number().int().positive(),
    action: TriageResolution,
    status: TaskStatusKey.optional(),
    priority: TaskPriority.optional(),
    assigneeId: Id.nullable().optional(),
    cycleId: RecordId.nullable().optional(),
    milestoneId: RecordId.nullable().optional(),
    duplicateOfTaskId: RecordId.optional(),
    snoozeUntil: z.iso.date().optional(),
  })
  .refine(
    (value) => value.action !== "duplicate" || Boolean(value.duplicateOfTaskId),
    {
      message: "Choose the original task when marking as duplicate",
      path: ["duplicateOfTaskId"],
    },
  );

export const TaskCommentMention = z.strictObject({
  id: Id.max(200),
  kind: z.enum(["user", "agent"]),
  name: z.string(),
});
export const TaskCommentBody = z.string().trim().min(1).max(8000);
export const TaskComment = z
  .object({
    id: RecordId,
    taskId: RecordId,
    author: Actor,
    authorId: z.string(),
    authorName: z.string(),
    body: z.string(),
    mentions: z.array(TaskCommentMention),
    createdAt: z.iso.datetime({ offset: true }),
    editedAt: z.iso.datetime({ offset: true }).nullable(),
    deletedAt: z.iso.datetime({ offset: true }).nullable(),
    version: z.number().int().positive(),
  })
  .strip();
export type TaskComment = z.infer<typeof TaskComment>;

export const ListTaskComments = z.strictObject({
  taskId: RecordId,
  after: RecordId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const TaskCommentPage = z.strictObject({
  rows: z.array(TaskComment),
  nextCursor: RecordId.nullable(),
  viewerId: z.string(),
});
export const CreateTaskComment = z.strictObject({
  taskId: RecordId,
  body: TaskCommentBody,
  mentionIds: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export const UpdateTaskComment = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
  body: TaskCommentBody,
});
export const DeleteTaskComment = z.strictObject({
  id: RecordId,
  expectedVersion: z.number().int().positive(),
});
export const TaskMentionCandidate = z.strictObject({
  id: z.string(),
  kind: z.enum(["user", "agent"]),
  name: z.string(),
  detail: z.string().optional(),
});
