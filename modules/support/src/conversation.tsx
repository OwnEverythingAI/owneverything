import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import type { z } from "zod";
import {
  errorText,
  formatDateTime,
  type ActionClient,
} from "@owneverything/core/web";
import {
  SupportEmailStatus,
  TicketMessage,
  TicketMessagePage,
  TicketReplyResult,
} from "@owneverything/contracts";
import { Avatar } from "@owneverything/ui";
import { CannedReplyPicker, missingText } from "./canned-replies-web.tsx";
import { retryKey, type Note, type Options, type Ticket } from "./web-data.ts";

type Message = z.infer<typeof TicketMessage>;
type EmailStatus = z.infer<typeof SupportEmailStatus>;
type Pending = { fingerprint: string; key: string } | null;

/** The host dispatches this when a record another session touched has changed. */
const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";

/** What a reply's status means to the person reading the timeline. */
const replyStates: Record<
  Exclude<Message["status"], "received">,
  { label: string; tone: string }
> = {
  draft: { label: "Draft", tone: "" },
  queued: { label: "Queued to send", tone: " accent" },
  sending: { label: "Sending", tone: " accent" },
  sent: { label: "Sent", tone: " success" },
  uncertain: { label: "Uncertain", tone: " danger" },
  cancelled: { label: "Not sent", tone: " warn" },
};

/** `Ada <ada@example.com>` → `ada@example.com`, for the reply's recipient field. */
function addressOf(from: string) {
  return (/<([^<>\s]+)>\s*$/.exec(from.trim())?.[1] ?? from).trim();
}

/**
 * The ticket's conversation (ADR 0080): what the customer wrote, what the
 * desk replied and its internal notes, oldest first, with one composer under
 * it. A reply is saved first and the saved version is what gets sent; sending
 * only queues it, and the timeline shows what the worker then recorded.
 */
