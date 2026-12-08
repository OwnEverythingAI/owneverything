import "./support.css";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { Lifebuoy } from "@phosphor-icons/react/Lifebuoy";
import { Plus } from "@phosphor-icons/react/Plus";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Keyboard } from "@phosphor-icons/react/Keyboard";
import type {
  ActionClient,
  ModulePageProps,
  WebModule,
} from "@owneverything/core/web";
import { TicketRecord } from "@owneverything/contracts";
import {
  type Ticket,
  type Options,
  type InboxView,
  priorities,
  errorText,
  initialOptions,
  demoOptions,
  demoTickets,
  loadLinkOptions,
  TicketInboxView,
  ticketListFilters,
  retryKey,
} from "./web-data.ts";
import { TicketDetail } from "./ticket-detail.tsx";
import { TicketInboxTable } from "./ticket-inbox-table.tsx";
import { BulkTicketEditor } from "./bulk-ticket-editor.tsx";
import { TicketRecordView } from "./ticket-record.tsx";
import { LinkFields } from "./link-fields.tsx";
import { manifest } from "./index.ts";
import { ticketSearch } from "./search-web.ts";
import { categoryLabels, type Desk } from "./desk-model.ts";
import { useDesk, useNow } from "./desk-web.tsx";
import { slaState } from "./sla.ts";
import { QueueDashboard } from "./queue-dashboard.tsx";
import { CannedReplies } from "./canned-replies-web.tsx";
import { DeskSettings } from "./desk-settings.tsx";
import { MergeDialog } from "./merge-dialog.tsx";
import { QuickEdit, ShortcutHelp, type QuickField } from "./quick-edit.tsx";
import { InboxCannedReplies } from "./inbox-replies.tsx";

const sectionLabels = {
  tickets: "Tickets",
  mine: "My tickets",
  queues: "Queues",
  replies: "Canned replies",
  settings: "Desk settings",
} as const;
const slaFilterLabels = {
  breached: "SLA breached",
  due_soon: "Due within 1h",
  on_track: "On track",
  paused: "Paused",
} as const;

function editable(target: EventTarget | null) {
  const element = target as HTMLElement | null;
  return Boolean(
    element?.closest?.("input, textarea, select, [contenteditable='true']"),
  );
}

function demoMatches(t: Ticket, view: InboxView, now: Date) {
  return (
    (!view.category || t.statusCategory === view.category) &&
    (!view.status || t.status === view.status) &&
    (!view.sla || slaState(t, now) === view.sla) &&
    (!view.priority || t.priority === view.priority) &&
    (!view.queue.trim() || t.queue === view.queue.trim()) &&
    (!view.companyId || t.companyId === view.companyId) &&
    (view.assignment !== "unassigned" || t.assigneeId === null) &&
    ((view.assignment !== "mine" && view.section !== "mine") ||
      t.assigneeId === demoOptions.members[0]?.id) &&
    `${t.subject} ${t.description}`
      .toLowerCase()
      .includes(view.query.toLowerCase())
  );
}

