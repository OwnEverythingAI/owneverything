import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  CrmConfigurationState,
  CrmPipelinePreview,
  CrmPipelinePublication,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Trash } from "@phosphor-icons/react/Trash";
import type { Pipeline } from "./use-pipeline.ts";
import { Owen } from "@owneverything/ui";

type State = z.infer<typeof CrmConfigurationState>;
type Preview = z.infer<typeof CrmPipelinePreview>;
const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^([^a-z])/, "s-$1")
    .slice(0, 40) || "stage";

/** Owners edit open stages; won and lost stay fixed in key and probability (ADR 0047). */
export function PipelineSettings({
  actions,
  confirm,
  onPublished,
}: {
  actions: ActionClient;
  confirm?: ConfirmAction | undefined;
  onPublished(): void;
}) {
  const [state, setState] = useState<State | null>(null);
  const [draft, setDraft] = useState<Pipeline | null>(null);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [revertFrom, setRevertFrom] = useState<string | null>(null);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("crm.configuration.get", {})
      .then((value) => {
        if (cancelled) return;
        const parsed = CrmConfigurationState.parse(value);
        setState(parsed);
        setDraft(structuredClone(parsed.pipeline));
        setMapping({});
        setPreview(null);
        setRevertFrom(null);
      })
      .catch((cause) => !cancelled && setError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, reload]);
  // Preview on every edit: removed stages and the deals they still hold.
  useEffect(() => {
    if (!draft) return;
    const timer = setTimeout(() => {
      void actions
        .execute("crm.configuration.preview", { content: draft, stageMapping: cleanMapping() })
        .then((value) => {
          setPreview(CrmPipelinePreview.parse(value));
          setError("");
        })
        .catch((cause) => setError(errorText(cause)));
    }, 250);
    return () => clearTimeout(timer);
  }, [actions, JSON.stringify(draft), JSON.stringify(mapping)]);
  if (!state || !draft)
    return (
      <div className="view-body reading narrow">
        {error ? (
          <p className="notice danger" role="alert">
            {error}
          </p>
        ) : (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading pipeline…
          </p>
        )}
      </div>
    );
  const open = draft.stages.filter((stage) => stage.category === "open");
  const terminal = draft.stages.filter((stage) => stage.category !== "open");
  const removedKeys = new Set(preview?.removedStages.map((s) => s.key) ?? []);
  function cleanMapping() {
    const keys = new Set(draft!.stages.map((s) => s.key));
    return Object.fromEntries(
      Object.entries(mapping).filter(([from, to]) => !keys.has(from) && keys.has(to)),
    );
  }
  function setOpen(stages: Pipeline["stages"]) {
    setDraft({ stages: [...stages, ...terminal] });
    setRevertFrom(null);
    setStatus("");
  }
  function update(index: number, change: Partial<Pipeline["stages"][number]>) {
    setOpen(open.map((stage, i) => (i === index ? { ...stage, ...change } : stage)));
  }
  async function publish() {
    if (!state || !draft) return;
    const revisionId = revertFrom;
    setBusy(true);
    setError("");
    try {
      if (
        !(await confirm?.({
          title: revisionId ? "Revert pipeline?" : "Publish pipeline?",
          message: `${preview?.removedStages.reduce((n, s) => n + s.dealCount, 0) ?? 0} deals in removed stages will move to their mapped stage. Earlier revisions stay in history.`,
          confirmLabel: revisionId ? "Revert" : "Publish",
        }))
      )
        return;
      const action = revisionId ? "crm.configuration.revert" : "crm.configuration.publish";
      const input = revisionId
        ? { revisionId, expectedRevision: state.current?.revision ?? 0, stageMapping: cleanMapping() }
        : { content: draft, expectedRevision: state.current?.revision ?? null, stageMapping: cleanMapping() };
      const fingerprint = JSON.stringify({ action, input });
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: crypto.randomUUID() };
      const result = CrmPipelinePublication.parse(
        await actions.execute(action, input, pending.current.key),
      );
      pending.current = null;
      setStatus(
        `Published revision ${result.revision.revision}. ${result.movedDeals} deal${result.movedDeals === 1 ? "" : "s"} moved.`,
      );
      setReload((n) => n + 1);
      onPublished();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="view-body reading narrow crm-pipeline-settings">
      <section className="module-section" aria-labelledby="crm-pipeline-title">
        <div className="module-section-heading">
          <div>
            <h2 id="crm-pipeline-title">Pipeline stages</h2>
            <p>
              Rename, reorder, add or remove open stages and set their probabilities. Won and lost
              stay last. Deals in a removed stage must be mapped to an open stage before publishing.
            </p>
          </div>
          <span className="badge">
            {state.current ? `Revision ${state.current.revision}` : "Default stages"}
          </span>
        </div>
        <div className="crm-stage-editor-head" aria-hidden="true">
          <span>Label</span>
          <span>Key</span>
          <span>Probability</span>
        </div>
        <ol className="crm-stage-editor">
          {open.map((stage, index) => (
            <li key={index}>
              <input
                aria-label={`Stage ${index + 1} label`}
                value={stage.label}
                maxLength={60}
                onChange={(e) => update(index, { label: e.target.value })}
              />
              <input
                aria-label={`Stage ${index + 1} key`}
                value={stage.key}
                maxLength={40}
                pattern="[a-z][a-z0-9-]*"
                onChange={(e) => update(index, { key: e.target.value })}
              />
              <label className="crm-percent">
                <input
                  aria-label={`Stage ${index + 1} probability`}
                  type="number"
                  min={0}
                  max={100}
                  value={stage.probability}
                  onChange={(e) => update(index, { probability: Math.max(0, Math.min(100, Number(e.target.value))) })}
                />
                %
              </label>
              <button
                type="button"
                className="icon-button"
                aria-label={`Move ${stage.label} up`}
                title="Move up"
                disabled={index === 0}
                onClick={() => {
                  const next = [...open];
                  [next[index - 1], next[index]] = [next[index]!, next[index - 1]!];
                  setOpen(next);
                }}
              >
                <ArrowUp size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove ${stage.label}`}
                title="Remove stage"
                disabled={open.length === 1}
                onClick={() => setOpen(open.filter((_, i) => i !== index))}
              >
                <Trash size={16} aria-hidden="true" />
              </button>
            </li>
          ))}
          {terminal.map((stage) => (
            <li key={stage.key} className="crm-stage-fixed">
              <input
                aria-label={`${stage.category} stage label`}
                value={stage.label}
                maxLength={60}
                onChange={(e) => {
                  setRevertFrom(null);
                  setDraft({
                    stages: draft.stages.map((s) => (s.key === stage.key ? { ...s, label: e.target.value } : s)),
                  });
                }}
              />
              <code>{stage.key}</code>
              <span className="record-caption numeric">{stage.probability}% · fixed</span>
            </li>
          ))}
        </ol>
        <button
          type="button"
          disabled={draft.stages.length >= 20}
          onClick={() => {
            const label = `New stage ${open.length + 1}`;
            let key = slug(label);
            while (draft.stages.some((s) => s.key === key)) key = `${key}-x`;
            setOpen([...open, { key, label, probability: 50, category: "open" }]);
          }}
        >
          Add stage
        </button>
        {preview && preview.removedStages.length > 0 && (
          <fieldset className="crm-stage-mapping">
            <legend>Removed stages</legend>
            {preview.removedStages.map((stage) => (
              <label key={stage.key}>
                {stage.label} · {stage.dealCount} deal{stage.dealCount === 1 ? "" : "s"}
                <select
                  aria-label={`Move deals from ${stage.label}`}
                  value={mapping[stage.key] ?? ""}
                  required={stage.dealCount > 0}
                  onChange={(e) => setMapping({ ...mapping, [stage.key]: e.target.value })}
                >
                  <option value="">{stage.dealCount ? "Choose a stage…" : "No deals to move"}</option>
                  {open
                    .filter((s) => !removedKeys.has(s.key))
                    .map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.label}
                      </option>
                    ))}
                </select>
              </label>
            ))}
          </fieldset>
        )}
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
        {status && (
          <p className="notice" role="status">
            {status}
          </p>
        )}
        <div className="dialog-actions">
          <button className="quiet" type="button" disabled={busy} onClick={() => setReload((n) => n + 1)}>
            Discard changes
          </button>
          <button
            className="primary"
            disabled={busy || !preview || preview.unmappedKeys.length > 0 || !!error}
            onClick={() => void publish()}
          >
            {busy ? "Publishing…" : revertFrom ? "Revert to this revision" : "Publish pipeline"}
          </button>
        </div>
      </section>
      <section className="module-section" aria-labelledby="crm-pipeline-history-title">
        <div className="module-section-heading">
          <h2 id="crm-pipeline-history-title">History</h2>
        </div>
        {state.history.length > 0 ? (
          <ul className="crm-history">
            {state.history.map((revision) => (
              <li key={revision.id}>
                <span>Revision {revision.revision}</span>
                <time dateTime={revision.createdAt}>{formatDateTime(revision.createdAt)}</time>
                {revision.id === state.current?.id ? (
                  <span className="badge accent">Current</span>
                ) : (
                  <button
                    className="quiet"
                    disabled={busy}
                    onClick={() => {
                      // Preview the earlier content so removed stages can be mapped first.
                      const content = revision.content as Pipeline;
                      setDraft(structuredClone(content));
                      setRevertFrom(revision.id);
                      setStatus(`Loaded revision ${revision.revision}. Map any removed stages, then revert.`);
                    }}
                  >
                    Load for revert
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="module-empty">No revisions yet. Publishing the pipeline creates the first one.</p>
        )}
      </section>
    </div>
  );
}
