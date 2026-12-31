import { prompts } from "./ask-ai.ts";
import { standardOnboardingTemplate } from "./onboarding-template.ts";
import { installTaskCalendar } from "./task-calendar-query.ts";
import { installTaskStats } from "./task-stats.ts";
import { installProjectQuery } from "./project-query.ts";
import { installBulkTasks } from "./bulk-tasks.ts";
import { installTaskQueries } from "./task-query.ts";
import { installLabels } from "./labels.ts";
import { installTaskDetails } from "./task-details.ts";
import { installWorkflows, projectWorkflow, workflowStatus } from "./workflow.ts";
import { installCycles } from "./cycles.ts";
import { installMilestones } from "./milestones.ts";
import { installTriage } from "./triage.ts";
import { installComments } from "./comments.ts";
import {
  checkBlockers,
  checkCycle,
  checkLabels,
  checkMilestone,
  checkParent,
  claimProjectKey,
  lockRelations,
  readTask,
  readTasks,
  replaceBlockers,
  replaceLabels,
  taskChanges,
} from "./task-store.ts";
import {
  installOnboardingConfiguration,
  onboardingConfigurationKey,
} from "./configuration.ts";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  currentConfiguration,
  ActionError,
  companies,
  isWorkspaceMember,
  isManagedAgent,
  requireManagedAgentGrant,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  CreateProject,
  UpdateProject,
  ProjectRecord,
  CreateTask,
  UpdateTask,
  TaskRecord,
  ListTasks,
  ListProjects,
  OnboardingInput,
  OnboardingTemplate,
  OnboardingTemplateConfiguration,
  OnboardingAssignmentInput,
  OnboardingAssignments,
  DealWonPayload,
} from "@owneverything/contracts";
import { manifest, ProjectCreated } from "./index.ts";
import { projects, taskActivity, tasks } from "./schema.ts";
import { migrateProjects } from "./migrate.ts";

/** Records a task mutation touched (ADR 0060): the task, its project, and optional cycle/milestone. */
const taskTouches = (
  _: unknown,
  task: {
    id: string;
    projectId: string;
    cycleId?: string | null;
    milestoneId?: string | null;
  },
) => [
  { module: "projects", type: "task", id: task.id },
  { module: "projects", type: "project", id: task.projectId },
  ...(task.cycleId
    ? [{ module: "projects", type: "cycle", id: task.cycleId }]
    : []),
  ...(task.milestoneId
    ? [{ module: "projects", type: "milestone", id: task.milestoneId }]
    : []),
];
export { projects, tasks } from "./schema.ts";

