import type { z } from "zod";
import {
  AlertSeverity,
  type AlertStats,
  type CrmPipelineState,
  type DealForecast,
  type DealStageSummary,
  type DocumentStats,
  type MessageStats,
  type ReportBars,
  type ReportResult,
  type ReportSeries,
  type ReportTile,
  type TaskStats,
  type TicketStats,
} from "@owneverything/contracts";
import { covered, fillWeeks, type Windows } from "./window.ts";

type Result = z.infer<typeof ReportResult>;
type Tile = z.infer<typeof ReportTile>;
type Series = z.infer<typeof ReportSeries>;
type Bars = z.infer<typeof ReportBars>;
type Body = Omit<Result, "report" | "title" | "window" | "previous" | "generatedAt">;

const counted = { unit: "count", currency: null, estimate: false } as const;
const title = (key: string) =>
  key.slice(0, 1).toUpperCase() + key.slice(1).replaceAll("_", " ");
const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function tile(
  fields: Partial<Tile> & Pick<Tile, "key" | "title" | "definition" | "value">,
): Tile {
  return {
    ...counted,
    previous: null,
    windowed: true,
    better: null,
    ...fields,
  };
}

const categoryLabels: Record<string, string> = {
  backlog: "Backlog",
  unstarted: "Unstarted",
  started: "Started",
};
const taskPriorities = ["urgent", "high", "medium", "low", "none"] as const;
const taskPriorityLabels: Record<string, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
};

export function issuesReport(
  w: Windows,
  current: z.infer<typeof TaskStats>,
  previous: z.infer<typeof TaskStats>,
): Body {
  const since = current.since;
  const cycle = (s: z.infer<typeof TaskStats>) =>
    s.cycleTime.count ? s.cycleTime.medianHours : null;
  const notes: string[] = [];
  if (current.open.unrecorded)
    notes.push(
      `${plural(current.open.unrecorded, "open task")} predate recorded task history: they are counted as open but have no creation time, so they are left out of creation counts, age and cycle time.`,
    );
  if (current.completedUnrecorded)
    notes.push(
      `${plural(current.completedUnrecorded, "completed task")} have no recorded completion time and are not counted in any week.`,
    );
  notes.push(
    "Completion is the latest status change of a task that is in a completed status now. A task that was completed and then reopened is not counted as completed.",
  );
  return {
    tiles: [
      tile({
        key: "created",
        title: "Created",
        definition: "Tasks whose recorded creation falls in the window.",
        value: covered(current.createdTotal, w.window, since),
        previous: covered(previous.createdTotal, w.previous, since),
      }),
      tile({
        key: "completed",
        title: "Completed",
        definition:
          "Tasks in a completed status now whose latest status change falls in the window.",
        value: covered(current.completedTotal, w.window, since),
        previous: covered(previous.completedTotal, w.previous, since),
        better: "higher",
      }),
      tile({
        key: "cycle-time",
        title: "Median cycle time",
        definition: `Median time from recorded creation to completion for tasks completed in the window (${plural(current.cycleTime.count, "task")}).`,
        unit: "hours",
        value: cycle(current),
        previous: cycle(previous),
        better: "lower",
      }),
      tile({
        key: "open",
        title: "Open now",
        definition:
          "Tasks not in a completed or cancelled status, at the time of the report. Not windowed.",
        value: current.open.total,
        windowed: false,
      }),
    ],
    series: [
      {
        ...counted,
        key: "throughput",
        title: "Created and completed per week",
        definition:
          "Tasks created and tasks completed in each UTC week (Monday to Sunday).",
        form: "lines",
        weeks: w.weeks,
        lines: [
          {
            key: "created",
            label: "Created",
            estimate: false,
            values: fillWeeks(w.weeks, current.created, since),
          },
          {
            key: "completed",
            label: "Completed",
            estimate: false,
            values: fillWeeks(w.weeks, current.completed, since),
          },
        ],
      },
    ],
    bars: [
      {
        ...counted,
        key: "open-by-category",
        title: "Open by status category",
        definition: "Open tasks now, by the category of their workflow status.",
        windowed: false,
        rows: ["backlog", "unstarted", "started"].map((category) => ({
          key: category,
          label: categoryLabels[category] ?? title(category),
          value:
            current.open.byCategory.find((c) => c.category === category)?.count ?? 0,
          detail: null,
        })),
      },
      {
        ...counted,
        key: "open-by-priority",
        title: "Open by priority",
        definition: "Open tasks now, by priority.",
        windowed: false,
        rows: taskPriorities.map((priority) => ({
          key: priority,
          label: taskPriorityLabels[priority] ?? title(priority),
          value:
            current.open.byPriority.find((p) => p.priority === priority)?.count ?? 0,
          detail: null,
        })),
      },
    ],
    tables: [],
    lists: [
      {
        key: "oldest-open",
        title: "Oldest open tasks",
        definition:
          "The ten open tasks with the earliest recorded creation, oldest first.",
        windowed: false,
        rows: current.oldestOpen.map((task) => ({
          key: task.id,
          label: `${task.identifier} ${task.title}`,
          detail: `${categoryLabels[task.statusCategory] ?? title(task.statusCategory)} · ${taskPriorityLabels[task.priority] ?? task.priority}`,
          reference: { module: "projects", type: "task", id: task.id },
          at: task.createdAt,
        })),
      },
    ],
    notes,
  };
}

