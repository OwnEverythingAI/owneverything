import type {
  OperationState,
  PairedRunSummary,
  ScheduledJobWithWorkspace,
} from "../types.ts";

export interface AutomationsViewProps {
  readonly workspaceName: string;
  readonly automations: readonly ScheduledJobWithWorkspace[];
  readonly runs: readonly PairedRunSummary[];
  readonly subNavIndex: number;
  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly onRefresh: () => void;
  readonly onTrigger: (workspaceId: string, scheduleId: string) => Promise<unknown>;
  readonly onPause: (
    workspaceId: string,
    scheduleId: string,
    expectedVersion: number,
  ) => Promise<unknown>;
  readonly onResume: (
    workspaceId: string,
    scheduleId: string,
    expectedVersion: number,
  ) => Promise<unknown>;
  readonly onOpenThread: (threadId: string, workspaceId: string) => void;
}

function scheduleStatusTone(entry: ScheduledJobWithWorkspace): string {
  const s = entry.schedule;
  if (s.pausedAt || !s.enabled) return "paused";
  if (s.lastOutcome === "failed") return "failed";
  if (s.lastOutcome === "running") return "running";
  return "ok";
}

function runStatusTone(status: string): string {
  if (status === "running" || status === "queued") return "running";
  if (status === "paused_approval") return "paused";
  if (status === "failed" || status === "uncertain" || status === "skipped_offline") {
    return "failed";
  }
  if (status === "completed" || status === "succeeded") return "ok";
  return "";
}

export function AutomationsView({
  workspaceName,
  automations,
  runs,
  subNavIndex,
  operationsByKey,
  onRefresh,
  onTrigger,
  onPause,
  onResume,
  onOpenThread,
}: AutomationsViewProps) {
  const refreshBusy = operationsByKey["refresh:ops"]?.busy ?? false;

  return (
    <section className="main" aria-label="Automations">
      <header className="topbar">
        <h2>
          Automations{" "}
          <span className="crumb">
            / {subNavIndex === 1 ? "Recent runs" : "Schedules"}
          </span>
        </h2>
        <span className="sp" />
        <button
          type="button"
          className="btn"
          disabled={refreshBusy}
          onClick={onRefresh}
        >
          {refreshBusy ? "Refreshing..." : "Refresh"}
        </button>
      </header>
      <div className="page">
        <div className="sub">
          Scheduled work and recent runs for {workspaceName}.
        </div>

        {subNavIndex === 0 ? (
          automations.length === 0 ? (
            <div style={{ color: "var(--muted)", padding: "28px 0", textAlign: "center" }}>
              No scheduled automations found.
            </div>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Schedule</th>
                  <th>Target &amp; Thread</th>
                  <th>Status</th>
                  <th className="r">Actions</th>
                </tr>
              </thead>
              <tbody>
                {automations.map((entry) => {
                  const sched = entry.schedule;
                  const isPaused = Boolean(sched.pausedAt) || !sched.enabled;
                  const triggerOp = operationsByKey[`automation:trigger:${sched.id}`];
                  const pauseOp = operationsByKey[`automation:pause:${sched.id}`];
                  const resumeOp = operationsByKey[`automation:resume:${sched.id}`];
                  const rowBusy =
                    (triggerOp?.busy ?? false) ||
                    (pauseOp?.busy ?? false) ||
                    (resumeOp?.busy ?? false);
                  const rowError =
                    triggerOp?.error ?? pauseOp?.error ?? resumeOp?.error ?? null;
                  const statusLabel = isPaused
                    ? "paused"
                    : sched.lastOutcome
                      ? `enabled · ${sched.lastOutcome}`
                      : "enabled";

                  return (
                    <tr key={`${entry.workspaceId}:${sched.id}`}>
                      <td>
                        <div>{sched.name}</div>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {entry.workspaceName} · {sched.mode}
                        </div>
                        {rowError && (
                          <div
                            className="muted"
                            style={{ color: "var(--danger)", fontSize: 11.5 }}
                          >
                            {rowError}
                          </div>
                        )}
                      </td>
                      <td style={{ color: "var(--muted)" }}>
                        {sched.scheduleKind === "cron"
                          ? `${sched.cronExpression ?? ""} (${sched.timeZone})`
                          : `Once at ${sched.runAt ?? "scheduled"}`}
                      </td>
                      <td style={{ color: "var(--muted)" }}>
                        <div>{sched.executionTarget}</div>
                        <div style={{ fontSize: 11.5 }}>{sched.threadMode} thread</div>
                      </td>
                      <td>
                        <span className={`st ${scheduleStatusTone(entry)}`}>
                          {statusLabel}
                        </span>
                      </td>
                      <td className="r">
                        <div className="row-acts">
                          <button
                            type="button"
                            className="btn small"
                            disabled={rowBusy}
                            onClick={() =>
                              void onTrigger(entry.workspaceId, sched.id)
                            }
                          >
                            {triggerOp?.busy ? "Running..." : "Run now"}
                          </button>
                          {isPaused ? (
                            <button
                              type="button"
                              className="btn small"
                              disabled={rowBusy}
                              onClick={() =>
                                void onResume(
                                  entry.workspaceId,
                                  sched.id,
                                  sched.version,
                                )
                              }
                            >
                              {resumeOp?.busy ? "Resuming..." : "Resume"}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn small"
                              disabled={rowBusy}
                              onClick={() =>
                                void onPause(
                                  entry.workspaceId,
                                  sched.id,
                                  sched.version,
                                )
                              }
                            >
                              {pauseOp?.busy ? "Pausing..." : "Pause"}
                            </button>
                          )}
                          {entry.threadId && (
                            <button
                              type="button"
                              className="btn small"
                              onClick={() =>
                                onOpenThread(
                                  entry.threadId as string,
                                  entry.workspaceId,
                                )
                              }
                            >
                              Open thread
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )
        ) : runs.length === 0 ? (
          <div style={{ color: "var(--muted)", padding: "28px 0", textAlign: "center" }}>
            No recent runs recorded.
          </div>
        ) : (
          <table className="tbl">
            <thead>
              <tr>
                <th>Run</th>
                <th>Workspace</th>
                <th>Target</th>
                <th>Status</th>
                <th className="r">Thread</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <tr key={`${run.workspaceId}:${run.id}`}>
                  <td>
                    <div>{run.title}</div>
                    {run.summary && <div className="muted">{run.summary}</div>}
                    {run.error && (
                      <div className="muted" style={{ color: "var(--danger)" }}>
                        {run.error}
                      </div>
                    )}
                  </td>
                  <td style={{ color: "var(--muted)" }}>{run.workspaceName}</td>
                  <td style={{ color: "var(--muted)" }}>{run.target}</td>
                  <td>
                    <span className={`st ${runStatusTone(run.status)}`}>
                      {run.status}
                    </span>
                  </td>
                  <td className="r">
                    {run.threadId ? (
                      <button
                        type="button"
                        className="btn small"
                        onClick={() =>
                          onOpenThread(run.threadId as string, run.workspaceId)
                        }
                      >
                        Open thread
                      </button>
                    ) : (
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        —
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
