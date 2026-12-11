import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { z } from "zod";
import { MessageView } from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { MessageCard, type Viewer } from "./message-card.tsx";
import { mergeMessages, type Message } from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

export { MessageCard } from "./message-card.tsx";

/** Consecutive messages from one author within this window share a header. */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

/** The reader's calendar day for a moment, as `YYYY-MM-DD`. */
function localDay(value: string | Date) {
  const d = new Date(value);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function dayLabel(day: string, now = new Date()) {
  if (day === localDay(now)) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return day === localDay(yesterday) ? "Yesterday" : formatDay(day, now);
}
const daySeparator = (day: string) => (
  <div className="messaging-day" role="separator" aria-label={dayLabel(day)}>
    <time dateTime={day}>{dayLabel(day)}</time>
  </div>
);
const sameAuthor = (a: Message, b: Message) =>
  a.author.kind === b.author.kind && a.author.id === b.author.id;

export function Timeline({
  actions,
  channelId,
  parentId = null,
  refresh,
  sentVersion = 0,
  openThread,
  viewer,
  confirm,
  readSequence,
  editLast = 0,
}: {
  actions: ActionClient;
  channelId: string;
  parentId?: string | null;
  refresh: number;
  sentVersion?: number;
  openThread?: (id: string) => void;
  viewer?: Viewer;
  confirm?: ConfirmAction;
  /** The reader's stored read position when the conversation opened. */
  readSequence?: number;
  /** Incremented to edit the viewer's latest message in this timeline. */
  editLast?: number;
}) {
  const [rows, setRows] = useState<Message[]>([]),
    [root, setRoot] = useState<Message | null>(null),
    [error, setError] = useState(""),
    [loaded, setLoaded] = useState(false),
    [more, setMore] = useState(false),
    [loadingOlder, setLoadingOlder] = useState(false),
    [editing, setEditing] = useState<string | null>(null);
  const firstSequence = useRef<number | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null),
    stick = useRef(!parentId);
  const anchor = useRef<{ height: number; top: number } | null>(null);
  const lastSequence = useRef(0);
  const [newMessages, setNewMessages] = useState(false);
  const [away, setAway] = useState(false);
  // Messages from other people that arrived while this was open, for a screen reader.
  const [arrived, setArrived] = useState<string[]>([]);
  const mine = (m: Message) =>
    m.author.kind === "user" && m.author.id === viewer?.userId;
  const replace = (message: Message) => {
    setRows((old) => old.map((m) => (m.id === message.id ? message : m)));
    setRoot((old) => (old?.id === message.id ? message : old));
  };
  useLayoutEffect(() => {
    if (sentVersion > 0) {
      stick.current = true;
      setNewMessages(false);
      setAway(false);
      if (scroll.current)
        scroll.current.scrollTop = scroll.current.scrollHeight;
    }
  }, [sentVersion]);
  useEffect(() => {
    if (!editLast || !viewer) return;
    const mine = [...rows]
      .reverse()
      .find(
        (m) =>
          m.author.kind === "user" &&
          m.author.id === viewer.userId &&
          !m.deletedAt,
      );
    if (mine) {
      setEditing(mine.id);
    }
    // Only a new request should start editing, not later polls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editLast]);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el) return;
    if (anchor.current) {
      el.scrollTop =
        anchor.current.top + el.scrollHeight - anchor.current.height;
      anchor.current = null;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    } else if (
      lastSequence.current &&
      (rows.at(-1)?.sequence ?? 0) > lastSequence.current
    ) {
      setNewMessages(true);
    }
    const fresh = rows.filter(
      (m) => m.sequence > lastSequence.current && !mine(m),
    );
    // Not the history a conversation opens with: only what arrives after it.
    if (lastSequence.current && fresh.length)
      setArrived(fresh.map((m) => m.id));
    lastSequence.current = rows.at(-1)?.sequence ?? 0;
    // Only new rows matter here, not who is reading.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (document.visibilityState !== "hidden") {
          const loadedFrom = firstSequence.current;
          const [result, parent] = await Promise.all([
            actions.execute("messaging.message.list", {
              channelId,
              parentId,
              limit: 50,
              ...(loadedFrom ? { fromSequence: loadedFrom } : {}),
            }),
            parentId
              ? actions.execute("messaging.message.get", {
                  channelId,
                  id: parentId,
                })
              : Promise.resolve(null),
          ]);
          const fresh = z.array(MessageView).parse(result);
          let batch = fresh;
          // Fill a burst larger than one page and refresh reply counts on loaded roots.
          while (
            batch.length === 50 &&
            loadedFrom !== undefined &&
            batch[0]!.sequence > loadedFrom
          ) {
            batch = z.array(MessageView).parse(
              await actions.execute("messaging.message.list", {
                channelId,
                parentId,
                before: batch[0]!.sequence,
                fromSequence: loadedFrom,
                limit: 50,
              }),
            );
            fresh.unshift(...batch);
          }
          if (active) {
            if (fresh[0])
              firstSequence.current = Math.min(
                firstSequence.current ?? fresh[0].sequence,
                fresh[0].sequence,
              );
            if (loadedFrom === undefined) setMore(batch.length === 50);
            setRows((old) => mergeMessages(old, fresh));
            setRoot(parent ? MessageView.parse(parent) : null);
            setError("");
            setLoaded(true);
          }
        }
      } catch (e) {
        if (active) {
          setRows([]);
          firstSequence.current = undefined;
          setRoot(null);
          setError(errorText(e));
        }
      } finally {
        if (active) timer = setTimeout(() => void load(), 3000);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [actions, channelId, parentId, refresh]);
  async function older() {
    setLoadingOlder(true);
    try {
      const batch = z.array(MessageView).parse(
        await actions.execute("messaging.message.list", {
          channelId,
          parentId,
          before: rows[0]!.sequence,
          limit: 50,
        }),
      );
      if (scroll.current)
        anchor.current = {
          height: scroll.current.scrollHeight,
          top: scroll.current.scrollTop,
        };
      stick.current = false;
      firstSequence.current = batch[0]?.sequence ?? firstSequence.current;
      setRows((old) => mergeMessages(old, batch));
      setMore(batch.length === 50);
    } catch (e) {
      setRows([]);
      firstSequence.current = undefined;
      setRoot(null);
      setError(errorText(e));
    } finally {
      setLoadingOlder(false);
    }
  }
  function latest() {
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    stick.current = true;
    setNewMessages(false);
    setAway(false);
  }
  const firstUnread =
    readSequence === undefined
      ? undefined
      : rows.find((m) => m.sequence > readSequence && !mine(m))?.id;
  const card = (m: Message, grouped = false) => (
    <MessageCard
      actions={actions}
      message={m}
      grouped={grouped}
      editing={editing === m.id}
      setEditing={(on) => setEditing(on ? m.id : null)}
      updated={replace}
      {...(viewer ? { viewer } : {})}
      {...(confirm ? { confirm } : {})}
      {...(openThread ? { openThread } : {})}
    />
  );
  return (
    <div className="messaging-timeline-wrap">
      <div
        ref={scroll}
        onScroll={() => {
          const el = scroll.current;
          if (el) {
            stick.current =
              el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 400);
            if (stick.current) setNewMessages(false);
          }
        }}
        className="messaging-timeline"
        tabIndex={0}
        role="region"
        aria-label={parentId ? "Thread messages" : "Channel messages"}
      >
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {root && (
          <>
            {daySeparator(localDay(root.createdAt))}
            {card(root)}
            <div className="messaging-divider">
              <span>
                {root.replies
                  ? `${root.replies} ${root.replies === 1 ? "reply" : "replies"}`
                  : "No replies yet"}
              </span>
            </div>
          </>
        )}
        {more && rows.length > 0 && (
          <button
            className="quiet messaging-older"
            disabled={loadingOlder}
            onClick={() => void older()}
          >
            Load older {parentId ? "replies" : "messages"}
          </button>
        )}
        {/* A loaded thread always has its root, so only a channel can be empty. */}
        {!rows.length &&
          !error &&
          !root &&
          (loaded ? (
            <div className="empty-state">
              <ChatCircle size={20} aria-hidden="true" />
              <h2>No messages yet</h2>
              <p>
                {viewer?.write
                  ? "Write the first message below."
                  : "Messages will appear here as people post them."}
              </p>
            </div>
          ) : (
            <p className="module-status" role="status">
              <Owen state="spin" className="oe-owen-inline" />
              Loading messages…
            </p>
          ))}
        {rows.map((m, i) => {
          const prev = rows[i - 1];
          const day = localDay(m.createdAt);
          // A thread's first reply continues the day of the message shown above it.
          const before = (prev ?? root)?.createdAt;
          const newDay = !before || localDay(before) !== day;
          const divider = m.id === firstUnread;
          const grouped =
            !!prev &&
            !newDay &&
            !divider &&
            sameAuthor(prev, m) &&
            !prev.deletedAt &&
            prev.replies === 0 &&
            new Date(m.createdAt).getTime() -
              new Date(prev.createdAt).getTime() <
              GROUP_WINDOW_MS;
          return (
            <Fragment key={m.id}>
              {newDay && daySeparator(day)}
              {divider && (
                <div
                  className="messaging-new-divider"
                  role="separator"
                  aria-label="New since you last marked this conversation read"
                >
                  <span>New</span>
                </div>
              )}
              {card(m, grouped)}
            </Fragment>
          );
        })}
      </div>
      {/* Read from the rows, so a deleted message leaves this announcement too. */}
      <p className="sr-only" role="status">
        {rows
          .filter((m) => arrived.includes(m.id) && !m.deletedAt)
          .map((m) => `${m.authorName}: ${m.body}`)
          .join("\n")}
      </p>
      {newMessages ? (
        <button className="messaging-jump new" onClick={latest}>
          New messages ↓
        </button>
      ) : (
        away && (
          <button className="messaging-jump" onClick={latest}>
            Jump to latest ↓
          </button>
        )
      )}
    </div>
  );
}

