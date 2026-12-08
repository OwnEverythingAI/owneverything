import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  AgentIdentity,
  AgentIdentityChange,
  AgentIdentityPage,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  GetAgentIdentity,
  ListAgentIdentities,
  ReassignAgentIdentity,
  RegisterAgentIdentity,
  SetAgentIdentityGrants,
  SetAgentIdentityPolicy,
  UpdateAgentIdentity,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { EventBus } from "../events/bus.ts";
import { managedAgentGrants, managedAgents } from "./agent-schema.ts";
import { responsibleRole } from "./agents.ts";
import { workspaceRole } from "./members.ts";

type Identity = typeof managedAgents.$inferSelect;
type Grant = typeof managedAgentGrants.$inferSelect;
type View = z.infer<typeof AgentIdentity>;
type Grants = z.infer<typeof SetAgentIdentityGrants>["grants"];
type Change =
  | "registered"
  | "updated"
  | "enabled"
  | "disabled"
  | "reassigned"
  | "grants"
  | "policy";

/** Administration needs a person with live owner membership; agents never administer. */
async function liveOwner(_input: unknown, ctx: ActionContext) {
  if (
    ctx.actor.kind !== "user" ||
    (await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id)) !== "owner"
  )
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can manage registered agents",
    );
}

/** The responsible member must currently be an owner or editor. */
async function requireResponsible(ctx: ActionContext, userId: string) {
  const role = await workspaceRole(ctx.tx, ctx.organizationId, userId);
  if (role !== "owner" && role !== "editor")
    throw new ActionError(
      "INVALID_INPUT",
      "Choose a current workspace owner or editor as the responsible member",
    );
}

const scope = (ctx: ActionContext, agentId: string) =>
  and(
    eq(managedAgents.organizationId, ctx.organizationId),
    eq(managedAgents.agentId, agentId),
    eq(managedAgents.kind, "registered"),
  );

async function grantsOf(ctx: ActionContext, agentId: string) {
  return ctx.tx
    .select()
    .from(managedAgentGrants)
    .where(
      and(
        eq(managedAgentGrants.organizationId, ctx.organizationId),
        eq(managedAgentGrants.agentId, agentId),
      ),
    )
    .orderBy(asc(managedAgentGrants.resourceKind), asc(managedAgentGrants.resourceId));
}

async function view(
  ctx: ActionContext,
  row: Identity,
  grants?: Grant[],
): Promise<View> {
  const rows = grants ?? (await grantsOf(ctx, row.agentId));
  const channelRows = rows.filter((g) => g.resourceKind === "channel");
  const spaceRows = rows.filter((g) => g.resourceKind === "document-space");
  const writableChannels = channelRows
    .filter((g) => g.access === "write")
    .map((g) => g.resourceId);
  const writableDocumentSpaces = spaceRows
    .filter((g) => g.access === "write")
    .map((g) => g.resourceId);
  return {
    agentId: row.agentId,
    name: row.name ?? row.agentId,
    description: row.description ?? "",
    responsibleUserId: row.ownerUserId,
    enabled: row.enabled,
    active:
      row.enabled &&
      (await responsibleRole(ctx.tx, ctx.organizationId, row)) !== null,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: row.createdAt?.toISOString() ?? null,
    updatedAt: row.updatedAt?.toISOString() ?? null,
    autonomyPolicy: AgentAutonomyPolicy.parse(row.autonomyPolicy),
    grants: {
      projects: rows
        .filter((g) => g.resourceKind === "project")
        .map((g) => ({
          id: g.resourceId,
          access:
            g.access === "write"
              ? ("write" as const)
              : g.access === "propose"
                ? ("propose" as const)
                : ("read" as const),
        })),
      channels: channelRows.map((g) => g.resourceId),
      documentSpaces: spaceRows.map((g) => g.resourceId),
      ...(writableChannels.length ? { writableChannels } : {}),
      ...(writableDocumentSpaces.length ? { writableDocumentSpaces } : {}),
      briefs: row.briefs,
    },
  };
}

/** Stored grant rows for the requested grant set. */
function rowsFor(ctx: ActionContext, agentId: string, grants: Grants): Grant[] {
  const unique = <T extends { id: string }>(items: T[]) => [
    ...new Map(items.map((item) => [item.id, item])).values(),
  ];
  const normalizeResource = (
    items: readonly (string | { id: string; access: "read" | "write" })[],
  ) => {
    const map = new Map<string, "read" | "write">();
    for (const item of items) {
      const id = typeof item === "string" ? item : item.id;
      const access = typeof item === "string" ? "read" : item.access;
      if (map.get(id) !== "write") map.set(id, access);
    }
    return [...map.entries()].map(([id, access]) => ({ id, access }));
  };
  return [
    ...unique(grants.projects).map((g) => ({
      resourceKind: "project" as const,
      resourceId: g.id,
      access: g.access,
    })),
    ...normalizeResource(grants.channels).map((g) => ({
      resourceKind: "channel" as const,
      resourceId: g.id,
      access: g.access,
    })),
    ...normalizeResource(grants.documentSpaces).map((g) => ({
      resourceKind: "document-space" as const,
      resourceId: g.id,
      access: g.access,
    })),
  ].map((g) => ({ organizationId: ctx.organizationId, agentId, ...g }));
}

