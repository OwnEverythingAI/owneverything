import { Lightning } from "@phosphor-icons/react/Lightning";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  AutomationCatalog,
  AutomationPreview,
  AutomationRun,
  AutomationsState,
  ExternalAppCatalogState,
  isIntegrationPackV2,
  type AutomationCondition,
  type AutomationDraft,
  type AutomationFieldInfo,
  type AutomationInputMapping,
  type AutomationsConfiguration,
  type IntegrationStarterRecipe,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps, WebModule } from "@owneverything/core/web";
import { manifest } from "./index.ts";
import {
  automationDraftFromStarterRecipe,
  checkAutomation,
  starterRecipeDraftForEditor,
} from "./rules.ts";
import "./automations.css";

export { automationDraftFromStarterRecipe, starterRecipeDraftForEditor };

type State = z.infer<typeof AutomationsState>;
type Catalog = z.infer<typeof AutomationCatalog>;
type Run = z.infer<typeof AutomationRun>;
type Operator = AutomationCondition["operator"];
interface AvailableStarterRecipe {
  readonly appSlug: string;
  readonly appName: string;
  readonly recipe: IntegrationStarterRecipe;
}

const isExternalIdentifier = (name: string) => name.startsWith("ext.");
function formatExternalLabel(canonical: string): string {
  const parts = canonical.split(".");
  if (parts.length < 3) return canonical;
  const appSlug = parts[1]!;
  const detail = parts.slice(2).join(".");
  return `${appSlug} · ${detail} (${canonical})`;
}
const operators: { value: Operator; label: string }[] = [
  { value: "equals", label: "equals" },
  { value: "notEquals", label: "does not equal" },
  { value: "greaterThan", label: "is greater than" },
  { value: "lessThan", label: "is less than" },
  { value: "in", label: "is one of" },
];

/** Literal text typed by a person, read according to the field's declared JSON types. */
function coerce(text: string, types: readonly string[]): string | number | boolean | null {
  if (types.includes("boolean") && (text === "true" || text === "false"))
    return text === "true";
  if (
    (types.includes("number") || types.includes("integer")) &&
    text.trim() !== "" &&
    Number.isFinite(Number(text))
  )
    return Number(text);
  if (text === "" && types.includes("null")) return null;
  return text;
}
const show = (value: unknown) =>
  value === null || value === undefined ? "" : String(value);
const types = (fields: readonly AutomationFieldInfo[] | undefined, name: string) =>
  fields?.find((f) => f.name === name)?.types ?? [];

function blank(): AutomationDraft {
  return {
    id: crypto.randomUUID(),
    name: "",
    enabled: true,
    event: "",
    conditions: [],
    action: "",
    input: [],
  };
}
const draftOf = (content: AutomationsConfiguration): AutomationDraft[] =>
  content.automations.map(({ responsibleMemberId: _, ...draft }) => draft);

