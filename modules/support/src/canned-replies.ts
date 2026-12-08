import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  CannedReplyFields,
  CannedReplyPlaceholder,
  CannedReplyRecord,
  ListCannedReplies,
  RenderCannedReply,
  RenderedCannedReply,
  UpdateCannedReply,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  requireWorkspaceMember,
  workspaceMemberNames,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { cannedReplies } from "./schema.ts";
import { eventPublisher, loadTicket } from "./store.ts";

type Placeholder = z.infer<typeof CannedReplyPlaceholder>;
const PLACEHOLDER = /\{\{\s*(customer|ticket|agent)\s*\}\}/g;

/** Replace known placeholders; unknown values stay in the text and are reported. */
export function fillPlaceholders(
  body: string,
  values: Partial<Record<Placeholder, string>>,
) {
  const missing = new Set<Placeholder>();
  const text = body.replace(PLACEHOLDER, (match, name: Placeholder) => {
    const value = values[name];
    if (value === undefined) {
      missing.add(name);
      return match;
    }
    return value;
  });
  return {
    body: text,
    missing: CannedReplyPlaceholder.options.filter((name) => missing.has(name)),
  };
}

export function installCannedReplies({
  actions,
  bus,
}: Parameters<ServerPlugin["install"]>[0]) {
  const publish = eventPublisher(bus);
  const scope = (ctx: ActionContext) =>
    eq(cannedReplies.organizationId, ctx.organizationId);
  async function load(ctx: ActionContext, id: string, lock = false) {
    const query = ctx.tx
      .select()
      .from(cannedReplies)
      .where(and(scope(ctx), eq(cannedReplies.id, id)));
    const [row] = lock ? await query.for("update") : await query;
    if (!row)
      throw new ActionError("NOT_FOUND", "Canned reply is not available");
    return row;
  }
  const withEditable = (ctx: ActionContext, row: typeof cannedReplies.$inferSelect) => ({
    ...row,
    editable: row.author.kind === "user" && ctx.actor.kind === "user" && row.author.id === ctx.actor.id,
  });
  /** Archived replies are visible only to their author. */
  const visible = (ctx: ActionContext, row: typeof cannedReplies.$inferSelect) =>
    !row.archived ||
    (row.author.kind === ctx.actor.kind && row.author.id === ctx.actor.id);
  actions.register("support", {
    name: "support.cannedReply.list",
    description:
      "List the workspace's canned replies by title, then ID; use after to paginate. Archived replies appear only to their author when requested.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    input: ListCannedReplies,
    output: z.array(CannedReplyRecord),
    handler: async (input, ctx) => {
      let after: { title: string; id: string } | undefined;
      if (input.after) {
        const row = await load(ctx, input.after);
        after = { title: row.title, id: row.id };
      }
      const rows = await ctx.tx
        .select()
        .from(cannedReplies)
        .where(
          and(
            scope(ctx),
            input.includeArchived
              ? or(
                  eq(cannedReplies.archived, false),
                  and(
                    sql`${cannedReplies.author}->>'kind' = ${ctx.actor.kind}`,
                    sql`${cannedReplies.author}->>'id' = ${ctx.actor.id}`,
                  ),
                )
              : eq(cannedReplies.archived, false),
            after
              ? or(
                  gt(cannedReplies.title, after.title),
                  and(
                    eq(cannedReplies.title, after.title),
                    gt(cannedReplies.id, after.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(asc(cannedReplies.title), asc(cannedReplies.id))
        .limit(input.limit);
      return rows.map((row) => withEditable(ctx, row));
    },
  });
  actions.register("support", {
    name: "support.cannedReply.create",
    description:
      "Save a workspace canned reply. Placeholders {{customer}}, {{ticket}} and {{agent}} are filled when it is rendered.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    input: CannedReplyFields,
    output: CannedReplyRecord,
    authorize: async (_, ctx) => {
      await requireWorkspaceMember(ctx);
    },
    handler: async (input, ctx) => {
      const now = new Date().toISOString();
      const [row] = await ctx.tx
        .insert(cannedReplies)
        .values({
          ...input,
          organizationId: ctx.organizationId,
          id: randomUUID(),
          author: ctx.actor,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      await publish(
        "support.cannedReply.changed",
        row!.id,
        { id: row!.id, version: row!.version },
        ctx,
      );
      return withEditable(ctx, row!);
    },
  });
  actions.register("support", {
    name: "support.cannedReply.update",
    description:
      "Edit or archive your own canned reply with its expected version. Only the human author who is still a workspace member can change it.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateCannedReply,
    output: CannedReplyRecord,
    // Checked before overrides and receipt replay, like author-only message edits (ADR 0045).
    authorize: async (input, ctx) => {
      await requireWorkspaceMember(ctx);
      const row = await load(ctx, input.id);
      if (row.author.kind !== "user" || row.author.id !== ctx.actor.id)
        throw new ActionError(
          "FORBIDDEN",
          "Only the author can change this canned reply",
        );
    },
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      const current = await load(ctx, id, true);
      if (current.version !== expectedVersion)
        throw new ActionError(
          "CONFLICT",
          "Canned reply changed; refresh before saving",
        );
      const [row] = await ctx.tx
        .update(cannedReplies)
        .set({
          ...(fields.title !== undefined ? { title: fields.title } : {}),
          ...(fields.body !== undefined ? { body: fields.body } : {}),
          ...(fields.archived !== undefined ? { archived: fields.archived } : {}),
          updatedAt: new Date().toISOString(),
          version: sql`${cannedReplies.version} + 1`,
        })
        .where(and(scope(ctx), eq(cannedReplies.id, id)))
        .returning();
      await publish(
        "support.cannedReply.changed",
        id,
        { id, version: row!.version },
        ctx,
      );
      return withEditable(ctx, row!);
    },
  });
  actions.register("support", {
    name: "support.cannedReply.render",
    description:
      "Fill a canned reply's placeholders for a ticket: {{customer}} is the linked company (with customer:read), {{ticket}} the subject and {{agent}} your member name. Unavailable values stay in the text and are listed. Sends nothing.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    input: RenderCannedReply,
    output: RenderedCannedReply,
    handler: async ({ id, ticketId }, ctx) => {
      const reply = await load(ctx, id);
      if (!visible(ctx, reply))
        throw new ActionError("NOT_FOUND", "Canned reply is not available");
      const values: Partial<Record<Placeholder, string>> = {};
      if (ticketId) {
        const ticket = await loadTicket(ctx, ticketId);
        values.ticket = ticket.subject;
        if (ticket.companyId && ctx.permissions.includes("customer:read")) {
          const [company] = await ctx.tx
            .select({ name: companies.name })
            .from(companies)
            .where(
              and(
                eq(companies.organizationId, ctx.organizationId),
                eq(companies.id, ticket.companyId),
              ),
            );
          if (company) values.customer = company.name;
        }
      }
      if (ctx.actor.kind === "user") {
        const [me] = await workspaceMemberNames(ctx.tx, ctx.organizationId, [
          ctx.actor.id,
        ]);
        if (me) values.agent = me.name;
      }
      return fillPlaceholders(reply.body, values);
    },
  });
}
