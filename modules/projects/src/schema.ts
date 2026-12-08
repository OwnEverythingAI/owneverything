import {
  boolean,
  foreignKey,
  integer,
  timestamp,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uuid,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { companies } from "@owneverything/core";
import { sql } from "drizzle-orm";
import type {
  Actor,
  OnboardingSnapshot,
  RecordReference,
  TaskActivityChange,
  TaskCommentMention,
  TaskQueryFilters,
} from "@owneverything/contracts";
import type { z } from "zod";

export const projects = pgTable(
  "projects",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    /** Current identifier key (ADR 0046). All keys ever used live in project_keys. */
    key: text("key").notNull(),
    keyEditable: boolean("key_editable").notNull().default(true),
    /** Next per-project task number; incremented under the project row lock. */
    nextTaskNumber: integer("next_task_number").notNull().default(1),
    /** Cached from the published workflow in the same transaction. */
    doneCategories: text("done_categories")
      .array()
      .notNull()
      .default(sql`'{completed,cancelled}'::text[]`),
    description: text("description").notNull().default(""),
    companyId: uuid("company_id"),
    ownerId: text("owner_id"),
    status: text("status", {
      enum: ["planned", "active", "completed", "archived"],
    })
      .notNull()
      .default("active"),
    version: integer("version").notNull().default(1),
    sourceDealId: uuid("source_deal_id"),
    onboarding: jsonb("onboarding").$type<z.infer<typeof OnboardingSnapshot>>(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("projects_source_deal_idx").on(
      t.organizationId,
      t.sourceDealId,
    ),
    uniqueIndex("projects_key_idx").on(t.organizationId, t.key),
    foreignKey({
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }),
  ],
);
export const projectCycles = pgTable(
  "project_cycles",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    number: integer("number").notNull(),
    name: text("name").notNull(),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    status: text("status", { enum: ["upcoming", "active", "completed"] })
      .notNull()
      .default("upcoming"),
    autoRollover: boolean("auto_rollover").notNull().default(true),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("project_cycles_number_idx").on(t.organizationId, t.number),
    uniqueIndex("project_cycles_active_idx")
      .on(t.organizationId)
      .where(sql`${t.status} = 'active'`),
    index("project_cycles_status_idx").on(
      t.organizationId,
      t.status,
      t.startDate,
    ),
  ],
);

export const projectMilestones = pgTable(
  "project_milestones",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    projectId: uuid("project_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    targetDate: text("target_date"),
    status: text("status", { enum: ["planned", "active", "completed"] })
      .notNull()
      .default("planned"),
    position: integer("position").notNull().default(0),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      name: "project_milestones_project_fk",
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }),
    uniqueIndex("project_milestones_project_id_idx").on(
      t.organizationId,
      t.projectId,
      t.id,
    ),
    index("project_milestones_project_pos_idx").on(
      t.organizationId,
      t.projectId,
      t.position,
      t.id,
    ),
  ],
);

export const tasks = pgTable(
  "project_tasks",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    projectId: uuid("project_id").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    number: integer("number").notNull(),
    /** A key from the project's workflow; validated on every write (ADR 0046). */
    status: text("status").notNull().default("todo"),
    statusCategory: text("status_category", {
      enum: ["backlog", "unstarted", "started", "completed", "cancelled"],
    })
      .notNull()
      .default("unstarted"),
    priority: text("priority", {
      enum: ["none", "low", "medium", "high", "urgent"],
    })
      .notNull()
      .default("none"),
    estimate: integer("estimate"),
    parentId: uuid("parent_id"),
    references: jsonb("references")
      .$type<RecordReference[]>()
      .notNull()
      .default([]),
    assigneeId: text("assignee_id"),
    dueDate: text("due_date"),
    cycleId: uuid("cycle_id"),
    milestoneId: uuid("milestone_id"),
    triageState: text("triage_state", {
      enum: ["pending", "accepted", "declined", "snoozed"],
    }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.parentId],
      foreignColumns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "project_tasks_cycle_fk",
      columns: [t.organizationId, t.cycleId],
      foreignColumns: [projectCycles.organizationId, projectCycles.id],
    }),
    foreignKey({
      name: "project_tasks_milestone_fk",
      columns: [t.organizationId, t.projectId, t.milestoneId],
      foreignColumns: [
        projectMilestones.organizationId,
        projectMilestones.projectId,
        projectMilestones.id,
      ],
    }),
    uniqueIndex("project_tasks_number_idx").on(
      t.organizationId,
      t.projectId,
      t.number,
    ),
    index("project_tasks_parent_idx").on(t.organizationId, t.parentId),
    index("project_tasks_references_idx").using(
      "gin",
      sql`${t.references} jsonb_path_ops`,
    ),
    index("project_tasks_project_idx").on(t.organizationId, t.projectId, t.id),
    index("project_tasks_due_idx").on(t.organizationId, t.dueDate, t.id),
    index("project_tasks_assignee_due_idx").on(
      t.organizationId,
      t.assigneeId,
      t.dueDate,
      t.id,
    ),
    index("project_tasks_cycle_idx").on(t.organizationId, t.cycleId, t.id),
    index("project_tasks_milestone_idx").on(
      t.organizationId,
      t.milestoneId,
      t.id,
    ),
    index("project_tasks_triage_idx").on(
      t.organizationId,
      t.triageState,
      t.id,
    ),
  ],
);

