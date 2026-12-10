import { WarningOctagon } from "@phosphor-icons/react/WarningOctagon";
import type { z } from "zod";
import type { AlertRecord } from "@owneverything/contracts";
import { formatDateTime, type RecordNavigation } from "@owneverything/core/web";
import { severityLabels } from "./web-shared.ts";

export type Alert = z.infer<typeof AlertRecord>;

const severityTones: Record<string, string> = {
  warning: " warn",
  error: " danger",
  critical: " danger",
};

/** Error and critical share the danger tone; critical also carries an icon. */
export function SeverityBadge({ severity }: { severity: string }) {
  return (
    <span className={`badge${severityTones[severity] ?? ""}`}>
      {severity === "critical" && (
        <WarningOctagon weight="fill" aria-hidden="true" />
      )}
      {severityLabels[severity]}
    </span>
  );
}

export function StatusBadge({ status }: { status: Alert["status"] }) {
  return status === "firing" ? (
    <span className="badge danger">Firing</span>
  ) : (
    <span className="badge success">Resolved</span>
  );
}

const counted = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

/**
 * The tasks and tickets linked to an alert. An automatic task or ticket that
 * could not be created is marked, so a skipped alert is not mistaken for one
 * nobody acted on.
 */
function LinkedWork({ row }: { row: Alert }) {
  const linked = [
    row.taskIds.length ? counted(row.taskIds.length, "task") : "",
    row.ticketIds.length ? counted(row.ticketIds.length, "ticket") : "",
  ].filter(Boolean);
  const skipped = [
    row.taskSkipped ? "task" : "",
    row.ticketSkipped ? "ticket" : "",
  ].filter(Boolean);
  if (!linked.length && !skipped.length)
    return <td className="muted col-secondary">None</td>;
  return (
    <td className="col-secondary">
      {linked.join(" · ")}
      {skipped.length > 0 && (
        <>
          {linked.length > 0 && " "}
          <span
            className="badge warn"
            title={`An automatic ${skipped.join(" and ")} was not created. Open the alert for the reason.`}
          >
            {skipped.join(" and ")} not created
          </span>
        </>
      )}
    </td>
  );
}

/** One alert per row; the title opens the alert record. */
export function AlertTable({
  rows,
  records,
  status = false,
  sourceName,
}: {
  rows: readonly Alert[];
  records: RecordNavigation | undefined;
  /** Show the status column: only useful when rows mix firing and resolved. */
  status?: boolean;
  /** Show the source column, named through this lookup. */
  sourceName?: (id: string) => string;
}) {
  return (
    <table className="list-table ops-alerts">
      <thead>
        <tr>
          <th>Alert</th>
          <th>Severity</th>
          {status && <th>Status</th>}
          {sourceName && <th className="col-optional">Source</th>}
          <th className="col-secondary">Last seen</th>
          <th className="numeric col-optional">Deliveries</th>
          <th className="col-secondary">Linked work</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <td>
              <button
                className="record-link"
                disabled={!records}
                onClick={() =>
                  records?.open({ module: "ops", type: "alert", id: row.id })
                }
              >
                <span>{row.title}</span>
              </button>
            </td>
            <td>
              <SeverityBadge severity={row.severity} />
            </td>
            {status && (
              <td>
                <StatusBadge status={row.status} />
              </td>
            )}
            {sourceName && (
              <td className="ops-alerts-source col-optional">
                {sourceName(row.sourceId)}
              </td>
            )}
            <td className="col-secondary">
              <time dateTime={row.lastSeenAt}>
                {formatDateTime(row.lastSeenAt)}
              </time>
            </td>
            <td className="numeric col-optional">
              {row.deliveryCount.toLocaleString("en-US")}
            </td>
            <LinkedWork row={row} />
          </tr>
        ))}
      </tbody>
    </table>
  );
}
