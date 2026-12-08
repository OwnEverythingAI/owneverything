import { useEffect, useState } from "react";
import { TicketRecord } from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";
import { TicketDetail } from "./ticket-detail.tsx";
import { LinkedTasks } from "./linked-tasks.tsx";
import { useDesk } from "./desk-web.tsx";
import {
  type Ticket,
  type Options,
  loadLinkOptions,
  demoOptions,
  demoTickets,
  errorText,
  initialOptions,
} from "./web-data.ts";

export function TicketRecordView({
  reference,
  actions,
  records,
  onChanged,
  draft,
}: RecordPageProps) {
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [options, setOptions] = useState<Options>(
    actions ? initialOptions : demoOptions,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const { desk } = useDesk(actions, reload);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setTicket(null);
    setError("");
    if (!actions) {
      setTicket(demoTickets.find((entry) => entry.id === reference.id) ?? null);
      setOptions(demoOptions);
      setLoading(false);
      return;
    }
    void Promise.all([
      actions
        .execute("support.ticket.get", { id: reference.id })
        .then((result) => TicketRecord.parse(result)),
      loadLinkOptions(actions),
    ])
      .then(([record, links]) => {
        if (!cancelled) {
          setTicket(record);
          setOptions(links);
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload]);
  if (loading) return <p role="status">Loading ticket…</p>;
  if (error)
    return (
      <div role="alert">
        <p>{error}</p>
        <button onClick={() => setReload((value) => value + 1)}>
          Retry loading ticket
        </button>
      </div>
    );
  if (!ticket)
    return (
      <p role="status">
        This ticket is unavailable or you no longer have access.
      </p>
    );
  const project = options.projects.find(
    (entry) => entry.id === ticket.projectId,
  );
  return (
    <>
      {!actions && (
        <p className="record-caption">
          Fictional preview · No saved workspace data
        </p>
      )}
      {project && (
        <button
          className="record-related-link"
          onClick={() =>
            records.open({
              module: "projects",
              type: "project",
              id: project.id,
            })
          }
        >
          Open project: {project.name}
        </button>
      )}
      <TicketDetail
        ticket={ticket}
        desk={desk}
        records={records}
        draft={draft}
        actions={actions}
        options={options}
        canWrite={Boolean(actions?.permissions.includes("support:write"))}
        onSaved={(saved) => {
          setTicket(saved);
          onChanged();
        }}
        onBack={records.close}
      />
      {actions && (
        <LinkedTasks
          ticket={ticket}
          actions={actions}
          options={options}
          records={records}
        />
      )}
      <button
        className="record-refresh quiet"
        onClick={async () => {
          if (!draft || (await draft.confirmDiscard()))
            setReload((value) => value + 1);
        }}
      >
        Reload latest ticket
      </button>
    </>
  );
}
