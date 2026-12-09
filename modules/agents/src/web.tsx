import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { Gauge } from "@phosphor-icons/react/Gauge";
import { Plugs } from "@phosphor-icons/react/Plugs";
import { Robot } from "@phosphor-icons/react/Robot";
import { useEffect, useState } from "react";
import type {
  ActionClient,
  ModulePageProps,
  WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import "./web.css";
import { AgentOperationsView } from "./web-operations.tsx";
import { McpConnectView } from "./web-mcp-connect.tsx";
import { RegisteredAgentsView } from "./web-registered.tsx";
import { AgentRunsView } from "./web-runs.tsx";

/** Sidebar order. `id` is the `tab` value kept in the view state and in links. */
const VIEWS = [
  { id: "operations", title: "Workspace operations", icon: Gauge },
  { id: "mcp", title: "Connect your AI", icon: Plugs },
  { id: "registered", title: "Registered agents", icon: Robot },
  { id: "runs", title: "Agent runs", icon: ClockCounterClockwise },
] as const;

type ViewState = Readonly<Record<string, unknown>>;

function Agents(props: ModulePageProps) {
  return props.actions ? (
    <AgentsWorkspace {...props} actions={props.actions} />
  ) : (
    <section className="module-page" aria-labelledby="agents-title">
      <div className="page-heading">
        <div>
          <h1 id="agents-title">Agents</h1>
          <p>
            Connect your own AI assistant, manage model providers and budgets,
            and run workspace agents.
          </p>
        </div>
      </div>
      <div className="empty-state">
        <Robot size={20} aria-hidden="true" />
        <h2>Connect your workspace</h2>
        <p>
          Sign in to a configured workspace to manage provider connections,
          budgets and registered agents.
        </p>
      </div>
    </section>
  );
}

function AgentsWorkspace({
  actions,
  viewState,
  navigation,
  Dialog = "dialog",
  // The shell always supplies its confirmation dialog. Without one, nothing destructive goes ahead.
  confirm = async () => false,
}: ModulePageProps & { actions: ActionClient }) {
  const [local, setLocal] = useState<ViewState>({});
  const state = viewState?.value ?? local;
  function show(next: ViewState) {
    setLocal(next);
    viewState?.replace(next);
  }
  // Other apps link to a view as `/agents?tab=mcp`.
  useEffect(() => {
    const tab = new URLSearchParams(window.location.search).get("tab");
    if (state["tab"] === undefined && VIEWS.some((entry) => entry.id === tab))
      show({ tab });
  }, []);

  const can = (permission: string) => actions.permissions.includes(permission);
  const manageOperations = can("agents:manage");
  const manageAgents = can("agent:manage");
  const allowed = {
    operations: manageOperations,
    mcp: can("personal-token:self") || manageAgents,
    registered: manageAgents,
    runs: manageOperations,
  };
  const views = VIEWS.filter((entry) => allowed[entry.id]);
  const view = views.find((entry) => entry.id === state["tab"]) ?? views[0];

  if (!view)
    return (
      <section className="module-page agents-page" aria-labelledby="agents-title">
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="agents-title">Agents</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <Robot size={20} aria-hidden="true" />
            <h2>Ask a workspace owner for access</h2>
            <p>
              Workspace owners manage provider connections, budgets and
              registered agents.
            </p>
          </div>
        </div>
      </section>
    );

  return (
    <section className="module-page agents-page" aria-labelledby="agents-title">
      {navigation?.render(
        <nav className="side-nav-group" aria-label="Agents views">
          <p className="side-nav-label">Views</p>
          {views.map(({ id, title, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className="side-nav-item"
              aria-current={id === view.id ? "page" : undefined}
              onClick={() => {
                show({ tab: id });
                navigation?.close();
              }}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{title}</span>
            </button>
          ))}
        </nav>,
      )}
      {view.id === "operations" ? (
        <AgentOperationsView
          actions={actions}
          confirm={confirm}
          Dialog={Dialog}
        />
      ) : view.id === "mcp" ? (
        <McpConnectView
          actions={actions}
          confirm={confirm}
          openAgent={(agent) => show({ tab: "registered", agent })}
          ownersManageRest={!manageOperations && !manageAgents}
        />
      ) : view.id === "registered" ? (
        <RegisteredAgentsView
          actions={actions}
          confirm={confirm}
          Dialog={Dialog}
          agentId={typeof state["agent"] === "string" ? state["agent"] : ""}
          agentTab={state["agentTab"]}
          openAgent={(agent, agentTab) =>
            show({
              tab: "registered",
              ...(agent ? { agent } : {}),
              ...(agent && agentTab ? { agentTab } : {}),
            })
          }
        />
      ) : (
        <AgentRunsView actions={actions} Dialog={Dialog} />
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
  layout: "workspace",
  component: Agents,
} satisfies WebModule;
