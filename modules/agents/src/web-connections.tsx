import { X } from "@phosphor-icons/react/X";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  AgentConnection,
  AgentOperations,
  SaveAgentConnection,
} from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { useMutation } from "./web-actions.ts";
import { microUsd, money, sentence, usdText } from "./web-format.ts";
import { Moment } from "./web-parts.tsx";
import {
  curatedModelsForProvider,
  defaultModelForProvider,
  type CuratedAgentModel,
} from "./model-catalog.ts";
type Operations = z.infer<typeof AgentOperations>;
export type Connection = z.infer<typeof AgentConnection>;
type ModelDraft = { id: string; input: string; output: string };
const emptyModel = (): ModelDraft => ({ id: "", input: "", output: "" });
/** Rates are typed in dollars per million tokens and saved as microUSD. */
const toDraft = (model: {
  id: string;
  inputMicroUsdPerMillion: number;
  outputMicroUsdPerMillion: number;
}): ModelDraft => ({
  id: model.id,
  input: usdText(model.inputMicroUsdPerMillion),
  output: usdText(model.outputMicroUsdPerMillion),
});
const isBlankRow = (row: ModelDraft) =>
  !row.id.trim() && row.input === "" && row.output === "";
export const providerLabel = (provider: Connection["provider"]) =>
  ({
    anthropic: "Anthropic",
    openai: "OpenAI",
    google: "Google Gemini",
    openai_compatible: "OpenAI-compatible",
    ollama: "Ollama",
  })[provider];
const STATUS: Record<Connection["status"], [label: string, tone: string]> = {
  unchecked: ["Not validated", " warn"],
  queued: ["Validation queued", " accent"],
  checking: ["Validating", " accent"],
  validated: ["Validated", " success"],
  invalid: ["Validation failed", " danger"],
  revoked: ["Revoked", ""],
};
function ConnectionStatus({ status }: { status: Connection["status"] }) {
  const [label, tone] = STATUS[status];
  return <span className={`badge${tone}`}>{label}</span>;
}

