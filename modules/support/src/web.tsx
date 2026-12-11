import "./support.css";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { ChartBar } from "@phosphor-icons/react/ChartBar";
import { ChatText } from "@phosphor-icons/react/ChatText";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { Keyboard } from "@phosphor-icons/react/Keyboard";
import { Lifebuoy } from "@phosphor-icons/react/Lifebuoy";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { Tray } from "@phosphor-icons/react/Tray";
import { UserCircle } from "@phosphor-icons/react/UserCircle";
import { UserCircleDashed } from "@phosphor-icons/react/UserCircleDashed";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { SupportDashboard, TicketRecord } from "@owneverything/contracts";
import { AskAi, Owen } from "@owneverything/ui";
import { createTicketsPrompt, ticketExamples } from "./ask-ai.ts";
import {
  type Ticket,
  type Options,
  type InboxView,
  priorities,
  initialOptions,
  demoDesk,
  demoOptions,
  demoTickets,
  loadLinkOptions,
  TicketInboxView,
  ticketListFilters,
  retryKey,
} from "./web-data.ts";
import { TicketInboxTable } from "./ticket-inbox-table.tsx";
import { BulkTicketEditor } from "./bulk-ticket-editor.tsx";
import { TicketRecordView } from "./ticket-record.tsx";
import { LinkFields } from "./link-fields.tsx";
import { manifest } from "./index.ts";
import { ticketSearch } from "./search-web.ts";
import { categoryLabels, type Desk } from "./desk-model.ts";
import { loadDesk, ticketSummary, useDesk, useNow } from "./desk-web.tsx";
import { QueueDashboard } from "./queue-dashboard.tsx";
import { CannedReplies } from "./canned-replies-web.tsx";
import { DeskSettings } from "./desk-settings.tsx";
import { MergeDialog } from "./merge-dialog.tsx";
import { QuickEdit, ShortcutHelp, type QuickField } from "./quick-edit.tsx";
import { InboxCannedReplies } from "./inbox-replies.tsx";

/**
 * The sidebar views. The three ticket lists differ only in whose tickets they
 * show, so each is the `section` and `assignment` that earlier links already
 * carry in the view state.
 */
const views = {
  all: { title: "All tickets", icon: Tray, section: "tickets", assignment: "any" },
  mine: { title: "My tickets", icon: UserCircle, section: "mine", assignment: "any" },
  unassigned: {
    title: "Unassigned",
    icon: UserCircleDashed,
    section: "tickets",
    assignment: "unassigned",
  },
  queues: { title: "Queue overview", icon: ChartBar, section: "queues", assignment: "any" },
  replies: { title: "Canned replies", icon: ChatText, section: "replies", assignment: "any" },
  settings: { title: "Desk settings", icon: GearSix, section: "settings", assignment: "any" },
} as const;
type ViewKey = keyof typeof views;
function viewOf(view: InboxView): ViewKey {
  if (view.section !== "tickets" && view.section !== "mine") return view.section;
  if (view.section === "mine" || view.assignment === "mine") return "mine";
  return view.assignment === "unassigned" ? "unassigned" : "all";
}
const emptyViews = {
  all: ["No tickets yet", "Tickets appear here as your team creates them."],
  mine: ["Nothing assigned to you", "Tickets assigned to you appear here."],
  unassigned: ["No unassigned tickets", "Every ticket has an assignee."],
} as const;
const slaFilterLabels = {
  breached: "SLA breached",
  due_soon: "SLA due within 1h",
  on_track: "SLA on track",
  paused: "SLA paused",
} as const;

const element = (target: EventTarget | null) => target as HTMLElement | null;
function editable(target: EventTarget | null) {
  return Boolean(
    element(target)?.closest?.(
      "input, textarea, select, [contenteditable='true']",
    ),
  );
}

function SupportPage({ actions, ...props }: ModulePageProps) {
  return actions ? (
    <SupportWorkspace {...props} actions={actions} />
  ) : (
    <SupportDemo {...props} />
  );
}