const ticketCategories = ["new", "open", "pending"] as const;
const ticketPriorities = ["urgent", "high", "normal", "low"] as const;
type Outcomes = z.infer<typeof TicketStats>["sla"]["firstResponse"];
const attainment = (o: { met: number; missed: number }) =>
  o.met + o.missed ? (o.met / (o.met + o.missed)) * 100 : null;

export function supportReport(
  w: Windows,
  current: z.infer<typeof TicketStats>,
  previous: z.infer<typeof TicketStats>,
): Body {
  const since = current.since;
  const queues = [...new Set(current.open.byQueueCategory.map((r) => r.queue))].sort();
  const cell = (queue: string, category: string) =>
    current.open.byQueueCategory.find((r) => r.queue === queue && r.category === category)
      ?.count ?? 0;
  const weeklyAttainment = (o: Outcomes) =>
    w.weeks.map((week) => {
      const found = o.weeks.find((x) => x.weekStart === week);
      return found ? attainment(found) : null;
    });
  const slaTile = (
    key: string,
    name: string,
    pick: (s: z.infer<typeof TicketStats>) => Outcomes,
    target: string,
  ) => {
    const o = pick(current);
    return tile({
      key,
      title: `${name} SLA met`,
      definition: `Share of ${target} targets decided in the window that were met (${o.met} met, ${o.missed} missed). A target is decided when the ticket is ${target === "first-response" ? "first answered" : "resolved"} or its breach is recorded; due times are in each queue's business hours.`,
      unit: "percent",
      value: attainment(o),
      previous: attainment(pick(previous)),
      better: "higher",
    });
  };
  return {
    tiles: [
      tile({
        key: "opened",
        title: "Opened",
        definition: "Tickets created in the window, including ones later merged.",
        value: covered(current.openedTotal, w.window, since),
        previous: covered(previous.openedTotal, w.previous, since),
      }),
      tile({
        key: "resolved",
        title: "Resolved",
        definition:
          "Tickets resolved or closed now, not merged, whose recorded resolution time falls in the window.",
        value: covered(current.resolvedTotal, w.window, since),
        previous: covered(previous.resolvedTotal, w.previous, since),
        better: "higher",
      }),
      tile({
        key: "open",
        title: "Unresolved now",
        definition:
          "Tickets in a new, open or pending status, at the time of the report. Not windowed.",
        value: current.open.total,
        windowed: false,
      }),
      slaTile("first-response-sla", "First response", (s) => s.sla.firstResponse, "first-response"),
      slaTile("resolution-sla", "Resolution", (s) => s.sla.resolution, "resolution"),
    ],
    series: [
      {
        ...counted,
        key: "flow",
        title: "Opened and resolved per week",
        definition:
          "Tickets created in each UTC week, and tickets resolved in each week by their recorded resolution time.",
        form: "lines",
        weeks: w.weeks,
        lines: [
          {
            key: "opened",
            label: "Opened",
            estimate: false,
            values: fillWeeks(w.weeks, current.opened, since),
          },
          {
            key: "resolved",
            label: "Resolved",
            estimate: false,
            values: fillWeeks(w.weeks, current.resolved, since),
          },
        ],
      },
      {
        unit: "percent",
        currency: null,
        estimate: false,
        key: "sla",
        title: "SLA targets met per week",
        definition:
          "Share of first-response and resolution targets decided in each UTC week that were met. A week with no decided target has no data.",
        form: "lines",
        weeks: w.weeks,
        lines: [
          {
            key: "first-response",
            label: "First response",
            estimate: false,
            values: weeklyAttainment(current.sla.firstResponse),
          },
          {
            key: "resolution",
            label: "Resolution",
            estimate: false,
            values: weeklyAttainment(current.sla.resolution),
          },
        ],
      },
    ],
    bars: [
      {
        ...counted,
        key: "open-by-priority",
        title: "Unresolved by priority",
        definition: "Unresolved tickets now, by priority.",
        windowed: false,
        rows: ticketPriorities.map((priority) => ({
          key: priority,
          label: title(priority),
          value: current.open.byPriority.find((p) => p.priority === priority)?.count ?? 0,
          detail: null,
        })),
      },
    ],
    tables: [
      {
        key: "open-by-queue",
        title: "Unresolved by queue and status category",
        definition:
          "Unresolved tickets now, by intake queue and the category of their workflow status.",
        windowed: false,
        rowHeader: "Queue",
        columns: [
          ...ticketCategories.map((category) => ({ key: category, label: title(category) })),
          { key: "total", label: "Total" },
        ],
        rows: queues.map((queue) => {
          const values = ticketCategories.map((category) => cell(queue, category));
          return {
            key: queue,
            label: queue,
            values: [...values, values.reduce((a, b) => a + b, 0)],
          };
        }),
      },
    ],
    lists: [],
    notes: [
      "Resolved counts use the time a ticket entered a resolved or closed status; a reopened ticket is not counted until it is resolved again. Tickets resolved before Support recorded resolution times use their last update instead.",
      "Merged tickets count as opened but not as resolved, and have no SLA outcome. Tickets without an SLA target are not part of attainment.",
    ],
  };
}

