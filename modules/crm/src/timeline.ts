import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CreateRecordLink,
  CreateTaskFromDeal,
  CreateTicketFromDeal,
  CrmSubject,
  ListRecordLinks,
  ListTimeline,
  RecordLink,
  RecordLinkPage,
  RemoveRecordLink,
  TimelineEntry,
  TimelinePage,
  type RecordReference,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  type ActionContext,
  type ActionRegistry,
  type ServerPlugin,
} from "@owneverything/core";
import {
  activities,
  contactCompanyHistory,
  deals,
  recordLinks,
} from "./schema.ts";
import { hydrateActivities, requireSubject } from "./activities.ts";
import { iso, publishChanged, readPermission, type SubjectType } from "./shared.ts";

type Subject = z.infer<typeof CrmSubject>;
type LinkRow = typeof recordLinks.$inferSelect;
type Value = Record<string, unknown> | null;

/**
 * Other modules' records that CRM may reference. Details are read live through
 * each module's public `get` action with the caller's own permissions.
 */
const targets: Record<
  string,
  { action: string; permission: string; read(value: Value): { title: string; status: string | null } | null }
> = {
  "support/ticket": {
    action: "support.ticket.get",
    permission: "support:read",
    read: (v) => v && { title: String(v["subject"]), status: String(v["status"]) },
  },
  "projects/task": {
    action: "projects.task.get",
    permission: "project:read",
    read: (v) => v && { title: String(v["title"]), status: String(v["status"]) },
  },
  "projects/project": {
    action: "projects.project.get",
    permission: "project:read",
    read: (v) => v && { title: String(v["name"]), status: String(v["status"]) },
  },
  "documents/document": {
    action: "documents.document.get",
    permission: "documents:read",
    read: (v) => v && { title: String(v["title"]), status: null },
  },
  "inbox/thread": {
    action: "inbox.thread.get",
    permission: "inbox:read",
    read: (v) => {
      const thread = v?.["thread"] as Value;
      return thread && { title: String(thread["subject"]), status: String(thread["status"]) };
    },
  },
};

/** Resolve a reference with the caller's permissions, inside a savepoint. */
export async function resolveReference(
  actions: ActionRegistry,
  ctx: ActionContext,
  reference: RecordReference,
) {
  const target = targets[`${reference.module}/${reference.type}`];
  const unavailable = { access: "unavailable" as const, title: null, status: null };
  if (!target) return unavailable;
  if (!ctx.permissions.includes(target.permission))
    return { access: "restricted" as const, title: null, status: null };
  try {
    actions.get(target.action);
  } catch {
    return unavailable;
  }
  try {
    const value = await ctx.tx.transaction((savepoint) =>
      actions.invoke(target.action, { id: reference.id }, { ...ctx, tx: savepoint }),
    );
    const details = target.read(value as Value);
    return details ? { access: "visible" as const, ...details } : unavailable;
  } catch (error) {
    if (error instanceof ActionError && error.code === "FORBIDDEN")
      return { access: "restricted" as const, title: null, status: null };
    return unavailable;
  }
}

