import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Envelope } from "@phosphor-icons/react/Envelope";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plugs } from "@phosphor-icons/react/Plugs";
import { Tray } from "@phosphor-icons/react/Tray";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  errorText,
  formatDateTime,
  formatDay,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { InboxSetup, InboxThread } from "@owneverything/contracts";
import { Avatar } from "@owneverything/ui";
import { manifest } from "./index.ts";
import { InboxRecord } from "./web-record.tsx";
import { inboxEmailCapability } from "./email-capability.ts";
import { MailboxSettings } from "./web-settings.tsx";
import { options, Option, threadStatus, useMutation } from "./web-utils.ts";
import "./web.css";
const PAGE = 50;
const View = z.object({
  view: z.enum(["conversations", "connections"]).default("conversations"),
  // One mailbox, or all of them when absent.
  mailboxId: z.uuid().optional(),
  status: z.enum(["", "open", "waiting", "resolved"]).default(""),
  assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
  query: z.string().max(200).default(""),
});
function InboxPage({
  actions,
  confirm,
  navigation,
  records,
  viewState,
  EmailSetup,
}: ModulePageProps) {
  const [setup, setSetup] = useState<z.infer<typeof InboxSetup> | null>(null),
    // The workspace directory, or null until it answers.
    [members, setMembers] = useState<z.infer<typeof Option>[] | null>(null),
    [revision, setRevision] = useState(0),
    [rows, setRows] = useState<z.infer<typeof InboxThread>[]>([]),
    [loading, setLoading] = useState(false),
    [more, setMore] = useState(false),
    [error, setError] = useState("");
  const [view, setView] = useState(() =>
    View.parse(
      View.safeParse(viewState?.value).success ? viewState?.value : {},
    ),
  );
  const mutation = useMutation(actions);
  const epoch = useRef(0);
  const title = useRef<HTMLHeadingElement>(null);
  const connections = view.view === "connections";
  const mailbox = setup?.mailboxes.find((m) => m.id === view.mailboxId);
  const boxes = mailbox ? [mailbox] : (setup?.mailboxes ?? []);
  const boxIds = boxes.map((m) => m.id).join();
  function change(next: typeof view) {
    setView(next);
    viewState?.replace(next);
  }
  useEffect(() => {
    const p = View.safeParse(viewState?.value);
    if (p.success) setView(p.data);
  }, [JSON.stringify(viewState?.value)]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setError("");
    actions
      .execute("inbox.setup.get", {})
      .then((v) => {
        if (!cancelled) setSetup(InboxSetup.parse(v));
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision, records?.revision]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    // Names for assignees and mailbox sharing. Without directory access they stay neutral.
    void options(actions, "workspace.member.list", "member:read")
      .catch(() => [])
      .then((v) => {
        if (!cancelled) setMembers(v);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  // "All mailboxes" asks each mailbox for its next page and keeps the newest of them.
  async function listPage(after?: z.infer<typeof InboxThread>) {
    const pages = await Promise.all(
      boxes.map(async (m) =>
        z.array(InboxThread).parse(
          await actions!.execute("inbox.thread.list", {
            mailboxId: m.id,
            query: view.query,
            assignment: view.assignment,
            ...(view.status ? { status: view.status } : {}),
            limit: PAGE,
            ...(after
              ? { after: { id: after.id, updatedAt: after.updatedAt } }
              : {}),
          }),
        ),
      ),
    );
    const merged =
      pages.length === 1
        ? pages[0]!
        : pages
            .flat()
            .sort((a, b) =>
              (a.updatedAt === b.updatedAt
                ? a.id < b.id
                : a.updatedAt < b.updatedAt)
                ? 1
                : -1,
            );
    return {
      page: merged.slice(0, PAGE),
      more: merged.length > PAGE || pages.some((p) => p.length === PAGE),
    };
  }
  useEffect(() => {
    if (!actions || !boxIds || connections) {
      setRows([]);
      setMore(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    ++epoch.current;
    setLoading(true);
    setError("");
    setRows([]);
    setMore(false);
    const timer = setTimeout(() => {
      listPage()
        .then((v) => {
          if (!cancelled) {
            setRows(v.page);
            setMore(v.more);
          }
        })
        .catch((e) => {
          if (!cancelled) setError(errorText(e));
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      ++epoch.current;
      clearTimeout(timer);
    };
  }, [
    actions,
    boxIds,
    connections,
    view.query,
    view.status,
    view.assignment,
    revision,
    records?.revision,
  ]);
  async function loadMore() {
    if (!actions || loading) return;
    setLoading(true);
    const request = epoch.current;
    try {
      const next = await listPage(rows.at(-1));
      if (request !== epoch.current) return;
      setRows((old) => [
        ...old,
        ...next.page.filter((t) => !old.some((o) => o.id === t.id)),
      ]);
      setMore(next.more);
    } catch (e) {
      if (request === epoch.current) setError(errorText(e));
    } finally {
      if (request === epoch.current) setLoading(false);
    }
  }
  if (!actions)
    return (
      <section className="module-page" aria-labelledby="inbox-title">
        <div className="page-heading">
          <div>
            <h1 id="inbox-title">Inbox</h1>
            <p>Shared customer email with reviewed replies.</p>
          </div>
        </div>
        <div className="empty-state">
          <Envelope size={20} aria-hidden="true" />
          <h2>Sign in to connect a mailbox</h2>
          <p>
            This demo does not read or send mail. In a signed-in workspace you
            connect Gmail, share a mailbox and review each reply before it
            sends.
          </p>
        </div>
      </section>
    );
  const canManage = actions.permissions.includes("inbox:manage");
  const filtered = !!view.query || !!view.status || view.assignment !== "any";
  const names = new Map(members?.map((m) => [m.id, m.name]));
  // Opened from the page body, so the control that had focus is about to go.
  function openConnections() {
    change({ ...view, view: "connections" });
    requestAnimationFrame(() => title.current?.focus());
  }
  function openMailbox(id?: string) {
    const { mailboxId: _, ...rest } = view;
    change({
      ...rest,
      view: "conversations",
      ...(id ? { mailboxId: id } : {}),
    });
    navigation?.close();
  }
  const nav = (
    <nav aria-label="Inbox views">
      <div className="side-nav-group">
        <p className="side-nav-label">Mailboxes</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={!connections && !mailbox ? "page" : undefined}
          onClick={() => openMailbox()}
        >
          <Tray size={16} aria-hidden="true" />
          <span>All mailboxes</span>
        </button>
        {setup?.mailboxes.map((m) => (
          <button
            key={m.id}
            type="button"
            className="side-nav-item"
            aria-current={
              !connections && mailbox?.id === m.id ? "page" : undefined
            }
            onClick={() => openMailbox(m.id)}
          >
            <Envelope size={16} aria-hidden="true" />
            <span>{m.name}</span>
          </button>
        ))}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Manage</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={connections ? "page" : undefined}
          onClick={() => {
            change({ ...view, view: "connections" });
            navigation?.close();
          }}
        >
          <Plugs size={16} aria-hidden="true" />
          <span>Connections</span>
        </button>
      </div>
    </nav>
  );
  const notices = (
    <>
      {(error || mutation.error) && (
        <p role="alert" className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{error || mutation.error}</span>
        </p>
      )}
      {/* With no mailbox yet, the list's empty state says this instead. */}
      {setup &&
        !setup.configured &&
        (setup.mailboxes.length > 0 || (connections && canManage)) && (
          <p role="status" className="notice warn">
            <Warning size={16} aria-hidden="true" />
            <span>
              {setup.webhookConfigured
                ? "Google mail is not configured on this server. You can connect AgentMail, Resend, or Cloudflare webhook mailboxes in Connections, or set the Google OAuth client for Gmail."
                : "Google mail is not configured on this server. Mailboxes cannot connect or sync until an operator sets the Google OAuth client and the Inbox encryption key."}
            </span>
          </p>
        )}
      {!connections &&
        boxes.map(
          (m) =>
            m.error && (
              <p role="status" className="notice warn" key={m.id}>
                <Warning size={16} aria-hidden="true" />
                <span>{mailbox ? m.error : `${m.name}: ${m.error}`}</span>
              </p>
            ),
        )}
    </>
  );
  const loadingMailboxes = !setup && !error && (
    <p className="module-status" role="status">
      Loading mailboxes…
    </p>
  );
  return (
    <section className="module-page inbox-page" aria-labelledby="inbox-title">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="inbox-title" ref={title} tabIndex={-1}>
            {connections ? "Connections" : (mailbox?.name ?? "All mailboxes")}
          </h1>
          {connections
            ? setup && <span className="count">{setup.mailboxes.length}</span>
            : boxes.length > 0 &&
              !loading && (
                <span className="count">
                  {rows.length}
                  {more ? "+" : ""}
                </span>
              )}
          {!connections && mailbox && (
            <>
              {mailbox.provider !== "gmail" && (
                <span className="badge">{mailbox.provider}</span>
              )}
              {!mailbox.connected ? (
                <span className="badge">Not connected</span>
              ) : (
                !mailbox.enabled && <span className="badge warn">Paused</span>
              )}
              {mailbox.email && (
                <span className="view-header-meta">{mailbox.email}</span>
              )}
            </>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) setRevision((v) => v + 1);
            }}
          >
            Refresh
          </button>
          {!connections &&
            mailbox &&
            mailbox.provider === "gmail" &&
            actions.permissions.includes("inbox:write") && (
              <button
                className="quiet"
                disabled={
                  mutation.busy ||
                  !mailbox.connected ||
                  !mailbox.enabled ||
                  mailbox.syncRequested
                }
                onClick={() =>
                  void mutation.run(
                    "inbox.mailbox.sync",
                    { id: mailbox.id, expectedVersion: mailbox.version },
                    () => setRevision((v) => v + 1),
                  )
                }
              >
                {mailbox.syncRequested ? "Sync queued" : "Sync now"}
              </button>
            )}
        </div>
      </header>
      {connections ? (
        <div className="view-body reading narrow">
          {notices}
          {EmailSetup && (
            <EmailSetup
              focus="inbox"
              onChanged={() => setRevision((v) => v + 1)}
            />
          )}
          {loadingMailboxes}
          {setup && (
            <MailboxSettings
              actions={actions}
              setup={setup}
              members={members}
              changed={() => setRevision((v) => v + 1)}
              {...(confirm ? { confirm } : {})}
            />
          )}
        </div>
      ) : (
        <>
          {notices}
          {boxes.length > 0 && (
            <div className="view-toolbar">
              <label className="search">
                <MagnifyingGlass size={14} aria-hidden="true" />
                <input
                  type="search"
                  aria-label="Search conversations"
                  placeholder="Search subjects and previews…"
                  value={view.query}
                  maxLength={200}
                  onChange={(e) => change({ ...view, query: e.target.value })}
                />
              </label>
              <div className="view-toolbar-group">
                <select
                  aria-label="Conversation status"
                  className={`quiet${view.status ? " is-active" : ""}`}
                  value={view.status}
                  onChange={(e) =>
                    change({
                      ...view,
                      status: e.target.value as typeof view.status,
                    })
                  }
                >
                  <option value="">All statuses</option>
                  {Object.entries(threadStatus).map(([value, s]) => (
                    <option key={value} value={value}>
                      {s.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Conversation assignment"
                  className={`quiet${view.assignment !== "any" ? " is-active" : ""}`}
                  value={view.assignment}
                  onChange={(e) =>
                    change({
                      ...view,
                      assignment: e.target.value as typeof view.assignment,
                    })
                  }
                >
                  <option value="any">Anyone</option>
                  <option value="mine">Assigned to me</option>
                  <option value="unassigned">Unassigned</option>
                </select>
              </div>
            </div>
          )}
          <div className="view-body" aria-busy={loading}>
            {loadingMailboxes}
            {rows.length > 0 && (
              <table className="list-table inbox-table">
                <thead>
                  <tr>
                    <th>Conversation</th>
                    {!mailbox && <th className="inbox-wide">Mailbox</th>}
                    <th className="inbox-status">Status</th>
                    <th className="inbox-wide">Assignee</th>
                    <th className="col-optional">Linked work</th>
                    <th className="inbox-updated">Updated</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((t) => (
                    <tr key={t.id}>
                      <td className="inbox-conversation">
                        <button
                          className="record-link"
                          onClick={() =>
                            records?.open({
                              module: "inbox",
                              type: "thread",
                              id: t.id,
                            })
                          }
                        >
                          <span>{t.subject || "(No subject)"}</span>
                          {(t.routeTag || t.matchedAlias) && (
                            <span
                              className="badge"
                              title={t.matchedAlias ?? undefined}
                            >
                              {t.routeTag ?? t.matchedAlias}
                            </span>
                          )}
                          {t.snippet && (
                            <span className="inbox-snippet">{t.snippet}</span>
                          )}
                        </button>
                      </td>
                      {!mailbox && (
                        <td className="inbox-wide muted">
                          {boxes.find((m) => m.id === t.mailboxId)?.name}
                        </td>
                      )}
                      <td className="inbox-status">
                        <span className={`badge ${threadStatus[t.status].tone}`}>
                          {threadStatus[t.status].label}
                        </span>
                      </td>
                      <td
                        className={`inbox-wide${t.assigneeId ? "" : " muted"}`}
                      >
                        <span className="inbox-assignee">
                          <Avatar
                            name={names.get(t.assigneeId ?? "")}
                            size={18}
                          />
                          <span>
                            {t.assigneeId
                              ? (names.get(t.assigneeId) ?? "Assigned")
                              : "Unassigned"}
                          </span>
                        </span>
                      </td>
                      <td className="col-optional muted">
                        {[t.ticketId && "Ticket", t.taskId && "Task"]
                          .filter(Boolean)
                          .join(" · ")}
                      </td>
                      <td className="inbox-updated">
                        <time dateTime={t.updatedAt}>
                          {formatDateTime(t.updatedAt)}
                        </time>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {setup && !rows.length && loading && (
              <p className="module-status" role="status">
                Loading conversations…
              </p>
            )}
            {setup && !rows.length && !loading && !error && (
              <div className="empty-state">
                <Envelope size={20} aria-hidden="true" />
                {!boxes.length ? (
                  !setup.configured ? (
                    <>
                      <h2>Mail is not set up yet</h2>
                      <p>
                        An operator sets the Google OAuth client and the Inbox
                        encryption key on this server. After that, a workspace
                        owner adds a mailbox in Connections.
                      </p>
                    </>
                  ) : (
                    <>
                      <h2>No mailboxes yet</h2>
                      <p>
                        {canManage
                          ? "Add a mailbox and connect its Google account. Customer conversations from that address appear here."
                          : "No mailbox is shared with you. A workspace owner can add one in Connections and share it with you."}
                      </p>
                      {canManage && (
                        <button className="primary" onClick={openConnections}>
                          Open connections
                        </button>
                      )}
                    </>
                  )
                ) : filtered ? (
                  <>
                    <h2>No matching conversations</h2>
                    <p>Change the search or the filters to see more.</p>
                  </>
                ) : !mailbox ? (
                  <>
                    <h2>No conversations yet</h2>
                    <p>
                      New mail from connected mailboxes appears here after the
                      next sync.
                    </p>
                  </>
                ) : !mailbox.connected ? (
                  <>
                    <h2>This mailbox is not connected</h2>
                    <p>
                      {mailbox.canManage
                        ? "Connect its Google account in Connections to start capturing mail."
                        : "Its owner can connect a Google account in Connections."}
                    </p>
                    {mailbox.canManage && (
                      <button className="primary" onClick={openConnections}>
                        Open connections
                      </button>
                    )}
                  </>
                ) : (
                  <>
                    <h2>No conversations yet</h2>
                    <p>
                      {mailbox.enabled
                        ? "New mail appears here after the next sync."
                        : "This mailbox is paused. Its owner can resume it in Connections."}{" "}
                      Mail from before{" "}
                      {formatDay(new Date(mailbox.captureSince))} is not
                      captured.
                    </p>
                  </>
                )}
              </div>
            )}
          </div>
          {boxes.length > 0 && (
            <div className="view-footer">
              {mailbox ? (
                <span>
                  <span>
                    {mailbox.lastSyncedAt ? (
                      <>
                        Last synced{" "}
                        <time dateTime={mailbox.lastSyncedAt}>
                          {formatDateTime(mailbox.lastSyncedAt)}
                        </time>
                      </>
                    ) : (
                      "Not synced yet"
                    )}
                  </span>
                  {" · "}
                  <span>
                    Captures mail from{" "}
                    <time dateTime={mailbox.captureSince}>
                      {formatDay(new Date(mailbox.captureSince))}
                    </time>
                  </span>
                </span>
              ) : (
                <span>
                  {boxes.length === 1
                    ? "1 mailbox"
                    : `${boxes.length} mailboxes`}
                </span>
              )}
              {more && (
                <button
                  className="quiet"
                  disabled={loading}
                  onClick={() => void loadMore()}
                >
                  Load more
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
export const webModule: WebModule = {
  manifest,
  title: "Inbox",
  description: "Connected customer email and reviewed replies.",
  viewLabel: "Conversations",
  icon: Envelope,
  layout: "workspace",
  component: InboxPage,
  records: [
    { type: "thread", title: "Customer conversation", component: InboxRecord },
  ],
  emailCapabilities: [inboxEmailCapability],
  recordTimeline: [
    {
      id: "inbox-crm-timeline",
      title: "Email",
      target: { module: "crm" },
      permission: "inbox:read",
      async load({ actions, reference }) {
        if (reference.type !== "company" && reference.type !== "contact") {
          return [];
        }
        const rows = z.array(InboxThread).parse(
          await actions.execute("inbox.thread.listForRecord", {
            recordModule: "crm",
            recordType: reference.type,
            recordId: reference.id,
            limit: 25,
          }),
        );
        return rows.map((thread) => ({
          id: thread.id,
          module: "inbox",
          sourceType: "email",
          timestamp: thread.updatedAt,
          title: thread.subject || "(No subject)",
          ...(thread.snippet ? { summary: thread.snippet } : {}),
          badge: threadStatus[thread.status].label,
          recordRef: { module: "inbox", type: "thread", id: thread.id },
        }));
      },
    },
  ],
};