type Pipeline = z.infer<typeof CrmPipelineState>["pipeline"];
type Summary = z.infer<typeof DealStageSummary>;
type Forecast = z.infer<typeof DealForecast>;
/** Decimal minor-unit strings to numbers; null when not exactly representable. */
const minor = (value: string) => {
  const big = BigInt(value);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : null;
};
const add = (values: (number | null)[]) =>
  values.some((v) => v === null) ? null : values.reduce<number>((a, b) => a + (b ?? 0), 0);
const monthLabel = (period: string) =>
  period === "earlier"
    ? "Expected earlier"
    : period === "undated"
      ? "No expected close date"
      : new Intl.DateTimeFormat("en-US", { month: "short", year: "numeric", timeZone: "UTC" }).format(
          new Date(`${period}-01T00:00:00Z`),
        );

/**
 * A snapshot from `crm.pipeline.get`, `crm.deal.summary` and
 * `crm.deal.forecast`; `months` are the forecast's `YYYY-MM` periods.
 */
export function salesReport(
  pipeline: Pipeline,
  summary: Summary,
  forecast: Forecast,
  months: string[],
): Body {
  const currencies = [...new Set(summary.totals.map((t) => t.currency))].sort();
  const category = (key: string) =>
    pipeline.stages.find((s) => s.key === key)?.category ??
    (key === "won" ? "won" : key === "lost" ? "lost" : "open");
  const openStages = [
    ...pipeline.stages
      .filter((s) => s.category === "open")
      .map((s) => ({ key: s.key, label: s.label, probability: s.probability as number | null })),
    // Stages no longer in the pipeline still hold value until they are mapped.
    ...[...new Set(summary.totals.map((t) => t.stageKey))]
      .filter((key) => !pipeline.stages.some((s) => s.key === key) && category(key) === "open")
      .map((key) => ({ key, label: key, probability: null as number | null })),
  ];
  const find = (currency: string, stage: string) =>
    summary.totals.find((t) => t.currency === currency && t.stageKey === stage);
  const money = (currency: string, estimate = false) =>
    ({ unit: "money", currency, estimate }) as const;
  const tiles: Tile[] = [];
  const bars: Bars[] = [];
  for (const currency of currencies) {
    const open = openStages.map((stage) => find(currency, stage.key));
    const openCount = open.reduce((n, t) => n + (t?.count ?? 0), 0);
    tiles.push(
      tile({
        ...money(currency),
        key: `open-${currency.toLowerCase()}`,
        title: `Open pipeline, ${currency}`,
        definition: `Sum of ${currency} deal values in open stages now (${plural(openCount, "deal")}). Other currencies are reported separately, never converted.`,
        value: add(open.map((t) => (t ? minor(t.valueMinor) : 0))),
        windowed: false,
      }),
      tile({
        ...money(currency, true),
        key: `weighted-${currency.toLowerCase()}`,
        title: `Weighted pipeline, ${currency}`,
        definition: `An estimate: each open ${currency} deal's value times its probability (the deal's own, or its stage's configured probability), summed.`,
        value: add(open.map((t) => (t ? minor(t.weightedMinor) : 0))),
        windowed: false,
      }),
    );
    bars.push({
      ...money(currency),
      key: `pipeline-${currency.toLowerCase()}`,
      title: `Open pipeline by stage, ${currency}`,
      definition: `Sum of ${currency} deal values in each open stage now, with the number of deals and the stage's configured probability.`,
      windowed: false,
      rows: openStages.map((stage) => {
        const t = find(currency, stage.key);
        return {
          key: stage.key,
          label: stage.label,
          value: t ? minor(t.valueMinor) : 0,
          detail: `${plural(t?.count ?? 0, "deal")}${stage.probability === null ? "" : ` · ${stage.probability}%`}`,
        };
      }),
    });
    const periods = ["earlier", ...months, "undated"];
    bars.push({
      ...money(currency, true),
      key: `forecast-${currency.toLowerCase()}`,
      title: `Weighted forecast by expected close, ${currency}`,
      definition: `An estimate, not a promise: open ${currency} deals by expected close month, value times probability. "Expected earlier" deals were due to close before this month.`,
      windowed: false,
      rows: periods.map((period) => {
        const t = forecast.byPeriod.find((p) => p.period === period && p.currency === currency);
        return {
          key: period,
          label: monthLabel(period),
          value: t ? minor(t.weightedMinor) : 0,
          detail: plural(t?.count ?? 0, "deal"),
        };
      }),
    });
    bars.push({
      ...money(currency),
      key: `closed-${currency.toLowerCase()}`,
      title: `Won and lost to date, ${currency}`,
      definition: `Sum of ${currency} deal values in the won and lost stages now, with the number of deals. Not windowed: CRM does not record when a deal was closed.`,
      windowed: false,
      rows: (["won", "lost"] as const).map((stage) => {
        const t = find(currency, stage);
        return {
          key: stage,
          label: pipeline.stages.find((s) => s.key === stage)?.label ?? title(stage),
          value: t ? minor(t.valueMinor) : 0,
          detail: plural(t?.count ?? 0, "deal"),
        };
      }),
    });
  }
  const openDeals = summary.totals
    .filter((t) => category(t.stageKey) === "open")
    .reduce((n, t) => n + t.count, 0);
  tiles.unshift(
    tile({
      key: "open-deals",
      title: "Open deals",
      definition: "Deals in an open stage now, in every currency. Not windowed.",
      value: openDeals,
      windowed: false,
    }),
  );
  const notes = [
    "Sales figures are current totals, not windowed: CRM does not record when a deal entered a stage, so won and lost per month cannot be reported.",
    "Values are summed only within one currency and never converted.",
    "Weighted values are estimates from configured probabilities, not promises.",
  ];
  if ([...tiles, ...bars.flatMap((b) => b.rows)].some((r) => r.value === null))
    notes.push("A total too large to represent exactly is shown as no data.");
  if (!currencies.length) notes.unshift("No deals are recorded.");
  return { tiles, series: [], bars, tables: [], lists: [], notes };
}

