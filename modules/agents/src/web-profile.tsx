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
import { errorText, type ActionClient } from "@owneverything/core/web";
import { useMutation } from "./web-actions.ts";
import { providerLabel } from "./web-connections.tsx";
import { microUsd, usdText, type RunnerKind } from "./web-format.ts";
import { RunnerOptions } from "./web-templates.tsx";
import { Owen } from "@owneverything/ui";

type Profile = z.infer<typeof AgentProfile>;
type Connection = z.infer<typeof AgentConnection>;
type Policy = z.infer<typeof AgentAutonomyPolicy>;
type Decision = z.infer<typeof AutonomyDecision>;
type CliPreset = z.infer<typeof CliRunnerPreset>;

function DecisionSelect({
  label,
  value,
  change,
}: {
  label: string;
  value: Decision;
  change: (value: Decision) => void;
}) {
  return (
    <label>
      {label}
      <select
        value={value}
        onChange={(e) => change(e.target.value as Decision)}
      >
        <option value="auto">Run automatically</option>
        <option value="approve">Ask for approval</option>
        <option value="deny">Deny</option>
      </select>
    </label>
  );
}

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
      className="module-section"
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
              "Write each override on its own line as action.name=auto, action.name=approve or action.name=deny.",
            );
            return;
          }
          const act = line.slice(0, eqIdx).trim();
          const dec = AutonomyDecision.safeParse(line.slice(eqIdx + 1).trim());
          if (!act || !dec.success) {
            setValidationError(`This override is not valid: ${line}`);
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
      <div className="module-section-heading">
        <div>
          <h2 id="agent-policy-title">Autonomy policy</h2>
          <p>
            Whether actions of each risk tier run at once, wait in Approvals
            or are refused.
          </p>
        </div>
      </div>
      <fieldset className="record-fields agents-form" disabled={mutation.busy}>
        <div className="record-field-pair">
          <DecisionSelect label="Read tier" value={read} change={setRead} />
          <DecisionSelect
            label="Internal write tier"
            value={internalWrite}
            change={setInternalWrite}
          />
        </div>
        <div className="record-field-pair">
          <DecisionSelect
            label="External effect tier"
            value={externalEffect}
            change={setExternalEffect}
          />
          <DecisionSelect label="Admin tier" value={admin} change={setAdmin} />
        </div>
        <div>
          <label>
            Overrides for single actions
            <textarea
              rows={2}
              className="agents-mono"
              aria-describedby="agent-policy-overrides-help"
              value={overridesText}
              onChange={(e) => setOverridesText(e.target.value)}
              placeholder="inbox.reply.approve=approve"
            />
          </label>
          <p id="agent-policy-overrides-help" className="record-caption">
            Optional. One per line: an action name, an equals sign, then auto,
            approve or deny.
          </p>
        </div>
        {(validationError || mutation.error) && (
          <p role="alert" className="notice danger">
            <span>{validationError || mutation.error}</span>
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
  resumed,
  actions,
  changed,
}: {
  agentId: string;
  /** Changes when the agent is resumed outside this form, which saves a new profile version. */
  resumed: number;
  actions: ActionClient;
  changed: () => void;
}) {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);

  const [runnerKind, setRunnerKind] = useState<RunnerKind>("builtin");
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
            p.monthlyMicroUsdCap !== null ? usdText(p.monthlyMicroUsdCap) : "",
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
  }, [actions, agentId, refresh, resumed]);

  if (!actions.permissions.includes("agents:manage")) return null;

  const selectedConn = connections.find((c) => c.id === connectionId);

  return (
    <section
      className="module-section"
      aria-labelledby="agent-runtime-profile-title"
    >
      <div className="module-section-heading">
        <div>
          <h2 id="agent-runtime-profile-title">Runner, triggers and limits</h2>
          <p>
            How this agent runs, what starts a run and how much each run may
            do.
          </p>
        </div>
      </div>
      {loading && (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading runner, triggers and limits…
        </p>
      )}
      {loadError && (
        <p role="alert" className="notice danger">
          <span>{loadError}</span>
        </p>
      )}
      {!loading && (
        <form
          className="agents-form"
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
                  ? microUsd(monthlyCap)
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
          <fieldset className="record-fields" disabled={saveMutation.busy}>
            <h3>Runner</h3>
            <label>
              Runner adapter
              <select
                value={runnerKind}
                onChange={(e) => setRunnerKind(e.target.value as RunnerKind)}
              >
                <RunnerOptions />
              </select>
            </label>
            {runnerKind === "builtin" && (
              <>
                <div className="record-field-pair">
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
                          {c.name} ({providerLabel(c.provider)})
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
                        placeholder="Exact model ID"
                      />
                    )}
                  </label>
                </div>
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={allowWebFetch}
                    onChange={(e) => setAllowWebFetch(e.target.checked)}
                  />
                  Allow the web_fetch tool, which refuses private addresses
                </label>
              </>
            )}
            {runnerKind === "webhook" && (
              <>
                <div className="record-field-pair">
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
                    Webhook signing secret
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={webhookSecret}
                      onChange={(e) => setWebhookSecret(e.target.value)}
                      placeholder={
                        profile?.webhookConfig?.hasSecret
                          ? "Leave blank to keep the saved secret"
                          : "Optional, at least 8 characters"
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
              </>
            )}
            {runnerKind === "cli" && (
              <>
                <div className="record-field-pair">
                  <label>
                    CLI preset
                    <select
                      value={cliPreset}
                      onChange={(e) =>
                        setCliPreset(e.target.value as CliPreset)
                      }
                    >
                      <option value="claude">claude</option>
                      <option value="codex">codex</option>
                      <option value="openclaw">openclaw</option>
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
                  Working directory
                  <input
                    value={cliWorkingDir}
                    onChange={(e) => setCliWorkingDir(e.target.value)}
                    placeholder="An isolated temporary directory"
                  />
                </label>
              </>
            )}
            <h3>Instructions and access</h3>
            <label>
              System instructions
              <textarea
                rows={4}
                value={systemInstructions}
                onChange={(e) => setSystemInstructions(e.target.value)}
              />
            </label>
            <label>
              Role permissions
              <textarea
                rows={2}
                className="agents-mono"
                value={permissionsText}
                onChange={(e) => setPermissionsText(e.target.value)}
                placeholder="project:read, project:write, memory:read"
              />
            </label>
            <label>
              Allowed actions
              <textarea
                rows={2}
                className="agents-mono"
                value={allowedActionsText}
                onChange={(e) => setAllowedActionsText(e.target.value)}
                placeholder="Every action the permissions allow"
              />
            </label>
            <div>
              <label>
                Memory scopes
                <input
                  value={memoryScopes}
                  onChange={(e) => setMemoryScopes(e.target.value)}
                  placeholder="workspace, customer, project"
                />
              </label>
              <p className="record-caption">
                Separate permissions, actions and scopes with commas.
              </p>
            </div>
            <h3>Triggers</h3>
            <div>
              <label>
                Event trigger patterns
                <input
                  aria-describedby="agent-event-patterns-help"
                  value={eventPatterns}
                  onChange={(e) => setEventPatterns(e.target.value)}
                  placeholder="crm.deal.won, support.*"
                />
              </label>
              <p id="agent-event-patterns-help" className="record-caption">
                Separate patterns with commas. Use * for every event or a
                prefix such as support.* for one app.
              </p>
            </div>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={mentionEnabled}
                onChange={(e) => setMentionEnabled(e.target.checked)}
              />
              Run when the agent is mentioned
            </label>
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={heartbeatEnabled}
                onChange={(e) => setHeartbeatEnabled(e.target.checked)}
              />
              Run on a schedule
            </label>
            {heartbeatEnabled && (
              <div className="record-field-pair">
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
            <h3>Limits</h3>
            <div className="agents-limits">
              <label>
                Monthly cap (USD)
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={monthlyCap}
                  onChange={(e) => setMonthlyCap(e.target.value)}
                  placeholder="No cap"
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
              <p role="alert" className="notice danger">
                <span>{saveMutation.error || pauseMutation.error}</span>
              </p>
            )}
            <div className="agents-actions">
              <button type="submit">Save runner, triggers and limits</button>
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
