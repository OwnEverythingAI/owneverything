import { z } from "zod";
import { RecordId } from "./crm.ts";
import { Id } from "./entities.ts";
import {
  TaskPriority,
  TaskRecord,
  TaskStatusKey,
  TriageState,
  WorkflowStatusCategory,
} from "./projects.ts";
import { RecordReference } from "./records.ts";

/** Saved filters are relative to the viewing person and their supplied local date. */
export const TaskQueryFilters = z
  .strictObject({
    query: z.string().max(200).default(""),
    projectId: z.uuid().optional(),
    assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
    assigneeId: Id.optional(),
    /** A workflow status key. It overrides includeCompleted. */
    status: TaskStatusKey.optional(),
    /** A workflow category; works across projects with different workflows. It overrides includeCompleted. */
    statusCategory: WorkflowStatusCategory.optional(),
    includeCompleted: z.boolean().default(false),
    due: z.enum(["any", "overdue", "today", "undated"]).default("any"),
    priority: TaskPriority.optional(),
    labelId: z.uuid().optional(),
    /** Tasks linked to this record, such as a support ticket. */
    reference: RecordReference.optional(),
    cycleId: z.uuid().optional(),
    milestoneId: z.uuid().optional(),
    triageState: TriageState.optional(),
    includeTriage: z.boolean().optional(),
  })
  .refine(
    (filters) => filters.assignment === "any" || !filters.assigneeId,
    "Choose an assignment preset or an assignee, not both",
  );

export const TaskQueryCursor = z.strictObject({
  dueDate: z.iso.date().nullable(),
  id: z.uuid(),
  /** Priority rank or task number for the non-due sort orders. */
  rank: z.number().int().optional(),
});
/** `due`: due date then ID, undated last. `priority`: urgent first, then due date. `number`: newest first. */
export const TaskSort = z.enum(["due", "priority", "number"]);

export const SearchTasks = TaskQueryFilters.safeExtend({
  // The caller's local calendar date avoids UTC-midnight surprises. Required
  // even for an unfiltered query so changing due filters is deterministic.
  today: z.iso.date(),
  limit: z.number().int().min(1).max(100).default(50),
  sort: TaskSort.default("due"),
  cursor: TaskQueryCursor.optional(),
  dueFrom: z.iso.date().optional(),
  dueThrough: z.iso.date().optional(),
}).refine(
  (input) =>
    !input.dueFrom || !input.dueThrough || input.dueFrom <= input.dueThrough,
  "The first due date must not follow the last",
);

export const TaskCalendarQuery = TaskQueryFilters.safeExtend({
  today: z.iso.date(),
  from: z.iso.date(),
  through: z.iso.date(),
}).refine((input) => {
  const days = (Date.parse(input.through) - Date.parse(input.from)) / 86400000;
  return days >= 0 && days < 62;
}, "Choose a calendar interval of at most 62 days");
export const TaskCalendarResult = z.strictObject({
  days: z
    .array(
      z.strictObject({
        date: z.iso.date(),
        count: z.number().int().nonnegative(),
        completed: z.number().int().nonnegative(),
      }),
    )
    .max(62),
});

export const TaskSearchRow = TaskRecord.extend({
  projectName: z.string(),
  projectKey: z.string(),
  statusName: z.string(),
  projectStatus: z.enum(["planned", "active", "completed", "archived"]),
  assigneeName: z.string().nullable(),
  cycleName: z.string().nullable(),
  milestoneName: z.string().nullable(),
});
export const TaskSearchResult = z.strictObject({
  rows: z.array(TaskSearchRow),
  nextCursor: TaskQueryCursor.nullable(),
});

export const TaskViewFields = z.strictObject({
  name: z.string().trim().min(1).max(60),
  filters: TaskQueryFilters,
});
export const TaskSavedView = TaskViewFields.extend({
  id: z.uuid(),
  version: z.number().int().positive(),
}).strip();
export const UpdateTaskView = TaskViewFields.partial().extend({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const DeleteTaskView = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});

export const BulkTaskChanges = z
  .strictObject({
    /** A workflow status key present in every selected task's workflow. */
    status: TaskStatusKey.optional(),
    assigneeId: Id.nullable().optional(),
    dueDate: z.iso.date().nullable().optional(),
    priority: TaskPriority.optional(),
    addLabelIds: z.array(z.uuid()).min(1).max(10).optional(),
    removeLabelIds: z.array(z.uuid()).min(1).max(10).optional(),
    cycleId: RecordId.nullable().optional(),
    milestoneId: RecordId.nullable().optional(),
  })
  .refine(
    (changes) => Object.values(changes).some((value) => value !== undefined),
    "Choose at least one field to change",
  );
export const BulkUpdateTasks = z
  .strictObject({
    tasks: z
      .array(
        z.strictObject({
          id: z.uuid(),
          expectedVersion: z.number().int().positive(),
        }),
      )
      .min(1)
      .max(50),
    changes: BulkTaskChanges,
  })
  .refine(
    (input) =>
      new Set(input.tasks.map((task) => task.id.toLowerCase())).size ===
      input.tasks.length,
    "Select each task only once",
  );
