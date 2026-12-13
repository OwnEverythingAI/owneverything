import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, ilike, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  companies,
  hasEmailOutboundPort,
  isSendBarrierActive,
  isWorkspaceMember,
  requireWorkspaceMember,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  AddTicketNote,
  ListTicketNotes,
  ListTickets,
  RecordTicketReply,
  TicketAssignment,
  TicketAssignmentInput,
  TicketNote,
  TicketRecord,
  TicketRequest,
  TicketRoute,
  TicketRoutingInput,
  TicketTemplate,
  UpdateTicket,
  ListRecords,
  ProjectRecord,
  SupportProject,
} from "@owneverything/contracts";
import { prompts } from "./ask-ai.ts";
import { manifest } from "./index.ts";
import { migrateSupport } from "./migrate.ts";
import { messages, tickets, notes } from "./schema.ts";
import { installBulkTickets } from "./bulk-tickets.ts";
import {
  currentDesk,
  installDeskConfiguration,
  lockDesk,
  slaPolicyFor,
  workflowFor,
  workflowStatus,
} from "./desk.ts";
import { dueDates, emptySla, pickSla, withCategory, withPolicy } from "./sla.ts";
import {
  eventPublisher,
  inWorkspace,
  loadTicket,
  notifyAssignee,
  present,
  slaCondition,
} from "./store.ts";
import { installMerging } from "./merge.ts";
import { installCannedReplies } from "./canned-replies.ts";
import { installDashboard } from "./dashboard.ts";
import { installTicketStats } from "./ticket-stats.ts";
import { installTicketSearch } from "./ticket-search.ts";
import { installMessages } from "./messages.ts";
import { installEmailWorkerActions } from "./email-worker-actions.ts";
import { runSupportEmailOnce } from "./email-worker.ts";
import type { SupportEmailConfig } from "./email.ts";
export type { SupportEmailConfig, SupportRolePermissions } from "./email.ts";

/** Records a ticket mutation touched (ADR 0060): the ticket and its company. */
const ticketTouches = (
  _: unknown,
  ticket: { id: string; companyId: string | null },
) => [
  { module: "support", type: "ticket", id: ticket.id },
  ticket.companyId ? { module: "crm", type: "company", id: ticket.companyId } : null,
];

/**
 * Support with its email channel (ADR 0080). Pass the installation's role map
 * so the reply worker can recheck a sender's current grants; without it
 * everything works except sending.
 */
