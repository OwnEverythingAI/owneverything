import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { ReminderPage } from "@owneverything/contracts";
import { errorText, formatDay, type ModulePageProps } from "@owneverything/core/web";
import "./crm.css";

type Reminder = z.infer<typeof ReminderPage>["rows"][number];
const localToday = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

/** CRM's Home view: open next-step reminders assigned to the viewer. */
export function CrmHome({ actions, records }: ModulePageProps) {
  const [rows, setRows] = useState<Reminder[]>([]);
  const [cursor, setCursor] = useState<z.infer<typeof ReminderPage>["nextCursor"]>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const keys = useRef(new Map<string, string>());
  const canRead = !!actions?.permissions.includes("activity:read");
  const canWrite = !!actions?.permissions.includes("activity:write");
  async function load(after?: typeof cursor) {
    if (!actions || !canRead) return;
    setLoading(true);
    setError("");
    try {
      const page = ReminderPage.parse(
        await actions.execute("crm.reminder.list", { limit: 25, ...(after ? { cursor: after } : {}) }),
      );
      setRows((previous) => (after ? [...previous, ...page.rows] : page.rows));
      setCursor(page.nextCursor);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [actions, records?.revision]);
  if (!actions)
    return <p className="module-empty">Next steps are available in a signed-in workspace.</p>;
  if (!canRead) return <p className="module-empty">You do not have access to CRM activity.</p>;
  const today = localToday();
  async function complete(reminder: Reminder) {
    if (!actions) return;
    setBusy(reminder.id);
    setError("");
    const key = keys.current.get(reminder.id) ?? crypto.randomUUID();
    keys.current.set(reminder.id, key);
    try {
      await actions.execute(
        "crm.activity.complete",
        { id: reminder.id, expectedVersion: reminder.version, completed: true },
        key,
      );
      keys.current.delete(reminder.id);
      setRows((previous) => previous.filter((row) => row.id !== reminder.id));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(null);
    }
  }
  const overdue = rows.filter(
    (row) => row.content.kind === "reminder" && row.content.dueDate < today,
  ).length;
  return (
    <section className="crm-home" aria-label="CRM next steps">
      <div className="tab-summary">
        <p role="status">
          {loading && !rows.length
            ? "Loading next steps…"
            : `${rows.length}${cursor ? "+" : ""} open${overdue ? ` · ${overdue} overdue` : ""}`}
        </p>
        <a className="button-link" href="/crm">
          Open CRM
        </a>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {rows.length > 0 && (
        <div className="table-scroll">
          <table className="list-table">
            <thead>
              <tr>
                {canWrite && (
                  <th className="select-col">
                    <span className="sr-only">Done</span>
                  </th>
                )}
                <th>Next step</th>
                <th>Record</th>
                <th>Due</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((reminder) => {
                const body = reminder.content.kind === "reminder" ? reminder.content.body : "";
                const due = reminder.content.kind === "reminder" ? reminder.content.dueDate : "";
                const state = due < today ? "overdue" : due === today ? "today" : "upcoming";
                return (
                  <tr key={reminder.id}>
                    {canWrite && (
                      <td className="select-col">
                        <label>
                          <input
                            type="checkbox"
                            checked={busy === reminder.id}
                            aria-label={`Mark done: ${body}`}
                            disabled={busy === reminder.id}
                            onChange={() => void complete(reminder)}
                          />
                        </label>
                      </td>
                    )}
                    <td className="crm-home-step">{body}</td>
                    <td className="crm-home-record">
                      {records && reminder.subjectName ? (
                        <button
                          type="button"
                          className="record-link"
                          onClick={() =>
                            records.open({
                              module: "crm",
                              type: reminder.subject.type,
                              id: reminder.subject.id,
                            })
                          }
                        >
                          {reminder.subjectName}
                        </button>
                      ) : (
                        <span className="record-caption">
                          {reminder.subjectName ?? `Restricted ${reminder.subject.type}`}
                        </span>
                      )}
                    </td>
                    <td className="crm-home-due">
                      <span className="crm-due">
                        {state === "overdue" ? (
                          <span className="badge danger">Overdue</span>
                        ) : state === "today" ? (
                          <span className="badge accent">Today</span>
                        ) : null}
                        {due && <time dateTime={due}>{formatDay(due)}</time>}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {!loading && !rows.length && !error && (
        <p className="module-empty">
          {canWrite
            ? "No open next steps are assigned to you. Log one on a company, contact or deal and it appears here."
            : "No open next steps are assigned to you."}
        </p>
      )}
      {cursor && (
        <button className="quiet" disabled={loading} onClick={() => void load(cursor)}>
          Load more
        </button>
      )}
    </section>
  );
}
