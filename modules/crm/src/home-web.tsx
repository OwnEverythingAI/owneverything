import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { ReminderPage } from "@owneverything/contracts";
import { formatDay, type ModulePageProps } from "@owneverything/core/web";
import { errorText } from "./web-data.ts";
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
  if (!actions) return <p>Next steps are available in a signed-in workspace.</p>;
  if (!canRead) return <p>You do not have access to CRM activity.</p>;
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
  return (
    <section className="crm-home" aria-labelledby="crm-home-title">
      <div className="section-heading">
        <h2 id="crm-home-title">CRM next steps</h2>
        <span>
          {rows.length}
          {cursor ? "+" : ""} open
        </span>
      </div>
      {error && <p role="alert">{error}</p>}
      {loading && !rows.length && <p role="status">Loading next steps…</p>}
      {!loading && !rows.length && !error && (
        <p className="empty-state">No open next steps assigned to you.</p>
      )}
      <ul className="crm-reminders">
        {rows.map((reminder) => {
          const due = reminder.content.kind === "reminder" ? reminder.content.dueDate : "";
          const state = due < today ? "overdue" : due === today ? "today" : "upcoming";
          return (
            <li key={reminder.id} className={`crm-reminder ${state}`}>
              {canWrite && (
                <input
                  type="checkbox"
                  checked={busy === reminder.id}
                  aria-label={`Mark done: ${reminder.content.kind === "reminder" ? reminder.content.body : ""}`}
                  disabled={busy === reminder.id}
                  onChange={() => void complete(reminder)}
                />
              )}
              <span className="crm-reminder-body">
                <strong>{reminder.content.kind === "reminder" ? reminder.content.body : ""}</strong>
                {records && reminder.subjectName ? (
                  <button
                    className="crm-related-link"
                    onClick={() =>
                      records.open({ module: "crm", type: reminder.subject.type, id: reminder.subject.id })
                    }
                  >
                    {reminder.subjectName}
                  </button>
                ) : (
                  <small>{reminder.subjectName ?? `Restricted ${reminder.subject.type}`}</small>
                )}
              </span>
              <time dateTime={due} className="crm-due" title={due}>
                {state === "overdue" ? "Overdue · " : state === "today" ? "Today · " : ""}
                {due ? formatDay(due) : ""}
              </time>
            </li>
          );
        })}
      </ul>
      {cursor && (
        <button className="quiet" disabled={loading} onClick={() => void load(cursor)}>
          More next steps
        </button>
      )}
    </section>
  );
}
