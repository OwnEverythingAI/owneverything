import { randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CreateTaskComment,
  DeleteTaskComment,
  ListTaskComments,
  TaskComment,
  TaskCommentMention,
  TaskCommentPage,
  TaskMentionCandidate,
  UpdateTaskComment,
} from "@owneverything/contracts";
import {
  ActionError,
  createNotifications,
  isManagedAgent,
  managedAgents,
  requireManagedAgentGrant,
  requireWorkspaceMember,
  resolveNotifications,
  workspaceMemberNames,
  workspaceMembersWithRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { ProjectCommentChanged } from "./index.ts";
import { projects, taskComments, tasks } from "./schema.ts";
import { projectJoin } from "./task-store.ts";

const MAX_CANDIDATES = 500;
const inlineAgentPattern =
  /(?:^|[^a-zA-Z0-9_:-])@(agent:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)/g;

/** Shortens display text for a single-line notification, stripping control characters. */
function clip(value: string, max: number) {
  const line =
    value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() || "Untitled";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function serializeComment(row: typeof taskComments.$inferSelect) {
  return TaskComment.parse({
    id: row.id,
    taskId: row.taskId,
    author: row.author,
    authorId: row.authorId,
    authorName: row.authorName,
    body: row.body,
    mentions: row.mentions,
    createdAt: row.createdAt.toISOString(),
    editedAt: row.editedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    version: row.version,
  });
}

/** Threaded issue comments with `@member` and `@agent:<slug>` mentions (ADR 0066). */
export function installComments({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const scope = (ctx: ActionContext) =>
    eq(taskComments.organizationId, ctx.organizationId);

  async function authorizeTask(taskId: string, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
    const [task] = await ctx.tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        number: tasks.number,
        title: tasks.title,
      })
      .from(tasks)
      .where(
        and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, taskId)),
      );
    if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
    if (await isManagedAgent(ctx))
      await requireManagedAgentGrant(ctx, "project", task.projectId, false);
    return task;
  }

  async function authorizeTaskWrite(taskId: string, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
    const [task] = await ctx.tx
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        number: tasks.number,
        title: tasks.title,
      })
      .from(tasks)
      .where(
        and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, taskId)),
      );
    if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
    if (await isManagedAgent(ctx))
      await requireManagedAgentGrant(ctx, "project", task.projectId, true);
    return task;
  }

  async function loadComment(id: string, ctx: ActionContext, lock = false) {
    const query = ctx.tx
      .select()
      .from(taskComments)
      .where(and(scope(ctx), eq(taskComments.id, id)));
    const [row] = await (lock ? query.for("update") : query);
    if (!row) throw new ActionError("NOT_FOUND", "Comment is unavailable");
    return row;
  }

  async function ownComment(id: string, ctx: ActionContext, lock = false) {
    const row = await loadComment(id, ctx, lock);
    const task = await authorizeTaskWrite(row.taskId, ctx);
    if (row.authorId !== ctx.actor.id)
      throw new ActionError(
        "FORBIDDEN",
        "Only the comment's author can change it",
      );
    if (row.deletedAt)
      throw new ActionError("INVALID_INPUT", "This comment was deleted");
    return { row, task };
  }

  async function activeRegisteredAgents(ctx: ActionContext) {
    const [eligibleOwners, agentRows] = await Promise.all([
      workspaceMembersWithRole(ctx.tx, ctx.organizationId, ["owner", "editor"]),
      ctx.tx
        .select({
          agentId: managedAgents.agentId,
          name: managedAgents.name,
          ownerUserId: managedAgents.ownerUserId,
        })
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, ctx.organizationId),
            eq(managedAgents.kind, "registered"),
            eq(managedAgents.enabled, true),
          ),
        )
        .orderBy(asc(managedAgents.name), asc(managedAgents.agentId)),
    ]);
    const ownerIds = new Set(eligibleOwners.map((m) => m.id));
    return agentRows.filter((agent) => ownerIds.has(agent.ownerUserId));
  }

  async function publishComment(
    ctx: ActionContext,
    row: typeof taskComments.$inferSelect,
    projectId: string,
    change: "created" | "edited" | "deleted",
    mentions: ReadonlyArray<{ id: string; kind: "user" | "agent" }>,
  ) {
    await bus.publish(
      {
        id: randomUUID(),
        organizationId: ctx.organizationId,
        aggregateId: row.id,
        type: ProjectCommentChanged.type,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload: ProjectCommentChanged.payload.parse({
          id: row.id,
          taskId: row.taskId,
          projectId,
          version: row.version,
          change,
          mentions: mentions.map((m) => ({ id: m.id, kind: m.kind })),
        }),
      },
      { tx: ctx.tx },
    );
  }

  actions.register("projects", {
    name: "projects.comment.list",
    description:
      "List a task's comments oldest first using a tuple (createdAt, id) cursor.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: ListTaskComments,
    output: TaskCommentPage,
    authorize: async (input, ctx) => {
      await authorizeTask(input.taskId, ctx);
    },
    handler: async (input, ctx) => {
      if (input.after) {
        const [found] = await ctx.tx
          .select({ id: taskComments.id })
          .from(taskComments)
          .where(
            and(
              scope(ctx),
              eq(taskComments.taskId, input.taskId),
              eq(taskComments.id, input.after),
            ),
          );
        if (!found)
          throw new ActionError("INVALID_INPUT", "Invalid comment cursor");
      }
      const afterPosition = input.after
        ? sql`(select c.created_at, c.id from ${taskComments} c where c.organization_id = ${ctx.organizationId} and c.task_id = ${input.taskId} and c.id = ${input.after})`
        : undefined;
      const rows = await ctx.tx
        .select()
        .from(taskComments)
        .where(
          and(
            scope(ctx),
            eq(taskComments.taskId, input.taskId),
            afterPosition
              ? sql`(${taskComments.createdAt}, ${taskComments.id}) > ${afterPosition}`
              : undefined,
          ),
        )
        .orderBy(asc(taskComments.createdAt), asc(taskComments.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(serializeComment),
        nextCursor: rows.length > input.limit ? page.at(-1)!.id : null,
        viewerId: ctx.actor.id,
      };
    },
  });

  actions.register("projects", {
    name: "projects.comment.mentionable",
    description:
      "List workspace members (when member:read is held) and active registered agents mentionable on a task.",
    permission: "project:read",
    mutation: false,
    riskTier: "read",
    input: z.strictObject({ taskId: z.uuid() }),
    output: z.array(TaskMentionCandidate),
    authorize: async (input, ctx) => {
      await authorizeTask(input.taskId, ctx);
    },
    handler: async (_input, ctx) => {
      const [members, agents] = await Promise.all([
        ctx.permissions.includes("member:read")
          ? workspaceMemberNames(ctx.tx, ctx.organizationId)
          : Promise.resolve([]),
        activeRegisteredAgents(ctx),
      ]);
      const memberCandidates = members
        .slice(0, MAX_CANDIDATES)
        .map((m) => ({ id: m.id, kind: "user" as const, name: m.name }));
      const agentCandidates = agents.slice(0, MAX_CANDIDATES).map((a) => ({
        id: a.agentId,
        kind: "agent" as const,
        name: a.name ?? a.agentId,
        detail: a.agentId,
      }));
      return [...memberCandidates, ...agentCandidates];
    },
  });

  actions.register("projects", {
    name: "projects.comment.create",
    description:
      "Add a comment to a task and notify mentioned workspace members and responsible owners of mentioned active agents.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: CreateTaskComment,
    output: TaskComment,
    touches: (_, c) => [{ module: "projects", type: "task", id: c.taskId }],
    authorize: async (input, ctx) => {
      await authorizeTaskWrite(input.taskId, ctx);
    },
    handler: async (input, ctx) => {
      const [task] = await ctx.tx
        .select({
          id: tasks.id,
          projectId: tasks.projectId,
          number: tasks.number,
          title: tasks.title,
          projectKey: projects.key,
        })
        .from(tasks)
        .innerJoin(projects, projectJoin)
        .where(
          and(
            eq(tasks.organizationId, ctx.organizationId),
            eq(tasks.id, input.taskId),
          ),
        );
      if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
      const identifier = `${task.projectKey}-${task.number}`;

      let authorName = "System";
      if (ctx.actor.kind === "user") {
        const [member] = await workspaceMemberNames(ctx.tx, ctx.organizationId, [
          ctx.actor.id,
        ]);
        authorName = member?.name ?? "Workspace member";
      } else if (ctx.actor.kind === "agent") {
        const [agent] = await ctx.tx
          .select({ name: managedAgents.name })
          .from(managedAgents)
          .where(
            and(
              eq(managedAgents.organizationId, ctx.organizationId),
              eq(managedAgents.agentId, ctx.actor.id),
            ),
          );
        authorName = agent?.name ?? ctx.actor.id;
      }

      const activeAgents = await activeRegisteredAgents(ctx);
      const activeAgentMap = new Map(
        activeAgents.map((agent) => [agent.agentId, agent]),
      );

      const uniqueExplicitIds = [...new Set(input.mentionIds)];
      const memberIdsToLookup = uniqueExplicitIds.filter(
        (id) => !activeAgentMap.has(id),
      );
      const memberMap = new Map(
        (
          await workspaceMemberNames(
            ctx.tx,
            ctx.organizationId,
            memberIdsToLookup,
          )
        ).map((m) => [m.id, m]),
      );

      const resolvedMentions = new Map<
        string,
        z.infer<typeof TaskCommentMention>
      >();
      for (const id of uniqueExplicitIds) {
        const agent = activeAgentMap.get(id);
        if (agent) {
          resolvedMentions.set(`agent:${agent.agentId}`, {
            id: agent.agentId,
            kind: "agent",
            name: agent.name ?? agent.agentId,
          });
          continue;
        }
        const member = memberMap.get(id);
        if (member) {
          resolvedMentions.set(`user:${member.id}`, {
            id: member.id,
            kind: "user",
            name: member.name,
          });
          continue;
        }
        throw new ActionError(
          "INVALID_INPUT",
          "Mentioned user or agent is not available in this workspace",
        );
      }

      for (const match of input.body.matchAll(inlineAgentPattern)) {
        const agentId = match[1]!;
        const agent = activeAgentMap.get(agentId);
        if (agent && !resolvedMentions.has(`agent:${agent.agentId}`)) {
          resolvedMentions.set(`agent:${agent.agentId}`, {
            id: agent.agentId,
            kind: "agent",
            name: agent.name ?? agent.agentId,
          });
        }
      }

      const mentions = [...resolvedMentions.values()];
      const [comment] = await ctx.tx
        .insert(taskComments)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          taskId: task.id,
          author: ctx.actor,
          authorId: ctx.actor.id,
          authorName,
          body: input.body,
          mentions,
        })
        .returning();

      const humanRecipients = mentions
        .filter((m) => m.kind === "user" && m.id !== ctx.actor.id)
        .map((m) => m.id);
      if (humanRecipients.length > 0) {
        await createNotifications(actions, ctx, {
          source: "projects",
          kind: "comment-mention",
          recipientIds: humanRecipients,
          title: clip(
            `${clip(authorName, 60)} mentioned you on ${identifier}`,
            120,
          ),
          summary: clip(task.title, 280),
          record: { module: "projects", type: "task", id: task.id },
          dedupKey: `task-comment:${comment!.id}`,
        });
      }

      for (const mention of mentions) {
        if (mention.kind !== "agent") continue;
        const agent = activeAgentMap.get(mention.id);
        if (!agent || agent.ownerUserId === ctx.actor.id) continue;
        await createNotifications(actions, ctx, {
          source: "projects",
          kind: "agent-mention",
          recipientIds: [agent.ownerUserId],
          title: clip(
            `${clip(authorName, 60)} mentioned @${agent.agentId} on ${identifier}`,
            120,
          ),
          summary: clip(task.title, 280),
          record: { module: "projects", type: "task", id: task.id },
          dedupKey: `task-comment:${comment!.id}:agent:${agent.agentId}`,
        });
      }

      await publishComment(ctx, comment!, task.projectId, "created", mentions);
      return serializeComment(comment!);
    },
  });

  actions.register("projects", {
    name: "projects.comment.update",
    description:
      "Edit your own non-deleted comment with its expected version.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: UpdateTaskComment,
    output: TaskComment,
    touches: (_, c) => [{ module: "projects", type: "task", id: c.taskId }],
    authorize: async (input, ctx) => {
      await ownComment(input.id, ctx);
    },
    handler: async (input, ctx) => {
      const { row, task } = await ownComment(input.id, ctx, true);
      if (row.version !== input.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Comment changed; refresh before editing",
        );
      const [updated] = await ctx.tx
        .update(taskComments)
        .set({
          body: input.body,
          editedAt: new Date(),
          version: row.version + 1,
        })
        .where(and(scope(ctx), eq(taskComments.id, row.id)))
        .returning();
      await publishComment(
        ctx,
        updated!,
        task.projectId,
        "edited",
        row.mentions,
      );
      return serializeComment(updated!);
    },
  });

  actions.register("projects", {
    name: "projects.comment.delete",
    description:
      "Delete your own comment, leaving a tombstone and resolving any comment mention notifications.",
    permission: "project:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: DeleteTaskComment,
    output: TaskComment,
    touches: (_, c) => [{ module: "projects", type: "task", id: c.taskId }],
    authorize: async (input, ctx) => {
      await ownComment(input.id, ctx);
    },
    handler: async (input, ctx) => {
      const { row, task } = await ownComment(input.id, ctx, true);
      if (row.version !== input.expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Comment changed; refresh before deleting",
        );
      const dedupKeys: string[] = [];
      if (row.mentions.some((m) => m.kind === "user" && m.id !== row.authorId))
        dedupKeys.push(`task-comment:${row.id}`);
      for (const mention of row.mentions) {
        if (mention.kind === "agent") {
          dedupKeys.push(`task-comment:${row.id}:agent:${mention.id}`);
        }
      }
      const [updated] = await ctx.tx
        .update(taskComments)
        .set({
          body: "",
          mentions: [],
          deletedAt: new Date(),
          version: row.version + 1,
        })
        .where(and(scope(ctx), eq(taskComments.id, row.id)))
        .returning();
      if (dedupKeys.length > 0) {
        await resolveNotifications(actions, ctx, {
          source: "projects",
          dedupKeys,
        });
      }
      await publishComment(ctx, updated!, task.projectId, "deleted", []);
      return serializeComment(updated!);
    },
  });
}
