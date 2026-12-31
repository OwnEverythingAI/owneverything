import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApproveUiPluginRevisionInput,
  CreateUiPluginInput,
  CreateUiPluginRevisionInput,
  DeleteUiPluginInput,
  DiscardUiPluginRevisionInput,
  GetUiPluginInput,
  ListUiPluginsInput,
  RollbackUiPluginRevisionInput,
  SetUiPluginEnabledInput,
  UI_PLUGIN_MAX_ORG_STORAGE_BYTES,
  UI_PLUGIN_MAX_PENDING_DRAFTS_PER_ORG,
  UI_PLUGIN_MAX_REVISIONS_PER_PLUGIN,
  UiPluginNavSummary,
  UiPluginRevisionEventView,
  UiPluginRevisionSummary,
  UiPluginRevisionView,
  UiPluginSummary,
  UiPluginView,
  canonicalUiPluginRevisionPayload,
  isReservedUiPluginSlug,
  validateUiPluginSource,
  type CustomModuleIcon,
  type UiPluginCapabilities,
  type UiPluginRevisionEventKind,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
  type AgentPresentation,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { agentPrompt, type AgentPromptRegistry } from "../plugins/prompts.ts";
import { APP_MANAGE, enforceWorkspaceAppsLimitInTx } from "./apps.ts";
import { requireWorkspaceMember } from "./members.ts";
import {
  workspaceUiPluginRevisionEvents,
  workspaceUiPluginRevisions,
  workspaceUiPlugins,
} from "./ui-plugin-schema.ts";

type PluginRow = typeof workspaceUiPlugins.$inferSelect;
type RevisionRow = typeof workspaceUiPluginRevisions.$inferSelect;
type RevisionSummaryRow = Omit<RevisionRow, "cssBody" | "jsBody">;
type EventRow = typeof workspaceUiPluginRevisionEvents.$inferSelect;

const REVISION_SUMMARY_COLUMNS = {
  id: workspaceUiPluginRevisions.id,
  organizationId: workspaceUiPluginRevisions.organizationId,
  pluginId: workspaceUiPluginRevisions.pluginId,
  revisionNumber: workspaceUiPluginRevisions.revisionNumber,
  status: workspaceUiPluginRevisions.status,
  sdkVersion: workspaceUiPluginRevisions.sdkVersion,
  summary: workspaceUiPluginRevisions.summary,
  proposedName: workspaceUiPluginRevisions.proposedName,
  proposedDescription: workspaceUiPluginRevisions.proposedDescription,
  proposedIcon: workspaceUiPluginRevisions.proposedIcon,
  capabilitiesJson: workspaceUiPluginRevisions.capabilitiesJson,
  contentSha256: workspaceUiPluginRevisions.contentSha256,
  byteSize: workspaceUiPluginRevisions.byteSize,
  authoredByActorKind: workspaceUiPluginRevisions.authoredByActorKind,
  authoredByActorId: workspaceUiPluginRevisions.authoredByActorId,
  approvedByUserId: workspaceUiPluginRevisions.approvedByUserId,
  approvedAt: workspaceUiPluginRevisions.approvedAt,
  createdAt: workspaceUiPluginRevisions.createdAt,
};

const AgentUiPluginList = z.object({
  rows: z.array(UiPluginSummary),
});

const uiPluginListForAgents: AgentPresentation<
  z.infer<typeof ListUiPluginsInput>,
  UiPluginSummary[]
> = {
  defaults: { includeDisabled: true },
  output: AgentUiPluginList,
  present(plugins) {
    return { rows: plugins };
  },
};

function computeContentSha256(input: {
  sdkVersion: number;
  capabilities: UiPluginCapabilities;
  cssBody: string;
  jsBody: string;
  proposedName?: string | null;
  proposedDescription?: string | null;
  proposedIcon?: CustomModuleIcon | null;
}): string {
  return createHash("sha256")
    .update(canonicalUiPluginRevisionPayload(input))
    .digest("hex");
}

