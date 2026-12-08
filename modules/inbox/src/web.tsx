import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Envelope } from "@phosphor-icons/react/Envelope";
import type { ModulePageProps, WebModule } from "@owneverything/core/web";
import {
  InboxResult,
  InboxSetup,
  InboxThread,
  MailboxRecord,
} from "@owneverything/contracts";
import { manifest } from "./index.ts";
import { InboxRecord } from "./web-record.tsx";
import { MailboxSettings } from "./web-settings.tsx";
import { errorText, useMutation } from "./web-utils.ts";
import "./web.css";
const View = z.object({
  mailboxId: z.uuid().optional(),
  status: z.enum(["", "open", "waiting", "resolved"]).default(""),
  assignment: z.enum(["any", "mine", "unassigned"]).default("any"),
  query: z.string().max(200).default(""),
});
function InboxPage({ actions, records, viewState }: ModulePageProps) {
  const [setup, setSetup] = useState<z.infer<typeof InboxSetup>>({
      configured: false,
      mailboxes: [],
    }),
    [revision, setRevision] = useState(0),
    [settings, setSettings] = useState(false),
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
  const mailbox =
    setup.mailboxes.find((m) => m.id === view.mailboxId) ?? setup.mailboxes[0];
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
    if (!actions || !mailbox) {
      setRows([]);
      return;
    }
    let cancelled = false;
    ++epoch.current;
    setLoading(true);
    setError("");
    setRows([]);
    setMore(false);
    const timer = setTimeout(() => {
      actions
        .execute("inbox.thread.list", {
          mailboxId: mailbox.id,
          query: view.query,
          assignment: view.assignment,
          ...(view.status ? { status: view.status } : {}),
          limit: 50,
        })
        .then((v) => {
          if (!cancelled) {
            const page = z.array(InboxThread).parse(v);
            setRows(page);
            setMore(page.length === 50);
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
  }, [actions, mailbox?.id, JSON.stringify(view), revision, records?.revision]);
  async function loadMore() {
    if (!actions || !mailbox || loading) return;
    setLoading(true);
    const request = epoch.current;
    try {
      const last = rows.at(-1);
      const page = z.array(InboxThread).parse(
        await actions.execute("inbox.thread.list", {
          mailboxId: mailbox.id,
          query: view.query,
          assignment: view.assignment,
          ...(view.status ? { status: view.status } : {}),
          limit: 50,
          ...(last
            ? { after: { id: last.id, updatedAt: last.updatedAt } }
            : {}),
        }),
      );
      if (request !== epoch.current) return;
      setRows((old) => [
        ...old,
        ...page.filter((t) => !old.some((o) => o.id === t.id)),
      ]);
      setMore(page.length === 50);
    } catch (e) {
      if (request === epoch.current) setError(errorText(e));
    } finally {
      if (request === epoch.current) setLoading(false);
    }
  }
  return (
    <section className="module-page inbox-page">
      <div className="page-heading">
        <div>
          <div className="project-context">Customer conversations</div>
          <h1>Inbox</h1>
          <p>Email, customer context, and the next step.</p>
        </div>
        {actions && (
          <button onClick={() => setSettings((v) => !v)}>
            {settings ? "Close connections" : "Connections"}
          </button>
        )}
      </div>
      {!actions ? (
        <div className="inbox-empty">
          <Envelope size={32} />
          <h2>Connect a customer mailbox</h2>
          <p>
            Sign in to a configured workspace to connect Gmail, share mailbox
            access, and review replies. This preview does not read or send mail.
          </p>
        </div>
      ) : (
        <>
          {(error || mutation.error) && (
            <p role="alert">{error || mutation.error}</p>
          )}
          {settings && (
            <MailboxSettings
              actions={actions}
              setup={setup}
              changed={() => setRevision((v) => v + 1)}
            />
          )}
          {!setup.configured && (
            <p className="inbox-notice">
              Google mail is not configured. An operator must configure OAuth
              and encryption before a mailbox can connect.
            </p>
          )}
          <div className="inbox-layout">
            <aside className="inbox-mailboxes" aria-label="Mailboxes">
              <h2>Mailboxes</h2>
              {setup.mailboxes.map((m) => (
                <button
                  key={m.id}
                  className={mailbox?.id === m.id ? "selected" : ""}
                  aria-pressed={mailbox?.id === m.id}
                  onClick={() => change({ ...view, mailboxId: m.id })}
                >
                  <Envelope size={17} />
                  <span>
                    {m.name}
                    <small>{m.email ?? "Not connected"}</small>
                  </span>
                </button>
              ))}
              {!setup.mailboxes.length && (
                <p>
                  No mailboxes have been shared with you. Owners can add one in
                  Connections.
                </p>
              )}
            </aside>
            <div className="inbox-list">
              <div className="inbox-toolbar">
                <label>
                  <span className="sr-only">Search conversations</span>
                  <input
                    aria-label="Search conversations"
                    placeholder="Search conversations…"
                    value={view.query}
                    maxLength={200}
                    onChange={(e) => change({ ...view, query: e.target.value })}
                  />
                </label>
                <select
                  aria-label="Conversation status"
                  value={view.status}
                  onChange={(e) =>
                    change({
                      ...view,
                      status: e.target.value as typeof view.status,
                    })
                  }
                >
                  <option value="">All statuses</option>
                  {["open", "waiting", "resolved"].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
                <select
                  aria-label="Conversation assignment"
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
                <button
                  className="quiet"
                  disabled={loading}
                  onClick={() => setRevision((v) => v + 1)}
                >
                  Refresh
                </button>
              </div>
              {mailbox && (
                <div className="inbox-caption">
                  <span>
                    {mailbox.lastSyncedAt
                      ? `Last synchronized ${new Date(mailbox.lastSyncedAt).toLocaleString()}`
                      : "No synchronization completed"}{" "}
                    · Capture from {mailbox.captureSince.slice(0, 10)}
                  </span>
                  {actions.permissions.includes("inbox:write") && (
                    <button
                      disabled={
                        mutation.busy || !mailbox.connected || !mailbox.enabled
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
              )}
              {mailbox?.error && (
                <p role="status" className="inbox-notice">
                  {mailbox.error}
                </p>
              )}
              <div aria-busy={loading}>
                {rows.map((t) => (
                  <button
                    key={t.id}
                    className="inbox-row"
                    onClick={() =>
                      records?.open({
                        module: "inbox",
                        type: "thread",
                        id: t.id,
                      })
                    }
                  >
                    <div>
                      <strong>{t.subject || "(No subject)"}</strong>
                      <span className={`inbox-status ${t.status}`}>
                        {t.status}
                      </span>
                    </div>
                    <p>{t.snippet || "Open conversation"}</p>
                    <small>
                      {new Date(t.updatedAt).toLocaleString()}{" "}
                      {t.ticketId ? " · Support ticket" : ""}
                      {t.taskId ? " · Project task" : ""}
                    </small>
                  </button>
                ))}
                {!rows.length && (
                  <div className="inbox-empty">
                    <Envelope size={32} />
                    <h2>
                      {loading
                        ? "Loading conversations…"
                        : "No conversations here yet"}
                    </h2>
                    <p>
                      {mailbox?.connected
                        ? "The Inbox worker imports recent mail. Adjust filters or synchronize to check for messages."
                        : "Connect a mailbox in Connections to start capturing customer conversations."}
                    </p>
                  </div>
                )}
              </div>
              {more && (
                <button disabled={loading} onClick={() => void loadMore()}>
                  Load more conversations
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
export const webModule: WebModule = {
  manifest,
  title: "Inbox",
  description: "Connected customer email and reviewed replies.",
  viewLabel: "Customer inbox",
  icon: Envelope,
  component: InboxPage,
  records: [
    { type: "thread", title: "Customer conversation", component: InboxRecord },
  ],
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
          badge: thread.status,
          recordRef: { module: "inbox", type: "thread", id: thread.id },
        }));
      },
    },
  ],
};
