import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActivityChange,
  ActivityRecord,
  ActivityRevision,
  CompleteReminder,
  CreateActivity,
  CrmSubject,
  ListReminders,
  ReminderPage,
  UpdateActivity,
  type ActivityContent,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  isWorkspaceMember,
  requireWorkspaceMember,
  workspaceMemberNames,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { activities, activityRevisions, deals } from "./schema.ts";
import {
  iso,
  publishChanged,
  readPermission,
  stale,
  writePermission,
  type SubjectType,
} from "./shared.ts";

type Subject = z.infer<typeof CrmSubject>;
type ActivityRow = typeof activities.$inferSelect;

/** Activity access: own permission, the subject's permission, live membership, no managed agents. */
export async function requireSubject(
  ctx: ActionContext,
  subject: Subject,
  write: boolean,
) {
  if (ctx.actor.kind === "agent")
    throw new ActionError("FORBIDDEN", "Managed agents have no CRM activity access");
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  const permission = (write ? writePermission : readPermission)[subject.type];
  if (!ctx.permissions.includes(permission))
    throw new ActionError("FORBIDDEN", `Missing permission: ${permission}`);
  if (!(await subjectName(ctx, subject, true)).exists)
    throw new ActionError("NOT_FOUND", "CRM record is unavailable");
}

/** The subject's display name; existence is checked even without read access. */
export async function subjectName(ctx: ActionContext, subject: Subject, checkOnly = false) {
  const table =
    subject.type === "company"
      ? { t: companies, name: companies.name, org: companies.organizationId, id: companies.id }
      : subject.type === "contact"
        ? { t: contacts, name: contacts.displayName, org: contacts.organizationId, id: contacts.id }
        : { t: deals, name: deals.name, org: deals.organizationId, id: deals.id };
  const [row] = await ctx.tx
    .select({ name: table.name })
    .from(table.t)
    .where(and(eq(table.org, ctx.organizationId), eq(table.id, subject.id)));
  return {
    exists: !!row,
    name:
      !checkOnly && row && ctx.permissions.includes(readPermission[subject.type])
        ? row.name
        : null,
  };
}

const sameActor = (a: { kind: string; id: string }, b: { kind: string; id: string }) =>
  a.kind === b.kind && a.id === b.id;

export async function hydrateActivities(ctx: ActionContext, rows: ActivityRow[]) {
  const userIds = new Set<string>();
  const participantIds = new Set<string>();
  for (const row of rows) {
    if (row.author.kind === "user") userIds.add(row.author.id);
    if (row.assigneeId) userIds.add(row.assigneeId);
    for (const id of row.participantIds) participantIds.add(id);
  }
  const members = new Map(
    (await workspaceMemberNames(ctx.tx, ctx.organizationId, [...userIds])).map((m) => [
      m.id,
      m.name,
    ]),
  );
  const people = new Map<string, string>();
  if (participantIds.size && ctx.permissions.includes("person:read"))
    for (const row of await ctx.tx
      .select({ id: contacts.id, name: contacts.displayName })
      .from(contacts)
      .where(
        and(
          eq(contacts.organizationId, ctx.organizationId),
          inArray(contacts.id, [...participantIds]),
        ),
      ))
      people.set(row.id, row.name);
  return rows.map((row) =>
    ActivityRecord.parse({
      id: row.id,
      subject: { type: row.subjectType, id: row.subjectId },
      content: row.content,
      author: row.author,
      authorName: row.author.kind === "user" ? (members.get(row.author.id) ?? null) : null,
      assigneeName: row.assigneeId ? (members.get(row.assigneeId) ?? null) : null,
      participants: row.participantIds.map((id) => ({ id, name: people.get(id) ?? null })),
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
      completedAt: row.completedAt ? iso(row.completedAt) : null,
      version: row.version,
      viewerIsAuthor: sameActor(row.author, ctx.actor),
      viewerCanComplete:
        row.kind === "reminder" &&
        (sameActor(row.author, ctx.actor) ||
          (ctx.actor.kind === "user" && ctx.actor.id === row.assigneeId)),
    }),
  );
}

