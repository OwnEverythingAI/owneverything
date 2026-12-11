import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AgentRun } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { listAgents, useMutation } from "./web-actions.ts";
import { RUNNER_LABEL, count, money, plural } from "./web-format.ts";
import { Moment } from "./web-parts.tsx";
import { Owen } from "@owneverything/ui";

type Run = z.infer<typeof AgentRun>;
type Dialog = NonNullable<ModulePageProps["Dialog"]>;

/** `agents.run.list` returns at most this many runs, newest first. */
const RUN_LIMIT = 50;

const STATUS: Record<Run["status"], [label: string, tone: string]> = {
  queued: ["Queued", " accent"],
  running: ["Running", " accent"],
  completed: ["Completed", " success"],
  failed: ["Failed", " danger"],
  cancelled: ["Cancelled", ""],
  uncertain: ["Uncertain", " warn"],
  paused: ["Paused", " warn"],
};
function RunStatus({ status }: { status: Run["status"] }) {
  const [label, tone] = STATUS[status];
  return <span className={`badge${tone}`}>{label}</span>;
}

/** What started the run: the event type for an event, otherwise the kind. */
function triggerText(run: Run): string {
  if (run.triggerKind === "manual") return "Manual prompt";
  if (run.triggerKind === "mention") return "Mention";
  if (run.triggerKind === "heartbeat") return "Heartbeat";
  return run.triggerRef?.split(":")[0] || "Event";
}

