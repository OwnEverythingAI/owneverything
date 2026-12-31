import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, ilike, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CreateCustomModuleInput,
  CreateCustomRecordInput,
  CustomModuleAgentAction,
  CustomModuleAutomationTemplate,
  CustomModuleField,
  CustomModulePlaybook,
  CustomModuleRecordView,
  CustomModuleSummary,
  CustomModuleView,
  DeleteCustomModuleInput,
  DeleteCustomRecordInput,
  GetCustomModuleInput,
  GetCustomRecordInput,
  ListCustomModulesInput,
  ListCustomRecordsInput,
  SetCustomModuleEnabledInput,
  UpdateCustomModuleInput,
  UpdateCustomRecordInput,
  defaultKeyPrefixForSlug,
  isReservedCustomModuleSlug,
  validateCustomRecordData,
  type CustomRecordData,
} from "@owneverything/contracts";
import {
  ActionError,
  touchRecord,
  type ActionContext,
  type ActionRegistry,
  type AgentPresentation,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { agentPrompt, type AgentPromptRegistry } from "../plugins/prompts.ts";
import { validateOutboundUrlSyntax } from "../security/outbound.ts";
import {
  acquireWorkspaceAppsLimitLockInTx,
  enforceWorkspaceAppsLimitInTx,
} from "./apps.ts";
import {
  workspaceCustomModules,
  workspaceCustomRecords,
} from "./custom-module-schema.ts";
import { requireWorkspaceMember, workspaceRole } from "./members.ts";

export const CUSTOM_MODULE_READ = "custom-module:read";
export const CUSTOM_MODULE_WRITE = "custom-module:write";

type ModuleRow = typeof workspaceCustomModules.$inferSelect;
type RecordRow = typeof workspaceCustomRecords.$inferSelect;

const AgentCustomModuleRow = CustomModuleSummary.extend({
  recordCount: z.number().int().nonnegative().optional(),
  version: z.number().int().positive(),
  fields: z.array(CustomModuleField).optional(),
  agentActions: z.array(CustomModuleAgentAction).optional(),
  playbook: CustomModulePlaybook.nullable().optional(),
  automationTemplate: CustomModuleAutomationTemplate.nullable().optional(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

const AgentCustomModuleList = z.object({
  rows: z.array(AgentCustomModuleRow),
});

const customModuleListForAgents: AgentPresentation<
  z.infer<typeof ListCustomModulesInput>,
  CustomModuleView[]
> = {
  defaults: { includeDisabled: false },
  output: AgentCustomModuleList,
  present(modules, { detail }) {
    if (detail === "detailed") {
      return { rows: modules };
    }
    return {
      rows: modules.map((m) => ({
        id: m.id,
        slug: m.slug,
        name: m.name,
        singularName: m.singularName,
        keyPrefix: m.keyPrefix,
        description: m.description,
        icon: m.icon,
        enabled: m.enabled,
        defaultLayout: m.defaultLayout,
        statusField: m.statusField,
        ...(m.recordCount !== undefined ? { recordCount: m.recordCount } : {}),
        version: m.version,
      })),
    };
  },
};

const AgentCustomRecordRow = CustomModuleRecordView.partial().required({
  id: true,
  moduleSlug: true,
  key: true,
  title: true,
  version: true,
});

const AgentCustomRecordList = z.object({
  rows: z.array(AgentCustomRecordRow),
});

const customRecordListForAgents: AgentPresentation<
  z.infer<typeof ListCustomRecordsInput>,
  CustomModuleRecordView[]
> = {
  defaults: { limit: 20 },
  output: AgentCustomRecordList,
  present(records, { detail }) {
    if (detail === "detailed") {
      return { rows: records };
    }
    return {
      rows: records.map((r) => ({
        id: r.id,
        moduleSlug: r.moduleSlug,
        key: r.key,
        title: r.title,
        ...(r.status !== null ? { status: r.status } : {}),
        ...(r.tags.length > 0 ? { tags: r.tags } : {}),
        version: r.version,
        updatedAt: r.updatedAt,
      })),
    };
  },
};

function toSummary(row: ModuleRow): CustomModuleSummary {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    singularName: row.singularName,
    keyPrefix: row.keyPrefix,
    description: row.description,
    icon: row.icon,
    enabled: row.enabled,
    defaultLayout: row.defaultLayout,
    statusField: row.statusField ?? null,
  };
}

function toModuleView(row: ModuleRow, recordCount?: number): CustomModuleView {
  return {
    ...toSummary(row),
    fields: row.fieldsJson ?? [],
    agentActions: row.agentActionsJson ?? [],
    playbook: row.playbookJson ?? null,
    automationTemplate: row.automationTemplateJson ?? null,
    ...(recordCount !== undefined ? { recordCount } : {}),
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRecordView(row: RecordRow): CustomModuleRecordView {
  return {
    id: row.id,
    moduleId: row.moduleId,
    moduleSlug: row.moduleSlug,
    key: row.recordKey,
    title: row.title,
    description: row.description,
    status: row.status ?? null,
    data: row.dataJson ?? {},
    tags: row.tagsJson ?? [],
    sourceLabel: row.sourceLabel ?? null,
    sourceUrl: row.sourceUrl ?? null,
    createdBy: row.createdBy ?? null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function validateSafeUrl(
  raw: string | null | undefined,
  fieldLabel = "sourceUrl",
): string | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    validateOutboundUrlSyntax(trimmed, {
      allowLoopbackHttp: true,
      allowPrivateNetwork: true,
      allowHttp: true,
    });
    return trimmed;
  } catch (cause) {
    throw new ActionError(
      "INVALID_INPUT",
      `${fieldLabel}: ${cause instanceof Error ? cause.message : "must be a valid http(s) URL"}`,
    );
  }
}

function validateRecordUrlFields(
  fields: readonly CustomModuleField[],
  data: CustomRecordData,
  touchedKeys?: ReadonlySet<string>,
): void {
  for (const field of fields) {
    if (field.type !== "url") continue;
    if (touchedKeys !== undefined && !touchedKeys.has(field.key)) continue;
    const value = data[field.key];
    if (typeof value === "string" && value.trim()) {
      validateSafeUrl(value, `Field "${field.label}"`);
    }
  }
}

function normalizeTags(tags: readonly string[]): string[] {
  const result: string[] = [];
  for (const raw of tags) {
    const cleaned = raw.trim().replace(/^#+/, "").toLowerCase();
    if (!cleaned || cleaned.length > 32) continue;
    if (!result.includes(cleaned)) result.push(cleaned);
  }
  return result.slice(0, 12);
}

/** People must still be members; owners manage module definitions. */
async function liveMember(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
}

async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "agent") {
    throw new ActionError(
      "FORBIDDEN",
      "Managed agents cannot manage custom modules",
    );
  }
  if (ctx.actor.kind === "user") {
    const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
    if (role !== "owner") {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace owners can manage custom modules",
      );
    }
  }
}

function isPgUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth++) {
    const code = (current as { code?: unknown }).code;
    if (code === "23505") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

async function findModuleBySlug(
  tx: DbExecutor,
  organizationId: string,
  slug: string,
): Promise<ModuleRow | undefined> {
  const [row] = await tx
    .select()
    .from(workspaceCustomModules)
    .where(
      and(
        eq(workspaceCustomModules.organizationId, organizationId),
        eq(workspaceCustomModules.slug, slug),
      ),
    )
    .limit(1);
  return row;
}

async function resolveCustomModuleFactsBySlug(
  ctx: ActionContext,
  slug: string,
): Promise<Record<string, unknown>> {
  const [mod] = await ctx.tx
    .select({
      id: workspaceCustomModules.id,
      slug: workspaceCustomModules.slug,
    })
    .from(workspaceCustomModules)
    .where(
      and(
        eq(workspaceCustomModules.organizationId, ctx.organizationId),
        eq(workspaceCustomModules.slug, slug),
      ),
    )
    .limit(1);
  return mod ? { customModuleId: mod.id, customModuleSlug: mod.slug } : {};
}

async function customModuleApprovalPolicyFacts(
  input: { moduleSlug: string },
  ctx: ActionContext,
): Promise<Record<string, unknown>> {
  return resolveCustomModuleFactsBySlug(ctx, input.moduleSlug);
}

async function customModuleBySlugPolicyFacts(
  input: { slug: string },
  ctx: ActionContext,
): Promise<Record<string, unknown>> {
  return resolveCustomModuleFactsBySlug(ctx, input.slug);
}

function isCustomFieldEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

function customFieldValuesEqual(stored: unknown, incoming: unknown): boolean {
  if (isCustomFieldEmpty(stored) && isCustomFieldEmpty(incoming)) {
    return true;
  }
  if (Array.isArray(stored) && Array.isArray(incoming)) {
    return (
      stored.length === incoming.length &&
      stored.every((item, idx) => Object.is(item, incoming[idx]))
    );
  }
  return Object.is(stored, incoming);
}

async function lockModuleBySlug(
  tx: DbExecutor,
  organizationId: string,
  slug: string,
  lockMode: "update" | "share" = "update",
): Promise<ModuleRow | undefined> {
  const [row] = await tx
    .select()
    .from(workspaceCustomModules)
    .where(
      and(
        eq(workspaceCustomModules.organizationId, organizationId),
        eq(workspaceCustomModules.slug, slug),
      ),
    )
    .for(lockMode);
  return row;
}

/**
 * Lightweight list of enabled declarative custom modules for shell navigation
 * and route gating (`workspaceStatus`).
 */
export async function listEnabledCustomModules(
  db: DbExecutor,
  organizationId: string,
): Promise<CustomModuleSummary[]> {
  const rows = await db
    .select()
    .from(workspaceCustomModules)
    .where(
      and(
        eq(workspaceCustomModules.organizationId, organizationId),
        eq(workspaceCustomModules.enabled, true),
      ),
    )
    .orderBy(asc(workspaceCustomModules.name), asc(workspaceCustomModules.slug));
  return rows.map(toSummary);
}

export const createCustomModulePrompt = agentPrompt({
  name: "workspace.createCustomModule",
  title: "Build a custom workspace module",
  description:
    "Creates a declarative custom module with typed fields, views, agent actions, and a playbook.",
  permission: "app:manage",
  task: "Create a custom module in OwnEverything.",
  how: "Check workspace_customModule_list so the slug does not collide, then call workspace_customModule_create with typed fields, a select statusField, 1-2 agentActions, and a playbook. Optionally add example items with workspace_customModule_record_create and share the /<slug> URL.",
});

export function registerCustomModuleActions(
  actions: ActionRegistry,
  bus: EventBus,
  prompts?: AgentPromptRegistry,
) {
  prompts?.register("workspace", createCustomModulePrompt);

  actions.register("workspace", {
    name: "workspace.customModule.list",
    description:
      "List declarative custom modules configured in this workspace, including their field schemas, record counts, agent actions, and bundled playbooks.",
    permission: CUSTOM_MODULE_READ,
    mutation: false,
    managedAgentCallable: true,
    riskTier: "read",
    agent: customModuleListForAgents,
    input: ListCustomModulesInput,
    output: z.array(CustomModuleView),
    authorize: liveMember,
    handler: async (input, ctx) => {
      const conditions = [
        eq(workspaceCustomModules.organizationId, ctx.organizationId),
      ];
      if (!input.includeDisabled) {
        conditions.push(eq(workspaceCustomModules.enabled, true));
      }
      const rows = await ctx.tx
        .select()
        .from(workspaceCustomModules)
        .where(and(...conditions))
        .orderBy(
          asc(workspaceCustomModules.name),
          asc(workspaceCustomModules.slug),
        );
      if (rows.length === 0) return [];
      const counts = await ctx.tx
        .select({
          moduleId: workspaceCustomRecords.moduleId,
          count: sql<number>`count(*)::int`,
        })
        .from(workspaceCustomRecords)
        .where(eq(workspaceCustomRecords.organizationId, ctx.organizationId))
        .groupBy(workspaceCustomRecords.moduleId);
      const countByModule = new Map(
        counts.map((entry) => [entry.moduleId, Number(entry.count)]),
      );
      return rows.map((row) =>
        toModuleView(row, countByModule.get(row.id) ?? 0),
      );
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.get",
    description:
      "Read a single declarative custom module definition by slug, including its field schema, agent actions, and bundled playbook.",
    permission: CUSTOM_MODULE_READ,
    mutation: false,
    managedAgentCallable: true,
    uiPluginCallable: true,
    uiPluginScopeCheck: (grant, input) =>
      Boolean(grant.moduleSlugs?.includes(input.slug)),
    riskTier: "read",
    input: GetCustomModuleInput,
    output: CustomModuleView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const row = await findModuleBySlug(ctx.tx, ctx.organizationId, input.slug);
      if (!row) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.slug}" does not exist`,
        );
      }
      const [countRow] = await ctx.tx
        .select({ count: sql<number>`count(*)::int` })
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, row.id),
          ),
        );
      return toModuleView(row, Number(countRow?.count ?? 0));
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.create",
    description:
      "Create a declarative custom module (mini-app) in Postgres with typed fields, cards/board/table views, record-level agent actions, and an optional Business Memory playbook. Immediately adds it to the workspace sidebar and catalog when enabled.",
    permission: "app:manage",
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: false,
    riskTier: "internal_write",
    input: CreateCustomModuleInput,
    output: CustomModuleView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      if (isReservedCustomModuleSlug(input.slug)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Slug "${input.slug}" is reserved by a built-in route or app`,
        );
      }
      if (input.enabled) {
        await acquireWorkspaceAppsLimitLockInTx(ctx);
      }
      const existing = await findModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.slug,
      );
      if (existing) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" already exists`,
        );
      }
      if (input.enabled) {
        await enforceWorkspaceAppsLimitInTx(ctx);
      }
      const now = new Date();
      const id = randomUUID();
      const keyPrefix =
        input.keyPrefix ?? defaultKeyPrefixForSlug(input.slug);
      let inserted: ModuleRow | undefined;
      try {
        [inserted] = await ctx.tx
          .insert(workspaceCustomModules)
          .values({
            id,
            organizationId: ctx.organizationId,
            slug: input.slug,
            name: input.name,
            singularName: input.singularName,
            keyPrefix,
            description: input.description,
            icon: input.icon,
            enabled: input.enabled,
            defaultLayout: input.defaultLayout,
            statusField: input.statusField ?? null,
            fieldsJson: input.fields,
            agentActionsJson: input.agentActions,
            playbookJson: input.playbook ?? null,
            automationTemplateJson: input.automationTemplate ?? null,
            nextSequence: 1,
            version: 1,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing({
            target: [
              workspaceCustomModules.organizationId,
              workspaceCustomModules.slug,
            ],
          })
          .returning();
      } catch (cause) {
        if (isPgUniqueViolation(cause)) {
          throw new ActionError(
            "CONFLICT",
            `Custom module "${input.slug}" already exists`,
          );
        }
        throw cause;
      }
      if (!inserted) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" already exists`,
        );
      }

      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: id,
          type: "workspace.customModule.changed",
          occurredAt: now.toISOString(),
          actor: ctx.actor,
          payload: {
            moduleId: id,
            slug: input.slug,
            operation: "created",
            enabled: input.enabled,
          },
        },
        { tx: ctx.tx },
      );

      touchRecord(ctx, { module: "workspace", type: "custom-module", id });
      return toModuleView(inserted!, 0);
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.update",
    description:
      "Update a declarative custom module's name, description, icon, layout, fields, agent actions, or bundled playbook. Requires expectedVersion.",
    permission: "app:manage",
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: false,
    riskTier: "internal_write",
    approvalPolicyFacts: customModuleBySlugPolicyFacts,
    input: UpdateCustomModuleInput,
    output: CustomModuleView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const existing = await lockModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.slug,
        "update",
      );
      if (!existing) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.slug}" does not exist`,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed (expected version ${input.expectedVersion}, found ${existing.version})`,
        );
      }

      const nextFields = input.fields ?? existing.fieldsJson ?? [];
      const prevStatusField = existing.statusField ?? null;
      const nextStatusField =
        input.statusField !== undefined
          ? input.statusField
          : prevStatusField;
      if (nextStatusField) {
        const statusDef = nextFields.find((f) => f.key === nextStatusField);
        if (!statusDef || statusDef.type !== "select") {
          throw new ActionError(
            "INVALID_INPUT",
            `statusField "${nextStatusField}" must reference a select field`,
          );
        }
      }

      const now = new Date();
      const [updated] = await ctx.tx
        .update(workspaceCustomModules)
        .set({
          name: input.name ?? existing.name,
          singularName: input.singularName ?? existing.singularName,
          description: input.description ?? existing.description,
          icon: input.icon ?? existing.icon,
          defaultLayout: input.defaultLayout ?? existing.defaultLayout,
          statusField: nextStatusField,
          fieldsJson: nextFields,
          agentActionsJson:
            input.agentActions ?? existing.agentActionsJson ?? [],
          playbookJson:
            input.playbook !== undefined
              ? input.playbook
              : existing.playbookJson,
          automationTemplateJson:
            input.automationTemplate !== undefined
              ? input.automationTemplate
              : existing.automationTemplateJson,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceCustomModules.id, existing.id),
            eq(workspaceCustomModules.organizationId, ctx.organizationId),
            eq(workspaceCustomModules.version, input.expectedVersion),
          ),
        )
        .returning();

      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed concurrently`,
        );
      }

      if (nextStatusField !== prevStatusField) {
        const nextStatusExpr =
          nextStatusField === null
            ? sql<string | null>`NULL::text`
            : sql<string | null>`CASE WHEN jsonb_typeof(${workspaceCustomRecords.dataJson} -> ${nextStatusField}) = 'string' AND length(btrim(${workspaceCustomRecords.dataJson} ->> ${nextStatusField})) > 0 THEN btrim(${workspaceCustomRecords.dataJson} ->> ${nextStatusField}) ELSE NULL END`;
        await ctx.tx
          .update(workspaceCustomRecords)
          .set({
            status: nextStatusExpr,
            version: sql`${workspaceCustomRecords.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(workspaceCustomRecords.organizationId, ctx.organizationId),
              eq(workspaceCustomRecords.moduleId, updated.id),
              sql`${workspaceCustomRecords.status} IS DISTINCT FROM (${nextStatusExpr})`,
            ),
          );
      }

      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: updated.id,
          type: "workspace.customModule.changed",
          occurredAt: now.toISOString(),
          actor: ctx.actor,
          payload: {
            moduleId: updated.id,
            slug: updated.slug,
            operation: "updated",
            enabled: updated.enabled,
          },
        },
        { tx: ctx.tx },
      );

      touchRecord(ctx, { module: "workspace", type: "custom-module", id: updated.id });
      const [countRow] = await ctx.tx
        .select({ count: sql<number>`count(*)::int` })
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, updated.id),
          ),
        );
      return toModuleView(updated, Number(countRow?.count ?? 0));
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.setEnabled",
    description:
      "Enable or disable a declarative custom module at runtime. Disabling hides its sidebar route and blocks record mutations while preserving all stored records.",
    permission: "app:manage",
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: false,
    riskTier: "internal_write",
    approvalPolicyFacts: customModuleBySlugPolicyFacts,
    input: SetCustomModuleEnabledInput,
    output: CustomModuleView,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      if (input.enabled) {
        await acquireWorkspaceAppsLimitLockInTx(ctx);
      }
      const existing = await lockModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.slug,
      );
      if (!existing) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.slug}" does not exist`,
        );
      }
      if (
        input.expectedVersion !== undefined &&
        existing.version !== input.expectedVersion
      ) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed (expected version ${input.expectedVersion}, found ${existing.version})`,
        );
      }
      if (input.enabled && !existing.enabled) {
        await enforceWorkspaceAppsLimitInTx(ctx);
      }
      const now = new Date();
      const [updated] = await ctx.tx
        .update(workspaceCustomModules)
        .set({
          enabled: input.enabled,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceCustomModules.id, existing.id),
            eq(workspaceCustomModules.organizationId, ctx.organizationId),
            eq(workspaceCustomModules.version, existing.version),
          ),
        )
        .returning();

      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed concurrently`,
        );
      }

      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: existing.id,
          type: "workspace.customModule.changed",
          occurredAt: now.toISOString(),
          actor: ctx.actor,
          payload: {
            moduleId: existing.id,
            slug: existing.slug,
            operation: input.enabled ? "enabled" : "disabled",
            enabled: input.enabled,
          },
        },
        { tx: ctx.tx },
      );

      touchRecord(ctx, { module: "workspace", type: "custom-module", id: existing.id });
      const [countRow] = await ctx.tx
        .select({ count: sql<number>`count(*)::int` })
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, existing.id),
          ),
        );
      return toModuleView(updated, Number(countRow?.count ?? 0));
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.delete",
    description:
      "Permanently delete a declarative custom module and its records. Requires owner permission and expectedVersion.",
    permission: "app:manage",
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["destructive"],
    agentInvocable: false,
    personalAiCallable: false,
    approvalPolicyFacts: customModuleBySlugPolicyFacts,
    input: DeleteCustomModuleInput,
    output: z.object({ id: z.string(), slug: z.string(), deleted: z.boolean() }),
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const existing = await lockModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.slug,
        "update",
      );
      if (!existing) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.slug}" does not exist`,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed (expected version ${input.expectedVersion}, found ${existing.version})`,
        );
      }
      const deleted = await ctx.tx
        .delete(workspaceCustomModules)
        .where(
          and(
            eq(workspaceCustomModules.id, existing.id),
            eq(workspaceCustomModules.organizationId, ctx.organizationId),
            eq(workspaceCustomModules.version, input.expectedVersion),
          ),
        )
        .returning({ id: workspaceCustomModules.id });
      if (deleted.length === 0) {
        throw new ActionError(
          "CONFLICT",
          `Custom module "${input.slug}" changed concurrently`,
        );
      }
      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: existing.id,
          type: "workspace.customModule.changed",
          occurredAt: new Date().toISOString(),
          actor: ctx.actor,
          payload: {
            moduleId: existing.id,
            slug: existing.slug,
            operation: "deleted",
            enabled: false,
          },
        },
        { tx: ctx.tx },
      );
      touchRecord(ctx, { module: "workspace", type: "custom-module", id: existing.id });
      return { id: existing.id, slug: existing.slug, deleted: true };
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.record.list",
    description:
      "List records in an enabled declarative custom module, with optional status, tag, and search filters. Ordered newest first.",
    permission: CUSTOM_MODULE_READ,
    mutation: false,
    managedAgentCallable: true,
    uiPluginCallable: true,
    uiPluginScopeCheck: (grant, input) =>
      Boolean(grant.moduleSlugs?.includes(input.moduleSlug)),
    riskTier: "read",
    agent: customRecordListForAgents,
    input: ListCustomRecordsInput,
    output: z.array(CustomModuleRecordView),
    authorize: liveMember,
    handler: async (input, ctx) => {
      const mod = await findModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.moduleSlug,
      );
      if (!mod) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.moduleSlug}" does not exist`,
        );
      }
      if (!mod.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          `Custom module "${input.moduleSlug}" is disabled`,
        );
      }

      const conditions = [
        eq(workspaceCustomRecords.organizationId, ctx.organizationId),
        eq(workspaceCustomRecords.moduleId, mod.id),
      ];
      if (input.status) {
        conditions.push(eq(workspaceCustomRecords.status, input.status));
      }
      if (input.search) {
        const escaped = input.search.replace(/[\\%_]/g, "\\$&");
        const pattern = `%${escaped}%`;
        conditions.push(
          or(
            ilike(workspaceCustomRecords.title, pattern),
            ilike(workspaceCustomRecords.description, pattern),
            ilike(workspaceCustomRecords.recordKey, pattern),
          )!,
        );
      }
      if (input.tag) {
        const cleaned = input.tag.trim().replace(/^#+/, "").toLowerCase();
        conditions.push(
          sql`${workspaceCustomRecords.tagsJson} @> ${JSON.stringify([cleaned])}::jsonb`,
        );
      }
      if (input.after) {
        const [cursor] = await ctx.tx
          .select({
            id: workspaceCustomRecords.id,
            createdAt: workspaceCustomRecords.createdAt,
          })
          .from(workspaceCustomRecords)
          .where(
            and(
              eq(workspaceCustomRecords.organizationId, ctx.organizationId),
              eq(workspaceCustomRecords.moduleId, mod.id),
              eq(workspaceCustomRecords.id, input.after),
            ),
          )
          .limit(1);
        if (cursor) {
          conditions.push(
            or(
              lt(workspaceCustomRecords.createdAt, cursor.createdAt),
              and(
                eq(workspaceCustomRecords.createdAt, cursor.createdAt),
                sql`${workspaceCustomRecords.id} > ${cursor.id}`,
              ),
            )!,
          );
        }
      }

      const rows = await ctx.tx
        .select()
        .from(workspaceCustomRecords)
        .where(and(...conditions))
        .orderBy(
          desc(workspaceCustomRecords.createdAt),
          asc(workspaceCustomRecords.id),
        )
        .limit(input.limit);
      return rows.map(toRecordView);
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.record.get",
    description:
      "Read a single record in an enabled declarative custom module by id or key.",
    permission: CUSTOM_MODULE_READ,
    mutation: false,
    managedAgentCallable: true,
    uiPluginCallable: true,
    uiPluginScopeCheck: (grant, input) =>
      Boolean(grant.moduleSlugs?.includes(input.moduleSlug)),
    riskTier: "read",
    input: GetCustomRecordInput,
    output: CustomModuleRecordView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const mod = await findModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.moduleSlug,
      );
      if (!mod) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.moduleSlug}" does not exist`,
        );
      }
      if (!mod.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          `Custom module "${input.moduleSlug}" is disabled`,
        );
      }
      const [row] = await ctx.tx
        .select()
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, mod.id),
            or(
              eq(workspaceCustomRecords.id, input.id),
              eq(workspaceCustomRecords.recordKey, input.id),
            ),
          ),
        )
        .limit(1);
      if (!row) {
        throw new ActionError(
          "NOT_FOUND",
          `Record "${input.id}" was not found in "${input.moduleSlug}"`,
        );
      }
      return toRecordView(row);
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.record.create",
    description:
      "Create a new record in an enabled declarative custom module. Validates custom field values against the module's schema and assigns a sequential key (e.g. IDEA-1).",
    permission: CUSTOM_MODULE_WRITE,
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: true,
    uiPluginCallable: true,
    uiPluginScopeCheck: (grant, input) =>
      Boolean(grant.moduleSlugs?.includes(input.moduleSlug)),
    riskTier: "internal_write",
    approvalPolicyFacts: customModuleApprovalPolicyFacts,
    input: CreateCustomRecordInput,
    output: CustomModuleRecordView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const mod = await lockModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.moduleSlug,
        "update",
      );
      if (!mod) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.moduleSlug}" does not exist`,
        );
      }
      if (!mod.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          `Custom module "${input.moduleSlug}" is disabled`,
        );
      }

      const fields = mod.fieldsJson ?? [];
      const dataDraft: CustomRecordData = { ...input.data };
      let resolvedStatus: string | null = input.status ?? null;
      if (mod.statusField) {
        const statusDef = fields.find((f) => f.key === mod.statusField);
        const fromData = dataDraft[mod.statusField];
        if (resolvedStatus && typeof fromData !== "string") {
          dataDraft[mod.statusField] = resolvedStatus;
        } else if (!resolvedStatus && typeof fromData === "string") {
          resolvedStatus = fromData;
        } else if (
          !resolvedStatus &&
          statusDef?.options &&
          statusDef.options.length > 0
        ) {
          resolvedStatus = statusDef.options[0]!.value;
          dataDraft[mod.statusField] = resolvedStatus;
        }
      }

      const validation = validateCustomRecordData(fields, dataDraft);
      if (!validation.ok) {
        throw new ActionError("INVALID_INPUT", validation.message);
      }
      validateRecordUrlFields(fields, validation.data);
      if (mod.statusField) {
        const validatedStatus = validation.data[mod.statusField];
        resolvedStatus =
          typeof validatedStatus === "string" ? validatedStatus : null;
      }

      const safeSourceUrl = validateSafeUrl(input.sourceUrl);
      const tags = normalizeTags(input.tags);

      // Atomically reserve the next sequential key on the module row.
      const [seqRow] = await ctx.tx
        .update(workspaceCustomModules)
        .set({
          nextSequence: sql`${workspaceCustomModules.nextSequence} + 1`,
        })
        .where(
          and(
            eq(workspaceCustomModules.id, mod.id),
            eq(workspaceCustomModules.organizationId, ctx.organizationId),
          ),
        )
        .returning({ assigned: sql<number>`${workspaceCustomModules.nextSequence} - 1` });

      const seq = Number(seqRow?.assigned ?? mod.nextSequence);
      const recordKey = `${mod.keyPrefix}-${seq}`;
      const id = randomUUID();
      const now = new Date();
      const [inserted] = await ctx.tx
        .insert(workspaceCustomRecords)
        .values({
          id,
          organizationId: ctx.organizationId,
          moduleId: mod.id,
          moduleSlug: mod.slug,
          recordKey,
          title: input.title,
          description: input.description,
          status: resolvedStatus,
          dataJson: validation.data,
          tagsJson: tags,
          sourceLabel: input.sourceLabel?.trim() || null,
          sourceUrl: safeSourceUrl,
          createdBy: ctx.actor.id,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: id,
          type: "workspace.customRecord.changed",
          occurredAt: now.toISOString(),
          actor: ctx.actor,
          payload: {
            recordId: id,
            moduleId: mod.id,
            moduleSlug: mod.slug,
            key: recordKey,
            status: resolvedStatus,
            operation: "created",
          },
        },
        { tx: ctx.tx },
      );

      touchRecord(ctx, { module: "workspace", type: "custom-record", id });
      return toRecordView(inserted!);
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.record.update",
    description:
      "Update a record in an enabled declarative custom module (title, description, status, custom fields, tags, or source). Requires expectedVersion.",
    permission: CUSTOM_MODULE_WRITE,
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: true,
    uiPluginCallable: true,
    uiPluginScopeCheck: (grant, input) =>
      Boolean(grant.moduleSlugs?.includes(input.moduleSlug)),
    riskTier: "internal_write",
    approvalPolicyFacts: customModuleApprovalPolicyFacts,
    input: UpdateCustomRecordInput,
    output: CustomModuleRecordView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const mod = await lockModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.moduleSlug,
        "share",
      );
      if (!mod) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.moduleSlug}" does not exist`,
        );
      }
      if (!mod.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          `Custom module "${input.moduleSlug}" is disabled`,
        );
      }
      const [existing] = await ctx.tx
        .select()
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, mod.id),
            eq(workspaceCustomRecords.id, input.id),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new ActionError(
          "NOT_FOUND",
          `Record "${input.id}" was not found in "${input.moduleSlug}"`,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `Record "${existing.recordKey}" changed (expected version ${input.expectedVersion}, found ${existing.version})`,
        );
      }

      const fields = mod.fieldsJson ?? [];
      const activeFieldKeys = new Set(fields.map((f) => f.key));
      const prunedExistingData: CustomRecordData = {};
      for (const [key, value] of Object.entries(existing.dataJson ?? {})) {
        if (activeFieldKeys.has(key)) {
          prunedExistingData[key] = value;
        }
      }
      const mergedData: CustomRecordData = { ...prunedExistingData };
      const touchedKeys = new Set<string>();
      for (const [key, incomingVal] of Object.entries(input.data ?? {})) {
        const storedVal = prunedExistingData[key];
        if (!customFieldValuesEqual(storedVal, incomingVal)) {
          mergedData[key] = incomingVal;
          touchedKeys.add(key);
        }
      }
      let resolvedStatus: string | null =
        input.status !== undefined ? input.status : (existing.status ?? null);
      if (mod.statusField) {
        if (input.status !== undefined) {
          if (input.status !== (existing.status ?? null)) {
            mergedData[mod.statusField] = input.status;
            touchedKeys.add(mod.statusField);
          }
        } else if (touchedKeys.has(mod.statusField)) {
          const nextVal = mergedData[mod.statusField];
          resolvedStatus = typeof nextVal === "string" ? nextVal : null;
        }
      }

      const validation = validateCustomRecordData(fields, mergedData, {
        touchedKeys,
      });
      if (!validation.ok) {
        throw new ActionError("INVALID_INPUT", validation.message);
      }
      validateRecordUrlFields(fields, validation.data, touchedKeys);
      if (mod.statusField) {
        const validatedStatus = validation.data[mod.statusField];
        resolvedStatus =
          typeof validatedStatus === "string" ? validatedStatus : null;
      }

      const safeSourceUrl =
        input.sourceUrl !== undefined
          ? validateSafeUrl(input.sourceUrl)
          : existing.sourceUrl;
      const tags =
        input.tags !== undefined ? normalizeTags(input.tags) : existing.tagsJson;
      const now = new Date();
      const [updated] = await ctx.tx
        .update(workspaceCustomRecords)
        .set({
          title: input.title ?? existing.title,
          description: input.description ?? existing.description,
          status: resolvedStatus,
          dataJson: validation.data,
          tagsJson: tags,
          sourceLabel:
            input.sourceLabel !== undefined
              ? input.sourceLabel?.trim() || null
              : existing.sourceLabel,
          sourceUrl: safeSourceUrl,
          version: existing.version + 1,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceCustomRecords.id, existing.id),
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.version, input.expectedVersion),
          ),
        )
        .returning();

      if (!updated) {
        throw new ActionError(
          "CONFLICT",
          `Record "${existing.recordKey}" changed concurrently`,
        );
      }

      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: updated.id,
          type: "workspace.customRecord.changed",
          occurredAt: now.toISOString(),
          actor: ctx.actor,
          payload: {
            recordId: updated.id,
            moduleId: mod.id,
            moduleSlug: mod.slug,
            key: updated.recordKey,
            status: resolvedStatus,
            operation: "updated",
          },
        },
        { tx: ctx.tx },
      );

      touchRecord(ctx, { module: "workspace", type: "custom-record", id: updated.id });
      return toRecordView(updated);
    },
  });

  actions.register("workspace", {
    name: "workspace.customModule.record.delete",
    description:
      "Delete a record from an enabled declarative custom module. Requires expectedVersion.",
    permission: CUSTOM_MODULE_WRITE,
    mutation: true,
    agentInvocable: true,
    managedAgentCallable: false,
    riskTier: "internal_write",
    governanceCategories: ["destructive"],
    approvalPolicyFacts: customModuleApprovalPolicyFacts,
    input: DeleteCustomRecordInput,
    output: z.object({ id: z.string(), key: z.string(), deleted: z.boolean() }),
    authorize: liveMember,
    handler: async (input, ctx) => {
      const mod = await findModuleBySlug(
        ctx.tx,
        ctx.organizationId,
        input.moduleSlug,
      );
      if (!mod) {
        throw new ActionError(
          "NOT_FOUND",
          `Custom module "${input.moduleSlug}" does not exist`,
        );
      }
      if (!mod.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          `Custom module "${input.moduleSlug}" is disabled`,
        );
      }
      const [existing] = await ctx.tx
        .select()
        .from(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.moduleId, mod.id),
            eq(workspaceCustomRecords.id, input.id),
          ),
        )
        .limit(1);
      if (!existing) {
        throw new ActionError(
          "NOT_FOUND",
          `Record "${input.id}" was not found in "${input.moduleSlug}"`,
        );
      }
      if (existing.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `Record "${existing.recordKey}" changed (expected version ${input.expectedVersion}, found ${existing.version})`,
        );
      }
      const deleted = await ctx.tx
        .delete(workspaceCustomRecords)
        .where(
          and(
            eq(workspaceCustomRecords.id, existing.id),
            eq(workspaceCustomRecords.organizationId, ctx.organizationId),
            eq(workspaceCustomRecords.version, input.expectedVersion),
          ),
        )
        .returning({ id: workspaceCustomRecords.id });
      if (deleted.length === 0) {
        throw new ActionError(
          "CONFLICT",
          `Record "${existing.recordKey}" changed concurrently`,
        );
      }
      await bus.publish(
        {
          id: randomUUID(),
          organizationId: ctx.organizationId,
          aggregateId: existing.id,
          type: "workspace.customRecord.changed",
          occurredAt: new Date().toISOString(),
          actor: ctx.actor,
          payload: {
            recordId: existing.id,
            moduleId: mod.id,
            moduleSlug: mod.slug,
            key: existing.recordKey,
            status: existing.status,
            operation: "deleted",
          },
        },
        { tx: ctx.tx },
      );
      touchRecord(ctx, { module: "workspace", type: "custom-record", id: existing.id });
      return { id: existing.id, key: existing.recordKey, deleted: true };
    },
  });
}