export function operationsReport(
  w: Windows,
  current: z.infer<typeof AlertStats>,
  previous: z.infer<typeof AlertStats>,
): Body {
  const since = current.since;
  const mean = (s: z.infer<typeof AlertStats>) =>
    s.resolved.count ? s.resolved.meanHours : null;
  const severities = [...AlertSeverity.options].reverse();
  return {
    tiles: [
      tile({
        key: "opened",
        title: "New alerts",
        definition:
          "Deduplicated alerts first seen in the window. Repeat deliveries of the same alert are not counted again.",
        value: covered(current.openedTotal, w.window, since),
        previous: covered(previous.openedTotal, w.previous, since),
        better: "lower",
      }),
      tile({
        key: "mttr",
        title: "Mean time to resolve",
        definition: `Mean time from first seen to resolved, for alerts resolved in the window (${plural(current.resolved.count, "alert")}).`,
        unit: "hours",
        value: mean(current),
        previous: mean(previous),
        better: "lower",
      }),
      tile({
        key: "firing",
        title: "Firing now",
        definition: "Alerts whose latest delivery is firing, at the time of the report. Not windowed.",
        value: current.firing.total,
        windowed: false,
        better: "lower",
      }),
    ],
    series: [
      {
        ...counted,
        key: "by-severity",
        title: "New alerts per week by severity",
        definition:
          "Deduplicated alerts first seen in each UTC week, one chart per severity on a shared scale.",
        form: "multiples",
        weeks: w.weeks,
        lines: severities.map((severity) => ({
          key: severity,
          label: title(severity),
          estimate: false,
          values: fillWeeks(
            w.weeks,
            current.opened
              .filter((o) => o.severity === severity)
              .map(({ weekStart, count }) => ({ weekStart, count })),
            since,
          ),
        })),
      },
    ],
    bars: [
      {
        ...counted,
        key: "top-services",
        title: "Top alerting services",
        definition:
          "The five services with the most alerts first seen in the window, from each alert's service label.",
        windowed: true,
        rows: current.topServices.map((s) => ({
          key: s.service ?? "unlabelled",
          label: s.service ?? "No service label",
          value: s.count,
          detail: null,
        })),
      },
    ],
    tables: [],
    lists: [],
    notes: [
      "An alert that fires again after resolving keeps its first-seen time, so its time to resolve includes the earlier episode.",
    ],
  };
}

