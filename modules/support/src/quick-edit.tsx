import { useEffect, useRef, useState } from "react";
import { TicketRecord } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { workflowFor, type Desk } from "./desk-model.ts";
import {
  errorText,
  priorities,
  retryKey,
  ticketEdit,
  type Options,
  type Ticket,
} from "./web-data.ts";

export type QuickField = "status" | "assigneeId" | "priority";
const titles = { status: "Status", assigneeId: "Assignee", priority: "Priority" };

/** One-field edit for the focused ticket (s, a, p), saved with its expected version. */
export function QuickEdit({
  actions,
  desk,
  options,
  ticket,
  field,
  Dialog = "dialog",
  onClose,
  onSaved,
}: {
  actions: ActionClient;
  desk: Desk;
  options: Options;
  ticket: Ticket;
  field: QuickField;
  Dialog?: ModulePageProps["Dialog"];
  onClose(): void;
  onSaved(ticket: Ticket): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [value, setValue] = useState(
    String(ticket[field] ?? ""),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const choices: [string, string][] =
    field === "status"
      ? workflowFor(desk, ticket.queue).statuses.map((s) => [s.key, s.name])
      : field === "priority"
        ? Object.entries(priorities)
        : [["", "Unassigned"], ...options.members.map((m): [string, string] => [m.id, m.name])];
  async function save() {
    const input = ticketEdit(
      ticket,
      field === "status"
        ? { status: value }
        : { [field]: field === "assigneeId" ? value || null : value },
    );
    setBusy(true);
    setError("");
    try {
      const saved = TicketRecord.parse(
        await actions.execute(
          "support.ticket.update",
          input,
          retryKey(pending, input),
        ),
      );
      dialog.current?.close();
      onSaved(saved);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      ref={dialog}
      className="record-dialog support-quick-edit"
      aria-labelledby="support-quick-title"
      aria-busy={busy}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2 id="support-quick-title">
          {titles[field]} · {ticket.subject}
        </h2>
        <label>
          {titles[field]}
          <select
            aria-label={`Quick ${titles[field].toLowerCase()}`}
            value={value}
            autoFocus
            disabled={busy || (field === "status" && Boolean(ticket.mergedIntoId))}
            onChange={(event) => setValue(event.target.value)}
          >
            {choices.map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button
            className="quiet"
            type="button"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export const shortcuts: [string, string][] = [
  ["j / k", "Move to the next or previous ticket"],
  ["Enter", "Open the focused ticket"],
  ["s", "Change status"],
  ["a", "Change assignee"],
  ["p", "Change priority"],
  ["m", "Merge the focused ticket into another"],
  ["?", "Show these shortcuts"],
];

export function ShortcutHelp({
  Dialog = "dialog",
  onClose,
}: {
  Dialog?: ModulePageProps["Dialog"];
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <Dialog
      ref={dialog}
      className="record-dialog support-shortcuts"
      aria-labelledby="support-shortcuts-title"
      onClose={onClose}
    >
      <h2 id="support-shortcuts-title">Keyboard shortcuts</h2>
      <p className="record-caption">
        Shortcuts act on the focused row and never fire while you type in a
        field.
      </p>
      <dl>
        {shortcuts.map(([key, label]) => (
          <div key={key}>
            <dt>
              {key.split(" / ").map((part, index) => (
                <span key={part}>
                  {index > 0 && " / "}
                  <kbd>{part}</kbd>
                </span>
              ))}
            </dt>
            <dd>{label}</dd>
          </div>
        ))}
      </dl>
      <div className="dialog-actions">
        <button className="primary" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
