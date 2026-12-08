import { useState } from "react";
import { z } from "zod";
import {
  AgentConnection,
  AgentOperations,
  SaveAgentConnection,
} from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { useMutation } from "./web-actions.ts";
import { dateText, money } from "./web-format.ts";
import {
  curatedModelsForProvider,
  defaultModelForProvider,
  type CuratedAgentModel,
} from "./model-catalog.ts";
type Operations = z.infer<typeof AgentOperations>;
type Connection = z.infer<typeof AgentConnection>;
type ModelDraft = { id: string; input: string; output: string };
const emptyModel = (): ModelDraft => ({ id: "", input: "", output: "" });
const presetToDraft = (preset: CuratedAgentModel): ModelDraft => ({
  id: preset.id,
  input: String(preset.inputMicroUsdPerMillion),
  output: String(preset.outputMicroUsdPerMillion),
});
const isBlankRow = (row: ModelDraft) =>
  !row.id.trim() && row.input === "" && row.output === "";
const formatUsdRateHint = (raw: string): string | null => {
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return `${money(n)} / 1M`;
};
const providerLabel = (provider: Connection["provider"]) =>
  ({
    anthropic: "Anthropic",
    openai: "OpenAI",
    google: "Google Gemini",
    openai_compatible: "OpenAI-compatible",
    ollama: "Ollama",
  })[provider];
const statusLabel = (value: Connection["status"]) =>
  ({
    unchecked: "Not validated",
    queued: "Validation queued",
    checking: "Validating",
    validated: "Validated",
    invalid: "Validation failed",
    revoked: "Revoked",
  })[value];
