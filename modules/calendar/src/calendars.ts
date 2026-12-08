import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  workspaceMemberNames,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import {
  CalendarExport,
  CalendarList,
  CalendarRecord,
  CalendarResult,
  CalendarSharing,
  EnsureCalendars,
  EnsuredCalendars,
  ExportCalendar,
  GetCalendarSharing,
  ShareCalendar,
  UpdateCalendar,
} from "@owneverything/contracts";
import {
  calendarAccess,
  member,
  readableCalendars,
  unavailableCalendar,
  type Calendar,
} from "./access.ts";
import { CalendarChanged } from "./index.ts";
import { calendarIcs } from "./occurrences.ts";
import { calendarGrants, calendars } from "./schema.ts";
import { publisher } from "./shared.ts";

const order = { team: 0, personal: 1 };

export function registerCalendarActions(actions: ActionRegistry, bus: EventBus) {
  const publish = publisher(bus);
  const changed = (
    row: Calendar,
    change: "created" | "updated" | "shared",
    ctx: Parameters<typeof publish>[3],
  ) =>
    publish(
      CalendarChanged.type,
      row.id,
      { id: row.id, version: row.version, change },
      ctx,
    );

  actions.register("calendar", {
    name: "calendar.calendar.list",
    description:
      "List calendars the current member can read: the team calendar, their own personal calendar and personal calendars shared with them, with effective access.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: CalendarList,
    authorize: async (_, ctx) => void (await member(ctx)),
    handler: async (_, ctx) => {
      const { userId, role } = await member(ctx);
      const readable = [
        ...(await readableCalendars(ctx.tx, ctx.organizationId, userId, role)).values(),
      ];
      const owners = await workspaceMemberNames(
        ctx.tx,
        ctx.organizationId,
        readable.flatMap((r) => (r.calendar.ownerId ? [r.calendar.ownerId] : [])),
      );
      const names = new Map(owners.map((o) => [o.id, o.name]));
      const rows = readable
        .map(({ calendar, access }) =>
          CalendarRecord.parse({
            id: calendar.id,
            kind: calendar.kind,
            name: calendar.name,
            color: calendar.color,
            visibility: calendar.visibility,
            ownerId: calendar.ownerId,
            ownerName: calendar.ownerId
              ? (names.get(calendar.ownerId) ?? null)
              : null,
            access,
            version: calendar.version,
          }),
        )
        .sort(
          (a, b) =>
            order[a.kind] - order[b.kind] ||
            Number(b.ownerId === userId) - Number(a.ownerId === userId) ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
        );
      return {
        calendars: rows,
        hasTeamCalendar: rows.some((r) => r.kind === "team"),
        hasPersonalCalendar: rows.some(
          (r) => r.kind === "personal" && r.ownerId === userId,
        ),
      };
    },
  });

  actions.register("calendar", {
    name: "calendar.calendar.ensure",
    description:
      "Create the workspace team calendar and the caller's private personal calendar when they do not exist yet. Safe to repeat.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: EnsureCalendars,
    output: EnsuredCalendars,
    authorize: async (_, ctx) => {
      if ((await member(ctx)).role === "viewer")
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
    },
    handler: async (_, ctx) => {
      const { userId } = await member(ctx);
      const [me] = await workspaceMemberNames(ctx.tx, ctx.organizationId, [userId]);
      const inserted = await ctx.tx
        .insert(calendars)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          kind: "team",
          name: "Team calendar",
          color: "blue",
          ownerId: null,
          visibility: "workspace",
        })
        .onConflictDoNothing()
        .returning();
      const personal = await ctx.tx
        .insert(calendars)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          kind: "personal",
          name: me?.name ?? "Personal calendar",
          color: "green",
          ownerId: userId,
          visibility: "private",
        })
        .onConflictDoNothing()
        .returning();
      for (const row of [...inserted, ...personal])
        await changed(row, "created", ctx);
      const [team] = await ctx.tx
        .select({ id: calendars.id })
        .from(calendars)
        .where(
          and(
            eq(calendars.organizationId, ctx.organizationId),
            eq(calendars.kind, "team"),
          ),
        );
      const [mine] = await ctx.tx
        .select({ id: calendars.id })
        .from(calendars)
        .where(
          and(
            eq(calendars.organizationId, ctx.organizationId),
            eq(calendars.kind, "personal"),
            eq(calendars.ownerId, userId),
          ),
        );
      return { teamCalendarId: team!.id, personalCalendarId: mine!.id };
    },
  });

  actions.register("calendar", {
    name: "calendar.calendar.update",
    description:
      "Rename a calendar or change its color, with an expected version. Workspace owners change the team calendar; only its owner changes a personal calendar.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "internal_write",
    input: UpdateCalendar,
    output: CalendarResult,
    authorize: async (input, ctx) => {
      const { userId, role } = await member(ctx);
      const found = await calendarAccess(
        ctx.tx,
        ctx.organizationId,
        userId,
        role,
        input.id,
      );
      if (!found) throw unavailableCalendar();
      const allowed =
        found.calendar.kind === "team" ? role === "owner" : found.access === "owner";
      if (!allowed || role === "viewer")
        throw new ActionError(
          "FORBIDDEN",
          found.calendar.kind === "team"
            ? "Only workspace owners can change the team calendar"
            : "Only the calendar's owner can change it",
        );
    },
    handler: async ({ id, expectedVersion, ...fields }, ctx) => {
      const [current] = await ctx.tx
        .select()
        .from(calendars)
        .where(and(eq(calendars.organizationId, ctx.organizationId), eq(calendars.id, id)))
        .for("update");
      if (!current) throw unavailableCalendar();
      if (current.version !== expectedVersion)
        throw new ActionError("CONFLICT", "Calendar changed; reload before saving");
      const [row] = await ctx.tx
        .update(calendars)
        .set({
          ...(fields.name !== undefined ? { name: fields.name } : {}),
          ...(fields.color !== undefined ? { color: fields.color } : {}),
          version: current.version + 1,
        })
        .where(and(eq(calendars.organizationId, ctx.organizationId), eq(calendars.id, id)))
        .returning();
      await changed(row!, "updated", ctx);
      return { id: row!.id, version: row!.version };
    },
  });

  async function ownedPersonal(id: string, ctx: Parameters<typeof member>[0], lock = false) {
    const { userId, role } = await member(ctx);
    const found = await calendarAccess(ctx.tx, ctx.organizationId, userId, role, id, lock);
    if (!found) throw unavailableCalendar();
    if (found.calendar.kind !== "personal" || found.access !== "owner")
      throw new ActionError(
        "FORBIDDEN",
        "Only a personal calendar's owner manages its sharing",
      );
    return { ...found, userId, role };
  }

  actions.register("calendar", {
    name: "calendar.calendar.sharing",
    description:
      "Owner only: read a personal calendar's visibility and explicit member grants.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: GetCalendarSharing,
    output: CalendarSharing,
    authorize: async (input, ctx) => void (await ownedPersonal(input.id, ctx)),
    handler: async (input, ctx) => {
      const { calendar } = await ownedPersonal(input.id, ctx);
      const grants = await ctx.tx
        .select()
        .from(calendarGrants)
        .where(
          and(
            eq(calendarGrants.organizationId, ctx.organizationId),
            eq(calendarGrants.calendarId, calendar.id),
          ),
        )
        .orderBy(calendarGrants.userId);
      const names = new Map(
        (
          await workspaceMemberNames(
            ctx.tx,
            ctx.organizationId,
            grants.map((g) => g.userId),
          )
        ).map((m) => [m.id, m.name]),
      );
      return {
        id: calendar.id,
        version: calendar.version,
        visibility: calendar.visibility,
        grants: grants.map((g) => ({
          userId: g.userId,
          access: g.access,
          name: names.get(g.userId) ?? null,
        })),
      };
    },
  });

  actions.register("calendar", {
    name: "calendar.calendar.share",
    description:
      "Owner only: set a personal calendar's visibility (private or workspace) and replace its explicit member grants, with an expected version. Workspace ownership grants no access to personal calendars.",
    permission: "calendar:write",
    mutation: true,
    riskTier: "admin",
    input: ShareCalendar,
    output: CalendarResult,
    authorize: async (input, ctx) => {
      const { userId } = await ownedPersonal(input.id, ctx);
      if (input.grants.some((g) => g.userId === userId))
        throw new ActionError("INVALID_INPUT", "The owner always has access");
    },
    handler: async (input, ctx) => {
      const { calendar, userId } = await ownedPersonal(input.id, ctx, true);
      if (calendar.version !== input.expectedVersion)
        throw new ActionError("CONFLICT", "Calendar sharing changed; reload before saving");
      const existing = await ctx.tx
        .select({ userId: calendarGrants.userId })
        .from(calendarGrants)
        .where(
          and(
            eq(calendarGrants.organizationId, ctx.organizationId),
            eq(calendarGrants.calendarId, calendar.id),
          ),
        );
      const kept = new Set(existing.map((g) => g.userId));
      const added = input.grants.map((g) => g.userId).filter((id) => !kept.has(id));
      if (
        added.length &&
        (await workspaceMemberNames(ctx.tx, ctx.organizationId, added)).length !==
          added.length
      )
        throw new ActionError("INVALID_INPUT", "Share with current workspace members only");
      await ctx.tx
        .delete(calendarGrants)
        .where(
          and(
            eq(calendarGrants.organizationId, ctx.organizationId),
            eq(calendarGrants.calendarId, calendar.id),
          ),
        );
      if (input.grants.length)
        await ctx.tx.insert(calendarGrants).values(
          input.grants.map((g) => ({
            organizationId: ctx.organizationId,
            calendarId: calendar.id,
            userId: g.userId,
            access: g.access,
            grantedBy: userId,
          })),
        );
      const [row] = await ctx.tx
        .update(calendars)
        .set({ visibility: input.visibility, version: calendar.version + 1 })
        .where(and(eq(calendars.organizationId, ctx.organizationId), eq(calendars.id, calendar.id)))
        .returning();
      await changed(row!, "shared", ctx);
      return { id: row!.id, version: row!.version };
    },
  });

  actions.register("calendar", {
    name: "calendar.calendar.export",
    description:
      "Read-only iCalendar (.ics) export of one readable calendar for the current member: its events from 60 days ago to a year ahead, recurring events expanded. Invitations from other calendars are not included.",
    permission: "calendar:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ExportCalendar,
    output: CalendarExport,
    authorize: async (input, ctx) => {
      const { userId, role } = await member(ctx);
      if (!(await calendarAccess(ctx.tx, ctx.organizationId, userId, role, input.calendarId)))
        throw unavailableCalendar();
    },
    handler: async (input, ctx) => {
      const { userId, role } = await member(ctx);
      const found = await calendarAccess(
        ctx.tx,
        ctx.organizationId,
        userId,
        role,
        input.calendarId,
      );
      if (!found) throw unavailableCalendar();
      const result = await calendarIcs(ctx.tx, ctx.organizationId, found.calendar);
      const slug =
        found.calendar.name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 60) || "calendar";
      return { fileName: `${slug}.ics`, ...result };
    },
  });
}
