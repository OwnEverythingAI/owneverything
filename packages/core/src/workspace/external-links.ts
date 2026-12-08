import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DeleteExternalLinkInput,
  ListExternalLinksInput,
  UpsertExternalLinkInput,
  WorkspaceExternalLink,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import { managedAgents } from "./agent-schema.ts";
import { responsibleRole } from "./agents.ts";
import { CONNECTION_MANAGE, CONNECTION_READ } from "./connections.ts";
import { workspaceExternalLinks } from "./external-links-schema.ts";
import { requireWorkspaceMember, workspaceRole } from "./members.ts";

type ExternalLinkRow = typeof workspaceExternalLinks.$inferSelect;
type ExternalLinkView = z.infer<typeof WorkspaceExternalLink>;

export type UpsertWorkspaceExternalLinkTxInput = z.input<
  typeof UpsertExternalLinkInput
> & {
  externalAppSlug?: string | null;
};

function toView(row: ExternalLinkRow): ExternalLinkView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    module: row.module,
    recordType: row.recordType,
    recordId: row.recordId,
    externalAppId: row.externalAppId,
    ...(row.externalAppSlug ? { externalAppSlug: row.externalAppSlug } : {}),
    externalType: row.externalType,
    externalId: row.externalId,
    title: row.title,
    status: row.status,
    badgeTone: row.badgeTone,
    deepLinkUrl: row.deepLinkUrl,
    metadata: { ...(row.metadata ?? {}) },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function authorizeRead(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}

async function authorizeWrite(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
    if (role !== "owner" && role !== "editor") {
      throw new ActionError(
        "FORBIDDEN",
        "Only workspace editors and owners can manage external links",
      );
    }
    return;
  }
  if (ctx.actor.kind === "agent") {
    const [identity] = await ctx.tx
      .select()
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, ctx.organizationId),
          eq(managedAgents.agentId, ctx.actor.id),
        ),
      );
    if (identity || ctx.managedAgent) {
      if (!identity || !identity.enabled) {
        throw new ActionError(
          "FORBIDDEN",
          "Enabled managed agent is required to manage external links",
        );
      }
      const role = await responsibleRole(ctx.tx, ctx.organizationId, identity);
      if (role !== "owner" && role !== "editor") {
        throw new ActionError(
          "FORBIDDEN",
          "Managed agent requires an active editor or owner responsible member to manage external links",
        );
      }
    }
  }
}

/**
 * Idempotently creates or updates an external link on its composite unique key
 * `(organizationId, externalAppId, externalType, externalId, module, recordType, recordId)`.
 */
export async function upsertWorkspaceExternalLinkInTx(
  tx: DbExecutor,
  organizationId: string,
  input: UpsertWorkspaceExternalLinkTxInput,
): Promise<ExternalLinkView> {
  const { externalAppSlug: rawSlug, ...rest } = input;
  const parsed = UpsertExternalLinkInput.parse(rest);
  const normalizedSlug =
    typeof rawSlug === "string" && rawSlug.trim().length > 0
      ? rawSlug.trim()
      : rawSlug === null
        ? null
        : undefined;
  const now = new Date();
  const [saved] = await tx
    .insert(workspaceExternalLinks)
    .values({
      organizationId,
      id: randomUUID(),
      module: parsed.module,
      recordType: parsed.recordType,
      recordId: parsed.recordId,
      externalAppId: parsed.externalAppId,
      ...(normalizedSlug !== undefined
        ? { externalAppSlug: normalizedSlug }
        : {}),
      externalType: parsed.externalType,
      externalId: parsed.externalId,
      title: parsed.title,
      status: parsed.status ?? null,
      badgeTone: parsed.badgeTone,
      deepLinkUrl: parsed.deepLinkUrl ?? null,
      metadata: parsed.metadata,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        workspaceExternalLinks.organizationId,
        workspaceExternalLinks.externalAppId,
        workspaceExternalLinks.externalType,
        workspaceExternalLinks.externalId,
        workspaceExternalLinks.module,
        workspaceExternalLinks.recordType,
        workspaceExternalLinks.recordId,
      ],
      set: {
        ...(normalizedSlug !== undefined
          ? { externalAppSlug: normalizedSlug }
          : {}),
        title: parsed.title,
        status: parsed.status ?? null,
        badgeTone: parsed.badgeTone,
        deepLinkUrl: parsed.deepLinkUrl ?? null,
        metadata: parsed.metadata,
        updatedAt: now,
      },
    })
    .returning();
  return toView(saved!);
}

export function registerExternalLinkActions(actions: ActionRegistry): void {
  actions.register("workspace", {
    name: "workspace.externalLink.list",
    description:
      "List linked external objects attached to a workspace record or external application.",
    permission: CONNECTION_READ,
    mutation: false,
    riskTier: "read",
    personalAiCallable: true,
    input: ListExternalLinksInput,
    output: z.array(WorkspaceExternalLink),
    authorize: authorizeRead,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(workspaceExternalLinks)
        .where(
          and(
            eq(workspaceExternalLinks.organizationId, ctx.organizationId),
            input.module
              ? eq(workspaceExternalLinks.module, input.module)
              : undefined,
            input.recordType
              ? eq(workspaceExternalLinks.recordType, input.recordType)
              : undefined,
            input.recordId
              ? eq(workspaceExternalLinks.recordId, input.recordId)
              : undefined,
            input.externalAppId
              ? eq(workspaceExternalLinks.externalAppId, input.externalAppId)
              : undefined,
            input.externalType
              ? eq(workspaceExternalLinks.externalType, input.externalType)
              : undefined,
            input.externalId
              ? eq(workspaceExternalLinks.externalId, input.externalId)
              : undefined,
          ),
        )
        .orderBy(
          desc(workspaceExternalLinks.updatedAt),
          desc(workspaceExternalLinks.id),
        )
        .limit(input.limit);
      return rows.map(toView);
    },
  });

  actions.register("workspace", {
    name: "workspace.externalLink.upsert",
    description:
      "Create or update an external object link attached to a workspace record.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    personalAiCallable: true,
    input: UpsertExternalLinkInput,
    output: WorkspaceExternalLink,
    touches: (input) => [
      { module: input.module, type: input.recordType, id: input.recordId },
    ],
    authorize: authorizeWrite,
    handler: async (input, ctx) =>
      upsertWorkspaceExternalLinkInTx(ctx.tx, ctx.organizationId, input),
  });

  actions.register("workspace", {
    name: "workspace.externalLink.delete",
    description: "Remove an external object link from a workspace record.",
    permission: CONNECTION_MANAGE,
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    input: DeleteExternalLinkInput,
    output: WorkspaceExternalLink,
    touches: (_input, output) => [
      { module: output.module, type: output.recordType, id: output.recordId },
    ],
    authorize: authorizeWrite,
    handler: async (input, ctx) => {
      const [deleted] = await ctx.tx
        .delete(workspaceExternalLinks)
        .where(
          and(
            eq(workspaceExternalLinks.organizationId, ctx.organizationId),
            eq(workspaceExternalLinks.id, input.id),
          ),
        )
        .returning();
      if (!deleted) {
        throw new ActionError("NOT_FOUND", "External link not found");
      }
      return toView(deleted);
    },
  });
}
