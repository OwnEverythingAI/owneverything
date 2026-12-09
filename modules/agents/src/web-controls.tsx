import { useState } from "react";
import { z } from "zod";
import {
  AgentBudget,
  AgentOperations,
  ConfigureAgentBudget,
  ReconcileAgentAttempt,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { useMutation } from "./web-actions.ts";
import { providerLabel } from "./web-connections.tsx";
import { count, microUsd, money, usdText } from "./web-format.ts";
import { Moment } from "./web-parts.tsx";
type Operations = z.infer<typeof AgentOperations>;
type Attempt = Operations["attempts"][number];
const ATTEMPT_STATUS: Record<Attempt["status"], [label: string, tone: string]> =
  {
    reserved: ["Reserved", " accent"],
    settled: ["Settled", " success"],
    uncertain: ["Uncertain", " warn"],
    reconciled: ["Reconciled", " success"],
  };
export function AttemptStatus({ status }: { status: Attempt["status"] }) {
  const [label, tone] = ATTEMPT_STATUS[status];
  return <span className={`badge${tone}`}>{label}</span>;
}
/** What an attempt still holds against the budget: its reservation until it settles. */
export const heldMicroUsd = (attempt: Attempt) =>
  attempt.status === "reserved" || attempt.status === "uncertain"
    ? attempt.reservedMicroUsd
    : 0;
/** Whole dollars a month. */
const BUDGET_PRESETS = [10, 25, 100] as const;
export function BudgetForm({
  actions,
  budget,
  changed,
}: {
  actions: ActionClient;
  budget: Operations["budget"];
  changed: () => void;
}) {
  const [expectedVersion, setExpectedVersion] = useState(
    budget?.version ?? null,
  );
  const [monthly, setMonthly] = useState(
    budget ? usdText(budget.monthlyMicroUsd) : "",
  );
  const [concurrent, setConcurrent] = useState(
    budget ? String(budget.maxConcurrent) : "",
  );
  const [error, setError] = useState("");
  const mutation = useMutation(actions);
  return (
    <section className="module-section" aria-labelledby="agent-budget-title">
      <div className="module-section-heading">
        <div>
          <h2 id="agent-budget-title">Budget and concurrency</h2>
          <p>
            Each attempt reserves its estimated maximum cost before it starts;
            a zero budget blocks attempts that have a cost estimate.
          </p>
        </div>
      </div>
      {expectedVersion !== (budget?.version ?? null) && (
        <p className="notice warn" role="status">
          <span>
            The saved budget changed while this form was open. Your entries are
            kept.
          </span>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setMonthly(budget ? usdText(budget.monthlyMicroUsd) : "");
              setConcurrent(budget ? String(budget.maxConcurrent) : "");
              setExpectedVersion(budget?.version ?? null);
            }}
          >
            Load saved budget
          </button>
        </p>
      )}
      <form
        className="agents-form"
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = ConfigureAgentBudget.safeParse({
            monthlyMicroUsd: microUsd(monthly),
            maxConcurrent: concurrent === "" ? NaN : Number(concurrent),
            expectedVersion,
          });
          if (!parsed.success) {
            setError(
              "Enter a budget of zero or more and a whole-number concurrency limit from 1 to 20.",
            );
            return;
          }
          setError("");
          void mutation.execute(
            "agents.budget.configure",
            parsed.data,
            (output) => {
              setExpectedVersion(AgentBudget.parse(output).version);
              changed();
            },
          );
        }}
      >
        <fieldset className="record-fields" disabled={mutation.busy}>
          <div className="record-field-pair">
            <label>
              Monthly budget (USD)
              <input
                required
                type="number"
                min="0"
                step="any"
                placeholder="25"
                value={monthly}
                onChange={(event) => setMonthly(event.target.value)}
              />
            </label>
            <label>
              Maximum concurrent attempts
              <input
                required
                type="number"
                min="1"
                max="20"
                step="1"
                placeholder="4"
                value={concurrent}
                onChange={(event) => setConcurrent(event.target.value)}
              />
            </label>
          </div>
          <div
            className="agents-actions"
            role="group"
            aria-label="Quick monthly budget presets"
          >
            {BUDGET_PRESETS.map((dollars) => (
              <button
                key={dollars}
                type="button"
                className="quiet"
                onClick={() => {
                  setMonthly(String(dollars));
                  if (!concurrent) setConcurrent("4");
                }}
              >
                ${dollars} / mo
              </button>
            ))}
          </div>
          <p className="record-caption">
            The budget limits local estimates; the provider’s invoice is
            authoritative.
          </p>
          {(error || mutation.error) && (
            <p role="alert" className="notice danger">
              <span>{error || mutation.error}</span>
            </p>
          )}
          <div className="agents-actions">
            <button>
              {mutation.busy ? "Saving budget…" : "Save budget and concurrency"}
            </button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
