import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  contacts,
  workspaceMemberNames,
  type ActionContext,
  type ActionRegistry,
  type EventBus,
} from "@owneverything/core";
import {
  DealRecord,
  DocumentRecord,
  EventFields,
  ProjectRecord,
  TicketRecord,
} from "@owneverything/contracts";
import {
  firstOccurrence,
  MAX_DURATION_DAYS,
  seriesEnd,
  type Series,
} from "./recurrence.ts";
import type { StoredRecurrence } from "./schema.ts";
import { DAY_MS, daysBetween, weekday } from "./time.ts";

export type EventInput = z.infer<typeof EventFields>;
export type LinkKind = EventInput["links"][number]["kind"];

export function publisher(bus: EventBus) {
  return (type: string, aggregateId: string, payload: unknown, ctx: ActionContext) =>
    bus.publish(
      {
        id: randomUUID(),
        type,
        aggregateId,
        organizationId: ctx.organizationId,
        occurredAt: new Date().toISOString(),
        actor: ctx.actor,
        payload,
      },
      { tx: ctx.tx },
    );
}

const invalid = (message: string) => new ActionError("INVALID_INPUT", message);

export function recurrenceOf(input: EventInput): StoredRecurrence {
  const r = input.recurrence;
  if (r.frequency === "none") return { frequency: "none" };
  if (r.frequency === "weekly")
    return {
      frequency: "weekly",
      weekdays: [...r.weekdays].sort(),
      until: r.until,
    };
  return { frequency: r.frequency, until: r.until };
}

export function seriesOf(input: EventInput): Series {
  return {
    allDay: input.allDay,
    timeZone: input.timeZone,
    startDate: input.start.date,
    startTime: input.allDay ? null : input.start.time,
    endDate: input.end.date,
    endTime: input.allDay ? null : input.end.time,
    recurrence: recurrenceOf(input),
  };
}

/** Checks that wall-clock values form a valid event and returns its stored instants. */
export function checkTimes(
  allDay: boolean,
  start: { date: string; time: string | null },
  end: { date: string; time: string | null },
  instants: { startMs: number; endMs: number },
) {
  if (allDay) {
    if (start.time !== null || end.time !== null)
      throw invalid("All-day events take dates without times");
    if (end.date < start.date)
      throw invalid("An all-day event must end on or after its start date");
    if (daysBetween(start.date, end.date) >= MAX_DURATION_DAYS)
      throw invalid(`Events last at most ${MAX_DURATION_DAYS} days`);
    return;
  }
  if (start.time === null || end.time === null)
    throw invalid("Timed events need a start and end time");
  if (instants.endMs <= instants.startMs)
    throw invalid("An event must end after it starts");
  if (instants.endMs - instants.startMs > MAX_DURATION_DAYS * DAY_MS)
    throw invalid(`Events last at most ${MAX_DURATION_DAYS} days`);
}

/** Validates the event's own fields (no database access) and returns its stored instants. */
export function eventInstants(input: EventInput) {
  const series = seriesOf(input);
  const first = firstOccurrence(series);
  checkTimes(input.allDay, input.start, input.end, first);
  const r = input.recurrence;
  if (r.frequency !== "none") {
    if (r.until !== null && r.until < input.start.date)
      throw invalid("Repeat until a date on or after the first occurrence");
    if (r.frequency === "weekly" && !r.weekdays.includes(weekday(input.start.date)))
      throw invalid("Weekly events must repeat on the first occurrence's weekday");
  }
  return { ...first, seriesEndMs: seriesEnd(series), series };
}

const linkSources: Record<
  LinkKind,
  { plugin: string; action: string; title(value: unknown): string; label: string }
> = {
  project: {
    plugin: "projects",
    action: "projects.project.get",
    title: (v) => ProjectRecord.parse(v).name,
    label: "Projects",
  },
  deal: {
    plugin: "crm",
    action: "crm.deal.get",
    title: (v) => DealRecord.parse(v).name,
    label: "CRM",
  },
  ticket: {
    plugin: "support",
    action: "support.ticket.get",
    title: (v) => TicketRecord.parse(v).subject,
    label: "Support",
  },
  document: {
    plugin: "documents",
    action: "documents.document.get",
    title: (v) => DocumentRecord.parse(v).title,
    label: "Documents",
  },
};

/**
 * A linked record's title through its owning module's public read action,
 * with the caller's own permissions. Throws when the module is absent or the
 * caller cannot read the record.
 */
export async function linkTitle(
  actions: ActionRegistry,
  link: { kind: LinkKind; id: string },
  ctx: ActionContext,
) {
  const source = linkSources[link.kind];
  if (!actions.plugins.get(source.plugin))
    throw invalid(`${source.label} is not enabled; remove the ${link.kind} link`);
  const value = await actions.invoke(source.action, { id: link.id }, ctx);
  if (value === null) throw invalid(`The linked ${link.kind} is unavailable`);
  return source.title(value);
}

/** Null when the reader cannot see the linked record. */
export async function optionalLinkTitle(
  actions: ActionRegistry,
  link: { kind: LinkKind; id: string },
  ctx: ActionContext,
) {
  try {
    return await linkTitle(actions, link, ctx);
  } catch {
    return null;
  }
}

/**
 * Validates references added by this write. References kept from the stored
 * event are not rechecked, so losing access to one linked record does not
 * block unrelated edits.
 */
export async function checkReferences(
  actions: ActionRegistry,
  input: EventInput,
  ctx: ActionContext,
  previous?: {
    links: { kind: LinkKind; id: string }[];
    members: string[];
    contacts: string[];
  },
) {
  const known = new Set(previous?.links.map((l) => `${l.kind}:${l.id}`));
  for (const link of input.links)
    if (!known.has(`${link.kind}:${link.id}`)) {
      try {
        await linkTitle(actions, link, ctx);
      } catch (error) {
        if (error instanceof ActionError && error.code === "INVALID_INPUT")
          throw error;
        throw invalid(`The linked ${link.kind} is unavailable`);
      }
    }
  const newMembers = input.attendees.members.filter(
    (id) => !previous?.members.includes(id),
  );
  if (new Set(input.attendees.members).size !== input.attendees.members.length)
    throw invalid("Invite each member once");
  if (newMembers.length) {
    const current = await workspaceMemberNames(
      ctx.tx,
      ctx.organizationId,
      newMembers,
    );
    if (current.length !== newMembers.length)
      throw invalid("Invite current workspace members only");
  }
  const newContacts = input.attendees.contacts.filter(
    (id) => !previous?.contacts.includes(id),
  );
  if (new Set(input.attendees.contacts).size !== input.attendees.contacts.length)
    throw invalid("Invite each contact once");
  if (newContacts.length) {
    if (!ctx.permissions.includes("person:read"))
      throw new ActionError(
        "FORBIDDEN",
        "Contact read access is required to invite contacts",
      );
    const rows = await ctx.tx
      .select({ id: contacts.id })
      .from(contacts)
      .where(
        and(
          eq(contacts.organizationId, ctx.organizationId),
          inArray(contacts.id, newContacts),
        ),
      );
    if (rows.length !== newContacts.length)
      throw invalid("A contact attendee is unavailable");
  }
}
