import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AcknowledgeAllNotifications,
  AcknowledgeAllNotificationsResult,
  AcknowledgeNotification,
  CreateNotifications,
  CreateNotificationsResult,
  ListNotifications,
  Notification,
  NotificationChangedPayload,
  NotificationPage,
  NotificationPreferences,
  NotificationUnreadCount,
  ResolveNotifications,
  ResolveNotificationsResult,
  SetNotificationPreferences,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import { memberships } from "../auth/schema.ts";
import type { EventBus } from "../events/bus.ts";
import { requireWorkspaceMember } from "./members.ts";
import {
  notificationPreferences,
  workspaceNotifications as n,
} from "./notification-schema.ts";

/** Read and acknowledge your own notifications; every role holds it. */
export const NOTIFICATION_READ = "notification:read";
/**
 * Create and resolve notifications. Service-only: no browser role holds it.
 * Producers call `createNotifications` and `resolveNotifications` in their
 * own transaction instead.
 */
export const NOTIFICATION_CREATE = "notification:create";

type Row = typeof n.$inferSelect;
function view(row: Row): z.infer<typeof Notification> {
  return {
    id: row.id,
    version: row.version,
    source: row.source,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    record: { module: row.recordModule, type: row.recordType, id: row.recordId },
    createdAt: row.createdAt.toISOString(),
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
  };
}

/** Own-only actions need a person with live membership; agents and services never receive notifications. */
async function recipient(_input: unknown, ctx: ActionContext) {
  await requireWorkspaceMember(ctx);
}

async function mutedSources(ctx: ActionContext): Promise<string[]> {
  const [row] = await ctx.tx
    .select({ muted: notificationPreferences.mutedSources })
    .from(notificationPreferences)
    .where(
      and(
        eq(notificationPreferences.organizationId, ctx.organizationId),
        eq(notificationPreferences.userId, ctx.actor.id),
      ),
    );
  return row?.muted ?? [];
}

const own = (ctx: ActionContext) =>
  and(eq(n.organizationId, ctx.organizationId), eq(n.recipientId, ctx.actor.id));

/** Rows ordered before (or, with `inclusive`, at) the given own notification in newest-first order. */
async function cursor(ctx: ActionContext, id: string, inclusive: boolean) {
  const [row] = await ctx.tx
    .select({ id: n.id })
    .from(n)
    .where(and(own(ctx), eq(n.id, id)));
  if (!row)
    throw new ActionError("INVALID_INPUT", "Notification cursor is unavailable");
  const position = sql`(select ${n.createdAt}, ${n.id} from ${n} where ${n.organizationId} = ${ctx.organizationId} and ${n.id} = ${id})`;
  return inclusive
    ? sql`(${n.createdAt}, ${n.id}) <= ${position}`
    : sql`(${n.createdAt}, ${n.id}) < ${position}`;
}

/**
 * `workspace.notification.*` (ADR 0054). Registered by the core workspace
 * plugin so every module and customer plugin shares one store and one Home
 * inbox without importing each other.
 */
