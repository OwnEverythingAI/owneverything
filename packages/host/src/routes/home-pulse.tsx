import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { z } from "zod";
import {
  AgentIdentityPage,
  DealRecord,
  ListMemoryEntriesResult,
  WorkspaceApprovalPendingCount,
} from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";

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
    const formatted = new Intl.NumberFormat(undefined, {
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
  return {
    openCount: open.length,
    headline: countLabel,
    detail: `${byCurrency.size} currencies active`,
  };
}

interface PulseState {
  approvals: { pending: number; more: boolean } | null;
  pipeline: PipelineSummary | null;
  agents: { active: number; total: number; capped: boolean } | null;
  memory: { count: number; capped: boolean } | null;
}

export function WorkspacePulse({
  modules,
  actions,
}: {
  modules: readonly WebModule[];
  actions?: ActionClient | undefined;
}) {
  const hasModule = (name: string) =>
    modules.some((mod) => mod.manifest.name === name);
  const iconOf = (name: string) =>
    modules.find((mod) => mod.manifest.name === name)?.icon ?? SquaresFour;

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
    to: string;
    label: string;
    value: string;
    detail: string;
    tone?: "attention" | "default";
    Icon: NonNullable<WebModule["icon"]>;
  }[] = [];

  if (showApprovals) {
    const pending = pulse.approvals?.pending ?? null;
    const more = pulse.approvals?.more ?? false;
    cards.push({
      id: "approvals",
      to: "approvals",
      label: "Pending approvals",
      value: pending === null ? "—" : `${pending}${more ? "+" : ""}`,
      detail:
        pending === null
          ? "Checking inbox…"
          : pending === 0
            ? "All clear"
            : "Waiting for review",
      tone: pending && pending > 0 ? "attention" : "default",
      Icon: iconOf("approvals"),
    });
  }

  if (showCrm) {
    cards.push({
      id: "crm",
      to: "crm",
      label: "Open pipeline",
      value: pulse.pipeline ? pulse.pipeline.headline : "—",
      detail: pulse.pipeline ? pulse.pipeline.detail : "Loading deals…",
      Icon: iconOf("crm"),
    });
  }

  if (showAgents) {
    const activeCount = pulse.agents?.active ?? null;
    const totalCount = pulse.agents?.total ?? 0;
    const capped = pulse.agents?.capped ?? false;
    cards.push({
      id: "agents",
      to: "agents",
      label: "Active agents",
      value:
        activeCount === null ? "—" : `${activeCount}${capped ? "+" : ""}`,
      detail:
        activeCount === null
          ? "Loading agents…"
          : totalCount === 0
            ? "Register or connect via MCP"
            : `${totalCount}${capped ? "+" : ""} registered`,
      Icon: iconOf("agents"),
    });
  }

  if (showMemory) {
    const count = pulse.memory?.count ?? null;
    const capped = pulse.memory?.capped ?? false;
    cards.push({
      id: "memory",
      to: "memory",
      label: "Shared memory",
      value: count === null ? "—" : `${count}${capped ? "+" : ""}`,
      detail:
        count === null
          ? "Loading knowledge…"
          : count === 0
            ? "Seed with Interview me"
            : "Active facts & playbooks",
      Icon: iconOf("memory"),
    });
  }

  if (showCatalog) {
    cards.push({
      id: "catalog",
      to: "catalog",
      label: "Enabled apps",
      value: String(modules.length),
      detail: "Unlock more in Catalog",
      Icon: iconOf("catalog"),
    });
  }

  if (cards.length === 0) return null;

  return (
    <section
      className="workspace-pulse"
      aria-label="Workspace overview metrics"
    >
      <div className="workspace-pulse-grid">
        {cards.map(({ id, to, label, value, detail, tone, Icon }) => (
          <Link
            key={id}
            to="/$module"
            params={{ module: to }}
            className={`workspace-pulse-card${tone === "attention" ? " is-attention" : ""}`}
          >
            <div className="workspace-pulse-head">
              <span className="workspace-pulse-label">{label}</span>
              <span className="workspace-pulse-icon" aria-hidden="true">
                <Icon size={15} />
              </span>
            </div>
            <strong className="workspace-pulse-value">{value}</strong>
            <span className="workspace-pulse-detail">{detail}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}
