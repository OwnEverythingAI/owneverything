import { z } from "zod";
import {
  AlertStats,
  CrmPipelineState,
  DealForecast,
  DealStageSummary,
  DocumentStats,
  MessageStats,
  ReportCatalog,
  ReportExport,
  ReportExportInput,
  ReportHeadlines,
  ReportId,
  ReportResult,
  ReportWindowInput,
  TaskStats,
  TicketStats,
  type ReportArea,
  type ReportAvailability,
} from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
  requireWorkspaceMember,
  type ActionContext,
  type ActionRegistry,
  type ServerPlugin,
} from "@owneverything/core";
import {
  documentsReport,
  issuesReport,
  messagesReport,
  operationsReport,
  salesReport,
  supportReport,
} from "./build.ts";
import { reportCsv } from "./csv.ts";
import { manifest } from "./index.ts";
import { reportWindows, type Windows } from "./window.ts";
export { manifest };

type Id = z.infer<typeof ReportId>;
type Result = z.infer<typeof ReportResult>;
type Body = Omit<Result, "report" | "title" | "window" | "previous" | "generatedAt">;
type Run = (
  call: (action: string, input: unknown) => Promise<unknown>,
  w: Windows,
) => Promise<Body>;

interface Definition {
  title: string;
  area: z.infer<typeof ReportArea>;
  /** The public read actions this report is computed from, by owning module. */
  sources: { module: string; action: string }[];
  /** The tile Home shows for this report. */
  headline: string;
  run: Run;
}

const span = (period: { from: string; to: string }) => ({
  from: period.from,
  to: period.to,
});
/** Calls one stats action for the current window and once for the previous one. */
async function both<T>(
  call: (action: string, input: unknown) => Promise<unknown>,
  action: string,
  schema: z.ZodType<T>,
  w: Windows,
  extra: object = {},
): Promise<[T, T]> {
  const current = schema.parse(await call(action, { ...span(w.window), ...extra }));
  const previous = schema.parse(await call(action, { ...span(w.previous), ...extra }));
  return [current, previous];
}

/** Order is the page order. Each report reads only its owning modules' public actions. */
export const definitions: Record<Id, Definition> = {
  issues: {
    title: "Tasks",
    area: "work",
    sources: [{ module: "projects", action: "projects.task.stats" }],
    headline: "completed",
    run: async (call, w) =>
      issuesReport(w, ...(await both(call, "projects.task.stats", TaskStats, w))),
  },
  support: {
    title: "Support",
    area: "customers",
    sources: [{ module: "support", action: "support.ticket.stats" }],
    headline: "open",
    run: async (call, w) =>
      supportReport(w, ...(await both(call, "support.ticket.stats", TicketStats, w))),
  },
  sales: {
    title: "Sales",
    area: "customers",
    sources: [
      { module: "crm", action: "crm.pipeline.get" },
      { module: "crm", action: "crm.deal.summary" },
      { module: "crm", action: "crm.deal.forecast" },
    ],
    headline: "open-deals",
    run: async (call) => {
      // The forecast covers the current UTC month and the two after it.
      const now = new Date();
      const months = [0, 1, 2].map((i) =>
        new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1)).toISOString().slice(0, 7),
      );
      return salesReport(
        CrmPipelineState.parse(await call("crm.pipeline.get", {})).pipeline,
        DealStageSummary.parse(await call("crm.deal.summary", {})),
        DealForecast.parse(await call("crm.deal.forecast", { fromMonth: months[0], months: 3 })),
        months,
      );
    },
  },
  operations: {
    title: "Operations",
    area: "operations",
    sources: [{ module: "ops", action: "ops.alert.stats" }],
    headline: "firing",
    run: async (call, w) =>
      operationsReport(w, ...(await both(call, "ops.alert.stats", AlertStats, w))),
  },
  messages: {
    title: "Messages",
    area: "workspace",
    sources: [{ module: "messaging", action: "messaging.message.stats" }],
    headline: "posted",
    run: async (call, w) =>
      messagesReport(
        w,
        ...(await both(call, "messaging.message.stats", MessageStats, w, {
          channelLimit: 7,
        })),
      ),
  },
  documents: {
    title: "Documents",
    area: "workspace",
    sources: [{ module: "documents", action: "documents.document.stats" }],
    headline: "created",
    run: async (call, w) =>
      documentsReport(
        w,
        ...(await both(call, "documents.document.stats", DocumentStats, w)),
      ),
  },
};

/** Reports this version cannot compute honestly, so they are not shown at all. */
export const omitted = [
  {
    title: "Active members per week",
    reason:
      "No module exposes a public read of who performed actions; retry receipts are internal to core.",
  },
  {
    title: "Deals won and lost per month",
    reason: "CRM does not record when a deal entered a stage.",
  },
];