export function installActivities({ actions, bus }: Parameters<ServerPlugin["install"]>[0]) {
  async function load(ctx: ActionContext, id: string, lock = false) {
    const query = ctx.tx
      .select()
      .from(activities)
      .where(
        and(
          eq(activities.organizationId, ctx.organizationId),
          eq(activities.id, id),
          isNull(activities.deletedAt),
        ),
      );
    const [row] = lock ? await query.for("update") : await query;
    if (!row) throw new ActionError("NOT_FOUND", "Activity is unavailable");
    return row;
  }
  const subjectOf = (row: ActivityRow): Subject => ({ type: row.subjectType, id: row.subjectId });
  async function columns(ctx: ActionContext, content: ActivityContent, createdAt: Date) {
    if (content.kind === "call" || content.kind === "meeting") {
      const ids = [...new Set(content.participantIds)];
      if (ids.length) {
        const found = await ctx.tx
          .select({ id: contacts.id })
          .from(contacts)
          .where(and(eq(contacts.organizationId, ctx.organizationId), inArray(contacts.id, ids)));
        if (found.length !== ids.length)
          throw new ActionError("INVALID_INPUT", "Participants must be contacts in this workspace");
      }
      return {
        content: { ...content, participantIds: ids },
        occurredAt: new Date(content.occurredAt),
        participantIds: ids,
        dueDate: null,
        assigneeId: null,
      };
    }
    if (content.kind === "reminder") {
      const assigneeId =
        content.assigneeId ?? (ctx.actor.kind === "user" ? ctx.actor.id : null);
      if (assigneeId && !(await isWorkspaceMember(ctx.tx, ctx.organizationId, assigneeId)))
        throw new ActionError("INVALID_INPUT", "Assign the reminder to a current member");
      return {
        content: { ...content, assigneeId },
        occurredAt: createdAt,
        participantIds: [],
        dueDate: content.dueDate,
        assigneeId,
      };
    }
    return { content, occurredAt: createdAt, participantIds: [], dueDate: null, assigneeId: null };
  }
  async function revision(ctx: ActionContext, row: ActivityRow) {
    await ctx.tx.insert(activityRevisions).values({
      organizationId: ctx.organizationId,
      activityId: row.id,
      version: row.version,
      content: row.content,
      editor: ctx.actor,
      editedAt: row.updatedAt,
    });
  }
  async function result(ctx: ActionContext, row: ActivityRow) {
    await publishChanged(bus, ctx, "activity", row, {
      subjectType: row.subjectType,
      subjectId: row.subjectId,
    });
    return (await hydrateActivities(ctx, [row]))[0]!;
  }
  actions.register("crm", {
    name: "crm.activity.create",
    description:
      "Log a Markdown note, call, meeting or next-step reminder on a company, contact or deal. Requires write access to that record.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateActivity,
    output: ActivityRecord,
    authorize: (input, ctx) => requireSubject(ctx, input.subject, true),
    handler: async (input, ctx) => {
      const now = new Date();
      const values = await columns(ctx, input.content, now);
      const [row] = await ctx.tx
        .insert(activities)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          subjectType: input.subject.type,
          subjectId: input.subject.id,
          kind: input.content.kind,
          ...values,
          author: ctx.actor,
          authorId: ctx.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await revision(ctx, row!);
      return result(ctx, row!);
    },
  });
  async function authored(ctx: ActionContext, id: string, expectedVersion: number) {
    const row = await load(ctx, id, true);
    await requireSubject(ctx, subjectOf(row), true);
    if (row.version !== expectedVersion) stale();
    return row;
  }
  actions.register("crm", {
    name: "crm.activity.update",
    description:
      "Edit your own activity with an expected version. Every version is retained; the kind cannot change.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateActivity,
    output: ActivityRecord,
    handler: async (input, ctx) => {
      const old = await authored(ctx, input.id, input.expectedVersion);
      if (!sameActor(old.author, ctx.actor))
        throw new ActionError("FORBIDDEN", "Only the author can edit this activity");
      if (old.kind !== input.content.kind)
        throw new ActionError("INVALID_INPUT", "An activity keeps its kind");
      const now = new Date();
      const values = await columns(ctx, input.content, old.createdAt);
      const [row] = await ctx.tx
        .update(activities)
        .set({ ...values, updatedAt: now, version: old.version + 1 })
        .where(and(eq(activities.organizationId, ctx.organizationId), eq(activities.id, old.id)))
        .returning();
      await revision(ctx, row!);
      return result(ctx, row!);
    },
  });
  actions.register("crm", {
    name: "crm.activity.delete",
    description:
      "Remove your own activity from the timeline with an expected version. Retained revisions stay in the database.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: ActivityChange,
    output: z.object({ id: z.uuid(), version: z.number().int().positive() }),
    handler: async (input, ctx) => {
      const old = await authored(ctx, input.id, input.expectedVersion);
      if (!sameActor(old.author, ctx.actor))
        throw new ActionError("FORBIDDEN", "Only the author can delete this activity");
      const now = new Date();
      const [row] = await ctx.tx
        .update(activities)
        .set({ deletedAt: now, updatedAt: now, version: old.version + 1 })
        .where(and(eq(activities.organizationId, ctx.organizationId), eq(activities.id, old.id)))
        .returning();
      await publishChanged(bus, ctx, "activity", row!, { deleted: true });
      return { id: row!.id, version: row!.version };
    },
  });
  actions.register("crm", {
    name: "crm.activity.complete",
    description:
      "Mark a reminder done or open again. The author or the assignee may do this.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: CompleteReminder,
    output: ActivityRecord,
    handler: async (input, ctx) => {
      const old = await authored(ctx, input.id, input.expectedVersion);
      if (old.kind !== "reminder")
        throw new ActionError("INVALID_INPUT", "Only reminders can be completed");
      if (
        !sameActor(old.author, ctx.actor) &&
        !(ctx.actor.kind === "user" && ctx.actor.id === old.assigneeId)
      )
        throw new ActionError("FORBIDDEN", "Only the author or assignee can complete this reminder");
      const now = new Date();
      const [row] = await ctx.tx
        .update(activities)
        .set({
          completedAt: input.completed ? now : null,
          updatedAt: now,
          version: old.version + 1,
        })
        .where(and(eq(activities.organizationId, ctx.organizationId), eq(activities.id, old.id)))
        .returning();
      return result(ctx, row!);
    },
  });
  actions.register("crm", {
    name: "crm.activity.get",
    description: "Read one activity when you can read its record.",
    permission: "activity:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: ActivityRecord,
    handler: async (input, ctx) => {
      const row = await load(ctx, input.id);
      await requireSubject(ctx, subjectOf(row), false);
      return (await hydrateActivities(ctx, [row]))[0]!;
    },
  });
  actions.register("crm", {
    name: "crm.activity.revisions",
    description: "List retained versions of an activity, newest first.",
    permission: "activity:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: z.array(ActivityRevision),
    handler: async (input, ctx) => {
      const row = await load(ctx, input.id);
      await requireSubject(ctx, subjectOf(row), false);
      const revisions = await ctx.tx
        .select()
        .from(activityRevisions)
        .where(
          and(
            eq(activityRevisions.organizationId, ctx.organizationId),
            eq(activityRevisions.activityId, row.id),
          ),
        )
        .orderBy(sql`${activityRevisions.version} desc`)
        .limit(100);
      return revisions.map((r) => ({ ...r, editedAt: iso(r.editedAt) }));
    },
  });
  actions.register("crm", {
    name: "crm.reminder.list",
    description:
      "Your open next-step reminders by due date, on records you can read. Pass the returned cursor to continue.",
    permission: "activity:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListReminders,
    output: ReminderPage,
    handler: async (input, ctx) => {
      if (ctx.actor.kind !== "user")
        throw new ActionError("FORBIDDEN", "Reminders belong to workspace members");
      await requireWorkspaceMember(ctx);
      const readable = (Object.keys(readPermission) as SubjectType[]).filter((type) =>
        ctx.permissions.includes(readPermission[type]),
      );
      if (!readable.length) return { rows: [], nextCursor: null };
      const rows = await ctx.tx
        .select()
        .from(activities)
        .where(
          and(
            eq(activities.organizationId, ctx.organizationId),
            eq(activities.kind, "reminder"),
            eq(activities.assigneeId, ctx.actor.id),
            isNull(activities.deletedAt),
            inArray(activities.subjectType, readable),
            input.includeCompleted ? undefined : isNull(activities.completedAt),
            input.cursor
              ? or(
                  gt(activities.dueDate, input.cursor.dueDate),
                  and(
                    eq(activities.dueDate, input.cursor.dueDate),
                    gt(activities.id, input.cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(asc(activities.dueDate), asc(activities.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      const hydrated = await hydrateActivities(ctx, page);
      const last = page.at(-1);
      return {
        rows: await Promise.all(
          hydrated.map(async (activity) => ({
            ...activity,
            subjectName: (await subjectName(ctx, activity.subject)).name,
          })),
        ),
        nextCursor:
          rows.length > input.limit && last
            ? { dueDate: last.dueDate!, id: last.id }
            : null,
      };
    },
  });
}