export function ConnectionSummary({
  connection,
  actions,
  changed,
  edit,
  confirm,
}: {
  connection: Connection;
  actions: ActionClient;
  changed: () => void;
  edit: () => void;
  confirm: ConfirmAction;
}) {
  const mutation = useMutation(actions);
  const revoked = connection.status === "revoked";
  async function change(action: "validate" | "revoke") {
    await mutation.execute(
      `agents.connection.${action}`,
      { id: connection.id, expectedVersion: connection.version },
      () => changed(),
    );
  }
  return (
    <>
      <div className="agents-section-heading">
        <div>
          <h3>{connection.name}</h3>
          <p className="agents-muted">
            {providerLabel(connection.provider)} · Version {connection.version}
            {connection.baseUrl ? ` · ${connection.baseUrl}` : ""}
          </p>
        </div>
        <span className={`agents-badge agents-badge-${connection.status}`}>
          {statusLabel(connection.status)}
        </span>
      </div>
      {connection.checkedAt && (
        <p className="agents-muted">
          Last checked {dateText(connection.checkedAt)}
        </p>
      )}
      <ul className="agents-model-list">
        {connection.models.map((model) => (
          <li key={model.id}>
            <strong>{model.id}</strong>
            <span>
              {money(model.inputMicroUsdPerMillion)} input /{" "}
              {money(model.outputMicroUsdPerMillion)} output per million tokens
            </span>
          </li>
        ))}
      </ul>
      {connection.status === "invalid" && (
        <p className="agents-notice">
          Validation failed. Check the endpoint, key, and model access, then
          save a correction or queue another check.
        </p>
      )}
      {(connection.status === "queued" || connection.status === "checking") && (
        <p role="status">
          The worker will check credentials and model access. No inference
          request is made by validation.
        </p>
      )}
      <div className="agents-actions">
        <button disabled={mutation.busy || revoked} onClick={edit}>
          Configure or rotate key
        </button>
        <button
          disabled={
            mutation.busy ||
            revoked ||
            connection.status === "queued" ||
            connection.status === "checking"
          }
          onClick={() => void change("validate")}
        >
          Queue validation
        </button>
        <button
          className="agents-danger danger"
          disabled={mutation.busy || revoked}
          onClick={async () => {
            if (
              await confirm({
                title: "Revoke provider connection",
                message:
                  "New requests will be blocked. Requests already sent to the provider may still complete and incur costs.",
                confirmLabel: "Revoke connection",
                tone: "danger",
                cancelLabel: "Keep connection",
              })
            )
              void change("revoke");
          }}
        >
          Revoke connection
        </button>
      </div>
      {mutation.error && (
        <p role="alert" className="agents-error">
          {mutation.error} Refresh operations to check the latest connection
          version.
        </p>
      )}
    </>
  );
}
export function ConnectionForm({
  actions,
  providers,
  configured = true,
  connection,
  done,
  cancel,
}: {
  actions: ActionClient;
  providers: Operations["providers"];
  configured?: boolean;
  connection: Connection | null;
  done: () => void;
  cancel: () => void;
}) {
  const [name, setName] = useState(connection?.name ?? "");
  const [expectedVersion] = useState(connection?.version ?? null);
  const [provider, setProvider] = useState<Connection["provider"] | "">(
    connection?.provider ?? "",
  );
  const [baseUrl, setBaseUrl] = useState(connection?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<ModelDraft[]>(
    connection?.models.map((model) => ({
      id: model.id,
      input: String(model.inputMicroUsdPerMillion),
      output: String(model.outputMicroUsdPerMillion),
    })) ?? [emptyModel()],
  );
  const [touchedModels, setTouchedModels] = useState(!!connection);
  const [validationError, setValidationError] = useState("");
  const mutation = useMutation(actions);
  const isCustomEndpoint =
    provider === "openai_compatible" || provider === "ollama";
  const curatedModels = curatedModelsForProvider(provider);
  const selectedIds = new Set(models.map((m) => m.id.trim()).filter(Boolean));
  function update(index: number, field: keyof ModelDraft, value: string) {
    setTouchedModels(true);
    setModels((rows) =>
      rows.map((row, at) => (at === index ? { ...row, [field]: value } : row)),
    );
  }
  function toggleCuratedModel(preset: CuratedAgentModel) {
    setTouchedModels(true);
    setModels((rows) => {
      const exists = rows.some((row) => row.id.trim() === preset.id);
      if (exists) {
        if (rows.length <= 1) return rows;
        return rows.filter((row) => row.id.trim() !== preset.id);
      }
      if (rows.length === 1 && isBlankRow(rows[0]!)) {
        return [presetToDraft(preset)];
      }
      if (rows.length >= 20) return rows;
      return [...rows, presetToDraft(preset)];
    });
  }
  return (
    <form
      className="agents-inset-form"
      aria-label={
        connection ? `Configure ${connection.name}` : "Add provider connection"
      }
      onSubmit={(event) => {
        event.preventDefault();
        const input = {
          id: connection?.id ?? null,
          expectedVersion,
          name,
          provider,
          ...(isCustomEndpoint
            ? { baseUrl: baseUrl.trim() || null }
            : {}),
          ...(apiKey ? { apiKey } : {}),
          models: models.map((model) => ({
            id: model.id,
            inputMicroUsdPerMillion:
              model.input === "" ? NaN : Number(model.input),
            outputMicroUsdPerMillion:
              model.output === "" ? NaN : Number(model.output),
          })),
        };
        const parsed = SaveAgentConnection.safeParse(input);
        if (
          !parsed.success ||
          (isCustomEndpoint && !baseUrl.trim()) ||
          (!isCustomEndpoint && !connection && !apiKey.trim())
        ) {
          setValidationError(
            "Enter a name, an available provider, a valid endpoint URL (for OpenAI-compatible/Ollama) or API key, and model IDs with whole-number estimates between 0 and 1,000,000,000 microUSD per million tokens.",
          );
          return;
        }
        setValidationError("");
        setApiKey("");
        void mutation.execute("agents.connection.save", parsed.data, done);
      }}
    >
      <h3>{connection ? "Configure connection" : "New provider connection"}</h3>
      {!configured && (
        <p className="agents-notice">
          Encryption key is not configured. Keyless Ollama connections can still
          be saved without an API key.
        </p>
      )}
      {connection && expectedVersion !== connection.version && (
        <p className="agents-notice">
          This connection changed while the form was open. Your entries are
          retained. Cancel and reopen the form to load the saved version.
        </p>
      )}
      <fieldset disabled={mutation.busy}>
        <div className="agents-grid">
          <label>
            Connection name
            <input
              required
              maxLength={120}
              placeholder="e.g. Google Gemini Production"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            Provider
            <select
              required
              value={provider}
              disabled={!!connection}
              onChange={(event) => {
                const next = event.target.value as Connection["provider"] | "";
                setProvider(next);
                if (next === "ollama" && !baseUrl) {
                  setBaseUrl("http://127.0.0.1:11434/v1");
                }
                if (!touchedModels) {
                  const defaultPreset = defaultModelForProvider(next);
                  setModels(
                    defaultPreset ? [presetToDraft(defaultPreset)] : [emptyModel()],
                  );
                }
              }}
            >
              <option value="">Choose a provider</option>
              {providers.map((value) => (
                <option key={value} value={value}>
                  {providerLabel(value)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {isCustomEndpoint && (
          <label>
            Base URL
            <input
              required
              type="url"
              maxLength={500}
              placeholder={
                provider === "ollama"
                  ? "http://127.0.0.1:11434/v1"
                  : "https://api.example.com/v1"
              }
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
            />
          </label>
        )}
        <label>
          {connection
            ? "New API key (optional)"
            : isCustomEndpoint
              ? "API key (optional for local Ollama)"
              : "API key"}
          <input
            required={!connection && !isCustomEndpoint}
            type="password"
            autoComplete="new-password"
            maxLength={4096}
            placeholder={
              connection ? "Leave blank to keep saved key" : "Paste API key"
            }
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
        <p className="agents-muted">
          {connection
            ? "Leave blank to retain the saved key. Enter a new key to rotate it. "
            : ""}
          The key field clears on submission. If saving fails, re-enter a key to
          retry rotation. Model or key changes require worker validation.
        </p>
        <h4>Model allowlist and cost estimates</h4>
        {curatedModels.length > 0 && (
          <div className="agents-presets">
            <p className="agents-muted">
              Choose models to enable — IDs and default per-million-token
              estimates fill in automatically. You can override any rate or add
              a custom model ID below.
            </p>
            <div className="agents-preset-grid">
              {curatedModels.map((preset) => {
                const enabled = selectedIds.has(preset.id);
                const onlySelected = enabled && models.length <= 1;
                return (
                  <label
                    key={preset.id}
                    className={`agents-preset-card${enabled ? " is-selected" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={onlySelected}
                      onChange={() => toggleCuratedModel(preset)}
                    />
                    <span className="agents-preset-body">
                      <strong>{preset.label}</strong>
                      <span className="agents-identifier">{preset.id}</span>
                      <span className="agents-muted">
                        {money(preset.inputMicroUsdPerMillion)} in /{" "}
                        {money(preset.outputMicroUsdPerMillion)} out per 1M ·{" "}
                        {preset.note}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          </div>
        )}
        <p className="agents-muted">
          Use exact provider model IDs. Rates are operator estimates in integer
          microUSD per million tokens (1 USD = 1,000,000 microUSD). Provider
          invoices remain authoritative.
        </p>
        {models.map((model, index) => {
          const inputHint = formatUsdRateHint(model.input);
          const outputHint = formatUsdRateHint(model.output);
          return (
            <div className="agents-model-editor" key={index}>
              <label>
                Model {index + 1} ID
                <input
                  required
                  maxLength={120}
                  value={model.id}
                  onChange={(event) => update(index, "id", event.target.value)}
                />
              </label>
              <div className="agents-rate-field">
                <label>
                  Model {index + 1} input rate (microUSD / million)
                  <input
                    required
                    type="number"
                    min="0"
                    max="1000000000"
                    step="1"
                    value={model.input}
                    onChange={(event) => update(index, "input", event.target.value)}
                  />
                </label>
                {inputHint && (
                  <span className="agents-muted agents-rate-hint">{inputHint}</span>
                )}
              </div>
              <div className="agents-rate-field">
                <label>
                  Model {index + 1} output rate (microUSD / million)
                  <input
                    required
                    type="number"
                    min="0"
                    max="1000000000"
                    step="1"
                    value={model.output}
                    onChange={(event) =>
                      update(index, "output", event.target.value)
                    }
                  />
                </label>
                {outputHint && (
                  <span className="agents-muted agents-rate-hint">
                    {outputHint}
                  </span>
                )}
              </div>
              <button
                className="danger"
                type="button"
                disabled={models.length === 1}
                onClick={() => {
                  setTouchedModels(true);
                  setModels((rows) => rows.filter((_, at) => at !== index));
                }}
                aria-label={`Remove model ${index + 1}`}
              >
                Remove
              </button>
            </div>
          );
        })}
        <button
          type="button"
          disabled={models.length >= 20}
          onClick={() => {
            setTouchedModels(true);
            setModels((rows) => [...rows, emptyModel()]);
          }}
        >
          Add allowed model
        </button>
        <div className="agents-actions">
          <button className="primary">
            {mutation.busy ? "Saving connection…" : "Save provider connection"}
          </button>
          <button className="quiet" type="button" onClick={cancel}>
            Cancel
          </button>
        </div>
      </fieldset>
      {validationError && (
        <p role="alert" className="agents-error">
          {validationError}
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="agents-error">
          {mutation.error} Refresh operations if the connection version changed.
        </p>
      )}
    </form>
  );
}