/** Without a workspace: fictional tickets on a standard page. Nothing is saved. */
function SupportDemo({ records }: ModulePageProps) {
  const now = useNow();
  // Dates use the viewer's time zone, so the rows render after hydration.
  const [rows, setRows] = useState<Ticket[]>([]);
  useEffect(() => setRows(demoTickets), []);
  return (
    <section className="module-page" aria-labelledby="support-title">
      <div className="page-heading">
        <div>
          <h1 id="support-title">Support</h1>
          <p>
            A preview with fictional tickets and SLA times. Sign in to a
            configured workspace to save tickets and notes.
          </p>
        </div>
      </div>
      <TicketInboxTable
        rows={rows}
        options={demoOptions}
        desk={demoDesk}
        now={now}
        open={
          records &&
          ((ticket) =>
            records.open({ module: "support", type: "ticket", id: ticket.id }))
        }
      />
    </section>
  );
}

function SupportWorkspace({
  actions,
  records,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [rows, setRows] = useState<Ticket[]>([]);
  const [options, setOptions] = useState<Options>(initialOptions);
  const [queues, setQueues] = useState<string[]>([]);
  const [focused, setFocused] = useState<string | undefined>(undefined);
  const [selectedTickets, setSelectedTickets] = useState(
    new Map<string, Ticket>(),
  );
  const [notice, setNotice] = useState("");
  const [view, setView] = useState(() => {
    const parsed = TicketInboxView.safeParse(viewState?.value);
    return parsed.success ? parsed.data : TicketInboxView.parse({});
  });
  const { query, category } = view;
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
  const {
    desk,
    ready: deskReady,
    error: deskError,
  } = useDesk(actions, deskRevision);
  const now = useNow();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const [after, setAfter] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [creatingTicket, setCreatingTicket] = useState(false);
  const [optionsReady, setOptionsReady] = useState(false);
  const [quick, setQuick] = useState<{ ticket: Ticket; field: QuickField } | null>(null);
  const [merging, setMerging] = useState<Ticket | null>(null);
  const [help, setHelp] = useState(false);
  const request = useRef(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  // Set by Load more: where focus goes once the new rows are on screen.
  const loadedFrom = useRef<number | undefined>(undefined);
  useEffect(() => {
    const index = loadedFrom.current;
    if (index === undefined) return;
    loadedFrom.current = undefined;
    // Load more may have removed itself; without a new row the title takes focus.
    const row = rows[index];
    const link =
      row &&
      document.querySelector<HTMLElement>(
        `tr[data-ticket="${row.id}"] .record-link`,
      );
    (link ?? title.current)?.focus();
    // j, k and Enter carry on from the row that has focus.
    if (link) setFocused(row.id);
  }, [rows]);
  const canWrite = actions.permissions.includes("support:write");
  const canConfigure = actions.permissions.includes("configuration:publish");
  const current = viewOf(view);
  const listing = current === "all" || current === "mine" || current === "unassigned";
  useEffect(() => {
    setSelectedTickets(new Map());
  }, [viewKey, revision, records?.revision]);
  useEffect(() => setNotice(""), [viewKey]);
  useEffect(() => {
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
  // The queue filter offers every queue that holds a ticket.
  useEffect(() => {
    if (!listing) return;
    let cancelled = false;
    void actions
      .execute("support.dashboard.get", { assignment: "any" })
      .then((result) => {
        if (!cancelled)
          setQueues(
            SupportDashboard.parse(result).queues.map((entry) => entry.queue),
          );
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, listing, revision, records?.revision]);
  useEffect(() => {
    const token = ++request.current;
    // Every view starts a reload without the last failure's message.
    setError("");
    if (!listing) return;
    // The previous rows stay, dimmed, until the answer arrives.
    setLoading(true);
    setMore(false);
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
          if (token !== request.current) return;
          setRows([]);
          setError(errorText(e));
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
    if (!after || loading) return;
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
      loadedFrom.current = rows.length;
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
  function openTicket(ticket: Ticket) {
    setFocused(ticket.id);
    records?.open({ module: "support", type: "ticket", id: ticket.id });
  }
  function saved(ticket: Ticket) {
    setRevision((value) => value + 1);
    openTicket(ticket);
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
      const row = state.rows[index];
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
      } else if (key === "Enter") {
        // On a button or link, Enter belongs to that control.
        if (!row || element(event.target)?.closest?.("button, a, summary"))
          return;
        event.preventDefault();
        openTicket(row);
      } else if (row && canWrite) {
        const field = ({ s: "status", a: "assigneeId", p: "priority" } as const)[
          key as "s" | "a" | "p"
        ];
        if (field) {
          event.preventDefault();
          setQuick({ ticket: row, field });
        } else if (key === "m" && !row.mergedIntoId) {
          event.preventDefault();
          setMerging(row);
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [listing, canWrite, actions, records]);
  // The category tabs choose what the list shows; these narrow it further.
  const filtered = Boolean(
    query ||
    view.status ||
    view.sla ||
    view.priority ||
    view.queue ||
    view.companyId,
  );
  const allStatuses = uniqueStatuses(desk);
  // Only the categories a configured workflow uses get a tab.
  const categories = (
    Object.keys(categoryLabels) as (keyof typeof categoryLabels)[]
  ).filter(
    (key) =>
      key === category ||
      workflows(desk).some((w) => w.statuses.some((s) => s.category === key)),
  );
  const groups: [string, ViewKey[]][] = [
    ["Tickets", ["all", "mine", "unassigned"]],
    ["Queues", ["queues"]],
    ["Manage", canConfigure ? ["replies", "settings"] : ["replies"]],
  ];
  const nav = (
    <nav aria-label="Support views">
      {groups.map(([label, keys]) => (
        <div className="side-nav-group" key={label}>
          <p className="side-nav-label">{label}</p>
          {keys.map((key) => {
            const { title, icon: Icon, section, assignment } = views[key];
            return (
              <button
                key={key}
                type="button"
                className="side-nav-item"
                aria-current={current === key ? "page" : undefined}
                onClick={() => {
                  change({ ...view, section, assignment });
                  navigation?.close();
                }}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{title}</span>
              </button>
            );
          })}
        </div>
      ))}
    </nav>
  );
  const newTicket = canWrite && (
    <button className="primary" disabled={!optionsReady} onClick={openCreate}>
      <Plus size={14} weight="bold" aria-hidden="true" />
      New ticket
    </button>
  );
  const refresh = (
    <button
      className="quiet"
      aria-disabled={listing && loading}
      aria-busy={listing && loading}
      onClick={() => (listing && loading) || setRevision((value) => value + 1)}
    >
      Refresh
    </button>
  );
  const messages = (
    <>
      {deskError && (
        <p role="alert" className="notice danger">
          {deskError}
        </p>
      )}
      {error && (
        <p role="alert" className="notice danger">
          <span>{error}</span>
          <button
            className="quiet"
            onClick={() => setRevision((value) => value + 1)}
          >
            Retry
          </button>
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          <span>{notice}</span>
          <button className="quiet" onClick={() => setNotice("")}>
            Dismiss
          </button>
        </p>
      )}
    </>
  );
  return (
    <section
      className="module-page support-page"
      aria-labelledby="support-title"
    >
      {navigation?.render(nav)}
      {current === "queues" ? (
        <>
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="support-title">{views.queues.title}</h1>
            </div>
            <div className="toolbar-actions">
              {refresh}
              {newTicket}
            </div>
          </header>
          <QueueDashboard
            actions={actions}
            desk={desk}
            mine={view.assignment === "mine"}
            revision={revision}
            notices={messages}
            setMine={(mine) =>
              change({ ...view, assignment: mine ? "mine" : "any" })
            }
            openTickets={(filter) => {
              change({
                ...TicketInboxView.parse({}),
                section: view.assignment === "mine" ? "mine" : "tickets",
                queue: filter.queue,
                status: filter.status ?? "",
                sla: filter.sla ?? "",
              });
              // The count that was pressed is gone; the list's title takes focus.
              requestAnimationFrame(() => title.current?.focus());
            }}
          />
        </>
      ) : current === "replies" ? (
        <CannedReplies actions={actions} Dialog={Dialog} notices={messages} />
      ) : current === "settings" ? (
        // The editor starts from the published configuration, so it waits for it.
        canConfigure && deskReady ? (
          <DeskSettings
            actions={actions}
            desk={desk}
            notices={messages}
            onPublished={() => {
              setDeskRevision((value) => value + 1);
              setRevision((value) => value + 1);
            }}
          />
        ) : (
          <>
            <header className="view-header">
              <div className="view-header-title">
                <h1 id="support-title">{views.settings.title}</h1>
              </div>
            </header>
            {messages}
            <div className="view-body">
              {!canConfigure ? (
                <div className="empty-state">
                  <GearSix size={20} aria-hidden="true" />
                  <h2>Desk settings need an owner</h2>
                  <p>
                    Ask a workspace owner to change workflows, business hours,
                    SLA targets or assignment rules.
                  </p>
                </div>
              ) : (
                !deskError && (
                  <p role="status" className="module-status">
                    <Owen state="spin" className="oe-owen-inline" />
                    Loading desk settings…
                  </p>
                )
              )}
            </div>
          </>
        )
      ) : (
        <>
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="support-title" ref={title} tabIndex={-1}>
                {views[current].title}
              </h1>
              {!error && (!loading || rows.length > 0) && (
                <span className="count">
                  {rows.length}
                  {more ? "+" : ""}
                </span>
              )}
            </div>
            <div className="toolbar-actions">
              {refresh}
              <button
                className="icon-button keys-hint"
                aria-label="Keyboard shortcuts"
                title="Keyboard shortcuts"
                aria-keyshortcuts="?"
                onClick={() => setHelp(true)}
              >
                <Keyboard size={16} aria-hidden="true" />
              </button>
              {newTicket}
            </div>
          </header>
          <div className="view-tabs" role="group" aria-label="Status category">
            {(["", ...categories] as const).map((value) => (
              <button
                key={value}
                className={`view-tab${category === value ? " active" : ""}`}
                aria-pressed={category === value}
                onClick={() => change({ ...view, category: value })}
              >
                {value ? categoryLabels[value] : "All"}
              </button>
            ))}
          </div>
          <div className="view-toolbar support-toolbar">
            <label className="search">
              <MagnifyingGlass size={14} aria-hidden="true" />
              <input
                type="search"
                aria-label="Search tickets"
                placeholder="Search tickets…"
                value={query}
                maxLength={200}
                onChange={(e) => change({ ...view, query: e.target.value })}
              />
            </label>
            <div
              className="support-filters"
              role="group"
              aria-label="Ticket filters"
            >
              {filtered && (
                <button
                  className="quiet"
                  onClick={() =>
                    change({
                      ...TicketInboxView.parse({}),
                      section: view.section,
                      assignment: view.assignment,
                      category,
                    })
                  }
                >
                  Clear filters
                </button>
              )}
              <select
                aria-label="Ticket status"
                className={`quiet${view.status ? " is-active" : ""}`}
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
              <select
                aria-label="SLA state"
                className={`quiet${view.sla ? " is-active" : ""}`}
                value={view.sla}
                onChange={(event) =>
                  change({ ...view, sla: event.target.value as InboxView["sla"] })
                }
              >
                <option value="">Any SLA</option>
                {Object.entries(slaFilterLabels).map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
              <select
                aria-label="Ticket priority"
                className={`quiet${view.priority ? " is-active" : ""}`}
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
              <select
                aria-label="Filter by queue"
                className={`quiet${view.queue ? " is-active" : ""}`}
                value={view.queue}
                onChange={(event) =>
                  change({ ...view, queue: event.target.value })
                }
              >
                <option value="">Any queue</option>
                {(view.queue && !queues.includes(view.queue)
                  ? [view.queue, ...queues]
                  : queues
                ).map((name) => (
                  <option value={name} key={name}>
                    {name}
                  </option>
                ))}
              </select>
              {actions.permissions.includes("customer:read") && (
                <select
                  aria-label="Filter by company"
                  className={`quiet${view.companyId ? " is-active" : ""}`}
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
              )}
            </div>
          </div>
          {canWrite && (
            <BulkTicketEditor
              actions={actions}
              Dialog={Dialog}
              options={options}
              desk={desk}
              selected={[...selectedTickets.values()]}
              clear={() => setSelectedTickets(new Map())}
              saved={(count) => {
                setSelectedTickets(new Map());
                setNotice(
                  `${count} ${count === 1 ? "ticket" : "tickets"} updated.`,
                );
                setRevision((value) => value + 1);
              }}
            />
          )}
          {messages}
          <div className="view-body" aria-busy={loading}>
            {loading && !rows.length && (
              <p role="status" className="module-status">
                <Owen state="spin" className="oe-owen-inline" />
                Loading tickets…
              </p>
            )}
            {/* The first load and a failed load show their message alone, not an empty table under it. */}
            {(rows.length > 0 || (!loading && !error)) && (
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
                focusedId={focused}
                focus={(ticket) => setFocused(ticket.id)}
                open={openTicket}
              />
            )}
            {!rows.length && !loading && !error && (
              <div className="empty-state">
                <Lifebuoy size={20} aria-hidden="true" />
                <h2>
                  {filtered
                    ? "No matching tickets"
                    : category
                      ? `No ${categoryLabels[category].toLowerCase()} tickets`
                      : emptyViews[current][0]}
                </h2>
                <p>
                  {filtered
                    ? "Try another search or filter."
                    : category
                      ? `Nothing in this view is ${categoryLabels[category].toLowerCase()} right now.`
                      : emptyViews[current][1]}
                </p>
                {!filtered && !category && current === "all" && canWrite && (
                  <button disabled={!optionsReady} onClick={openCreate}>
                    Create the first ticket
                  </button>
                )}
              </div>
            )}
            {!rows.length &&
              !loading &&
              !error &&
              !filtered &&
              !category &&
              current === "all" &&
              canWrite && (
                <AskAi
                  title="Ask your AI to file them"
                  description="Describe the request, or paste an email or a list. Your AI files a ticket for each one; the desk's rules set priority, queue and assignee, and the tickets appear here."
                  label="What needs a ticket?"
                  placeholder="Describe it in your own words"
                  examples={ticketExamples}
                  prompt={createTicketsPrompt.render}
                  copiedHint="Copied. Paste it into your AI client. New tickets appear here."
                />
              )}
          </div>
          <div className="view-footer">
            <span>
              {loading
                ? rows.length > 0 && "Loading tickets…"
                : error
                  ? "Tickets could not be loaded"
                  : `${rows.length}${more ? "+" : ""} ${rows.length === 1 ? "ticket" : "tickets"}`}
              {!loading && !error && (
                <span className="keys-hint">
                  {" "}
                  · Press <kbd>?</kbd> for shortcuts
                </span>
              )}
            </span>
            {more && (
              <button
                className="quiet"
                aria-disabled={loading}
                onClick={() => void loadMore()}
              >
                Load more
              </button>
            )}
          </div>
        </>
      )}
      {quick && (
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
      {merging && (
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
      {help && (
        <ShortcutHelp
          Dialog={Dialog}
          canWrite={canWrite}
          onClose={() => setHelp(false)}
        />
      )}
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
        {creating && (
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

function workflows(desk: Desk) {
  return [
    desk.workflows.default,
    ...desk.workflows.queues.map((entry) => entry.workflow),
  ];
}
function uniqueStatuses(desk: Desk) {
  const seen = new Map<string, string>();
  for (const workflow of workflows(desk))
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
      <AskAi
        compact
        title="Ask your AI to file it"
        label="Describe the request"
        placeholder={ticketExamples[0]}
        prompt={createTicketsPrompt.render}
        copiedHint="Copied. Paste it into your AI client. The ticket appears in the list."
      />
      <p>
        Templates, routing and assignment rules set the priority, queue and
        assignee. The queue's SLA policy sets the due times.
      </p>
      <div className="record-fields">
        <label>
          Subject
          <input
            aria-label="Subject"
            name="subject"
            required
            maxLength={200}
            autoFocus
            disabled={saving}
            placeholder="What the customer needs"
          />
        </label>
        <label>
          Description
          <textarea
            aria-label="Description"
            name="description"
            rows={5}
            maxLength={10000}
            disabled={saving}
            placeholder="Add context, or leave blank to use the workspace template."
          />
        </label>
        <div className="record-field-pair">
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
        </div>
      </div>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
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
  viewLabel: "Tickets",
  icon: Lifebuoy,
  layout: "workspace",
  component: SupportPage,
  records: [
    {
      type: "ticket",
      title: "Ticket",
      component: TicketRecordView,
      // Other apps name a linked ticket by its subject.
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("support:read")) return null;
        const ticket = TicketRecord.parse(
          await actions.execute("support.ticket.get", { id: reference.id }),
        );
        return {
          title: ticket.subject,
          status: categoryLabels[ticket.statusCategory],
        };
      },
    },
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
        const [desk, tickets] = await Promise.all([
          loadDesk(actions),
          actions
            .execute("support.ticket.list", { companyId, limit: 25 })
            .then((result) => z.array(TicketRecord).parse(result)),
        ]);
        return tickets.map((ticket) => ({
          id: ticket.id,
          module: "support",
          sourceType: "ticket",
          timestamp: ticket.updatedAt,
          title: ticket.subject,
          ...(ticket.description
            ? { summary: ticket.description.slice(0, 180) }
            : {}),
          badge: ticketSummary(desk, ticket),
          recordRef: { module: "support", type: "ticket", id: ticket.id },
        }));
      },
    },
  ],
};
