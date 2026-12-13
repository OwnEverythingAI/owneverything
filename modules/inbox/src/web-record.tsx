import { useEffect, useState } from "react";
import { z } from "zod";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { Envelope } from "@phosphor-icons/react/Envelope";
import { Paperclip } from "@phosphor-icons/react/Paperclip";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type RecordPageProps,
} from "@owneverything/core/web";
import {
  InboxReply,
  InboxThreadDetail,
  ReplyContent,
} from "@owneverything/contracts";
import { Avatar, Combobox } from "@owneverything/ui";
import { options, Option, threadStatus, useMutation } from "./web-utils.ts";
type Reply = z.infer<typeof InboxReply>;
/**
 * Where a saved reply stands. `note` is for a member who can send;
 * `readerNote` replaces it for a member who can only read.
 */
const replyState: Record<
  Reply["status"],
  { label: string; tone: string; note: string; readerNote?: string }
> = {
  draft: {
    label: "Draft",
    tone: "accent",
    note: "Saved, not sent. Approve it to queue the send.",
    readerNote: "Saved, not sent. A member who can send replies approves it.",
  },
  queued: {
    label: "Queued",
    tone: "warn",
    note: "It sends on the next sync. You can still cancel it.",
    readerNote: "Approved. It sends on the next sync.",
  },
  sending: { label: "Sending", tone: "warn", note: "Sending now." },
  sent: { label: "Sent", tone: "success", note: "" },
  uncertain: {
    label: "Uncertain",
    tone: "danger",
    note: "It may or may not have been sent. It is never retried automatically.",
  },
  cancelled: { label: "Cancelled", tone: "", note: "Not sent." },
};
/** Replies that still need someone, as opposed to sent and cancelled ones. */
const pendingStatuses: Reply["status"][] = [
  "draft",
  "queued",
  "sending",
  "uncertain",
];
/** "Dana Whitfield <dana@example.test>" as a name and an address. */
function sender(from: string) {
  const parts = from.match(/^\s*"?([^"<]*?)"?\s*<([^<>]+)>\s*$/);
  return parts?.[1]
    ? { name: parts[1], address: parts[2] }
    : { name: parts?.[2] ?? from, address: "" };
}
export function InboxRecord(props: RecordPageProps) {
  const {
    actions,
    reference,
    draft,
    records,
    onChanged,
    onUnavailable,
    confirm,
  } = props;
  const [detail, setDetail] = useState<z.infer<
      typeof InboxThreadDetail
    > | null>(null),
    // The failed load's error itself, so its status says whether the conversation is unavailable.
    [failure, setFailure] = useState<{ cause: unknown } | null>(null),
    [revision, setRevision] = useState(0),
    [companies, setCompanies] = useState<z.infer<typeof Option>[]>([]),
    [projects, setProjects] = useState<z.infer<typeof Option>[]>([]),
    [members, setMembers] = useState<z.infer<typeof Option>[]>([]),
    // The tickets the search found, and the name of every ticket seen so far.
    [tickets, setTickets] = useState<z.infer<typeof Option>[]>([]),
    [ticketNames, setTicketNames] = useState<Record<string, string>>({}),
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
    setFailure(null);
    actions
      .execute("inbox.thread.get", { id: reference.id })
      .then((v) => {
        if (cancelled) return;
        const d = InboxThreadDetail.parse(v);
        onUnavailable?.(false);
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
        if (cancelled) return;
        setFailure({ cause: e });
        // The host then leaves out the sections other apps add to the record.
        if (isUnavailable(e)) onUnavailable?.();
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
  // Read again when the linked ticket changes, so a ticket created here has its name.
  const linkedTicket = detail?.thread.ticketId;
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
          if (cancelled) return;
          setTickets(rows.map((t) => ({ id: t.id, name: t.subject })));
          setTicketNames((old) => ({
            ...old,
            ...Object.fromEntries(rows.map((t) => [t.id, t.subject])),
          }));
        })
        .catch(() => {});
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [actions, ticketQuery, linkedTicket]);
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
  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading, Subheading] =
    props.presentation === "full"
      ? (["h1", "h2", "h3"] as const)
      : (["h3", "h4", "h5"] as const);
  if (!actions)
    return (
      <p className="module-status" role="status">
        Sign in to a workspace to read conversations.
      </p>
    );
  if (failure) {
    const unavailable = isUnavailable(failure.cause);
    // In the panel the host's title is the heading, so this is a plain title.
    const Message = props.presentation === "full" ? "h1" : "strong";
    return (
      <div className="empty-state page-message" role="status">
        <Envelope size={20} aria-hidden="true" />
        <Message>
          {unavailable
            ? "This conversation is unavailable"
            : "This conversation did not load"}
        </Message>
        <p>
          {unavailable
            ? "It was removed, or its mailbox is not shared with you."
            : errorText(failure.cause)}
        </p>
        {!unavailable && (
          <button className="quiet" onClick={() => setRevision((v) => v + 1)}>
            Retry
          </button>
        )}
      </div>
    );
  }
  if (!detail)
    return (
      <p className="module-status" role="status">
        Loading conversation…
      </p>
    );
  const t = detail.thread,
    write = actions.permissions.includes("inbox:write"),
    send = actions.permissions.includes("inbox:send"),
    canTicket = !t.ticketId && actions.permissions.includes("support:write"),
    canTask = !t.taskId && actions.permissions.includes("project:write"),
    pending = detail.replies.filter((r) => pendingStatuses.includes(r.status)),
    earlier = detail.replies.filter((r) => !pendingStatuses.includes(r.status)),
    // The newest saved draft is the next step until someone starts typing again.
    nextDraft = body
      ? undefined
      : pending.find((r) => r.status === "draft")?.id;
  // What is waiting, said once where the record opens.
  const waiting = pending.some((r) => r.status === "uncertain")
    ? { label: "Send uncertain", tone: "danger" }
    : pending.some((r) => r.status === "draft")
      ? { label: "Draft to review", tone: "accent" }
      : pending.length
        ? { label: "Reply queued", tone: "warn" }
        : null;
  const memberName = (id: string | null) =>
    id ? members.find((m) => m.id === id)?.name : undefined;
  const name = (choices: z.infer<typeof Option>[], id: string) =>
    choices.find((c) => c.id === id)?.name;
  const links = [
    t.companyId && {
      kind: "Company",
      name: name(companies, t.companyId),
      ref: { module: "crm", type: "company", id: t.companyId },
    },
    t.projectId && {
      kind: "Project",
      name: name(projects, t.projectId),
      ref: { module: "projects", type: "project", id: t.projectId },
    },
    t.ticketId && {
      kind: "Ticket",
      name: ticketNames[t.ticketId],
      ref: { module: "support", type: "ticket", id: t.ticketId },
    },
    t.taskId && {
      kind: "Task",
      name: undefined,
      ref: { module: "projects", type: "task", id: t.taskId },
    },
  ].filter((l) => !!l);
  function select(
    label: string,
    value: string,
    choices: z.infer<typeof Option>[],
    key: keyof typeof link,
    none = "None",
  ) {
    return (
      <label>
        {label}
        <select
          aria-label={label}
          // The rail is narrow, so a long name is cut short.
          title={name(choices, value)}
          value={value}
          disabled={mutation.busy}
          onChange={(e) =>
            setLink((old) => ({ ...old, [key]: e.target.value }))
          }
        >
          <option value="">{none}</option>
          {choices.map((c) => (
            <option value={c.id} key={c.id}>
              {c.name}
            </option>
          ))}
          {value && !choices.some((c) => c.id === value) && (
            <option value={value}>Linked record, name unavailable</option>
          )}
        </select>
      </label>
    );
  }
  // The chosen ticket stays in the list with its name, whatever the search shows.
  const ticketOptions = [
    ...(link.ticketId && !tickets.some((c) => c.id === link.ticketId)
      ? [
          {
            id: link.ticketId,
            name:
              ticketNames[link.ticketId] ?? "Linked record, name unavailable",
          },
        ]
      : []),
    ...tickets,
  ].map((c) => ({ value: c.id, label: c.name }));
  function prepare(kind: "Ticket" | "Task") {
    setHandoff(kind);
    setHandoffTitle(t.subject.slice(0, 200));
    setHandoffBody("");
  }
  function replyHeader(r: Reply) {
    return (
      <>
        <span className={`badge ${replyState[r.status].tone}`}>
          {replyState[r.status].label}
        </span>
        <span>To {r.to}</span>
        <time dateTime={r.createdAt}>{formatDateTime(r.createdAt)}</time>
      </>
    );
  }
  function approval(r: Reply) {
    return (
      r.approvedAt && (
        <p className="record-caption">
          Approved{" "}
          <time dateTime={r.approvedAt}>{formatDateTime(r.approvedAt)}</time>
          {memberName(r.approvedBy) ? ` by ${memberName(r.approvedBy)}` : ""}
        </p>
      )
    );
  }
  return (
    <article className="inbox-record">
      <header className="inbox-record-header">
        <div>
          <Title className="inbox-record-title">
            {t.subject || "(No subject)"}
          </Title>
          <p className="record-caption">
            {waiting && (
              <span className={`badge ${waiting.tone}`}>{waiting.label}</span>
            )}
            <span>
              {detail.messages.length === 100
                ? "Latest 100 messages"
                : `${detail.messages.length} ${detail.messages.length === 1 ? "message" : "messages"}`}
              {" · Updated "}
              <time dateTime={t.updatedAt}>{formatDateTime(t.updatedAt)}</time>
            </span>
          </p>
        </div>
        <div className="toolbar-actions">
          <button
            className="quiet"
            disabled={mutation.busy}
            onClick={() => void refresh()}
          >
            Reload conversation
          </button>
          {detail.mailboxProvider === "gmail" &&
            !t.providerId.startsWith("compose:") &&
            !t.providerId.startsWith("<") &&
            !t.providerId.includes("@") && (
              <a
                className="button-link"
                target="_blank"
                rel="noreferrer"
                href={`https://mail.google.com/mail/u/0/#all/${encodeURIComponent(t.providerId)}`}
              >
                Open in Gmail
                <ArrowSquareOut size={14} aria-hidden="true" />
              </a>
            )}
        </div>
      </header>
      <div className="inbox-record-grid">
        <div className="inbox-record-main">
          {mutation.error && (
            <p role="alert" className="notice danger">
              <Warning size={16} aria-hidden="true" />
              <span>{mutation.error}</span>
            </p>
          )}
          <section className="inbox-messages" aria-label="Messages">
            <p className="record-caption">
              Plain text only. Attachments and formatting stay in Gmail.
            </p>
            {detail.messages.map((m) => {
              const from = sender(m.from);
              return (
                <article key={m.id} className="inbox-message">
                  <header>
                    {m.deleted ? (
                      <strong>Message removed</strong>
                    ) : (
                      <>
                        <strong>{from.name}</strong>
                        {from.address && (
                          <span className="inbox-address">{from.address}</span>
                        )}
                        {m.direction === "outbound" && (
                          <span className="badge">Sent</span>
                        )}
                      </>
                    )}
                    <time dateTime={m.sentAt}>{formatDateTime(m.sentAt)}</time>
                  </header>
                  {!m.deleted && (
                    <>
                      <p className="record-caption">To {m.to}</p>
                      <p className="inbox-message-text">{m.text}</p>
                      {m.hasAttachments && (
                        <p className="record-caption inbox-attachments">
                          <Paperclip size={14} aria-hidden="true" />
                          Attachments are in Gmail
                        </p>
                      )}
                    </>
                  )}
                </article>
              );
            })}
          </section>
          {pending.length > 0 && (
            <section>
              <Heading className="inbox-heading">Replies in progress</Heading>
              {pending.map((r) => (
                <article className="inbox-review" key={r.id}>
                  <header>{replyHeader(r)}</header>
                  <p className="inbox-message-text">{r.body}</p>
                  {approval(r)}
                  {r.error ? (
                    <p role="status" className="notice warn">
                      <Warning size={16} aria-hidden="true" />
                      <span>{r.error}</span>
                    </p>
                  ) : (
                    <p className="record-caption">
                      {(!send && replyState[r.status].readerNote) ||
                        replyState[r.status].note}
                    </p>
                  )}
                  {send && ["draft", "queued"].includes(r.status) && (
                    <div className="toolbar-actions">
                      {/* Approving asks first, in the host's confirmation dialog. */}
                      {r.status === "draft" && confirm && (
                        <button
                          className={r.id === nextDraft ? "primary" : undefined}
                          disabled={mutation.busy || !!body}
                          onClick={async () => {
                            const request = {
                              title: "Send reviewed reply",
                              message: `Send this reply to ${r.to}? This sends an external email.`,
                              confirmLabel: "Approve and queue send",
                            };
                            if (!(await confirm?.(request))) return;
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
                    </div>
                  )}
                  {r.status === "uncertain" &&
                    actions.permissions.includes("inbox:manage") && (
                      <Reconcile
                        Heading={Subheading}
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
              <Heading className="inbox-heading">Prepare a reply</Heading>
              <fieldset className="record-fields">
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
              </fieldset>
              <div className="toolbar-actions">
                <button
                  disabled={mutation.busy}
                  className={nextDraft ? undefined : "primary"}
                >
                  Save reply for review
                </button>
                <span className="record-caption">
                  Saving does not send. The saved reply appears above for
                  approval.
                </span>
              </div>
            </form>
          )}
          {write && (canTicket || canTask) && (
            <section>
              <Heading className="inbox-heading">
                Turn the conversation into work
              </Heading>
              <div className="toolbar-actions">
                {canTicket && (
                  <button
                    disabled={mutation.busy}
                    onClick={() => prepare("Ticket")}
                  >
                    Prepare support ticket
                  </button>
                )}
                {canTask && t.projectId && (
                  <button
                    disabled={mutation.busy}
                    onClick={() => prepare("Task")}
                  >
                    Prepare project task
                  </button>
                )}
                {canTask && !t.projectId && (
                  <span className="record-caption">
                    Link a project to prepare a project task.
                  </span>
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
                  <Subheading className="inbox-heading">
                    Review {handoff.toLowerCase()}
                  </Subheading>
                  <p className="record-caption">
                    This text will be shared under{" "}
                    {handoff === "Ticket" ? "Support" : "Projects"} access
                    rules. Only include customer content appropriate for that
                    audience.
                  </p>
                  <fieldset className="record-fields">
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
                  </fieldset>
                  <div className="toolbar-actions">
                    <button disabled={mutation.busy}>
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
          {earlier.length > 0 && (
            <section>
              <Heading className="inbox-heading">Earlier replies</Heading>
              <ul className="inbox-history">
                {earlier.map((r) => (
                  <li key={r.id}>
                    <details>
                      <summary>
                        <CaretRight size={12} aria-hidden="true" />
                        {replyHeader(r)}
                      </summary>
                      <p className="inbox-message-text">{r.body}</p>
                      {approval(r)}
                      {r.error && <p className="record-caption">{r.error}</p>}
                      {r.providerId && (
                        <p className="record-caption">
                          Provider message ID: {r.providerId}
                        </p>
                      )}
                    </details>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
        <aside className="inbox-record-rail" aria-label="Conversation details">
          {write ? (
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
              <div className="property-list">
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
                    {Object.entries(threadStatus).map(([value, s]) => (
                      <option key={value} value={value}>
                        {s.label}
                      </option>
                    ))}
                  </select>
                </label>
                {select(
                  "Assignee",
                  link.assigneeId,
                  members,
                  "assigneeId",
                  "Unassigned",
                )}
                {select("Company", link.companyId, companies, "companyId")}
                {select("Project", link.projectId, projects, "projectId")}
                {actions.permissions.includes("support:read") ? (
                  <div className="property-row">
                    <span>Ticket</span>
                    <Combobox
                      ariaLabel="Ticket"
                      placeholder="None"
                      searchPlaceholder="Search tickets…"
                      emptyText="No matching ticket."
                      clearable
                      disabled={mutation.busy}
                      options={ticketOptions}
                      value={link.ticketId || null}
                      onChange={(id) =>
                        setLink((old) => ({
                          ...old,
                          ticketId: typeof id === "string" ? id : "",
                        }))
                      }
                      onQueryChange={setTicketQuery}
                    />
                  </div>
                ) : (
                  select("Ticket", link.ticketId, tickets, "ticketId")
                )}
              </div>
              <button disabled={mutation.busy}>Save details</button>
            </form>
          ) : (
            <dl className="record-properties">
              <dt>Status</dt>
              <dd>
                <span className={`badge ${threadStatus[t.status].tone}`}>
                  {threadStatus[t.status].label}
                </span>
              </dd>
              <dt>Assignee</dt>
              <dd className="inbox-assignee">
                <Avatar name={memberName(t.assigneeId)} size={18} />
                <span>
                  {t.assigneeId
                    ? (memberName(t.assigneeId) ?? "Assigned")
                    : "Unassigned"}
                </span>
              </dd>
            </dl>
          )}
          {links.length > 0 && (
            <section className="task-relations" aria-label="Linked records">
              <Heading>Linked records</Heading>
              <ul>
                {links.map((l) => (
                  <li key={l.kind}>
                    <button
                      type="button"
                      className="record-related-link"
                      onClick={() => records.open(l.ref)}
                    >
                      {l.name ? (
                        <>
                          <span>{l.name}</span>
                          <small>{l.kind}</small>
                        </>
                      ) : (
                        `Open ${l.kind.toLowerCase()}`
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>
    </article>
  );
}
function Reconcile({
  Heading,
  busy,
  submit,
}: {
  Heading: "h3" | "h5";
  busy: boolean;
  submit: (sent: boolean, providerId: string | null) => void;
}) {
  const [sent, setSent] = useState(false),
    [id, setId] = useState(""),
    [checked, setChecked] = useState(false);
  return (
    <form
      className="inbox-reconcile"
      onSubmit={(e) => {
        e.preventDefault();
        submit(sent, sent ? id : null);
      }}
    >
      <Heading className="inbox-heading">Owner reconciliation</Heading>
      <p className="record-caption">
        Check the provider's Sent folder and message details before recording an
        outcome.
      </p>
      <fieldset className="record-fields" disabled={busy}>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={sent}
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
              onChange={(e) => setId(e.target.value)}
            />
          </label>
        )}
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={checked}
            required
            onChange={(e) => setChecked(e.target.checked)}
          />
          I checked the provider and confirm this outcome
        </label>
      </fieldset>
      <button disabled={busy || !checked}>Record outcome</button>
    </form>
  );
}
