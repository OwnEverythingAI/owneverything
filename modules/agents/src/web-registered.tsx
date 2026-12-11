import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import { Plus } from "@phosphor-icons/react/Plus";
import { Robot } from "@phosphor-icons/react/Robot";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  AgentCredential,
  AgentIdentity,
  AgentProfile,
  ChannelSummary,
  DocumentSpace,
  IssuedAgentCredential,
  ProjectRecord,
  WorkspaceAppView,
  WorkspaceMember,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { listAgents, listAll, useMutation } from "./web-actions.ts";
import {
  MCP_MEMORY_INTERVIEW_PROMPT,
  buildMcpClientConfig,
} from "./mcp-connect-model.ts";
import { CopyButton, IssuedSecret, Moment, useMcpUrl } from "./web-parts.tsx";
import { AgentProfileEditor, AutonomyPolicyEditor } from "./web-profile.tsx";
import { AgentRunHistory, ManualRunComposer } from "./web-runs.tsx";
import {
  RoleTemplatesSection,
  TemplateForm,
  type Template,
} from "./web-templates.tsx";

type Dialog = NonNullable<ModulePageProps["Dialog"]>;
type Identity = z.infer<typeof AgentIdentity>;
type Credential = z.infer<typeof AgentCredential>;
type Option = { id: string; name: string };
interface Directory {
  /** False until the first load ends, so a name that has not arrived is not called unavailable. */
  loaded: boolean;
  members: Option[];
  projects: Option[];
  channels: Option[];
  spaces: Option[];
}

/**
 * Permissions an owner commonly grants a credential for the resources this
 * screen grants. The server accepts only permissions the issuer holds that
 * guard an agent-callable action, so unavailable ones are rejected there.
 */
const CREDENTIAL_PERMISSIONS = [
  ["customer:read", "Read CRM companies"],
  ["customer:write", "Create and update CRM companies"],
  ["person:read", "Read CRM contacts"],
  ["person:write", "Create and update CRM contacts"],
  ["deal:read", "Read CRM deals"],
  ["deal:write", "Create and update CRM deals"],
  ["activity:read", "Read CRM timelines and notes"],
  ["memory:read", "Read briefs that name this agent and shared memory"],
  ["memory:write", "Create, update, and archive shared business memory"],
  ["project:read", "Read granted projects and their tasks"],
  ["project:write", "Create and update tasks in granted projects"],
  ["support:read", "Read support tickets"],
  ["support:write", "Create, update, and triage support tickets"],
  ["documents:read", "Read granted document spaces"],
  ["documents:write", "Create and edit pages in granted document spaces"],
  ["messaging:read", "Read granted channels"],
  ["messaging:write", "Post replies in granted channels"],
  ["inbox:read", "Read shared customer inbox threads"],
  ["inbox:write", "Triage and link customer inbox threads"],
  ["inbox:send", "Draft and request approval for customer inbox replies"],
] as const;

const CRM_MEMORY_PRESET = new Set([
  "customer:read",
  "customer:write",
  "person:read",
  "person:write",
  "deal:read",
  "deal:write",
  "activity:read",
  "memory:read",
  "memory:write",
]);

async function settled<T>(promise: Promise<T[]>): Promise<T[]> {
  // A module that is not installed simply contributes no choices.
  return promise.catch(() => []);
}

