import type { z } from "zod";
import { SupportDeskConfiguration } from "@owneverything/contracts";

/** Browser-safe desk configuration helpers (ADR 0053). */
export type Desk = z.infer<typeof SupportDeskConfiguration>;
export type Workflow = Desk["workflows"]["default"];
export type WorkflowStatus = Workflow["statuses"][number];

const weekday = { start: "09:00", end: "17:00" };
/**
 * The hard-coded default (ADR 0015): the four original statuses plus Closed
 * (Open and In progress are both in the open category), Mon–Fri 09:00–17:00
 * UTC, and no SLA targets or assignment rules.
 */
export const defaultDesk: Desk = SupportDeskConfiguration.parse({
  workflows: {
    default: {
      statuses: [
        { key: "open", name: "Open", category: "open" },
        { key: "in_progress", name: "In progress", category: "open" },
        { key: "waiting", name: "Waiting", category: "pending" },
        { key: "resolved", name: "Resolved", category: "resolved" },
        { key: "closed", name: "Closed", category: "closed" },
      ],
      defaultStatus: "open",
      reopenStatus: "open",
    },
    queues: [],
  },
  calendar: {
    timeZone: "UTC",
    hours: {
      monday: weekday,
      tuesday: weekday,
      wednesday: weekday,
      thursday: weekday,
      friday: weekday,
      saturday: null,
      sunday: null,
    },
  },
  slaPolicies: [],
  assignmentRules: [],
});

export function workflowFor(desk: Desk, queue: string): Workflow {
  return (
    desk.workflows.queues.find((entry) => entry.queue === queue)?.workflow ??
    desk.workflows.default
  );
}

export const categoryLabels = {
  new: "New",
  open: "Open",
  pending: "Pending",
  resolved: "Resolved",
  closed: "Closed",
} as const;

/** The status name for a ticket, falling back to its key for a status no longer configured. */
export function statusName(desk: Desk, queue: string, key: string) {
  return (
    workflowFor(desk, queue).statuses.find((s) => s.key === key)?.name ?? key
  );
}

/** A stored 24-hour "HH:MM" (00:00 to 24:00) as the app shows times: "9:00 AM". */
function clock(value: string) {
  const [hours = "0", minutes = "00"] = value.split(":");
  const hour = Number(hours) % 24;
  return `${hour % 12 || 12}:${minutes} ${hour < 12 ? "AM" : "PM"}`;
}

/** One-line description of the business calendar, for honest SLA labels. */
export function calendarSummary(calendar: Desk["calendar"]) {
  const days = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
  ] as const;
  const short = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const groups: string[] = [];
  let index = 0;
  while (index < 7) {
    const hours = calendar.hours[days[index]!];
    if (!hours) {
      index++;
      continue;
    }
    let end = index;
    while (
      end + 1 < 7 &&
      calendar.hours[days[end + 1]!]?.start === hours.start &&
      calendar.hours[days[end + 1]!]?.end === hours.end
    )
      end++;
    groups.push(
      `${short[index]}${end > index ? `–${short[end]}` : ""} ${clock(hours.start)}–${clock(hours.end)}`,
    );
    index = end + 1;
  }
  return `${groups.join(", ")} ${calendar.timeZone}`;
}
