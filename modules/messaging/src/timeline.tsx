import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { MessageView } from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { useDismissDetails } from "./controls.tsx";
import { MessageCard, type Viewer } from "./message-card.tsx";
import { errorText, mergeMessages, type Message } from "./web-shared.ts";

export { MessageCard } from "./message-card.tsx";

/** Consecutive messages from one author within this window share a header. */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

export function dayLabel(iso: string, now = new Date()) {
  const day = new Date(iso);
  const start = (d: Date) =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((start(now) - start(day)) / 86_400_000);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return day.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(day.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}
const sameDay = (a: string, b: string) =>
  new Date(a).toDateString() === new Date(b).toDateString();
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
    lastSequence.current = rows.at(-1)?.sequence ?? 0;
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
      : rows.find(
          (m) =>
            m.sequence > readSequence &&
            !(m.author.kind === "user" && m.author.id === viewer?.userId),
        )?.id;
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
          <p role="alert" className="collab-error">
            {error}
          </p>
        )}
        {root && (
          <div className="messaging-thread-root">
            {card(root)}
            <div className="messaging-divider">
              <span>
                {root.replies
                  ? `${root.replies} ${root.replies === 1 ? "reply" : "replies"}`
                  : "No replies yet"}
              </span>
            </div>
          </div>
        )}
        {more && rows.length > 0 && (
          <button
            className="messaging-older"
            disabled={loadingOlder}
            onClick={() => void older()}
          >
            Load older {parentId ? "replies" : "messages"}
          </button>
        )}
        {!rows.length && !error && !(parentId && root) && (
          <div className="messaging-empty">
            <h3>
              {loaded
                ? parentId
                  ? "Start a reply"
                  : "Start the conversation"
                : "Loading conversation…"}
            </h3>
            <p>
              {loaded
                ? "Updates, decisions, and questions belong here."
                : "Checking your access and loading messages."}
            </p>
          </div>
        )}
        {rows.map((m, i) => {
          const prev = rows[i - 1];
          // A thread's first reply continues the day of the message shown above it.
          const newDay = !sameDay(
            (prev ?? root)?.createdAt ?? "",
            m.createdAt,
          );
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
              {newDay && (
                <div className="messaging-day" role="separator">
                  <span>{dayLabel(m.createdAt)}</span>
                </div>
              )}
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
      {newMessages ? (
        <button className="messaging-jump" onClick={latest}>
          New messages ↓
        </button>
      ) : (
        away && (
          <button className="messaging-jump subtle" onClick={latest}>
            Jump to latest ↓
          </button>
        )
      )}
    </div>
  );
}

export function MessageSearch({
  actions,
  channelId,
  openThread,
}: {
  actions: ActionClient;
  channelId: string;
  openThread: (id: string) => void;
}) {
  const details = useDismissDetails();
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
    <details
      ref={details}
      name="conversation-tools"
      className="messaging-search"
    >
      <summary>Search this conversation</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <label>
          Search messages
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={200}
            required
          />
        </label>
        <button disabled={busy}>Search</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {results && (
        <div>
          <p>
            {results.length
              ? `Results for “${searched}”`
              : "No matching messages."}
          </p>
          {results.map((m) => (
            <MessageCard
              key={m.id}
              actions={actions}
              message={m}
              openThread={(id) => {
                openThread(id);
                if (details.current) details.current.open = false;
              }}
            />
          ))}
          {more && (
            <button
              disabled={busy}
              onClick={() => void search(results.at(-1)!.sequence)}
            >
              More results
            </button>
          )}
        </div>
      )}
    </details>
  );
}