/** Workspace-registered agent identities (ADR 0058). Owners only. */
export function RegisteredAgentsView({
  actions,
  confirm,
  Dialog,
  agentId,
  agentTab,
  openAgent,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
  Dialog: Dialog;
  /** The agent whose page is open, or an empty string for the list. */
  agentId: string;
  /** The tab of that page named in the link; anything unknown means Settings. */
  agentTab: unknown;
  openAgent: (agentId: string, agentTab?: string) => void;
}) {
  const [identities, setIdentities] = useState<Identity[] | null>(null);
  const [directory, setDirectory] = useState<Directory>({
    loaded: false,
    members: [],
    projects: [],
    channels: [],
    spaces: [],
  });
  /** Why each paused agent is paused, by agent ID. */
  const [paused, setPaused] = useState<ReadonlyMap<string, string>>(new Map());
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const dialog = useRef<HTMLDialogElement>(null);
  const [form, setForm] = useState<"register" | Template | null>(null);
  /** The agent whose page was just left; its row takes the focus back. */
  const returnTo = useRef("");
  const changed = () => setRefresh((value) => value + 1);
  const manageRuns = actions.permissions.includes("agents:manage");
  useEffect(() => {
    let active = true;
    setLoading(true);
    void listAgents(actions)
      .then((rows) => {
        if (active) {
          setIdentities(rows);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    // A paused agent does not run, whatever its identity says.
    if (manageRuns)
      void actions
        .execute("agents.profile.list", {})
        .then((rows) => {
          if (active)
            setPaused(
              new Map(
                z
                  .array(AgentProfile)
                  .parse(rows)
                  .filter((profile) => profile.pausedAt)
                  .map((profile) => [
                    profile.agentId,
                    profile.pausedReason ?? "",
                  ]),
              ),
            );
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [actions, manageRuns, refresh]);
  useEffect(() => {
    let active = true;
    async function loadDirectory() {
      let enabledApps: Set<string> | null = null;
      if (actions.permissions.includes("app:manage")) {
        try {
          const apps = z
            .array(WorkspaceAppView)
            .parse(await actions.execute("workspace.app.list", {}));
          enabledApps = new Set(
            apps.filter((app) => app.enabled).map((app) => app.id),
          );
        } catch {
          enabledApps = null;
        }
      }
      const canRead = (appId: string, permission: string) =>
        (enabledApps === null || enabledApps.has(appId)) &&
        actions.permissions.includes(permission);

      return Promise.all([
        settled(listAll(actions, "workspace.member.list", WorkspaceMember)),
        canRead("projects", "project:read")
          ? settled(listAll(actions, "projects.project.list", ProjectRecord))
          : Promise.resolve([]),
        canRead("messaging", "messaging:read")
          ? settled(listAll(actions, "messaging.channel.list", ChannelSummary))
          : Promise.resolve([]),
        canRead("documents", "documents:read")
          ? settled(listAll(actions, "documents.space.list", DocumentSpace))
          : Promise.resolve([]),
      ]);
    }
    void loadDirectory().then(([members, projects, channels, spaces]) => {
      if (active)
        setDirectory({
          loaded: true,
          members,
          projects: projects.map((p) => ({ id: p.id, name: p.name })),
          channels: channels
            .filter((c) => c.visibility !== "direct")
            .map((c) => ({ id: c.id, name: c.name })),
          spaces: spaces.map((s) => ({ id: s.id, name: s.name })),
        });
    });
    return () => {
      active = false;
    };
  }, [actions, refresh]);

  const identity = agentId
    ? identities?.find((value) => value.agentId === agentId)
    : undefined;
  if (identity)
    return (
      <AgentPage
        identity={identity}
        paused={paused.get(identity.agentId)}
        tab={agentTab}
        showTab={(tab) => openAgent(identity.agentId, tab)}
        directory={directory}
        actions={actions}
        confirm={confirm}
        Dialog={Dialog}
        changed={changed}
        back={() => {
          returnTo.current = identity.agentId;
          openAgent("");
        }}
      />
    );

  // A link or reload that names an agent waits for it instead of flashing the list.
  if (agentId && identities === null && !error)
    return (
      <>
        <header className="view-header">
          <div className="view-header-title">
            <h1 id="agents-title">Registered agents</h1>
          </div>
        </header>
        <div className="view-body reading">
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading agent…
          </p>
        </div>
      </>
    );

  function show(next: "register" | Template) {
    setForm(next);
    dialog.current?.showModal();
  }
  /** Open the new agent at once; the list catches up on the next load. */
  function created(value: Identity) {
    dialog.current?.close();
    // The dialog leaves the page with the list, before its close event arrives.
    setForm(null);
    setIdentities((rows) =>
      rows && !rows.some((row) => row.agentId === value.agentId)
        ? [...rows, value]
        : rows,
    );
    openAgent(value.agentId);
    changed();
  }
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="agents-title">Registered agents</h1>
          {identities && identities.length > 0 && (
            <span className="count">{identities.length}</span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) changed();
            }}
          >
            Refresh
          </button>
          <button
            type="button"
            className="primary"
            onClick={() => show("register")}
          >
            <Plus size={14} weight="bold" aria-hidden="true" />
            Register agent
          </button>
        </div>
      </header>
      <div className="view-body reading">
        {error && (
          <p role="alert" className="notice danger">
            <span>{error}</span>
          </p>
        )}
        {identities === null && !error && (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading agents…
          </p>
        )}
        {identities?.length === 0 && (
          <div className="empty-state">
            <Robot size={20} aria-hidden="true" />
            <h2>No agents registered yet</h2>
            <p>
              Register an agent to give it grants, a policy and a credential,
              or start from a role template.
            </p>
          </div>
        )}
        {identities && identities.length > 0 && (
          <div className="module-section">
            <div className="table-scroll">
              <table className="list-table">
                <thead>
                  <tr>
                    <th scope="col">Agent</th>
                    <th scope="col" className="col-optional">
                      ID
                    </th>
                    <th scope="col" className="col-secondary">
                      Responsible
                    </th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {identities.map((value) => (
                    <tr key={value.agentId}>
                      <td>
                        <button
                          type="button"
                          className="record-link"
                          ref={(node) => {
                            if (node && returnTo.current === value.agentId) {
                              returnTo.current = "";
                              node.focus();
                            }
                          }}
                          onClick={() => openAgent(value.agentId)}
                        >
                          <span>{value.name}</span>
                        </button>
                      </td>
                      <td className="col-optional">
                        <span className="agents-id">{value.agentId}</span>
                      </td>
                      <td className="col-secondary">
                        <Responsible
                          directory={directory}
                          id={value.responsibleUserId}
                        />
                      </td>
                      <td>
                        <StatusBadge
                          identity={value}
                          paused={paused.has(value.agentId)}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {manageRuns && <RoleTemplatesSection actions={actions} use={show} />}
      </div>
      <Dialog
        ref={dialog}
        aria-labelledby="agent-form-title"
        onClose={() => setForm(null)}
      >
        {form === "register" ? (
          <RegisterForm
            titleId="agent-form-title"
            members={directory.members}
            actions={actions}
            registered={created}
            cancel={() => dialog.current?.close()}
          />
        ) : form ? (
          <TemplateForm
            key={form.id}
            titleId="agent-form-title"
            template={form}
            members={directory.members}
            actions={actions}
            created={created}
            cancel={() => dialog.current?.close()}
          />
        ) : null}
      </Dialog>
    </>
  );
}

const memberName = (directory: Directory, id: string) =>
  directory.members.find((member) => member.id === id)?.name ??
  (directory.loaded ? "Unavailable member" : "");

/** The member who answers for an agent, as a table cell shows them. */
function Responsible({ directory, id }: { directory: Directory; id: string }) {
  const name = directory.members.find((member) => member.id === id)?.name;
  if (!name) return memberName(directory, id);
  return (
    <span className="agents-member">
      <Avatar name={name} size={18} />
      <span>{name}</span>
    </span>
  );
}

function StatusBadge({
  identity,
  paused,
}: {
  identity: Identity;
  paused: boolean;
}) {
  return !identity.enabled ? (
    <span className="badge">Disabled</span>
  ) : !identity.active ? (
    <span className="badge warn">Needs a responsible member</span>
  ) : paused ? (
    <span className="badge warn">Paused</span>
  ) : (
    <span className="badge success">Active</span>
  );
}

function RegisterForm({
  titleId,
  members,
  actions,
  registered,
  cancel,
}: {
  titleId: string;
  members: Option[];
  actions: ActionClient;
  registered: (identity: Identity) => void;
  cancel: () => void;
}) {
  const mutation = useMutation(actions);
  const [slug, setSlug] = useState(""),
    [name, setName] = useState(""),
    [description, setDescription] = useState(""),
    [responsibleUserId, setResponsible] = useState("");
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void mutation.execute(
          "workspace.agent.register",
          {
            agentId: `agent:${slug}`,
            name,
            description,
            responsibleUserId,
          },
          (output) => registered(AgentIdentity.parse(output)),
        );
      }}
    >
      <h2 id={titleId}>Register an agent</h2>
      <fieldset className="record-fields" disabled={mutation.busy}>
        <div className="record-field-pair">
          <label>
            Name
            <input
              required
              autoFocus
              maxLength={100}
              placeholder="e.g. Sales assistant"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <div>
            <label>
              Agent ID
              <input
                required
                pattern="[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?"
                aria-describedby="agent-id-help"
                placeholder="sales-assistant"
                value={slug}
                onChange={(event) => setSlug(event.target.value.toLowerCase())}
              />
            </label>
            <p id="agent-id-help" className="record-caption">
              Saved as agent:{slug || "<id>"}. Lowercase letters, digits and
              dashes. It cannot be changed later.
            </p>
          </div>
        </div>
        <label>
          Description
          <textarea
            rows={2}
            maxLength={1000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <div>
          <label>
            Responsible member
            <select
              required
              value={responsibleUserId}
              onChange={(event) => setResponsible(event.target.value)}
            >
              <option value="">Choose an owner or editor</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          <p className="record-caption">
            They answer for the agent. If they leave or become a viewer, the
            agent stops working until you choose someone else.
          </p>
        </div>
        <p className="record-caption">
          The agent starts enabled with no grants and no credential.
        </p>
      </fieldset>
      {mutation.error && (
        <p role="alert" className="notice danger">
          <span>{mutation.error}</span>
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={mutation.busy}
          onClick={cancel}
        >
          Cancel
        </button>
        <button className="primary" type="submit" disabled={mutation.busy}>
          Register agent
        </button>
      </div>
    </form>
  );
}

const AGENT_TABS = [
  ["settings", "Settings"],
  ["access", "Access"],
  ["runs", "Runs"],
] as const;
type AgentTab = (typeof AGENT_TABS)[number][0];

/** One agent's page: its identity in the header, its settings under three tabs. */
function AgentPage({
  identity,
  paused,
  tab: named,
  showTab,
  directory,
  actions,
  confirm,
  Dialog,
  changed,
  back,
}: {
  identity: Identity;
  /** Why the agent is paused; undefined while it is not. */
  paused: string | undefined;
  /** The tab named in the link. It lives in the view state, so a reload or a shared link returns to it. */
  tab: unknown;
  showTab: (tab: AgentTab) => void;
  directory: Directory;
  actions: ActionClient;
  confirm: ConfirmAction;
  Dialog: Dialog;
  changed: () => void;
  back: () => void;
}) {
  const status = useMutation(actions);
  const [resumed, setResumed] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  // The row or form that opened this page is gone; start reading at its title.
  useEffect(() => title.current?.focus(), []);
  // Runs and the runtime profile belong to members who manage operations.
  const tabs = AGENT_TABS.filter(
    ([key]) => key !== "runs" || actions.permissions.includes("agents:manage"),
  );
  const tab = tabs.find(([key]) => key === named)?.[0] ?? "settings";
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <button
            type="button"
            className="icon-button"
            aria-label="Back to registered agents"
            title="Back to registered agents"
            onClick={back}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <h1 id="agents-title" ref={title} tabIndex={-1}>
            {identity.name}
          </h1>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className={identity.enabled ? "danger" : undefined}
            disabled={status.busy}
            onClick={async () => {
              if (
                identity.enabled &&
                !(await confirm({
                  title: "Disable agent",
                  message:
                    "Its credential and grants stop working until you enable it again. Calls already in progress may finish.",
                  confirmLabel: "Disable agent",
                  tone: "danger",
                  cancelLabel: "Keep enabled",
                }))
              )
                return;
              void status.execute(
                identity.enabled
                  ? "workspace.agent.disable"
                  : "workspace.agent.enable",
                { agentId: identity.agentId, expectedVersion: identity.version },
                changed,
              );
            }}
          >
            {identity.enabled ? "Disable agent" : "Enable agent"}
          </button>
        </div>
      </header>
      {/* The state sits here, not beside the title, so the name keeps the header's width on a phone. */}
      <p className="view-description">
        <StatusBadge identity={identity} paused={paused !== undefined} />{" "}
        <span className="agents-id">{identity.agentId}</span> · Version{" "}
        {identity.version}
      </p>
      <div
        className="view-tabs"
        role="tablist"
        aria-label="Agent sections"
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const at = tabs.findIndex(([key]) => key === tab);
          const last = tabs.length - 1;
          const to = {
            ArrowRight: at === last ? 0 : at + 1,
            ArrowLeft: at === 0 ? last : at - 1,
            Home: 0,
            End: last,
          }[event.key];
          if (to === undefined) return;
          event.preventDefault();
          // The tab under the focus is the one on show, so the choice follows the arrow.
          const next = tabs[to]![0];
          showTab(next);
          document.getElementById(`agent-tab-${next}`)?.focus();
        }}
      >
        {tabs.map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            id={`agent-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={`agent-tabpanel-${key}`}
            tabIndex={tab === key ? 0 : -1}
            className="view-tab"
            onClick={() => showTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="view-body reading">
        {status.error ? (
          <p role="alert" className="notice danger">
            <span>{status.error}</span>
          </p>
        ) : !identity.enabled ? null : !identity.active ? (
          <p className="notice warn" role="status">
            <span>
              The responsible member is no longer an owner or editor, so this
              agent cannot act. Choose a new responsible member in Settings.
            </span>
          </p>
        ) : (
          paused !== undefined && (
            <p className="notice warn" role="status">
              <span>
                {paused === "monthly_budget_exceeded"
                  ? "This agent reached its monthly cap and paused itself."
                  : paused && paused !== "Paused by owner"
                    ? `This agent is paused (${paused}).`
                    : "This agent is paused."}{" "}
                No runs start until you resume it.
              </span>
              <button
                type="button"
                className="quiet"
                disabled={status.busy}
                onClick={() =>
                  void status.execute(
                    "agents.agent.resume",
                    { agentId: identity.agentId },
                    () => {
                      setResumed((value) => value + 1);
                      changed();
                    },
                  )
                }
              >
                Resume agent
              </button>
            </p>
          )
        )}
        {/* A saved change bumps the version; every form then starts from the saved state. */}
        <AgentSections
          key={`${identity.agentId}:${identity.version}`}
          identity={identity}
          tab={tab}
          resumed={resumed}
          directory={directory}
          actions={actions}
          confirm={confirm}
          Dialog={Dialog}
          changed={changed}
        />
      </div>
    </>
  );
}

function AgentSections({
  identity,
  tab,
  resumed,
  directory,
  actions,
  confirm,
  Dialog,
  changed,
}: {
  identity: Identity;
  /** The tab on show. The others stay mounted so an unsaved entry survives a look elsewhere. */
  tab: AgentTab;
  /** Changes when the agent is resumed from the page's notice. */
  resumed: number;
  directory: Directory;
  actions: ActionClient;
  confirm: ConfirmAction;
  Dialog: Dialog;
  changed: () => void;
}) {
  const details = useMutation(actions);
  const owner = useMutation(actions);
  const [runRefresh, setRunRefresh] = useState(0);
  const [name, setName] = useState(identity.name),
    [description, setDescription] = useState(identity.description),
    [responsibleUserId, setResponsible] = useState(identity.responsibleUserId);
  const base = { agentId: identity.agentId, expectedVersion: identity.version };
  const panel = (key: AgentTab) => ({
    role: "tabpanel",
    id: `agent-tabpanel-${key}`,
    "aria-labelledby": `agent-tab-${key}`,
    hidden: tab !== key,
  });
  return (
    <>
      <div {...panel("settings")}>
        <section className="module-section" aria-labelledby="agent-details-title">
          <div className="module-section-heading">
            <div>
              <h2 id="agent-details-title">Details</h2>
            </div>
          </div>
          <form
            className="agents-form"
            aria-label="Agent details"
            onSubmit={(event) => {
              event.preventDefault();
              void details.execute(
                "workspace.agent.update",
                { ...base, name, description },
                changed,
              );
            }}
          >
            <fieldset className="record-fields" disabled={details.busy}>
              <label>
                Name
                <input
                  required
                  maxLength={100}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </label>
              <label>
                Description
                <textarea
                  rows={2}
                  maxLength={1000}
                  value={description}
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
              {details.error && (
                <p role="alert" className="notice danger">
                  <span>{details.error}</span>
                </p>
              )}
              <div className="agents-actions">
                <button type="submit">Save details</button>
              </div>
            </fieldset>
          </form>
          <form
            className="agents-form"
            aria-label="Responsible member"
            onSubmit={async (event) => {
              event.preventDefault();
              if (
                await confirm({
                  title: "Change responsible member",
                  message: `${memberName(directory, responsibleUserId)} becomes responsible for this agent. The change is recorded with your name. Consider rotating its credential.`,
                  confirmLabel: "Change responsible member",
                  cancelLabel: "Cancel",
                })
              )
                void owner.execute(
                  "workspace.agent.reassign",
                  { ...base, responsibleUserId },
                  changed,
                );
            }}
          >
            <fieldset className="record-fields" disabled={owner.busy}>
              <div>
                <label>
                  Responsible member
                  <select
                    value={responsibleUserId}
                    onChange={(event) => setResponsible(event.target.value)}
                  >
                    {!directory.members.some(
                      (m) => m.id === identity.responsibleUserId,
                    ) && (
                      <option value={identity.responsibleUserId}>
                        {directory.loaded ? "Former member" : "Loading members…"}
                      </option>
                    )}
                    {directory.members.map((member) => (
                      <option key={member.id} value={member.id}>
                        {member.name}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="record-caption">
                  An owner or editor who answers for this agent. If they leave or
                  become a viewer, the agent stops working until you choose
                  someone else.
                </p>
              </div>
              {owner.error && (
                <p role="alert" className="notice danger">
                  <span>{owner.error}</span>
                </p>
              )}
              <div className="agents-actions">
                <button
                  type="submit"
                  disabled={responsibleUserId === identity.responsibleUserId}
                >
                  Change responsible member
                </button>
              </div>
            </fieldset>
          </form>
        </section>
        <AutonomyPolicyEditor
          agentId={identity.agentId}
          expectedVersion={identity.version}
          initialPolicy={identity.autonomyPolicy}
          actions={actions}
          changed={changed}
        />
        <AgentProfileEditor
          agentId={identity.agentId}
          resumed={resumed}
          actions={actions}
          changed={changed}
        />
      </div>
      <div {...panel("access")}>
        <GrantsEditor
          identity={identity}
          directory={directory}
          actions={actions}
          changed={changed}
        />
        <Credentials identity={identity} actions={actions} confirm={confirm} />
      </div>
      <div {...panel("runs")}>
        <ManualRunComposer
          agentId={identity.agentId}
          actions={actions}
          triggered={() => setRunRefresh((v) => v + 1)}
        />
        <AgentRunHistory
          actions={actions}
          Dialog={Dialog}
          agentId={identity.agentId}
          refreshToken={runRefresh}
        />
      </div>
    </>
  );
}

/** Each granted ID with its level: `write` when it is also in the writable list. */
const readOrWrite = (ids: string[], writable: string[] = []) =>
  Object.fromEntries(
    ids.map((id) => [id, writable.includes(id) ? "write" : "read"]),
  );

/**
 * One kind of resource the agent may reach. Only granted resources get a row,
 * so a workspace with many projects stays short; the select under the rows
 * adds another, and "No access" on a row takes its grant away when saved.
 */
function GrantRows({
  title,
  noun,
  options,
  loaded,
  levels,
  access,
  change,
}: {
  title: string;
  noun: string;
  /** Every resource of this kind the owner can list. */
  options: Option[];
  /** Whether that list has arrived. */
  loaded: boolean;
  levels: readonly (readonly [value: string, label: string])[];
  /** The level of each resource that has a row, by ID. */
  access: Record<string, string>;
  change: (next: Record<string, string>) => void;
}) {
  const rows = Object.keys(access);
  const rest = options.filter((option) => !(option.id in access));
  return (
    <div className="agents-group">
      <h3>{title}</h3>
      {rows.length > 0 && (
        <div className="agents-grants">
          {rows.map((id) => {
            // A granted resource the owner can no longer list stays visible by ID.
            const name =
              options.find((option) => option.id === id)?.name ??
              (loaded ? `Unavailable (${id.slice(0, 8)})` : "Loading…");
            return (
              <label key={id}>
                <span title={name}>{name}</span>
                <select
                  value={access[id]}
                  onChange={(event) =>
                    change({ ...access, [id]: event.target.value })
                  }
                >
                  <option value="none">No access</option>
                  {levels.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            );
          })}
        </div>
      )}
      {rest.length > 0 ? (
        <select
          className="agents-add"
          aria-label={`Add a ${noun}`}
          value=""
          onChange={(event) =>
            change({ ...access, [event.target.value]: levels[0]![0] })
          }
        >
          <option value="">Add a {noun}…</option>
          {rest.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      ) : (
        rows.length === 0 && (
          <p className="record-caption">No {noun}s are available.</p>
        )
      )}
    </div>
  );
}

function GrantsEditor({
  identity,
  directory,
  actions,
  changed,
}: {
  identity: Identity;
  directory: Directory;
  actions: ActionClient;
  changed: () => void;
}) {
  const mutation = useMutation(actions);
  const [projects, setProjects] = useState<Record<string, string>>(() =>
    Object.fromEntries(identity.grants.projects.map((g) => [g.id, g.access])),
  );
  const [channels, setChannels] = useState(() =>
    readOrWrite(identity.grants.channels, identity.grants.writableChannels),
  );
  const [spaces, setSpaces] = useState(() =>
    readOrWrite(
      identity.grants.documentSpaces,
      identity.grants.writableDocumentSpaces,
    ),
  );
  const [briefs, setBriefs] = useState(identity.grants.briefs);
  /** Read-only grants travel as a bare ID. */
  const granted = (access: Record<string, string>) =>
    Object.entries(access)
      .filter(([, level]) => level !== "none")
      .map(([id, level]) => (level === "write" ? { id, access: "write" } : id));
  return (
    <form
      className="module-section"
      aria-labelledby="agent-grants-title"
      onSubmit={(event) => {
        event.preventDefault();
        void mutation.execute(
          "workspace.agent.setGrants",
          {
            agentId: identity.agentId,
            expectedVersion: identity.version,
            grants: {
              projects: Object.entries(projects)
                .filter(([, access]) => access !== "none")
                .map(([id, access]) => ({ id, access })),
              channels: granted(channels),
              documentSpaces: granted(spaces),
              briefs,
            },
          },
          changed,
        );
      }}
    >
      <div className="module-section-heading">
        <div>
          <h2 id="agent-grants-title">Grants</h2>
          <p>
            Each call is checked again against these grants and the responsible
            member’s current access. Agents never get administration
            permissions.
          </p>
        </div>
      </div>
      <fieldset className="record-fields agents-form" disabled={mutation.busy}>
        <GrantRows
          title="Projects"
          noun="project"
          options={directory.projects}
          loaded={directory.loaded}
          levels={[
            ["read", "Read"],
            ["propose", "Read and propose tasks for review"],
            ["write", "Read, create, and update tasks"],
          ]}
          access={projects}
          change={setProjects}
        />
        <GrantRows
          title="Channels"
          noun="channel"
          options={directory.channels}
          loaded={directory.loaded}
          levels={[
            ["read", "Read"],
            ["write", "Read and post replies"],
          ]}
          access={channels}
          change={setChannels}
        />
        <GrantRows
          title="Document spaces"
          noun="document space"
          options={directory.spaces}
          loaded={directory.loaded}
          levels={[
            ["read", "Read"],
            ["write", "Read and write pages"],
          ]}
          access={spaces}
          change={setSpaces}
        />
        <div className="agents-group">
          <h3>Briefs</h3>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={briefs}
              onChange={(event) => setBriefs(event.target.checked)}
            />
            May be named on published briefs and read them
          </label>
        </div>
        {mutation.error && (
          <p role="alert" className="notice danger">
            <span>{mutation.error}</span>
          </p>
        )}
        <div className="agents-actions">
          <button type="submit">Save grants</button>
        </div>
      </fieldset>
    </form>
  );
}

function Credentials({
  identity,
  actions,
  confirm,
}: {
  identity: Identity;
  actions: ActionClient;
  confirm: ConfirmAction;
}) {
  const mutation = useMutation(actions);
  const [credentials, setCredentials] = useState<Credential[] | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [secret, setSecret] = useState("");
  const [lost, setLost] = useState(false);
  const [permissions, setPermissions] = useState<string[]>([]);
  const held = CREDENTIAL_PERMISSIONS.filter(([p]) =>
    actions.permissions.includes(p),
  );
  const mcpUrl = useMcpUrl();
  const template = buildMcpClientConfig(mcpUrl, "<YOUR_AGENT_CREDENTIAL>");
  useEffect(() => {
    let active = true;
    void actions
      .execute("workspace.agentCredential.list", {
        agentId: identity.agentId,
        limit: 20,
      })
      .then((rows) => {
        if (!active) return;
        const loaded = z.array(AgentCredential).parse(rows);
        setCredentials(loaded);
        // The ticks start as what the credential holds, so rotating sends what is on screen.
        setPermissions(
          loaded.find((c) => c.status !== "revoked")?.permissions ?? [],
        );
        setError("");
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, identity.agentId, refresh]);
  const current = credentials?.find((c) => c.status !== "revoked");
  // A permission the credential holds stays on the list even if the owner no longer holds it.
  const choices: (readonly [permission: string, label: string])[] = [
    ...held,
    ...(current?.permissions ?? [])
      .filter((p) => !held.some(([h]) => h === p))
      .map((p) => [p, ""] as const),
  ];
  // Issuing and rotating wait for the saved credential and need a usable agent.
  const locked = mutation.busy || !identity.active || !credentials;
  const lastUsed = credentials
    ?.map((c) => c.lastUsedAt)
    .filter((v): v is string => !!v)
    .sort()
    .at(-1);
  const shown = (output: unknown) => {
    const issued = IssuedAgentCredential.parse(output);
    // The plaintext exists only in this response; a replay omits it.
    setSecret(issued.secret ?? "");
    setLost(!issued.secret);
    setRefresh((value) => value + 1);
  };
  return (
    <section className="module-section" aria-labelledby="agent-credential-title">
      <div className="module-section-heading">
        <div>
          <h2 id="agent-credential-title">Credential</h2>
          <p>
            One credential lets the agent connect over MCP with the permissions
            you choose. Its grants still decide which records it reaches.
          </p>
        </div>
      </div>
      <div className="agents-stack">
        {secret && (
          <IssuedSecret
            key={secret}
            labelledBy="agent-secret-title"
            heading={<h3 id="agent-secret-title">Copy this credential now</h3>}
            secret={secret}
            secretLabel="Copy credential"
            config={buildMcpClientConfig(mcpUrl, secret)}
            configLabel="Copy MCP config with credential"
            done={() => setSecret("")}
          >
            <p>
              It is shown once and never again. Store it in the agent’s secret
              settings. If it is lost, rotate the credential.
            </p>
          </IssuedSecret>
        )}
        {lost && (
          <p className="notice warn" role="status">
            <span>
              The credential was issued, but its secret is no longer available.
              Rotate it to get a new one.
            </span>
          </p>
        )}
        {error && (
          <p role="alert" className="notice danger">
            <span>{error}</span>
          </p>
        )}
        {current ? (
          <dl className="record-properties">
            <dt>Status</dt>
            <dd>
              {current.status === "active" ? (
                <span className="badge success">Active</span>
              ) : (
                <span className="badge warn">Expired</span>
              )}
            </dd>
            <dt>Version</dt>
            <dd>{current.version}</dd>
            <dt>Issued</dt>
            <dd>
              <Moment value={current.createdAt} />
            </dd>
          </dl>
        ) : (
          credentials && (
            <p className="record-caption">
              {credentials.length > 0
                ? "No active credential: the last one was revoked."
                : "No active credential."}
            </p>
          )
        )}
        {credentials && credentials.length > 0 && (
          <p className="record-caption">
            {lastUsed ? (
              <>
                Credential last used <Moment value={lastUsed} />; use is recorded
                at most once a minute.{" "}
              </>
            ) : (
              current && "The credential has not been used yet. "
            )}
            Individual calls are recorded in the server’s audit log; there is no
            per-call activity list in the browser yet.
          </p>
        )}
        <fieldset
          className="agents-fieldset"
          disabled={locked}
        >
          <legend>Credential permissions</legend>
          {current && (
            <p className="record-caption">
              The ticks show what the credential holds. To change them, rotate
              it and give the agent the new secret.
            </p>
          )}
          <div className="agents-actions">
            <button
              type="button"
              className="quiet"
              onClick={() =>
                setPermissions(
                  held
                    .map(([p]) => p)
                    .filter((p) => CRM_MEMORY_PRESET.has(p)),
                )
              }
            >
              Select CRM + Memory
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() =>
                setPermissions(
                  held
                    .map(([p]) => p)
                    .filter((p) => p.endsWith(":read")),
                )
              }
            >
              Select read-only
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => setPermissions([])}
            >
              Clear
            </button>
          </div>
          <div className="agents-permissions">
            {choices.map(([permission, label]) => (
              <label className="checkbox-label" key={permission}>
                <input
                  type="checkbox"
                  checked={permissions.includes(permission)}
                  onChange={(event) =>
                    setPermissions(
                      event.target.checked
                        ? [...permissions, permission]
                        : permissions.filter((p) => p !== permission),
                    )
                  }
                />
                <span>
                  {label} <span className="agents-id">{permission}</span>
                </span>
              </label>
            ))}
          </div>
          {!identity.active && (
            <p className="record-caption">
              Issuing and rotating need an enabled agent with a current
              responsible member.
              {current && " You can still revoke this credential."}
            </p>
          )}
        </fieldset>
        {mutation.error && (
          <p role="alert" className="notice danger">
            <span>{mutation.error}</span>
          </p>
        )}
        <div className="agents-actions">
          {current ? (
            <>
              <button
                type="button"
                disabled={locked || !permissions.length}
                onClick={() =>
                  void mutation.execute(
                    "workspace.agentCredential.rotate",
                    {
                      agentId: identity.agentId,
                      expectedVersion: current.version,
                      permissions,
                      expiresAt: null,
                    },
                    shown,
                  )
                }
              >
                Rotate credential
              </button>
              {/* Revoking works for a disabled agent too: the server never asks for a usable identity. */}
              <button
                type="button"
                className="danger"
                disabled={mutation.busy}
                onClick={async () => {
                  if (
                    await confirm({
                      title: "Revoke credential",
                      message:
                        "The agent can no longer connect with it. Calls already in progress may finish.",
                      confirmLabel: "Revoke credential",
                      tone: "danger",
                      cancelLabel: "Keep credential",
                    })
                  )
                    void mutation.execute(
                      "workspace.agentCredential.revoke",
                      {
                        agentId: identity.agentId,
                        expectedVersion: current.version,
                      },
                      () => setRefresh((value) => value + 1),
                    );
                }}
              >
                Revoke credential
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={locked || !permissions.length}
              onClick={() =>
                void mutation.execute(
                  "workspace.agentCredential.issue",
                  {
                    agentId: identity.agentId,
                    permissions,
                    expiresAt: null,
                  },
                  shown,
                )
              }
            >
              Issue credential
            </button>
          )}
        </div>
        <div className="agents-group">
          <h3>Connect over MCP</h3>
          <p>
            Point any HTTP MCP client at <code>{mcpUrl}</code> with this agent’s
            credential as the bearer token. Its tools are limited to the
            permissions above and the enabled apps.
          </p>
          <pre className="agents-code">
            <code>{template}</code>
          </pre>
          <div className="agents-actions">
            <CopyButton text={template}>Copy MCP config</CopyButton>
            <CopyButton text={MCP_MEMORY_INTERVIEW_PROMPT}>
              Copy memory interview prompt
            </CopyButton>
          </div>
        </div>
      </div>
    </section>
  );
}