/** Personal views store filters, never a cached or independently authorized result. */
export const taskViews = pgTable("project_task_views", {
  organizationId: text("organization_id").notNull(),
  userId: text("user_id").notNull(),
  id: uuid("id").notNull(),
  name: text("name").notNull(),
  filters: jsonb("filters").$type<z.infer<typeof TaskQueryFilters>>().notNull(),
  version: integer("version").notNull().default(1),
}, (t) => [
  primaryKey({ columns: [t.organizationId, t.userId, t.id] }),
]);

/** Every key a project has used, so old identifiers keep resolving after the one permitted change. */
export const projectKeys = pgTable(
  "project_keys",
  {
    organizationId: text("organization_id").notNull(),
    key: text("key").notNull(),
    projectId: uuid("project_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.key] }),
    foreignKey({
      columns: [t.organizationId, t.projectId],
      foreignColumns: [projects.organizationId, projects.id],
    }),
  ],
);

/** Workspace-scoped labels. Archived rather than deleted so history stays readable. */
export const labels = pgTable(
  "project_labels",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    name: text("name").notNull(),
    color: text("color").notNull().default("gray"),
    description: text("description").notNull().default(""),
    archived: boolean("archived").notNull().default(false),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("project_labels_name_idx").on(
      t.organizationId,
      sql`lower(${t.name})`,
    ),
  ],
);

export const taskLabels = pgTable(
  "project_task_labels",
  {
    organizationId: text("organization_id").notNull(),
    taskId: uuid("task_id").notNull(),
    labelId: uuid("label_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.taskId, t.labelId] }),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.labelId],
      foreignColumns: [labels.organizationId, labels.id],
    }),
    index("project_task_labels_label_idx").on(
      t.organizationId,
      t.labelId,
      t.taskId,
    ),
  ],
);

/** `blockerId` blocks `blockedId`. Edited through the blocked task's update. */
export const taskBlocks = pgTable(
  "project_task_blocks",
  {
    organizationId: text("organization_id").notNull(),
    blockedId: uuid("blocked_id").notNull(),
    blockerId: uuid("blocker_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.blockedId, t.blockerId] }),
    foreignKey({
      columns: [t.organizationId, t.blockedId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    foreignKey({
      columns: [t.organizationId, t.blockerId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    index("project_task_blocks_blocker_idx").on(
      t.organizationId,
      t.blockerId,
      t.blockedId,
    ),
  ],
);

/** Append-only change history written in the same transaction as each task write. */
export const taskActivity = pgTable(
  "project_task_activity",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    taskId: uuid("task_id").notNull(),
    version: integer("version").notNull(),
    actor: jsonb("actor").$type<Actor>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    changes: jsonb("changes")
      .$type<z.infer<typeof TaskActivityChange>[]>()
      .notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    index("project_task_activity_task_idx").on(
      t.organizationId,
      t.taskId,
      t.version,
    ),
  ],
);

/** Threaded issue comments with explicit `@member` / `@agent:<slug>` mentions (ADR 0066). */
export const taskComments = pgTable(
  "project_task_comments",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    taskId: uuid("task_id").notNull(),
    author: jsonb("author").$type<Actor>().notNull(),
    authorId: text("author_id").notNull(),
    authorName: text("author_name").notNull(),
    body: text("body").notNull(),
    mentions: jsonb("mentions")
      .$type<z.infer<typeof TaskCommentMention>[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({
      name: "project_task_comments_task_fk",
      columns: [t.organizationId, t.taskId],
      foreignColumns: [tasks.organizationId, tasks.id],
    }),
    index("project_task_comments_task_idx").on(
      t.organizationId,
      t.taskId,
      t.createdAt,
      t.id,
    ),
  ],
);
