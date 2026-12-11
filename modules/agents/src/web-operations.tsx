import { Plus } from "@phosphor-icons/react/Plus";
import { Warning } from "@phosphor-icons/react/Warning";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { AgentOperations } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
} from "@owneverything/core/web";
import {
  ConnectionForm,
  ConnectionPanel,
  ConnectionsTable,
  providerLabel,
  type Connection,
} from "./web-connections.tsx";
import {
  AttemptPanel,
  AttemptStatus,
  BudgetForm,
  heldMicroUsd,
} from "./web-controls.tsx";
import { count, money, monthText, sentence } from "./web-format.ts";
import { Moment } from "./web-parts.tsx";
import { Owen } from "@owneverything/ui";
type Operations = z.infer<typeof AgentOperations>;
/** Browser memory only: credentials are never written to browser storage. */
export function AgentOperationsView({
  actions,
  confirm,
  Dialog,
}: {
  actions: ActionClient;
  confirm: ConfirmAction;
  Dialog: NonNullable<ModulePageProps["Dialog"]>;
}) {
  const [overview, setOverview] = useState<Operations | null>(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState<Connection | "new" | null>(null);
  const attemptDialog = useRef<HTMLDialogElement>(null);
  const [attemptId, setAttemptId] = useState("");
  const changed = () => setRefresh((value) => value + 1);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    setLoading(true);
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
        // The last answer stays on screen under the notice, and so does an open panel with what was typed in it.
        if (active) setError(errorText(cause));
      } finally {
        if (active) {
          setLoading(false);
          timer = setTimeout(() => void load(), 5000);
        }
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [actions, refresh]);
  function open(target: Connection | "new") {
    setOpened(target);
    dialog.current?.showModal();
  }
  // The panel follows the saved connection as validation changes it.
  const connection =
    opened && opened !== "new"
      ? (overview?.connections.find((value) => value.id === opened.id) ??
        opened)
      : null;
  const uncertain =
    overview?.attempts.filter((attempt) => attempt.status === "uncertain") ??
    [];
  // The attempt panel follows its attempt too, so a reconciled one shows its new state.
  const attempt = overview?.attempts.find((value) => value.id === attemptId);
  // The page shows one notice at a time, so the capped figures say so themselves.
  const capped = overview?.totalsCapped ? "Capped; exact total applies" : null;
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="agents-title">Workspace operations</h1>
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
            disabled={!overview || overview.providers.length === 0}
            onClick={() => open("new")}
          >
            <Plus size={14} weight="bold" aria-hidden="true" />
            Add provider connection
          </button>
        </div>
      </header>
      <div className="view-body reading">
        {error ? (
          <p className="notice danger" role="alert">
            <WarningCircle size={16} aria-hidden="true" />
            <span>
              {sentence(error)} Operations could not be refreshed. Check your
              current access before making changes.
            </span>
          </p>
        ) : !overview ? (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading agent operations…
          </p>
        ) : !overview.configured ? (
          <p className="notice warn" role="status">
            <Warning size={16} aria-hidden="true" />
            <span>
              Credential storage is not configured. Ask your operator to set
              the agent encryption key before adding connections that use an
              API key.
            </span>
          </p>
        ) : overview.totalsCapped ? (
          <p className="notice warn" role="status">
            <Warning size={16} aria-hidden="true" />
            <span>
              Displayed totals reached the numeric limit. Budget admission
              remains blocked using exact totals.
            </span>
          </p>
        ) : null}
        {overview && (
          <>
            <div
              className="stat-grid"
              role="group"
              aria-label="Agent usage overview"
            >
              <div className="stat-tile">
                <span className="stat-label">Estimated spend</span>
                <span className="stat-value">
                  {money(overview.spentMicroUsd)}
                </span>
                <span className="stat-detail">
                  {capped ?? `${monthText(overview.month)}, UTC`}
                </span>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Held for attempts</span>
                <span className="stat-value">
                  {money(overview.heldMicroUsd)}
                </span>
                <span className="stat-detail">
                  {capped ??
                    `${
                      overview.attempts.filter(
                        (value) => value.status === "reserved",
                      ).length
                    } reserved · ${uncertain.length} uncertain`}
                </span>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Monthly budget</span>
                <span className="stat-value">
                  {overview.budget
                    ? money(overview.budget.monthlyMicroUsd)
                    : "Not set"}
                </span>
                <span className="stat-detail">Limit on estimated cost</span>
              </div>
              <div className="stat-tile">
                <span className="stat-label">Concurrency limit</span>
                <span className="stat-value">
                  {overview.budget ? overview.budget.maxConcurrent : "Not set"}
                </span>
                <span className="stat-detail">Attempts at the same time</span>
              </div>
            </div>
            <section
              className="module-section"
              aria-labelledby="agent-connections-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="agent-connections-title">Provider connections</h2>
                  <p>
                    Models agents may call and their cost estimates; a
                    connection works once the worker has validated it.
                  </p>
                </div>
              </div>
              {overview.providers.length === 0 ? (
                <p className="module-empty">
                  No managed provider adapters are available. Ask your operator
                  to enable one.
                </p>
              ) : overview.connections.length === 0 ? (
                <p className="module-empty">
                  No provider connections yet. Add one, choose its models, then
                  queue validation.
                </p>
              ) : null}
              {overview.connections.length > 0 && (
                <ConnectionsTable
                  connections={overview.connections}
                  open={open}
                />
              )}
            </section>
            <BudgetForm
              actions={actions}
              budget={overview.budget}
              changed={changed}
            />
            <section
              className="module-section"
              aria-labelledby="agent-worker-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="agent-worker-title">Worker</h2>
                  <p>
                    Connection validation and agent runs need a running worker.
                  </p>
                </div>
              </div>
              <dl className="record-properties">
                <dt>Status</dt>
                <dd>
                  {!overview.worker ? (
                    <span className="badge warn">No heartbeat recorded</span>
                  ) : overview.worker.healthy ? (
                    <span className="badge success">Worker active</span>
                  ) : (
                    <span className="badge warn">Worker heartbeat stale</span>
                  )}
                </dd>
                {overview.worker && (
                  <>
                    <dt>Last heartbeat</dt>
                    <dd>
                      <Moment value={overview.worker.lastSeenAt} />
                    </dd>
                    <dt>Worker</dt>
                    <dd className="agents-id">{overview.worker.workerId}</dd>
                  </>
                )}
              </dl>
              <p className="record-caption">
                {overview.worker ? (
                  "A heartbeat shows that the worker reached the database, not that a provider request has finished."
                ) : (
                  <>
                    The embedded worker starts on the first request. Run{" "}
                    <code>pnpm worker</code> when embedded mode is disabled.
                  </>
                )}
              </p>
            </section>
            <section
              className="module-section"
              aria-labelledby="agent-attempts-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="agent-attempts-title">Usage and attempt history</h2>
                  <p>
                    Costs are local estimates from the rates saved with each
                    attempt; your provider’s billing shows the actual charges.
                  </p>
                </div>
              </div>
              {uncertain.length > 0 && (
                <p className="notice warn" role="status">
                  <Warning size={16} aria-hidden="true" />
                  <span>
                    {uncertain.length === 1
                      ? "1 attempt has an unknown outcome and still holds its reservation."
                      : `${uncertain.length} attempts have an unknown outcome and still hold their reservations.`}{" "}
                    Open an uncertain attempt to reconcile it.
                  </span>
                </p>
              )}
              {overview.attempts.length === 0 ? (
                <p className="module-empty">
                  No provider attempts yet. Model calls, token usage and
                  estimated costs appear here once an agent runs against a
                  validated connection.
                </p>
              ) : (
                <div className="table-scroll">
                  <table className="list-table">
                    <caption className="sr-only">
                      Provider attempt history
                    </caption>
                    <thead>
                      <tr>
                        <th scope="col">Attempt</th>
                        <th scope="col">Started</th>
                        <th scope="col" className="col-secondary">
                          Provider
                        </th>
                        <th scope="col" className="col-secondary">
                          Model
                        </th>
                        <th scope="col" className="numeric col-optional">
                          Tokens in
                        </th>
                        <th scope="col" className="numeric col-optional">
                          Tokens out
                        </th>
                        <th scope="col" className="numeric col-secondary">
                          Cost
                        </th>
                        <th scope="col" className="numeric col-secondary">
                          Held
                        </th>
                        <th scope="col" className="col-optional">
                          Outcome
                        </th>
                        <th scope="col">Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {overview.attempts.map((value) => (
                        <tr key={value.id}>
                          <td>
                            {/* The first block of the ID is enough to match a row; the panel has all of it. */}
                            <button
                              type="button"
                              className="record-link agents-id"
                              aria-label={`Attempt ${value.id}`}
                              title={value.id}
                              onClick={() => {
                                setAttemptId(value.id);
                                attemptDialog.current?.showModal();
                              }}
                            >
                              {value.id.slice(0, 8)}
                            </button>
                          </td>
                          <td>
                            <Moment value={value.createdAt} />
                          </td>
                          <td className="col-secondary">
                            {providerLabel(value.provider)}
                          </td>
                          <td className="col-secondary">
                            <span className="agents-id">{value.model}</span>
                          </td>
                          <td className="numeric col-optional">
                            {count(value.inputTokens)}
                          </td>
                          <td className="numeric col-optional">
                            {count(value.outputTokens)}
                          </td>
                          <td className="numeric col-secondary">
                            {value.costMicroUsd === null
                              ? "—"
                              : money(value.costMicroUsd)}
                          </td>
                          <td className="numeric col-secondary">
                            {money(heldMicroUsd(value))}
                          </td>
                          <td
                            className="muted col-optional"
                            title={value.outcome ?? undefined}
                          >
                            {value.outcome}
                          </td>
                          <td>
                            <AttemptStatus status={value.status} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>
      {overview && (
        <Dialog
          ref={dialog}
          aria-labelledby="agent-connection-title"
          onClose={() => setOpened(null)}
        >
          {opened === "new" ? (
            <>
              <header>
                <h2 id="agent-connection-title">Add provider connection</h2>
              </header>
              <ConnectionForm
                actions={actions}
                providers={overview.providers}
                configured={overview.configured}
                connection={null}
                done={(saved) => {
                  changed();
                  // Stay on the saved connection: validation is the next step.
                  if (dialog.current?.open) setOpened(saved);
                }}
                cancel={() => dialog.current?.close()}
              />
            </>
          ) : connection ? (
            <ConnectionPanel
              key={connection.id}
              titleId="agent-connection-title"
              connection={connection}
              providers={overview.providers}
              configured={overview.configured}
              actions={actions}
              confirm={confirm}
              changed={changed}
            />
          ) : null}
        </Dialog>
      )}
      {overview && (
        <Dialog
          ref={attemptDialog}
          aria-labelledby="agent-attempt-title"
          onClose={() => setAttemptId("")}
        >
          {attempt && (
            <AttemptPanel
              key={attempt.id}
              titleId="agent-attempt-title"
              attempt={attempt}
              connectionName={
                overview.connections.find(
                  (value) => value.id === attempt.connectionId,
                )?.name
              }
              actions={actions}
              changed={changed}
            />
          )}
        </Dialog>
      )}
    </>
  );
}
