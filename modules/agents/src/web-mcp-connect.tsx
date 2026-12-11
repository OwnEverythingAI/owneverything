import { Prohibit } from "@phosphor-icons/react/Prohibit";
import { useEffect, useState } from "react";
import { z } from "zod";
import {
  AgentCredential,
  AgentIdentity,
  AgentIdentityPage,
  IssuedAgentCredential,
  IssuedPersonalToken,
  PersonalToken,
  WorkspaceMember,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { listAll, useMutation } from "./web-actions.ts";
import { plural } from "./web-format.ts";
import { CopyButton, IssuedSecret, Moment, useMcpUrl } from "./web-parts.tsx";
import {
  MCP_ACCESS_PRESETS,
  MCP_MEMORY_INTERVIEW_PROMPT,
  allocateUniqueAgentId,
  buildMcpClientConfig,
  resolvePresetPermissions,
  type McpAccessPreset,
} from "./mcp-connect-model.ts";
import { Owen } from "@owneverything/ui";

type Identity = z.infer<typeof AgentIdentity>;
type Credential = z.infer<typeof AgentCredential>;
type Member = z.infer<typeof WorkspaceMember>;
type Personal = z.infer<typeof PersonalToken>;

type ExpiryDays = "" | "30" | "90";

function computeExpiryIso(days: ExpiryDays): string | null {
  if (!days) return null;
  const ms = Number(days) * 86_400_000;
  return new Date(Date.now() + ms).toISOString();
}

export function McpConnectView({
  actions,
  confirm,
  openAgent,
  ownersManageRest,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
  /** Opens an agent in Registered agents, where its credential is managed. */
  openAgent: (agentId: string) => void;
  /** The member manages nothing else in this app, so say who does. */
  ownersManageRest: boolean;
}) {
  const canPersonal = actions.permissions.includes("personal-token:self");
  const canManage = actions.permissions.includes("agent:manage");
  const canSeedMemory = actions.permissions.includes("memory:write");
  const mutation = useMutation(actions);
  const mcpUrl = useMcpUrl();

  const [personalTokens, setPersonalTokens] = useState<Personal[]>([]);
  const [personalName, setPersonalName] = useState("My AI assistant");
  const [personalExpiry, setPersonalExpiry] = useState<ExpiryDays>("");
  const [creatingPersonal, setCreatingPersonal] = useState(false);
  const [personalError, setPersonalError] = useState("");
  const [personalLoadError, setPersonalLoadError] = useState("");

  const [members, setMembers] = useState<Member[]>([]);
  const [identities, setIdentities] = useState<Identity[]>([]);
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);

  const [clientName, setClientName] = useState("Autonomous agent");
  const [presetId, setPresetId] = useState<McpAccessPreset["id"]>("crm-memory");
  const [responsibleUserId, setResponsibleUserId] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  const [issued, setIssued] = useState<{
    kind: "personal" | "agent";
    name: string;
    agentId?: string;
    secret: string;
  } | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    async function load() {
      const [personalRows, agentData] = await Promise.all([
        canPersonal
          ? actions
              .execute("workspace.personalToken.list", { limit: 100 })
              .then((raw) => z.array(PersonalToken).parse(raw))
              .catch((cause) => {
                if (active) setPersonalLoadError(errorText(cause));
                return null;
              })
          : Promise.resolve([] as Personal[]),
        canManage
          ? Promise.all([
              listAll(actions, "workspace.member.list", WorkspaceMember).catch(
                () => [] as Member[],
              ),
              actions
                .execute("workspace.agent.list", { limit: 100 })
                .then((raw) => AgentIdentityPage.parse(raw)),
              actions
                .execute("workspace.agentCredential.list", { limit: 100 })
                .then((raw) => z.array(AgentCredential).parse(raw)),
            ]).catch((cause) => {
              if (active) setLoadError(errorText(cause));
              return null;
            })
          : Promise.resolve(null),
      ]);
      if (!active) return;
      if (personalRows) {
        setPersonalTokens(personalRows);
        setPersonalLoadError("");
      }
      if (agentData) {
        const [memberRows, agentPage, credRows] = agentData;
        setMembers(memberRows);
        // No default: the first member listed may be a viewer, whom the server refuses.
        setResponsibleUserId((prev) =>
          memberRows.some((m) => m.id === prev) ? prev : "",
        );
        setIdentities(agentPage.rows);
        setCredentials(credRows);
        setLoadError("");
      }
    }
    void load().finally(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, [actions, canPersonal, canManage, refresh]);

  async function handleIssuePersonal(event: React.FormEvent) {
    event.preventDefault();
    if (creatingPersonal) return;
    const trimmed = personalName.trim();
    if (!trimmed) {
      setPersonalError("Enter a label for this connection.");
      return;
    }
    setCreatingPersonal(true);
    setPersonalError("");
    try {
      const result = IssuedPersonalToken.parse(
        await actions.execute(
          "workspace.personalToken.issue",
          {
            name: trimmed,
            expiresAt: computeExpiryIso(personalExpiry),
          },
          crypto.randomUUID(),
        ),
      );
      if (!result.secret) {
        throw new Error("Personal token was issued without a secret.");
      }
      setIssued({ kind: "personal", name: result.name, secret: result.secret });
      setRefresh((v) => v + 1);
    } catch (cause) {
      setPersonalError(errorText(cause));
    } finally {
      setCreatingPersonal(false);
    }
  }

  const presetPermissions = resolvePresetPermissions(
    presetId,
    actions.permissions,
  );
  const activeCredentialsByAgent = new Map<string, Credential>();
  for (const cred of credentials) {
    if (cred.status !== "revoked" && !activeCredentialsByAgent.has(cred.agentId)) {
      activeCredentialsByAgent.set(cred.agentId, cred);
    }
  }
  const connectedAgents = identities.flatMap((identity) => {
    const credential = activeCredentialsByAgent.get(identity.agentId);
    return credential ? [{ identity, credential }] : [];
  });

  async function handleCreateAgentConnection(event: React.FormEvent) {
    event.preventDefault();
    if (creating) return;
    const trimmedName = clientName.trim();
    if (!trimmedName) {
      setCreateError("Enter a name for this agent.");
      return;
    }
    if (!responsibleUserId) {
      setCreateError("Choose an owner or editor to answer for this agent.");
      return;
    }
    if (presetPermissions.length === 0) {
      setCreateError(
        "You hold none of the permissions in the selected access preset.",
      );
      return;
    }

    setCreating(true);
    setCreateError("");
    try {
      const existingIds = new Set(identities.map((item) => item.agentId));
      const agentId = allocateUniqueAgentId(trimmedName, existingIds);
      const registered = AgentIdentity.parse(
        await actions.execute(
          "workspace.agent.register",
          {
            agentId,
            name: trimmedName,
            description: `External MCP client (${presetId})`,
            responsibleUserId,
          },
          crypto.randomUUID(),
        ),
      );
      const result = IssuedAgentCredential.parse(
        await actions.execute(
          "workspace.agentCredential.issue",
          {
            agentId: registered.agentId,
            permissions: presetPermissions,
            expiresAt: null,
          },
          crypto.randomUUID(),
        ),
      );
      if (!result.secret) {
        throw new Error(
          "The credential was created but its secret was unavailable. Open the agent and rotate it.",
        );
      }
      setIssued({
        kind: "agent",
        name: registered.name,
        agentId: registered.agentId,
        secret: result.secret,
      });
      setRefresh((v) => v + 1);
    } catch (cause) {
      setCreateError(errorText(cause));
    } finally {
      setCreating(false);
    }
  }

  const templateSnippet = buildMcpClientConfig(mcpUrl, "<YOUR_MCP_TOKEN>");

  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="agents-title">Connect your AI</h1>
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) setRefresh((v) => v + 1);
            }}
          >
            Refresh
          </button>
        </div>
      </header>
      <div className="view-body reading">
        {issued && (
          <IssuedSecret
            key={issued.secret}
            labelledBy="mcp-ready-title"
            heading={
              <h2 id="mcp-ready-title">
                {issued.kind === "personal" ? "Personal token" : "Credential"}{" "}
                for {issued.name}
              </h2>
            }
            secret={issued.secret}
            secretLabel={
              issued.kind === "personal" ? "Copy token" : "Copy credential"
            }
            config={buildMcpClientConfig(mcpUrl, issued.secret)}
            configLabel={
              issued.kind === "personal"
                ? "Copy MCP config with token"
                : "Copy MCP config with credential"
            }
            done={() => setIssued(null)}
          >
            <p>
              Copy it now: it is shown once and never again.{" "}
              {issued.kind === "personal"
                ? "If it is lost, revoke it and issue another."
                : `It belongs to ${issued.agentId}. If it is lost, open the agent and rotate its credential.`}
            </p>
          </IssuedSecret>
        )}
        {canPersonal && (
          <>
            <section
              className="module-section"
              aria-labelledby="mcp-setup-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="mcp-setup-title">Personal connection</h2>
                  <p>
                    Let your own AI assistant work in this workspace over MCP.
                    It acts with your current role and reaches only what you
                    can.
                  </p>
                </div>
              </div>
              <ol className="agents-steps">
                <li>
                  <h3 id="mcp-token-title">Issue a personal token</h3>
                  <form
                    className="agents-form"
                    aria-labelledby="mcp-token-title"
                    onSubmit={(event) => void handleIssuePersonal(event)}
                  >
                    <fieldset
                      className="record-fields"
                      disabled={creatingPersonal || loading}
                    >
                      <div className="record-field-pair">
                        <label>
                          Client label
                          <input
                            required
                            maxLength={120}
                            placeholder="e.g. Assistant on my laptop"
                            value={personalName}
                            onChange={(event) =>
                              setPersonalName(event.target.value)
                            }
                          />
                        </label>
                        <label>
                          Expiration
                          <select
                            value={personalExpiry}
                            onChange={(event) =>
                              setPersonalExpiry(
                                event.target.value as ExpiryDays,
                              )
                            }
                          >
                            <option value="">No expiration</option>
                            <option value="30">30 days</option>
                            <option value="90">90 days</option>
                          </select>
                        </label>
                      </div>
                      {personalError && (
                        <p role="alert" className="notice danger">
                          <span>{personalError}</span>
                        </p>
                      )}
                      <div className="agents-actions">
                        <button
                          type="submit"
                          className={issued ? undefined : "primary"}
                        >
                          {creatingPersonal
                            ? "Issuing personal token…"
                            : "Issue personal token"}
                        </button>
                      </div>
                    </fieldset>
                  </form>
                  <p className="record-caption">
                    A client that supports OAuth 2.1 can skip the token and
                    sign in at the endpoint in the next step. Team roles,
                    secrets, credentials, budgets and app installs stay in the
                    browser and the CLI.
                  </p>
                </li>
                <li>
                  <h3>Add the server to your AI client</h3>
                  <p>
                    Paste this into the client’s MCP settings and replace the
                    placeholder with your token. The endpoint is{" "}
                    <code>{mcpUrl}</code>.
                  </p>
                  <pre className="agents-code">
                    <code>{templateSnippet}</code>
                  </pre>
                  <div className="agents-actions">
                    <CopyButton text={templateSnippet}>
                      Copy MCP config
                    </CopyButton>
                  </div>
                </li>
                {canSeedMemory && (
                  <li>
                    <h3>Seed shared memory</h3>
                    <p>
                      Optional. Once connected, paste this prompt and the
                      assistant interviews you and saves what it learns.
                    </p>
                    <pre className="agents-code">
                      <code>{MCP_MEMORY_INTERVIEW_PROMPT}</code>
                    </pre>
                    <div className="agents-actions">
                      <CopyButton text={MCP_MEMORY_INTERVIEW_PROMPT}>
                        Copy interview prompt
                      </CopyButton>
                    </div>
                  </li>
                )}
              </ol>
            </section>
            <section
              className="module-section"
              aria-labelledby="mcp-personal-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="mcp-personal-title">Your connections</h2>
                  <p>Tokens and OAuth sign-ins that act as you.</p>
                </div>
              </div>
              {(personalLoadError || mutation.error) && (
                <p role="alert" className="notice danger">
                  <span>{personalLoadError || mutation.error}</span>
                </p>
              )}
              {personalTokens.length > 0 ? (
                <div className="table-scroll">
                  <table className="list-table">
                    <thead>
                      <tr>
                        <th scope="col">Connection</th>
                        <th scope="col" className="col-optional">
                          Method
                        </th>
                        <th scope="col">Status</th>
                        <th scope="col" className="col-optional">
                          Created
                        </th>
                        <th scope="col" className="col-secondary">
                          Last used
                        </th>
                        <th scope="col" className="col-optional">
                          Expires
                        </th>
                        <th scope="col" className="actions-col">
                          <span className="sr-only">Actions</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {personalTokens.map((tok) => (
                        <tr key={tok.id}>
                          <td>{tok.name}</td>
                          <td className="col-optional">
                            {tok.authMethod === "oauth"
                              ? "OAuth 2.1"
                              : "Personal token"}
                            {tok.clientId && (
                              <>
                                {" "}
                                <span className="agents-id">{tok.clientId}</span>
                              </>
                            )}
                          </td>
                          <td>
                            {tok.status === "active" ? (
                              <span className="badge success">Active</span>
                            ) : tok.status === "expired" ? (
                              <span className="badge warn">Expired</span>
                            ) : (
                              <span className="badge">Revoked</span>
                            )}
                          </td>
                          <td className="muted col-optional">
                            <Moment value={tok.createdAt} />
                          </td>
                          <td className="muted col-secondary">
                            {tok.lastUsedAt ? (
                              <Moment value={tok.lastUsedAt} />
                            ) : (
                              "Never"
                            )}
                          </td>
                          <td className="muted col-optional">
                            {tok.expiresAt ? (
                              <Moment value={tok.expiresAt} />
                            ) : (
                              "Never"
                            )}
                          </td>
                          <td className="actions-col">
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`Revoke ${tok.name}`}
                              title="Revoke"
                              disabled={
                                mutation.busy || tok.status === "revoked"
                              }
                              onClick={async () => {
                                if (
                                  await confirm({
                                    title: "Revoke personal AI connection",
                                    message: `${tok.name} will immediately lose MCP access to your account.`,
                                    confirmLabel: "Revoke connection",
                                    tone: "danger",
                                    cancelLabel: "Keep access",
                                  })
                                ) {
                                  void mutation.execute(
                                    "workspace.personalToken.revoke",
                                    { id: tok.id },
                                    () => setRefresh((v) => v + 1),
                                  );
                                }
                              }}
                            >
                              <Prohibit size={16} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : loading ? (
                <p className="module-status" role="status">
                  <Owen state="spin" className="oe-owen-inline" />
                  Loading connections…
                </p>
              ) : (
                <p className="module-empty">
                  No connections yet. Issue a token above, or sign in from a
                  client that supports OAuth 2.1.
                </p>
              )}
            </section>
          </>
        )}
        {canManage && (
          <section className="module-section" aria-labelledby="mcp-agents-title">
            <div className="module-section-heading">
              <div>
                <h2 id="mcp-agents-title">Agent credentials</h2>
                <p>
                  Give a headless agent its own identity and a fixed set of
                  permissions; external effects wait in Approvals by default.
                </p>
              </div>
            </div>
            <form
              className="agents-form"
              aria-label="Create an agent credential"
              onSubmit={(event) => void handleCreateAgentConnection(event)}
            >
              <fieldset className="record-fields" disabled={creating || loading}>
                <div className="record-field-pair">
                  <label>
                    Agent name
                    <input
                      required
                      maxLength={100}
                      placeholder="e.g. Support triage worker"
                      value={clientName}
                      onChange={(event) => setClientName(event.target.value)}
                    />
                  </label>
                  <label>
                    Responsible member
                    <select
                      required
                      value={responsibleUserId}
                      onChange={(event) =>
                        setResponsibleUserId(event.target.value)
                      }
                    >
                      <option value="">Choose an owner or editor</option>
                      {members.map((member) => (
                        <option key={member.id} value={member.id}>
                          {member.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                <fieldset
                  className="agents-fieldset agents-options"
                  role="radiogroup"
                  aria-label="Access preset"
                >
                  <legend>Access</legend>
                  {MCP_ACCESS_PRESETS.map((preset) => (
                    <label key={preset.id}>
                      <input
                        type="radio"
                        name="mcp-access-preset"
                        checked={presetId === preset.id}
                        onChange={() => setPresetId(preset.id)}
                      />
                      <span>
                        {preset.label}{" "}
                        <span className="record-caption">
                          {preset.description}{" "}
                          {plural(
                            resolvePresetPermissions(
                              preset.id,
                              actions.permissions,
                            ).length,
                            "permission",
                          )}
                          .
                        </span>
                      </span>
                    </label>
                  ))}
                </fieldset>
                {createError && (
                  <p role="alert" className="notice danger">
                    <span>{createError}</span>
                  </p>
                )}
                <div className="agents-actions">
                  <button
                    type="submit"
                    disabled={
                      creating ||
                      !responsibleUserId ||
                      presetPermissions.length === 0
                    }
                  >
                    {creating
                      ? "Generating agent credential…"
                      : "Generate agent credential"}
                  </button>
                </div>
              </fieldset>
            </form>
            {loadError && (
              <p role="alert" className="notice danger">
                <span>{loadError}</span>
              </p>
            )}
            {connectedAgents.length > 0 ? (
              <div className="table-scroll">
                <table className="list-table">
                  <caption className="sr-only">
                    Agents with an active credential
                  </caption>
                  <thead>
                    <tr>
                      <th scope="col">Agent</th>
                      <th scope="col" className="col-optional">
                        ID
                      </th>
                      <th scope="col" className="col-secondary">
                        Permissions
                      </th>
                      <th scope="col">Last used</th>
                    </tr>
                  </thead>
                  <tbody>
                    {connectedAgents.map(({ identity, credential }) => (
                      <tr key={identity.agentId}>
                        <td>
                          <button
                            type="button"
                            className="record-link"
                            onClick={() => openAgent(identity.agentId)}
                          >
                            <span>{identity.name}</span>
                          </button>
                        </td>
                        <td className="col-optional">
                          <span className="agents-id">{identity.agentId}</span>
                        </td>
                        <td className="col-secondary">
                          {plural(credential.permissions.length, "permission")}
                        </td>
                        <td className="muted">
                          {credential.lastUsedAt ? (
                            <Moment value={credential.lastUsedAt} />
                          ) : (
                            "Never"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              !loading &&
              !loadError && (
                <p className="module-empty">
                  No agent has an active credential yet.
                </p>
              )
            )}
            {connectedAgents.length > 0 && (
              <p className="record-caption">
                Open an agent to change its permissions, or to rotate or revoke
                its credential.
              </p>
            )}
          </section>
        )}
      </div>
      {ownersManageRest && (
        <div className="view-footer">
          Workspace owners manage provider connections, budgets and registered
          agents.
        </div>
      )}
    </>
  );
}
