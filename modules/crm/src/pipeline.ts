import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CrmConfigurationState,
  CrmPipelineConfiguration,
  CrmPipelinePreview,
  CrmPipelinePublication,
  CrmPipelineState,
  PreviewCrmPipeline,
  PublishCrmPipeline,
  RevertCrmPipeline,
} from "@owneverything/contracts";
import {
  ActionError,
  configurationHistory,
  configurationRevision,
  currentConfiguration,
  publishConfiguration,
  requireWorkspaceMember,
  type ActionContext,
  type DbExecutor,
  type ServerPlugin,
} from "@owneverything/core";
import { deals } from "./schema.ts";
import { familyOf } from "./records.ts";
import { lockPipeline, publishChanged, requireCrmReader } from "./shared.ts";

export const pipelineConfigurationKey = "crm.pipeline";
export const pipelineSchemaVersion = 1;
/** The hard-coded default: the six original stages (ADR 0047). */
export const defaultPipeline: CrmPipelineConfiguration = {
  stages: [
    { key: "discovery", label: "Discovery", probability: 10, category: "open" },
    { key: "qualified", label: "Qualified", probability: 25, category: "open" },
    { key: "proposal", label: "Proposal", probability: 50, category: "open" },
    { key: "negotiation", label: "Negotiation", probability: 75, category: "open" },
    { key: "won", label: "Won", probability: 100, category: "won" },
    { key: "lost", label: "Lost", probability: 0, category: "lost" },
  ],
};

export async function currentPipeline(tx: DbExecutor, organizationId: string) {
  const current = await currentConfiguration(
    tx,
    organizationId,
    pipelineConfigurationKey,
  );
  return {
    revision: current,
    pipeline: current
      ? CrmPipelineConfiguration.parse(current.content)
      : defaultPipeline,
    configuration: current
      ? { revisionId: current.id, schemaVersion: current.schemaVersion }
      : null,
  };
}

/** Removed stages, with stored deal counts and which keys still need a mapping. */
async function impact(
  ctx: ActionContext,
  next: CrmPipelineConfiguration,
  mapping: Record<string, string>,
) {
  const { pipeline } = await currentPipeline(ctx.tx, ctx.organizationId);
  const keys = new Set(next.stages.map((stage) => stage.key));
  const open = new Set(
    next.stages.filter((s) => s.category === "open").map((s) => s.key),
  );
  const counts = new Map(
    (
      await ctx.tx
        .select({ key: deals.stageKey, count: sql<number>`count(*)::int` })
        .from(deals)
        .where(eq(deals.organizationId, ctx.organizationId))
        .groupBy(deals.stageKey)
    ).map((row) => [row.key, row.count]),
  );
  const removed = pipeline.stages
    .filter((stage) => !keys.has(stage.key))
    .map((stage) => ({
      key: stage.key,
      label: stage.label,
      dealCount: counts.get(stage.key) ?? 0,
    }));
  // Keys stored on deals that no pipeline revision names must be mapped too.
  for (const [key, dealCount] of counts)
    if (!keys.has(key) && !removed.some((stage) => stage.key === key))
      removed.push({ key, label: key, dealCount });
  for (const [from, to] of Object.entries(mapping)) {
    if (!removed.some((stage) => stage.key === from))
      throw new ActionError(
        "INVALID_INPUT",
        `Stage ${from} is not being removed; remove it from the mapping`,
      );
    if (!open.has(to))
      throw new ActionError(
        "INVALID_INPUT",
        `Map removed stages to an open stage of the new pipeline, not ${to}`,
      );
  }
  return {
    removed,
    unmappedKeys: removed
      .filter((stage) => stage.dealCount > 0 && !mapping[stage.key])
      .map((stage) => stage.key),
  };
}

