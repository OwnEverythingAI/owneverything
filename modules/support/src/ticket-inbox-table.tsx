import { useEffect, useRef } from "react";
import { type Ticket, type Options, priorities } from "./web-data.ts";
import { statusName, type Desk } from "./desk-model.ts";
import { SlaBadge } from "./desk-web.tsx";

export function TicketInboxTable({
  rows,
  options,
  desk,
  now,
  selectedId,
  focusedId,
  open,
  focus,
  selection,
}: {
  rows: Ticket[];
  options: Options;
  desk: Desk;
  now: Date;
  selectedId: string | undefined;
  /** Keyboard focus (j/k); distinct from the open ticket. */
  focusedId?: string | undefined;
  open(ticket: Ticket): void;
  focus?(ticket: Ticket): void;
  selection?: {
    rows: ReadonlyMap<string, Ticket>;
    busy: boolean;
    replace(rows: Ticket[]): void;
    toggle(ticket: Ticket, checked: boolean): void;
  };
}) {
  const body = useRef<HTMLTableSectionElement>(null);
  useEffect(() => {
    if (!focusedId) return;
    body.current
      ?.querySelector<HTMLElement>(`tr[data-ticket="${focusedId}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusedId]);
  const company = (id: string | null) =>
    id
      ? (options.companies.find((entry) => entry.id === id)?.name ??
        "Linked company")
      : "—";
  const member = (id: string | null) =>
    id
      ? (options.members.find((entry) => entry.id === id)?.name ??
        "Assigned member")
      : "Unassigned";
  return (
    <div className="table-scroll support-table">
      <table aria-label="Support tickets">
        <thead>
          <tr>
            {selection && (
              <th className="support-select-column">
                <input
                  type="checkbox"
                  aria-label={`Select ${Math.min(50, rows.length)} loaded tickets`}
                  disabled={selection.busy || !rows.length}
                  checked={
                    rows.length > 0 &&
                    rows.slice(0, 50).every((row) => selection.rows.has(row.id))
                  }
                  onChange={(event) =>
                    selection.replace(
                      event.target.checked ? rows.slice(0, 50) : [],
                    )
                  }
                />
              </th>
            )}
            <th>Ticket</th>
            <th className="support-company-column">Company</th>
            <th className="support-status-column">Status</th>
            <th className="support-priority-column">Priority</th>
            <th className="support-sla-column">SLA</th>
            <th className="support-queue-column">Queue</th>
            <th className="support-assignee-column">Assignee</th>
            <th className="support-updated-column">Updated</th>
          </tr>
        </thead>
        <tbody ref={body}>
          {rows.map((ticket) => (
            <tr
              key={ticket.id}
              data-ticket={ticket.id}
              data-focused={focusedId === ticket.id || undefined}
              onMouseDown={() => focus?.(ticket)}
              className={
                selectedId === ticket.id || selection?.rows.has(ticket.id)
                  ? "selected"
                  : undefined
              }
            >
              {selection && (
                <td className="support-select-column">
                  <input
                    type="checkbox"
                    aria-label={`Select ticket: ${ticket.subject}`}
                    checked={selection.rows.has(ticket.id)}
                    disabled={
                      selection.busy ||
                      (!selection.rows.has(ticket.id) &&
                        selection.rows.size >= 50)
                    }
                    onChange={(event) =>
                      selection.toggle(ticket, event.target.checked)
                    }
                  />
                </td>
              )}
              <td>
                <button
                  className="support-ticket-row record-link"
                  aria-pressed={selectedId === ticket.id}
                  onClick={() => open(ticket)}
                  title={ticket.subject}
                >
                  {ticket.mergedIntoId && (
                    <span className="support-merged-tag">Merged</span>
                  )}
                  {ticket.subject}
                </button>
              </td>
              <td title={company(ticket.companyId)}>
                {company(ticket.companyId)}
              </td>
              <td>
                <span
                  className="support-table-status"
                  title={statusName(desk, ticket.queue, ticket.status)}
                >
                  <span
                    className={`support-status-mark cat-${ticket.statusCategory}`}
                    aria-hidden="true"
                  />
                  {statusName(desk, ticket.queue, ticket.status)}
                </span>
              </td>
              <td
                className={
                  ticket.priority === "high" || ticket.priority === "urgent"
                    ? "support-priority"
                    : ""
                }
              >
                {priorities[ticket.priority]}
              </td>
              <td>
                <SlaBadge ticket={ticket} now={now} />
              </td>
              <td title={ticket.queue}>{ticket.queue}</td>
              <td title={member(ticket.assigneeId)}>
                {member(ticket.assigneeId)}
              </td>
              <td>
                <time dateTime={ticket.updatedAt} title={ticket.updatedAt}>
                  {ticket.updatedAt.slice(0, 10)}
                </time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
