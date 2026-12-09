import { useEffect, useRef, useState } from "react";
import { TicketRecord } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { workflowFor, type Desk } from "./desk-model.ts";
import {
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
  const select = useRef<HTMLSelectElement>(null);
  const [value, setValue] = useState(
    String(ticket[field] ?? ""),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    // Opening focuses the panel's first control; start on the field instead.
    select.current?.focus();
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
      className="record-dialog"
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
          Change {titles[field].toLowerCase()}
        </h2>
        <p>{ticket.subject}</p>
        <fieldset className="record-fields">
          <label>
            {titles[field]}
            <select
              ref={select}
              aria-label={`Quick ${titles[field].toLowerCase()}`}
              value={value}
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
        </fieldset>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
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

/** Each shortcut, its description, and whether it changes a ticket. */
const shortcuts: [string, string, boolean][] = [
  ["j / k", "Move to the next or previous ticket", false],
  ["Enter", "Open the focused ticket", false],
  ["s", "Change status", true],
  ["a", "Change assignee", true],
  ["p", "Change priority", true],
  ["m", "Merge the focused ticket into another", true],
  ["?", "Show these shortcuts", false],
];

export function ShortcutHelp({
  Dialog = "dialog",
  canWrite,
  onClose,
}: {
  Dialog?: ModulePageProps["Dialog"];
  /** Members who cannot edit tickets see only the shortcuts that work for them. */
  canWrite: boolean;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    close.current?.focus();
  }, []);
  return (
    <Dialog
      ref={dialog}
      className="record-dialog support-shortcuts"
      aria-labelledby="support-shortcuts-title"
      onClose={onClose}
    >
      <h2 id="support-shortcuts-title">Keyboard shortcuts</h2>
      <dl>
        {shortcuts
          .filter(([, , writes]) => canWrite || !writes)
          .map(([key, label]) => (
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
      <p className="record-caption">
        Shortcuts act on the focused row and are ignored while you type in a
        field.
      </p>
      <div className="dialog-actions">
        <button
          ref={close}
          className="quiet"
          type="button"
          onClick={() => dialog.current?.close()}
        >
          Close
        </button>
      </div>
    </Dialog>
  );
}