export function messagesReport(
  w: Windows,
  current: z.infer<typeof MessageStats>,
  previous: z.infer<typeof MessageStats>,
): Body {
  const since = current.since;
  const series: Series = {
    ...counted,
    key: "by-channel",
    title: "Messages per week by channel",
    definition:
      "Messages and replies posted in each UTC week in channels you can read, excluding deleted messages. One chart per channel on a shared scale.",
    form: "multiples",
    weeks: w.weeks,
    lines: current.rows.map((row) => ({
      key: row.channelId ?? row.kind,
      label:
        row.kind === "channel"
          ? `#${row.name}`
          : `${row.name} (${plural(row.channels, row.kind === "direct" ? "conversation" : "channel")})`,
      estimate: false,
      values: fillWeeks(w.weeks, row.weeks, since),
    })),
  };
  return {
    tiles: [
      tile({
        key: "posted",
        title: "Messages posted",
        definition:
          "Messages and replies posted in the window in channels you can read, excluding deleted messages.",
        value: covered(current.total, w.window, since),
        previous: covered(previous.total, w.previous, since),
      }),
    ],
    series: current.rows.length ? [series] : [],
    bars: [],
    tables: [],
    lists: [],
    notes: [
      "Only channels you can read now are counted. Direct conversations are combined into one row; the busiest seven channels are listed and the rest combined.",
      "Active members per week is not reported: no module exposes a public read of who performed actions.",
    ],
  };
}

export function documentsReport(
  w: Windows,
  current: z.infer<typeof DocumentStats>,
  previous: z.infer<typeof DocumentStats>,
): Body {
  const since = current.since;
  return {
    tiles: [
      tile({
        key: "created",
        title: "Documents created",
        definition: "Pages and files whose first revision falls in the window, in spaces you can read.",
        value: covered(current.createdTotal, w.window, since),
        previous: covered(previous.createdTotal, w.previous, since),
      }),
    ],
    series: [
      {
        ...counted,
        key: "created",
        title: "Documents created per week",
        definition: "Pages and files created in each UTC week, in spaces you can read.",
        form: "multiples",
        weeks: w.weeks,
        lines: [
          {
            key: "created",
            label: "Created",
            estimate: false,
            values: fillWeeks(w.weeks, current.created, since),
          },
        ],
      },
    ],
    bars: [
      {
        ...counted,
        key: "by-kind",
        title: "Created by kind",
        definition: "Documents created in the window, pages and uploaded files.",
        windowed: true,
        rows: (["page", "file"] as const).map((kind) => ({
          key: kind,
          label: kind === "page" ? "Pages" : "Files",
          value: covered(
            current.byKind.find((k) => k.kind === kind)?.count ?? 0,
            w.window,
            since,
          ),
          detail: null,
        })),
      },
    ],
    tables: [],
    lists: [],
    notes: ["Only spaces you can read now are counted."],
  };
}