function AutomationsPage({ actions, Dialog = "dialog", confirm }: ModulePageProps) {
  const [state, setState] = useState<State | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [log, setLog] = useState<Run[]>([]);
  const [starterRecipes, setStarterRecipes] = useState<AvailableStarterRecipe[]>([]);
  const [editing, setEditing] = useState<AutomationDraft | null>(null);
  const [preview, setPreview] = useState<z.infer<typeof AutomationPreview> | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const canPublish = !!actions?.permissions.includes("configuration:publish");
  const canListExternalApps = !!actions?.permissions.includes("app:manage");

  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setBusy(true);
    const externalAppsPromise = canListExternalApps
      ? actions.execute("workspace.externalApp.list", {}).catch(() => null)
      : Promise.resolve(null);
    Promise.all([
      actions.execute("automations.configuration.get", {}),
      actions.execute("automations.catalog", {}),
      actions.execute("automations.run.list", {}),
      externalAppsPromise,
    ])
      .then(([s, c, r, extApps]) => {
        if (cancelled) return;
        setState(AutomationsState.parse(s));
        setCatalog(AutomationCatalog.parse(c));
        setLog(z.array(AutomationRun).parse(r));
        const parsedApps = extApps
          ? ExternalAppCatalogState.safeParse(extApps)
          : null;
        const recipes: AvailableStarterRecipe[] = [];
        if (parsedApps?.success) {
          for (const app of parsedApps.data.apps) {
            if (!app.enabled || !isIntegrationPackV2(app.manifest)) continue;
            for (const recipe of app.manifest.starterRecipes ?? []) {
              if (recipe.kind === "automation") {
                recipes.push({
                  appSlug: app.slug,
                  appName: app.name,
                  recipe,
                });
              }
            }
          }
        }
        setStarterRecipes(recipes);
      })
      .catch((cause) => !cancelled && setError(message(cause)))
      .finally(() => !cancelled && setBusy(false));
    return () => {
      cancelled = true;
    };
  }, [actions, canListExternalApps, revision]);

  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (cause) {
      setError(message(cause));
    } finally {
      setBusy(false);
    }
  }
  /** One retry key per distinct request, so a repeated click reuses the receipt. */
  async function mutate(client: ActionClient, action: string, input: unknown) {
    const fingerprint = JSON.stringify({ action, input });
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    await client.execute(action, input, pending.current.key);
    pending.current = null;
    setRevision((v) => v + 1);
  }
  const withEdit = (draft: AutomationDraft): AutomationDraft[] => {
    const all = state ? draftOf(state.content) : [];
    return all.some((a) => a.id === draft.id)
      ? all.map((a) => (a.id === draft.id ? draft : a))
      : [...all, draft];
  };
  function publish(automations: AutomationDraft[]) {
    if (!actions || !state) return Promise.resolve();
    return mutate(actions, "automations.configuration.publish", {
      content: { automations },
      expectedRevision: state.current?.revision ?? null,
    });
  }

  const memberName = (id: string) =>
    state?.members.find((m) => m.id === id)?.name ?? "Former member";
  const stat = (automationId: string) =>
    state?.stats.find(
      (s) => s.automationId === automationId && s.revisionId === state.current?.id,
    );
  const nameOf = (automationId: string) =>
    state?.content.automations.find((a) => a.id === automationId)?.name ??
    "Removed automation";

  return (
    <section className="module-page automations-page" aria-labelledby="automations-title">
      <div className="page-heading">
        <div>
          <h1 id="automations-title">Automations</h1>
          <p>
            When a saved event happens, run one action. Automations react to
            events only; there are no schedules or time-based triggers.
          </p>
        </div>
      </div>
      {!actions ? (
        <p>
          Sign in to view and publish automations. This preview contains no
          saved rules.
        </p>
      ) : (
        <>
          <div className="module-section-heading">
            <div>
              <h2>Published automations</h2>
              <p>
                Each automation runs with the current permissions of its
                responsible member. If that person loses access, runs fail and
                are recorded below.
              </p>
            </div>
            <div className="automation-toolbar">
              <button className="quiet" disabled={busy} onClick={() => setRevision((v) => v + 1)}>
                Refresh
              </button>
              {canPublish && (
                <button
                  className="primary"
                  disabled={busy || !state || !catalog}
                  onClick={() => {
                    setEditing(blank());
                    setPreview(null);
                    dialog.current?.showModal();
                  }}
                >
                  New automation
                </button>
              )}
            </div>
          </div>
          {error && <p role="alert">{error}</p>}
          {busy && (
            <p role="status" className="module-status">
              Loading automations…
            </p>
          )}
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Automation</th>
                  <th>When → then</th>
                  <th>Responsible</th>
                  <th>Runs (this revision)</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {state?.content.automations.map((a) => {
                  const s = stat(a.id);
                  return (
                    <tr key={a.id}>
                      <td>
                        {canPublish ? (
                          <button
                            className="record-link"
                            onClick={() => {
                              const { responsibleMemberId: _, ...draft } = a;
                              setEditing(draft);
                              setPreview(null);
                              dialog.current?.showModal();
                            }}
                          >
                            {a.name}
                          </button>
                        ) : (
                          a.name
                        )}
                      </td>
                      <td>
                        <code>{a.event}</code> → <code>{a.action}</code>
                        {(isExternalIdentifier(a.event) ||
                          isExternalIdentifier(a.action)) && (
                          <>
                            {" "}
                            <span className="label-chip label-blue">External</span>
                          </>
                        )}
                        {a.conditions.length > 0 &&
                          ` · ${a.conditions.length} condition${a.conditions.length === 1 ? "" : "s"}`}
                      </td>
                      <td>{memberName(a.responsibleMemberId)}</td>
                      <td>
                        {s ? `${s.runs} run${s.runs === 1 ? "" : "s"}, ${s.failures} failed` : "No runs"}
                        {s?.lastError && <div className="automation-error">Last error: {s.lastError}</div>}
                      </td>
                      <td className="automation-status">
                        {a.enabled ? "Enabled" : "Disabled"}{" "}
                        {canPublish && (
                          <button
                            className={a.enabled ? "danger" : undefined}
                            disabled={busy}
                            onClick={() =>
                              void perform(() =>
                                publish(
                                  draftOf(state.content).map((d) =>
                                    d.id === a.id ? { ...d, enabled: !d.enabled } : d,
                                  ),
                                ),
                              )
                            }
                          >
                            {a.enabled ? "Disable" : "Enable"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {state && !state.content.automations.length && !busy && (
            <p className="module-empty">No automations are published.</p>
          )}

          {starterRecipes.length > 0 && (
            <section
              className="module-section"
              aria-labelledby="automation-recipes-title"
            >
              <div className="module-section-heading">
                <div>
                  <h2 id="automation-recipes-title">
                    Integration starter recipes
                  </h2>
                  <p>
                    Bundled automation templates from installed integration
                    packs. Starter recipes install disabled until you review and
                    enable them.
                  </p>
                </div>
              </div>
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Integration</th>
                      <th>Recipe</th>
                      <th>When → then</th>
                      {canPublish && <th>Action</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {starterRecipes.map(({ appSlug, appName, recipe }) => {
                      const draftPreview = starterRecipeDraftForEditor(recipe);
                      let readyDraft: AutomationDraft | null = null;
                      if (catalog) {
                        try {
                          const candidate =
                            automationDraftFromStarterRecipe(recipe);
                          if (checkAutomation(candidate, catalog).issues.length === 0) {
                            readyDraft = candidate;
                          }
                        } catch {
                          readyDraft = null;
                        }
                      }
                      return (
                        <tr key={`${appSlug}:${recipe.id}`}>
                          <td>
                            <span className="label-chip label-blue">
                              {appName}
                            </span>
                          </td>
                          <td>
                            <strong>{recipe.name}</strong>
                            {recipe.description && (
                              <div>{recipe.description}</div>
                            )}
                          </td>
                          <td>
                            {draftPreview.event ? (
                              <code>{draftPreview.event}</code>
                            ) : (
                              "Choose event"
                            )}{" "}
                            →{" "}
                            {draftPreview.action ? (
                              <code>{draftPreview.action}</code>
                            ) : (
                              "Choose action"
                            )}
                          </td>
                          {canPublish && (
                            <td>
                              <div className="automation-toolbar">
                                {readyDraft && (
                                  <button
                                    disabled={busy || !state}
                                    onClick={() =>
                                      void perform(() =>
                                        publish([
                                          ...draftOf(state!.content),
                                          automationDraftFromStarterRecipe(
                                            recipe,
                                          ),
                                        ]),
                                      )
                                    }
                                  >
                                    Install (disabled)
                                  </button>
                                )}
                                <button
                                  className="quiet"
                                  disabled={busy || !state || !catalog}
                                  onClick={() => {
                                    setEditing(
                                      starterRecipeDraftForEditor(recipe),
                                    );
                                    setPreview(null);
                                    dialog.current?.showModal();
                                  }}
                                >
                                  Customize
                                </button>
                              </div>
                            </td>
                          )}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section className="module-section" aria-labelledby="automation-runs-title">
          <div className="module-section-heading">
            <div>
              <h2 id="automation-runs-title">Run log</h2>
              <p>Outcomes for events delivered under the current revision.</p>
            </div>
          </div>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>When</th>
                  <th>Automation</th>
                  <th>Event</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {log.map((run) => (
                  <tr key={run.id}>
                    <td>{new Date(run.updatedAt).toLocaleString()}</td>
                    <td>{nameOf(run.automationId)}</td>
                    <td>
                      <code>{run.eventType}</code>
                    </td>
                    <td>
                      {run.outcome === "succeeded" ? "Succeeded" : "Failed"}
                      {run.attempts > 1 && ` after ${run.attempts} attempts`}
                      {run.error && <div className="automation-error">{run.error}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!log.length && !busy && (
            <p className="module-empty">No runs recorded yet.</p>
          )}
          </section>

          <section className="module-section" aria-labelledby="automation-history-title">
          <div className="module-section-heading">
            <div>
              <h2 id="automation-history-title">Publication history</h2>
              <p>
                {state?.current
                  ? `Current revision: ${state.current.revision}`
                  : "No published revision."}
              </p>
            </div>
          </div>
          <ol className="automation-history">
            {state?.history.map((r) => (
              <li key={r.id}>
                Revision {r.revision} · {new Date(r.createdAt).toLocaleString()}
                {canPublish && r.id !== state.current?.id && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      void perform(async () => {
                        if (
                          confirm &&
                          !(await confirm({
                            title: `Revert to revision ${r.revision}?`,
                            message:
                              "This publishes the earlier rules as a new revision. Changed rules become your responsibility.",
                            confirmLabel: "Revert",
                          }))
                        )
                          return;
                        await mutate(actions, "automations.configuration.revert", {
                          revisionId: r.id,
                          expectedRevision: state.current?.revision ?? null,
                        });
                      })
                    }
                  >
                    Revert to revision {r.revision}
                  </button>
                )}
              </li>
            ))}
          </ol>
          </section>

          <Dialog
            ref={dialog}
            aria-label="Edit automation"
            aria-busy={busy}
            onCancel={(e) => {
              if (busy) e.preventDefault();
            }}
          >
            {editing && catalog && (
              <AutomationForm
                draft={editing}
                catalog={catalog}
                preview={preview}
                busy={busy}
                error={error}
                onChange={(next) => {
                  setEditing(next);
                  setPreview(null);
                }}
                onPreview={() =>
                  void perform(async () => {
                    const result = AutomationPreview.parse(
                      await actions.execute("automations.configuration.preview", {
                        automations: withEdit(editing),
                      }),
                    );
                    setPreview(result);
                  })
                }
                onPublish={() =>
                  void perform(async () => {
                    await publish(withEdit(editing));
                    dialog.current?.close();
                    setEditing(null);
                  })
                }
                onRemove={
                  state?.content.automations.some((a) => a.id === editing.id)
                    ? () =>
                        void perform(async () => {
                          await publish(
                            draftOf(state!.content).filter((a) => a.id !== editing.id),
                          );
                          dialog.current?.close();
                          setEditing(null);
                        })
                    : undefined
                }
                onClose={() => dialog.current?.close()}
              />
            )}
          </Dialog>
        </>
      )}
    </section>
  );
}

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : "Unable to load automations";
}

function AutomationForm({
  draft,
  catalog,
  preview,
  busy,
  error,
  onChange,
  onPreview,
  onPublish,
  onRemove,
  onClose,
}: {
  draft: AutomationDraft;
  catalog: Catalog;
  preview: z.infer<typeof AutomationPreview> | null;
  busy: boolean;
  error: string;
  onChange(next: AutomationDraft): void;
  onPreview(): void;
  onPublish(): void;
  onRemove: (() => void) | undefined;
  onClose(): void;
}) {
  const event = catalog.events.find((e) => e.type === draft.event);
  const action = catalog.actions.find((a) => a.name === draft.action);
  const workspaceEvents = catalog.events.filter((e) => !isExternalIdentifier(e.type));
  const externalEvents = catalog.events.filter((e) => isExternalIdentifier(e.type));
  const workspaceActions = catalog.actions.filter((a) => !isExternalIdentifier(a.name));
  const externalActions = catalog.actions.filter((a) => isExternalIdentifier(a.name));
  const report = preview?.automations.find((a) => a.id === draft.id);
  const setCondition = (index: number, next: AutomationCondition) =>
    onChange({
      ...draft,
      conditions: draft.conditions.map((c, i) => (i === index ? next : c)),
    });
  const setInput = (index: number, next: AutomationInputMapping) =>
    onChange({ ...draft, input: draft.input.map((m, i) => (i === index ? next : m)) });
  return (
    <form
      className="record-edit-form automation-form"
      onSubmit={(e) => {
        e.preventDefault();
        onPreview();
      }}
    >
      <h2>{draft.name || "New automation"}</h2>
      <p>
        One event, optional conditions that must all match, and one action.
        Changes take effect for events that happen after publication.
      </p>
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Name
          <input
            required
            maxLength={120}
            value={draft.name}
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          When this event happens
          <select
            required
            value={draft.event}
            onChange={(e) => onChange({ ...draft, event: e.target.value, conditions: [] })}
          >
            <option value="">Choose an event</option>
            {externalEvents.length > 0 ? (
              <>
                <optgroup label="Workspace events">
                  {workspaceEvents.map((e) => (
                    <option key={e.type} value={e.type}>
                      {e.type}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="External integrations">
                  {externalEvents.map((e) => (
                    <option key={e.type} value={e.type}>
                      {formatExternalLabel(e.type)}
                    </option>
                  ))}
                </optgroup>
              </>
            ) : (
              catalog.events.map((e) => (
                <option key={e.type} value={e.type}>
                  {e.type}
                </option>
              ))
            )}
          </select>
        </label>
        <fieldset>
          <legend>Only if all of these match</legend>
          {draft.conditions.map((condition, index) => (
            <div className="automation-row" key={index}>
              <select
                aria-label={`Condition ${index + 1} field`}
                value={condition.field}
                onChange={(e) => setCondition(index, { ...condition, field: e.target.value })}
              >
                {event?.fields.map((f) => (
                  <option key={f.name} value={f.name}>
                    {f.name}
                  </option>
                ))}
              </select>
              <select
                aria-label={`Condition ${index + 1} comparison`}
                value={condition.operator}
                onChange={(e) => {
                  const operator = e.target.value as Operator;
                  const field = condition.field;
                  setCondition(
                    index,
                    operator === "in"
                      ? { field, operator, values: [""] }
                      : operator === "greaterThan" || operator === "lessThan"
                        ? { field, operator, value: 0 }
                        : { field, operator, value: "" },
                  );
                }}
              >
                {operators.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <input
                aria-label={`Condition ${index + 1} value`}
                placeholder={condition.operator === "in" ? "Comma-separated values" : "Value"}
                value={
                  condition.operator === "in"
                    ? condition.values.join(", ")
                    : show(condition.value)
                }
                onChange={(e) => {
                  const fieldTypes = types(event?.fields, condition.field);
                  if (condition.operator === "in")
                    setCondition(index, {
                      ...condition,
                      values: e.target.value.split(",").map((v) => {
                        const value = coerce(v.trim(), fieldTypes);
                        return typeof value === "number" ? value : String(value ?? "");
                      }),
                    });
                  else if (
                    condition.operator === "greaterThan" ||
                    condition.operator === "lessThan"
                  )
                    setCondition(index, { ...condition, value: Number(e.target.value) });
                  else
                    setCondition(index, {
                      field: condition.field,
                      operator: condition.operator as "equals" | "notEquals",
                      value: coerce(e.target.value, fieldTypes),
                    });
                }}
              />
              <button
                className="danger"
                type="button"
                onClick={() =>
                  onChange({
                    ...draft,
                    conditions: draft.conditions.filter((_, i) => i !== index),
                  })
                }
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={!event?.fields.length || draft.conditions.length >= 10}
            onClick={() =>
              onChange({
                ...draft,
                conditions: [
                  ...draft.conditions,
                  { field: event!.fields[0]!.name, operator: "equals", value: "" },
                ],
              })
            }
          >
            Add condition
          </button>
        </fieldset>
        <label>
          Then run this action
          <select
            required
            value={draft.action}
            onChange={(e) => {
              const next = catalog.actions.find((a) => a.name === e.target.value);
              onChange({
                ...draft,
                action: e.target.value,
                // Start with every required input so the mapping is complete.
                input: (next?.properties ?? [])
                  .filter((p) => p.required)
                  .map((p) => ({ property: p.name, value: "" })),
              });
            }}
          >
            <option value="">Choose an action</option>
            {externalActions.length > 0 ? (
              <>
                <optgroup label="Workspace actions">
                  {workspaceActions.map((a) => (
                    <option key={a.name} value={a.name}>
                      {a.name}
                      {a.mutation ? "" : " (read only)"}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="External integration tools">
                  {externalActions.map((a) => (
                    <option key={a.name} value={a.name}>
                      {formatExternalLabel(a.name)}
                    </option>
                  ))}
                </optgroup>
              </>
            ) : (
              catalog.actions.map((a) => (
                <option key={a.name} value={a.name}>
                  {a.name}
                  {a.mutation ? "" : " (read only)"}
                </option>
              ))
            )}
          </select>
        </label>
        {action && (
          <p>
            {action.description}
            {isExternalIdentifier(action.name)
              ? " Queues an asynchronous external integration execution via workspace.externalTool.invoke."
              : ""}
          </p>
        )}
        <fieldset>
          <legend>Action input</legend>
          {draft.input.map((mapping, index) => (
            <div className="automation-row" key={index}>
              <select
                aria-label={`Input ${index + 1} property`}
                value={mapping.property}
                onChange={(e) => setInput(index, { ...mapping, property: e.target.value })}
              >
                {action?.properties.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}
                    {p.required ? " (required)" : ""}
                  </option>
                ))}
              </select>
              <select
                aria-label={`Input ${index + 1} source`}
                value={"field" in mapping ? `field:${mapping.field}` : "literal"}
                onChange={(e) =>
                  setInput(
                    index,
                    e.target.value === "literal"
                      ? { property: mapping.property, value: "" }
                      : { property: mapping.property, field: e.target.value.slice(6) },
                  )
                }
              >
                <option value="literal">Fixed value</option>
                {event?.fields.map((f) => (
                  <option key={f.name} value={`field:${f.name}`}>
                    Event field {f.name}
                  </option>
                ))}
              </select>
              {!("field" in mapping) && (
                <input
                  aria-label={`Input ${index + 1} value`}
                  value={show(mapping.value)}
                  onChange={(e) =>
                    setInput(index, {
                      property: mapping.property,
                      value: coerce(e.target.value, types(action?.properties, mapping.property)),
                    })
                  }
                />
              )}
              <button
                className="danger"
                type="button"
                onClick={() =>
                  onChange({ ...draft, input: draft.input.filter((_, i) => i !== index) })
                }
              >
                Remove
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={!action?.properties.length || draft.input.length >= 30}
            onClick={() =>
              onChange({
                ...draft,
                input: [...draft.input, { property: action!.properties[0]!.name, value: "" }],
              })
            }
          >
            Add input
          </button>
        </fieldset>
        <label className="automation-check">
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => onChange({ ...draft, enabled: e.target.checked })}
          />
          Enabled
        </label>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {report && (
        <section aria-label="Preview" className="automation-preview">
          <h3>{report.issues.length ? "Needs changes" : "Ready to publish"}</h3>
          <ul>
            <li>
              Event {report.event.type || "(none)"}: {report.event.resolved ? "found" : "not found"}
            </li>
            <li>
              Action {report.action.name || "(none)"}:{" "}
              {report.action.resolved ? "found" : "not found"}
            </li>
            {report.conditions.map((c, i) => (
              <li key={`c${i}`}>
                Condition on {c.field}: {c.resolved ? "resolves" : "does not resolve"}
              </li>
            ))}
            {report.input.map((m, i) => (
              <li key={`m${i}`}>
                {m.property} ← {m.source === "literal" ? "fixed value" : m.source}:{" "}
                {m.resolved ? "maps" : "does not map"}
              </li>
            ))}
            <li>
              Runs as {report.responsibleMember.name ?? "an unknown member"}
              {report.responsibleMember.permitted ? "" : " (currently lacks the action's permission)"}
            </li>
          </ul>
          {report.issues.length > 0 && (
            <ul role="alert">
              {report.issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          )}
        </section>
      )}
      <div className="record-form-actions">
        <button disabled={busy}>Validate and preview</button>
        <button
          type="button"
          className="primary"
          disabled={busy || !preview?.valid}
          onClick={onPublish}
        >
          Publish
        </button>
        {onRemove && (
          <button className="danger" type="button" disabled={busy} onClick={onRemove}>
            Remove and publish
          </button>
        )}
        <button className="quiet" type="button" disabled={busy} onClick={onClose}>
          Close
        </button>
      </div>
    </form>
  );
}

export const webModule = {
  manifest,
  title: "Automations",
  icon: Lightning,
  description: "Typed event-to-action rules.",
  component: AutomationsPage,
} satisfies WebModule;