/** Search one conversation. Results open their thread through `openThread`. */
export function MessageSearch({
  actions,
  channelId,
  openThread,
  viewer,
}: {
  actions: ActionClient;
  channelId: string;
  openThread: (id: string) => void;
  viewer?: Viewer;
}) {
  const [query, setQuery] = useState(""),
    [results, setResults] = useState<Message[] | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [more, setMore] = useState(false),
    [searched, setSearched] = useState("");
  async function search(before?: number) {
    const q = before ? searched : query.trim();
    if (!q) return;
    setBusy(true);
    setError("");
    try {
      const batch = z.array(MessageView).parse(
        await actions.execute("messaging.message.search", {
          channelId,
          query: q,
          ...(before ? { before } : {}),
          limit: 50,
        }),
      );
      setSearched(q);
      setResults((old) => (before ? [...(old ?? []), ...batch] : batch));
      setMore(batch.length === 50);
    } catch (e) {
      setResults(null);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="messaging-search">
      <form
        className="messaging-inline-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <label className="search">
          <MagnifyingGlass size={14} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search messages"
            placeholder="Words in a message"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={200}
            required
          />
        </label>
        <button disabled={busy}>Search</button>
      </form>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {results && (
        <>
          <p className="record-caption" role="status">
            {results.length
              ? `Results for “${searched}”`
              : `No messages match “${searched}”.`}
          </p>
          {results.map((m) => (
            <MessageCard
              key={m.id}
              actions={actions}
              message={m}
              openThread={openThread}
              dated
              {...(viewer ? { viewer } : {})}
            />
          ))}
          {more && (
            <button
              className="quiet"
              disabled={busy}
              onClick={() => void search(results.at(-1)!.sequence)}
            >
              Load more
            </button>
          )}
        </>
      )}
    </div>
  );
}
