import { useEffect, useRef } from "react";
import { formatDateTime } from "@owneverything/core/web";
import { Avatar } from "@owneverything/ui";
import { type Ticket, type Options } from "./web-data.ts";
import { statusName, type Desk } from "./desk-model.ts";
import { PriorityIcon, SlaBadge, StatusLabel } from "./desk-web.tsx";

export function TicketInboxTable({
  rows,
  options,
  desk,
  now,
  focusedId,
  open,
  focus,
  selection,
}: {
  rows: Ticket[];
  options: Options;
  desk: Desk;
  now: Date;
  /** Keyboard focus (j/k); distinct from the open ticket. */
  focusedId?: string | undefined;
  /** Opens a ticket. Without it the subject is plain text. */
  open?: ((ticket: Ticket) => void) | undefined;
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
    options.members.find((entry) => entry.id === id)?.name;
  return (
    <div className="table-scroll support-table">
      <table className="list-table" aria-label="Support tickets">
        <thead>
          <tr>
            {selection && (
              <th className="select-col support-select-column">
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
            <th className="support-priority-column">
              <span className="sr-only">Priority</span>
            </th>
            <th>Ticket</th>
            <th className="support-company-column col-optional">Company</th>
            <th className="support-status-column">Status</th>
            <th className="support-sla-column col-secondary">SLA</th>
            <th className="support-queue-column col-optional">Queue</th>
            <th className="support-assignee-column col-optional">Assignee</th>
            <th className="support-updated-column col-optional">Updated</th>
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
                selection?.rows.has(ticket.id) ? "selected" : undefined
              }
            >
              {selection && (
                <td className="select-col support-select-column">
                  <label>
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
                  </label>
                </td>
              )}
              <td className="support-priority-column">
                <PriorityIcon priority={ticket.priority} />
              </td>
              <td title={ticket.subject}>
                {open ? (
                  <button
                    className="record-link support-ticket-row"
                    onClick={() => open(ticket)}
                  >
                    <span>{ticket.subject}</span>
                    {ticket.mergedIntoId && (
                      <span className="badge">Merged</span>
                    )}
                  </button>
                ) : (
                  ticket.subject
                )}
              </td>
              <td
                className="muted col-optional"
                title={company(ticket.companyId)}
              >
                {company(ticket.companyId)}
              </td>
              <td title={statusName(desk, ticket.queue, ticket.status)}>
                <StatusLabel
                  category={ticket.statusCategory}
                  name={statusName(desk, ticket.queue, ticket.status)}
                />
              </td>
              <td className="col-secondary">
                <SlaBadge ticket={ticket} now={now} />
              </td>
              <td className="muted col-optional" title={ticket.queue}>
                {ticket.queue}
              </td>
              <AssigneeCell
                name={member(ticket.assigneeId)}
                assigned={Boolean(ticket.assigneeId)}
              />
              <td className="col-optional">
                <time dateTime={ticket.updatedAt}>
                  {formatDateTime(ticket.updatedAt)}
                </time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The assignee's avatar and name. A member the viewer cannot look up has no initials. */
function AssigneeCell({
  name,
  assigned,
}: {
  name: string | undefined;
  assigned: boolean;
}) {
  const label = name ?? (assigned ? "Assigned member" : "Unassigned");
  return (
    <td className={`col-optional${assigned ? "" : " muted"}`} title={label}>
      <span className="support-assignee">
        <Avatar name={name} size={18} />
        <span>{label}</span>
      </span>
    </td>
  );
}
