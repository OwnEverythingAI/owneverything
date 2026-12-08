import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { ArrowBendUpLeft } from "@phosphor-icons/react/ArrowBendUpLeft";
import { Link } from "@phosphor-icons/react/Link";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { Smiley } from "@phosphor-icons/react/Smiley";
import { Trash } from "@phosphor-icons/react/Trash";
import { MessageRecord, MessageView } from "@owneverything/contracts";
import type {
  ActionClient,
  ConfirmAction,
  RecordNavigation,
} from "@owneverything/core/web";
import { DocumentLink } from "./document-link.tsx";
import { errorText, type Message } from "./web-shared.ts";

/** A small, fixed palette keeps reactions quick to choose and scan. */
export const REACTIONS = ["👍", "❤️", "😄", "🎉", "👀", "✅", "🙏", "🚀"];

/** Who is reading, as reported by `messaging.channel.access`. */
export type Viewer = { userId: string; write: boolean };

export const messageLink = (channelId: string, rootId: string) =>
  `/messaging?channelId=${encodeURIComponent(channelId)}&threadId=${encodeURIComponent(rootId)}`;

const time = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
const full = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
export function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (
    (parts[0]?.[0] ?? "?") + (parts.length > 1 ? (parts.at(-1)?.[0] ?? "") : "")
  ).toUpperCase();
}
/** Stable per-person hue so consecutive speakers are easy to tell apart. */
export function hue(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

const URL_PATTERN = /\bhttps?:\/\/[^\s<>"']+/g;
/** Plain text with web addresses as links; no HTML or Markdown is interpreted. */
export function MessageText({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const url = match[0].replace(/[.,!?;:)\]]+$/, "");
    const start = match.index;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <a key={start} href={url} target="_blank" rel="noopener noreferrer">
        {url}
      </a>,
    );
    last = start + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

type Attempt = { fingerprint: string; key: string };
function keyFor(ref: { current: Attempt | null }, input: unknown) {
  const fingerprint = JSON.stringify(input);
  if (ref.current?.fingerprint !== fingerprint)
    ref.current = { fingerprint, key: crypto.randomUUID() };
  return ref.current.key;
}

export function MessageCard({
  actions,
  message,
  openThread,
  records,
  viewer,
  confirm,
  grouped = false,
  editing = false,
  setEditing,
  updated,
}: {
  actions: ActionClient;
  records?: RecordNavigation;
  message: Message;
  openThread?: (id: string) => void;
  viewer?: Viewer;
  confirm?: ConfirmAction;
  /** A continuation from the same author shortly after their previous message. */
  grouped?: boolean;
  editing?: boolean;
  setEditing?: (editing: boolean) => void;
  updated?: (message: Message) => void;
}) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);
  // Touch screens have no hover; a tap on the message reveals its actions.
  const [active, setActive] = useState(false);
  const deleteAttempt = useRef<Attempt | null>(null);
  const deleted = Boolean(message.deletedAt);
  const own =
    viewer !== undefined &&
    message.author.kind === "user" &&
    message.author.id === viewer.userId;
  const canChange = Boolean(own && viewer?.write && !deleted && updated);
  const canReact = Boolean(viewer?.write && !deleted && updated);
  const mentionsMe =
    viewer !== undefined &&
    message.mentions.some((p) => p.id === viewer.userId);
  const rootId = message.parentId ?? message.id;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const react = (emoji: string, add: boolean) =>
    run(async () => {
      setPicking(false);
      const view = MessageView.parse(
        await actions.execute(
          "messaging.message.react",
          { channelId: message.channelId, id: message.id, emoji, add },
          crypto.randomUUID(),
        ),
      );
      updated?.(view);
    });
  const remove = () =>
    run(async () => {
      const ok = confirm
        ? await confirm({
            title: "Delete this message?",
            message:
              "Its text is removed for everyone in this conversation. Thread replies stay. People who already read it may remember it.",
            confirmLabel: "Delete",
            tone: "danger",
            cancelLabel: "Keep message",
          })
        : window.confirm("Delete this message for everyone?");
      if (!ok) return;
      const input = {
        channelId: message.channelId,
        id: message.id,
        expectedVersion: message.version,
      };
      const row = MessageRecord.parse(
        await actions.execute(
          "messaging.message.delete",
          input,
          keyFor(deleteAttempt, input),
        ),
      );
      deleteAttempt.current = null;
      updated?.({ ...message, ...row, reactions: [] });
    });
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(
        new URL(messageLink(message.channelId, rootId), window.location.origin)
          .href,
      );
      setCopied(true);
    } catch {
      setError("Copying is unavailable in this browser.");
    }
  }

  return (
    <article
      className={[
        "messaging-message",
        grouped ? "grouped" : "",
        mentionsMe ? "mentions-me" : "",
        editing ? "editing" : "",
        deleted ? "deleted" : "",
        active ? "active" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onClick={(e) => {
        if (
          !(e.target as HTMLElement).closest(
            "a, button, input, textarea, select, summary",
          )
        )
          setActive((on) => !on);
      }}
      aria-label={`${message.authorName}, ${full(message.createdAt)}`}
    >
      {grouped ? (
        <time
          className="messaging-gutter-time"
          dateTime={message.createdAt}
          title={full(message.createdAt)}
        >
          {time(message.createdAt)}
        </time>
      ) : (
        <div
          className="messaging-avatar"
          aria-hidden="true"
          style={{ "--hue": hue(message.author.id) } as CSSProperties}
        >
          {initials(message.authorName)}
        </div>
      )}
      <div className="messaging-message-content">
        {!grouped && (
          <header>
            <strong>{message.authorName}</strong>
            {message.author.kind !== "user" && (
              <span className="messaging-badge">{message.author.kind}</span>
            )}
            <time dateTime={message.createdAt} title={full(message.createdAt)}>
              {time(message.createdAt)}
            </time>
          </header>
        )}
        {deleted ? (
          <p className="messaging-body messaging-tombstone">
            This message was deleted.
          </p>
        ) : editing && setEditing ? (
          <EditMessageForm
            actions={actions}
            message={message}
            close={() => setEditing(false)}
            saved={(row) => {
              updated?.({ ...message, ...row });
              setEditing(false);
            }}
          />
        ) : (
          <p className="messaging-body">
            <MessageText text={message.body} />
            {message.editedAt && (
              <span
                className="messaging-edited"
                title={`Edited ${full(message.editedAt)}`}
              >
                {" "}
                (edited)
              </span>
            )}
          </p>
        )}
        {!deleted && message.mentions.length > 0 && (
          <p className="messaging-mentions">
            <span className="messaging-sr">Notified </span>
            {message.mentions.map((p) => (
              <span
                key={p.id}
                className={p.id === viewer?.userId ? "me" : undefined}
              >
                @{p.name}
              </span>
            ))}
          </p>
        )}
        {message.documentId &&
          (records ? (
            <button
              className="messaging-document-link"
              onClick={() =>
                records.open({
                  module: "documents",
                  type: "document",
                  id: message.documentId!,
                })
              }
            >
              Open linked document
            </button>
          ) : (
            <DocumentLink actions={actions} id={message.documentId} />
          ))}
        {message.reactions.length > 0 && (
          <div className="messaging-reactions" aria-label="Reactions">
            {message.reactions.map((r) => (
              <button
                key={r.emoji}
                type="button"
                aria-pressed={r.mine}
                className={r.mine ? "mine" : undefined}
                disabled={!canReact || busy}
                aria-label={`${r.emoji} ${r.count}${r.mine ? ", including you" : ""}`}
                onClick={() => void react(r.emoji, !r.mine)}
              >
                <span aria-hidden="true">{r.emoji}</span>
                <span aria-hidden="true">{r.count}</span>
              </button>
            ))}
          </div>
        )}
        {openThread && (message.parentId || message.replies > 0) && (
          <button
            className="messaging-thread-button"
            onClick={() => openThread(rootId)}
          >
            {message.parentId
              ? "Open thread"
              : `${message.replies} ${message.replies === 1 ? "reply" : "replies"}`}
          </button>
        )}
        {error && (
          <p role="alert" className="collab-error">
            {error}
          </p>
        )}
        {copied && (
          <p role="status" className="messaging-muted">
            Link copied
          </p>
        )}
      </div>
      {!editing && (canReact || openThread || canChange || updated) && (
        <div
          className="messaging-actions"
          role="toolbar"
          aria-label={`Actions for message from ${message.authorName}`}
        >
          {canReact && (
            <button
              type="button"
              className="icon-button"
              aria-label="Add reaction"
              title="Add reaction"
              aria-expanded={picking}
              disabled={busy}
              onClick={() => setPicking(!picking)}
            >
              <Smiley size={16} />
            </button>
          )}
          {openThread && !message.parentId && message.replies === 0 && (
            <button
              type="button"
              className="icon-button"
              aria-label="Reply in thread"
              title="Reply in thread"
              onClick={() => openThread(message.id)}
            >
              <ArrowBendUpLeft size={16} />
            </button>
          )}
          {updated && !deleted && (
            <button
              type="button"
              className="icon-button"
              aria-label="Copy link to message"
              title="Copy link"
              onClick={() => void copyLink()}
            >
              <Link size={16} />
            </button>
          )}
          {canChange && setEditing && (
            <button
              type="button"
              className="icon-button"
              aria-label="Edit message"
              title="Edit"
              disabled={busy}
              onClick={() => setEditing(true)}
            >
              <PencilSimple size={16} />
            </button>
          )}
          {canChange && (
            <button
              type="button"
              className="icon-button danger"
              aria-label="Delete message"
              title="Delete"
              disabled={busy}
              onClick={() => void remove()}
            >
              <Trash size={16} />
            </button>
          )}
          {picking && (
            <div
              className="messaging-reaction-picker"
              role="group"
              aria-label="Choose a reaction"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  setPicking(false);
                }
              }}
            >
              {REACTIONS.map((emoji, i) => {
                const mine = message.reactions.some(
                  (r) => r.emoji === emoji && r.mine,
                );
                return (
                  <button
                    key={emoji}
                    type="button"
                    autoFocus={i === 0}
                    aria-pressed={mine}
                    aria-label={`React with ${emoji}`}
                    onClick={() => void react(emoji, !mine)}
                  >
                    {emoji}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function EditMessageForm({
  actions,
  message,
  close,
  saved,
}: {
  actions: ActionClient;
  message: Message;
  close: () => void;
  saved: (row: ReturnType<typeof MessageRecord.parse>) => void;
}) {
  const [body, setBody] = useState(message.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const attempt = useRef<Attempt | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    requestAnimationFrame(() =>
      el.closest(".messaging-message")?.scrollIntoView({ block: "nearest" }),
    );
  }, []);
  useEffect(() => {
    const el = input.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
    }
  }, [body]);
  async function save() {
    const text = body.trim();
    if (!text || busy) return;
    if (text === message.body) return close();
    setBusy(true);
    setError("");
    const request = {
      channelId: message.channelId,
      id: message.id,
      body: text,
      expectedVersion: message.version,
    };
    try {
      const row = MessageRecord.parse(
        await actions.execute(
          "messaging.message.edit",
          request,
          keyFor(attempt, request),
        ),
      );
      saved(row);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="messaging-edit"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <textarea
        ref={input}
        aria-label="Edit message"
        value={body}
        maxLength={8000}
        readOnly={busy}
        rows={1}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            e.nativeEvent.keyCode !== 229
          ) {
            e.preventDefault();
            void save();
          }
        }}
      />
      {error && (
        <p role="alert" className="collab-error">
          {error}
        </p>
      )}
      <div>
        <small>Enter to save · Esc to cancel · Mentions are not re-sent</small>
        <button className="quiet" type="button" onClick={close} disabled={busy}>
          Cancel
        </button>
        <button className="primary" disabled={busy || !body.trim()}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}