function toRevisionSummary(row: RevisionSummaryRow): UiPluginRevisionSummary {
  return {
    id: row.id,
    pluginId: row.pluginId,
    revisionNumber: row.revisionNumber,
    status: row.status,
    sdkVersion: row.sdkVersion,
    summary: row.summary,
    proposedName: row.proposedName ?? null,
    proposedDescription: row.proposedDescription ?? null,
    proposedIcon: row.proposedIcon ?? null,
    capabilities: row.capabilitiesJson ?? { actions: [] },
    contentSha256: row.contentSha256,
    byteSize: row.byteSize,
    authoredByActorKind: row.authoredByActorKind,
    authoredByActorId: row.authoredByActorId,
    approvedByUserId: row.approvedByUserId ?? null,
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toRevisionView(row: RevisionRow): UiPluginRevisionView {
  return {
    ...toRevisionSummary(row),
    cssBody: row.cssBody,
    jsBody: row.jsBody,
  };
}

function toEventView(row: EventRow): UiPluginRevisionEventView {
  return {
    id: row.id,
    pluginId: row.pluginId,
    pluginSlug: row.pluginSlug,
    revisionId: row.revisionId ?? null,
    revisionNumber: row.revisionNumber ?? null,
    eventKind: row.eventKind,
    contentSha256: row.contentSha256 ?? null,
    capabilitiesSnapshot: row.capabilitiesSnapshotJson ?? null,
    actorUserId: row.actorUserId ?? null,
    actorKind: row.actorKind,
    note: row.note ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toPluginSummary(
  row: PluginRow,
  revisions: readonly RevisionSummaryRow[],
): UiPluginSummary {
  const active = row.activeRevisionId
    ? revisions.find((rev) => rev.id === row.activeRevisionId) ?? null
    : null;
  const activeRevNumber = active?.revisionNumber ?? 0;
  const latestDraft =
    revisions
      .filter(
        (rev) => rev.status === "draft" && rev.revisionNumber > activeRevNumber,
      )
      .sort((a, b) => b.revisionNumber - a.revisionNumber)[0] ?? null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon: row.icon,
    enabled: row.enabled,
    activeRevisionId: row.activeRevisionId ?? null,
    activeRevisionNumber: active?.revisionNumber ?? null,
    latestDraftRevisionId: latestDraft?.id ?? null,
    latestDraftRevisionNumber: latestDraft?.revisionNumber ?? null,
    revisionCount: revisions.length,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toPluginView(
  row: PluginRow,
  revisions: readonly RevisionSummaryRow[],
  options?: {
    selectedRevision?: RevisionRow | null | undefined;
    includeSource?: boolean | undefined;
    events?: readonly EventRow[] | undefined;
  },
): UiPluginView {
  const ordered = [...revisions].sort(
    (a, b) => b.revisionNumber - a.revisionNumber,
  );
  const summary = toPluginSummary(row, ordered);
  const activeRow = row.activeRevisionId
    ? ordered.find((rev) => rev.id === row.activeRevisionId) ?? null
    : null;
  const activeRevNumber = activeRow?.revisionNumber ?? 0;
  const latestDraftRow =
    ordered.find(
      (rev) => rev.status === "draft" && rev.revisionNumber > activeRevNumber,
    ) ?? null;

  return {
    ...summary,
    activeRevision: activeRow ? toRevisionSummary(activeRow) : null,
    latestDraftRevision: latestDraftRow
      ? toRevisionSummary(latestDraftRow)
      : null,
    revisions: ordered.map(toRevisionSummary),
    ...(options?.includeSource !== false
      ? {
          selectedRevision: options?.selectedRevision
            ? toRevisionView(options.selectedRevision)
            : null,
        }
      : {}),
    ...(options?.events
      ? { recentEvents: options.events.map(toEventView) }
      : {}),
  };
}

async function liveMember(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}

async function acquireOrgUiPluginLockInTx(ctx: ActionContext): Promise<void> {
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["workspace_ui_plugins", ctx.organizationId])}, 0))`,
  );
}

/**
 * Validates that every requested capability names a registered action opted in
 * to `uiPluginCallable: true` (default deny, no admin/external_effect/secretResultFields).
 * When `requireCallerPermissions` is true (approval/rollback/enable), also verifies
 * the approving owner holds every required underlying permission (ADR 0044 precedent).
 */
export function validateUiPluginCapabilitiesAgainstRegistry(
  registry: ActionRegistry,
  capabilities: UiPluginCapabilities,
  options?: {
    callerPermissions?: readonly string[] | undefined;
  },
): void {
  for (const grant of capabilities.actions) {
    let action;
    try {
      action = registry.get(grant.action);
    } catch {
      throw new ActionError(
        "INVALID_INPUT",
        `Unknown action in UI plugin capabilities: "${grant.action}"`,
      );
    }
    if (
      !action.uiPluginCallable ||
      action.riskTier === "admin" ||
      action.riskTier === "external_effect" ||
      action.secretResultFields.length > 0
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Action "${grant.action}" is not eligible for Runtime UI Plugins`,
      );
    }
    if (
      options?.callerPermissions &&
      !options.callerPermissions.includes(action.permission)
    ) {
      throw new ActionError(
        "FORBIDDEN",
        `Approver is missing required permission "${action.permission}" for capability "${grant.action}"`,
      );
    }
  }
}

async function enforceOrgDraftAndStorageQuotasInTx(
  ctx: ActionContext,
  addedBytes: number,
  pluginId?: string,
): Promise<void> {
  const [orgStorageRow] = await ctx.tx
    .select({
      totalBytes: sql<number>`coalesce(sum(${workspaceUiPluginRevisions.byteSize}), 0)::bigint`,
    })
    .from(workspaceUiPluginRevisions)
    .where(eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId));
  const currentOrgBytes = Number(orgStorageRow?.totalBytes ?? 0);
  if (currentOrgBytes + addedBytes > UI_PLUGIN_MAX_ORG_STORAGE_BYTES) {
    throw new ActionError(
      "FORBIDDEN",
      `Workspace UI plugin storage limit (${UI_PLUGIN_MAX_ORG_STORAGE_BYTES} bytes) exceeded`,
    );
  }

  const [pendingDraftsRow] = await ctx.tx
    .select({ count: sql<number>`count(*)::int` })
    .from(workspaceUiPluginRevisions)
    .where(
      and(
        eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
        eq(workspaceUiPluginRevisions.status, "draft"),
      ),
    );
  if (Number(pendingDraftsRow?.count ?? 0) >= UI_PLUGIN_MAX_PENDING_DRAFTS_PER_ORG) {
    throw new ActionError(
      "FORBIDDEN",
      `Maximum pending UI plugin drafts (${UI_PLUGIN_MAX_PENDING_DRAFTS_PER_ORG}) reached; approve or discard existing drafts first`,
    );
  }

  if (pluginId) {
    const [pluginRevCount] = await ctx.tx
      .select({ count: sql<number>`count(*)::int` })
      .from(workspaceUiPluginRevisions)
      .where(
        and(
          eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
          eq(workspaceUiPluginRevisions.pluginId, pluginId),
          ne(workspaceUiPluginRevisions.status, "discarded"),
        ),
      );
    if (Number(pluginRevCount?.count ?? 0) >= UI_PLUGIN_MAX_REVISIONS_PER_PLUGIN) {
      throw new ActionError(
        "FORBIDDEN",
        `Maximum active/draft revisions (${UI_PLUGIN_MAX_REVISIONS_PER_PLUGIN}) reached for this UI plugin`,
      );
    }
  }
}