async function availability(
  actions: ActionRegistry,
  id: Id,
  ctx: ActionContext,
): Promise<z.infer<typeof ReportAvailability>> {
  const definition = definitions[id];
  const modules = [...new Set(definition.sources.map((s) => s.module))];
  let installed = definition.sources.every((s) => {
    if (!actions.plugins.get(s.module)) return false;
    try {
      actions.get(s.action);
      return true;
    } catch {
      return false;
    }
  });
  // An app that is not enabled in this workspace refuses every call, so its
  // report is reported like one whose module is absent, not as a missing permission.
  for (const module of modules)
    installed &&= await isAppEnabled(ctx.tx, ctx.organizationId, module);
  const requires = installed
    ? [...new Set(definition.sources.map((s) => actions.get(s.action).permission))].sort()
    : [];
  const missing = requires.filter((p) => !ctx.permissions.includes(p));
  return {
    report: id,
    area: definition.area,
    title: definition.title,
    status: !installed ? "not_installed" : missing.length ? "not_permitted" : "available",
    modules,
    requires,
    missing,
  };
}

function windows(input: z.infer<typeof ReportWindowInput>) {
  try {
    return reportWindows(input, new Date());
  } catch (error) {
    throw new ActionError(
      "INVALID_INPUT",
      error instanceof Error ? error.message : "Invalid report window",
    );
  }
}

async function runReport(
  actions: ActionRegistry,
  id: Id,
  input: z.infer<typeof ReportWindowInput>,
  ctx: ActionContext,
): Promise<Result> {
  const available = await availability(actions, id, ctx);
  if (available.status === "not_installed")
    throw new ActionError(
      "NOT_FOUND",
      `The ${available.title} report needs ${available.modules.join(", ")}, which is not installed or not enabled`,
    );
  if (available.status === "not_permitted")
    throw new ActionError(
      "FORBIDDEN",
      `The ${available.title} report needs ${available.missing.join(", ")}`,
    );
  const w = windows(input);
  // The underlying actions run with the caller's own principal and transaction,
  // so their permission and authorize checks apply unchanged.
  const body = await definitions[id].run(
    (action, actionInput) => actions.invoke(action, actionInput, ctx),
    w,
  );
  return {
    report: id,
    title: definitions[id].title,
    window: w.window,
    previous: w.previous,
    generatedAt: new Date().toISOString(),
    ...body,
  };
}

/** The Reports module (ADR 0055). It owns no tables and reads no other module's tables. */
export const serverPlugin: ServerPlugin = {
  manifest,
  install({ actions }) {
    const member = async (_input: unknown, ctx: ActionContext) => {
      await requireWorkspaceMember(ctx);
    };
    actions.register("reports", {
      name: "reports.catalog",
      description:
        "List the operating reports, whether each is available to the caller, not permitted or depends on a module that is not installed or not enabled in this workspace, and the permissions each needs. Also lists reports this version omits and why.",
      permission: "reports:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: z.strictObject({}),
      output: ReportCatalog,
      authorize: member,
      handler: async (_input, ctx) => {
        const reports: z.infer<typeof ReportAvailability>[] = [];
        for (const id of ReportId.options) reports.push(await availability(actions, id, ctx));
        return { reports, omitted };
      },
    });
    actions.register("reports", {
      name: "reports.report.get",
      description:
        "Compute one operating report for a window of up to 26 UTC weeks, with the previous window for comparison, from the owning module's public read actions under the caller's permissions. Nothing is cached or stored.",
      permission: "reports:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: ReportExportInput,
      output: ReportResult,
      authorize: member,
      handler: ({ report, ...input }, ctx) => runReport(actions, report, input, ctx),
    });
    actions.register("reports", {
      name: "reports.report.export",
      description:
        "Compute one operating report and return its rows as CSV in long format: tiles, weekly values, bars, table cells and list entries. Empty values mean no data; money is in minor units.",
      permission: "reports:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: ReportExportInput,
      output: ReportExport,
      authorize: member,
      handler: async ({ report, ...input }, ctx) =>
        reportCsv(await runReport(actions, report, input, ctx)),
    });
    actions.register("reports", {
      name: "reports.headlines",
      description:
        "Up to three headline numbers for Home from the first available reports, over the last four UTC weeks.",
      permission: "reports:read",
      mutation: false,
      riskTier: "read",
      agentInvocable: false,
      input: z.strictObject({}),
      output: ReportHeadlines,
      authorize: member,
      handler: async (_input, ctx) => {
        const tiles: z.infer<typeof ReportHeadlines>["tiles"] = [];
        for (const id of ["issues", "support", "operations", "sales", "messages", "documents"] as const) {
          if (tiles.length === 3) break;
          if ((await availability(actions, id, ctx)).status !== "available") continue;
          const result = await runReport(actions, id, { weeks: 4 }, ctx);
          const tile = result.tiles.find((t) => t.key === definitions[id].headline);
          if (tile) tiles.push({ report: id, tile });
        }
        return { window: windows({ weeks: 4 }).window, tiles };
      },
    });
  },
};
