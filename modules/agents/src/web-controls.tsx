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
import { money } from "./web-format.ts";
type Operations = z.infer<typeof AgentOperations>;
type Attempt = Operations["attempts"][number];
const BUDGET_PRESETS = [
  { label: "$10 / mo", microUsd: 10_000_000 },
  { label: "$25 / mo", microUsd: 25_000_000 },
  { label: "$100 / mo", microUsd: 100_000_000 },
] as const;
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
    budget ? String(budget.monthlyMicroUsd) : "",
  );
  const [concurrent, setConcurrent] = useState(
    budget ? String(budget.maxConcurrent) : "",
  );
  const [error, setError] = useState("");
  const mutation = useMutation(actions);
  return (
    <section className="agents-card" aria-labelledby="agent-budget-title">
      <h2 id="agent-budget-title">Budget and concurrency</h2>
      <p>
        Each provider attempt reserves its estimated maximum cost before it
        starts. A zero budget blocks attempts with a nonzero configured
        estimate.
      </p>
      {expectedVersion !== (budget?.version ?? null) && (
        <p className="agents-notice">
          The saved budget changed while this form was open. Your entries are
          retained.{" "}
          <button
            type="button"
            onClick={() => {
              setMonthly(budget ? String(budget.monthlyMicroUsd) : "");
              setConcurrent(budget ? String(budget.maxConcurrent) : "");
              setExpectedVersion(budget?.version ?? null);
            }}
          >
            Load saved budget
          </button>
        </p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = ConfigureAgentBudget.safeParse({
            monthlyMicroUsd: monthly === "" ? NaN : Number(monthly),
            maxConcurrent: concurrent === "" ? NaN : Number(concurrent),
            expectedVersion,
          });
          if (!parsed.success) {
            setError(
              "Enter a nonnegative whole-number budget and a concurrency limit from 1 to 20.",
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
        <fieldset disabled={mutation.busy}>
          <div className="agents-budget-presets" role="group" aria-label="Quick monthly budget presets">
            {BUDGET_PRESETS.map((preset) => (
              <button
                key={preset.microUsd}
                type="button"
                className="quiet"
                onClick={() => {
                  setMonthly(String(preset.microUsd));
                  if (!concurrent) setConcurrent("4");
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label>
            Monthly budget (microUSD)
            <input
              required
              type="number"
              min="0"
              step="1"
              max={Number.MAX_SAFE_INTEGER}
              placeholder="25000000"
              value={monthly}
              onChange={(event) => setMonthly(event.target.value)}
            />
          </label>
          <p className="agents-muted">
            {monthly !== "" && Number.isFinite(Number(monthly)) && Number(monthly) >= 0
              ? `= ${money(Number(monthly))} / month · `
              : ""}
            1 USD = 1,000,000 microUSD. This is a local estimate limit; provider
            invoices remain authoritative.
          </p>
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
          <button className="primary">
            {mutation.busy ? "Saving budget…" : "Save budget and concurrency"}
          </button>
        </fieldset>
      </form>
      {(error || mutation.error) && (
        <p role="alert" className="agents-error">
          {error || mutation.error}
        </p>
      )}
    </section>
  );
}
export function ReconcileForm({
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
      className="agents-inset-form"
      aria-label={`Reconcile attempt ${attempt.id}`}
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = ReconcileAgentAttempt.safeParse({
          id: attempt.id,
          expectedVersion: attempt.version,
          inputTokens: inputTokens === "" ? NaN : Number(inputTokens),
          outputTokens: outputTokens === "" ? NaN : Number(outputTokens),
          costMicroUsd: cost === "" ? NaN : Number(cost),
        });
        if (awaitingLease || !checked || !parsed.success) {
          setError(
            "Check the provider records, then enter nonnegative whole-number token counts and cost before reconciling.",
          );
          return;
        }
        setError("");
        void mutation.execute("agents.attempt.reconcile", parsed.data, changed);
      }}
    >
      <h3>Reconcile uncertain attempt</h3>
      <p className="agents-identifier">
        {attempt.id} · Version {attempt.version}
      </p>
      <p>
        The provider outcome is unknown. Check its request or billing records
        before releasing this reservation. Reconciliation records your findings
        locally; it does not cancel a remote request or prevent a later provider
        charge.
      </p>
      <p className={awaitingLease ? "agents-notice" : "agents-muted"}>
        {awaitingLease
          ? "Reconciliation becomes available after the original worker lease expires: "
          : "Original worker lease expired: "}
        {new Date(attempt.leaseExpiresAt).toLocaleString()}. Check provider
        records even after this time; remote processing can continue.
      </p>
      <fieldset disabled={mutation.busy || awaitingLease}>
        <div className="agents-grid">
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
          Confirmed cost (microUSD)
          <input
            required
            type="number"
            min="0"
            max={Number.MAX_SAFE_INTEGER}
            step="1"
            value={cost}
            onChange={(event) => setCost(event.target.value)}
          />
        </label>
        <label className="agents-checkbox">
          <input
            required
            type="checkbox"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
          I checked this attempt against the provider’s records
        </label>
        <button className="primary">
          {mutation.busy ? "Reconciling…" : "Reconcile attempt"}
        </button>
      </fieldset>
      {(error || mutation.error) && (
        <p role="alert" className="agents-error">
          {error || mutation.error}
        </p>
      )}
    </form>
  );
}
