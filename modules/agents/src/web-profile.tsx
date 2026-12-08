import { useEffect, useState } from "react";
import { z } from "zod";
import {
  AgentAutonomyPolicy,
  AgentConnection,
  AgentOperations,
  AgentProfile,
  AgentTriggerRule,
  AutonomyDecision,
  CliRunnerPreset,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { errorText, useMutation } from "./web-actions.ts";

type Profile = z.infer<typeof AgentProfile>;
type Connection = z.infer<typeof AgentConnection>;
type Policy = z.infer<typeof AgentAutonomyPolicy>;
type Decision = z.infer<typeof AutonomyDecision>;
type CliPreset = z.infer<typeof CliRunnerPreset>;

export function AutonomyPolicyEditor({
  agentId,
  expectedVersion,
  initialPolicy,
  actions,
  changed,
}: {
  agentId: string;
  expectedVersion: number;
  initialPolicy: Policy;
  actions: ActionClient;
  changed: () => void;
}) {
  const mutation = useMutation(actions);
  const [read, setRead] = useState<Decision>(initialPolicy.read);
  const [internalWrite, setInternalWrite] = useState<Decision>(
    initialPolicy.internal_write,
  );
  const [externalEffect, setExternalEffect] = useState<Decision>(
    initialPolicy.external_effect,
  );
  const [admin, setAdmin] = useState<Decision>(initialPolicy.admin);
  const [overridesText, setOverridesText] = useState(() =>
    Object.entries(initialPolicy.actionOverrides)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n"),
  );
  const [validationError, setValidationError] = useState("");

  return (
    <form
      aria-labelledby="agent-policy-title"
      onSubmit={(event) => {
        event.preventDefault();
        const overrides: Record<string, Decision> = {};
        for (const rawLine of overridesText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const eqIdx = line.indexOf("=");
          if (eqIdx <= 0) {
            setValidationError(
              "Action overrides must be `action.name=auto|approve|deny` one per line.",
            );
            return;
          }
          const act = line.slice(0, eqIdx).trim();
          const dec = AutonomyDecision.safeParse(line.slice(eqIdx + 1).trim());
          if (!act || !dec.success) {
            setValidationError(`Invalid action override line: ${line}`);
            return;
          }
          overrides[act] = dec.data;
        }
        setValidationError("");
        void mutation.execute(
          "workspace.agent.setPolicy",
          {
            agentId,
            expectedVersion,
            autonomyPolicy: {
              read,
              internal_write: internalWrite,
              external_effect: externalEffect,
              admin,
              actionOverrides: overrides,
            },
          },
          changed,
        );
      }}
    >
      <h3 id="agent-policy-title">Autonomy policy</h3>
      <p className="agents-muted">
        Control whether each action risk tier executes automatically, pauses in
        the Approvals Inbox, or is denied.
      </p>
      <fieldset disabled={mutation.busy}>
        <div className="agents-grid">
          <label>
            Read tier
            <select
              value={read}
              onChange={(e) => setRead(e.target.value as Decision)}
            >
              <option value="auto">Auto</option>
              <option value="approve">Approve</option>
              <option value="deny">Deny</option>
            </select>
          </label>
          <label>
            Internal write tier
            <select
              value={internalWrite}
              onChange={(e) => setInternalWrite(e.target.value as Decision)}
            >
              <option value="auto">Auto</option>
              <option value="approve">Approve</option>
              <option value="deny">Deny</option>
            </select>
          </label>
          <label>
            External effect tier
            <select
              value={externalEffect}
              onChange={(e) => setExternalEffect(e.target.value as Decision)}
            >
              <option value="auto">Auto</option>
              <option value="approve">Approve</option>
              <option value="deny">Deny</option>
            </select>
          </label>
          <label>
            Admin tier
            <select
              value={admin}
              onChange={(e) => setAdmin(e.target.value as Decision)}
            >
              <option value="auto">Auto</option>
              <option value="approve">Approve</option>
              <option value="deny">Deny</option>
            </select>
          </label>
        </div>
        <label>
          Per-action overrides (optional, one `action=auto|approve|deny` per line)
          <textarea
            rows={2}
            value={overridesText}
            onChange={(e) => setOverridesText(e.target.value)}
            placeholder="inbox.reply.approve=approve"
          />
        </label>
        {(validationError || mutation.error) && (
          <p role="alert" className="agents-error">
            {validationError || mutation.error}
          </p>
        )}
        <div className="agents-actions">
          <button type="submit">Save autonomy policy</button>
        </div>
      </fieldset>
    </form>
  );
}

export function AgentProfileEditor({
  agentId,
  actions,
  changed,
}: {
  agentId: string;
  actions: ActionClient;
  changed: () => void;
}) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);

  const [runnerKind, setRunnerKind] = useState<"builtin" | "webhook" | "cli">("builtin");
  const [connectionId, setConnectionId] = useState("");
  const [model, setModel] = useState("");
  const [allowWebFetch, setAllowWebFetch] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");
  const [webhookSecret, setWebhookSecret] = useState("");
  const [webhookTimeoutMs, setWebhookTimeoutMs] = useState("15000");
  const [cliPreset, setCliPreset] = useState<CliPreset>("claude");
  const [cliWorkingDir, setCliWorkingDir] = useState("");
  const [cliTimeoutMs, setCliTimeoutMs] = useState("120000");
  const [systemInstructions, setSystemInstructions] = useState("");
  const [memoryScopes, setMemoryScopes] = useState("workspace");
  const [permissionsText, setPermissionsText] = useState("");
  const [allowedActionsText, setAllowedActionsText] = useState("");
  const [eventPatterns, setEventPatterns] = useState("");
  const [heartbeatEnabled, setHeartbeatEnabled] = useState(false);
  const [heartbeatInterval, setHeartbeatInterval] = useState("60");
  const [heartbeatPrompt, setHeartbeatPrompt] = useState("");
  const [mentionEnabled, setMentionEnabled] = useState(true);
  const [monthlyCap, setMonthlyCap] = useState("");
  const [maxConcurrentRuns, setMaxConcurrentRuns] = useState("2");
  const [maxRunsPerHour, setMaxRunsPerHour] = useState("30");
  const [maxActionsPerRun, setMaxActionsPerRun] = useState("25");
  const [maxActionsPerHour, setMaxActionsPerHour] = useState("200");

  const saveMutation = useMutation(actions);
  const pauseMutation = useMutation(actions);

  useEffect(() => {
    if (!actions.permissions.includes("agents:manage")) {
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    void Promise.all([
      actions.execute("agents.profile.get", { agentId }),
      actions.execute("agents.operations.get", {}),
    ])
      .then(([rawProfile, rawOps]) => {
        if (!active) return;
        const p = AgentProfile.nullable().parse(rawProfile);
        const ops = AgentOperations.parse(rawOps);
        setConnections(ops.connections.filter((c) => c.status !== "revoked"));
        setProfile(p);
        if (p) {
          setRunnerKind(p.runnerKind);
          setConnectionId(p.connectionId ?? "");
          setModel(p.model ?? "");
          setAllowWebFetch(p.allowWebFetch);
          setWebhookUrl(p.webhookConfig?.url ?? "");
          setWebhookTimeoutMs(String(p.webhookConfig?.timeoutMs ?? 15000));
          setCliPreset(p.cliConfig?.preset ?? "claude");
          setCliWorkingDir(p.cliConfig?.workingDir ?? "");
          setCliTimeoutMs(String(p.cliConfig?.timeoutMs ?? 120000));
          setSystemInstructions(p.systemInstructions);
          setMemoryScopes(p.memoryScopes.join(", "));
          setPermissionsText(p.permissions.join(", "));
          setAllowedActionsText(p.allowedActions ? p.allowedActions.join(", ") : "");
          setEventPatterns(
            p.triggers
              .filter(
                (t): t is Extract<z.infer<typeof AgentTriggerRule>, { kind: "event" }> =>
                  t.kind === "event" && t.enabled,
              )
              .map((t) => t.pattern)
              .join(", "),
          );
          const hb = p.triggers.find(
            (t): t is Extract<z.infer<typeof AgentTriggerRule>, { kind: "heartbeat" }> =>
              t.kind === "heartbeat",
          );
          setHeartbeatEnabled(Boolean(hb?.enabled));
          setHeartbeatInterval(String(hb?.intervalMinutes ?? 60));
          setHeartbeatPrompt(hb?.prompt ?? "");
          setMentionEnabled(
            p.triggers.some((t) => t.kind === "mention" && t.enabled),
          );
          setMonthlyCap(
            p.monthlyMicroUsdCap !== null ? String(p.monthlyMicroUsdCap) : "",
          );
          setMaxConcurrentRuns(String(p.maxConcurrentRuns));
          setMaxRunsPerHour(String(p.maxRunsPerHour));
          setMaxActionsPerRun(String(p.maxActionsPerRun));
          setMaxActionsPerHour(String(p.maxActionsPerHour));
        }
        setLoadError("");
      })
      .catch((err) => {
        if (active) setLoadError(errorText(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [actions, agentId, refresh]);

  if (!actions.permissions.includes("agents:manage")) return null;

  const selectedConn = connections.find((c) => c.id === connectionId);

  return (
    <section aria-labelledby="agent-runtime-profile-title">
      <h3 id="agent-runtime-profile-title">Runner, triggers, and budgets</h3>
      {loading && <p role="status">Loading runtime profile…</p>}
      {loadError && (
        <p role="alert" className="agents-error">
          {loadError}
        </p>
      )}
      {profile?.pausedAt && (
        <div className="agents-notice" role="status">
          <strong>Agent paused:</strong> {profile.pausedReason ?? "Paused"}
          <div className="agents-actions">
            <button
              type="button"
              disabled={pauseMutation.busy}
              onClick={() =>
                void pauseMutation.execute(
                  "agents.agent.resume",
                  { agentId },
                  () => {
                    setRefresh((v) => v + 1);
                    changed();
                  },
                )
              }
            >
              Resume agent
            </button>
          </div>
        </div>
      )}
      {!loading && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const triggers: z.infer<typeof AgentTriggerRule>[] = [
              ...eventPatterns
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
                .map((pattern) => ({
                  kind: "event" as const,
                  pattern,
                  enabled: true,
                })),
              ...(heartbeatEnabled
                ? [
                    {
                      kind: "heartbeat" as const,
                      intervalMinutes: Number(heartbeatInterval) || 60,
                      prompt: heartbeatPrompt,
                      enabled: true,
                    },
                  ]
                : []),
              { kind: "mention" as const, enabled: mentionEnabled },
            ];
            const permissions = permissionsText
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            const allowedActions = allowedActionsText
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            const scopes = memoryScopes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);

            void saveMutation.execute(
              "agents.profile.save",
              {
                agentId,
                expectedVersion: profile?.version ?? null,
                runnerKind,
                connectionId:
                  runnerKind === "builtin" && connectionId
                    ? connectionId
                    : null,
                model: runnerKind === "builtin" && model ? model : null,
                allowWebFetch,
                webhookConfig:
                  runnerKind === "webhook" && webhookUrl.trim()
                    ? {
                        url: webhookUrl.trim(),
                        ...(webhookSecret.trim()
                          ? { secret: webhookSecret.trim() }
                          : {}),
                        timeoutMs: Number(webhookTimeoutMs) || 15000,
                      }
                    : null,
                cliConfig:
                  runnerKind === "cli"
                    ? {
                        preset: cliPreset,
                        workingDir: cliWorkingDir.trim() || null,
                        timeoutMs: Number(cliTimeoutMs) || 120000,
                      }
                    : null,
                systemInstructions,
                triggers,
                memoryScopes: scopes.length ? scopes : ["workspace"],
                permissions,
                allowedActions: allowedActions.length ? allowedActions : null,
                monthlyMicroUsdCap: monthlyCap.trim()
                  ? Number(monthlyCap)
                  : null,
                maxConcurrentRuns: Number(maxConcurrentRuns) || 2,
                maxRunsPerHour: Number(maxRunsPerHour) || 30,
                maxActionsPerRun: Number(maxActionsPerRun) || 25,
                maxActionsPerHour: Number(maxActionsPerHour) || 200,
              },
              () => {
                setWebhookSecret("");
                setRefresh((v) => v + 1);
                changed();
              },
            );
          }}
        >
          <fieldset disabled={saveMutation.busy}>
            <div className="agents-grid">
              <label>
                Runner adapter
                <select
                  value={runnerKind}
                  onChange={(e) =>
                    setRunnerKind(e.target.value as "builtin" | "webhook" | "cli")
                  }
                >
                  <option value="builtin">Builtin Workspace Runner</option>
                  <option value="webhook">Webhook / MCP Runner</option>
                  <option value="cli">CLI Subprocess Runner</option>
                </select>
              </label>
              <label>
                Memory scopes (comma-separated)
                <input
                  value={memoryScopes}
                  onChange={(e) => setMemoryScopes(e.target.value)}
                  placeholder="workspace, customer, project"
                />
              </label>
            </div>
            {runnerKind === "builtin" && (
              <div className="agents-inset-form">
                <div className="agents-grid">
                  <label>
                    Provider connection
                    <select
                      value={connectionId}
                      onChange={(e) => {
                        const nextId = e.target.value;
                        setConnectionId(nextId);
                        const conn = connections.find((c) => c.id === nextId);
                        if (conn?.models[0]) setModel(conn.models[0].id);
                      }}
                    >
                      <option value="">Choose a connection</option>
                      {connections.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.provider})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Model
                    {selectedConn ? (
                      <select
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                      >
                        <option value="">Choose a model</option>
                        {selectedConn.models.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <input
                        value={model}
                        onChange={(e) => setModel(e.target.value)}
                        placeholder="claude-sonnet-4-6"
                      />
                    )}
                  </label>
                </div>
                <label className="agents-checkbox">
                  <input
                    type="checkbox"
                    checked={allowWebFetch}
                    onChange={(e) => setAllowWebFetch(e.target.checked)}
                  />
                  Enable SSRF-protected `web_fetch` tool
                </label>
              </div>
            )}
            {runnerKind === "webhook" && (
              <div className="agents-inset-form">
                <div className="agents-grid">
                  <label>
                    Webhook wakeup URL
                    <input
                      type="url"
                      required
                      value={webhookUrl}
                      onChange={(e) => setWebhookUrl(e.target.value)}
                      placeholder="https://runner.example.com/wakeup"
                    />
                  </label>
                  <label>
                    Webhook signing secret (optional)
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={webhookSecret}
                      onChange={(e) => setWebhookSecret(e.target.value)}
                      placeholder={
                        profile?.webhookConfig?.hasSecret
                          ? "Leave blank to keep existing secret"
                          : "Minimum 8 characters"
                      }
                    />
                  </label>
                </div>
                <label>
                  Webhook timeout (ms)
                  <input
                    type="number"
                    min="1000"
                    max="120000"
                    value={webhookTimeoutMs}
                    onChange={(e) => setWebhookTimeoutMs(e.target.value)}
                  />
                </label>
              </div>
            )}
            {runnerKind === "cli" && (
              <div className="agents-inset-form">
                <div className="agents-grid">
                  <label>
                    CLI preset
                    <select
                      value={cliPreset}
                      onChange={(e) =>
                        setCliPreset(e.target.value as CliPreset)
                      }
                    >
                      <option value="claude">Claude Code (claude)</option>
                      <option value="codex">Codex (codex)</option>
                      <option value="openclaw">OpenClaw (openclaw)</option>
                    </select>
                  </label>
                  <label>
                    CLI timeout (ms)
                    <input
                      type="number"
                      min="1000"
                      max="600000"
                      value={cliTimeoutMs}
                      onChange={(e) => setCliTimeoutMs(e.target.value)}
                    />
                  </label>
                </div>
                <label>
                  Working directory (optional)
                  <input
                    value={cliWorkingDir}
                    onChange={(e) => setCliWorkingDir(e.target.value)}
                    placeholder="Defaults to isolated temp directory"
                  />
                </label>
              </div>
            )}
            <label>
              System instructions
              <textarea
                rows={3}
                value={systemInstructions}
                onChange={(e) => setSystemInstructions(e.target.value)}
              />
            </label>
            <div className="agents-grid">
              <label>
                Role permissions (comma-separated)
                <input
                  value={permissionsText}
                  onChange={(e) => setPermissionsText(e.target.value)}
                  placeholder="project:read, project:write, memory:read"
                />
              </label>
              <label>
                Allowed actions (optional, comma-separated)
                <input
                  value={allowedActionsText}
                  onChange={(e) => setAllowedActionsText(e.target.value)}
                  placeholder="Leave blank for all permitted actions"
                />
              </label>
            </div>
            <label>
              Event trigger patterns (comma-separated, supports `*` and `prefix.*`)
              <input
                value={eventPatterns}
                onChange={(e) => setEventPatterns(e.target.value)}
                placeholder="crm.deal.won, support.*"
              />
            </label>
            <div className="agents-grid">
              <label className="agents-checkbox">
                <input
                  type="checkbox"
                  checked={heartbeatEnabled}
                  onChange={(e) => setHeartbeatEnabled(e.target.checked)}
                />
                Enable scheduled heartbeat
              </label>
              <label className="agents-checkbox">
                <input
                  type="checkbox"
                  checked={mentionEnabled}
                  onChange={(e) => setMentionEnabled(e.target.checked)}
                />
                Respond to `@mention` triggers
              </label>
            </div>
            {heartbeatEnabled && (
              <div className="agents-grid">
                <label>
                  Heartbeat interval (minutes)
                  <input
                    type="number"
                    min="1"
                    max="10080"
                    value={heartbeatInterval}
                    onChange={(e) => setHeartbeatInterval(e.target.value)}
                  />
                </label>
                <label>
                  Heartbeat prompt
                  <input
                    value={heartbeatPrompt}
                    onChange={(e) => setHeartbeatPrompt(e.target.value)}
                  />
                </label>
              </div>
            )}
            <div className="agents-grid">
              <label>
                Monthly agent USD cap (microUSD, optional)
                <input
                  type="number"
                  min="0"
                  value={monthlyCap}
                  onChange={(e) => setMonthlyCap(e.target.value)}
                  placeholder="Unlimited"
                />
              </label>
              <label>
                Max concurrent runs
                <input
                  type="number"
                  min="1"
                  max="20"
                  value={maxConcurrentRuns}
                  onChange={(e) => setMaxConcurrentRuns(e.target.value)}
                />
              </label>
              <label>
                Max runs per hour
                <input
                  type="number"
                  min="1"
                  max="1000"
                  value={maxRunsPerHour}
                  onChange={(e) => setMaxRunsPerHour(e.target.value)}
                />
              </label>
              <label>
                Max actions per run
                <input
                  type="number"
                  min="1"
                  max="500"
                  value={maxActionsPerRun}
                  onChange={(e) => setMaxActionsPerRun(e.target.value)}
                />
              </label>
              <label>
                Max actions per hour
                <input
                  type="number"
                  min="1"
                  max="10000"
                  value={maxActionsPerHour}
                  onChange={(e) => setMaxActionsPerHour(e.target.value)}
                />
              </label>
            </div>
            {(saveMutation.error || pauseMutation.error) && (
              <p role="alert" className="agents-error">
                {saveMutation.error || pauseMutation.error}
              </p>
            )}
            <div className="agents-actions">
              <button className="primary" type="submit">
                Save runtime profile
              </button>
              {profile && !profile.pausedAt && (
                <button
                  type="button"
                  disabled={pauseMutation.busy}
                  onClick={() =>
                    void pauseMutation.execute(
                      "agents.agent.pause",
                      { agentId, reason: "Paused by owner" },
                      () => {
                        setRefresh((v) => v + 1);
                        changed();
                      },
                    )
                  }
                >
                  Pause agent
                </button>
              )}
            </div>
          </fieldset>
        </form>
      )}
    </section>
  );
}
