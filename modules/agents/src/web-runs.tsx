import { Robot } from "@phosphor-icons/react/Robot";
import { useEffect, useState } from "react";
import { z } from "zod";
import { AgentRun } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { errorText, useMutation } from "./web-actions.ts";
import { dateText, money } from "./web-format.ts";

type Run = z.infer<typeof AgentRun>;

export function ManualRunComposer({
  agentId,
  actions,
  triggered,
}: {
  agentId: string;
  actions: ActionClient;
  triggered: () => void;
}) {
  const [promptContext, setPromptContext] = useState("");
  const [triggerKind, setTriggerKind] = useState<"manual" | "mention">("manual");
  const mutation = useMutation(actions);

  if (!actions.permissions.includes("agents:manage")) return null;

  return (
    <form
      aria-labelledby="manual-run-title"
      onSubmit={(event) => {
        event.preventDefault();
        void mutation.execute(
          "agents.run.trigger",
          {
            agentId,
            triggerKind,
            promptContext,
          },
          () => {
            setPromptContext("");
            triggered();
          },
        );
      }}
    >
      <h3 id="manual-run-title">Run agent / @mention prompt</h3>
      <fieldset disabled={mutation.busy}>
        <label>
          Invocation mode
          <select
            value={triggerKind}
            onChange={(e) =>
              setTriggerKind(e.target.value as "manual" | "mention")
            }
          >
            <option value="manual">Manual prompt</option>
            <option value="mention">@mention invocation</option>
          </select>
        </label>
        <label>
          Prompt context
          <textarea
            required
            rows={2}
            value={promptContext}
            onChange={(e) => setPromptContext(e.target.value)}
            placeholder="Describe the task or @mention instruction for this agent..."
          />
        </label>
        {mutation.error && (
          <p role="alert" className="agents-error">
            {mutation.error}
          </p>
        )}
        <div className="agents-actions">
          <button className="primary" type="submit">
            Run agent
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function AgentRunsPanel({
  actions,
  agentId,
  refreshToken = 0,
}: {
  actions: ActionClient;
  agentId?: string;
  refreshToken?: number;
}) {
  const [runs, setRuns] = useState<Run[]>([]);
  const [error, setError] = useState("");
  const [localRefresh, setLocalRefresh] = useState(0);
  const cancelMutation = useMutation(actions);

  useEffect(() => {
    if (!actions.permissions.includes("agents:manage")) return;
    let active = true;
    void actions
      .execute("agents.run.list", {
        ...(agentId ? { agentId } : {}),
        limit: 50,
      })
      .then((res) => {
        if (active) {
          setRuns(z.array(AgentRun).parse(res));
          setError("");
        }
      })
      .catch((err) => {
        if (active) setError(errorText(err));
      });
    return () => {
      active = false;
    };
  }, [actions, agentId, refreshToken, localRefresh]);

  if (!actions.permissions.includes("agents:manage")) {
    return (
      <section className="agents-card">
        <h2>Agent runs</h2>
        <p>Workspace owners manage and inspect agent runs.</p>
      </section>
    );
  }

  return (
    <section className="agents-card" aria-labelledby="agent-runs-history-title">
      <div className="agents-section-heading">
        <div>
          <h2 id="agent-runs-history-title">Agent run history</h2>
          <p className="agents-muted">
            Execution status, pending approval links, action counts, and token
            usage across builtin, webhook, and CLI runners.
          </p>
        </div>
        <button
          className="quiet"
          type="button"
          onClick={() => setLocalRefresh((v) => v + 1)}
        >
          Refresh runs
        </button>
      </div>
      {error && (
        <p role="alert" className="agents-error">
          {error}
        </p>
      )}
      {runs.length === 0 ? (
        <div className="empty-state">
          <Robot size={20} aria-hidden />
          <h3>No agent runs recorded yet</h3>
          <p>
            Triggered runs, token usage, summaries, and pending approvals will
            appear here as agents execute work.
          </p>
        </div>
      ) : (
        <div className="agents-table-scroll">
          <table className="agents-table">
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Agent / Trigger</th>
                <th scope="col">Status</th>
                <th scope="col">Actions</th>
                <th scope="col">Usage</th>
                <th scope="col">Output</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={run.id}>
                  <td>
                    <span className="agents-identifier">{run.id}</span>
                    <div className="agents-muted">{dateText(run.createdAt)}</div>
                  </td>
                  <td>
                    <strong>{run.agentId}</strong>
                    <div className="agents-muted">
                      {run.runnerKind} · {run.triggerKind}
                      {run.triggerRef ? ` (${run.triggerRef})` : ""}
                    </div>
                  </td>
                  <td>
                    <span className={`agents-badge agents-badge-${run.status}`}>
                      {run.status}
                    </span>
                    {(run.status === "queued" || run.status === "running") && (
                      <div className="agents-actions">
                        <button
                          type="button"
                          disabled={cancelMutation.busy}
                          onClick={() =>
                            void cancelMutation.execute(
                              "agents.run.cancel",
                              { runId: run.id },
                              () => setLocalRefresh((v) => v + 1),
                            )
                          }
                        >
                          Cancel run
                        </button>
                      </div>
                    )}
                  </td>
                  <td>
                    {run.actionCount} / {run.maxActions}
                  </td>
                  <td>
                    {run.inputTokens ?? "—"} in / {run.outputTokens ?? "—"} out
                    <div className="agents-muted">
                      {run.costMicroUsd !== null ? money(run.costMicroUsd) : "—"}
                      {run.usageSelfReported ? " (self-reported)" : ""}
                    </div>
                  </td>
                  <td>
                    {run.summary && <p>{run.summary}</p>}
                    {run.errorMessage && (
                      <p className="agents-error">{run.errorMessage}</p>
                    )}
                    {run.pendingApprovalIds.length > 0 && (
                      <p>
                        <a href="/approvals">
                          Review {run.pendingApprovalIds.length} pending
                          approval(s)
                        </a>
                      </p>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