function SupportPage({
  actions,
  records,
  viewState,
  Dialog = "dialog",
}: ModulePageProps) {
  const [rows, setRows] = useState<Ticket[]>(actions ? [] : demoTickets);
  const [options, setOptions] = useState<Options>(
    actions ? initialOptions : demoOptions,
  );
  const [selected, setSelected] = useState<Ticket | null>(null);
  const [focused, setFocused] = useState<string | undefined>(undefined);
  const [selectedTickets, setSelectedTickets] = useState(
    new Map<string, Ticket>(),
  );
  const [notice, setNotice] = useState("");
  const [view, setView] = useState(() => {
    const parsed = TicketInboxView.safeParse(viewState?.value);
    return parsed.success ? parsed.data : TicketInboxView.parse({});
  });
  const { query, category, section } = view;
  const viewKey = JSON.stringify(view);
  const linkKey = JSON.stringify(viewState?.value);
  const viewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  useEffect(() => {
    const parsed = TicketInboxView.safeParse(viewState?.value);
    if (parsed.success) setView(parsed.data);
  }, [linkKey]);
  useEffect(() => () => clearTimeout(viewTimer.current), []);
  function change(next: InboxView) {
    setView(next);
    clearTimeout(viewTimer.current);
    viewTimer.current = setTimeout(() => viewState?.replace(next), 220);
  }
  const [revision, setRevision] = useState(0);
  const [deskRevision, setDeskRevision] = useState(0);
  const { desk, error: deskError } = useDesk(actions, deskRevision);
  const now = useNow();
  const [loading, setLoading] = useState(Boolean(actions));
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const [after, setAfter] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [creatingTicket, setCreatingTicket] = useState(false);
  const [optionsReady, setOptionsReady] = useState(!actions);
  const [quick, setQuick] = useState<{ ticket: Ticket; field: QuickField } | null>(null);
  const [merging, setMerging] = useState<Ticket | null>(null);
  const [help, setHelp] = useState(false);
  const request = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const canWrite = Boolean(actions?.permissions.includes("support:write"));
  const canConfigure = Boolean(
    actions?.permissions.includes("configuration:publish"),
  );
  const listing = section === "tickets" || section === "mine";
  useEffect(() => {
    setSelectedTickets(new Map());
  }, [viewKey, revision, records?.revision]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setOptionsReady(false);
    void loadLinkOptions(actions)
      .then((links) => {
        if (!cancelled) {
          setOptions(links);
          setOptionsReady(true);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  useEffect(() => {
    const token = ++request.current;
    if (!listing) return;
    if (!actions) {
      setRows(demoTickets.filter((t) => demoMatches(t, view, new Date())));
      return;
    }
    setLoading(true);
    setError("");
    setMore(false);
    setRows([]);
    const timer = setTimeout(() => {
      void actions
        .execute("support.ticket.list", {
          limit: 50,
          ...ticketListFilters(view),
        })
        .then((result) => {
          if (token !== request.current) return;
          const page = z.array(TicketRecord).parse(result);
          setRows(page);
          setAfter(page.at(-1)?.id);
          setMore(page.length === 50);
        })
        .catch((e) => {
          if (token === request.current) setError(errorText(e));
        })
        .finally(() => {
          if (token === request.current) setLoading(false);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      ++request.current;
    };
  }, [actions, viewKey, revision, records?.revision]);
  async function loadMore() {
    if (!actions || !after) return;
    const token = request.current;
    setLoading(true);
    try {
      const page = z.array(TicketRecord).parse(
        await actions.execute("support.ticket.list", {
          limit: 50,
          after,
          ...ticketListFilters(view),
        }),
      );
      if (token !== request.current) return;
      setRows((previous) => [
        ...previous,
        ...page.filter((t) => !previous.some((p) => p.id === t.id)),
      ]);
      setAfter(page.at(-1)?.id);
      setMore(page.length === 50);
    } catch (e) {
      if (token === request.current) setError(errorText(e));
    } finally {
      if (token === request.current) setLoading(false);
    }
  }
  function saved(ticket: Ticket) {
    setSelected(ticket);
    setRevision((value) => value + 1);
    records?.open({ module: "support", type: "ticket", id: ticket.id });
  }
  function openTicket(ticket: Ticket) {
    setFocused(ticket.id);
    if (records)
      records.open({ module: "support", type: "ticket", id: ticket.id });
    else setSelected(ticket);
  }
  function openCreate() {
    setCreating(true);
    dialog.current?.showModal();
  }
  // Keyboard shortcuts on the ticket list, consistent with Projects (ADR 0046).
  const keyState = useRef({ rows, focused, busy: false });
  keyState.current = {
    rows,
    focused,
    busy: Boolean(quick || merging || help || creating),
  };
  useEffect(() => {
    if (!listing) return;
    function onKey(event: KeyboardEvent) {
      const state = keyState.current;
      if (
        state.busy ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        editable(event.target) ||
        document.querySelector("dialog[open]")
      )
        return;
      const index = state.rows.findIndex((row) => row.id === state.focused);
      const current = state.rows[index];
      const key = event.key;
      if (key === "?") {
        event.preventDefault();
        setHelp(true);
      } else if (key === "j" || key === "k") {
        if (!state.rows.length) return;
        event.preventDefault();
        const next =
          index < 0
            ? 0
            : Math.min(
                state.rows.length - 1,
                Math.max(0, index + (key === "j" ? 1 : -1)),
              );
        setFocused(state.rows[next]!.id);
      } else if (key === "Enter" && current) {
        event.preventDefault();
        openTicket(current);
      } else if (current && canWrite && actions) {
        const field = ({ s: "status", a: "assigneeId", p: "priority" } as const)[
          key as "s" | "a" | "p"
        ];
        if (field) {
          event.preventDefault();
          setQuick({ ticket: current, field });
        } else if (key === "m" && !current.mergedIntoId) {
          event.preventDefault();
          setMerging(current);
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [listing, canWrite, actions, records]);
  const filtered = Boolean(
    query ||
    category ||
    view.status ||
    view.sla ||
    view.priority ||
    view.queue ||
    view.companyId ||
    view.assignment !== "any",
  );
  const allStatuses = uniqueStatuses(desk);
  const sections = (Object.keys(sectionLabels) as (keyof typeof sectionLabels)[])
    .filter((key) => key !== "settings" || canConfigure);
  return (
    <section
      className="module-page support-page"
      aria-labelledby="support-title"
    >
      <div className="page-heading">
        <div>
          <div className="project-context">Customer care</div>
          <h1 id="support-title">Support</h1>
          <p>A clear next step for every customer.</p>
        </div>
        {canWrite && (
          <button
            className="primary"
            disabled={!optionsReady}
            onClick={openCreate}
          >
            <Plus size={16} /> New ticket
          </button>
        )}
      </div>
      {!actions && (
        <p className="support-demo">
          Demo preview · Fictional tickets and SLA times. Sign in to a
          configured workspace to save tickets and notes.
        </p>
      )}
      <nav className="support-sections" aria-label="Support views">
        {sections.map((key) => (
          <button
            key={key}
            aria-current={section === key ? "page" : undefined}
            className={section === key ? "active" : ""}
            onClick={() => change({ ...view, section: key })}
          >
            {sectionLabels[key]}
          </button>
        ))}
        {listing && (
          <button
            className="support-shortcut-button"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (?)"
            onClick={() => setHelp(true)}
          >
            <Keyboard size={15} /> <kbd>?</kbd>
          </button>
        )}
      </nav>
      {deskError && (
        <p role="alert" className="action-error">
          {deskError}
        </p>
      )}
      {section === "queues" && (
        <QueueDashboard
          actions={actions}
          desk={desk}
          mine={false}
          revision={revision}
          openTickets={(filter) =>
            change({
              ...TicketInboxView.parse({}),
              section: "tickets",
              queue: filter.queue,
              status: filter.status ?? "",
              category: filter.category ?? "",
              sla: filter.sla ?? "",
            })
          }
        />
      )}
      {section === "replies" && <CannedReplies actions={actions} />}
      {section === "settings" && actions && canConfigure && (
        <DeskSettings
          key={deskRevision}
          actions={actions}
          desk={desk}
          onPublished={() => {
            setDeskRevision((value) => value + 1);
            setRevision((value) => value + 1);
          }}
        />
      )}
      {listing && (
        <>
          <div className="view-toolbar">
            <div className="view-tabs">
              {[["", "All tickets"], ...Object.entries(categoryLabels)].map(
                ([value, label]) => (
                  <button
                    key={value}
                    className={`view-tab ${category === value ? "active" : ""}`}
                    aria-pressed={category === value}
                    onClick={() =>
                      change({
                        ...view,
                        category: value as InboxView["category"],
                      })
                    }
                  >
                    {label}
                  </button>
                ),
              )}
            </div>
            <div className="support-search-tools">
              <label className="search">
                <MagnifyingGlass size={16} />
                <input
                  aria-label="Search tickets"
                  placeholder="Search tickets…"
                  value={query}
                  maxLength={200}
                  onChange={(e) => change({ ...view, query: e.target.value })}
                />
              </label>
              {actions && (
                <button
                  className="quiet"
                  disabled={loading}
                  onClick={() => {
                    setSelected(null);
                    setRevision((v) => v + 1);
                  }}
                >
                  Refresh
                </button>
              )}
            </div>
          </div>
          <div className="support-inbox-filters" aria-label="Ticket filters">
            <label>
              <span className="sr-only">Ticket status</span>
              <select
                aria-label="Ticket status"
                value={view.status}
                onChange={(event) =>
                  change({ ...view, status: event.target.value })
                }
              >
                <option value="">Any status</option>
                {allStatuses.map((entry) => (
                  <option value={entry.key} key={entry.key}>
                    {entry.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">SLA state</span>
              <select
                aria-label="SLA state"
                value={view.sla}
                onChange={(event) =>
                  change({ ...view, sla: event.target.value as InboxView["sla"] })
                }
              >
                <option value="">Any SLA state</option>
                {Object.entries(slaFilterLabels).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="sr-only">Ticket priority</span>
              <select
                aria-label="Ticket priority"
                value={view.priority}
                onChange={(event) =>
                  change({
                    ...view,
                    priority: event.target.value as InboxView["priority"],
                  })
                }
              >
                <option value="">Any priority</option>
                {Object.entries(priorities).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label} priority
                  </option>
                ))}
              </select>
            </label>
            {section === "tickets" && (
              <label>
                <span className="sr-only">Ticket assignment</span>
                <select
                  aria-label="Ticket assignment"
                  value={view.assignment}
                  onChange={(event) =>
                    change({
                      ...view,
                      assignment: event.target.value as InboxView["assignment"],
                    })
                  }
                >
                  <option value="any">Anyone</option>
                  <option value="mine">
                    Assigned to me{!actions ? " (demo Alex)" : ""}
                  </option>
                  <option value="unassigned">Unassigned</option>
                </select>
              </label>
            )}
            <label>
              <span className="sr-only">Filter by queue</span>
              <input
                aria-label="Filter by queue"
                placeholder="Any queue"
                value={view.queue}
                maxLength={80}
                onChange={(event) =>
                  change({ ...view, queue: event.target.value })
                }
              />
            </label>
            {(!actions || actions.permissions.includes("customer:read")) && (
              <label>
                <span className="sr-only">Filter by company</span>
                <select
                  aria-label="Filter by company"
                  value={view.companyId}
                  onChange={(event) =>
                    change({ ...view, companyId: event.target.value })
                  }
                >
                  <option value="">Any company</option>
                  {options.companies.map((entry) => (
                    <option value={entry.id} key={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                  {view.companyId &&
                    !options.companies.some(
                      (entry) => entry.id === view.companyId,
                    ) && (
                      <option value={view.companyId}>
                        Linked company unavailable
                      </option>
                    )}
                </select>
              </label>
            )}
            {filtered && (
              <button
                onClick={() =>
                  change({ ...TicketInboxView.parse({}), section })
                }
              >
                Clear ticket filters
              </button>
            )}
          </div>
          {section === "mine" && (
            <QueueDashboard
              actions={actions}
              desk={desk}
              mine
              revision={revision}
              openTickets={(filter) =>
                change({
                  ...view,
                  queue: filter.queue,
                  status: filter.status ?? "",
                  sla: filter.sla ?? "",
                })
              }
            />
          )}
          {error && (
            <p role="alert" className="action-error">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="record-caption">
              {notice}
            </p>
          )}
          {canWrite && actions && (
            <BulkTicketEditor
              actions={actions}
              Dialog={Dialog}
              options={options}
              desk={desk}
              selected={[...selectedTickets.values()]}
              clear={() => setSelectedTickets(new Map())}
              saved={(count) => {
                setSelectedTickets(new Map());
                setNotice(`${count} tickets updated.`);
                setRevision((value) => value + 1);
              }}
            />
          )}
          <div
            className={`support-workspace ${records ? "record-panel-enabled" : selected ? "has-selection" : ""}`}
          >
            <div
              className="support-inbox"
              aria-label="Ticket inbox"
              aria-busy={loading}
            >
              <div className="support-list-caption">
                <span>
                  {section === "mine" ? "My tickets · " : ""}
                  {category ? categoryLabels[category] : "All tickets"}
                </span>
                <span>
                  {loading
                    ? "Loading…"
                    : `${rows.length}${more ? "+" : ""} tickets`}
                </span>
              </div>
              <TicketInboxTable
                {...(canWrite
                  ? {
                      selection: {
                        rows: selectedTickets,
                        busy: loading,
                        replace: (tickets: Ticket[]) =>
                          setSelectedTickets(
                            new Map(
                              tickets.map((ticket) => [ticket.id, ticket]),
                            ),
                          ),
                        toggle: (ticket: Ticket, checked: boolean) =>
                          setSelectedTickets((old) => {
                            const next = new Map(old);
                            if (checked) next.set(ticket.id, ticket);
                            else next.delete(ticket.id);
                            return next;
                          }),
                      },
                    }
                  : {})}
                rows={rows}
                options={options}
                desk={desk}
                now={now}
                selectedId={selected?.id}
                focusedId={focused}
                focus={(ticket) => setFocused(ticket.id)}
                open={openTicket}
              />
              {!rows.length && !loading && (
                <div className="support-empty">
                  <Lifebuoy size={28} />
                  <h2>{filtered ? "No matching tickets" : "A fresh inbox"}</h2>
                  <p>
                    {filtered
                      ? "Try another search or filter."
                      : section === "mine"
                        ? "Nothing is assigned to you right now."
                        : "Create a ticket to keep the conversation moving."}
                  </p>
                </div>
              )}
              {more && (
                <button
                  className="support-load-more"
                  disabled={loading}
                  onClick={() => void loadMore()}
                >
                  Load more tickets
                </button>
              )}
            </div>
            {!records &&
              (selected ? (
                <TicketDetail
                  key={selected.id}
                  ticket={selected}
                  actions={actions}
                  options={options}
                  desk={desk}
                  canWrite={canWrite && optionsReady}
                  onSaved={saved}
                  onBack={() => setSelected(null)}
                />
              ) : (
                <div className="support-detail-placeholder">
                  <Lifebuoy size={32} weight="thin" />
                  <h2>A little context goes a long way.</h2>
                  <p>
                    Select a ticket to see the details,
                    <br />
                    connect the work, and keep notes together.
                  </p>
                </div>
              ))}
          </div>
        </>
      )}
      {quick && actions && (
        <QuickEdit
          actions={actions}
          desk={desk}
          options={options}
          ticket={quick.ticket}
          field={quick.field}
          Dialog={Dialog}
          onClose={() => setQuick(null)}
          onSaved={(ticket) => {
            setQuick(null);
            setNotice(`Saved “${ticket.subject}”.`);
            setRevision((value) => value + 1);
          }}
        />
      )}
      {merging && actions && (
        <MergeDialog
          actions={actions}
          desk={desk}
          source={merging}
          Dialog={Dialog}
          onClose={() => setMerging(null)}
          onMerged={(result) => {
            setMerging(null);
            setNotice(
              `Merged “${result.source.subject}” into “${result.target.subject}”.`,
            );
            setRevision((value) => value + 1);
          }}
        />
      )}
      {help && <ShortcutHelp Dialog={Dialog} onClose={() => setHelp(false)} />}
      <Dialog
        aria-label="New ticket"
        aria-busy={creatingTicket}
        ref={dialog}
        className="record-dialog"
        onCancel={(event) => {
          if (creatingTicket) event.preventDefault();
        }}
        onClose={() => setCreating(false)}
      >
        {creating && actions && (
          <CreateTicket
            saving={creatingTicket}
            setSaving={setCreatingTicket}
            actions={actions}
            options={options}
            onClose={() => dialog.current?.close()}
            onSaved={(t) => {
              dialog.current?.close();
              saved(t);
            }}
          />
        )}
      </Dialog>
    </section>
  );
}

function uniqueStatuses(desk: Desk) {
  const seen = new Map<string, string>();
  for (const workflow of [
    desk.workflows.default,
    ...desk.workflows.queues.map((entry) => entry.workflow),
  ])
    for (const status of workflow.statuses)
      if (!seen.has(status.key)) seen.set(status.key, status.name);
  return [...seen].map(([key, name]) => ({ key, name }));
}

function CreateTicket({
  actions,
  options,
  saving,
  setSaving,
  onClose,
  onSaved,
}: {
  actions: ActionClient;
  options: Options;
  saving: boolean;
  setSaving: (saving: boolean) => void;
  onClose: () => void;
  onSaved: (t: Ticket) => void;
}) {
  const [company, setCompany] = useState("");
  const [project, setProject] = useState("");
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const input = {
      subject: data.get("subject"),
      description: data.get("description"),
      companyId: company || null,
      projectId: project || null,
    };
    setSaving(true);
    setError("");
    try {
      onSaved(
        TicketRecord.parse(
          await actions.execute(
            "support.ticket.create",
            input,
            retryKey(pending, input),
          ),
        ),
      );
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  return (
    <form onSubmit={(e) => void submit(e)}>
      <h2>New ticket</h2>
      <p>
        Your workspace templates, routing and assignment rules set the initial
        priority, queue and assignee; the queue's SLA policy sets due times.
      </p>
      <label>
        Subject
        <input
          aria-label="Subject"
          name="subject"
          required
          maxLength={200}
          autoFocus
          disabled={saving}
          placeholder="What can we help with?"
        />
      </label>
      <label>
        Description
        <textarea
          aria-label="Description"
          name="description"
          maxLength={10000}
          disabled={saving}
          placeholder="Add context, or leave blank to use the workspace template."
        />
      </label>
      <LinkFields
        options={options}
        companyId={company}
        projectId={project}
        onChange={(c, p) => {
          setCompany(c);
          setProject(p);
        }}
        disabled={saving}
      />
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="quiet" type="button" disabled={saving} onClick={onClose}>
          Cancel
        </button>
        <button className="primary" disabled={saving}>
          {saving ? "Creating…" : "Create ticket"}
        </button>
      </div>
    </form>
  );
}
export const webModule: WebModule = {
  search: [ticketSearch],
  manifest,
  title: "Support",
  description: "Customer questions, context, and follow-through.",
  viewLabel: "Ticket inbox",
  icon: Lifebuoy,
  component: SupportPage,
  records: [
    { type: "ticket", title: "Ticket details", component: TicketRecordView },
  ],
  recordSections: [
    {
      target: { module: "inbox", type: "thread" },
      title: "Canned replies",
      component: InboxCannedReplies,
    },
  ],
  recordTimeline: [
    {
      id: "support-crm-timeline",
      title: "Support",
      target: { module: "crm" },
      permission: "support:read",
      async load({ actions, reference }) {
        let companyId: string | null = null;
        if (reference.type === "company") {
          companyId = reference.id;
        } else if (
          reference.type === "contact" &&
          actions.permissions.includes("person:read")
        ) {
          try {
            const contact = z
              .object({ companyId: z.string().nullable().optional() })
              .parse(
                await actions.execute("crm.contact.get", { id: reference.id }),
              );
            companyId = contact.companyId ?? null;
          } catch {
            companyId = null;
          }
        } else if (
          reference.type === "deal" &&
          actions.permissions.includes("deal:read")
        ) {
          try {
            const deal = z
              .object({ companyId: z.string().nullable().optional() })
              .parse(
                await actions.execute("crm.deal.get", { id: reference.id }),
              );
            companyId = deal.companyId ?? null;
          } catch {
            companyId = null;
          }
        }
        if (!companyId) return [];
        const tickets = z.array(TicketRecord).parse(
          await actions.execute("support.ticket.list", {
            companyId,
            limit: 25,
          }),
        );
        return tickets.map((ticket) => ({
          id: ticket.id,
          module: "support",
          sourceType: "ticket",
          timestamp: ticket.updatedAt,
          title: ticket.subject,
          ...(ticket.description
            ? { summary: ticket.description.slice(0, 180) }
            : {}),
          badge: `${ticket.status.replace(/_/g, " ")} · ${ticket.priority}`,
          recordRef: { module: "support", type: "ticket", id: ticket.id },
        }));
      },
    },
  ],
};
