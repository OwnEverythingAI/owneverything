import { useRef, useState } from "react";
import type { z } from "zod";
import { LabelColor, LabelRecord } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { sentenceCase } from "./workflow-web.ts";

type Label = z.infer<typeof LabelRecord>;
const message = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to save the label";

/** Workspace labels: create, rename, recolor and archive. Labels are never deleted. */
export function LabelManager({
  actions,
  Dialog = "dialog",
  labels,
  onChanged,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
  labels: Label[];
  onChanged(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  if (!actions.permissions.includes("project:write")) return null;
  async function run(action: string, input: unknown, done: string) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      LabelRecord.parse(await actions.execute(action, input, crypto.randomUUID()));
      setStatus(done);
      onChanged();
      return true;
    } catch (cause) {
      setError(message(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button className="quiet" onClick={() => dialog.current?.showModal()}>Labels</button>
      <Dialog ref={dialog} className="record-dialog" aria-labelledby="labels-title" aria-busy={busy}>
        <h2 id="labels-title">Workspace labels</h2>
        <p className="record-caption">
          Labels are shared by every project in this workspace. Archived labels stay on existing tasks but cannot be added again.
        </p>
        <ul className="projects-labels">
          {labels.map((label) => (
            <li key={`${label.id}:${label.version}`}>
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const data = new FormData(event.currentTarget);
                  void run(
                    "projects.label.update",
                    {
                      id: label.id,
                      expectedVersion: label.version,
                      name: String(data.get("name") ?? ""),
                      color: String(data.get("color") ?? "gray"),
                      description: label.description,
                      archived: data.get("archived") === "on",
                    },
                    `Saved ${String(data.get("name"))}.`,
                  );
                }}
              >
                <span
                  className={`projects-label-swatch label-${label.color}`}
                  aria-hidden="true"
                />
                <input name="name" aria-label={`Label name: ${label.name}`} defaultValue={label.name} maxLength={40} required />
                <select name="color" aria-label={`Label color: ${label.name}`} defaultValue={label.color}>
                  {LabelColor.options.map((color) => (
                    <option key={color} value={color}>{sentenceCase(color)}</option>
                  ))}
                </select>
                <label className="checkbox-label">
                  <input type="checkbox" name="archived" defaultChecked={label.archived} />
                  Archived
                </label>
                <button className="quiet" disabled={busy}>Save</button>
              </form>
            </li>
          ))}
          {!labels.length && <li className="record-caption">No labels yet.</li>}
        </ul>
        <form
          className="projects-label-create"
          onSubmit={async (event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const name = String(data.get("name") ?? "");
            if (await run("projects.label.create", { name, color: String(data.get("color") ?? "gray") }, `Created ${name}.`))
              form.reset();
          }}
        >
          <input name="name" aria-label="New label name" placeholder="New label" maxLength={40} required />
          <select name="color" aria-label="New label color" defaultValue="blue">
            {LabelColor.options.map((color) => (
              <option key={color} value={color}>{sentenceCase(color)}</option>
            ))}
          </select>
          <button className="primary" disabled={busy}>Create label</button>
        </form>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        {status && (
          <p role="status" className="record-caption">
            {status}
          </p>
        )}
        <div className="dialog-actions">
          <button className="quiet" type="button" onClick={() => dialog.current?.close()}>Close</button>
        </div>
      </Dialog>
    </>
  );
}