export const createSupportServerPlugin = (
  config: SupportEmailConfig = {},
): ServerPlugin => ({
  manifest,
  migrate: migrateSupport,
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  install(context) {
    const { actions, bus } = context;
    for (const prompt of prompts) context.prompts?.register("support", prompt);
    installBulkTickets(context);
    installDeskConfiguration(context);
    installMerging(context);
    installCannedReplies(context);
    installDashboard(context);
    installTicketStats(context);
    installTicketSearch(context);
    installEmailWorkerActions(context, config, installMessages(context, config));
    context.workers?.register(manifest.name, {
      id: "email-replies",
      description: "Send queued Support email replies.",
      idleIntervalMs: 2000,
      busyIntervalMs: 250,
      wakeActions: [
        "workspace.suppression.reconcile",
        "workspace.email.barrier.clear",
      ],
      readiness({ ports }) {
        if (!config.rolePermissions)
          return {
            ready: false,
            reason: "Support was composed without the installation role map",
          };
        if (!hasEmailOutboundPort(ports))
          return { ready: false, reason: "No email adapter is composed" };
        return { ready: true };
      },
      async nextWakeAt({ db, organizationId, ports }) {
        if (!config.rolePermissions || !hasEmailOutboundPort(ports)) {
          return null;
        }
        if (!(await isSendBarrierActive(db, organizationId))) {
          const [queued] = await db
            .select({ id: messages.id })
            .from(messages)
            .where(
              and(
                eq(messages.organizationId, organizationId),
                eq(messages.status, "queued"),
              ),
            )
            .limit(1);
          if (queued) return new Date(0);
        }

        const [row] = await db
          .select({
            nextLease: sql<string | null>`min(${messages.leaseExpiresAt})`,
          })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, organizationId),
              eq(messages.status, "sending"),
              isNotNull(messages.leaseExpiresAt),
            ),
          );
        if (!row?.nextLease) return null;
        const ms = Date.parse(row.nextLease);
        return Number.isNaN(ms) ? null : new Date(ms);
      },
      runOnce: ({ runtime, db, ports, organizationId, signal }) =>
        runSupportEmailOnce({ runtime, db, ports }, organizationId, { signal }),
    });
    const publish = eventPublisher(bus);
    const hasProjects = () => Boolean(actions.plugins.get("projects"));
    async function links(
      input: Pick<z.infer<typeof TicketRequest>, "companyId" | "projectId">,
      ctx: ActionContext,
    ) {
      if (input.companyId) {
        const [row] = await ctx.tx
          .select({ id: companies.id })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, input.companyId),
            ),
          );
        if (!row)
          throw new ActionError(
            "INVALID_INPUT",
            "Company is not available in this workspace",
          );
      }
      if (input.projectId) {
        if (!hasProjects())
          throw new ActionError(
            "INVALID_INPUT",
            "Projects is not enabled; remove the project link to save",
          );
        const project = ProjectRecord.nullable().parse(
          await actions.invoke(
            "projects.project.get",
            { id: input.projectId },
            ctx,
          ),
        );
        if (!project)
          throw new ActionError(
            "INVALID_INPUT",
            "Project is not available in this workspace",
          );
        if (project.companyId && project.companyId !== input.companyId)
          throw new ActionError(
            "INVALID_INPUT",
            "Choose the project's company for this ticket",
          );
      }
    }
    async function member(id: string | null | undefined, ctx: ActionContext) {
      if (!id) return;
      if (!(await isWorkspaceMember(ctx.tx, ctx.organizationId, id)))
        throw new ActionError(
          "INVALID_INPUT",
          "Choose an assignee with access to this workspace",
        );
    }
    actions.register("support", {
      name: "support.intake.template",
      description:
        "Choose initial description and priority. Override for customer ticket templates.",
      permission: "support:write",
      mutation: false,
      riskTier: "read",
      input: TicketRequest,
      output: TicketTemplate,
      handler: async (input) => ({
        key: "support.standard",
        version: "1",
        description:
          input.description ||
          "What happened?\n\nWhat did you expect?\n\nSteps to reproduce",
        priority: "normal",
      }),
    });
    actions.register("support", {
      name: "support.intake.route",
      description:
        "Choose the intake queue. Override for customer routing rules.",
      permission: "support:write",
      mutation: false,
      riskTier: "read",
      input: TicketRoutingInput,
      output: TicketRoute,
      handler: async () => ({ queue: "General" }),
    });
    actions.register("support", {
      name: "support.intake.assign",
      description:
        "Choose an initial workspace assignee or null. Keeps a requested assignee; otherwise applies the first matching configured rule (fixed or per-queue round-robin), skipping people who are no longer members. Override independently of routing.",
      permission: "support:write",
      mutation: false,
      riskTier: "read",
      input: TicketAssignmentInput,
      output: TicketAssignment,
      handler: async (input, ctx) => {
        if (input.assigneeId)
          return { assigneeId: input.assigneeId, rule: "requested" as const };
        const { content } = await currentDesk(ctx);
        const queue = input.route.queue;
        const rule = content.assignmentRules.find(
          (entry) => entry.queue === null || entry.queue === queue,
        );
        const none = { assigneeId: null, rule: "none" as const };
        if (!rule) return none;
        if (rule.kind === "fixed")
          return (await isWorkspaceMember(
            ctx.tx,
            ctx.organizationId,
            rule.assigneeId,
          ))
            ? { assigneeId: rule.assigneeId, rule: "fixed" as const }
            : none;
        // Serialize round-robin choices per queue; the cursor is the last ticket it assigned.
        await ctx.tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["support.round-robin", ctx.organizationId, queue])}, 0))`,
        );
        const [last] = await ctx.tx
          .select({ assigneeId: tickets.assigneeId })
          .from(tickets)
          .where(
            and(
              inWorkspace(ctx),
              eq(tickets.queue, queue),
              sql`${tickets.policy}->'assignment'->>'rule' = 'round_robin'`,
            ),
          )
          .orderBy(desc(tickets.createdAt), desc(tickets.id))
          .limit(1);
        const start = last?.assigneeId
          ? rule.memberIds.indexOf(last.assigneeId) + 1
          : 0;
        for (let step = 0; step < rule.memberIds.length; step++) {
          const candidate =
            rule.memberIds[(start + step) % rule.memberIds.length]!;
          if (await isWorkspaceMember(ctx.tx, ctx.organizationId, candidate))
            return { assigneeId: candidate, rule: "round_robin" as const };
        }
        return none;
      },
    });
    actions.register("support", {
      name: "support.ticket.create",
      description:
        "Create a ticket through template, routing and assignment policies atomically, in its queue's default status, with SLA due times from the desk configuration.",
      permission: "support:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: TicketRequest,
      output: TicketRecord,
      touches: ticketTouches,
      handler: async (input, ctx) => {
        await lockDesk(ctx, "shared");
        await links(input, ctx);
        await member(input.assigneeId, ctx);
        const template = TicketTemplate.parse(
          await actions.invoke("support.intake.template", input, ctx),
        );
        const route = TicketRoute.parse(
          await actions.invoke(
            "support.intake.route",
            { ...input, template },
            ctx,
          ),
        );
        const assignment = TicketAssignment.parse(
          await actions.invoke(
            "support.intake.assign",
            { ...input, template, route },
            ctx,
          ),
        );
        await member(assignment.assigneeId, ctx);
        const { content, reference } = await currentDesk(ctx);
        const workflow = workflowFor(content, route.queue);
        const status = workflowStatus(
          workflow,
          workflow.defaultStatus,
          route.queue,
        );
        const now = new Date().toISOString();
        const slaPolicy = slaPolicyFor(
          content,
          reference,
          route.queue,
          template.priority,
        );
        const [row] = await ctx.tx
          .insert(tickets)
          .values({
            subject: input.subject,
            companyId: input.companyId,
            projectId: input.projectId,
            requesterEmail: input.requesterEmail?.toLowerCase() ?? null,
            channel: input.channel ?? "internal",
            description: template.description,
            priority: template.priority,
            queue: route.queue,
            assigneeId: assignment.assigneeId,
            id: randomUUID(),
            organizationId: ctx.organizationId,
            status: status.key,
            statusCategory: status.category,
            createdAt: now,
            updatedAt: now,
            createdBy: ctx.actor,
            policy: { template, route, assignment, configuration: reference },
            ...emptySla,
            slaPolicy,
            ...dueDates(now, slaPolicy, 0),
          })
          .returning();
        const result = present(row!);
        await notifyAssignee(
          actions,
          ctx,
          result,
          "assigned",
          "A ticket was assigned to you",
          `assigned:${result.id}:v${result.version}`,
        );
        await publish(
          "support.ticket.created",
          result.id,
          {
            id: result.id,
            companyId: result.companyId,
            projectId: result.projectId,
            queue: result.queue,
          },
          ctx,
        );
        return result;
      },
    });
    actions.register("support", {
      name: "support.ticket.update",
      description:
        "Edit ticket fields with an expected version, preserving original intake policy. The status must belong to the queue's workflow; priority or queue changes recompute SLA due times, and pending, resolved or closed statuses pause or stop them.",
      permission: "support:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: UpdateTicket,
      output: TicketRecord,
      touches: ticketTouches,
      handler: async (
        { id, expectedVersion, status: requestedStatus, ...fields },
        ctx,
      ) => {
        await lockDesk(ctx, "shared");
        const current = await loadTicket(ctx, id, true).catch(() => null);
        if (!current || current.version !== expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "Ticket missing or changed; refresh before saving",
          );
        const nextCompanyId =
          fields.companyId === undefined ? current.companyId : fields.companyId;
        const nextProjectId =
          fields.projectId === undefined ? current.projectId : fields.projectId;
        if (fields.companyId !== undefined && fields.companyId !== null)
          await links({ companyId: fields.companyId, projectId: null }, ctx);
        if (
          nextProjectId &&
          (fields.projectId !== undefined || fields.companyId !== undefined) &&
          (fields.projectId !== undefined || hasProjects())
        )
          await links(
            { companyId: nextCompanyId, projectId: nextProjectId },
            ctx,
          );
        if (fields.assigneeId !== undefined)
          await member(fields.assigneeId, ctx);
        const nextQueue = fields.queue ?? current.queue;
        const nextPriority = fields.priority ?? current.priority;
        const nextStatus = requestedStatus ?? current.status;
        const { content, reference } = await currentDesk(ctx);
        const status = workflowStatus(
          workflowFor(content, nextQueue),
          nextStatus,
          nextQueue,
        );
        if (current.mergedIntoId && status.key !== current.status)
          throw new ActionError(
            "INVALID_INPUT",
            "Unmerge this ticket before changing its status",
          );
        const now = new Date().toISOString();
        let sla = withCategory(
          pickSla(current),
          status.category,
          now,
          current.createdAt,
        );
        if (
          nextPriority !== current.priority ||
          nextQueue !== current.queue
        )
          sla = withPolicy(
            sla,
            slaPolicyFor(content, reference, nextQueue, nextPriority),
            current.createdAt,
          );
        const [row] = await ctx.tx
          .update(tickets)
          .set({
            ...(fields.subject !== undefined ? { subject: fields.subject } : {}),
            ...(fields.description !== undefined
              ? { description: fields.description }
              : {}),
            ...(fields.companyId !== undefined
              ? { companyId: fields.companyId }
              : {}),
            ...(fields.projectId !== undefined
              ? { projectId: fields.projectId }
              : {}),
            ...(fields.priority !== undefined
              ? { priority: fields.priority }
              : {}),
            ...(fields.queue !== undefined ? { queue: fields.queue } : {}),
            ...(fields.assigneeId !== undefined
              ? { assigneeId: fields.assigneeId }
              : {}),
            ...(fields.requesterEmail !== undefined
              ? {
                  requesterEmail: fields.requesterEmail?.toLowerCase() ?? null,
                  // A contact matched on the old address no longer applies.
                  ...(fields.requesterEmail?.toLowerCase() !==
                  current.requesterEmail
                    ? { requesterContactId: null }
                    : {}),
                }
              : {}),
            status: status.key,
            statusCategory: status.category,
            ...sla,
            updatedAt: now,
            version: sql`${tickets.version} + 1`,
          })
          .where(
            and(
              inWorkspace(ctx),
              eq(tickets.id, id),
              eq(tickets.version, expectedVersion),
            ),
          )
          .returning();
        const result = present(row!);
        if (result.assigneeId !== current.assigneeId)
          await notifyAssignee(
            actions,
            ctx,
            result,
            "assigned",
            "A ticket was assigned to you",
            `assigned:${result.id}:v${result.version}`,
          );
        await publish(
          "support.ticket.changed",
          id,
          { id, version: result.version },
          ctx,
        );
        return result;
      },
    });
    actions.register("support", {
      name: "support.ticket.recordReply",
      description:
        "Record that the desk responded to the customer (meets the first-response target) or that the customer replied (applies the queue's reopen rule to pending and resolved tickets). Never sends a message.",
      permission: "support:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: RecordTicketReply,
      output: TicketRecord,
      touches: ticketTouches,
      handler: async ({ id, expectedVersion, direction }, ctx) => {
        await lockDesk(ctx, "shared");
        const current = await loadTicket(ctx, id, true);
        if (current.version !== expectedVersion)
          throw new ActionError(
            "CONFLICT",
            "Ticket changed; refresh before recording the reply",
          );
        if (current.mergedIntoId)
          throw new ActionError(
            "INVALID_INPUT",
            "This ticket is merged; record replies on the ticket it was merged into",
          );
        const now = new Date().toISOString();
        let patch: Partial<typeof tickets.$inferInsert> | null = null;
        if (direction === "agent" && !current.firstRespondedAt)
          patch = { firstRespondedAt: now };
        if (direction === "customer") {
          const { content } = await currentDesk(ctx);
          const workflow = workflowFor(content, current.queue);
          if (
            workflow.reopenStatus &&
            (current.statusCategory === "pending" ||
              current.statusCategory === "resolved")
          ) {
            const status = workflowStatus(
              workflow,
              workflow.reopenStatus,
              current.queue,
            );
            patch = {
              status: status.key,
              statusCategory: status.category,
              ...withCategory(
                pickSla(current),
                status.category,
                now,
                current.createdAt,
              ),
            };
          }
        }
        if (!patch) return present(current);
        const [row] = await ctx.tx
          .update(tickets)
          .set({
            ...patch,
            updatedAt: now,
            version: sql`${tickets.version} + 1`,
          })
          .where(and(inWorkspace(ctx), eq(tickets.id, id)))
          .returning();
        const result = present(row!);
        await publish(
          "support.ticket.changed",
          id,
          { id, version: result.version },
          ctx,
        );
        return result;
      },
    });
    actions.register("support", {
      name: "support.ticket.get",
      description: "Read one workspace ticket.",
      permission: "support:read",
      mutation: false,
      riskTier: "read",
      input: z.strictObject({ id: z.uuid() }),
      output: TicketRecord,
      handler: async ({ id }, ctx) => present(await loadTicket(ctx, id)),
    });
    actions.register("support", {
      name: "support.ticket.list",
      description:
        "List tickets by ID with server-side search and filters, including status category and stored SLA state; use after to paginate. Each row is a full record with its desk policy; to find tickets, support.ticket.search returns smaller rows, newest first.",
      permission: "support:read",
      mutation: false,
      riskTier: "read",
      // One way to find tickets on the Personal AI surface (ADR 0076).
      personalAiCallable: false,
      input: ListTickets,
      output: z.array(TicketRecord),
      handler: async (input, ctx) => {
        if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
        if (input.assignment === "mine" && ctx.actor.kind !== "user")
          throw new ActionError(
            "FORBIDDEN",
            "My tickets requires a current workspace member",
          );
        const query = input.query?.replace(/[\\%_]/g, "\\$&");
        const rows = await ctx.tx
          .select()
          .from(tickets)
          .where(
            and(
              inWorkspace(ctx),
              input.after ? gt(tickets.id, input.after) : undefined,
              input.status ? eq(tickets.status, input.status) : undefined,
              input.statusCategory
                ? eq(tickets.statusCategory, input.statusCategory)
                : undefined,
              input.sla ? slaCondition(input.sla, new Date()) : undefined,
              input.priority ? eq(tickets.priority, input.priority) : undefined,
              input.assignment === "mine"
                ? eq(tickets.assigneeId, ctx.actor.id)
                : undefined,
              input.assignment === "unassigned"
                ? isNull(tickets.assigneeId)
                : undefined,
              input.queue ? eq(tickets.queue, input.queue) : undefined,
              input.companyId
                ? eq(tickets.companyId, input.companyId)
                : undefined,
              input.projectId
                ? eq(tickets.projectId, input.projectId)
                : undefined,
              query
                ? or(
                    ilike(tickets.subject, `%${query}%`),
                    ilike(tickets.description, `%${query}%`),
                  )
                : undefined,
            ),
          )
          .orderBy(tickets.id)
          .limit(input.limit);
        return rows.map(present);
      },
    });
    actions.register("support", {
      name: "support.note.create",
      description:
        "Append an internal note. Never sends a message to a customer.",
      permission: "support:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      input: AddTicketNote,
      output: TicketNote,
      touches: (_, note) => [{ module: "support", type: "ticket", id: note.ticketId }],
      handler: async (input, ctx) => {
        await loadTicket(ctx, input.ticketId);
        const [row] = await ctx.tx
          .insert(notes)
          .values({
            ...input,
            id: randomUUID(),
            organizationId: ctx.organizationId,
            author: ctx.actor,
            createdAt: new Date().toISOString(),
          })
          .returning();
        const result = TicketNote.parse(row);
        await publish(
          "support.note.created",
          input.ticketId,
          { id: result.id, ticketId: input.ticketId },
          ctx,
        );
        return result;
      },
    });
    actions.register("support", {
      name: "support.note.list",
      description:
        "List internal notes by ID; use after to paginate, display by createdAt.",
      permission: "support:read",
      mutation: false,
      riskTier: "read",
      input: ListTicketNotes,
      output: z.array(TicketNote),
      handler: async (input, ctx) => {
        await loadTicket(ctx, input.ticketId);
        return ctx.tx
          .select()
          .from(notes)
          .where(
            and(
              eq(notes.organizationId, ctx.organizationId),
              eq(notes.ticketId, input.ticketId),
              input.after ? gt(notes.id, input.after) : undefined,
            ),
          )
          .orderBy(notes.id)
          .limit(input.limit);
      },
    });
    actions.register("support", {
      name: "support.project.list",
      description:
        "List project link options when Projects is installed and the principal can read projects.",
      permission: "support:read",
      mutation: false,
      riskTier: "read",
      managedAgentCallable: false,
      input: ListRecords,
      output: z.array(SupportProject),
      handler: async (input, ctx) =>
        !hasProjects() || !ctx.permissions.includes("project:read")
          ? []
          : z
              .array(SupportProject)
              .parse(await actions.invoke("projects.project.list", input, ctx)),
    });
  },
});

/** Support without a role map: the email channel records mail but cannot send. */
export const serverPlugin: ServerPlugin = createSupportServerPlugin();
