import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { z } from "zod";
import {
  AgentIdentityPage,
  DealRecord,
  ListMemoryEntriesResult,
  WorkspaceApprovalPendingCount,
} from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";
import { HOST_MODULE_NAMES } from "../context.ts";

export interface PipelineSummary {
  openCount: number;
  headline: string;
  detail: string;
}

export function summarizeOpenPipeline(
  deals: readonly z.infer<typeof DealRecord>[],
  capped = false,
): PipelineSummary {
  const open = deals.filter((deal) => deal.stageCategory === "open");
  const suffix = capped ? "+" : "";
  if (open.length === 0) {
    return {
      openCount: 0,
      headline: "$0",
      detail: "No open deals yet",
    };
  }
  const byCurrency = new Map<string, number>();
  for (const deal of open) {
    byCurrency.set(
      deal.currency,
      (byCurrency.get(deal.currency) ?? 0) + deal.valueMinor,
    );
  }
  const countLabel = `${open.length}${suffix} open ${open.length === 1 && !capped ? "deal" : "deals"}`;
  if (byCurrency.size === 1) {
    const [currency, totalMinor] = [...byCurrency.entries()][0]!;
    // The same fixed locale as CRM, so one amount reads the same on both screens.
    const formatted = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency,
      maximumFractionDigits: totalMinor % 100 === 0 ? 0 : 2,
    }).format(totalMinor / 100);
    return {
      openCount: open.length,
      headline: `${formatted}${suffix}`,
      detail: countLabel,
    };
  }
  // Amounts in different currencies cannot be added, so the figure is the count.
  return {
    openCount: open.length,
    headline: `${open.length}${suffix}`,
    detail: `Open deals in ${byCurrency.size} currencies`,
  };
}

interface PulseState {
  approvals: { pending: number; more: boolean } | null;
  pipeline: PipelineSummary | null;
  agents: { active: number; total: number; capped: boolean } | null;
  memory: { count: number; capped: boolean } | null;
}

/** The detail line of a tile whose count has not arrived. */
const pendingDetail = (query: { isError: boolean }) =>
  query.isError ? "Unavailable" : "Loading…";

export function WorkspacePulse({
  modules,
  actions,
}: {
  modules: readonly WebModule[];
  actions?: ActionClient | undefined;
}) {
  const hasModule = (name: string) =>
    modules.some((mod) => mod.manifest.name === name);

  const showApprovals = Boolean(
    actions &&
      hasModule("approvals") &&
      actions.permissions.includes("approval:read"),
  );
  const showCrm = Boolean(
    actions && hasModule("crm") && actions.permissions.includes("deal:read"),
  );
  const showAgents = Boolean(
    actions &&
      hasModule("agents") &&
      actions.permissions.includes("agent:manage"),
  );
  const showMemory = Boolean(
    actions &&
      hasModule("memory") &&
      actions.permissions.includes("memory:read"),
  );
  const showCatalog = hasModule("catalog");

  const approvalsQuery = useQuery({
    queryKey: ["approvals", "pulse"],
    enabled: showApprovals,
    queryFn: async () =>
      WorkspaceApprovalPendingCount.parse(
        await actions!.execute("workspace.approval.count", { limit: 99 }),
      ),
  });

  const crmQuery = useQuery({
    queryKey: ["crm", "pulse"],
    enabled: showCrm,
    queryFn: async () => {
      const list = z
        .array(DealRecord)
        .parse(await actions!.execute("crm.deal.list", { limit: 100 }));
      return summarizeOpenPipeline(list, list.length === 100);
    },
  });

  const agentsQuery = useQuery({
    queryKey: ["agents", "pulse"],
    enabled: showAgents,
    queryFn: async () => {
      const page = AgentIdentityPage.parse(
        await actions!.execute("workspace.agent.list", { limit: 100 }),
      );
      return {
        active: page.rows.filter((row) => row.active).length,
        total: page.rows.length,
        capped: Boolean(page.nextAfter),
      };
    },
  });

  const memoryQuery = useQuery({
    queryKey: ["memory", "pulse"],
    enabled: showMemory,
    queryFn: async () => {
      const page = ListMemoryEntriesResult.parse(
        await actions!.execute("memory.entry.list", {
          status: "active",
          limit: 100,
        }),
      );
      return {
        count: page.rows.length,
        capped: Boolean(page.nextAfter),
      };
    },
  });

  const pulse: PulseState = {
    approvals: approvalsQuery.data ?? null,
    pipeline: crmQuery.data ?? null,
    agents: agentsQuery.data ?? null,
    memory: memoryQuery.data ?? null,
  };

  const cards: {
    id: string;
    label: string;
    value: string;
    detail: string;
    attention?: boolean;
  }[] = [];

  if (showApprovals) {
    const pending = pulse.approvals?.pending ?? null;
    const more = pulse.approvals?.more ?? false;
    cards.push({
      id: "approvals",
      label: "Pending approvals",
      value: pending === null ? "—" : `${pending}${more ? "+" : ""}`,
      detail:
        pending === null
          ? pendingDetail(approvalsQuery)
          : pending === 0
            ? "All clear"
            : "Waiting for review",
      attention: pending !== null && pending > 0,
    });
  }

  if (showCrm) {
    cards.push({
      id: "crm",
      label: "Open pipeline",
      value: pulse.pipeline ? pulse.pipeline.headline : "—",
      detail: pulse.pipeline
        ? pulse.pipeline.detail
        : pendingDetail(crmQuery),
    });
  }

  if (showAgents) {
    const activeCount = pulse.agents?.active ?? null;
    const totalCount = pulse.agents?.total ?? 0;
    const capped = pulse.agents?.capped ?? false;
    cards.push({
      id: "agents",
      label: "Active agents",
      value:
        activeCount === null ? "—" : `${activeCount}${capped ? "+" : ""}`,
      detail:
        activeCount === null
          ? pendingDetail(agentsQuery)
          : totalCount === 0
            ? "None registered yet"
            : `${totalCount}${capped ? "+" : ""} registered`,
    });
  }

  if (showMemory) {
    const count = pulse.memory?.count ?? null;
    const capped = pulse.memory?.capped ?? false;
    cards.push({
      id: "memory",
      label: "Shared memory",
      value: count === null ? "—" : `${count}${capped ? "+" : ""}`,
      detail:
        count === null
          ? pendingDetail(memoryQuery)
          : count === 0
            ? "No entries yet"
            : "Active entries",
    });
  }

  if (showCatalog) {
    // The catalog lists applications, not the host's own screens.
    cards.push({
      id: "catalog",
      label: "Enabled apps",
      value: String(
        modules.filter((mod) => !HOST_MODULE_NAMES.has(mod.manifest.name))
          .length,
      ),
      detail: actions?.permissions.includes("app:manage")
        ? "Manage in the App Catalog"
        : "Listed in the App Catalog",
    });
  }

  if (cards.length === 0) return null;

  // The `workspace-pulse-*` names carry no styles; a browser spec finds the tiles by them.
  return (
    <section className="stat-grid" aria-label="Workspace pulse">
      {cards.map(({ id, label, value, detail, attention }) => (
        <Link
          key={id}
          to="/$module"
          params={{ module: id }}
          className="stat-tile workspace-pulse-card"
        >
          <span className="stat-label">{label}</span>
          <strong className="stat-value workspace-pulse-value">{value}</strong>
          <span className="stat-detail">
            {attention ? <span className="badge warn">{detail}</span> : detail}
          </span>
        </Link>
      ))}
    </section>
  );
}