async function recordRevisionEventInTx(
  ctx: ActionContext,
  event: {
    pluginId: string;
    pluginSlug: string;
    revisionId?: string | null;
    revisionNumber?: number | null;
    eventKind: UiPluginRevisionEventKind;
    contentSha256?: string | null;
    capabilitiesSnapshot?: UiPluginCapabilities | null;
    note?: string | null;
  },
): Promise<void> {
  const actorKind =
    ctx.actor.kind === "user" && ctx.actor.personalAi
      ? "personal_ai"
      : ctx.actor.kind;
  await ctx.tx.insert(workspaceUiPluginRevisionEvents).values({
    id: randomUUID(),
    organizationId: ctx.organizationId,
    pluginId: event.pluginId,
    pluginSlug: event.pluginSlug,
    revisionId: event.revisionId ?? null,
    revisionNumber: event.revisionNumber ?? null,
    eventKind: event.eventKind,
    contentSha256: event.contentSha256 ?? null,
    capabilitiesSnapshotJson: event.capabilitiesSnapshot ?? null,
    actorUserId: ctx.actor.kind === "user" ? ctx.actor.id : null,
    actorKind,
    note: event.note ?? null,
  });
}

async function publishUiPluginChanged(
  bus: EventBus,
  ctx: ActionContext,
  plugin: { id: string; slug: string },
  operation: string,
  extra?: Record<string, unknown>,
): Promise<void> {
  await bus.publish(
    {
      id: randomUUID(),
      organizationId: ctx.organizationId,
      aggregateId: plugin.id,
      type: "workspace.uiPlugin.changed",
      occurredAt: new Date().toISOString(),
      actor: ctx.actor,
      payload: {
        pluginId: plugin.id,
        slug: plugin.slug,
        operation,
        ...(extra ?? {}),
      },
    },
    { tx: ctx.tx },
  );
}

async function loadPluginAndRevisions(
  tx: DbExecutor,
  organizationId: string,
  selector: { id?: string | undefined; slug?: string | undefined },
): Promise<{ plugin: PluginRow; revisions: RevisionSummaryRow[] } | null> {
  const [plugin] = await tx
    .select()
    .from(workspaceUiPlugins)
    .where(
      and(
        eq(workspaceUiPlugins.organizationId, organizationId),
        selector.id
          ? eq(workspaceUiPlugins.id, selector.id)
          : eq(workspaceUiPlugins.slug, selector.slug!),
      ),
    )
    .limit(1);
  if (!plugin) return null;
  const revisions = await tx
    .select(REVISION_SUMMARY_COLUMNS)
    .from(workspaceUiPluginRevisions)
    .where(
      and(
        eq(workspaceUiPluginRevisions.organizationId, organizationId),
        eq(workspaceUiPluginRevisions.pluginId, plugin.id),
      ),
    )
    .orderBy(desc(workspaceUiPluginRevisions.revisionNumber));
  return { plugin, revisions };
}