/**
 * Registers `workspace.agent.*` (ADR 0058). Grant resources are checked with
 * the granting owner's own access through the owning module's public actions
 * (`projects.project.get`, `messaging.channel.get` and `.access`,
 * `documents.space.access`); a kind whose module is not installed cannot be
 * granted. Each action call later rechecks the grant and the responsible
 * member's live access inside that module.
 */
export function registerAgentIdentityActions(
  actions: ActionRegistry,
  bus: EventBus,
) {
  async function changed(ctx: ActionContext, row: Identity, change: Change) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.agent.changed",
        aggregateId: row.agentId,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload: { agentId: row.agentId, version: row.version, change },
      },
      { tx: ctx.tx },
    );
  }
  async function locked(ctx: ActionContext, agentId: string, expected: number) {
    const [row] = await ctx.tx
      .select()
      .from(managedAgents)
      .where(scope(ctx, agentId))
      .for("update");
    if (!row)
      throw new ActionError("NOT_FOUND", "Registered agent is unavailable");
    if (row.version !== expected)
      throw new ActionError(
        "CONFLICT",
        "The agent changed; refresh before saving",
      );
    return row;
  }
  async function save(
    ctx: ActionContext,
    row: Identity,
    fields: Partial<Identity>,
    change: Change,
  ) {
    const [saved] = await ctx.tx
      .update(managedAgents)
      .set({ ...fields, version: row.version + 1, updatedAt: sql`now()` })
      .where(scope(ctx, row.agentId))
      .returning();
    await changed(ctx, saved!, change);
    return saved!;
  }
  async function invoke(
    module: string,
    name: string,
    input: unknown,
    ctx: ActionContext,
  ) {
    try {
      actions.get(name);
    } catch {
      throw new ActionError(
        "INVALID_INPUT",
        `${module} is not installed, so its resources cannot be granted`,
      );
    }
    return actions.invoke(name, input, ctx);
  }
  /** The granting owner must be able to read each new grant. */
  async function checkGrant(ctx: ActionContext, grant: Grant) {
    const refused = (what: string) =>
      new ActionError("INVALID_INPUT", `Choose ${what}`);
    try {
      if (grant.resourceKind === "project") {
        const project = await invoke(
          "Projects",
          "projects.project.get",
          { id: grant.resourceId },
          ctx,
        );
        if (!project) throw refused("a project you can read");
      } else if (grant.resourceKind === "document-space") {
        const access = z
          .object({ write: z.boolean() })
          .parse(
            await invoke(
              "Documents",
              "documents.space.access",
              { id: grant.resourceId },
              ctx,
            ),
          );
        if (grant.access === "write" && !access.write)
          throw refused("a document space you can write to");
      } else {
        const channel = z
          .object({ visibility: z.string() })
          .parse(
            await invoke(
              "Messaging",
              "messaging.channel.get",
              { channelId: grant.resourceId },
              ctx,
            ),
          );
        if (channel.visibility === "direct")
          throw refused("a workspace or private channel, not a direct conversation");
        if (grant.access === "write") {
          const access = z
            .object({ write: z.boolean() })
            .parse(
              await invoke(
                "Messaging",
                "messaging.channel.access",
                { channelId: grant.resourceId },
                ctx,
              ),
            );
          if (!access.write) throw refused("a channel you can post to");
        }
      }
    } catch (error) {
      if (error instanceof ActionError && error.code === "INVALID_INPUT")
        throw error;
      throw refused(
        grant.resourceKind === "project"
          ? "a project you can read"
          : grant.resourceKind === "channel"
            ? "a channel you can read"
            : "a document space you can read",
      );
    }
  }

  actions.register("workspace", {
    name: "workspace.agent.list",
    description:
      "List workspace-registered agent identities with their grants, by agent ID; use after to paginate.",
    permission: "agent:manage",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListAgentIdentities,
    output: AgentIdentityPage,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(managedAgents)
        .where(
          and(
            eq(managedAgents.organizationId, ctx.organizationId),
            eq(managedAgents.kind, "registered"),
            input.after ? gt(managedAgents.agentId, input.after) : undefined,
          ),
        )
        .orderBy(asc(managedAgents.agentId))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      // One transaction runs one query at a time; read each row in turn.
      const views: View[] = [];
      for (const row of page) views.push(await view(ctx, row));
      return {
        rows: views,
        nextAfter: rows.length > input.limit ? page.at(-1)!.agentId : null,
      };
    },
  });
  actions.register("workspace", {
    name: "workspace.agent.get",
    description: "Read one workspace-registered agent identity and its grants.",
    permission: "agent:manage",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetAgentIdentity,
    output: AgentIdentity,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(managedAgents)
        .where(scope(ctx, input.agentId));
      if (!row)
        throw new ActionError("NOT_FOUND", "Registered agent is unavailable");
      return view(ctx, row);
    },
  });
  actions.register("workspace", {
    name: "workspace.agent.register",
    description:
      "Register an agent identity (agent:<slug>) with a responsible owner or editor. It starts enabled with no grants.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: RegisterAgentIdentity,
    output: AgentIdentity,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      await requireResponsible(ctx, input.responsibleUserId);
      const [row] = await ctx.tx
        .insert(managedAgents)
        .values({
          organizationId: ctx.organizationId,
          agentId: input.agentId,
          ownerUserId: input.responsibleUserId,
          enabled: true,
          kind: "registered",
          name: input.name,
          description: input.description,
          version: 1,
          briefs: false,
          autonomyPolicy: input.autonomyPolicy ?? DEFAULT_AGENT_AUTONOMY_POLICY,
          createdBy: ctx.actor.id,
        })
        .onConflictDoNothing()
        .returning();
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "An agent with this ID already exists in the workspace",
        );
      await changed(ctx, row, "registered");
      return view(ctx, row, []);
    },
  });
  actions.register("workspace", {
    name: "workspace.agent.update",
    description: "Rename or describe a registered agent at its expected version.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: UpdateAgentIdentity,
    output: AgentIdentity,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const row = await locked(ctx, input.agentId, input.expectedVersion);
      return view(
        ctx,
        await save(
          ctx,
          row,
          {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined
              ? { description: input.description }
              : {}),
            ...(input.autonomyPolicy !== undefined
              ? { autonomyPolicy: input.autonomyPolicy }
              : {}),
          },
          "updated",
        ),
      );
    },
  });
  for (const change of ["enable", "disable"] as const)
    actions.register("workspace", {
      name: `workspace.agent.${change}`,
      description:
        change === "enable"
          ? "Enable a registered agent at its expected version. Its grants and credential apply again."
          : "Disable a registered agent at its expected version. Its credential and grants stop working until it is enabled.",
      permission: "agent:manage",
      mutation: true,
      riskTier: "admin",
      input: AgentIdentityChange,
      output: AgentIdentity,
      authorize: liveOwner,
      handler: async (input, ctx) => {
        const row = await locked(ctx, input.agentId, input.expectedVersion);
        const enabled = change === "enable";
        if (row.enabled === enabled)
          throw new ActionError(
            "CONFLICT",
            `The agent is already ${enabled ? "enabled" : "disabled"}`,
          );
        return view(
          ctx,
          await save(ctx, row, { enabled }, enabled ? "enabled" : "disabled"),
        );
      },
    });
  actions.register("workspace", {
    name: "workspace.agent.reassign",
    description:
      "Make another current owner or editor responsible for a registered agent. The receipt records the previous responsible member.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: ReassignAgentIdentity,
    output: AgentIdentity.extend({ previousResponsibleUserId: z.string() }),
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const row = await locked(ctx, input.agentId, input.expectedVersion);
      if (row.ownerUserId === input.responsibleUserId)
        throw new ActionError(
          "INVALID_INPUT",
          "This member is already responsible for the agent",
        );
      await requireResponsible(ctx, input.responsibleUserId);
      const saved = await save(
        ctx,
        row,
        { ownerUserId: input.responsibleUserId },
        "reassigned",
      );
      return {
        ...(await view(ctx, saved)),
        previousResponsibleUserId: row.ownerUserId,
      };
    },
  });
  actions.register("workspace", {
    name: "workspace.agent.setGrants",
    description:
      "Replace a registered agent's project, channel, document space and brief grants at its expected version. You must be able to read each new resource.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: SetAgentIdentityGrants,
    output: AgentIdentity,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const row = await locked(ctx, input.agentId, input.expectedVersion);
      const before = await grantsOf(ctx, row.agentId);
      const next = rowsFor(ctx, row.agentId, input.grants);
      const key = (g: Grant) => `${g.resourceKind}:${g.resourceId}:${g.access}`;
      const existing = new Set(before.map(key));
      for (const grant of next)
        if (!existing.has(key(grant))) await checkGrant(ctx, grant);
      await ctx.tx
        .delete(managedAgentGrants)
        .where(
          and(
            eq(managedAgentGrants.organizationId, ctx.organizationId),
            eq(managedAgentGrants.agentId, row.agentId),
          ),
        );
      if (next.length) await ctx.tx.insert(managedAgentGrants).values(next);
      const saved = await save(ctx, row, { briefs: input.grants.briefs }, "grants");
      return view(ctx, saved);
    },
  });
  actions.register("workspace", {
    name: "workspace.agent.setPolicy",
    description:
      "Replace a registered agent's autonomy policy at its expected version.",
    permission: "agent:manage",
    mutation: true,
    riskTier: "admin",
    input: SetAgentIdentityPolicy,
    output: AgentIdentity,
    authorize: liveOwner,
    handler: async (input, ctx) => {
      const row = await locked(ctx, input.agentId, input.expectedVersion);
      const saved = await save(
        ctx,
        row,
        { autonomyPolicy: input.autonomyPolicy },
        "policy",
      );
      return view(ctx, saved);
    },
  });
}