export function installTimeline({ actions, bus }: Parameters<ServerPlugin["install"]>[0]) {
  async function toLinks(ctx: ActionContext, rows: LinkRow[]) {
    const result = [];
    for (const row of rows) {
      const target = { module: row.targetModule, type: row.targetType, id: row.targetId };
      result.push(
        RecordLink.parse({
          id: row.id,
          subject: { type: row.subjectType, id: row.subjectId },
          target,
          origin: row.origin,
          actor: row.actor,
          createdAt: iso(row.createdAt),
          ...(await resolveReference(actions, ctx, target)),
        }),
      );
    }
    return result;
  }
  async function insertLink(
    ctx: ActionContext,
    subject: Subject,
    target: RecordReference,
    origin: "created" | "linked",
  ) {
    const [row] = await ctx.tx
      .insert(recordLinks)
      .values({
        organizationId: ctx.organizationId,
        id: randomUUID(),
        subjectType: subject.type,
        subjectId: subject.id,
        targetModule: target.module,
        targetType: target.type,
        targetId: target.id,
        origin,
        actor: ctx.actor,
        createdAt: new Date(),
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ActionError("CONFLICT", "That record is already linked");
    await publishChanged(bus, ctx, "link", { id: row.id, version: 1 }, {
      subjectType: subject.type,
      subjectId: subject.id,
    });
    return (await toLinks(ctx, [row]))[0]!;
  }
  actions.register("crm", {
    name: "crm.link.create",
    description:
      "Link a ticket, task, project, document or Inbox conversation you can open to a company, contact or deal. The link grants no access to the target.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateRecordLink,
    output: RecordLink,
    authorize: (input, ctx) => requireSubject(ctx, input.subject, true),
    handler: async (input, ctx) => {
      const resolved = await resolveReference(actions, ctx, input.target);
      if (resolved.access !== "visible")
        throw new ActionError("INVALID_INPUT", "Link only records you can open");
      return insertLink(ctx, input.subject, input.target, "linked");
    },
  });
  actions.register("crm", {
    name: "crm.link.remove",
    description: "Remove a link from a CRM record. The linked record is unchanged.",
    permission: "activity:write",
    mutation: true,
    riskTier: "internal_write",
    input: RemoveRecordLink,
    output: z.object({ id: z.uuid() }),
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(recordLinks)
        .where(and(eq(recordLinks.organizationId, ctx.organizationId), eq(recordLinks.id, input.id)))
        .for("update");
      if (!row) throw new ActionError("NOT_FOUND", "Link is unavailable");
      await requireSubject(ctx, { type: row.subjectType, id: row.subjectId }, true);
      await ctx.tx
        .delete(recordLinks)
        .where(and(eq(recordLinks.organizationId, ctx.organizationId), eq(recordLinks.id, row.id)));
      await publishChanged(bus, ctx, "link", { id: row.id, version: 2 }, { removed: true });
      return { id: row.id };
    },
  });
  actions.register("crm", {
    name: "crm.link.list",
    description:
      "List records linked to a CRM record, ordered by link ID. Targets you cannot read show as restricted.",
    permission: "activity:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListRecordLinks,
    output: RecordLinkPage,
    authorize: (input, ctx) => requireSubject(ctx, input.subject, false),
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(recordLinks)
        .where(
          and(
            eq(recordLinks.organizationId, ctx.organizationId),
            eq(recordLinks.subjectType, input.subject.type),
            eq(recordLinks.subjectId, input.subject.id),
            input.after ? gt(recordLinks.id, input.after) : undefined,
          ),
        )
        .orderBy(recordLinks.id)
        .limit(input.limit + 1);
      return {
        rows: await toLinks(ctx, rows.slice(0, input.limit)),
        nextCursor: rows.length > input.limit ? rows[input.limit - 1]!.id : null,
      };
    },
  });
  async function dealFor(ctx: ActionContext, id: string) {
    const [deal] = await ctx.tx
      .select({ id: deals.id, companyId: deals.companyId })
      .from(deals)
      .where(and(eq(deals.organizationId, ctx.organizationId), eq(deals.id, id)));
    if (!deal) throw new ActionError("NOT_FOUND", "CRM record is unavailable");
    return deal;
  }
  const fromDeal = (permission: string) => async (input: { dealId: string }, ctx: ActionContext) => {
    await requireSubject(ctx, { type: "deal", id: input.dealId }, true);
    if (!ctx.permissions.includes(permission))
      throw new ActionError("FORBIDDEN", `Missing permission: ${permission}`);
  };
  actions.register("crm", {
    name: "crm.deal.createTicket",
    description:
      "Create a support ticket for the deal's company and link it to the deal atomically, through Support's public create action. The text follows Support's access rules.",
    permission: "deal:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateTicketFromDeal,
    output: RecordLink,
    authorize: fromDeal("support:write"),
    handler: async (input, ctx) => {
      const deal = await dealFor(ctx, input.dealId);
      const ticket = z.object({ id: z.uuid() }).parse(
        await actions.invoke(
          "support.ticket.create",
          {
            subject: input.subject,
            description: input.description,
            companyId: deal.companyId,
            projectId: null,
          },
          ctx,
        ),
      );
      return insertLink(
        ctx,
        { type: "deal", id: deal.id },
        { module: "support", type: "ticket", id: ticket.id },
        "created",
      );
    },
  });
  actions.register("crm", {
    name: "crm.deal.createTask",
    description:
      "Create a task in a project and link it to the deal atomically, through Projects' public create action.",
    permission: "deal:write",
    mutation: true,
    riskTier: "internal_write",
    input: CreateTaskFromDeal,
    output: RecordLink,
    authorize: fromDeal("project:write"),
    handler: async (input, ctx) => {
      const deal = await dealFor(ctx, input.dealId);
      const task = z.object({ id: z.uuid() }).parse(
        await actions.invoke(
          "projects.task.create",
          {
            projectId: input.projectId,
            title: input.title,
            description: input.description,
            assigneeId: input.assigneeId,
            dueDate: input.dueDate,
          },
          ctx,
        ),
      );
      return insertLink(
        ctx,
        { type: "deal", id: deal.id },
        { module: "projects", type: "task", id: task.id },
        "created",
      );
    },
  });
  actions.register("crm", {
    name: "crm.timeline.list",
    description:
      "A record's activities, links and contact company changes, newest first with keyset paging. Linked records are read live with your permissions; ones you cannot read show as restricted.",
    permission: "activity:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListTimeline,
    output: TimelinePage,
    authorize: (input, ctx) => requireSubject(ctx, input.subject, false),
    handler: async (input, ctx) => {
      const org = ctx.organizationId;
      const { type, id } = input.subject;
      const readable = (Object.keys(readPermission) as SubjectType[]).filter((t) =>
        ctx.permissions.includes(readPermission[t]),
      );
      const extraActivities =
        type === "contact"
          ? sql`or (${id}::uuid = any(a.participant_ids) and a.subject_type in (${sql.join(readable.map((t) => sql`${t}`), sql`, `)}))`
          : type === "company" && readable.includes("deal")
            ? sql`or (a.subject_type = 'deal' and a.subject_id in (select d.id from ${deals} d where d.organization_id = ${org} and d.company_id = ${id}::uuid))`
            : sql``;
      const history =
        type === "contact"
          ? sql`h.contact_id = ${id}::uuid`
          : type === "company"
            ? sql`(h.from_company_id = ${id}::uuid or h.to_company_id = ${id}::uuid)`
            : sql`false`;
      const cursor = input.cursor
        ? sql`where (e.at, e.id) < (${input.cursor.at}::timestamptz, ${input.cursor.id}::uuid)`
        : sql``;
      const rows = (await ctx.tx.execute(sql`
        select e.kind, e.id, to_json(e.at) #>> '{}' as at from (
          select 'activity' as kind, a.id, a.occurred_at as at from ${activities} a
            where a.organization_id = ${org} and a.deleted_at is null
              and ((a.subject_type = ${type} and a.subject_id = ${id}::uuid) ${extraActivities})
          union all
          select 'link', l.id, l.created_at from ${recordLinks} l
            where l.organization_id = ${org} and l.subject_type = ${type} and l.subject_id = ${id}::uuid
          union all
          select 'company-change', h.id, h.changed_at from ${contactCompanyHistory} h
            where h.organization_id = ${org} and ${history}
        ) e ${cursor}
        order by e.at desc, e.id desc
        limit ${input.limit + 1}`)) as unknown as { kind: string; id: string; at: string }[];
      const page = rows.slice(0, input.limit);
      const ids = (kind: string) => page.filter((row) => row.kind === kind).map((row) => row.id);
      const activityRows = ids("activity").length
        ? await ctx.tx
            .select()
            .from(activities)
            .where(and(eq(activities.organizationId, org), inArray(activities.id, ids("activity"))))
        : [];
      const hydrated = new Map(
        (await hydrateActivities(ctx, activityRows)).map((a) => [a.id, a]),
      );
      const linkRows = ids("link").length
        ? await ctx.tx
            .select()
            .from(recordLinks)
            .where(and(eq(recordLinks.organizationId, org), inArray(recordLinks.id, ids("link"))))
        : [];
      const links = new Map((await toLinks(ctx, linkRows)).map((l) => [l.id, l]));
      const historyRows = ids("company-change").length
        ? await ctx.tx
            .select()
            .from(contactCompanyHistory)
            .where(
              and(
                eq(contactCompanyHistory.organizationId, org),
                inArray(contactCompanyHistory.id, ids("company-change")),
              ),
            )
        : [];
      const companyIds = historyRows.flatMap((h) =>
        [h.fromCompanyId, h.toCompanyId].filter((v): v is string => !!v),
      );
      const companyNames = new Map(
        companyIds.length && readable.includes("company")
          ? (
              await ctx.tx
                .select({ id: companies.id, name: companies.name })
                .from(companies)
                .where(and(eq(companies.organizationId, org), inArray(companies.id, companyIds)))
            ).map((c) => [c.id, c.name])
          : [],
      );
      const contactNames = new Map(
        historyRows.length && readable.includes("contact")
          ? (
              await ctx.tx
                .select({ id: contacts.id, name: contacts.displayName })
                .from(contacts)
                .where(
                  and(
                    eq(contacts.organizationId, org),
                    inArray(contacts.id, historyRows.map((h) => h.contactId)),
                  ),
                )
            ).map((c) => [c.id, c.name])
          : [],
      );
      const changes = new Map(historyRows.map((h) => [h.id, h]));
      const entries = page.flatMap((row): z.infer<typeof TimelineEntry>[] => {
        const at = iso(row.at);
        if (row.kind === "activity") {
          const activity = hydrated.get(row.id);
          return activity ? [{ kind: "activity" as const, id: row.id, at, activity }] : [];
        }
        if (row.kind === "link") {
          const link = links.get(row.id);
          return link ? [{ kind: "link" as const, id: row.id, at, link }] : [];
        }
        const change = changes.get(row.id);
        if (!change) return [];
        return [
          {
            kind: "company-change" as const,
            id: row.id,
            at,
            actor: change.actor,
            contactId: change.contactId,
            contactName: contactNames.get(change.contactId) ?? null,
            fromCompanyId: change.fromCompanyId,
            fromCompanyName: change.fromCompanyId
              ? (companyNames.get(change.fromCompanyId) ?? null)
              : null,
            toCompanyId: change.toCompanyId,
            toCompanyName: change.toCompanyId
              ? (companyNames.get(change.toCompanyId) ?? null)
              : null,
          },
        ];
      });
      const last = page.at(-1);
      return TimelinePage.parse({
        entries,
        nextCursor:
          rows.length > input.limit && last ? { at: iso(last.at), id: last.id } : null,
      });
    },
  });
}