async function loadRevisionWithSource(
  tx: DbExecutor,
  organizationId: string,
  pluginId: string,
  revisionId: string,
): Promise<RevisionRow | null> {
  const [row] = await tx
    .select()
    .from(workspaceUiPluginRevisions)
    .where(
      and(
        eq(workspaceUiPluginRevisions.organizationId, organizationId),
        eq(workspaceUiPluginRevisions.pluginId, pluginId),
        eq(workspaceUiPluginRevisions.id, revisionId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Minimal enabled rail metadata returned in `workspaceStatus()` (ADR 0107). */
export async function listEnabledUiPlugins(
  db: DbExecutor,
  organizationId: string,
): Promise<UiPluginNavSummary[]> {
  const rows = await db
    .select({
      id: workspaceUiPlugins.id,
      slug: workspaceUiPlugins.slug,
      name: workspaceUiPlugins.name,
      icon: workspaceUiPlugins.icon,
      activeRevisionId: workspaceUiPlugins.activeRevisionId,
    })
    .from(workspaceUiPlugins)
    .where(
      and(
        eq(workspaceUiPlugins.organizationId, organizationId),
        eq(workspaceUiPlugins.enabled, true),
      ),
    )
    .orderBy(asc(workspaceUiPlugins.createdAt), asc(workspaceUiPlugins.name));

  const result: UiPluginNavSummary[] = [];
  for (const row of rows) {
    if (!row.activeRevisionId) continue;
    result.push({
      id: row.id,
      slug: row.slug,
      name: row.name,
      icon: row.icon,
      activeRevisionId: row.activeRevisionId,
    });
  }
  return result;
}

export interface LoadedUiPluginFrameTarget {
  readonly plugin: PluginRow;
  readonly revision: RevisionRow;
}

/**
 * Loads a plugin + revision pair for sandboxed frame delivery or action bridging.
 * Enforces tenant ownership (`organizationId`) and composite `(pluginId, revisionId)`.
 */
export async function loadUiPluginRevisionForHost(
  db: DbExecutor,
  organizationId: string,
  pluginId: string,
  revisionId: string,
): Promise<LoadedUiPluginFrameTarget | null> {
  const [plugin] = await db
    .select()
    .from(workspaceUiPlugins)
    .where(
      and(
        eq(workspaceUiPlugins.organizationId, organizationId),
        eq(workspaceUiPlugins.id, pluginId),
      ),
    )
    .limit(1);
  if (!plugin) return null;
  const [revision] = await db
    .select()
    .from(workspaceUiPluginRevisions)
    .where(
      and(
        eq(workspaceUiPluginRevisions.organizationId, organizationId),
        eq(workspaceUiPluginRevisions.pluginId, plugin.id),
        eq(workspaceUiPluginRevisions.id, revisionId),
      ),
    )
    .limit(1);
  if (!revision) return null;
  return { plugin, revision };
}

export function registerUiPluginActions(
  actions: ActionRegistry,
  bus: EventBus,
  prompts?: AgentPromptRegistry,
): void {
  prompts?.register(
    "workspace",
    agentPrompt({
      name: "workspace.createUiPlugin",
      title: "Build a zero-deploy Runtime UI Plugin",
      description:
        "Author or update a sandboxed Runtime UI Plugin draft mounted at /ui/<slug> (ADR 0107).",
      permission: APP_MANAGE,
      task: "Create or update a sandboxed Runtime UI Plugin draft in OwnEverything.",
      how: "Check workspace_uiPlugin_list first, then call workspace_uiPlugin_create or workspace_uiPlugin_revision_create with jsBody, optional cssBody, and scoped capabilities (moduleSlugs for custom modules, projectIds for projects). Render into #oe-root using window.oe and share the /ui/<slug> URL so the owner can preview with synthetic data and approve.",
    }),
  );

  actions.register("workspace", {
    name: "workspace.uiPlugin.list",
    description:
      "List Runtime UI Plugins in this workspace with active/draft revision metadata (source code omitted).",
    permission: "member:read",
    mutation: false,
    managedAgentCallable: false,
    riskTier: "read",
    agent: uiPluginListForAgents,
    input: ListUiPluginsInput,
    output: z.array(UiPluginSummary),
    authorize: liveMember,
    handler: async (input, ctx) => {
      const plugins = await ctx.tx
        .select()
        .from(workspaceUiPlugins)
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            input.includeDisabled ? undefined : eq(workspaceUiPlugins.enabled, true),
          ),
        )
        .orderBy(asc(workspaceUiPlugins.createdAt), asc(workspaceUiPlugins.name));
      if (plugins.length === 0) return [];
      const canManage = ctx.permissions.includes(APP_MANAGE);
      const allRevisions = await ctx.tx
        .select(REVISION_SUMMARY_COLUMNS)
        .from(workspaceUiPluginRevisions)
        .where(
          and(
            eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
            canManage ? undefined : eq(workspaceUiPluginRevisions.status, "approved"),
          ),
        )
        .orderBy(desc(workspaceUiPluginRevisions.revisionNumber));
      const byPlugin = new Map<string, RevisionSummaryRow[]>();
      for (const rev of allRevisions) {
        const list = byPlugin.get(rev.pluginId) ?? [];
        list.push(rev);
        byPlugin.set(rev.pluginId, list);
      }
      return plugins
        .filter((p) => canManage || p.enabled)
        .map((p) => toPluginSummary(p, byPlugin.get(p.id) ?? []));
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.get",
    description:
      "Read a Runtime UI Plugin's metadata, revision history, approval events, and optional revision source.",
    permission: "member:read",
    mutation: false,
    managedAgentCallable: false,
    riskTier: "read",
    input: GetUiPluginInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.id,
        slug: input.slug,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      const canManage = ctx.permissions.includes(APP_MANAGE);
      if (!canManage && !loaded.plugin.enabled) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      // Non-managers only see approved revisions (never unapproved drafts or draft source).
      const visibleRevisions = canManage
        ? loaded.revisions
        : loaded.revisions.filter((r) => r.status === "approved");
      if (
        input.revisionId &&
        !visibleRevisions.some((r) => r.id === input.revisionId)
      ) {
        throw new ActionError("NOT_FOUND", "Requested revision was not found");
      }
      const events = canManage
        ? await ctx.tx
            .select()
            .from(workspaceUiPluginRevisionEvents)
            .where(
              and(
                eq(
                  workspaceUiPluginRevisionEvents.organizationId,
                  ctx.organizationId,
                ),
                eq(workspaceUiPluginRevisionEvents.pluginId, loaded.plugin.id),
              ),
            )
            .orderBy(desc(workspaceUiPluginRevisionEvents.createdAt))
            .limit(30)
        : undefined;
      const activeRevNumber = loaded.plugin.activeRevisionId
        ? (visibleRevisions.find((r) => r.id === loaded.plugin.activeRevisionId)
            ?.revisionNumber ?? 0)
        : 0;
      const defaultSelectedSummary = input.revisionId
        ? visibleRevisions.find((r) => r.id === input.revisionId) ?? null
        : visibleRevisions.find(
            (r) => r.status === "draft" && r.revisionNumber > activeRevNumber,
          ) ??
          (loaded.plugin.activeRevisionId
            ? visibleRevisions.find((r) => r.id === loaded.plugin.activeRevisionId) ?? null
            : null) ??
          visibleRevisions[0] ??
          null;
      const includeSource = canManage && input.includeSource;
      const selectedRevision =
        includeSource && defaultSelectedSummary
          ? await loadRevisionWithSource(
              ctx.tx,
              ctx.organizationId,
              loaded.plugin.id,
              defaultSelectedSummary.id,
            )
          : null;
      return toPluginView(loaded.plugin, visibleRevisions, {
        selectedRevision,
        includeSource,
        events,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.create",
    description:
      "Create a new Runtime UI Plugin and its initial immutable draft revision (disabled until a human owner approves and publishes it).",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: true,
    riskTier: "internal_write",
    input: CreateUiPluginInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      if (isReservedUiPluginSlug(input.slug)) {
        throw new ActionError(
          "INVALID_INPUT",
          `Slug "${input.slug}" is reserved`,
        );
      }
      const sourceCheck = validateUiPluginSource(input.jsBody, input.cssBody);
      if (!sourceCheck.ok) {
        throw new ActionError(
          "INVALID_INPUT",
          sourceCheck.error ?? "Invalid UI plugin source",
        );
      }
      validateUiPluginCapabilitiesAgainstRegistry(actions, input.capabilities);

      await acquireOrgUiPluginLockInTx(ctx);
      await enforceOrgDraftAndStorageQuotasInTx(ctx, sourceCheck.byteSize);

      const [existing] = await ctx.tx
        .select({ id: workspaceUiPlugins.id })
        .from(workspaceUiPlugins)
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.slug, input.slug),
          ),
        )
        .limit(1);
      if (existing) {
        throw new ActionError(
          "CONFLICT",
          `A UI plugin with slug "${input.slug}" already exists`,
        );
      }

      const pluginId = randomUUID();
      const revisionId = randomUUID();
      const now = new Date();
      const contentSha256 = computeContentSha256({
        sdkVersion: input.sdkVersion,
        capabilities: input.capabilities,
        cssBody: input.cssBody,
        jsBody: input.jsBody,
        proposedName: input.name,
        proposedDescription: input.description,
        proposedIcon: input.icon,
      });
      const authoredByActorKind =
        ctx.actor.kind === "user" && ctx.actor.personalAi ? "agent" : "user";
      const authoredByActorId =
        ctx.actor.kind === "user" && ctx.actor.personalAi
          ? `personal-ai:${ctx.actor.personalAi.tokenId}`
          : ctx.actor.id;

      const [plugin] = await ctx.tx
        .insert(workspaceUiPlugins)
        .values({
          id: pluginId,
          organizationId: ctx.organizationId,
          slug: input.slug,
          name: input.name,
          description: input.description,
          icon: input.icon,
          enabled: false,
          activeRevisionId: null,
          version: 1,
          createdBy: ctx.actor.id,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const [revision] = await ctx.tx
        .insert(workspaceUiPluginRevisions)
        .values({
          id: revisionId,
          organizationId: ctx.organizationId,
          pluginId,
          revisionNumber: 1,
          status: "draft",
          sdkVersion: input.sdkVersion,
          summary: input.summary,
          proposedName: input.name,
          proposedDescription: input.description,
          proposedIcon: input.icon,
          capabilitiesJson: input.capabilities,
          cssBody: input.cssBody,
          jsBody: input.jsBody,
          contentSha256,
          byteSize: sourceCheck.byteSize,
          authoredByActorKind,
          authoredByActorId,
          createdAt: now,
        })
        .returning();

      await recordRevisionEventInTx(ctx, {
        pluginId,
        pluginSlug: input.slug,
        revisionId,
        revisionNumber: 1,
        eventKind: "draft_created",
        contentSha256,
        capabilitiesSnapshot: input.capabilities,
        note: input.summary || null,
      });

      await publishUiPluginChanged(bus, ctx, { id: pluginId, slug: input.slug }, "created", {
        revisionId,
        revisionNumber: 1,
      });

      return toPluginView(plugin!, [revision!], {
        selectedRevision: revision!,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.revision.create",
    description:
      "Push a new immutable draft revision to an existing Runtime UI Plugin. Does not activate until a human owner approves it.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: true,
    riskTier: "internal_write",
    input: CreateUiPluginRevisionInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const sourceCheck = validateUiPluginSource(input.jsBody, input.cssBody);
      if (!sourceCheck.ok) {
        throw new ActionError(
          "INVALID_INPUT",
          sourceCheck.error ?? "Invalid UI plugin source",
        );
      }
      validateUiPluginCapabilitiesAgainstRegistry(actions, input.capabilities);

      await acquireOrgUiPluginLockInTx(ctx);

      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
        slug: input.slug,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }

      await enforceOrgDraftAndStorageQuotasInTx(
        ctx,
        sourceCheck.byteSize,
        loaded.plugin.id,
      );

      const nextRevNumber =
        loaded.revisions.reduce(
          (max, rev) => Math.max(max, rev.revisionNumber),
          0,
        ) + 1;
      const revisionId = randomUUID();
      const now = new Date();
      const proposedName = input.name ?? null;
      const proposedDescription = input.description ?? null;
      const proposedIcon = input.icon ?? null;
      const contentSha256 = computeContentSha256({
        sdkVersion: input.sdkVersion,
        capabilities: input.capabilities,
        cssBody: input.cssBody,
        jsBody: input.jsBody,
        proposedName,
        proposedDescription,
        proposedIcon,
      });
      const authoredByActorKind =
        ctx.actor.kind === "user" && ctx.actor.personalAi ? "agent" : "user";
      const authoredByActorId =
        ctx.actor.kind === "user" && ctx.actor.personalAi
          ? `personal-ai:${ctx.actor.personalAi.tokenId}`
          : ctx.actor.id;

      // Never mutate live plugin name/description/icon on draft push; proposed
      // metadata is hashed on the immutable revision and applied only on approval.
      const [updatedPlugin] = await ctx.tx
        .update(workspaceUiPlugins)
        .set({
          version: sql`${workspaceUiPlugins.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        )
        .returning();

      const [revision] = await ctx.tx
        .insert(workspaceUiPluginRevisions)
        .values({
          id: revisionId,
          organizationId: ctx.organizationId,
          pluginId: loaded.plugin.id,
          revisionNumber: nextRevNumber,
          status: "draft",
          sdkVersion: input.sdkVersion,
          summary: input.summary,
          proposedName,
          proposedDescription,
          proposedIcon,
          capabilitiesJson: input.capabilities,
          cssBody: input.cssBody,
          jsBody: input.jsBody,
          contentSha256,
          byteSize: sourceCheck.byteSize,
          authoredByActorKind,
          authoredByActorId,
          createdAt: now,
        })
        .returning();

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId,
        revisionNumber: nextRevNumber,
        eventKind: "draft_created",
        contentSha256,
        capabilitiesSnapshot: input.capabilities,
        note: input.summary || null,
      });

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        "draft_created",
        { revisionId, revisionNumber: nextRevNumber },
      );

      return toPluginView(updatedPlugin!, [revision!, ...loaded.revisions], {
        selectedRevision: revision!,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.revision.discard",
    description:
      "Discard an unapproved draft revision of a Runtime UI Plugin.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: true,
    riskTier: "internal_write",
    input: DiscardUiPluginRevisionInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      await acquireOrgUiPluginLockInTx(ctx);
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      if (loaded.plugin.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `UI plugin changed (expected version ${input.expectedVersion}, found ${loaded.plugin.version})`,
        );
      }
      const target = loaded.revisions.find((r) => r.id === input.revisionId);
      if (!target) {
        throw new ActionError("NOT_FOUND", "Revision was not found");
      }
      if (target.status !== "draft") {
        throw new ActionError(
          "CONFLICT",
          `Only draft revisions can be discarded (revision #${target.revisionNumber} is ${target.status})`,
        );
      }
      const now = new Date();
      const [updatedRev] = await ctx.tx
        .update(workspaceUiPluginRevisions)
        .set({ status: "discarded" })
        .where(
          and(
            eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
            eq(workspaceUiPluginRevisions.id, target.id),
          ),
        )
        .returning();
      const [updatedPlugin] = await ctx.tx
        .update(workspaceUiPlugins)
        .set({
          version: sql`${workspaceUiPlugins.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        )
        .returning();

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId: target.id,
        revisionNumber: target.revisionNumber,
        eventKind: "discarded",
        contentSha256: target.contentSha256,
        capabilitiesSnapshot: target.capabilitiesJson,
        note: input.note ?? null,
      });

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        "draft_discarded",
        { revisionId: target.id },
      );

      const nextRevisions = loaded.revisions.map((r) =>
        r.id === target.id ? updatedRev! : r,
      );
      const activeAfter = updatedPlugin!.activeRevisionId
        ? await loadRevisionWithSource(
            ctx.tx,
            ctx.organizationId,
            loaded.plugin.id,
            updatedPlugin!.activeRevisionId,
          )
        : null;
      return toPluginView(updatedPlugin!, nextRevisions, {
        selectedRevision: activeAfter,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.revision.approve",
    description:
      "Human-owner-only approval of an immutable UI plugin draft revision, bound to expectedVersion and contentSha256.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: false,
    governanceExcluded: true,
    riskTier: "admin",
    input: ApproveUiPluginRevisionInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      if (ctx.actor.kind !== "user" || ctx.actor.personalAi || ctx.actor.automation || ctx.actor.uiPlugin) {
        throw new ActionError(
          "FORBIDDEN",
          "Approving a UI plugin revision requires a direct human owner session",
        );
      }
      await acquireOrgUiPluginLockInTx(ctx);
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      if (loaded.plugin.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `UI plugin changed (expected version ${input.expectedVersion}, found ${loaded.plugin.version})`,
        );
      }
      const targetSummary = loaded.revisions.find(
        (r) => r.id === input.revisionId,
      );
      if (!targetSummary) {
        throw new ActionError("NOT_FOUND", "Revision was not found");
      }
      if (targetSummary.status !== "draft") {
        throw new ActionError(
          "CONFLICT",
          `Revision #${targetSummary.revisionNumber} is ${targetSummary.status} and cannot be approved`,
        );
      }
      const currentActiveNumber = loaded.plugin.activeRevisionId
        ? (loaded.revisions.find((r) => r.id === loaded.plugin.activeRevisionId)
            ?.revisionNumber ?? 0)
        : 0;
      if (targetSummary.revisionNumber <= currentActiveNumber) {
        throw new ActionError(
          "CONFLICT",
          `Draft revision #${targetSummary.revisionNumber} is older than active revision #${currentActiveNumber}; push a new revision or roll back to an approved revision`,
        );
      }
      const target = await loadRevisionWithSource(
        ctx.tx,
        ctx.organizationId,
        loaded.plugin.id,
        targetSummary.id,
      );
      if (!target) {
        throw new ActionError("NOT_FOUND", "Revision was not found");
      }
      // Verify immutable content integrity against both stored and recomputed SHA-256.
      const recomputedHash = computeContentSha256({
        sdkVersion: target.sdkVersion,
        capabilities: target.capabilitiesJson,
        cssBody: target.cssBody,
        jsBody: target.jsBody,
        proposedName: target.proposedName,
        proposedDescription: target.proposedDescription,
        proposedIcon: target.proposedIcon,
      });
      if (
        target.contentSha256 !== input.contentSha256 ||
        recomputedHash !== input.contentSha256
      ) {
        throw new ActionError(
          "CONFLICT",
          "Revision content hash does not match the reviewed contentSha256",
        );
      }
      const sourceCheck = validateUiPluginSource(target.jsBody, target.cssBody);
      if (!sourceCheck.ok) {
        throw new ActionError(
          "INVALID_INPUT",
          sourceCheck.error ?? "Invalid UI plugin source",
        );
      }
      validateUiPluginCapabilitiesAgainstRegistry(
        actions,
        target.capabilitiesJson,
        { callerPermissions: ctx.permissions },
      );

      if (input.enable && !loaded.plugin.enabled) {
        await enforceWorkspaceAppsLimitInTx(ctx);
      }

      const now = new Date();
      const [approvedRev] = await ctx.tx
        .update(workspaceUiPluginRevisions)
        .set({
          status: "approved",
          approvedByUserId: ctx.actor.id,
          approvedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
            eq(workspaceUiPluginRevisions.id, target.id),
          ),
        )
        .returning();

      // Supersede any older pending drafts so they cannot accidentally downgrade
      // the live plugin later or consume the organization pending-draft cap.
      const superseded = await ctx.tx
        .update(workspaceUiPluginRevisions)
        .set({ status: "discarded" })
        .where(
          and(
            eq(workspaceUiPluginRevisions.organizationId, ctx.organizationId),
            eq(workspaceUiPluginRevisions.pluginId, loaded.plugin.id),
            eq(workspaceUiPluginRevisions.status, "draft"),
            lt(
              workspaceUiPluginRevisions.revisionNumber,
              target.revisionNumber,
            ),
          ),
        )
        .returning({ id: workspaceUiPluginRevisions.id });
      const supersededIds = new Set(superseded.map((r) => r.id));

      const nextEnabled = input.enable ? true : loaded.plugin.enabled;
      const [updatedPlugin] = await ctx.tx
        .update(workspaceUiPlugins)
        .set({
          ...(target.proposedName ? { name: target.proposedName } : {}),
          ...(target.proposedDescription !== null
            ? { description: target.proposedDescription }
            : {}),
          ...(target.proposedIcon ? { icon: target.proposedIcon } : {}),
          activeRevisionId: target.id,
          enabled: nextEnabled,
          version: sql`${workspaceUiPlugins.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        )
        .returning();

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId: target.id,
        revisionNumber: target.revisionNumber,
        eventKind: "approved",
        contentSha256: target.contentSha256,
        capabilitiesSnapshot: target.capabilitiesJson,
        note: input.note ?? null,
      });
      if (nextEnabled) {
        await recordRevisionEventInTx(ctx, {
          pluginId: loaded.plugin.id,
          pluginSlug: loaded.plugin.slug,
          revisionId: target.id,
          revisionNumber: target.revisionNumber,
          eventKind: "activated",
          contentSha256: target.contentSha256,
          capabilitiesSnapshot: target.capabilitiesJson,
        });
      }

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        "approved",
        {
          revisionId: target.id,
          revisionNumber: target.revisionNumber,
          enabled: nextEnabled,
        },
      );

      const nextRevisions = loaded.revisions.map((r) =>
        r.id === target.id
          ? approvedRev!
          : supersededIds.has(r.id)
            ? { ...r, status: "discarded" as const }
            : r,
      );
      return toPluginView(updatedPlugin!, nextRevisions, {
        selectedRevision: approvedRev!,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.revision.rollback",
    description:
      "Human-owner-only rollback of a Runtime UI Plugin to a previously approved immutable revision.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: false,
    governanceExcluded: true,
    riskTier: "admin",
    input: RollbackUiPluginRevisionInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      if (ctx.actor.kind !== "user" || ctx.actor.personalAi || ctx.actor.automation || ctx.actor.uiPlugin) {
        throw new ActionError(
          "FORBIDDEN",
          "Rolling back a UI plugin requires a direct human owner session",
        );
      }
      await acquireOrgUiPluginLockInTx(ctx);
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      if (loaded.plugin.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `UI plugin changed (expected version ${input.expectedVersion}, found ${loaded.plugin.version})`,
        );
      }
      const targetSummary = loaded.revisions.find(
        (r) => r.id === input.revisionId,
      );
      if (!targetSummary) {
        throw new ActionError("NOT_FOUND", "Target revision was not found");
      }
      if (targetSummary.status !== "approved") {
        throw new ActionError(
          "CONFLICT",
          `Cannot roll back to revision #${targetSummary.revisionNumber} because its status is ${targetSummary.status}`,
        );
      }
      const target = await loadRevisionWithSource(
        ctx.tx,
        ctx.organizationId,
        loaded.plugin.id,
        targetSummary.id,
      );
      if (!target) {
        throw new ActionError("NOT_FOUND", "Target revision was not found");
      }
      const recomputedHash = computeContentSha256({
        sdkVersion: target.sdkVersion,
        capabilities: target.capabilitiesJson,
        cssBody: target.cssBody,
        jsBody: target.jsBody,
        proposedName: target.proposedName,
        proposedDescription: target.proposedDescription,
        proposedIcon: target.proposedIcon,
      });
      if (
        target.contentSha256 !== input.contentSha256 ||
        recomputedHash !== input.contentSha256
      ) {
        throw new ActionError(
          "CONFLICT",
          "Target revision hash does not match the reviewed contentSha256",
        );
      }
      const sourceCheck = validateUiPluginSource(target.jsBody, target.cssBody);
      if (!sourceCheck.ok) {
        throw new ActionError(
          "INVALID_INPUT",
          sourceCheck.error ?? "Invalid UI plugin source",
        );
      }
      validateUiPluginCapabilitiesAgainstRegistry(
        actions,
        target.capabilitiesJson,
        { callerPermissions: ctx.permissions },
      );

      const now = new Date();
      const [updatedPlugin] = await ctx.tx
        .update(workspaceUiPlugins)
        .set({
          ...(target.proposedName ? { name: target.proposedName } : {}),
          ...(target.proposedDescription !== null
            ? { description: target.proposedDescription }
            : {}),
          ...(target.proposedIcon ? { icon: target.proposedIcon } : {}),
          activeRevisionId: target.id,
          version: sql`${workspaceUiPlugins.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        )
        .returning();

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId: target.id,
        revisionNumber: target.revisionNumber,
        eventKind: "rolled_back",
        contentSha256: target.contentSha256,
        capabilitiesSnapshot: target.capabilitiesJson,
        note: input.note ?? null,
      });

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        "rolled_back",
        { revisionId: target.id, revisionNumber: target.revisionNumber },
      );

      return toPluginView(updatedPlugin!, loaded.revisions, {
        selectedRevision: target,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.setEnabled",
    description:
      "Human-owner-only toggle to enable or immediately disable a Runtime UI Plugin.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: false,
    governanceExcluded: true,
    riskTier: "admin",
    input: SetUiPluginEnabledInput,
    output: UiPluginView,
    authorize: liveMember,
    handler: async (input, ctx) => {
      if (ctx.actor.kind !== "user" || ctx.actor.personalAi || ctx.actor.automation || ctx.actor.uiPlugin) {
        throw new ActionError(
          "FORBIDDEN",
          "Enabling or disabling a UI plugin requires a direct human owner session",
        );
      }
      await acquireOrgUiPluginLockInTx(ctx);
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      if (loaded.plugin.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `UI plugin changed (expected version ${input.expectedVersion}, found ${loaded.plugin.version})`,
        );
      }
      if (input.enabled) {
        const activeRev = loaded.plugin.activeRevisionId
          ? loaded.revisions.find(
              (r) =>
                r.id === loaded.plugin.activeRevisionId &&
                r.status === "approved",
            )
          : null;
        if (!activeRev) {
          throw new ActionError(
            "CONFLICT",
            "Approve a revision before enabling this UI plugin",
          );
        }
        validateUiPluginCapabilitiesAgainstRegistry(
          actions,
          activeRev.capabilitiesJson,
          { callerPermissions: ctx.permissions },
        );
        if (!loaded.plugin.enabled) {
          await enforceWorkspaceAppsLimitInTx(ctx);
        }
      }

      const now = new Date();
      const [updatedPlugin] = await ctx.tx
        .update(workspaceUiPlugins)
        .set({
          enabled: input.enabled,
          version: sql`${workspaceUiPlugins.version} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        )
        .returning();

      const activeRev = updatedPlugin!.activeRevisionId
        ? loaded.revisions.find((r) => r.id === updatedPlugin!.activeRevisionId)
        : null;

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId: activeRev?.id ?? null,
        revisionNumber: activeRev?.revisionNumber ?? null,
        eventKind: input.enabled ? "activated" : "disabled",
        contentSha256: activeRev?.contentSha256 ?? null,
        capabilitiesSnapshot: activeRev?.capabilitiesJson ?? null,
      });

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        input.enabled ? "enabled" : "disabled",
      );

      const activeWithSource = activeRev
        ? await loadRevisionWithSource(
            ctx.tx,
            ctx.organizationId,
            loaded.plugin.id,
            activeRev.id,
          )
        : null;
      return toPluginView(updatedPlugin!, loaded.revisions, {
        selectedRevision: activeWithSource,
        includeSource: true,
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.uiPlugin.delete",
    description:
      "Human-owner-only deletion of a Runtime UI Plugin and its revisions while retaining approval audit events.",
    permission: APP_MANAGE,
    mutation: true,
    agentInvocable: false,
    managedAgentCallable: false,
    personalAiCallable: false,
    governanceExcluded: true,
    riskTier: "admin",
    input: DeleteUiPluginInput,
    output: z.object({ deleted: z.literal(true), pluginId: z.string() }),
    authorize: liveMember,
    handler: async (input, ctx) => {
      if (ctx.actor.kind !== "user" || ctx.actor.personalAi || ctx.actor.automation || ctx.actor.uiPlugin) {
        throw new ActionError(
          "FORBIDDEN",
          "Deleting a UI plugin requires a direct human owner session",
        );
      }
      await acquireOrgUiPluginLockInTx(ctx);
      const loaded = await loadPluginAndRevisions(ctx.tx, ctx.organizationId, {
        id: input.pluginId,
      });
      if (!loaded) {
        throw new ActionError("NOT_FOUND", "UI plugin was not found");
      }
      if (loaded.plugin.version !== input.expectedVersion) {
        throw new ActionError(
          "CONFLICT",
          `UI plugin changed (expected version ${input.expectedVersion}, found ${loaded.plugin.version})`,
        );
      }

      const activeRev = loaded.plugin.activeRevisionId
        ? loaded.revisions.find((r) => r.id === loaded.plugin.activeRevisionId)
        : null;

      await recordRevisionEventInTx(ctx, {
        pluginId: loaded.plugin.id,
        pluginSlug: loaded.plugin.slug,
        revisionId: activeRev?.id ?? null,
        revisionNumber: activeRev?.revisionNumber ?? null,
        eventKind: "plugin_deleted",
        contentSha256: activeRev?.contentSha256 ?? null,
        capabilitiesSnapshot: activeRev?.capabilitiesJson ?? null,
        note: input.note ?? null,
      });

      // Clear activeRevisionId before delete to satisfy composite FK cleanly.
      await ctx.tx
        .update(workspaceUiPlugins)
        .set({ activeRevisionId: null, enabled: false })
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        );

      await ctx.tx
        .delete(workspaceUiPlugins)
        .where(
          and(
            eq(workspaceUiPlugins.organizationId, ctx.organizationId),
            eq(workspaceUiPlugins.id, loaded.plugin.id),
          ),
        );

      await publishUiPluginChanged(
        bus,
        ctx,
        { id: loaded.plugin.id, slug: loaded.plugin.slug },
        "deleted",
      );

      return { deleted: true as const, pluginId: loaded.plugin.id };
    },
  });
}