/** One provider attempt in the side panel: its facts, and the reconcile form while its outcome is unknown. */
export function AttemptPanel({
  titleId,
  attempt,
  connectionName,
  actions,
  changed,
}: {
  titleId: string;
  attempt: Attempt;
  /** Undefined when the connection is no longer listed. */
  connectionName: string | undefined;
  actions: ActionClient;
  changed: () => void;
}) {
  return (
    <>
      <header>
        <h2 id={titleId}>Provider attempt</h2>
        <AttemptStatus status={attempt.status} />
      </header>
      <dl className="record-properties agents-facts">
        <dt>Attempt ID</dt>
        <dd className="agents-id">{attempt.id}</dd>
        <dt>Started</dt>
        <dd>
          <Moment value={attempt.createdAt} />
        </dd>
        <dt>Provider</dt>
        <dd>{providerLabel(attempt.provider)}</dd>
        <dt>Model</dt>
        <dd className="agents-id">{attempt.model}</dd>
        <dt>Connection</dt>
        <dd>
          {connectionName ?? "No longer listed"} · version{" "}
          {attempt.connectionVersion}
        </dd>
        <dt>Tokens</dt>
        <dd className="agents-figure">
          {attempt.inputTokens === null && attempt.outputTokens === null
            ? "Not reported"
            : `${count(attempt.inputTokens)} in · ${count(attempt.outputTokens)} out`}
        </dd>
        <dt>Cost</dt>
        <dd className="agents-figure">
          {attempt.costMicroUsd === null
            ? "Not known"
            : money(attempt.costMicroUsd)}
        </dd>
        <dt>Held</dt>
        <dd className="agents-figure">{money(heldMicroUsd(attempt))}</dd>
        {attempt.outcome && (
          <>
            <dt>Outcome</dt>
            <dd>{attempt.outcome}</dd>
          </>
        )}
      </dl>
      {attempt.status === "uncertain" && (
        <ReconcileForm
          key={attempt.version}
          actions={actions}
          attempt={attempt}
          changed={changed}
        />
      )}
    </>
  );
}
function ReconcileForm({
  actions,
  attempt,
  changed,
}: {
  actions: ActionClient;
  attempt: Attempt;
  changed: () => void;
}) {
  const [inputTokens, setInputTokens] = useState("");
  const [outputTokens, setOutputTokens] = useState("");
  const [cost, setCost] = useState("");
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState("");
  const mutation = useMutation(actions);
  const awaitingLease = Date.parse(attempt.leaseExpiresAt) > Date.now();
  return (
    <form
      aria-label={`Reconcile attempt ${attempt.id}`}
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = ReconcileAgentAttempt.safeParse({
          id: attempt.id,
          expectedVersion: attempt.version,
          inputTokens: inputTokens === "" ? NaN : Number(inputTokens),
          outputTokens: outputTokens === "" ? NaN : Number(outputTokens),
          costMicroUsd: microUsd(cost),
        });
        if (awaitingLease || !checked || !parsed.success) {
          setError(
            "Check the provider’s records, then enter whole-number token counts and a cost of zero or more before reconciling.",
          );
          return;
        }
        setError("");
        void mutation.execute("agents.attempt.reconcile", parsed.data, changed);
      }}
    >
      <h3>Reconcile this attempt</h3>
      <p>
        The provider outcome is unknown. Check its request or billing records
        before releasing this reservation. Reconciliation records your findings
        locally; it does not cancel a remote request or prevent a later provider
        charge.
      </p>
      <p className={awaitingLease ? "notice warn" : "record-caption"}>
        <span>
          {awaitingLease
            ? "Reconciliation becomes available after the original worker lease expires at "
            : "The original worker lease expired at "}
          <Moment value={attempt.leaseExpiresAt} />. Check the provider’s
          records even after this time; remote processing can continue.
        </span>
      </p>
      <fieldset
        className="record-fields"
        disabled={mutation.busy || awaitingLease}
      >
        <div className="record-field-pair">
          <label>
            Confirmed input tokens
            <input
              required
              type="number"
              min="0"
              max="100000000"
              step="1"
              value={inputTokens}
              onChange={(event) => setInputTokens(event.target.value)}
            />
          </label>
          <label>
            Confirmed output tokens
            <input
              required
              type="number"
              min="0"
              max="100000000"
              step="1"
              value={outputTokens}
              onChange={(event) => setOutputTokens(event.target.value)}
            />
          </label>
        </div>
        <label>
          Confirmed cost (USD)
          <input
            required
            type="number"
            min="0"
            step="any"
            value={cost}
            onChange={(event) => setCost(event.target.value)}
          />
        </label>
        <label className="checkbox-label">
          <input
            required
            type="checkbox"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
          I checked this attempt against the provider’s records
        </label>
      </fieldset>
      {(error || mutation.error) && (
        <p role="alert" className="notice danger">
          <span>{error || mutation.error}</span>
        </p>
      )}
      <div className="dialog-actions">
        <button className="primary" disabled={mutation.busy || awaitingLease}>
          {mutation.busy ? "Reconciling…" : "Reconcile attempt"}
        </button>
      </div>
    </form>
  );
}
