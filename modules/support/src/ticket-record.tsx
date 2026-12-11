import { useEffect, useState } from "react";
import { Lifebuoy } from "@phosphor-icons/react/Lifebuoy";
import { TicketRecord } from "@owneverything/contracts";
import {
  errorText,
  isUnavailable,
  type RecordPageProps,
} from "@owneverything/core/web";
import { TicketDetail } from "./ticket-detail.tsx";
import { useDesk } from "./desk-web.tsx";
import {
  type Ticket,
  type Options,
  loadLinkOptions,
  demoOptions,
  demoTickets,
  initialOptions,
} from "./web-data.ts";
import { Owen } from "@owneverything/ui";

export function TicketRecordView({
  reference,
  actions,
  records,
  presentation,
  onChanged,
  onUnavailable,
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
      const demo = demoTickets.find((entry) => entry.id === reference.id);
      setTicket(demo ?? null);
      setOptions(demoOptions);
      setLoading(false);
      onUnavailable?.(!demo);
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
          onUnavailable?.(false);
        }
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(errorText(cause));
        // No such ticket, or no access: the host leaves out the sections under the message.
        if (isUnavailable(cause)) onUnavailable?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, reload]);
  if (loading)
    return (
      <p role="status" className="module-status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading ticket…
      </p>
    );
  if (error) {
    const retry = (
      <button className="quiet" onClick={() => setReload((value) => value + 1)}>
        Retry
      </button>
    );
    // On the ticket's own page this state is the whole page, so it carries the h1.
    return presentation === "full" ? (
      <div role="alert" className="empty-state page-message">
        <Lifebuoy size={20} aria-hidden="true" />
        <h1>This ticket could not be opened</h1>
        <p>{error}</p>
        {retry}
      </div>
    ) : (
      <div role="alert" className="notice danger">
        <span>{error}</span>
        {retry}
      </div>
    );
  }
  if (!ticket)
    return (
      <div role="status" className="empty-state">
        <Lifebuoy size={20} aria-hidden="true" />
        <p>This ticket is unavailable or you no longer have access.</p>
      </div>
    );
  return (
    <>
      {!actions && (
        <p className="notice">
          Fictional preview. Nothing here is saved workspace data.
        </p>
      )}
      <TicketDetail
        ticket={ticket}
        desk={desk}
        records={records}
        full={presentation === "full"}
        draft={draft}
        actions={actions}
        options={options}
        canWrite={Boolean(actions?.permissions.includes("support:write"))}
        onSaved={(saved) => {
          setTicket(saved);
          onChanged();
        }}
        onReload={async () => {
          if (!draft || (await draft.confirmDiscard()))
            setReload((value) => value + 1);
        }}
      />
    </>
  );
}
