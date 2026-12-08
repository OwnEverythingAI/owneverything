import { Robot } from "@phosphor-icons/react/Robot";
import { useState } from "react";
import type { ModulePageProps, WebModule } from "@owneverything/core/web";
import { manifest } from "./index.ts";
import "./web.css";
import { AgentOperationsPanel } from "./web-operations.tsx";
import { McpConnectPanel } from "./web-mcp-connect.tsx";
import { RegisteredAgentsPanel } from "./web-registered.tsx";
import { AgentRunsPanel } from "./web-runs.tsx";

type AgentsView = "operations" | "mcp" | "registered" | "runs";

function parseAgentsView(raw: unknown): AgentsView | null {
  return raw === "operations" ||
    raw === "mcp" ||
    raw === "registered" ||
    raw === "runs"
    ? raw
    : null;
}

function readTabFromLocation(): AgentsView | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  return parseAgentsView(params.get("tab"));
}

function Agents({
  actions,
  viewState,
  confirm = async (request) => window.confirm(request.message),
}: ModulePageProps) {
  const canManageAgents = Boolean(actions?.permissions.includes("agent:manage"));
  const canManageOperations = Boolean(
    actions?.permissions.includes("agents:manage"),
  );
  const canConnectMcp = Boolean(
    actions?.permissions.includes("personal-token:self") || canManageAgents,
  );
  const initialFromUrl =
    parseAgentsView(viewState?.value?.tab) ?? readTabFromLocation();
  const defaultView: AgentsView =
    !canManageOperations && canConnectMcp ? "mcp" : "operations";
  const isViewAllowed = (candidate: AgentsView) =>
    candidate === "mcp" ? canConnectMcp : true;
  const [localView, setLocalView] = useState<AgentsView>(
    initialFromUrl && isViewAllowed(initialFromUrl)
      ? initialFromUrl
      : defaultView,
  );
  const urlView = parseAgentsView(viewState?.value?.tab);
  const view: AgentsView =
    urlView && isViewAllowed(urlView) ? urlView : localView;

  function selectView(next: AgentsView) {
    setLocalView(next);
    viewState?.replace({ ...viewState.value, tab: next });
  }

  return (
    <section className="module-page agents-page" aria-labelledby="agents-title">
      <div className="page-heading">
        <div>
          <h1 id="agents-title">Agents</h1>
          <p>
            Connect your AI assistant over MCP, manage model providers and
            budgets, and run autonomous workspace agents.
          </p>
        </div>
      </div>
      {actions ? (
        <>
          <nav className="agents-navigation" aria-label="Agent workspace">
            <button
              aria-current={view === "operations" ? "page" : undefined}
              onClick={() => selectView("operations")}
            >
              Workspace operations
            </button>
            {canConnectMcp && (
              <button
                aria-current={view === "mcp" ? "page" : undefined}
                onClick={() => selectView("mcp")}
              >
                Connect your AI (MCP)
              </button>
            )}
            {canManageAgents && (
              <button
                aria-current={view === "registered" ? "page" : undefined}
                onClick={() => selectView("registered")}
              >
                Registered agents
              </button>
            )}
            {canManageOperations && (
              <button
                aria-current={view === "runs" ? "page" : undefined}
                onClick={() => selectView("runs")}
              >
                Agent runs
              </button>
            )}
          </nav>
          {view === "operations" ? (
            <AgentOperationsPanel
              actions={actions}
              confirm={confirm}
              onOpenMcp={canConnectMcp ? () => selectView("mcp") : undefined}
            />
          ) : view === "mcp" ? (
            <McpConnectPanel actions={actions} confirm={confirm} />
          ) : view === "registered" ? (
            <RegisteredAgentsPanel actions={actions} confirm={confirm} />
          ) : (
            <AgentRunsPanel actions={actions} />
          )}
        </>
      ) : (
        <div className="agents-card">
          <h2>Connect your workspace</h2>
          <p>
            Sign in to a configured workspace to manage provider connections,
            budgets, and registered agents.
          </p>
        </div>
      )}
    </section>
  );
}

export const webModule = {
  manifest,
  title: "Agents",
  icon: Robot,
  description:
    "Managed provider connections, usage budgets, role templates, runners, and registered agent identities.",
  viewLabel: "Workspace operations",
  component: Agents,
} satisfies WebModule;
