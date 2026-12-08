import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  workspaceRole,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import {
  CalendarFeed,
  CalendarFeedDocument,
  CalendarFeedToken,
  ChangeCalendarFeed,
  IssueCalendarFeed,
  IssuedCalendarFeed,
  ListCalendarFeeds,
  ReadCalendarFeed,
} from "@owneverything/contracts";
import { calendarAccess, member, unavailableCalendar } from "./access.ts";
import { CALENDAR_FEED_SERVICE, CalendarFeedChanged } from "./index.ts";
import { calendarIcs } from "./occurrences.ts";
import { calendarFeeds } from "./schema.ts";
import { publisher } from "./shared.ts";

/** The stored form of a feed token. The token itself is never stored. */
export const calendarFeedHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** 32 random bytes, prefixed so that secret scanners can recognise a leak. */
const newToken = () => `oe_cal_${randomBytes(32).toString("base64url")}`;

type Row = typeof calendarFeeds.$inferSelect;
const view = (row: Row): z.infer<typeof CalendarFeed> => ({
  calendarId: row.calendarId,
  version: row.version,
  status: row.revokedAt ? "revoked" : "active",
  createdAt: row.createdAt.toISOString(),
  revokedAt: row.revokedAt?.toISOString() ?? null,
});

export type CalendarRolePermissions = Readonly<
  Record<string, readonly string[]>
>;