export function Conversation({
  ticket,
  actions,
  options,
  canWrite,
  notes,
  notesLoading,
  noteForm,
  Heading,
  onDraft,
}: {
  ticket: Ticket;
  actions: ActionClient | undefined;
  options: Options;
  canWrite: boolean;
  notes: Note[];
  notesLoading: boolean;
  /** The internal note form, owned by the ticket so its draft guard stays in one place. */
  noteForm: ReactNode;
  Heading: "h2" | "h4";
  /** Unsent reply text counts as an unsaved draft of the record. */
  onDraft(state: { dirty: boolean; pending: boolean }): void;
}) {
  const [status, setStatus] = useState<EmailStatus | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [older, setOlder] = useState<number | null>(null);
  const [loading, setLoading] = useState(Boolean(actions));
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [mode, setMode] = useState<"reply" | "note" | null>(null);
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [hint, setHint] = useState("");
  const [editing, setEditing] = useState<{ id: string; version: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rowError, setRowError] = useState<{ id: string; text: string } | null>(
    null,
  );
  const savePending = useRef<Pending>(null);
  const sendPending = useRef<Pending>(null);
  const rowPending = useRef<Pending>(null);
  const canSend = Boolean(actions?.permissions.includes("support:send"));
  const canReconcile = Boolean(actions?.permissions.includes("support:manage"));

  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    void actions
      .execute("support.email.status", {})
      .then((result) => {
        if (!cancelled) setStatus(SupportEmailStatus.parse(result));
      })
      // Without a status the composer stays on internal notes.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions]);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    void actions
      .execute("support.message.list", { ticketId: ticket.id, limit: 100 })
      .then((result) => {
        if (cancelled) return;
        const page = TicketMessagePage.parse(result);
        setMessages(page.rows);
        setOlder(page.nextOffset);
        setLoadError("");
      })
      .catch((cause) => {
        if (!cancelled) setLoadError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, ticket.id, revision]);
  // The worker and inbound mail change this ticket from outside this page.
  useEffect(() => {
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string; id?: string }>)
        .detail;
      if (detail?.module === "support" && detail.id === ticket.id)
        setRevision((value) => value + 1);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, changed);
    return () => window.removeEventListener(LIVE_INVALIDATION_EVENT, changed);
  }, [ticket.id]);
  useEffect(() => {
    onDraft({ dirty: text.length > 0, pending: busy });
  }, [text, busy]);

  const ready = Boolean(status?.ready);
  // Never someone who merely joined the thread: only the requester's own mail.
  const lastInbound = [...messages]
    .reverse()
    .find(
      (message) => message.direction === "inbound" && !message.senderMismatch,
    );
  const suggested =
    ticket.requesterEmail ?? (lastInbound ? addressOf(lastInbound.from) : "");
  // Reply first where there is someone to reply to; otherwise the note form.
  const current =
    mode ?? (ready && (suggested || messages.length) ? "reply" : "note");
  const recipient = to || suggested;

  const loadOlder = useCallback(async () => {
    if (!actions || older === null) return;
    try {
      const page = TicketMessagePage.parse(
        await actions.execute("support.message.list", {
          ticketId: ticket.id,
          limit: 100,
          offset: older,
        }),
      );
      setMessages((shown) => [
        ...page.rows.filter((row) => !shown.some((m) => m.id === row.id)),
        ...shown,
      ]);
      setOlder(page.nextOffset);
    } catch (cause) {
      setLoadError(errorText(cause));
    }
  }, [actions, older, ticket.id]);

  /** Save the composer as a draft; returns the saved version. */
  async function saveDraft() {
    const input = {
      ticketId: ticket.id,
      ...(editing ? { id: editing.id, expectedVersion: editing.version } : {}),
      to: recipient.trim(),
      body: text,
    };
    return TicketReplyResult.parse(
      await actions!.execute(
        "support.reply.save",
        input,
        retryKey(savePending, input),
      ),
    );
  }
  async function submit(event: { preventDefault(): void }, send: boolean) {
    event.preventDefault();
    if (!actions || !canWrite) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const saved = await saveDraft();
      // From here the text lives in the saved draft, whatever happens next.
      setText("");
      setHint("");
      setEditing(null);
      savePending.current = null;
      setRevision((value) => value + 1);
      if (!send) {
        setNotice("Draft saved. Nothing was sent.");
        return;
      }
      const input = { id: saved.id, expectedVersion: saved.version };
      await actions.execute(
        "support.reply.send",
        input,
        retryKey(sendPending, input),
      );
      sendPending.current = null;
      setNotice(`Queued to send to ${saved.to}.`);
      setRevision((value) => value + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  /** One step on a reply already in the timeline. */
  async function act(
    message: Message,
    action: "support.reply.send" | "support.reply.cancel",
  ) {
    if (!actions) return;
    const input = { id: message.id, expectedVersion: message.version };
    setBusy(true);
    setRowError(null);
    setNotice("");
    try {
      await actions.execute(action, input, retryKey(rowPending, [action, input]));
      rowPending.current = null;
    } catch (cause) {
      setRowError({ id: message.id, text: errorText(cause) });
    } finally {
      setBusy(false);
      setRevision((value) => value + 1);
    }
  }
  function edit(message: Message) {
    setMode("reply");
    setEditing({ id: message.id, version: message.version });
    setTo(message.to);
    setText(message.body);
    setError("");
    setNotice("");
  }

  const memberName = (id: string | null) =>
    id ? options.members.find((member) => member.id === id)?.name : undefined;
  const timeline = [
    ...messages.map((message) => ({ at: message.createdAt, message })),
    ...notes.map((note) => ({ at: note.createdAt, note })),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const waiting = loading || notesLoading;

  return (
    <section
      className="support-section"
      aria-label="Conversation and internal notes"
    >
      <div className="support-section-head">
        <Heading>Conversation</Heading>
        {ticket.requesterEmail && (
          <span className="record-caption">
            Requester: {ticket.requesterEmail}
          </span>
        )}
      </div>
      {loadError && (
        <p role="alert" className="notice danger">
          {loadError}
        </p>
      )}
      {waiting ? (
        <p role="status" className="module-status">
          Loading conversation…
        </p>
      ) : (
        !timeline.length && (
          <p className="module-empty">
            {canWrite
              ? "No messages or notes yet. Keep decisions and next steps here."
              : "No messages or notes yet."}
          </p>
        )
      )}
      {older !== null && (
        <button
          type="button"
          className="quiet"
          onClick={() => void loadOlder()}
        >
          Show earlier messages
        </button>
      )}
      {timeline.length > 0 && (
        <ol className="support-notes support-conversation">
          {timeline.map((entry) =>
            "note" in entry ? (
              <li key={entry.note.id} className="support-entry-note">
                <div className="support-note-meta">
                  <strong>
                    <Avatar name={memberName(entry.note.author.id)} size={18} />
                    {memberName(entry.note.author.id) ??
                      (entry.note.author.kind === "user"
                        ? "Former member"
                        : "Automation")}
                    <span className="badge">Internal note</span>
                  </strong>
                  <time dateTime={entry.note.createdAt}>
                    {formatDateTime(entry.note.createdAt)}
                  </time>
                </div>
                <p>{entry.note.body}</p>
              </li>
            ) : (
              <MessageEntry
                key={entry.message.id}
                message={entry.message}
                author={
                  entry.message.createdBy.kind === "user"
                    ? (memberName(entry.message.createdBy.id) ?? "Former member")
                    : entry.message.createdBy.kind === "agent"
                      ? "AI agent"
                      : "Automation"
                }
                approver={memberName(entry.message.approvedBy)}
                actions={actions}
                busy={busy}
                canWrite={canWrite && !ticket.mergedIntoId}
                canSend={canSend && ready}
                canReconcile={canReconcile}
                requester={ticket.requesterEmail}
                error={
                  rowError?.id === entry.message.id ? rowError.text : undefined
                }
                onSend={() => void act(entry.message, "support.reply.send")}
                onCancel={() => void act(entry.message, "support.reply.cancel")}
                onEdit={() => edit(entry.message)}
                onChanged={() => setRevision((value) => value + 1)}
              />
            ),
          )}
        </ol>
      )}
      {canWrite && actions && (
        <div className="support-composer">
          {ready && !ticket.mergedIntoId ? (
            <div
              className="segmented"
              role="group"
              aria-label="What to write"
            >
              <button
                type="button"
                aria-pressed={current === "reply"}
                onClick={() => setMode("reply")}
              >
                Reply by email
              </button>
              <button
                type="button"
                aria-pressed={current === "note"}
                onClick={() => setMode("note")}
              >
                Internal note
              </button>
            </div>
          ) : (
            status &&
            !ticket.mergedIntoId && (
              <p className="record-caption">
                {status.provider && !status.missing.length
                  ? "Email replies are off: this installation has not given Support its role map."
                  : "Email replies are not set up. A workspace owner adds the mail provider's keys under Support → Desk settings."}
              </p>
            )
          )}
          {current === "reply" && ready && !ticket.mergedIntoId ? (
            <form onSubmit={(event) => void submit(event, canSend)}>
              <fieldset className="record-fields">
                <label>
                  To
                  <input
                    aria-label="Reply recipient"
                    type="email"
                    required
                    maxLength={254}
                    value={recipient}
                    disabled={busy}
                    onChange={(event) => setTo(event.target.value)}
                  />
                </label>
                <label>
                  {editing ? "Edit reply" : "Reply"}
                  <textarea
                    aria-label="Reply to customer"
                    value={text}
                    onChange={(event) => setText(event.target.value)}
                    required
                    rows={5}
                    maxLength={20000}
                    disabled={busy}
                    placeholder="Plain text. The customer receives it by email."
                  />
                </label>
                <CannedReplyPicker
                  actions={actions}
                  ticketId={ticket.id}
                  disabled={busy}
                  insertLabel="Insert into reply"
                  onInsert={(body, missing) => {
                    setText((old) => (old ? `${old}\n\n${body}` : body));
                    setHint(missingText(missing));
                  }}
                />
                {hint && <p className="record-caption">{hint}</p>}
              </fieldset>
              {error && (
                <p role="alert" className="notice danger">
                  {error}
                </p>
              )}
              <div className="support-form-actions">
                <span className="record-caption">
                  Sent from {status?.inbox}. Sending queues the reply; this
                  timeline shows when it has gone.
                </span>
                {editing && (
                  <button
                    type="button"
                    className="quiet"
                    disabled={busy}
                    onClick={() => {
                      setEditing(null);
                      setText("");
                      setTo("");
                    }}
                  >
                    Stop editing
                  </button>
                )}
                {canSend && (
                  <button
                    type="button"
                    disabled={busy || !text.trim() || !recipient.trim()}
                    onClick={(event) => void submit(event, false)}
                  >
                    Save draft
                  </button>
                )}
                <button
                  className="primary"
                  disabled={busy || !text.trim() || !recipient.trim()}
                >
                  {busy ? "Working…" : canSend ? "Send reply" : "Save draft"}
                </button>
              </div>
            </form>
          ) : (
            noteForm
          )}
          {notice && (
            <p role="status" className="notice success">
              {notice}
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function MessageEntry({
  message,
  author,
  approver,
  actions,
  busy,
  canWrite,
  canSend,
  canReconcile,
  requester,
  error,
  onSend,
  onCancel,
  onEdit,
  onChanged,
}: {
  message: Message;
  author: string;
  approver: string | undefined;
  actions: ActionClient | undefined;
  busy: boolean;
  canWrite: boolean;
  canSend: boolean;
  canReconcile: boolean;
  requester: string | null;
  error: string | undefined;
  onSend(): void;
  onCancel(): void;
  onEdit(): void;
  onChanged(): void;
}) {
  const inbound = message.direction === "inbound";
  const state = inbound
    ? message.senderMismatch
      ? { label: "Not the requester", tone: " warn" }
      : { label: "Customer", tone: " accent" }
    : replyStates[message.status as keyof typeof replyStates];
  const moment = message.sentAt ?? message.createdAt;
  return (
    <li
      className={
        inbound
          ? `support-entry-inbound${message.senderMismatch ? " support-entry-other" : ""}`
          : "support-entry-reply"
      }
    >
      <div className="support-note-meta">
        <strong>
          <Avatar name={inbound ? message.from : author} size={18} />
          {inbound ? message.from || "Unknown sender" : author}
          <span className={`badge${state.tone}`}>{state.label}</span>
        </strong>
        <time dateTime={moment}>{formatDateTime(moment)}</time>
      </div>
      {!inbound && (
        <p className="record-caption">
          To {message.to}
          {/* Named when someone other than the author took the decision to send. */}
          {approver && message.approvedBy !== message.createdBy.id
            ? ` · send approved by ${approver}`
            : ""}
        </p>
      )}
      {message.senderMismatch && (
        <p className="notice warn" role="note">
          This sender is not the ticket&apos;s requester
          {requester ? ` (${requester})` : ""}. The message joined this ticket
          because it names an earlier message. Replies still go to the
          requester unless you change the recipient.
        </p>
      )}
      <p>{message.body}</p>
      {(message.truncated || message.hasAttachments) && (
        <p className="record-caption">
          {[
            message.truncated
              ? "This message was cut or has no plain-text body."
              : "",
            message.hasAttachments ? "It has attachments." : "",
          ]
            .filter(Boolean)
            .join(" ")}{" "}
          The rest stays in the mail provider.
        </p>
      )}
      {message.error && (
        <p
          className={`notice ${message.status === "uncertain" ? "danger" : "warn"}`}
          role="note"
        >
          {message.error}
        </p>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {canWrite && !inbound && (
        <div className="support-entry-actions">
          {(message.status === "draft" || message.status === "cancelled") && (
            <button type="button" className="quiet" disabled={busy} onClick={onEdit}>
              {message.status === "draft" ? "Edit draft" : "Edit and send again"}
            </button>
          )}
          {message.status === "draft" && canSend && (
            <button type="button" disabled={busy} onClick={onSend}>
              Send this draft
            </button>
          )}
          {(message.status === "draft" || message.status === "queued") && (
            <button type="button" className="quiet" disabled={busy} onClick={onCancel}>
              {message.status === "draft" ? "Discard draft" : "Cancel send"}
            </button>
          )}
        </div>
      )}
      {message.status === "uncertain" &&
        (canReconcile && actions ? (
          <Reconcile message={message} actions={actions} onChanged={onChanged} />
        ) : (
          <p className="record-caption">
            It is never sent again automatically. Someone who manages Support
            checks the mail provider and records what happened.
          </p>
        ))}
    </li>
  );
}

/** Record what the mail provider shows for a send whose outcome is unknown. */
function Reconcile({
  message,
  actions,
  onChanged,
}: {
  message: Message;
  actions: ActionClient;
  onChanged(): void;
}) {
  const [sent, setSent] = useState<"" | "yes" | "no">("");
  const [providerId, setProviderId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<Pending>(null);
  async function record(event: FormEvent) {
    event.preventDefault();
    if (!sent) return;
    const input = {
      id: message.id,
      expectedVersion: message.version,
      sent: sent === "yes",
      providerMessageId: sent === "yes" ? providerId.trim() : null,
      confirmed: true,
    };
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "support.reply.reconcile",
        input,
        retryKey(pending, input),
      );
      pending.current = null;
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="support-reconcile"
      aria-label="Record what happened to this reply"
      onSubmit={(event) => void record(event)}
    >
      <p className="record-caption">
        Check the provider&apos;s sent mail for this reply to {message.to},
        then record what you found. It is never sent again automatically.
      </p>
      <fieldset className="record-fields">
        <label>
          What the provider shows
          <select
            aria-label="What the provider shows"
            value={sent}
            disabled={busy}
            onChange={(event) => setSent(event.target.value as typeof sent)}
          >
            <option value="">Choose…</option>
            <option value="yes">It was sent</option>
            <option value="no">It was not sent</option>
          </select>
        </label>
        {sent === "yes" && (
          <label>
            Provider message ID
            <input
              aria-label="Provider message ID"
              value={providerId}
              required
              maxLength={998}
              disabled={busy}
              onChange={(event) => setProviderId(event.target.value)}
            />
          </label>
        )}
      </fieldset>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      <div className="support-form-actions">
        <button disabled={busy || !sent || (sent === "yes" && !providerId.trim())}>
          {busy ? "Recording…" : "Record outcome"}
        </button>
      </div>
    </form>
  );
}