export function ConnectionsTable({
  connections,
  open,
}: {
  connections: Connection[];
  open: (connection: Connection) => void;
}) {
  return (
    <div className="table-scroll">
      <table className="list-table">
        <thead>
          <tr>
            <th scope="col">Connection</th>
            <th scope="col" className="col-secondary">
              Provider
            </th>
            <th scope="col" className="col-secondary">
              Models
            </th>
            <th scope="col" className="col-secondary">
              Last checked
            </th>
            <th scope="col">Status</th>
          </tr>
        </thead>
        <tbody>
          {connections.map((connection) => (
            <tr key={connection.id}>
              <td>
                <button
                  type="button"
                  className="record-link"
                  onClick={() => open(connection)}
                >
                  <span>{connection.name}</span>
                </button>
              </td>
              <td className="col-secondary">
                {providerLabel(connection.provider)}
              </td>
              <td className="col-secondary">
                <span className="agents-id">{connection.models[0]?.id}</span>
                {connection.models.length > 1 &&
                  ` +${connection.models.length - 1}`}
              </td>
              <td className="muted col-secondary">
                {connection.checkedAt ? (
                  <Moment value={connection.checkedAt} />
                ) : (
                  "Never"
                )}
              </td>
              <td>
                <ConnectionStatus status={connection.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One connection in the side panel: its facts, its models and what can be done to it. */
export function ConnectionPanel({
  titleId,
  connection,
  providers,
  configured,
  actions,
  confirm,
  changed,
}: {
  titleId: string;
  connection: Connection;
  providers: Operations["providers"];
  configured: boolean;
  actions: ActionClient;
  confirm: ConfirmAction;
  changed: () => void;
}) {
  const mutation = useMutation(actions);
  const [editing, setEditing] = useState(false);
  const validate = useRef<HTMLButtonElement>(null);
  const configure = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  // A form that was just saved or cancelled took the focus with it. After an
  // edit, return to its button; after a new connection, validation is next.
  useEffect(() => {
    if (!editing && document.activeElement === document.body)
      (wasEditing.current ? configure : validate).current?.focus();
    wasEditing.current = editing;
  }, [editing]);
  const revoked = connection.status === "revoked";
  const pending =
    connection.status === "queued" || connection.status === "checking";
  async function change(action: "validate" | "revoke") {
    await mutation.execute(
      `agents.connection.${action}`,
      { id: connection.id, expectedVersion: connection.version },
      () => changed(),
    );
  }
  return (
    <>
      <header>
        <h2 id={titleId}>{connection.name}</h2>
        <ConnectionStatus status={connection.status} />
      </header>
      {editing ? (
        <ConnectionForm
          actions={actions}
          providers={providers}
          configured={configured}
          connection={connection}
          done={() => {
            setEditing(false);
            changed();
          }}
          cancel={() => setEditing(false)}
        />
      ) : (
        <>
          <div className="agents-stack">
            <dl className="record-properties">
              <dt>Provider</dt>
              <dd>{providerLabel(connection.provider)}</dd>
              {connection.baseUrl && (
                <>
                  <dt>Base URL</dt>
                  <dd>{connection.baseUrl}</dd>
                </>
              )}
              <dt>Version</dt>
              <dd>{connection.version}</dd>
              <dt>Last checked</dt>
              <dd>
                {connection.checkedAt ? (
                  <Moment value={connection.checkedAt} />
                ) : (
                  "Never"
                )}
              </dd>
            </dl>
            <div className="table-scroll">
              <table className="list-table agents-rates">
                <thead>
                  <tr>
                    <th scope="col">Allowed model</th>
                    <th scope="col" className="numeric">
                      Input per 1M tokens
                    </th>
                    <th scope="col" className="numeric">
                      Output per 1M tokens
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {connection.models.map((model) => (
                    <tr key={model.id}>
                      <td>
                        <span className="agents-id">{model.id}</span>
                      </td>
                      <td className="numeric">
                        {money(model.inputMicroUsdPerMillion)}
                      </td>
                      <td className="numeric">
                        {money(model.outputMicroUsdPerMillion)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {connection.status === "invalid" && (
              <p className="notice warn">
                <span>
                  Validation failed. Check the endpoint, key and model access,
                  then save a correction or queue another check.
                </span>
              </p>
            )}
            {pending && (
              <p className="module-status" role="status">
                The worker will check the credentials and model access.
                Validation makes no inference request.
              </p>
            )}
            {mutation.error && (
              <p className="notice danger" role="alert">
                <span>
                  {sentence(mutation.error)} The connection may have changed;
                  check its status and try again.
                </span>
              </p>
            )}
          </div>
          <div className="dialog-actions">
            <button
              type="button"
              className="danger"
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
            <button
              type="button"
              ref={configure}
              disabled={mutation.busy || revoked}
              onClick={() => setEditing(true)}
            >
              Configure or rotate key
            </button>
            <button
              type="button"
              ref={validate}
              className={
                connection.status === "unchecked" ||
                connection.status === "invalid"
                  ? "primary"
                  : undefined
              }
              disabled={mutation.busy || revoked || pending}
              onClick={() => void change("validate")}
            >
              Queue validation
            </button>
          </div>
        </>
      )}
    </>
  );
}

export function ConnectionForm({
  actions,
  providers,
  configured,
  connection,
  done,
  cancel,
}: {
  actions: ActionClient;
  providers: Operations["providers"];
  configured: boolean;
  connection: Connection | null;
  done: (saved: Connection) => void;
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
    connection?.models.map(toDraft) ?? [emptyModel()],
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
        return [toDraft(preset)];
      }
      if (rows.length >= 20) return rows;
      return [...rows, toDraft(preset)];
    });
  }
  return (
    <form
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
            inputMicroUsdPerMillion: microUsd(model.input),
            outputMicroUsdPerMillion: microUsd(model.output),
          })),
        };
        const parsed = SaveAgentConnection.safeParse(input);
        if (
          !parsed.success ||
          (isCustomEndpoint && !baseUrl.trim()) ||
          (!isCustomEndpoint && !connection && !apiKey.trim())
        ) {
          setValidationError(
            "Enter a name, an available provider, an endpoint URL for OpenAI-compatible or Ollama connections or an API key for the others, and model IDs with rates between $0 and $1,000 per million tokens.",
          );
          return;
        }
        setValidationError("");
        setApiKey("");
        void mutation.execute("agents.connection.save", parsed.data, (output) =>
          done(AgentConnection.parse(output)),
        );
      }}
    >
      {!configured && (
        <p className="notice warn">
          <span>
            The agent encryption key is not configured, so API keys cannot be
            stored. A keyless Ollama connection can still be saved.
          </span>
        </p>
      )}
      {connection && expectedVersion !== connection.version && (
        <p className="notice warn">
          <span>
            This connection changed while the form was open. Your entries are
            kept. Cancel and reopen the form to load the saved version.
          </span>
        </p>
      )}
      <fieldset className="record-fields" disabled={mutation.busy}>
        <div className="record-field-pair">
          <label>
            Connection name
            <input
              required
              autoFocus
              maxLength={120}
              placeholder="e.g. Production models"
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
                    defaultPreset ? [toDraft(defaultPreset)] : [emptyModel()],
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
        <div>
          <label>
            {connection ? "New API key" : "API key"}
            <input
              required={!connection && !isCustomEndpoint}
              type="password"
              autoComplete="new-password"
              maxLength={4096}
              placeholder={
                connection ? "Leave blank to keep the saved key" : "Paste API key"
              }
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
            />
          </label>
          <p className="record-caption">
            {connection
              ? "Leave blank to keep the saved key, or enter a new one to rotate it."
              : "The key is encrypted on the server and never shown again."}{" "}
            The field clears when you save; if saving fails, enter the key
            again.
          </p>
        </div>
        <h3>Allowed models</h3>
        {curatedModels.length > 0 && (
          <fieldset className="agents-fieldset agents-options">
            <legend>Suggested models</legend>
            {curatedModels.map((preset) => {
              const enabled = selectedIds.has(preset.id);
              return (
                <label key={preset.id} className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={enabled}
                    disabled={enabled && models.length <= 1}
                    onChange={() => toggleCuratedModel(preset)}
                  />
                  <span>
                    {preset.label}{" "}
                    <span className="record-caption">
                      <span className="agents-id">{preset.id}</span> ·{" "}
                      {money(preset.inputMicroUsdPerMillion)} in,{" "}
                      {money(preset.outputMicroUsdPerMillion)} out per 1M ·{" "}
                      {preset.note}
                    </span>
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}
        <p className="record-caption">
          Use the provider’s exact model IDs. Rates are your estimates in US
          dollars per million tokens; the provider’s invoice is authoritative.
        </p>
        <div className="agents-models">
          {models.map((model, index) => (
            <div className="agents-model-row" key={index}>
              <label>
                Model {index + 1}
                <input
                  required
                  aria-label={`Model ${index + 1} ID`}
                  maxLength={120}
                  value={model.id}
                  onChange={(event) => update(index, "id", event.target.value)}
                />
              </label>
              <label>
                Input (USD)
                <input
                  required
                  aria-label={`Model ${index + 1} input rate (USD per 1M tokens)`}
                  type="number"
                  min="0"
                  max="1000"
                  step="any"
                  value={model.input}
                  onChange={(event) =>
                    update(index, "input", event.target.value)
                  }
                />
              </label>
              <label>
                Output (USD)
                <input
                  required
                  aria-label={`Model ${index + 1} output rate (USD per 1M tokens)`}
                  type="number"
                  min="0"
                  max="1000"
                  step="any"
                  value={model.output}
                  onChange={(event) =>
                    update(index, "output", event.target.value)
                  }
                />
              </label>
              <button
                className="icon-button"
                type="button"
                disabled={models.length === 1}
                onClick={() => {
                  setTouchedModels(true);
                  setModels((rows) => rows.filter((_, at) => at !== index));
                }}
                aria-label={`Remove model ${index + 1}`}
                title="Remove model"
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
        <div className="agents-actions">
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
        </div>
        <p className="record-caption">
          A saved change to the key or the models needs validation again before
          the connection is used.
        </p>
      </fieldset>
      {validationError && (
        <p role="alert" className="notice danger">
          <span>{validationError}</span>
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="notice danger">
          <span>
            {sentence(mutation.error)} If the connection changed, cancel and
            reopen the form.
          </span>
        </p>
      )}
      <div className="dialog-actions">
        <button
          className="quiet"
          type="button"
          disabled={mutation.busy}
          onClick={cancel}
        >
          Cancel
        </button>
        <button className="primary" disabled={mutation.busy}>
          {mutation.busy ? "Saving connection…" : "Save provider connection"}
        </button>
      </div>
    </form>
  );
}
