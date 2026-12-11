import { useEffect, useRef, useState } from "react";
import { TaskSearchResult, type TaskSearchRow } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type RecordNavigation,
} from "@owneverything/core/web";
import type { z } from "zod";
import type { Options, Ticket } from "./web-data.ts";
import { Owen } from "@owneverything/ui";

type Row = z.infer<typeof TaskSearchRow>;
const today = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
};

/**
 * Tasks that reference this ticket. Support never reads Projects tables: it
 * uses the public task search and create actions with a record reference
 * (ADRs 0002, 0046). The references stay on tasks if Projects is disabled.
 */
export function LinkedTasks({
  ticket,
  actions,
  options,
  records,
  Heading,
}: {
  ticket: Ticket;
  actions: ActionClient;
  options: Options;
  records: RecordNavigation;
  Heading: "h2" | "h4";
}) {
  const reference = { module: "support", type: "ticket", id: ticket.id };
  const canRead = actions.permissions.includes("project:read");
  const canCreate = actions.permissions.includes("project:write") && options.projects.length > 0;
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(canRead);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [status, setStatus] = useState("");
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    if (!canRead) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setUnavailable(false);
    void actions
      .execute("projects.task.search", {
        reference,
        includeCompleted: true,
        sort: "number",
        limit: 50,
        today: today(),
      })
      .then((value) => {
        if (!cancelled) setRows(TaskSearchResult.parse(value).rows);
      })
      .catch((cause) => {
        if (cancelled) return;
        if (/unknown action/i.test(errorText(cause))) setUnavailable(true);
        else setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, ticket.id, canRead, reload]);
  if (!canRead) return null;
  return (
    <section className="task-relations" aria-label="Linked tasks">
      <div className="support-section-head">
        <Heading>Linked tasks</Heading>
        {canCreate && !creating && (
          <button className="quiet" onClick={() => setCreating(true)}>
            Create linked task
          </button>
        )}
      </div>
      {loading ? (
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading linked tasks…
        </p>
      ) : rows.length ? (
        <ul>
          {rows.map((row) => (
            <li key={row.id}>
              <button
                className="record-related-link"
                onClick={() => records.open({ module: "projects", type: "task", id: row.id })}
              >
                <span
                  className={`status-dot status-category-${row.statusCategory}`}
                  aria-hidden="true"
                />
                <span className="task-identifier">{row.identifier}</span>
                <span>{row.title}</span>
                <small>{row.statusName}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        !error &&
        !unavailable &&
        !creating && (
          <p className="module-empty">No tasks link to this ticket yet.</p>
        )
      )}
      {unavailable && (
        <p role="status" className="notice">
          Projects is not enabled. Existing task links are kept and reappear
          when it is enabled again.
        </p>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {status && (
        <p role="status" className="notice success">
          {status}
        </p>
      )}
      {canCreate && creating && (
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            const data = new FormData(event.currentTarget);
            const input = {
              projectId: String(data.get("projectId") ?? ""),
              title: String(data.get("title") ?? "").trim(),
              description: String(data.get("description") ?? ""),
              references: [reference],
            };
            const fingerprint = JSON.stringify(input);
            if (pending.current?.fingerprint !== fingerprint)
              pending.current = { fingerprint, key: crypto.randomUUID() };
            setBusy(true);
            setError("");
            try {
              const created = (await actions.execute("projects.task.create", input, pending.current.key)) as {
                identifier?: string;
              };
              pending.current = null;
              setCreating(false);
              setStatus(`Created ${created.identifier ?? "task"} linked to this ticket.`);
              setReload((value) => value + 1);
            } catch (cause) {
              setError(errorText(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset className="record-fields" disabled={busy}>
            <label>
              Task title
              <input name="title" aria-label="Linked task title" required maxLength={200} defaultValue={ticket.subject} />
            </label>
            <label>
              Project
              <select
                name="projectId"
                aria-label="Linked task project"
                defaultValue={ticket.projectId ?? options.projects[0]?.id}
                required
              >
                {options.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Description
              <textarea
                name="description"
                aria-label="Linked task description"
                maxLength={4000}
                defaultValue={`From support ticket: ${ticket.subject}`}
              />
            </label>
          </fieldset>
          <div className="support-form-actions">
            <button className="quiet" type="button" disabled={busy} onClick={() => setCreating(false)}>
              Cancel
            </button>
            <button disabled={busy}>
              {busy ? "Creating…" : "Create task"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