function useRuns(
  actions: ActionClient,
  agentId: string | undefined,
  refreshToken: number,
) {
  const [runs, setRuns] = useState<Run[] | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(false);
  const allowed = actions.permissions.includes("agents:manage");
  useEffect(() => {
    if (!allowed) return;
    let active = true;
    setLoading(true);
    void actions
      .execute("agents.run.list", {
        ...(agentId ? { agentId } : {}),
        limit: RUN_LIMIT,
      })
      .then((res) => {
        if (active) {
          setRuns(z.array(AgentRun).parse(res));
          setError("");
        }
      })
      .catch((err) => {
        if (active) setError(errorText(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [actions, allowed, agentId, refreshToken, refresh]);
  return {
    runs,
    error,
    loading,
    reload: () => setRefresh((value) => value + 1),
  };
}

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
      className="module-section"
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
      <div className="module-section-heading">
        <div>
          <h2 id="manual-run-title">Run this agent</h2>
          <p>
            Queue one run with your prompt, as a manual request or as a
            mention.
          </p>
        </div>
      </div>
      <fieldset className="record-fields agents-form" disabled={mutation.busy}>
        <label>
          Trigger
          <select
            value={triggerKind}
            onChange={(e) =>
              setTriggerKind(e.target.value as "manual" | "mention")
            }
          >
            <option value="manual">Manual prompt</option>
            <option value="mention">Mention</option>
          </select>
        </label>
        <label>
          Prompt
          <textarea
            required
            rows={3}
            value={promptContext}
            onChange={(e) => setPromptContext(e.target.value)}
            placeholder="Describe the task for this agent"
          />
        </label>
        {mutation.error && (
          <p role="alert" className="notice danger">
            <span>{mutation.error}</span>
          </p>
        )}
        <div className="agents-actions">
          <button type="submit">
            {mutation.busy ? "Queueing run…" : "Run agent"}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

/** One agent's runs, as a section of its page. */
export function AgentRunHistory({
  actions,
  Dialog,
  agentId,
  refreshToken,
}: {
  actions: ActionClient;
  Dialog: Dialog;
  agentId: string;
  refreshToken: number;
}) {
  const { runs, error, reload } = useRuns(actions, agentId, refreshToken);
  if (!actions.permissions.includes("agents:manage")) return null;
  return (
    <section className="module-section" aria-labelledby="agent-run-history-title">
      <div className="module-section-heading">
        <div>
          <h2 id="agent-run-history-title">Runs</h2>
          <p>The most recent runs of this agent. Open one for its result.</p>
        </div>
        <button type="button" className="quiet" onClick={reload}>
          Refresh runs
        </button>
      </div>
      {error && (
        <p role="alert" className="notice danger">
          <span>{error}</span>
        </p>
      )}
      {runs === null && !error && (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading runs…
        </p>
      )}
      {runs?.length === 0 && (
        <p className="module-empty">This agent has not run yet.</p>
      )}
      {runs && runs.length > 0 && (
        <RunsTable
          runs={runs}
          actions={actions}
          Dialog={Dialog}
          reload={reload}
        />
      )}
    </section>
  );
}

/** Every agent's runs: history and triage. */
export function AgentRunsView({
  actions,
  Dialog,
}: {
  actions: ActionClient;
  Dialog: Dialog;
}) {
  const { runs, error, loading, reload } = useRuns(actions, undefined, 0);
  // A run carries the agent's ID only. Members who manage agents see its name too.
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  const listable = actions.permissions.includes("agent:manage");
  useEffect(() => {
    if (!listable) return;
    let active = true;
    void listAgents(actions)
      .then((rows) => {
        if (active)
          setNames(new Map(rows.map((row) => [row.agentId, row.name])));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [actions, listable]);
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="agents-title">Agent runs</h1>
          {runs && runs.length > 0 && (
            <span className="count">
              {runs.length < RUN_LIMIT ? runs.length : `${RUN_LIMIT}+`}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) reload();
            }}
          >
            Refresh
          </button>
        </div>
      </header>
      <div className="view-body">
        {error && (
          <p role="alert" className="notice danger">
            <span>{error}</span>
          </p>
        )}
        {runs === null && !error && (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading runs…
          </p>
        )}
        {runs?.length === 0 && (
          <div className="empty-state">
            <ClockCounterClockwise size={20} aria-hidden="true" />
            <h2>No agent runs yet</h2>
            <p>
              A run appears here when an event, a schedule, a mention or a
              manual prompt starts a registered agent.
            </p>
          </div>
        )}
        {runs && runs.length > 0 && (
          <RunsTable
            runs={runs}
            names={names}
            actions={actions}
            Dialog={Dialog}
            reload={reload}
          />
        )}
      </div>
      {runs && runs.length > 0 && (
        <div className="view-footer">
          {runs.length < RUN_LIMIT
            ? plural(runs.length, "run")
            : `Showing the ${RUN_LIMIT} most recent runs`}
        </div>
      )}
    </>
  );
}

function RunsTable({
  runs,
  names,
  actions,
  Dialog,
  reload,
}: {
  runs: Run[];
  /** Agent names by ID, where the table spans agents; omitted on one agent's page. */
  names?: ReadonlyMap<string, string>;
  actions: ActionClient;
  Dialog: Dialog;
  reload: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [openedId, setOpenedId] = useState("");
  // The panel follows the run as a refresh changes it.
  const opened = runs.find((run) => run.id === openedId);
  return (
    <>
      <div className="table-scroll">
        <table className="list-table">
          <thead>
            <tr>
              <th scope="col">Trigger</th>
              {names && (
                <th scope="col" className="col-secondary">
                  Agent
                </th>
              )}
              <th scope="col" className="col-optional">
                Runner
              </th>
              <th scope="col">Status</th>
              <th scope="col" className="numeric col-optional">
                Actions
              </th>
              <th scope="col" className="numeric col-optional">
                Tokens in
              </th>
              <th scope="col" className="numeric col-optional">
                Tokens out
              </th>
              <th scope="col" className="numeric col-optional">
                Cost
              </th>
              <th scope="col">Created</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr key={run.id}>
                <td>
                  <button
                    type="button"
                    className="record-link"
                    onClick={() => {
                      setOpenedId(run.id);
                      dialog.current?.showModal();
                    }}
                  >
                    <span>{triggerText(run)}</span>
                  </button>
                </td>
                {names && (
                  <td className="col-secondary">
                    {names.has(run.agentId) ? (
                      <>
                        {names.get(run.agentId)}{" "}
                        <span className="agents-id agents-after-name">
                          {run.agentId}
                        </span>
                      </>
                    ) : (
                      <span className="agents-id">{run.agentId}</span>
                    )}
                  </td>
                )}
                <td className="col-optional">
                  {RUNNER_LABEL[run.runnerKind]}
                </td>
                <td>
                  <RunStatus status={run.status} />
                  {run.pendingApprovalIds.length > 0 && (
                    <>
                      {" "}
                      <span className="badge warn">
                        {run.pendingApprovalIds.length} awaiting approval
                      </span>
                    </>
                  )}
                </td>
                <td className="numeric col-optional">
                  {count(run.actionCount)} / {count(run.maxActions)}
                </td>
                <td className="numeric col-optional">
                  {count(run.inputTokens)}
                </td>
                <td className="numeric col-optional">
                  {count(run.outputTokens)}
                </td>
                <td className="numeric col-optional">
                  {run.costMicroUsd === null ? "—" : money(run.costMicroUsd)}
                </td>
                <td>
                  <Moment value={run.createdAt} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Dialog
        ref={dialog}
        aria-labelledby="agent-run-title"
        onClose={() => setOpenedId("")}
      >
        {opened && (
          <RunPanel
            key={opened.id}
            titleId="agent-run-title"
            run={opened}
            agentName={names?.get(opened.agentId)}
            actions={actions}
            reload={reload}
          />
        )}
      </Dialog>
    </>
  );
}

/** One run in the side panel: what started it, what it used and how it ended. */
function RunPanel({
  titleId,
  run,
  agentName,
  actions,
  reload,
}: {
  titleId: string;
  run: Run;
  /** Known where the table spans agents and the member may list them. */
  agentName: string | undefined;
  actions: ActionClient;
  reload: () => void;
}) {
  const cancel = useMutation(actions);
  const pending = run.pendingApprovalIds.length;
  return (
    <>
      <header>
        <h2 id={titleId}>
          {agentName ? `${agentName} · ${triggerText(run)}` : triggerText(run)}
        </h2>
        <RunStatus status={run.status} />
      </header>
      <div className="agents-stack">
        {pending > 0 && (
          <p className="notice warn">
            <span>
              {pending === 1
                ? "1 action is waiting for approval."
                : `${pending} actions are waiting for approval.`}
            </span>
            <a className="button-link" href="/approvals">
              Open Approvals
            </a>
          </p>
        )}
        {run.errorMessage && (
          <p className="notice danger">
            <span>{run.errorMessage}</span>
          </p>
        )}
        <dl className="record-properties">
          <dt>Agent</dt>
          <dd className="agents-id">{run.agentId}</dd>
          <dt>Runner</dt>
          <dd>{RUNNER_LABEL[run.runnerKind]}</dd>
          {run.triggerRef && (
            <>
              <dt>Trigger</dt>
              <dd className="agents-id">{run.triggerRef}</dd>
            </>
          )}
          <dt>Created</dt>
          <dd>
            <Moment value={run.createdAt} />
          </dd>
          <dt>Started</dt>
          <dd>{run.startedAt ? <Moment value={run.startedAt} /> : "Not yet"}</dd>
          <dt>Finished</dt>
          <dd>
            {run.finishedAt ? <Moment value={run.finishedAt} /> : "Not yet"}
          </dd>
          <dt>Attempt</dt>
          <dd className="agents-figure">{run.attempt}</dd>
          <dt>Actions</dt>
          <dd className="agents-figure">
            {count(run.actionCount)} of {count(run.maxActions)} allowed
          </dd>
          <dt>Tokens</dt>
          <dd className="agents-figure">
            {run.inputTokens === null && run.outputTokens === null
              ? "Not reported"
              : `${count(run.inputTokens)} in · ${count(run.outputTokens)} out`}
          </dd>
          <dt>Cost</dt>
          <dd className="agents-figure">
            {run.costMicroUsd === null ? "—" : money(run.costMicroUsd)}
            {run.usageSelfReported && ", reported by the runner"}
          </dd>
          <dt>Run ID</dt>
          <dd className="agents-id">{run.id}</dd>
        </dl>
        <section aria-labelledby="agent-run-prompt-title">
          <h3 id="agent-run-prompt-title">Prompt</h3>
          <p className="agents-prose">{run.promptContext}</p>
        </section>
        {run.summary && (
          <section aria-labelledby="agent-run-summary-title">
            <h3 id="agent-run-summary-title">Summary</h3>
            <p className="agents-prose">{run.summary}</p>
          </section>
        )}
        {cancel.error && (
          <p role="alert" className="notice danger">
            <span>{cancel.error}</span>
          </p>
        )}
      </div>
      {(run.status === "queued" || run.status === "running") && (
        <div className="dialog-actions">
          <button
            type="button"
            disabled={cancel.busy}
            onClick={() =>
              void cancel.execute("agents.run.cancel", { runId: run.id }, reload)
            }
          >
            Cancel run
          </button>
        </div>
      )}
    </>
  );
}
