import { Plugs } from "@phosphor-icons/react/Plugs";
import { Pulse } from "@phosphor-icons/react/Pulse";
import { useEffect, useState } from "react";
import { z } from "zod";
import { AgentOperations } from "@owneverything/contracts";
import type {
  ActionClient,
  ConfirmAction,
} from "@owneverything/core/web";
import { errorText } from "./web-actions.ts";
import { ConnectionSummary, ConnectionForm } from "./web-connections.tsx";
import { BudgetForm, ReconcileForm } from "./web-controls.tsx";
import { dateText, money } from "./web-format.ts";
type Operations = z.infer<typeof AgentOperations>;
/** Browser memory only: credentials are never written to browser storage. */
export function AgentOperationsPanel({
  actions,
  confirm,
  onOpenMcp,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
  onOpenMcp?: (() => void) | undefined;
}) {
  const [overview, setOverview] = useState<Operations | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const canManage = actions.permissions.includes("agents:manage");
  const changed = () => setRefresh((value) => value + 1);
  useEffect(() => {
    if (!canManage) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = AgentOperations.parse(
          await actions.execute("agents.operations.get", {}),
        );
        if (active) {
          setOverview(result);
          setError("");
        }
      } catch (cause) {
        if (active) {
          setOverview(null);
          setError(errorText(cause));
        }
      } finally {
        if (active) timer = setTimeout(() => void load(), 5000);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [actions, canManage, refresh]);
  if (!canManage)
    return (
      <section className="agents-card">
        <h2>Workspace operations</h2>
        <p>
          Workspace owners manage provider connections, budgets, and attempt
          reconciliation.
        </p>
      </section>
    );
  return (
    <div className="agents-operations">
      <div className="agents-section-heading">
        <div>
          <h2>Workspace operations</h2>
          <p className="agents-muted">
            Connections, spending controls, and worker activity.
          </p>
        </div>
        <button className="quiet" onClick={changed}>Refresh operations</button>
      </div>
      {onOpenMcp && (
        <div className="agents-mcp-callout">
          <div>
            <strong>Control this workspace from your own AI assistant</strong>
            <p className="agents-muted">
              Generate a scoped MCP config in one click to read and update CRM,
              Projects, and Shared Memory from your coding CLI, IDE, or chat
              app.
            </p>
          </div>
          <button type="button" onClick={onOpenMcp}>
            Open MCP setup
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="agents-error">
          {error} Operations could not be refreshed. Check your current access
          before making changes.
        </p>
      )}
      {!overview && !error && <p role="status">Loading agent operations…</p>}
      {overview && (
        <>
          {!overview.configured && (
            <p className="agents-notice" role="status">
              Credential storage is not configured. Ask your operator to
              configure the agent encryption key before adding connections.
            </p>
          )}
          {overview.totalsCapped && (
            <p className="agents-notice">
              Displayed totals reached the numeric limit. Budget admission
              remains blocked using exact totals.
            </p>
          )}
          <div className="agents-metrics" aria-label="Agent usage overview">
            <Metric
              label={`Estimated spend · ${overview.month}`}
              value={money(overview.spentMicroUsd)}
            />
            <Metric
              label="Held for provider attempts"
              value={money(overview.heldMicroUsd)}
            />
            <Metric
              label="Monthly budget"
              value={
                overview.budget
                  ? money(overview.budget.monthlyMicroUsd)
                  : "Not configured"
              }
            />
            <Metric
              label="Concurrency limit"
              value={
                overview.budget
                  ? String(overview.budget.maxConcurrent)
                  : "Not configured"
              }
            />
          </div>
          <section
            className="agents-card"
            aria-labelledby="agent-connections-title"
          >
            <div className="agents-section-heading">
              <div>
                <h2 id="agent-connections-title">Provider connections</h2>
                <p>
                  Allow specific models and set the estimates used to reserve
                  each attempt’s cost.
                </p>
              </div>
              <button
                className="primary"
                disabled={overview.providers.length === 0}
                onClick={() => setEditing("new")}
              >
                Add provider connection
              </button>
            </div>
            <p className="agents-muted">
              Keys are sent securely to the server for encrypted storage. Saved
              keys are never shown here. A connection becomes usable after the
              worker checks its credentials and allowed models.
            </p>
            {overview.providers.length === 0 && (
              <p>
                No managed provider adapters are available. Ask your operator to
                enable one.
              </p>
            )}
            {editing === "new" && (
              <ConnectionForm
                actions={actions}
                providers={overview.providers}
                configured={overview.configured}
                connection={null}
                done={() => {
                  setEditing(null);
                  changed();
                }}
                cancel={() => setEditing(null)}
              />
            )}
            {overview.connections.length === 0 && editing !== "new" && (
              <div className="agents-empty">
                <Plugs size={20} aria-hidden />
                <h3>No provider connections yet</h3>
                <p>
                  Add a connection, allow your models, and queue validation to
                  begin.
                </p>
              </div>
            )}
            {overview.connections.map((connection) => (
              <article className="agents-connection" key={connection.id}>
                <ConnectionSummary
                  confirm={confirm}
                  connection={connection}
                  actions={actions}
                  changed={changed}
                  edit={() => setEditing(connection.id)}
                />
                {editing === connection.id && (
                  <ConnectionForm
                    key={connection.id}
                    actions={actions}
                    providers={overview.providers}
                    configured={overview.configured}
                    connection={connection}
                    done={() => {
                      setEditing(null);
                      changed();
                    }}
                    cancel={() => setEditing(null)}
                  />
                )}
              </article>
            ))}
          </section>
          <div className="agents-grid agents-operations-grid">
            <BudgetForm
              actions={actions}
              budget={overview.budget}
              changed={changed}
            />
            <section
              className="agents-card"
              aria-labelledby="agent-worker-title"
            >
              <h2 id="agent-worker-title">Worker health</h2>
              {overview.worker ? (
                <>
                  <p
                    className={
                      overview.worker.healthy
                        ? "agents-status"
                        : "agents-notice"
                    }
                  >
                    {overview.worker.healthy
                      ? "Worker active"
                      : "Worker heartbeat stale"}{" "}
                    · Last heartbeat {dateText(overview.worker.lastSeenAt)}
                  </p>
                  <dl className="agents-facts">
                    <dt>Worker</dt>
                    <dd>{overview.worker.workerId}</dd>
                    <dt>Active reservations</dt>
                    <dd>
                      {
                        overview.attempts.filter(
                          (attempt) => attempt.status === "reserved",
                        ).length
                      }
                    </dd>
                    <dt>Uncertain attempts</dt>
                    <dd>
                      {
                        overview.attempts.filter(
                          (attempt) => attempt.status === "uncertain",
                        ).length
                      }
                    </dd>
                  </dl>
                  <p className="agents-muted">
                    A heartbeat records worker activity. It does not guarantee a
                    provider request has finished.
                  </p>
                </>
              ) : (
                <>
                  <p className="agents-notice">No worker heartbeat recorded.</p>
                  <p>
                    The unified embedded worker starts on first request, or run{" "}
                    <code>pnpm worker</code> when embedded mode is disabled.
                    Connection validation and agent runs need a running worker.
                  </p>
                </>
              )}
            </section>
          </div>
          <section
            className="agents-card"
            aria-labelledby="agent-attempts-title"
          >
            <h2 id="agent-attempts-title">Usage and attempt history</h2>
            <p>
              Costs are local estimates based on the rates captured for each
              attempt. Check your provider’s billing records for actual charges.
              Held amounts include requests whose outcome is uncertain.
            </p>
            {overview.attempts.length === 0 ? (
              <div className="empty-state">
                <Pulse size={20} aria-hidden />
                <h3>No provider attempts yet</h3>
                <p>
                  Model calls, token usage, and estimated costs will appear here
                  once an agent runs against a validated connection.
                </p>
              </div>
            ) : (
              <>
                <div className="agents-table-scroll">
                  <table className="agents-table">
                    <caption className="agents-sr-only">
                      Provider attempt history
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Attempt</th>
                        <th scope="col">Provider / model</th>
                        <th scope="col">Status</th>
                        <th scope="col">Tokens in / out</th>
                        <th scope="col">Estimated cost / held</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.attempts.map((attempt) => (
                        <tr key={attempt.id}>
                          <th scope="row">
                            <span className="agents-identifier">
                              {attempt.id}
                            </span>
                            <span className="agents-muted">
                              {dateText(attempt.createdAt)}
                            </span>
                          </th>
                          <td>
                            {attempt.provider}
                            <br />
                            {attempt.model}
                            <br />
                            <span className="agents-muted">
                              Connection version {attempt.connectionVersion}
                            </span>
                          </td>
                          <td>
                            <span
                              className={`agents-badge agents-badge-${attempt.status}`}
                            >
                              {attempt.status}
                            </span>
                            {attempt.outcome && (
                              <p className="agents-muted">{attempt.outcome}</p>
                            )}
                          </td>
                          <td>
                            {attempt.inputTokens ?? "—"} /{" "}
                            {attempt.outputTokens ?? "—"}
                          </td>
                          <td>
                            {attempt.costMicroUsd === null
                              ? "—"
                              : money(attempt.costMicroUsd)}{" "}
                            /{" "}
                            {money(
                              attempt.status === "reserved" ||
                                attempt.status === "uncertain"
                                ? attempt.reservedMicroUsd
                                : 0,
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {overview.attempts
                  .filter((attempt) => attempt.status === "uncertain")
                  .map((attempt) => (
                    <ReconcileForm
                      key={`${attempt.id}:${attempt.version}`}
                      actions={actions}
                      attempt={attempt}
                      changed={changed}
                    />
                  ))}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="agents-metric">
      <p>{label}</p>
      <strong>{value}</strong>
    </div>
  );
}
