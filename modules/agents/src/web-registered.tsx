import { Robot } from "@phosphor-icons/react/Robot";
import { useEffect, useState } from "react";
import { z } from "zod";
import {
  AgentCredential,
  AgentIdentity,
  AgentIdentityPage,
  ChannelSummary,
  DocumentSpace,
  IssuedAgentCredential,
  ProjectRecord,
  WorkspaceAppView,
  WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { errorText, listAll, useMutation } from "./web-actions.ts";
import { dateText } from "./web-format.ts";
import { AgentProfileEditor, AutonomyPolicyEditor } from "./web-profile.tsx";
import { AgentRunsPanel, ManualRunComposer } from "./web-runs.tsx";
import { RoleTemplatesSection } from "./web-templates.tsx";

type Identity = z.infer<typeof AgentIdentity>;
type Credential = z.infer<typeof AgentCredential>;
type Option = { id: string; name: string };
interface Directory {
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

const MEMORY_INTERVIEW_PROMPT =
  "Interview me one question at a time about our business, offerings, pricing, target customers, and operating playbooks. As we go, save each confirmed fact, decision, and playbook into OwnEverything shared memory.";

function mcpConfigSnippet(mcpUrl: string, tokenPlaceholder: string): string {
  return JSON.stringify(
    {
      mcpServers: {
        owneverything: {
          url: mcpUrl,
          headers: {
            Authorization: `Bearer ${tokenPlaceholder}`,
          },
        },
      },
    },
    null,
    2,
  );
}

async function settled<T>(promise: Promise<T[]>): Promise<T[]> {
  // A module that is not installed simply contributes no choices.
  return promise.catch(() => []);
}

/** Workspace-registered agent identities (ADR 0058). Owners only. */
export function RegisteredAgentsPanel({
  actions,
  confirm,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
}) {
  const [identities, setIdentities] = useState<Identity[] | null>(null);
  const [directory, setDirectory] = useState<Directory>({
    members: [],
    projects: [],
    channels: [],
    spaces: [],
  });
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const changed = () => setRefresh((value) => value + 1);
  useEffect(() => {
    let active = true;
    async function load() {
      const rows: Identity[] = [];
      let after: string | null | undefined;
      do {
        const page = AgentIdentityPage.parse(
          await actions.execute("workspace.agent.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        rows.push(...page.rows);
        after = page.nextAfter;
      } while (after);
      return rows;
    }
    void load()
      .then((rows) => {
        if (active) {
          setIdentities(rows);
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, refresh]);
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
  const identity = identities?.find((value) => value.agentId === selected);
  return (
    <>
      <section className="agents-card" aria-labelledby="registered-title">
        <h2 id="registered-title">Registered agents</h2>
        <p>
          Registered agents can run internally via the built-in workspace
          runner, externally over signed webhooks and scoped MCP, or locally
          through CLI adapters — each bound to explicit resource grants,
          budgets, and risk-tier autonomy policies. A responsible owner or
          editor answers for every agent; if they leave or become a viewer, the
          agent stops working until reassigned.
        </p>
        {error && (
          <p role="alert" className="agents-error">
            {error} <button className="quiet" onClick={changed}>Refresh</button>
          </p>
        )}
        {identities === null && !error && <p role="status">Loading agents…</p>}
        {identities?.length === 0 && (
          <div className="agents-empty">
            <Robot size={20} aria-hidden />
            <h3>No agents are registered yet.</h3>
            <p>
              Start from a Role Template below or register a custom agent
              identity.
            </p>
          </div>
        )}
        {identities && identities.length > 0 && (
          <div className="agents-table-scroll">
            <table className="agents-table">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">Responsible</th>
                  <th scope="col">Status</th>
                  <th scope="col">
                    <span className="agents-sr-only">Open</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {identities.map((value) => (
                  <tr key={value.agentId}>
                    <td>
                      <strong>{value.name}</strong>
                      <div className="agents-identifier">{value.agentId}</div>
                    </td>
                    <td>
                      {nameOf(directory.members, value.responsibleUserId)}
                    </td>
                    <td>
                      <StatusBadge identity={value} />
                    </td>
                    <td>
                      <button
                        aria-pressed={selected === value.agentId}
                        onClick={() => setSelected(value.agentId)}
                      >
                        Manage {value.name}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {identity ? (
        <IdentityDetail
          key={`${identity.agentId}:${identity.version}`}
          identity={identity}
          directory={directory}
          actions={actions}
          confirm={confirm}
          changed={changed}
        />
      ) : (
        <>
          <RegisterForm
            members={directory.members}
            actions={actions}
            registered={(value) => {
              setSelected(value.agentId);
              changed();
            }}
          />
          {actions.permissions.includes("agents:manage") && (
            <RoleTemplatesSection
              actions={actions}
              members={directory.members}
              onInstantiated={(agentId) => {
                setSelected(agentId);
                changed();
              }}
            />
          )}
        </>
      )}
    </>
  );
}

const nameOf = (options: Option[], id: string) =>
  options.find((option) => option.id === id)?.name ?? "Unavailable member";

function StatusBadge({ identity }: { identity: Identity }) {
  const [label, tone] = !identity.enabled
    ? ["Disabled", "revoked"]
    : identity.active
      ? ["Active", "validated"]
      : ["Needs a responsible member", "invalid"];
  return <span className={`agents-badge agents-badge-${tone}`}>{label}</span>;
}

function RegisterForm({
  members,
  actions,
  registered,
}: {
  members: Option[];
  actions: ActionClient;
  registered: (identity: Identity) => void;
}) {
  const mutation = useMutation(actions);
  const [slug, setSlug] = useState(""),
    [name, setName] = useState(""),
    [description, setDescription] = useState(""),
    [responsibleUserId, setResponsible] = useState("");
  return (
    <section className="agents-card" aria-labelledby="register-agent-title">
      <h2 id="register-agent-title">Register an agent</h2>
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
            (output) => {
              setSlug("");
              setName("");
              setDescription("");
              registered(AgentIdentity.parse(output));
            },
          );
        }}
      >
        <fieldset disabled={mutation.busy}>
          <div className="agents-grid">
            <label>
              Name
              <input
                required
                maxLength={100}
                placeholder="e.g. Sales Assistant"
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
                  onChange={(event) =>
                    setSlug(event.target.value.toLowerCase())
                  }
                />
              </label>
              <p id="agent-id-help" className="agents-muted">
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
          <p className="agents-muted">
            The agent starts enabled with no grants and no credential.
          </p>
          {mutation.error && (
            <p role="alert" className="agents-error">
              {mutation.error}
            </p>
          )}
          <div className="agents-actions">
            <button className="primary" type="submit">
              Register agent
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}

function IdentityDetail({
  identity,
  directory,
  actions,
  confirm,
  changed,
}: {
  identity: Identity;
  directory: Directory;
  actions: ActionClient;
  confirm: ConfirmAction;
  changed: () => void;
}) {
  const details = useMutation(actions);
  const status = useMutation(actions);
  const owner = useMutation(actions);
  const [runRefresh, setRunRefresh] = useState(0);
  const [name, setName] = useState(identity.name),
    [description, setDescription] = useState(identity.description),
    [responsibleUserId, setResponsible] = useState(identity.responsibleUserId);
  const base = { agentId: identity.agentId, expectedVersion: identity.version };
  return (
    <section className="agents-card" aria-labelledby="agent-detail-title">
      <div className="agents-section-heading">
        <div>
          <h2 id="agent-detail-title">{identity.name}</h2>
          <p className="agents-muted">
            {identity.agentId} · Version {identity.version}
          </p>
        </div>
        <StatusBadge identity={identity} />
      </div>
      {!identity.active && identity.enabled && (
        <p className="agents-notice">
          The responsible member is no longer an owner or editor, so this
          agent cannot act. Choose a new responsible member below.
        </p>
      )}
      <form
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
        <fieldset disabled={details.busy}>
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
            <p role="alert" className="agents-error">
              {details.error}
            </p>
          )}
          <div className="agents-actions">
            <button type="submit">Save details</button>
            <button
              type="button"
              className={identity.enabled ? "agents-danger" : undefined}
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
                  base,
                  changed,
                );
              }}
            >
              {identity.enabled ? "Disable agent" : "Enable agent"}
            </button>
          </div>
          {status.error && (
            <p role="alert" className="agents-error">
              {status.error}
            </p>
          )}
        </fieldset>
      </form>
      <form
        aria-label="Responsible member"
        onSubmit={async (event) => {
          event.preventDefault();
          if (
            await confirm({
              title: "Change responsible member",
              message: `${nameOf(directory.members, responsibleUserId)} becomes responsible for this agent. The change is recorded with your name. Consider rotating its credential.`,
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
        <fieldset disabled={owner.busy}>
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
                  Former member
                </option>
              )}
              {directory.members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
            </select>
          </label>
          {owner.error && (
            <p role="alert" className="agents-error">
              {owner.error}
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
      <GrantsEditor
        identity={identity}
        directory={directory}
        actions={actions}
        changed={changed}
      />
      <AutonomyPolicyEditor
        agentId={identity.agentId}
        expectedVersion={identity.version}
        initialPolicy={identity.autonomyPolicy}
        actions={actions}
        changed={changed}
      />
      <AgentProfileEditor
        agentId={identity.agentId}
        actions={actions}
        changed={changed}
      />
      <ManualRunComposer
        agentId={identity.agentId}
        actions={actions}
        triggered={() => setRunRefresh((v) => v + 1)}
      />
      <AgentRunsPanel
        actions={actions}
        agentId={identity.agentId}
        refreshToken={runRefresh}
      />
      <Credentials identity={identity} actions={actions} confirm={confirm} />
    </section>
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
  const [channels, setChannels] = useState(
    () => new Set(identity.grants.channels),
  );
  const [writableChannels, setWritableChannels] = useState(
    () => new Set(identity.grants.writableChannels ?? []),
  );
  const [spaces, setSpaces] = useState(
    () => new Set(identity.grants.documentSpaces),
  );
  const [writableSpaces, setWritableSpaces] = useState(
    () => new Set(identity.grants.writableDocumentSpaces ?? []),
  );
  const [briefs, setBriefs] = useState(identity.grants.briefs);
  const toggle = (set: Set<string>, id: string) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };
  // Granted resources the owner can no longer list stay visible by ID.
  const withUnlisted = (options: Option[], ids: Iterable<string>) => [
    ...options,
    ...[...ids]
      .filter((id) => !options.some((o) => o.id === id))
      .map((id) => ({ id, name: `Unavailable (${id.slice(0, 8)})` })),
  ];
  return (
    <form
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
              channels: [...channels].map((id) =>
                writableChannels.has(id) ? { id, access: "write" } : id,
              ),
              documentSpaces: [...spaces].map((id) =>
                writableSpaces.has(id) ? { id, access: "write" } : id,
              ),
              briefs,
            },
          },
          changed,
        );
      }}
    >
      <h3 id="agent-grants-title">Grants</h3>
      <p className="agents-muted">
        Each call is checked again against these grants and the responsible
        member’s current access. Agents never get administration permissions.
      </p>
      <fieldset disabled={mutation.busy}>
        <legend className="agents-sr-only">Projects</legend>
        <h4>Projects</h4>
        {directory.projects.length === 0 &&
          Object.keys(projects).length === 0 && (
            <p className="agents-muted">No projects are available.</p>
          )}
        {withUnlisted(directory.projects, Object.keys(projects)).map(
          (project) => (
            <label key={project.id}>
              {project.name}
              <select
                value={projects[project.id] ?? "none"}
                onChange={(event) =>
                  setProjects({
                    ...projects,
                    [project.id]: event.target.value,
                  })
                }
              >
                <option value="none">No access</option>
                <option value="read">Read</option>
                <option value="propose">Read and propose tasks for review</option>
                <option value="write">Read, create, and update tasks</option>
              </select>
            </label>
          ),
        )}
        <h4>Channels</h4>
        {withUnlisted(directory.channels, channels).map((channel) => (
          <div className="agents-grant-row" key={channel.id}>
            <label className="agents-checkbox">
              <input
                type="checkbox"
                checked={channels.has(channel.id)}
                onChange={() => {
                  const next = toggle(channels, channel.id);
                  setChannels(next);
                  if (!next.has(channel.id)) {
                    const nextW = new Set(writableChannels);
                    nextW.delete(channel.id);
                    setWritableChannels(nextW);
                  }
                }}
              />
              Read {channel.name}
            </label>
            {channels.has(channel.id) && (
              <label className="agents-checkbox">
                <input
                  type="checkbox"
                  checked={writableChannels.has(channel.id)}
                  onChange={() =>
                    setWritableChannels(toggle(writableChannels, channel.id))
                  }
                />
                Allow posting in {channel.name}
              </label>
            )}
          </div>
        ))}
        <h4>Document spaces</h4>
        {withUnlisted(directory.spaces, spaces).map((space) => (
          <div className="agents-grant-row" key={space.id}>
            <label className="agents-checkbox">
              <input
                type="checkbox"
                checked={spaces.has(space.id)}
                onChange={() => {
                  const next = toggle(spaces, space.id);
                  setSpaces(next);
                  if (!next.has(space.id)) {
                    const nextW = new Set(writableSpaces);
                    nextW.delete(space.id);
                    setWritableSpaces(nextW);
                  }
                }}
              />
              Read {space.name}
            </label>
            {spaces.has(space.id) && (
              <label className="agents-checkbox">
                <input
                  type="checkbox"
                  checked={writableSpaces.has(space.id)}
                  onChange={() =>
                    setWritableSpaces(toggle(writableSpaces, space.id))
                  }
                />
                Allow writing docs in {space.name}
              </label>
            )}
          </div>
        ))}
        <h4>Briefs</h4>
        <label className="agents-checkbox">
          <input
            type="checkbox"
            checked={briefs}
            onChange={(event) => setBriefs(event.target.checked)}
          />
          May be named on published briefs and read them
        </label>
        {mutation.error && (
          <p role="alert" className="agents-error">
            {mutation.error}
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
  const [copiedNotice, setCopiedNotice] = useState("");
  const held = CREDENTIAL_PERMISSIONS.filter(([p]) =>
    actions.permissions.includes(p),
  );
  const mcpUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/mcp`
      : "/api/mcp";
  const displaySnippet = mcpConfigSnippet(mcpUrl, "<YOUR_AGENT_CREDENTIAL>");
  const copyText = (text: string, label: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedNotice(label);
  };
  useEffect(() => {
    let active = true;
    void actions
      .execute("workspace.agentCredential.list", {
        agentId: identity.agentId,
        limit: 20,
      })
      .then((rows) => {
        if (active) {
          setCredentials(z.array(AgentCredential).parse(rows));
          setError("");
        }
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, identity.agentId, refresh]);
  const current = credentials?.find((c) => c.status !== "revoked");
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
    <section aria-labelledby="agent-credential-title">
      <h3 id="agent-credential-title">Credential</h3>
      {secret && (
        <section
          className="agents-status"
          aria-labelledby="agent-secret-title"
        >
          <h4 id="agent-secret-title">Copy this credential now</h4>
          <p>
            It is shown once and never again. Store it in the agent’s secret
            settings. If it is lost, rotate the credential.
          </p>
          <code className="agents-identifier" data-testid="agent-secret">
            {secret}
          </code>
          <div className="agents-actions">
            <button
              type="button"
              onClick={() => copyText(secret, "Credential copied.")}
            >
              Copy credential
            </button>
            <button
              type="button"
              onClick={() =>
                copyText(
                  mcpConfigSnippet(mcpUrl, secret),
                  "MCP config with credential copied.",
                )
              }
            >
              Copy MCP config with credential
            </button>
            <button type="button" onClick={() => setSecret("")}>
              I have stored it
            </button>
          </div>
        </section>
      )}
      {lost && (
        <p className="agents-notice" role="status">
          The credential was issued, but its secret is no longer available.
          Rotate it to get a new one.
        </p>
      )}
      {error && (
        <p role="alert" className="agents-error">
          {error}
        </p>
      )}
      {current ? (
        <dl className="agents-facts">
          <dt>Version</dt>
          <dd>{current.version}</dd>
          <dt>Status</dt>
          <dd>{current.status === "active" ? "Active" : "Expired"}</dd>
          <dt>Permissions</dt>
          <dd>{current.permissions.join(", ")}</dd>
          <dt>Issued</dt>
          <dd>{dateText(current.createdAt)}</dd>
        </dl>
      ) : (
        credentials && <p className="agents-muted">No active credential.</p>
      )}
      <h4>Activity</h4>
      <p className="agents-muted">
        {lastUsed
          ? `Credential last used ${dateText(lastUsed)} (recorded at most once a minute).`
          : "The credential has not been used yet."}{" "}
        Individual calls are recorded in the server’s audit log; there is no
        per-call activity list in the browser yet.
      </p>
      <fieldset disabled={mutation.busy || !identity.active}>
        <legend>Credential permissions</legend>
        <div className="agents-actions agents-preset-actions">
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
        <div className="agents-permission-grid">
          {held.map(([permission, label]) => (
            <label className="agents-checkbox" key={permission}>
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
                {label}{" "}
                <span className="agents-muted">({permission})</span>
              </span>
            </label>
          ))}
        </div>
        {!identity.active && (
          <p className="agents-muted">
            Enable the agent with a current responsible member to issue or
            rotate a credential.
          </p>
        )}
        {mutation.error && (
          <p role="alert" className="agents-error">
            {mutation.error}
          </p>
        )}
        <div className="agents-actions">
          {current ? (
            <>
              <button
                type="button"
                onClick={() =>
                  void mutation.execute(
                    "workspace.agentCredential.rotate",
                    {
                      agentId: identity.agentId,
                      expectedVersion: current.version,
                      ...(permissions.length ? { permissions } : {}),
                      expiresAt: null,
                    },
                    shown,
                  )
                }
              >
                Rotate credential
              </button>
              <button
                type="button"
                className="agents-danger danger"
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
              disabled={!permissions.length}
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
      </fieldset>
      <div className="agents-mcp-connect">
        <h4>Connect an external assistant via MCP</h4>
        <p className="agents-muted">
          Point any HTTP MCP client (IDE assistant, coding CLI, or desktop chat
          app) at <code className="agents-identifier">{mcpUrl}</code> with this
          agent’s bearer credential. Tools are automatically filtered to the
          permissions above and enabled workspace apps.
        </p>
        <pre className="agents-code-block">
          <code>{displaySnippet}</code>
        </pre>
        <div className="agents-actions">
          <button
            type="button"
            className="quiet"
            onClick={() => copyText(displaySnippet, "MCP config template copied.")}
          >
            Copy MCP config
          </button>
          <button
            type="button"
            className="quiet"
            onClick={() =>
              copyText(
                MEMORY_INTERVIEW_PROMPT,
                "Memory onboarding interview prompt copied.",
              )
            }
          >
            Copy memory interview prompt
          </button>
          {copiedNotice && (
            <span role="status" className="agents-muted">
              {copiedNotice}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}
