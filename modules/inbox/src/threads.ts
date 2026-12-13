import { randomUUID } from "node:crypto";
import { and, eq, lt, ilike, desc, or, isNull, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  contacts,
  isWorkspaceMember,
  type ServerPlugin,
} from "@owneverything/core";
import {
  InboxChange,
  InboxId,
  InboxResult,
  InboxThread,
  InboxThreadDetail,
  ProjectRecord,
  TaskRecord,
  TicketRecord,
} from "@owneverything/contracts";
import { mailboxes, threads, messages, replies } from "./schema.ts";
import {
  accessForActor,
  actorMailboxUserId,
  changed,
  conflict,
  now,
  threadForActor,
} from "./access.ts";
export function installThreads({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("inbox", {
    name: "inbox.thread.list",
    description:
      "Search stored conversations in a mailbox you can access, with ID pagination.",
    permission: "inbox:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({
      mailboxId: z.uuid(),
      query: z.string().max(200).default(""),
      status: z.enum(["open", "waiting", "resolved"]).optional(),
      assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
      after: z.object({ id: z.uuid(), updatedAt: z.iso.datetime() }).optional(),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.array(InboxThread),
    authorize: async (i, c) => {
      await accessForActor(i.mailboxId, c);
    },
    handler: async (i, c) => {
      const q = i.query.replace(/[\\%_]/g, "\\$&");
      return c.tx
        .select()
        .from(threads)
        .where(
          and(
            eq(threads.organizationId, c.organizationId),
            eq(threads.mailboxId, i.mailboxId),
            i.after
              ? or(
                  lt(threads.updatedAt, i.after.updatedAt),
                  and(
                    eq(threads.updatedAt, i.after.updatedAt),
                    lt(threads.id, i.after.id),
                  ),
                )
              : undefined,
            i.status ? eq(threads.status, i.status) : undefined,
            i.assignment === "mine"
              ? eq(threads.assigneeId, c.actor.id)
              : i.assignment === "unassigned"
                ? isNull(threads.assigneeId)
                : undefined,
            q
              ? or(
                  ilike(threads.subject, `%${q}%`),
                  ilike(threads.snippet, `%${q}%`),
                )
              : undefined,
          ),
        )
        .orderBy(desc(threads.updatedAt), desc(threads.id))
        .limit(i.limit);
    },
  });
  actions.register("inbox", {
    name: "inbox.thread.listForRecord",
    description:
      "List conversations in accessible mailboxes linked to a CRM company or matching a contact's stored email.",
    permission: "inbox:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({
      recordModule: z.literal("crm"),
      recordType: z.enum(["company", "contact"]),
      recordId: z.uuid(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    output: z.array(InboxThread),
    authorize: async (_i, c) => {
      await actorMailboxUserId(c, false);
    },
    handler: async (i, c) => {
      const userId = await actorMailboxUserId(c, false);
      const accessibleMailboxes = (
        await c.tx
          .select({
            id: mailboxes.id,
            ownerId: mailboxes.ownerId,
            memberIds: mailboxes.memberIds,
          })
          .from(mailboxes)
          .where(eq(mailboxes.organizationId, c.organizationId))
      )
        .filter((m) => m.ownerId === userId || m.memberIds.includes(userId))
        .map((m) => m.id);
      if (!accessibleMailboxes.length) return [];

      const limit = i.limit ?? 25;
      if (i.recordType === "company") {
        const rows = await c.tx
          .select()
          .from(threads)
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              inArray(threads.mailboxId, accessibleMailboxes),
              eq(threads.companyId, i.recordId),
            ),
          )
          .orderBy(desc(threads.updatedAt), desc(threads.id))
          .limit(limit);
        return rows.map((row) => InboxThread.parse(row));
      }

      if (!c.permissions.includes("person:read")) {
        return [];
      }
      const [contact] = await c.tx
        .select({ email: contacts.email })
        .from(contacts)
        .where(
          and(
            eq(contacts.organizationId, c.organizationId),
            eq(contacts.id, i.recordId),
          ),
        );
      const email = contact?.email?.trim().toLowerCase();
      if (!email) return [];

      const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = `(^|[\\s,<;"'])${escaped}($|[\\s,>;"'])`;
      const rows = await c.tx
        .select()
        .from(threads)
        .where(
          and(
            eq(threads.organizationId, c.organizationId),
            inArray(threads.mailboxId, accessibleMailboxes),
            sql`exists (
              select 1 from ${messages} m
              where m.organization_id = ${c.organizationId}
                and m.thread_id = ${threads.id}
                and m.deleted = false
                and (m."from" ~* ${pattern} or m."to" ~* ${pattern})
            )`,
          ),
        )
        .orderBy(desc(threads.updatedAt), desc(threads.id))
        .limit(limit);
      return rows.map((row) => InboxThread.parse(row));
    },
  });
  actions.register("inbox", {
    name: "inbox.thread.get",
    description:
      "Read a conversation and the latest 100 retained messages and reply records; never grants access to linked business records.",
    permission: "inbox:read",
    mutation: false,
    riskTier: "read",
    input: InboxId,
    output: InboxThreadDetail,
    authorize: async (i, c) => {
      await threadForActor(i.id, c);
    },
    handler: async (i, c) => {
      const { t, m } = await threadForActor(i.id, c);
      return {
        mailboxProvider: m.provider,
        thread: InboxThread.parse(t),
        messages: (
          await c.tx
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.organizationId, c.organizationId),
                eq(messages.threadId, t.id),
              ),
            )
            .orderBy(desc(messages.sentAt), desc(messages.id))
            .limit(100)
        ).reverse(),
        replies: await c.tx
          .select()
          .from(replies)
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.threadId, t.id),
            ),
          )
          .orderBy(desc(replies.createdAt))
          .limit(100),
      };
    },
  });
  const fields = z.strictObject({
    status: z.enum(["open", "waiting", "resolved"]).optional(),
    assigneeId: z.string().min(1).max(200).nullable().optional(),
    companyId: z.uuid().nullable().optional(),
    projectId: z.uuid().nullable().optional(),
    ticketId: z.uuid().nullable().optional(),
  });
  actions.register("inbox", {
    name: "inbox.thread.update",
    description:
      "Triage and manually link a conversation; linked records retain their own authorization.",
    permission: "inbox:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: InboxChange.extend(fields.shape),
    output: InboxResult,
    authorize: async (i, c) => {
      await threadForActor(i.id, c, true);
    },
    handler: async (i, c) => {
      const { t, m } = await threadForActor(i.id, c, true, true);
      if (t.version !== i.expectedVersion) throw conflict();
      const nextAssigneeId =
        i.assigneeId !== undefined ? i.assigneeId : t.assigneeId;
      const nextCompanyId =
        i.companyId !== undefined ? i.companyId : t.companyId;
      const nextProjectId =
        i.projectId !== undefined ? i.projectId : t.projectId;
      const nextTicketId = i.ticketId !== undefined ? i.ticketId : t.ticketId;
      if (
        i.assigneeId !== undefined &&
        nextAssigneeId &&
        (!(m.ownerId === nextAssigneeId || m.memberIds.includes(nextAssigneeId)) ||
          !(await isWorkspaceMember(c.tx, c.organizationId, nextAssigneeId)))
      )
        throw new ActionError(
          "INVALID_INPUT",
          "Assign a current member with mailbox access",
        );
      if (nextCompanyId && nextCompanyId !== t.companyId)
        await actions.invoke("crm.company.get", { id: nextCompanyId }, c);
      if (
        nextProjectId &&
        (nextProjectId !== t.projectId || nextCompanyId !== t.companyId)
      ) {
        const p = ProjectRecord.parse(
          await actions.invoke("projects.project.get", { id: nextProjectId }, c),
        );
        if (p.companyId && p.companyId !== nextCompanyId)
          throw new ActionError(
            "INVALID_INPUT",
            "Choose the project's company",
          );
      }
      if (
        nextTicketId &&
        (nextTicketId !== t.ticketId ||
          nextCompanyId !== t.companyId ||
          nextProjectId !== t.projectId)
      ) {
        const ticket = TicketRecord.parse(
          await actions.invoke("support.ticket.get", { id: nextTicketId }, c),
        );
        if (
          ticket.companyId !== nextCompanyId ||
          ticket.projectId !== nextProjectId
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Ticket company and project must match the conversation",
          );
      }
      if (t.taskId && nextProjectId !== t.projectId)
        throw new ActionError(
          "INVALID_INPUT",
          "A conversation with a linked task must retain its project",
        );
      await c.tx
        .update(threads)
        .set({
          ...(i.status !== undefined ? { status: i.status } : {}),
          ...(i.assigneeId !== undefined ? { assigneeId: i.assigneeId } : {}),
          ...(i.companyId !== undefined ? { companyId: i.companyId } : {}),
          ...(i.projectId !== undefined ? { projectId: i.projectId } : {}),
          ...(i.ticketId !== undefined ? { ticketId: i.ticketId } : {}),
          version: t.version + 1,
          updatedAt: now(),
        })
        .where(
          and(
            eq(threads.organizationId, c.organizationId),
            eq(threads.id, t.id),
          ),
        );
      return changed(bus, c, t.id, "triage", t.version + 1);
    },
  });
  for (const kind of ["Ticket", "Task"] as const)
    actions.register("inbox", {
      name: `inbox.thread.create${kind}`,
      description: `Create a linked ${kind.toLowerCase()} from the exact reviewed title and description atomically. This shares that content under the target module's access rules.`,
      permission: "inbox:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: InboxChange.extend({
        title: z.string().trim().min(1).max(200),
        description: z.string().max(4000),
      }),
      output: InboxResult,
      authorize: async (i, c) => {
        await threadForActor(i.id, c, true);
        if (
          !c.permissions.includes(
            kind === "Ticket" ? "support:write" : "project:write",
          )
        )
          throw new ActionError("FORBIDDEN", "Missing target write permission");
      },
      handler: async (i, c) => {
        const { t } = await threadForActor(i.id, c, true, true);
        if (t.version !== i.expectedVersion) throw conflict();
        if (kind === "Ticket" ? t.ticketId : t.taskId)
          throw new ActionError(
            "CONFLICT",
            "This conversation already has a linked result",
          );
        let id: string;
        if (kind === "Ticket")
          id = TicketRecord.parse(
            await actions.invoke(
              "support.ticket.create",
              {
                subject: i.title,
                description: i.description,
                companyId: t.companyId,
                projectId: t.projectId,
              },
              c,
            ),
          ).id;
        else {
          if (!t.projectId)
            throw new ActionError("INVALID_INPUT", "Link a project first");
          id = TaskRecord.parse(
            await actions.invoke(
              "projects.task.create",
              {
                title: i.title,
                description: i.description,
                projectId: t.projectId,
              },
              c,
            ),
          ).id;
        }
        await c.tx
          .update(threads)
          .set({
            ...(kind === "Ticket" ? { ticketId: id } : { taskId: id }),
            version: t.version + 1,
            updatedAt: now(),
          })
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.id, t.id),
            ),
          );
        return changed(bus, c, t.id, kind.toLowerCase(), t.version + 1);
      },
    });
}