export function registerNotificationActions(
  actions: ActionRegistry,
  bus: EventBus,
) {
  async function changed(
    ctx: ActionContext,
    payload: z.infer<typeof NotificationChangedPayload>,
  ) {
    if (!payload.ids.length) return;
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.notification.changed",
        aggregateId: payload.recipientId ?? payload.ids[0]!,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload,
      },
      { tx: ctx.tx },
    );
  }

  actions.register("workspace", {
    name: "workspace.notification.create",
    description:
      "Trusted producers only: notify current members about a record with a short title, deduplicated per recipient by source and key. Never grants access to the record.",
    permission: NOTIFICATION_CREATE,
    mutation: true,
    riskTier: "admin",
    input: CreateNotifications,
    output: CreateNotificationsResult,
    authorize: async (input) => {
      if (!actions.plugins.get(input.source))
        throw new ActionError(
          "INVALID_INPUT",
          "Notification source must be an installed plugin",
        );
    },
    handler: async (input, ctx) => {
      const requested = [...new Set(input.recipientIds)];
      const members = (
        await ctx.tx
          .select({ id: memberships.userId })
          .from(memberships)
          .where(
            and(
              eq(memberships.organizationId, ctx.organizationId),
              inArray(memberships.userId, requested),
            ),
          )
      ).map((m) => m.id);
      const created = members.length
        ? await ctx.tx
            .insert(n)
            .values(
              members.map((recipientId) => ({
                organizationId: ctx.organizationId,
                id: randomUUID(),
                recipientId,
                source: input.source,
                kind: input.kind,
                dedupKey: input.dedupKey,
                title: input.title,
                summary: input.summary ?? null,
                recordModule: input.record.module,
                recordType: input.record.type,
                recordId: input.record.id,
                actor: ctx.actor,
              })),
            )
            .onConflictDoNothing()
            .returning({ id: n.id })
        : [];
      await changed(ctx, {
        ids: created.map((row) => row.id),
        recipientId: null,
        change: "created",
      });
      return {
        created: created.length,
        duplicates: members.length - created.length,
        skipped: requested.length - members.length,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.resolve",
    description:
      "Trusted producers only: acknowledge a source's notifications about these records or with these dedup keys, for example when the conversation was read or the message deleted.",
    permission: NOTIFICATION_CREATE,
    mutation: true,
    riskTier: "admin",
    input: ResolveNotifications,
    output: ResolveNotificationsResult,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .update(n)
        .set({ acknowledgedAt: sql`now()`, version: sql`${n.version} + 1` })
        .where(
          and(
            eq(n.organizationId, ctx.organizationId),
            eq(n.source, input.source),
            input.records
              ? sql`(${n.recordModule}, ${n.recordType}, ${n.recordId}) in (${sql.join(
                  input.records.map((r) => sql`(${r.module}, ${r.type}, ${r.id})`),
                  sql`, `,
                )})`
              : inArray(n.dedupKey, input.dedupKeys ?? []),
            isNull(n.acknowledgedAt),
            input.recipientIds
              ? inArray(n.recipientId, input.recipientIds)
              : undefined,
          ),
        )
        .returning({ id: n.id });
      await changed(ctx, {
        ids: rows.map((row) => row.id),
        recipientId:
          input.recipientIds?.length === 1 ? input.recipientIds[0]! : null,
        change: "resolved",
      });
      return { resolved: rows.length };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.list",
    description:
      "List your own notifications, newest first, unread or all, optionally by source and kind. Muted sources are hidden unless includeMuted is set. Continue with after = nextCursor.",
    permission: NOTIFICATION_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListNotifications,
    output: NotificationPage,
    authorize: recipient,
    handler: async (input, ctx) => {
      const muted = input.includeMuted ? [] : await mutedSources(ctx);
      const rows = await ctx.tx
        .select()
        .from(n)
        .where(
          and(
            own(ctx),
            input.status === "unread" ? isNull(n.acknowledgedAt) : undefined,
            input.source ? eq(n.source, input.source) : undefined,
            input.kind ? eq(n.kind, input.kind) : undefined,
            muted.length ? notInArray(n.source, muted) : undefined,
            input.after ? await cursor(ctx, input.after, false) : undefined,
          ),
        )
        .orderBy(desc(n.createdAt), desc(n.id))
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(view),
        nextCursor: rows.length > input.limit ? page.at(-1)!.id : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.count",
    description:
      "Count your unread notifications from unmuted sources, up to limit, for an unread badge.",
    permission: NOTIFICATION_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({
      limit: z.number().int().min(1).max(100).default(99),
    }),
    output: NotificationUnreadCount,
    authorize: recipient,
    handler: async (input, ctx) => {
      const muted = await mutedSources(ctx);
      const rows = await ctx.tx
        .select({ id: n.id })
        .from(n)
        .where(
          and(
            own(ctx),
            isNull(n.acknowledgedAt),
            muted.length ? notInArray(n.source, muted) : undefined,
          ),
        )
        .limit(input.limit + 1);
      return {
        unread: Math.min(rows.length, input.limit),
        more: rows.length > input.limit,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.acknowledge",
    description:
      "Acknowledge one of your own notifications. Repeating it changes nothing; pass expectedVersion to fail when it changed since you read it.",
    permission: NOTIFICATION_READ,
    mutation: true,
    riskTier: "internal_write",
    input: AcknowledgeNotification,
    output: Notification,
    authorize: recipient,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(n)
        .where(and(own(ctx), eq(n.id, input.id)))
        .for("update");
      if (!row) throw new ActionError("NOT_FOUND", "Notification is unavailable");
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== row.version
      )
        throw new ActionError(
          "CONFLICT",
          "This notification changed; reload your inbox",
        );
      if (row.acknowledgedAt) return view(row);
      const [updated] = await ctx.tx
        .update(n)
        .set({ acknowledgedAt: sql`now()`, version: row.version + 1 })
        .where(and(own(ctx), eq(n.id, input.id)))
        .returning();
      await changed(ctx, {
        ids: [row.id],
        recipientId: ctx.actor.id,
        change: "acknowledged",
      });
      return view(updated!);
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.acknowledgeAll",
    description:
      "Acknowledge all your unread notifications from unmuted sources, or from one source, through the newest one you saw.",
    permission: NOTIFICATION_READ,
    mutation: true,
    riskTier: "internal_write",
    input: AcknowledgeAllNotifications,
    output: AcknowledgeAllNotificationsResult,
    authorize: recipient,
    handler: async (input, ctx) => {
      const muted = input.source ? [] : await mutedSources(ctx);
      const rows = await ctx.tx
        .update(n)
        .set({ acknowledgedAt: sql`now()`, version: sql`${n.version} + 1` })
        .where(
          and(
            own(ctx),
            isNull(n.acknowledgedAt),
            input.source ? eq(n.source, input.source) : undefined,
            muted.length ? notInArray(n.source, muted) : undefined,
            input.through ? await cursor(ctx, input.through, true) : undefined,
          ),
        )
        .returning({ id: n.id });
      await changed(ctx, {
        ids: rows.map((row) => row.id),
        recipientId: ctx.actor.id,
        change: "acknowledged",
      });
      return { acknowledged: rows.length };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.preference.get",
    description: "Read your personal notification quiet setting.",
    permission: NOTIFICATION_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: NotificationPreferences,
    authorize: recipient,
    handler: async (_input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(notificationPreferences)
        .where(
          and(
            eq(notificationPreferences.organizationId, ctx.organizationId),
            eq(notificationPreferences.userId, ctx.actor.id),
          ),
        );
      return { mutedSources: row?.mutedSources ?? [], version: row?.version ?? 0 };
    },
  });

  actions.register("workspace", {
    name: "workspace.notification.preference.set",
    description:
      "Replace your muted notification sources at the expected version (0 for the first save). Muting hides a source from your inbox and badge; notifications are still stored.",
    permission: NOTIFICATION_READ,
    mutation: true,
    riskTier: "internal_write",
    input: SetNotificationPreferences,
    output: NotificationPreferences,
    authorize: recipient,
    handler: async (input, ctx) => {
      const muted = [...new Set(input.mutedSources)].sort();
      const key = and(
        eq(notificationPreferences.organizationId, ctx.organizationId),
        eq(notificationPreferences.userId, ctx.actor.id),
      );
      const [row] =
        input.expectedVersion === 0
          ? await ctx.tx
              .insert(notificationPreferences)
              .values({
                organizationId: ctx.organizationId,
                userId: ctx.actor.id,
                mutedSources: muted,
                version: 1,
              })
              .onConflictDoNothing()
              .returning()
          : await ctx.tx
              .update(notificationPreferences)
              .set({
                mutedSources: muted,
                version: input.expectedVersion + 1,
                updatedAt: sql`now()`,
              })
              .where(
                and(
                  key,
                  eq(notificationPreferences.version, input.expectedVersion),
                ),
              )
              .returning();
      if (!row)
        throw new ActionError(
          "CONFLICT",
          "Your notification settings changed; reload them",
        );
      return { mutedSources: row.mutedSources, version: row.version };
    },
  });
}

/** Partial compositions, such as module tests, may leave out the core workspace plugin. */
function installed(actions: ActionRegistry) {
  return actions.plugins.get("workspace")?.actions.includes(
    "workspace.notification.create",
  );
}

/**
 * Create notifications from trusted server code inside the caller's
 * transaction (ADR 0054). Adds the service-only `notification:create`
 * permission for this one call; overrides of `workspace.notification.create`
 * still apply. Pick recipients who can read the record: a notification never
 * grants access. A composition without the core workspace plugin skips it.
 */
export async function createNotifications(
  actions: ActionRegistry,
  ctx: ActionContext,
  input: z.input<typeof CreateNotifications>,
): Promise<z.infer<typeof CreateNotificationsResult>> {
  if (!installed(actions))
    return { created: 0, duplicates: 0, skipped: input.recipientIds.length };
  return CreateNotificationsResult.parse(
    await actions.invoke("workspace.notification.create", input, {
      ...ctx,
      permissions: [...ctx.permissions, NOTIFICATION_CREATE],
    }),
  );
}

/** Acknowledge a producer's notifications about records from trusted server code (ADR 0054). */
export async function resolveNotifications(
  actions: ActionRegistry,
  ctx: ActionContext,
  input: z.input<typeof ResolveNotifications>,
): Promise<z.infer<typeof ResolveNotificationsResult>> {
  if (!installed(actions)) return { resolved: 0 };
  return ResolveNotificationsResult.parse(
    await actions.invoke("workspace.notification.resolve", input, {
      ...ctx,
      permissions: [...ctx.permissions, NOTIFICATION_CREATE],
    }),
  );
}