export function registerFeedActions(
  actions: ActionRegistry,
  bus: EventBus,
  rolePermissions: CalendarRolePermissions | undefined,
) {
  const publish = publisher(bus);
  const changed = (row: Row, change: "issued" | "rotated" | "revoked", ctx: ActionContext) =>
    publish(
      CalendarFeedChanged.type,
      row.calendarId,
      { calendarId: row.calendarId, version: row.version, change },
      ctx,
    );
  /** The member must still be able to read the calendar to hold a feed for it. */
  async function readable(calendarId: string, ctx: ActionContext) {
    const { userId, role } = await member(ctx);
    if (!(await calendarAccess(ctx.tx, ctx.organizationId, userId, role, calendarId)))
      throw unavailableCalendar();
    return userId;
  }
  const mine = (ctx: ActionContext, calendarId: string) =>
    and(
      eq(calendarFeeds.organizationId, ctx.organizationId),
      eq(calendarFeeds.userId, ctx.actor.id),
      eq(calendarFeeds.calendarId, calendarId),
    );
  async function insert(ctx: ActionContext, calendarId: string, version: number) {
    const token = newToken();
    const [row] = await ctx.tx
      .insert(calendarFeeds)
      .values({
        organizationId: ctx.organizationId,
        userId: ctx.actor.id,
        calendarId,
        version,
        tokenHash: calendarFeedHash(token),
      })
      .returning();
    return { row: row!, token };
  }
  async function revokeActive(ctx: ActionContext, input: z.infer<typeof ChangeCalendarFeed>) {
    const [row] = await ctx.tx
      .update(calendarFeeds)
      .set({ revokedAt: sql`now()`, tokenHash: null })
      .where(
        and(
          mine(ctx, input.calendarId),
          isNull(calendarFeeds.revokedAt),
          eq(calendarFeeds.version, input.expectedVersion),
        ),
      )
      .returning();
    if (!row)
      throw new ActionError(
        "CONFLICT",
        "Subscription link changed or was already revoked; refresh",
      );
    return row;
  }

  actions.register("calendar", {
    name: "calendar.feed.list",
    description:
      "List the caller's own calendar subscription links (latest version per calendar) without their tokens.",
    permission: "calendar:feed",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListCalendarFeeds,
    output: z.array(CalendarFeed),
    authorize: async (_, ctx) => void (await member(ctx)),
    handler: async (_, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(calendarFeeds)
        .where(
          and(
            eq(calendarFeeds.organizationId, ctx.organizationId),
            eq(calendarFeeds.userId, ctx.actor.id),
          ),
        )
        .orderBy(calendarFeeds.calendarId, desc(calendarFeeds.version))
        .limit(500);
      const latest = new Map<string, Row>();
      for (const row of rows) if (!latest.has(row.calendarId)) latest.set(row.calendarId, row);
      return [...latest.values()].map(view);
    },
  });
  actions.register("calendar", {
    name: "calendar.feed.issue",
    description:
      "Issue a private, read-only subscription link for one calendar the caller can read. The token is returned once and only its hash is stored.",
    permission: "calendar:feed",
    mutation: true,
    riskTier: "external_effect",
    personalAiCallable: false,
    secretResultFields: ["token"],
    input: IssueCalendarFeed,
    output: IssuedCalendarFeed,
    authorize: async (input, ctx) => void (await readable(input.calendarId, ctx)),
    handler: async (input, ctx) => {
      await readable(input.calendarId, ctx);
      const [latest] = await ctx.tx
        .select()
        .from(calendarFeeds)
        .where(mine(ctx, input.calendarId))
        .orderBy(desc(calendarFeeds.version))
        .limit(1)
        .for("update");
      if (latest && !latest.revokedAt)
        throw new ActionError(
          "CONFLICT",
          "A subscription link already exists; rotate or revoke it",
        );
      const { row, token } = await insert(ctx, input.calendarId, (latest?.version ?? 0) + 1);
      await changed(row, "issued", ctx);
      return { ...view(row), token };
    },
  });
  actions.register("calendar", {
    name: "calendar.feed.rotate",
    description:
      "Replace the caller's subscription link for a calendar with a new token and revoke the old one, with an expected version. The new token is returned once.",
    permission: "calendar:feed",
    mutation: true,
    riskTier: "external_effect",
    personalAiCallable: false,
    secretResultFields: ["token"],
    input: ChangeCalendarFeed,
    output: IssuedCalendarFeed,
    authorize: async (input, ctx) => void (await readable(input.calendarId, ctx)),
    handler: async (input, ctx) => {
      await readable(input.calendarId, ctx);
      const old = await revokeActive(ctx, input);
      const { row, token } = await insert(ctx, input.calendarId, old.version + 1);
      await changed(row, "rotated", ctx);
      return { ...view(row), token };
    },
  });
  actions.register("calendar", {
    name: "calendar.feed.revoke",
    description:
      "Revoke the caller's subscription link for a calendar immediately and erase its stored hash, with an expected version. Works after losing access to the calendar.",
    permission: "calendar:feed",
    mutation: true,
    riskTier: "admin",
    input: ChangeCalendarFeed,
    output: CalendarFeed,
    authorize: async (_, ctx) => void (await member(ctx)),
    handler: async (input, ctx) => {
      const row = await revokeActive(ctx, input);
      await changed(row, "revoked", ctx);
      return view(row);
    },
  });

  const notFound = () => new ActionError("NOT_FOUND", "Feed not found");
  actions.register("calendar", {
    name: "calendar.feed.read",
    description:
      "Trusted feed route only: render the one calendar a valid subscription token names, after rechecking the member's current membership, role and calendar access. Every failure is NOT_FOUND.",
    permission: "calendar:serve",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ReadCalendarFeed,
    output: CalendarFeedDocument,
    authorize: async (_, ctx) => {
      if (ctx.actor.kind !== "service" || ctx.actor.id !== CALENDAR_FEED_SERVICE)
        throw new ActionError("FORBIDDEN", "Calendar feed service required");
    },
    handler: async (input, ctx) => {
      if (!CalendarFeedToken.safeParse(input.token).success) throw notFound();
      const [feed] = await ctx.tx
        .select()
        .from(calendarFeeds)
        .where(
          and(
            eq(calendarFeeds.organizationId, ctx.organizationId),
            eq(calendarFeeds.tokenHash, calendarFeedHash(input.token)),
            isNull(calendarFeeds.revokedAt),
          ),
        );
      if (!feed) throw notFound();
      const role = await workspaceRole(ctx.tx, ctx.organizationId, feed.userId);
      if (!role) throw notFound();
      if (
        rolePermissions &&
        !["calendar:read", "calendar:feed"].every((p) => rolePermissions[role]?.includes(p))
      )
        throw notFound();
      const found = await calendarAccess(
        ctx.tx,
        ctx.organizationId,
        feed.userId,
        role,
        feed.calendarId,
      );
      if (!found) throw notFound();
      return calendarIcs(ctx.tx, ctx.organizationId, found.calendar);
    },
  });
}
