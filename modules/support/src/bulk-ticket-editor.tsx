import { useRef, useState } from "react";
import { z } from "zod";
import { BulkTicketChanges, TicketRecord } from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { statusName, workflowFor, type Desk } from "./desk-model.ts";
import {
  type Ticket,
  type Options,
  priorities,
  errorText,
  retryKey,
} from "./web-data.ts";

export function BulkTicketEditor({
  actions,
  selected,
  options,
  desk,
  Dialog = "dialog",
  clear,
  saved,
}: {
  actions: ActionClient;
  selected: Ticket[];
  options: Options;
  desk: Desk;
  Dialog: ModulePageProps["Dialog"];
  clear(): void;
  saved(count: number): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [review, setReview] = useState<Ticket[]>([]);
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [queue, setQueue] = useState("");
  const [assignee, setAssignee] = useState("keep");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  // Only statuses every selected ticket's queue workflow contains.
  const workflows = [...new Set(review.map((t) => t.queue))].map((queue) =>
    workflowFor(desk, queue),
  );
  const shared = (workflows[0]?.statuses ?? []).filter((status) =>
    workflows.every((w) => w.statuses.some((s) => s.key === status.key)),
  );
  function open() {
    setReview(selected);
    setStatus("");
    setPriority("");
    setQueue("");
    setAssignee("keep");
    setError("");
    pending.current = null;
    dialog.current?.showModal();
  }
  async function apply() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const changes = BulkTicketChanges.parse({
        ...(status ? { status } : {}),
        ...(priority ? { priority } : {}),
        ...(queue.trim() ? { queue: queue.trim() } : {}),
        ...(assignee !== "keep" ? { assigneeId: assignee || null } : {}),
      });
      const input = {
        tickets: review.map((ticket) => ({
          id: ticket.id,
          expectedVersion: ticket.version,
        })),
        changes,
      };
      const result = z
        .array(TicketRecord)
        .parse(
          await actions.execute(
            "support.ticket.bulkUpdate",
            input,
            retryKey(pending, input),
          ),
        );
      pending.current = null;
      dialog.current?.close();
      saved(result.length);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {selected.length > 0 && (
        <div className="work-queue-selection" aria-label="Selected tickets">
          <strong>{selected.length} selected</strong>
          <button onClick={open}>Edit selected tickets</button>
          <button onClick={clear}>Clear ticket selection</button>
          <span>Up to 50 tickets per change</span>
        </div>
      )}
      <Dialog
        ref={dialog}
        className="record-dialog"
        aria-labelledby="bulk-ticket-title"
        aria-busy={busy}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void apply();
          }}
        >
          <h2 id="bulk-ticket-title">Edit {review.length} selected tickets</h2>
          <p className="record-caption">
            Only the fields chosen below will change. Every ticket must match
            its reviewed version; the entire group saves together.
          </p>
          <fieldset className="record-fields" disabled={busy}>
            <label>
              Status
              <select
                aria-label="Bulk ticket status"
                value={status}
                onChange={(event) => setStatus(event.target.value)}
              >
                <option value="">Keep each ticket's status</option>
                {shared.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.name}
                  </option>
                ))}
              </select>
              {workflows.length > 1 && (
                <small>Only statuses shared by every selected queue are listed.</small>
              )}
            </label>
            <label>
              Priority
              <select
                aria-label="Bulk ticket priority"
                value={priority}
                onChange={(event) => setPriority(event.target.value)}
              >
                <option value="">Keep each ticket's priority</option>
                {Object.entries(priorities).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Queue
              <input
                aria-label="Bulk ticket queue"
                value={queue}
                maxLength={80}
                placeholder="Keep each ticket's queue"
                onChange={(event) => setQueue(event.target.value)}
              />
              <small>Leave blank to keep each ticket's queue.</small>
            </label>
            <label>
              Assignee
              <select
                aria-label="Bulk ticket assignee"
                value={assignee}
                onChange={(event) => setAssignee(event.target.value)}
              >
                <option value="keep">Keep each ticket's assignee</option>
                <option value="">Unassigned</option>
                {options.members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </label>
            {!actions.permissions.includes("member:read") && (
              <small>
                Assigning another member requires member-directory access.
              </small>
            )}
          </fieldset>
          <details className="bulk-ticket-review" open>
            <summary>Selected tickets · {review.length}</summary>
            <ul>
              {review.map((ticket) => (
                <li key={ticket.id}>
                  <strong>{ticket.subject}</strong>
                  <small>
                    {statusName(desk, ticket.queue, ticket.status)} · {priorities[ticket.priority]} ·{" "}
                    {ticket.queue} · v{ticket.version}
                  </small>
                </li>
              ))}
            </ul>
          </details>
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
            <button
              className="primary"
              disabled={
                busy ||
                (!status && !priority && !queue.trim() && assignee === "keep")
              }
            >
              {busy ? "Applying…" : `Apply to ${review.length} tickets`}
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
