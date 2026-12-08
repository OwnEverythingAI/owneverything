import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { TicketMergeResult, TicketRecord } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { errorText, retryKey, type Ticket } from "./web-data.ts";
import { statusName, type Desk } from "./desk-model.ts";

/** Search loaded-on-demand tickets by subject; never lists merged tickets. */
export function TicketPicker({
  actions,
  desk,
  exclude,
  selected,
  onSelect,
  label,
}: {
  actions: ActionClient;
  desk: Desk;
  exclude: readonly string[];
  selected: Ticket | null;
  onSelect(ticket: Ticket): void;
  label: string;
}) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Ticket[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void actions
        .execute("support.ticket.list", { query, limit: 20 })
        .then((result) => {
          if (!cancelled) {
            setRows(z.array(TicketRecord).parse(result));
            setError("");
          }
        })
        .catch((cause) => {
          if (!cancelled) setError(errorText(cause));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, query]);
  const choices = rows.filter(
    (row) => !exclude.includes(row.id) && !row.mergedIntoId,
  );
  return (
    <div className="support-picker">
      <label>
        {label}
        <input
          aria-label={label}
          value={query}
          maxLength={200}
          placeholder="Search by subject…"
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <ul aria-label="Matching tickets" aria-busy={loading}>
        {choices.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              aria-pressed={selected?.id === row.id}
              onClick={() => onSelect(row)}
            >
              <strong>{row.subject}</strong>
              <small>
                #{row.id.slice(0, 8)} · {row.queue} ·{" "}
                {statusName(desk, row.queue, row.status)}
              </small>
            </button>
          </li>
        ))}
        {!loading && !choices.length && (
          <li className="support-picker-empty">No matching tickets</li>
        )}
      </ul>
    </div>
  );
}

/** Merge `source` into a chosen ticket after an explicit review. */
export function MergeDialog({
  actions,
  desk,
  source,
  Dialog = "dialog",
  onClose,
  onMerged,
}: {
  actions: ActionClient;
  desk: Desk;
  source: Ticket;
  Dialog?: ModulePageProps["Dialog"];
  onClose(): void;
  onMerged(result: z.infer<typeof TicketMergeResult>): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState<Ticket | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  async function merge() {
    if (!target || busy) return;
    const input = {
      sourceId: source.id,
      sourceExpectedVersion: source.version,
      targetId: target.id,
      targetExpectedVersion: target.version,
    };
    setBusy(true);
    setError("");
    try {
      const result = TicketMergeResult.parse(
        await actions.execute(
          "support.ticket.merge",
          input,
          retryKey(pending, input),
        ),
      );
      dialog.current?.close();
      onMerged(result);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      ref={dialog}
      className="record-dialog support-merge-dialog"
      aria-labelledby="support-merge-title"
      aria-busy={busy}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void merge();
        }}
      >
        <h2 id="support-merge-title">Merge “{source.subject}”</h2>
        <p className="record-caption">
          Choose the ticket to keep. This ticket moves to its queue's closed
          status and points to the one you choose; both get an internal note.
          Its notes and links stay here and are referenced from the kept ticket.
          You can unmerge it later. Nothing is sent to the customer.
        </p>
        <TicketPicker
          actions={actions}
          desk={desk}
          exclude={[source.id]}
          selected={target}
          onSelect={setTarget}
          label="Find the ticket to keep"
        />
        {target && (
          <p className="support-merge-summary" role="status">
            Merge <strong>{source.subject}</strong> into{" "}
            <strong>{target.subject}</strong>
          </p>
        )}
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
          <button className="primary" disabled={busy || !target}>
            {busy ? "Merging…" : "Merge into selected ticket"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