/** Publish under the exclusive pipeline lock and move mapped deals atomically. */
async function publish(
  ctx: ActionContext,
  bus: Parameters<ServerPlugin["install"]>[0]["bus"],
  content: CrmPipelineConfiguration,
  expectedRevision: number | null,
  mapping: Record<string, string>,
) {
  await lockPipeline(ctx, true);
  const { unmappedKeys } = await impact(ctx, content, mapping);
  if (unmappedKeys.length)
    throw new ActionError(
      "INVALID_INPUT",
      `Map deals in removed stages before publishing: ${unmappedKeys.join(", ")}`,
    );
  const revision = await publishConfiguration(
    ctx,
    bus,
    pipelineConfigurationKey,
    pipelineSchemaVersion,
    content,
    expectedRevision,
  );
  let movedDeals = 0;
  for (const [from, to] of Object.entries(mapping)) {
    const moved = await ctx.tx
      .update(deals)
      .set({
        stageKey: to,
        stage: familyOf(to),
        version: sql`${deals.version} + 1`,
      })
      .where(
        and(eq(deals.organizationId, ctx.organizationId), eq(deals.stageKey, from)),
      )
      .returning({ id: deals.id, version: deals.version });
    movedDeals += moved.length;
    for (const deal of moved)
      await publishChanged(bus, ctx, "deal", deal, {
        reason: "pipeline-published",
      });
  }
  return CrmPipelinePublication.parse({ revision, movedDeals });
}

export function installPipeline({
  actions,
  bus,
  configurations,
}: Parameters<ServerPlugin["install"]>[0]) {
  configurations.register("crm", {
    key: pipelineConfigurationKey,
    schemaVersion: pipelineSchemaVersion,
    schema: CrmPipelineConfiguration,
  });
  actions.register("crm", {
    name: "crm.pipeline.get",
    description:
      "Read the current deal pipeline: ordered stages with probabilities and categories. Falls back to the six original stages.",
    permission: "deal:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: CrmPipelineState,
    authorize: requireCrmReader,
    handler: async (_input, ctx) => {
      const { pipeline, configuration } = await currentPipeline(
        ctx.tx,
        ctx.organizationId,
      );
      return { pipeline, configuration };
    },
  });
  const admin = {
    permission: "configuration:publish",
    authorize: async (_: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    },
  };
  actions.register("crm", {
    ...admin,
    name: "crm.configuration.get",
    description: "Read the current pipeline configuration and its history.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({ before: z.number().int().positive().optional() }),
    output: CrmConfigurationState,
    handler: async ({ before }, ctx) => {
      const { revision, pipeline } = await currentPipeline(
        ctx.tx,
        ctx.organizationId,
      );
      return {
        current: revision,
        pipeline,
        history: await configurationHistory(
          ctx.tx,
          ctx.organizationId,
          pipelineConfigurationKey,
          50,
          before,
        ),
      };
    },
  });
  actions.register("crm", {
    ...admin,
    name: "crm.configuration.preview",
    description:
      "Validate an unpublished pipeline and report removed stages and deals that need a mapping. Changes nothing.",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: PreviewCrmPipeline,
    output: CrmPipelinePreview,
    handler: async (input, ctx) => {
      const { removed, unmappedKeys } = await impact(
        ctx,
        input.content,
        input.stageMapping,
      );
      return { pipeline: input.content, removedStages: removed, unmappedKeys };
    },
  });
  actions.register("crm", {
    ...admin,
    name: "crm.configuration.publish",
    description:
      "Publish an immutable pipeline revision. Deals in removed stages move to their mapped open stage in the same transaction.",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    input: PublishCrmPipeline,
    output: CrmPipelinePublication,
    handler: (input, ctx) =>
      publish(ctx, bus, input.content, input.expectedRevision, input.stageMapping),
  });
  actions.register("crm", {
    ...admin,
    name: "crm.configuration.revert",
    description:
      "Publish an earlier pipeline as a new revision, validated against today's schema, with the same stage-mapping rule.",
    mutation: true,
    riskTier: "admin",
    agentInvocable: false,
    personalAiCallable: true,
    input: RevertCrmPipeline,
    output: CrmPipelinePublication,
    handler: async (input, ctx) => {
      const previous = await configurationRevision(
        ctx.tx,
        ctx.organizationId,
        pipelineConfigurationKey,
        input.revisionId,
      );
      const content = CrmPipelineConfiguration.safeParse(previous.content);
      if (!content.success)
        throw new ActionError(
          "INVALID_INPUT",
          "That revision is not valid under the current pipeline schema",
        );
      return publish(
        ctx,
        bus,
        content.data,
        input.expectedRevision,
        input.stageMapping,
      );
    },
  });
}
