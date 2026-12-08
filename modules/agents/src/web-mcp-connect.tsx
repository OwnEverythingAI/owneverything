import { Plugs } from "@phosphor-icons/react/Plugs";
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
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { errorText, listAll, useMutation } from "./web-actions.ts";
import { dateText } from "./web-format.ts";
import {
  MCP_ACCESS_PRESETS,
  MCP_MEMORY_INTERVIEW_PROMPT,
  allocateUniqueAgentId,
  buildMcpClientConfig,
  resolvePresetPermissions,
  type McpAccessPreset,
} from "./mcp-connect-model.ts";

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

export function McpConnectPanel({
  actions,
  confirm,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
}) {
  const canPersonal = actions.permissions.includes("personal-token:self");
  const canManage = actions.permissions.includes("agent:manage");
  const mutation = useMutation(actions);

  const [personalTokens, setPersonalTokens] = useState<Personal[]>([]);
  const [personalName, setPersonalName] = useState("My AI Assistant");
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

  const [clientName, setClientName] = useState("Scoped Autonomous Agent");
  const [presetId, setPresetId] = useState<McpAccessPreset["id"]>("crm-memory");
  const [responsibleUserId, setResponsibleUserId] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  const [issued, setIssued] = useState<{
    kind: "personal" | "agent";
    name: string;
    subtitle: string;
    secret: string;
  } | null>(null);
  const [copiedNotice, setCopiedNotice] = useState("");

  const mcpUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/mcp`
      : "/api/mcp";

  useEffect(() => {
    if (!canPersonal && !canManage) {
      setLoading(false);
      return;
    }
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
        setResponsibleUserId((prev) =>
          prev && memberRows.some((m) => m.id === prev)
            ? prev
            : (memberRows[0]?.id ?? ""),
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

  if (!canPersonal && !canManage) {
    return (
      <section className="agents-card">
        <h2>Connect your AI (MCP)</h2>
        <p>Sign in to a configured workspace to manage MCP connections.</p>
      </section>
    );
  }

  function copy(text: string, message: string) {
    void navigator.clipboard?.writeText(text);
    setCopiedNotice(message);
  }

  async function handleIssuePersonal(event: React.FormEvent) {
    event.preventDefault();
    if (creatingPersonal) return;
    const trimmed = personalName.trim();
    if (!trimmed) {
      setPersonalError("Enter a label for this Personal AI Connection.");
      return;
    }
    setCreatingPersonal(true);
    setPersonalError("");
    setCopiedNotice("");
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
      setIssued({
        kind: "personal",
        name: result.name,
        subtitle: "Personal AI Connection (live role)",
        secret: result.secret,
      });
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
  const connectedAssistants = identities
    .map((identity) => ({
      identity,
      credential: activeCredentialsByAgent.get(identity.agentId) ?? null,
    }))
    .filter((entry) => entry.credential !== null);

  async function handleCreateAgentConnection(event: React.FormEvent) {
    event.preventDefault();
    if (creating) return;
    const trimmedName = clientName.trim();
    if (!trimmedName) {
      setCreateError("Enter a name for this agent connection.");
      return;
    }
    if (!responsibleUserId) {
      setCreateError(
        "No owner or editor member is available to own this connection.",
      );
      return;
    }
    if (presetPermissions.length === 0) {
      setCreateError(
        "No grantable permissions are available for the selected preset.",
      );
      return;
    }

    setCreating(true);
    setCreateError("");
    setCopiedNotice("");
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
          "Credential was created but secret was unavailable. Rotate it below.",
        );
      }
      setIssued({
        kind: "agent",
        name: registered.name,
        subtitle: registered.agentId,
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
    <div className="agents-mcp-page">
      {issued && (
        <section
          className="agents-status agents-mcp-ready"
          aria-labelledby="mcp-ready-title"
        >
          <h3 id="mcp-ready-title">
            Ready to paste into your AI client ({issued.name})
          </h3>
          <p className="agents-muted">{issued.subtitle}</p>
          <p>
            This token is shown once. Click <strong>Copy MCP config</strong>{" "}
            and paste it into your client’s MCP settings file.
          </p>
          <pre className="agents-code-block">
            <code>{buildMcpClientConfig(mcpUrl, "<copied-with-button>")}</code>
          </pre>
          <div className="agents-actions">
            <button
              type="button"
              className="primary"
              onClick={() =>
                copy(
                  buildMcpClientConfig(mcpUrl, issued.secret),
                  "Copied full MCP config with your live token.",
                )
              }
            >
              Copy MCP config
            </button>
            <button
              type="button"
              onClick={() => copy(issued.secret, "Copied bearer token only.")}
            >
              Copy token only
            </button>
            <button
              type="button"
              onClick={() =>
                copy(
                  MCP_MEMORY_INTERVIEW_PROMPT,
                  "Copied business memory interview prompt — paste it into your AI client once connected.",
                )
              }
            >
              Copy interview prompt
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => setIssued(null)}
            >
              Done — I’ve pasted it
            </button>
          </div>
          {copiedNotice && (
            <p role="status" className="agents-muted">
              {copiedNotice}
            </p>
          )}
        </section>
      )}

      {canPersonal && (
        <section className="agents-card" aria-labelledby="mcp-personal-title">
          <div className="agents-section-heading">
            <div>
              <h2 id="mcp-personal-title">
                Personal AI Connections (your live role)
              </h2>
              <p>
                Connect your own Claude, ChatGPT, Codex, or Antigravity using a
                personal token (<code>oe_user_</code>) or OAuth 2.1 discovery at{" "}
                <code className="agents-identifier">{mcpUrl}</code>. Actions run
                with your live workspace role and private resources—including
                Approvals Inbox resolution and configured agent triggers—while
                security administration (team roles, secrets, credentials,
                budgets, and app installs) remains browser- or CLI-only.
              </p>
            </div>
            <span className="agents-badge">Endpoint: /api/mcp</span>
          </div>

          <form
            className="agents-inset-form"
            aria-label="Issue Personal AI Connection token"
            onSubmit={(event) => void handleIssuePersonal(event)}
          >
            <h3>Generate a personal MCP token</h3>
            <fieldset disabled={creatingPersonal || loading}>
              <div className="agents-grid">
                <label>
                  Client label
                  <input
                    required
                    maxLength={120}
                    placeholder="e.g. Antigravity on MacBook"
                    value={personalName}
                    onChange={(event) => setPersonalName(event.target.value)}
                  />
                </label>
                <label>
                  Expiration
                  <select
                    value={personalExpiry}
                    onChange={(event) =>
                      setPersonalExpiry(event.target.value as ExpiryDays)
                    }
                  >
                    <option value="">No expiration</option>
                    <option value="30">30 days</option>
                    <option value="90">90 days</option>
                  </select>
                </label>
              </div>
              {personalError && (
                <p role="alert" className="agents-error">
                  {personalError}
                </p>
              )}
              <div className="agents-actions">
                <button
                  type="submit"
                  className="primary"
                  disabled={creatingPersonal}
                >
                  {creatingPersonal
                    ? "Issuing personal token…"
                    : "Issue personal token"}
                </button>
              </div>
            </fieldset>
          </form>

          {personalLoadError && (
            <p role="alert" className="agents-error">
              {personalLoadError}
            </p>
          )}
          {personalTokens.length === 0 ? (
            <div className="empty-state">
              <Plugs size={20} aria-hidden />
              <h3>No active Personal AI Connections yet</h3>
              <p>
                Issue a personal token above or connect with an OAuth 2.1
                capable MCP client.
              </p>
            </div>
          ) : (
            <div className="agents-table-scroll">
              <table className="agents-table">
                <thead>
                  <tr>
                    <th scope="col">Connection</th>
                    <th scope="col">Auth method</th>
                    <th scope="col">Last used</th>
                    <th scope="col">Expires</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {personalTokens.map((tok) => (
                    <tr key={tok.id}>
                      <td>
                        <strong>{tok.name}</strong>
                        <div className="agents-identifier">
                          {tok.status}
                          {tok.clientId ? ` · ${tok.clientId}` : ""}
                        </div>
                      </td>
                      <td>
                        {tok.authMethod === "oauth"
                          ? "OAuth 2.1"
                          : "Personal token"}
                      </td>
                      <td>
                        {tok.lastUsedAt ? dateText(tok.lastUsedAt) : "Never"}
                      </td>
                      <td>
                        {tok.expiresAt ? dateText(tok.expiresAt) : "Never"}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="agents-danger danger"
                          disabled={mutation.busy || tok.status === "revoked"}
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
                          Revoke
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="agents-mcp-connect">
            <h4>MCP endpoint &amp; starter interview prompt</h4>
            <p className="agents-muted">
              Endpoint URL: <code className="agents-identifier">{mcpUrl}</code>.
              Once connected, paste the interview prompt below into your AI
              assistant to populate shared memory conversationally.
            </p>
            <pre className="agents-code-block">
              <code>{templateSnippet}</code>
            </pre>
            <div className="agents-actions">
              <button
                type="button"
                className="quiet"
                onClick={() =>
                  copy(templateSnippet, "Copied MCP config template.")
                }
              >
                Copy template JSON
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() =>
                  copy(
                    MCP_MEMORY_INTERVIEW_PROMPT,
                    "Copied business memory interview prompt.",
                  )
                }
              >
                Copy memory interview prompt
              </button>
              {!issued && copiedNotice && (
                <span role="status" className="agents-muted">
                  {copiedNotice}
                </span>
              )}
            </div>
          </div>
        </section>
      )}

      {canManage && (
        <>
          <section
            className="agents-card"
            aria-labelledby="mcp-connect-title"
          >
            <div className="agents-section-heading">
              <div>
                <h2 id="mcp-connect-title">
                  Scoped Autonomous Agent MCP credentials (<code>oe_agent_</code>)
                </h2>
                <p>
                  Owners can also register bounded autonomous agent credentials
                  scoped to explicit permissions and grants, with external
                  effects paused in the Approvals Inbox by default.
                </p>
              </div>
              <span className="agents-badge">Owner administration</span>
            </div>

            <form
              className="agents-inset-form"
              aria-label="Create scoped agent MCP connection"
              onSubmit={(event) => void handleCreateAgentConnection(event)}
            >
              <h3>Create a new autonomous agent credential</h3>
              <fieldset disabled={creating || loading}>
                <div className="agents-grid">
                  <label>
                    Agent name
                    <input
                      required
                      maxLength={100}
                      placeholder="e.g. Support Triage Worker"
                      value={clientName}
                      onChange={(event) => setClientName(event.target.value)}
                    />
                  </label>
                  <label>
                    Accountable member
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

                <div
                  className="agents-preset-grid agents-mcp-presets"
                  role="radiogroup"
                  aria-label="MCP access preset"
                >
                  {MCP_ACCESS_PRESETS.map((preset) => {
                    const selected = presetId === preset.id;
                    const count = resolvePresetPermissions(
                      preset.id,
                      actions.permissions,
                    ).length;
                    return (
                      <label
                        key={preset.id}
                        className={`agents-preset-card${selected ? " is-selected" : ""}`}
                      >
                        <input
                          type="radio"
                          name="mcp-access-preset"
                          checked={selected}
                          onChange={() => setPresetId(preset.id)}
                        />
                        <span className="agents-preset-body">
                          <strong>{preset.label}</strong>
                          <span className="agents-muted">
                            {preset.description} ({count} permissions)
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>

                {createError && (
                  <p role="alert" className="agents-error">
                    {createError}
                  </p>
                )}
                <div className="agents-actions">
                  <button
                    type="submit"
                    className="primary"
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
          </section>

          <section
            className="agents-card"
            aria-labelledby="mcp-active-title"
          >
            <div className="agents-section-heading">
              <div>
                <h2 id="mcp-active-title">
                  Active autonomous agent MCP credentials
                </h2>
                <p className="agents-muted">
                  Rotate or revoke access for any registered agent credential at
                  any time.
                </p>
              </div>
              <button
                type="button"
                className="quiet"
                onClick={() => setRefresh((v) => v + 1)}
              >
                Refresh
              </button>
            </div>
            {loadError && (
              <p role="alert" className="agents-error">
                {loadError}
              </p>
            )}
            {mutation.error && (
              <p role="alert" className="agents-error">
                {mutation.error}
              </p>
            )}
            {connectedAssistants.length === 0 ? (
              <div className="empty-state">
                <Plugs size={20} aria-hidden />
                <h3>No active autonomous agent credentials yet</h3>
                <p>
                  Generate an agent credential above when granting bounded access
                  to a headless worker.
                </p>
              </div>
            ) : (
              <div className="agents-table-scroll">
                <table className="agents-table">
                  <thead>
                    <tr>
                      <th scope="col">Agent</th>
                      <th scope="col">Permissions</th>
                      <th scope="col">Last used</th>
                      <th scope="col">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {connectedAssistants.map(({ identity, credential }) => {
                      const cred = credential!;
                      return (
                        <tr key={identity.agentId}>
                          <td>
                            <strong>{identity.name}</strong>
                            <div className="agents-identifier">
                              {identity.agentId} · v{cred.version}
                            </div>
                          </td>
                          <td>
                            <span className="agents-muted">
                              {cred.permissions.join(", ")}
                            </span>
                          </td>
                          <td>
                            {cred.lastUsedAt
                              ? dateText(cred.lastUsedAt)
                              : "Never"}
                          </td>
                          <td>
                            <div className="agents-actions">
                              <button
                                type="button"
                                disabled={mutation.busy || !identity.active}
                                onClick={() =>
                                  void mutation.execute(
                                    "workspace.agentCredential.rotate",
                                    {
                                      agentId: identity.agentId,
                                      expectedVersion: cred.version,
                                      expiresAt: null,
                                    },
                                    (out) => {
                                      const rotated =
                                        IssuedAgentCredential.parse(out);
                                      if (rotated.secret) {
                                        setIssued({
                                          kind: "agent",
                                          name: identity.name,
                                          subtitle: identity.agentId,
                                          secret: rotated.secret,
                                        });
                                      }
                                      setRefresh((v) => v + 1);
                                    },
                                  )
                                }
                              >
                                Rotate token
                              </button>
                              <button
                                type="button"
                                className="agents-danger danger"
                                disabled={mutation.busy}
                                onClick={async () => {
                                  if (
                                    await confirm({
                                      title: "Revoke MCP credential",
                                      message: `${identity.name} will immediately lose MCP access to this workspace.`,
                                      confirmLabel: "Revoke credential",
                                      tone: "danger",
                                      cancelLabel: "Keep access",
                                    })
                                  ) {
                                    void mutation.execute(
                                      "workspace.agentCredential.revoke",
                                      {
                                        agentId: identity.agentId,
                                        expectedVersion: cred.version,
                                      },
                                      () => setRefresh((v) => v + 1),
                                    );
                                  }
                                }}
                              >
                                Revoke
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
