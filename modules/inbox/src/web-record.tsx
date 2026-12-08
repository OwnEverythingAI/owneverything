import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { RecordPageProps } from "@owneverything/core/web";
import {
  InboxThreadDetail,
  InboxResult,
  ReplyContent,
} from "@owneverything/contracts";
import { errorText, options, Option, useMutation } from "./web-utils.ts";
export function InboxRecord(props: RecordPageProps) {
  const { actions, reference, draft, records, onChanged, confirm } = props;
  const [detail, setDetail] = useState<z.infer<
      typeof InboxThreadDetail
    > | null>(null),
    [error, setError] = useState(""),
    [revision, setRevision] = useState(0),
    [companies, setCompanies] = useState<z.infer<typeof Option>[]>([]),
    [projects, setProjects] = useState<z.infer<typeof Option>[]>([]),
    [members, setMembers] = useState<z.infer<typeof Option>[]>([]),
    [tickets, setTickets] = useState<z.infer<typeof Option>[]>([]),
    [ticketQuery, setTicketQuery] = useState("");
  const [to, setTo] = useState(""),
    [body, setBody] = useState(""),
    [handoff, setHandoff] = useState<"Ticket" | "Task" | null>(null),
    [handoffTitle, setHandoffTitle] = useState(""),
    [handoffBody, setHandoffBody] = useState("");
  const [link, setLink] = useState({
    companyId: "",
    projectId: "",
    ticketId: "",
    assigneeId: "",
    status: "open",
  });
  const mutation = useMutation(actions);
  const dirty =
    !!body ||
    !!handoff ||
    (!!detail &&
      JSON.stringify(link) !==
        JSON.stringify({
          companyId: detail.thread.companyId ?? "",
          projectId: detail.thread.projectId ?? "",
          ticketId: detail.thread.ticketId ?? "",
          assigneeId: detail.thread.assigneeId ?? "",
          status: detail.thread.status,
        }));
  useEffect(() => {
    draft?.report({ dirty, pending: mutation.busy });
    return () => draft?.report({ dirty: false, pending: false });
  }, [dirty, mutation.busy, draft]);
  useEffect(() => {
    if (!dirty) return;
    const guard = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", guard);
    return () => window.removeEventListener("beforeunload", guard);
  }, [dirty]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setError("");
    actions
      .execute("inbox.thread.get", { id: reference.id })
      .then((v) => {
        if (cancelled) return;
        const d = InboxThreadDetail.parse(v);
        setDetail(d);
        setLink({
          companyId: d.thread.companyId ?? "",
          projectId: d.thread.projectId ?? "",
          ticketId: d.thread.ticketId ?? "",
          assigneeId: d.thread.assigneeId ?? "",
          status: d.thread.status,
        });
        const last = d.messages
          .filter((m) => !m.deleted && m.direction === "inbound")
          .at(-1);
        const address = last?.from.match(/<([^<>]+)>/)?.[1] ?? last?.from ?? "";
        setTo((current) => current || address);
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, revision]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    void Promise.allSettled([
      options(actions, "workspace.company.list", "customer:read"),
      options(actions, "projects.project.list", "project:read"),
      options(actions, "workspace.member.list", "member:read"),
    ]).then((values) => {
      if (cancelled) return;
      for (const [i, v] of values.entries())
        if (v.status === "fulfilled")
          [setCompanies, setProjects, setMembers][i]!(v.value);
    });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  useEffect(() => {
    if (!actions?.permissions.includes("support:read")) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void actions
        .execute("support.ticket.list", { query: ticketQuery, limit: 100 })
        .then((value) => {
          const rows = z
            .array(z.object({ id: z.string(), subject: z.string() }))
            .parse(value);
          if (!cancelled)
            setTickets(rows.map((t) => ({ id: t.id, name: t.subject })));
        })
        .catch(() => {});
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, ticketQuery]);
  function changed() {
    setRevision((v) => v + 1);
    onChanged();
  }
  async function refresh() {
    if (draft && !(await draft.confirmDiscard())) return;
    setBody("");
    setHandoff(null);
    changed();
  }
  if (error) return <p role="alert">{error}</p>;
  if (!detail || !actions) return <p>Loading conversation…</p>;
  const t = detail.thread,
    write = actions.permissions.includes("inbox:write"),
    send = actions.permissions.includes("inbox:send");
  function select(
    label: string,
    value: string,
    choices: z.infer<typeof Option>[],
    key: keyof typeof link,
  ) {
    return (
      <label>
        {label}
        <select
          aria-label={label}
          value={value}
          disabled={mutation.busy}
          onChange={(e) =>
            setLink((old) => ({ ...old, [key]: e.target.value }))
          }
        >
          <option value="">None</option>
          {choices.map((c) => (
            <option value={c.id} key={c.id}>
              {c.name}
            </option>
          ))}
          {value && !choices.some((c) => c.id === value) && (
            <option value={value}>Linked record (unavailable)</option>
          )}
        </select>
      </label>
    );
  }
  return (
    <article className="inbox-record">
      <div className="record-heading">
        <div className="project-context">Customer conversation</div>
        <h2>{t.subject || "(No subject)"}</h2>
        <div className="inbox-actions">
          <button className="quiet" disabled={mutation.busy} onClick={() => void refresh()}>
            Refresh conversation
          </button>
          <a
            target="_blank"
            rel="noreferrer"
            href={`https://mail.google.com/mail/u/0/#all/${encodeURIComponent(t.providerId)}`}
          >
            Open in Gmail
          </a>
        </div>
      </div>
      {mutation.error && <p role="alert">{mutation.error}</p>}
      <section className="inbox-context">
        <h3>Customer context</h3>
        <div className="inbox-actions">
          {t.companyId && (
            <button
              onClick={() =>
                records.open({
                  module: "crm",
                  type: "company",
                  id: t.companyId!,
                })
              }
            >
              Open company
            </button>
          )}
          {t.projectId && (
            <button
              onClick={() =>
                records.open({
                  module: "projects",
                  type: "project",
                  id: t.projectId!,
                })
              }
            >
              Open project
            </button>
          )}
          {t.ticketId && (
            <button
              onClick={() =>
                records.open({
                  module: "support",
                  type: "ticket",
                  id: t.ticketId!,
                })
              }
            >
              Open ticket
            </button>
          )}
          {t.taskId && (
            <button
              onClick={() =>
                records.open({
                  module: "projects",
                  type: "task",
                  id: t.taskId!,
                })
              }
            >
              Open task
            </button>
          )}
        </div>
        {write && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void mutation.run(
                "inbox.thread.update",
                {
                  id: t.id,
                  expectedVersion: t.version,
                  ...link,
                  companyId: link.companyId || null,
                  projectId: link.projectId || null,
                  ticketId: link.ticketId || null,
                  assigneeId: link.assigneeId || null,
                },
                changed,
              );
            }}
          >
            <div className="inbox-fields">
              {select("Company", link.companyId, companies, "companyId")}
              {select("Project", link.projectId, projects, "projectId")}
              {select("Assignee", link.assigneeId, members, "assigneeId")}
              <label>
                Status
                <select
                  aria-label="Status"
                  value={link.status}
                  disabled={mutation.busy}
                  onChange={(e) =>
                    setLink((old) => ({ ...old, status: e.target.value }))
                  }
                >
                  {["open", "waiting", "resolved"].map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label>
                Find an existing ticket
                <input
                  value={ticketQuery}
                  disabled={mutation.busy}
                  onChange={(e) => setTicketQuery(e.target.value)}
                  placeholder="Search ticket subjects"
                />
              </label>
              {select(
                "Existing ticket (first 100 matches)",
                link.ticketId,
                tickets,
                "ticketId",
              )}
            </div>
            <button disabled={mutation.busy}>Save context</button>
          </form>
        )}
      </section>
      <section className="inbox-messages">
        <h3>Conversation</h3>
        <p className="record-caption">
          Latest {detail.messages.length} retained messages (maximum 100).
          Attachments and HTML remain in Gmail.
        </p>
        {detail.messages.map((m) => (
          <article key={m.id} className={`inbox-message ${m.direction}`}>
            <header>
              <strong>{m.deleted ? "Message removed" : m.from}</strong>
              <time>{new Date(m.sentAt).toLocaleString()}</time>
            </header>
            {!m.deleted && (
              <>
                <small>To: {m.to}</small>
                <p>{m.text}</p>
                {m.hasAttachments && (
                  <small>Attachments available in Gmail</small>
                )}
              </>
            )}
          </article>
        ))}
      </section>
      {write && (!t.ticketId || (!t.taskId && t.projectId)) && (
        <section>
          <h3>Turn the conversation into work</h3>
          <div className="inbox-actions">
            {!t.ticketId && actions.permissions.includes("support:write") && (
              <button
                disabled={mutation.busy}
                onClick={() => {
                  setHandoff("Ticket");
                  setHandoffTitle(t.subject.slice(0, 200));
                  setHandoffBody("");
                }}
              >
                Prepare support ticket
              </button>
            )}
            {!t.taskId &&
              t.projectId &&
              actions.permissions.includes("project:write") && (
                <button
                  disabled={mutation.busy}
                  onClick={() => {
                    setHandoff("Task");
                    setHandoffTitle(t.subject.slice(0, 200));
                    setHandoffBody("");
                  }}
                >
                  Prepare project task
                </button>
              )}
          </div>
          {handoff && (
            <form
              className="inbox-review"
              onSubmit={(e) => {
                e.preventDefault();
                void mutation.run(
                  `inbox.thread.create${handoff}`,
                  {
                    id: t.id,
                    expectedVersion: t.version,
                    title: handoffTitle,
                    description: handoffBody,
                  },
                  () => {
                    setHandoff(null);
                    changed();
                  },
                );
              }}
            >
              <h4>Review {handoff.toLowerCase()}</h4>
              <p>
                This text will be shared under{" "}
                {handoff === "Ticket" ? "Support" : "Projects"} access rules.
                Only include customer content appropriate for that audience.
              </p>
              <label>
                Title
                <input
                  required
                  maxLength={200}
                  value={handoffTitle}
                  disabled={mutation.busy}
                  onChange={(e) => setHandoffTitle(e.target.value)}
                />
              </label>
              <label>
                Description
                <textarea
                  maxLength={4000}
                  value={handoffBody}
                  disabled={mutation.busy}
                  onChange={(e) => setHandoffBody(e.target.value)}
                />
              </label>
              <div className="inbox-actions">
                <button disabled={mutation.busy} className="primary">
                  Create reviewed {handoff.toLowerCase()}
                </button>
                <button
                  className="quiet"
                  type="button"
                  disabled={mutation.busy}
                  onClick={() => setHandoff(null)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </section>
      )}
      {send && (
        <form
          className="inbox-compose"
          onSubmit={(e) => {
            e.preventDefault();
            const input = ReplyContent.safeParse({ to, body });
            if (!input.success) {
              mutation.setError("Enter one valid recipient and a reply.");
              return;
            }
            void mutation.run(
              "inbox.reply.save",
              { threadId: t.id, ...input.data },
              () => {
                setBody("");
                changed();
              },
            );
          }}
        >
          <h3>Prepare a reply</h3>
          <label>
            To
            <input
              type="email"
              required
              value={to}
              disabled={mutation.busy}
              onChange={(e) => setTo(e.target.value)}
            />
          </label>
          <label>
            Reply
            <textarea
              aria-label="Reply"
              required
              maxLength={20000}
              value={body}
              disabled={mutation.busy}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write a reply for review…"
            />
          </label>
          <button disabled={mutation.busy} className="primary">
            Save reply for review
          </button>
          <p className="record-caption">
            Saving does not send. Review the saved recipient and body below.
          </p>
        </form>
      )}
      <section>
        <h3>Replies and delivery</h3>
        {detail.replies.map((r) => (
          <article className="inbox-review" key={r.id}>
            <header>
              <strong>{r.status}</strong>
              <span> · To: {r.to}</span>
            </header>
            <p className="inbox-reply-body">{r.body}</p>
            {r.error && <p role="status">{r.error}</p>}
            {r.providerId && <small>Provider message: {r.providerId}</small>}
            <div className="inbox-actions">
              {r.status === "draft" && send && (
                <button
                  className="primary"
                  disabled={mutation.busy || !!body}
                  onClick={async () => {
                    const request = {
                      title: "Send reviewed reply",
                      message: `Send the saved reply above to ${r.to}? This sends an external email.`,
                      confirmLabel: "Approve and queue send",
                    };
                    if (
                      confirm
                        ? await confirm(request)
                        : window.confirm(request.message)
                    )
                      void mutation.run(
                        "inbox.reply.approve",
                        { id: r.id, expectedVersion: r.version },
                        changed,
                      );
                  }}
                >
                  Approve and queue send
                </button>
              )}
              {["draft", "queued"].includes(r.status) && send && (
                <button
                  disabled={mutation.busy}
                  onClick={() =>
                    void mutation.run(
                      "inbox.reply.cancel",
                      { id: r.id, expectedVersion: r.version },
                      changed,
                    )
                  }
                >
                  Cancel reply
                </button>
              )}
            </div>
            {r.status === "uncertain" &&
              actions.permissions.includes("inbox:manage") && (
                <Reconcile
                  busy={mutation.busy}
                  submit={(sent, providerId) =>
                    void mutation.run(
                      "inbox.reply.reconcile",
                      {
                        id: r.id,
                        expectedVersion: r.version,
                        sent,
                        providerId,
                        confirmed: true,
                      },
                      changed,
                    )
                  }
                />
              )}
          </article>
        ))}
      </section>
    </article>
  );
}
function Reconcile({
  busy,
  submit,
}: {
  busy: boolean;
  submit: (sent: boolean, providerId: string | null) => void;
}) {
  const [sent, setSent] = useState(false),
    [id, setId] = useState(""),
    [checked, setChecked] = useState(false);
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit(sent, sent ? id : null);
      }}
    >
      <h4>Owner reconciliation</h4>
      <p>
        Check the provider's Sent folder and message details before recording an
        outcome.
      </p>
      <label className="inbox-checkbox">
        <input
          type="checkbox"
          checked={sent}
          disabled={busy}
          onChange={(e) => setSent(e.target.checked)}
        />
        Google confirms the message was sent
      </label>
      {sent && (
        <label>
          Provider message ID
          <input
            required
            value={id}
            disabled={busy}
            onChange={(e) => setId(e.target.value)}
          />
        </label>
      )}
      <label className="inbox-checkbox">
        <input
          type="checkbox"
          checked={checked}
          disabled={busy}
          required
          onChange={(e) => setChecked(e.target.checked)}
        />
        I checked the provider and confirm this outcome
      </label>
      <button disabled={busy || !checked}>Record outcome</button>
    </form>
  );
}
