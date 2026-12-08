import { z } from "zod";
import { AlertSeverity } from "./ops.ts";
import { TaskPriority, WorkflowStatusCategory } from "./projects.ts";
import { TicketPriority, TicketStatusCategory } from "./support.ts";

/**
 * Aggregate read actions that modules expose for operating reports (ADR 0055).
 * Each one computes on request over the caller's readable records; nothing is
 * cached or stored. Weeks are ISO weeks in UTC: Monday 00:00 to the next
 * Monday 00:00, identified by their Monday date.
 */

/** Longest span a stats window may cover: 53 weeks. */
export const STATS_WINDOW_MAX_DAYS = 371;

const instant = z.iso.datetime({ offset: true });
const windowShape = {
  /** Inclusive start instant. */
  from: instant,
  /** Exclusive end instant; after `from`, at most 371 days later. */
  to: instant,
};
function validWindow(value: { from: string; to: string }) {
  const span = Date.parse(value.to) - Date.parse(value.from);
  return span > 0 && span <= STATS_WINDOW_MAX_DAYS * 86_400_000;
}
const windowMessage = {
  message: `The window must end after it starts and span at most ${STATS_WINDOW_MAX_DAYS} days`,
};
export const StatsWindow = z
  .strictObject(windowShape)
  .refine(validWindow, windowMessage);

/** One UTC week's count. Weeks without records are omitted. */
export const WeeklyCount = z.strictObject({
  weekStart: z.iso.date(),
  count: z.number().int().nonnegative(),
});
const count = z.number().int().nonnegative();
const hours = z.number().nonnegative().nullable();

export const TaskStatsInput = z
  .strictObject({ ...windowShape, projectId: z.uuid().optional() })
  .refine(validWindow, windowMessage);
export const TaskStats = z.strictObject({
  /** Earliest recorded task creation in scope, or null when none is recorded. */
  since: instant.nullable(),
  /** Tasks whose recorded creation falls in the window. */
  created: z.array(WeeklyCount),
  createdTotal: count,
  /**
   * Tasks currently in a completed status whose most recent status change
   * (or creation, if created completed) falls in the window.
   */
  completed: z.array(WeeklyCount),
  completedTotal: count,
  /** Creation to completion for the tasks counted in `completed`. */
  cycleTime: z.strictObject({ count, medianHours: hours }),
  /** Current tasks outside the completed and cancelled categories; not windowed. */
  open: z.strictObject({
    total: count,
    byCategory: z.array(
      z.strictObject({ category: WorkflowStatusCategory, count }),
    ),
    byPriority: z.array(z.strictObject({ priority: TaskPriority, count })),
    /** Open tasks with no recorded creation (created before task history existed). */
    unrecorded: count,
  }),
  /** Completed tasks with no recorded creation or status change. */
  completedUnrecorded: count,
  /** Up to ten open tasks with the earliest recorded creation. */
  oldestOpen: z
    .array(
      z.strictObject({
        id: z.uuid(),
        identifier: z.string(),
        title: z.string(),
        projectId: z.uuid(),
        createdAt: instant,
        statusCategory: WorkflowStatusCategory,
        priority: TaskPriority,
      }),
    )
    .max(10),
});

/** SLA targets decided per UTC week: met, or missed (breach recorded or answered late). */
const SlaOutcomes = z.strictObject({
  met: z.number().int().nonnegative(),
  missed: z.number().int().nonnegative(),
  weeks: z.array(
    z.strictObject({
      weekStart: z.iso.date(),
      met: z.number().int().nonnegative(),
      missed: z.number().int().nonnegative(),
    }),
  ),
});
export const TicketStats = z.strictObject({
  /** Earliest ticket creation in the workspace, or null when there are none. */
  since: instant.nullable(),
  /** Tickets created in the window, including ones later merged. */
  opened: z.array(WeeklyCount),
  openedTotal: count,
  /**
   * Tickets resolved or closed now, not merged, whose recorded resolution time
   * falls in the window. A reopened ticket loses its resolution time.
   */
  resolved: z.array(WeeklyCount),
  resolvedTotal: count,
  /** Current tickets in the new, open and pending categories; not windowed. */
  open: z.strictObject({
    total: count,
    byQueueCategory: z.array(
      z.strictObject({ queue: z.string(), category: TicketStatusCategory, count }),
    ),
    byPriority: z.array(z.strictObject({ priority: TicketPriority, count })),
  }),
  /**
   * SLA outcomes of unmerged tickets against their stored due times (business
   * hours, extended by pending time). A first-response target is met when the
   * first agent reply came by its due time and no breach was recorded; it is
   * decided at that reply, or when the breach was recorded. Resolution targets
   * work the same way with the resolution time.
   */
  sla: z.strictObject({
    firstResponse: SlaOutcomes,
    resolution: SlaOutcomes,
  }),
});

export const AlertStats = z.strictObject({
  /** Earliest alert first seen in the workspace, or null when there are none. */
  since: instant.nullable(),
  /** Alert records first seen in the window, per week and severity. */
  opened: z.array(
    z.strictObject({
      weekStart: z.iso.date(),
      severity: AlertSeverity,
      count,
    }),
  ),
  openedTotal: count,
  /** Currently resolved alerts whose resolution falls in the window. */
  resolved: z.strictObject({
    count,
    /** First seen to resolved. */
    meanHours: hours,
    medianHours: hours,
  }),
  /** Up to five services by alerts first seen in the window; null is unlabelled. */
  topServices: z
    .array(z.strictObject({ service: z.string().nullable(), count }))
    .max(5),
  /** Currently firing alerts; not windowed. */
  firing: z.strictObject({
    total: count,
    bySeverity: z.array(z.strictObject({ severity: AlertSeverity, count })),
  }),
});

export const MessageStatsInput = z
  .strictObject({
    ...windowShape,
    /** Readable channels listed individually; the rest are combined. */
    channelLimit: z.number().int().min(1).max(12).default(7),
  })
  .refine(validWindow, windowMessage);
export const MessageStats = z.strictObject({
  /** Earliest message in a channel the caller can read, or null. */
  since: instant.nullable(),
  /** Messages and replies posted in the window, excluding deleted ones. */
  total: count,
  rows: z.array(
    z.strictObject({
      /** `direct` combines direct conversations; `other` combines remaining channels. */
      kind: z.enum(["channel", "direct", "other"]),
      channelId: z.uuid().nullable(),
      name: z.string(),
      /** Channels combined into this row. */
      channels: count,
      total: count,
      weeks: z.array(WeeklyCount),
    }),
  ),
});

export const DocumentStats = z.strictObject({
  /** Earliest document creation in a readable space, or null. */
  since: instant.nullable(),
  /** Documents whose first revision falls in the window, in readable spaces. */
  created: z.array(WeeklyCount),
  createdTotal: count,
  byKind: z.array(z.strictObject({ kind: z.enum(["page", "file"]), count })),
});