export const onboardingPermissions = [
  "project:read",
  "project:write",
  "onboarding:run",
] as const;
export const serverPlugin: ServerPlugin = {
  manifest,
  migrate: migrateProjects,
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  install(context) {
    const { actions, bus, execute } = context;
    for (const prompt of prompts) context.prompts?.register("projects", prompt);
    installOnboardingConfiguration(context);
    installTaskQueries(context);
    installBulkTasks(context);
    installProjectQuery(context);
    installTaskCalendar(context);
    installTaskStats(context);
    installWorkflows(context);
    installLabels(context);
    installTaskDetails(context);
    installCycles(context);
    installMilestones(context);
    installTriage(context);
    installComments(context);
    const scope = (ctx: ActionContext) =>
      eq(projects.organizationId, ctx.organizationId);
    // Unregistered agents retain the operator CLI/MCP trust model (ADR 0016).
    // Managed identities instead have an explicit resource and operation boundary.
    async function managedProject(
      ctx: ActionContext,
      id: string,
      write = false,
    ) {
      if (await isManagedAgent(ctx))
        await requireManagedAgentGrant(ctx, "project", id, write);
    }
    async function operatorOnly(_input: unknown, ctx: ActionContext) {
      if (await isManagedAgent(ctx))
        throw new ActionError(
          "FORBIDDEN",
          "This operation is unavailable to managed agents",
        );
    }
    function uiPluginAllowedProjectIds(
      ctx: ActionContext,
      actionName: string,
    ): readonly string[] | null {
      if (ctx.actor.kind !== "user" || !ctx.actor.uiPlugin) return null;
      const grant = ctx.uiPluginCapabilities?.find(
        (candidate) => candidate.action === actionName,
      );
      if (!grant?.projectIds || grant.projectIds.length === 0) {
        throw new ActionError(
          "FORBIDDEN",
          `Runtime UI Plugin does not hold a project scope for "${actionName}"`,
        );
      }
      if (grant.projectIds.includes("*")) return null;
      return grant.projectIds;
    }
    function requireUiPluginProjectScope(
      ctx: ActionContext,
      actionName: string,
      projectId: string,
    ) {
      const allowed = uiPluginAllowedProjectIds(ctx, actionName);
      if (allowed !== null && !allowed.includes(projectId)) {
        throw new ActionError(
          "FORBIDDEN",
          `Project "${projectId}" is outside this Runtime UI Plugin's approved scope`,
        );
      }
    }
    async function member(ctx: ActionContext, id: string | null) {
      return id && (await isWorkspaceMember(ctx.tx, ctx.organizationId, id))
        ? id
        : null;
    }
    async function checkMember(ctx: ActionContext, id: string | null) {
      if (id && !(await member(ctx, id)))
        throw new ActionError(
          "INVALID_INPUT",
          "Choose an assignee with access to this workspace",
        );
    }
    async function checkCompany(ctx: ActionContext, id: string | null) {
      if (!id) return;
      const [row] = await ctx.tx
        .select({ id: companies.id })
        .from(companies)
        .where(
          and(
            eq(companies.organizationId, ctx.organizationId),
            eq(companies.id, id),
          ),
        );
      if (!row)
        throw new ActionError(
          "INVALID_INPUT",
          "Company is not available in this workspace",
        );
    }
    async function changed(
      ctx: ActionContext,
      entity: "project" | "task",
      record: { id: string; version: number },
    ) {
      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: record.id,
          type: `projects.${entity}.changed`,
          occurredAt: new Date().toISOString(),
          actor: ctx.actor,
          payload: { id: record.id, version: record.version },
        },
        { tx: ctx.tx },
      );
    }
    const stale = () =>
      new ActionError(
        "CONFLICT",
        "Record missing or changed; refresh before saving",
      );
    actions.register("projects", {
      name: "projects.project.get",
      description: "Read one workspace project for linked workflows.",
      permission: "project:read",
      mutation: false,
      riskTier: "read",
      input: z.strictObject({ id: z.uuid() }),
      output: ProjectRecord.nullable(),
      authorize: (input, ctx) => managedProject(ctx, input.id),
      handler: async ({ id }, ctx) => {
        const [row] = await ctx.tx
          .select()
          .from(projects)
          .where(and(scope(ctx), eq(projects.id, id)));
        return row ? ProjectRecord.parse(row) : null;
      },
    });
    actions.register("projects", {
      name: "projects.project.assertVersion",
      description:
        "Lock and check a project version for the enclosing transaction. A standalone call does not protect later actions.",
      permission: "project:write",
      mutation: true,
      riskTier: "internal_write",
      input: z.strictObject({
        id: z.uuid(),
        expectedVersion: z.number().int().positive(),
      }),
      output: ProjectRecord,
      authorize: (input, ctx) => managedProject(ctx, input.id, true),
      handler: async (input, ctx) => {
        const [row] = await ctx.tx.select().from(projects)
          .where(and(scope(ctx), eq(projects.id, input.id))).for("update");
        if (!row || row.version !== input.expectedVersion)
          throw new ActionError("CONFLICT", "Project changed; request a fresh draft");
        return ProjectRecord.parse(row);
      },
    });
    actions.register("projects", {
      name: "projects.project.create",
      description: "Create a project and optional initial tasks atomically.",
      permission: "project:write",
      mutation: true,
      riskTier: "internal_write",
      input: CreateProject,
      output: ProjectRecord,
      touches: (_, p) => [{ module: "projects", type: "project", id: p.id }],
      authorize: operatorOnly,
      handler: async ({ tasks: initialTasks, onboarding, ...fields }, ctx) => {
        if (onboarding && !ctx.permissions.includes("onboarding:run"))
          throw new ActionError(
            "FORBIDDEN",
            "Only the onboarding service may attach handoff provenance",
          );
        if (onboarding && fields.companyId !== onboarding.deal.customerId)
          throw new ActionError(
            "INVALID_INPUT",
            "Handoff company must match the deal",
          );
        await checkCompany(ctx, fields.companyId);
        await checkMember(ctx, fields.ownerId);
        const id = randomUUID();
        const { key: requestedKey, ...values } = fields;
        // The key row references the project, so insert the project first
        // under a placeholder that cannot collide with a valid key.
        await ctx.tx.insert(projects).values({
          ...values,
          id,
          key: `~${id}`,
          organizationId: ctx.organizationId,
          sourceDealId: onboarding?.deal.dealId ?? null,
          onboarding: onboarding ?? null,
        });
        const key = await claimProjectKey(ctx, id, requestedKey, fields.name);
        const [row] = await ctx.tx
          .update(projects)
          .set({ key })
          .where(and(scope(ctx), eq(projects.id, id)))
          .returning();
        const project = ProjectRecord.parse(row);
        for (const task of initialTasks)
          await actions.invoke(
            "projects.task.create",
            { ...task, projectId: project.id },
            ctx,
          );
        await bus.publish(
          {
            id: randomUUID(),
            type: ProjectCreated.type,
            organizationId: ctx.organizationId,
            aggregateId: project.id,
            occurredAt: new Date().toISOString(),
            actor: ctx.actor,
            payload: {
              projectId: project.id,
              customerId: project.companyId,
              ownerId: project.ownerId,
            },
          },
          { tx: ctx.tx },
        );
        await changed(ctx, "project", project);
        return project;
      },
    });
    actions.register("projects", {
      name: "projects.project.update",
      description:
        "Update project fields using an expected version; preserve handoff provenance.",
      permission: "project:write",
      mutation: true,
      riskTier: "internal_write",
      input: UpdateProject,
      output: ProjectRecord,
      touches: (_, p) => [{ module: "projects", type: "project", id: p.id }],
      authorize: operatorOnly,
      handler: async ({ id, expectedVersion, key, ...fields }, ctx) => {
        if (fields.companyId !== undefined)
          await checkCompany(ctx, fields.companyId);
        if (fields.ownerId !== undefined)
          await checkMember(ctx, fields.ownerId);
        const [current] = await ctx.tx
          .select({
            key: projects.key,
            keyEditable: projects.keyEditable,
            name: projects.name,
          })
          .from(projects)
          .where(and(scope(ctx), eq(projects.id, id), eq(projects.version, expectedVersion)))
          .for("update");
        if (!current) throw stale();
        const rekey = key !== undefined && key !== current.key;
        if (rekey && !current.keyEditable)
          throw new ActionError(
            "INVALID_INPUT",
            "This project's key was already changed once and is now fixed",
          );
        if (rekey)
          await claimProjectKey(ctx, id, key, fields.name ?? current.name);
        const [row] = await ctx.tx
          .update(projects)
          .set({
            ...(fields.name !== undefined ? { name: fields.name } : {}),
            ...(fields.description !== undefined
              ? { description: fields.description }
              : {}),
            ...(fields.companyId !== undefined
              ? { companyId: fields.companyId }
              : {}),
            ...(fields.ownerId !== undefined ? { ownerId: fields.ownerId } : {}),
            ...(fields.status !== undefined ? { status: fields.status } : {}),
            ...(rekey ? { key, keyEditable: false } : {}),
            version: sql`${projects.version} + 1`,
          })
          .where(
            and(
              scope(ctx),
              eq(projects.id, id),
              eq(projects.version, expectedVersion),
            ),
          )
          .returning();
        if (!row) throw stale();
        const result = ProjectRecord.parse(row);
        await changed(ctx, "project", result);
        return result;
      },
    });
    actions.register("projects", {
      name: "projects.project.list",
      description:
        "List projects by ID, optionally filtered by company or originating deal; use after to paginate.",
      permission: "project:read",
      mutation: false,
      riskTier: "read",
      managedAgentCallable: false,
      uiPluginCallable: true,
      uiPluginScopeCheck: (grant) => Boolean(grant.projectIds?.length),
      input: ListProjects,
      output: z.array(ProjectRecord),
      authorize: operatorOnly,
      handler: async (input, ctx) => {
        const uiProjectIds = uiPluginAllowedProjectIds(
          ctx,
          "projects.project.list",
        );
        return ctx.tx
          .select()
          .from(projects)
          .where(
            and(
              scope(ctx),
              uiProjectIds ? inArray(projects.id, uiProjectIds) : undefined,
              input.after ? gt(projects.id, input.after) : undefined,
              input.companyId
                ? eq(projects.companyId, input.companyId)
                : undefined,
              input.sourceDealId
                ? eq(projects.sourceDealId, input.sourceDealId)
                : undefined,
            ),
          )
          .orderBy(projects.id)
          .limit(input.limit);
      },
    });
    actions.register("projects", {
      name: "projects.task.create",
      description: "Create a task in an existing workspace project.",
      permission: "project:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      uiPluginCallable: true,
      uiPluginScopeCheck: (grant, input) =>
        Boolean(
          grant.projectIds?.includes("*") ||
            grant.projectIds?.includes(input.projectId),
        ),
      input: CreateTask,
      output: TaskRecord,
      touches: taskTouches,
      authorize: (input, ctx) => managedProject(ctx, input.projectId, true),
      handler: async (input, ctx) => {
        // Allocating the number locks the project row until commit, so
        // concurrent creates receive distinct, gap-free numbers.
        const [project] = await ctx.tx
          .update(projects)
          .set({ nextTaskNumber: sql`${projects.nextTaskNumber} + 1` })
          .where(and(scope(ctx), eq(projects.id, input.projectId)))
          .returning({ id: projects.id, next: projects.nextTaskNumber });
        if (!project)
          throw new ActionError(
            "INVALID_INPUT",
            "Project is not available in this workspace",
          );
        await checkMember(ctx, input.assigneeId);
        const workflow = await projectWorkflow(ctx.tx, ctx.organizationId, project.id);
        const status = workflowStatus(
          workflow,
          input.status ?? workflow.defaultStatus,
        );
        const labelIds = input.labelIds ?? [];
        const blockedByIds = input.blockedByIds ?? [];
        await checkLabels(ctx, labelIds, []);
        if (input.parentId || blockedByIds.length) await lockRelations(ctx, project.id);
        if (input.parentId)
          await checkParent(ctx, { id: null, projectId: project.id }, input.parentId);
        await checkBlockers(ctx, { id: null, projectId: project.id }, blockedByIds);
        await checkCycle(ctx, input.cycleId);
        await checkMilestone(ctx, project.id, input.milestoneId);
        const id = randomUUID();
        await ctx.tx.insert(tasks).values({
          organizationId: ctx.organizationId,
          id,
          projectId: project.id,
          number: project.next - 1,
          title: input.title,
          description: input.description,
          status: status.key,
          statusCategory: status.category,
          priority: input.priority ?? "none",
          estimate: input.estimate ?? null,
          parentId: input.parentId?.toLowerCase() ?? null,
          references: input.references ?? [],
          assigneeId: input.assigneeId,
          dueDate: input.dueDate,
          cycleId: input.cycleId?.toLowerCase() ?? null,
          milestoneId: input.milestoneId?.toLowerCase() ?? null,
          triageState: input.triageState ?? null,
        });
        await replaceLabels(ctx, id, labelIds);
        await replaceBlockers(ctx, id, blockedByIds);
        const result = (await readTask(ctx.tx, ctx.organizationId, id))!;
        await ctx.tx.insert(taskActivity).values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          taskId: id,
          version: result.version,
          actor: ctx.actor,
          changes: [{ field: "created", to: result.identifier }],
        });
        await changed(ctx, "task", result);
        return result;
      },
    });
    actions.register("projects", {
      name: "projects.task.update",
      description: "Update task fields and status using an expected version.",
      permission: "project:write",
      mutation: true,
      riskTier: "internal_write",
      agentInvocable: true,
      uiPluginCallable: true,
      uiPluginScopeCheck: (grant) => Boolean(grant.projectIds?.length),
      input: UpdateTask,
      output: TaskRecord,
      touches: taskTouches,
      authorize: async (input, ctx) => {
        const isManaged = await isManagedAgent(ctx);
        const isUiPlugin =
          ctx.actor.kind === "user" && Boolean(ctx.actor.uiPlugin);
        if (!isManaged && !isUiPlugin) {
          await operatorOnly(input, ctx);
          return;
        }
        const [located] = await ctx.tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, input.id)));
        if (!located) throw stale();
        if (isManaged) await managedProject(ctx, located.projectId, true);
        if (isUiPlugin) {
          requireUiPluginProjectScope(
            ctx,
            "projects.task.update",
            located.projectId,
          );
        }
      },
      handler: async ({ id, expectedVersion, ...fields }, ctx) => {
        if (fields.assigneeId !== undefined)
          await checkMember(ctx, fields.assigneeId);
        const [located] = await ctx.tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)));
        if (!located) throw stale();
        // Key-share on the project orders this write after any workflow
        // publication, so the status is validated against the live workflow.
        await ctx.tx
          .select({ id: projects.id })
          .from(projects)
          .where(and(scope(ctx), eq(projects.id, located.projectId)))
          .for("key share");
        const relations =
          fields.parentId !== undefined || fields.blockedByIds !== undefined;
        if (relations) await lockRelations(ctx, located.projectId);
        const [locked] = await ctx.tx
          .select({ version: tasks.version })
          .from(tasks)
          .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)))
          .for("update");
        if (!locked || locked.version !== expectedVersion) throw stale();
        const before = (await readTask(ctx.tx, ctx.organizationId, id))!;
        const workflow = await projectWorkflow(ctx.tx, ctx.organizationId, before.projectId);
        const status = workflowStatus(
          workflow,
          fields.status ?? before.status,
        );
        const target = { id: before.id, projectId: before.projectId };
        if (fields.labelIds !== undefined)
          await checkLabels(ctx, fields.labelIds, before.labelIds);
        if (fields.parentId && fields.parentId.toLowerCase() !== before.parentId)
          await checkParent(ctx, target, fields.parentId);
        if (fields.blockedByIds !== undefined)
          await checkBlockers(ctx, target, fields.blockedByIds);
        if (fields.cycleId !== undefined)
          await checkCycle(ctx, fields.cycleId);
        if (fields.milestoneId !== undefined)
          await checkMilestone(ctx, before.projectId, fields.milestoneId);
        await ctx.tx
          .update(tasks)
          .set({
            ...(fields.title !== undefined ? { title: fields.title } : {}),
            ...(fields.description !== undefined
              ? { description: fields.description }
              : {}),
            ...(fields.assigneeId !== undefined
              ? { assigneeId: fields.assigneeId }
              : {}),
            ...(fields.dueDate !== undefined ? { dueDate: fields.dueDate } : {}),
            ...(fields.status !== undefined
              ? { status: status.key, statusCategory: status.category }
              : {}),
            ...(fields.priority !== undefined ? { priority: fields.priority } : {}),
            ...(fields.estimate !== undefined ? { estimate: fields.estimate } : {}),
            ...(fields.parentId !== undefined
              ? { parentId: fields.parentId?.toLowerCase() ?? null }
              : {}),
            ...(fields.references !== undefined ? { references: fields.references } : {}),
            ...(fields.cycleId !== undefined
              ? { cycleId: fields.cycleId?.toLowerCase() ?? null }
              : {}),
            ...(fields.milestoneId !== undefined
              ? { milestoneId: fields.milestoneId?.toLowerCase() ?? null }
              : {}),
            ...(fields.triageState !== undefined
              ? { triageState: fields.triageState }
              : {}),
            version: sql`${tasks.version} + 1`,
          })
          .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)));
        if (fields.labelIds !== undefined)
          await replaceLabels(ctx, before.id, fields.labelIds);
        if (fields.blockedByIds !== undefined)
          await replaceBlockers(ctx, before.id, fields.blockedByIds);
        const result = (await readTask(ctx.tx, ctx.organizationId, id))!;
        const changes = taskChanges(before, result);
        if (changes.length)
          await ctx.tx.insert(taskActivity).values({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            taskId: result.id,
            version: result.version,
            actor: ctx.actor,
            changes,
          });
        await changed(ctx, "task", result);
        return result;
      },
    });
    actions.register("projects", {
      name: "projects.task.get",
      description: "Read one workspace task for a record link.",
      permission: "project:read",
      mutation: false,
      riskTier: "read",
      uiPluginCallable: true,
      uiPluginScopeCheck: (grant) => Boolean(grant.projectIds?.length),
      input: z.strictObject({ id: z.uuid() }),
      output: TaskRecord.nullable(),
      authorize: async ({ id }, ctx) => {
        const isManaged = await isManagedAgent(ctx);
        const isUiPlugin =
          ctx.actor.kind === "user" && Boolean(ctx.actor.uiPlugin);
        if (!isManaged && !isUiPlugin) return;
        const [task] = await ctx.tx.select({ projectId: tasks.projectId }).from(tasks)
          .where(and(eq(tasks.organizationId, ctx.organizationId), eq(tasks.id, id)));
        if (!task) throw new ActionError("NOT_FOUND", "Task is not available");
        if (isManaged) await managedProject(ctx, task.projectId);
        if (isUiPlugin) {
          requireUiPluginProjectScope(ctx, "projects.task.get", task.projectId);
        }
      },
      handler: ({ id }, ctx) => readTask(ctx.tx, ctx.organizationId, id),
    });
    actions.register("projects", {
      name: "projects.task.list",
      description:
        "List tasks by ID, optionally filtered by project; use after to paginate.",
      permission: "project:read",
      mutation: false,
      riskTier: "read",
      uiPluginCallable: true,
      uiPluginScopeCheck: (grant, input) =>
        Boolean(
          grant.projectIds?.includes("*") ||
            (input.projectId && grant.projectIds?.includes(input.projectId)),
        ),
      agent: { defaults: { limit: 20 } },
      input: ListTasks,
      output: z.array(TaskRecord),
      authorize: async (input, ctx) => {
        if (input.projectId) {
          await managedProject(ctx, input.projectId);
          return;
        }
        if (await isManagedAgent(ctx)) {
          throw new ActionError(
            "FORBIDDEN",
            "Managed agents must list one granted project",
          );
        }
      },
      handler: (input, ctx) => {
        const uiProjectIds = uiPluginAllowedProjectIds(
          ctx,
          "projects.task.list",
        );
        return readTasks(
          ctx.tx,
          ctx.organizationId,
          and(
            input.projectId ? eq(tasks.projectId, input.projectId) : undefined,
            uiProjectIds ? inArray(tasks.projectId, uiProjectIds) : undefined,
            input.after ? gt(tasks.id, input.after) : undefined,
          ),
          input.limit,
        );
      },
    });
    actions.register("projects", {
      name: "projects.onboarding.template",
      description:
        "Select the onboarding template for a won deal. Customer plugins may replace this action.",
      permission: "onboarding:run",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: OnboardingInput,
      output: OnboardingTemplate,
      authorize: operatorOnly,
      handler: async (input, ctx) => {
        const [company] = await ctx.tx
          .select({ name: companies.name })
          .from(companies)
          .where(
            and(
              eq(companies.organizationId, ctx.organizationId),
              eq(companies.id, input.deal.customerId),
            ),
          );
        if (!company)
          throw new ActionError(
            "INVALID_INPUT",
            "Handoff company is not available",
          );
        const configured = await currentConfiguration(
          ctx.tx,
          ctx.organizationId,
          onboardingConfigurationKey,
        );
        if (configured && configured.schemaVersion !== 1)
          throw new ActionError(
            "INVALID_INPUT",
            "Onboarding configuration needs migration before use",
          );
        if (configured)
          return {
            ...OnboardingTemplateConfiguration.parse(configured.content),
            configuration: {
              revisionId: configured.id,
              schemaVersion: configured.schemaVersion,
            },
          };
        return standardOnboardingTemplate(company.name);
      },
    });
    actions.register("projects", {
      name: "projects.onboarding.assign",
      description:
        "Choose a workspace owner and an assignee for every template task key. Customer plugins may replace this action.",
      permission: "onboarding:run",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: OnboardingAssignmentInput,
      output: OnboardingAssignments,
      authorize: operatorOnly,
      handler: async (input, ctx) => {
        const ownerId =
          input.triggeredBy.kind === "user"
            ? await member(ctx, input.triggeredBy.id)
            : null;
        return {
          ownerId,
          taskAssignees: Object.fromEntries(
            input.template.tasks.map((task) => [task.key, ownerId]),
          ),
        };
      },
    });
    actions.register("projects", {
      name: "projects.onboarding.create",
      description:
        "Instantiate one onboarding project per deal. Snapshot policy results and create tasks atomically.",
      permission: "onboarding:run",
      mutation: true,
      riskTier: "admin",
      input: OnboardingInput,
      output: ProjectRecord,
      touches: (_, p) => [{ module: "projects", type: "project", id: p.id }],
      authorize: operatorOnly,
      handler: async (input, ctx) => {
        await ctx.tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["projects.onboarding", ctx.organizationId, input.deal.dealId])}, 0))`,
        );
        const [existing] = await ctx.tx
          .select()
          .from(projects)
          .where(and(scope(ctx), eq(projects.sourceDealId, input.deal.dealId)));
        if (existing) return ProjectRecord.parse(existing);
        const template = OnboardingTemplate.parse(
          await actions.invoke("projects.onboarding.template", input, ctx),
        );
        const assignments = OnboardingAssignments.parse(
          await actions.invoke(
            "projects.onboarding.assign",
            { ...input, template },
            ctx,
          ),
        );
        if (
          Object.keys(assignments.taskAssignees).length !==
            template.tasks.length ||
          template.tasks.some(
            (task) => !Object.hasOwn(assignments.taskAssignees, task.key),
          )
        )
          throw new ActionError(
            "INVALID_INPUT",
            "Assignments must contain exactly the template task keys",
          );
        return ProjectRecord.parse(
          await actions.invoke(
            "projects.project.create",
            {
              name: template.name,
              description: template.description,
              companyId: input.deal.customerId,
              ownerId: assignments.ownerId,
              status: "active",
              onboarding: { ...input, template, assignments },
              tasks: template.tasks.map((task) => ({
                title: task.title,
                description: task.description,
                assigneeId: assignments.taskAssignees[task.key],
                dueDate:
                  task.dueAfterDays === null
                    ? null
                    : new Date(
                        Date.parse(input.occurredAt) +
                          task.dueAfterDays * 86_400_000,
                      )
                        .toISOString()
                        .slice(0, 10),
              })),
            },
            ctx,
          ),
        );
      },
    });
    bus.subscribe("crm.deal.won", async (event) => {
      const deal = DealWonPayload.parse(event.payload);
      await execute(
        "projects.onboarding.create",
        {
          deal,
          eventId: event.id,
          occurredAt: event.occurredAt,
          triggeredBy: event.actor,
        },
        {
          organizationId: event.organizationId,
          actor: { kind: "service", id: "projects.onboarding" },
          permissions: onboardingPermissions,
        },
        `projects.onboarding:${event.id}`,
      );
    });
  },
};
