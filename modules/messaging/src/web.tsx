import "./messaging.css";
import { MessageRecordView } from "./message-record.tsx";
import { messageSearch } from "./search-web.ts";
import { useEffect, useRef, useState } from "react";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { Keyboard } from "@phosphor-icons/react/Keyboard";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { Tray } from "@phosphor-icons/react/Tray";
import { z } from "zod";
import {
  ChannelRecord,
  ChannelSummary,
  ProjectRecord,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { Avatar, Combobox, Owen } from "@owneverything/ui";
import { manifest } from "./index.ts";
import { Dialog } from "./controls.tsx";
import type { DraftStore } from "./composer.tsx";
import { Conversation, ConversationIcon } from "./conversation.tsx";
import {
  directory,
  type Conversation as ConversationType,
  type Person,
} from "./web-shared.ts";
function Messaging({ actions, ...props }: ModulePageProps) {
  return actions ? (
    <MessagingWorkspace actions={actions} {...props} />
  ) : (
    <section className="module-page" aria-labelledby="messaging-title">
      <div className="page-heading">
        <div>
          <h1 id="messaging-title">Messages</h1>
          <p>Channels, direct messages and threads for your team.</p>
        </div>
      </div>
      <div className="empty-state">
        <ChatCircle size={20} aria-hidden="true" />
        <h2>No conversations in this preview</h2>
        <p>
          Sign in to a configured workspace to create channels, send direct
          messages and reply in threads.
        </p>
      </div>
    </section>
  );
}
/** Shortcuts shown in the help panel; each is implemented below or in the composer. */
const SHORTCUTS: [string, string][] = [
  ["Enter", "Send the message"],
  ["Shift+Enter", "Start a new line"],
  ["↑", "Edit your last message from an empty composer"],
  ["Esc", "Cancel an edit, close a picker or close the thread"],
  ["Alt+K", "Jump to a conversation"],
  ["Alt+↑ / Alt+↓", "Previous or next conversation"],
  ["Alt+Shift+↑ / Alt+Shift+↓", "Previous or next unread conversation"],
  ["?", "Show these shortcuts"],
];
const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/**
 * The conversation a workspace link asks for: an ID, `""` for the unread
 * view, or `null` when the link says nothing.
 */
function savedChannel(viewState: ModulePageProps["viewState"]) {
  const value = viewState?.value ?? {};
  if (value["view"] === "unread") return "";
  return typeof value["channelId"] === "string" ? value["channelId"] : null;
}

/** Conversations as rows that open them, with their unread counts. */
function ConversationTable({
  rows,
  choose,
}: {
  rows: ConversationType[];
  choose: (id: string) => void;
}) {
  return (
    <table className="list-table">
      <thead>
        <tr>
          <th>Conversation</th>
          <th className="numeric">Unread</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => (
          <tr key={c.id}>
            <td>
              <button
                type="button"
                className="record-link"
                onClick={() => choose(c.id)}
              >
                <ConversationIcon visibility={c.visibility} />
                <span>{c.name}</span>
              </button>
            </td>
            <td className="numeric">{c.unread > 0 && c.unread}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * The conversation switcher: a search field above every conversation. Enter
 * opens the first match, and the arrow keys move between the field and the
 * rows.
 */
function Switcher({
  channels,
  choose,
}: {
  channels: ConversationType[];
  choose: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const matches = channels
    .filter((c) => c.name.toLowerCase().includes(query.trim().toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <form
      className="messaging-switcher"
      onSubmit={(e) => {
        e.preventDefault();
        if (matches[0]) choose(matches[0].id);
      }}
      onKeyDown={(e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        const stops = [
          ...e.currentTarget.querySelectorAll<HTMLElement>("input, button"),
        ];
        const next =
          stops[
            stops.indexOf(e.target as HTMLElement) +
              (e.key === "ArrowDown" ? 1 : -1)
          ];
        if (next) {
          e.preventDefault();
          next.focus();
        }
      }}
    >
      <label className="search">
        <MagnifyingGlass size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="Search conversations"
          placeholder="Search channels and people"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>
      {matches.length ? (
        <ConversationTable rows={matches} choose={choose} />
      ) : (
        <p className="module-empty" role="status">
          {query ? "No conversations match your search." : "No conversations yet."}
        </p>
      )}
    </form>
  );
}

function MessagingWorkspace({
  actions,
  navigation,
  viewState,
  Dialog: Panel,
  confirm,
}: ModulePageProps & { actions: ActionClient }) {
  const drafts = useRef<DraftStore>(new Map());
  const opening = useRef(false);
  const creationAttempt = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const [teammate, setTeammate] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [help, setHelp] = useState(false);
  const order = useRef<ConversationType[]>([]);
  const selectedRef = useRef("");
  useEffect(() => {
    function step(direction: 1 | -1, unreadOnly: boolean) {
      const list = order.current;
      if (!list.length) return;
      const at = list.findIndex((c) => c.id === selectedRef.current);
      for (let n = 1; n <= list.length; n++) {
        const index =
          at < 0
            ? direction > 0
              ? n - 1
              : list.length - n
            : (at + direction * n + list.length * n) % list.length;
        const next = list[index]!;
        if (!unreadOnly || next.unread > 0) {
          setSelected(next.id);
          setJump(null);
          return;
        }
      }
    }
    function shortcut(event: KeyboardEvent) {
      if (document.querySelector("dialog[open]")) return;
      const alt = event.altKey && !event.metaKey && !event.ctrlKey;
      // Also by position: with Option held, a Mac reports the symbol the key types.
      const k = event.key.toLowerCase() === "k" || event.code === "KeyK";
      if (alt && !event.shiftKey && k) {
        event.preventDefault();
        setSwitching(true);
      } else if (
        alt &&
        (event.key === "ArrowUp" || event.key === "ArrowDown")
      ) {
        event.preventDefault();
        step(event.key === "ArrowDown" ? 1 : -1, event.shiftKey);
      } else if (
        event.key === "?" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !editable(event.target)
      ) {
        event.preventDefault();
        setHelp(true);
      }
    }
    window.addEventListener("keydown", shortcut, { capture: true });
    return () =>
      window.removeEventListener("keydown", shortcut, { capture: true });
  }, []);
  const [channels, setChannels] = useState<ConversationType[]>([]),
    [selected, setSelected] = useState(() => savedChannel(viewState) ?? ""),
    [jump, setJump] = useState<string | null>(null),
    [filter, setFilter] = useState(""),
    [collapsed, setCollapsed] = useState<string[]>([]),
    [people, setPeople] = useState<Person[]>([]),
    [projects, setProjects] = useState<z.infer<typeof ProjectRecord>[]>([]),
    [error, setError] = useState(""),
    // The list poll clears `error`; a failed dialog keeps its own message.
    [formError, setFormError] = useState(""),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0),
    [create, setCreate] = useState(false),
    [direct, setDirect] = useState(false);
  const changed = () => setRefresh((n) => n + 1);
  // A message link names its conversation and thread in the address. It
  // applies until the reader chooses another view, which the link context keeps.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("channelId");
    const saved = savedChannel(viewState);
    if (!id || (saved !== null && saved !== id)) return;
    setSelected(id);
    setJump(params.get("threadId"));
    // Only the address the page opened with matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const saved = savedChannel(viewState);
    if (saved === selected || (saved === null && !selected)) return;
    viewState?.replace(selected ? { channelId: selected } : { view: "unread" });
  }, [selected, viewState]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (document.visibilityState !== "hidden") {
          const all: ConversationType[] = [];
          for (;;) {
            const after = all.at(-1)?.id;
            const batch = z.array(ChannelSummary).parse(
              await actions.execute("messaging.channel.list", {
                limit: 100,
                ...(after ? { after } : {}),
              }),
            );
            all.push(...batch);
            if (batch.length < 100) break;
          }
          if (active) {
            setChannels(all);
            setLoaded(true);
            setError("");
          }
        }
      } catch (e) {
        if (active) {
          setChannels([]);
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
  }, [actions, refresh]);
  useEffect(() => {
    if (!direct) return;
    let active = true;
    void directory(actions)
      .then((p) => {
        if (active) setPeople(p);
      })
      .catch((e) => {
        if (active) setFormError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, direct]);
  useEffect(() => {
    if (!create || !actions.permissions.includes("project:read")) return;
    let active = true;
    async function load() {
      const all: z.infer<typeof ProjectRecord>[] = [];
      for (;;) {
        const after = all.at(-1)?.id;
        const batch = z.array(ProjectRecord).parse(
          await actions.execute("projects.project.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        all.push(...batch);
        if (batch.length < 100) break;
      }
      if (active) setProjects(all);
    }
    void load().catch(() => {
      if (active) setProjects([]);
    });
    return () => {
      active = false;
    };
  }, [actions, create]);
  async function open(action: string, input: unknown) {
    if (opening.current) return;
    opening.current = true;
    const fingerprint = JSON.stringify({ action, input });
    if (creationAttempt.current?.fingerprint !== fingerprint)
      creationAttempt.current = { fingerprint, key: crypto.randomUUID() };
    setBusy(true);
    setFormError("");
    try {
      const row = ChannelRecord.parse(
        await actions.execute(action, input, creationAttempt.current.key),
      );
      setChannels((old) => [
        ...old.filter((c) => c.id !== row.id),
        { ...row, unread: 0, readSequence: 0 },
      ]);
      setSelected(row.id);
      setJump(null);
      creationAttempt.current = null;
      setCreate(false);
      setDirect(false);
      navigation?.close();
      changed();
    } catch (e) {
      setFormError(errorText(e));
    } finally {
      opening.current = false;
      setBusy(false);
    }
  }
  const canWrite = actions.permissions.includes("messaging:write");
  // A failed load empties the list; that is not the same as having no conversations.
  const listed = loaded && !error;
  const openCreate = () => {
    setFormError("");
    setCreate(true);
  };
  const current = channels.find((c) => c.id === selected),
    visible = channels
      .filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
  const sections = [
    {
      title: "Channels",
      empty: "No channels yet",
      items: visible.filter((c) => c.visibility !== "direct" && !c.projectId),
      add: { label: "New channel", open: openCreate },
    },
    {
      title: "Project channels",
      empty: "",
      items: visible.filter((c) => c.visibility !== "direct" && c.projectId),
    },
    {
      title: "Direct messages",
      empty: "No direct messages yet",
      items: visible.filter((c) => c.visibility === "direct"),
      add: {
        label: "New direct message",
        open: () => {
          setFormError("");
          setDirect(true);
        },
      },
    },
  ].filter(
    (section) =>
      section.items.length > 0 || section.title !== "Project channels",
  );
  order.current = sections.flatMap((section) => section.items);
  selectedRef.current = selected;
  const unreadConversations = channels
    .filter((c) => c.unread > 0)
    .sort((a, b) => b.unread - a.unread || a.name.localeCompare(b.name));
  const choose = (id: string) => {
    setSelected(id);
    setJump(null);
    navigation?.close();
  };
  const nav = (
    <nav className="messaging-nav" aria-label="Conversations">
      <div className="side-nav-group">
        <button
          type="button"
          className="side-nav-item"
          aria-current={selected ? undefined : "page"}
          onClick={() => choose("")}
        >
          <Tray size={16} aria-hidden="true" />
          <span>Unread</span>
          {unreadConversations.length > 0 && (
            <span className="side-nav-count">{unreadConversations.length}</span>
          )}
        </button>
        <button
          type="button"
          className="side-nav-item"
          aria-keyshortcuts="Alt+K"
          onClick={() => setSwitching(true)}
        >
          <MagnifyingGlass size={16} aria-hidden="true" />
          <span>Jump to…</span>
          <kbd className="keys-hint" aria-hidden="true">Alt+K</kbd>
        </button>
      </div>
      <label className="search">
        <FunnelSimple size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="Find a conversation"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter conversations"
        />
      </label>
      {sections.map((section) => {
        const open = !collapsed.includes(section.title);
        return (
          <div className="side-nav-group" key={section.title}>
            <div className="side-nav-label">
              <button
                type="button"
                className="messaging-nav-toggle"
                aria-expanded={open}
                onClick={() =>
                  setCollapsed((old) =>
                    open
                      ? [...old, section.title]
                      : old.filter((title) => title !== section.title),
                  )
                }
              >
                {open ? (
                  <CaretDown size={12} aria-hidden="true" />
                ) : (
                  <CaretRight size={12} aria-hidden="true" />
                )}
                {section.title}
                {!open && section.items.some((c) => c.unread > 0) && (
                  <>
                    <span className="messaging-nav-dot" aria-hidden="true" />
                    <span className="sr-only">, unread</span>
                  </>
                )}
              </button>
              {canWrite && section.add && (
                <button
                  type="button"
                  className="side-nav-add"
                  aria-label={section.add.label}
                  title={section.add.label}
                  onClick={section.add.open}
                >
                  <Plus size={13} aria-hidden="true" />
                </button>
              )}
            </div>
            {open &&
              section.items.map((c) => (
                <button
                  type="button"
                  className={`side-nav-item${c.unread > 0 ? " messaging-nav-unread" : ""}`}
                  key={c.id}
                  onClick={() => choose(c.id)}
                  aria-current={selected === c.id ? "page" : undefined}
                >
                  <ConversationIcon visibility={c.visibility} />
                  <span>{c.name}</span>
                  {c.unread > 0 && (
                    <span
                      className="side-nav-count"
                      aria-label={`${c.unread} unread`}
                    >
                      {c.unread > 99 ? "99+" : c.unread}
                    </span>
                  )}
                </button>
              ))}
            {open && !section.items.length && listed && !filter && (
              <p className="messaging-nav-empty">{section.empty}</p>
            )}
          </div>
        );
      })}
      {!visible.length && !error && (!loaded || filter) && (
        <p className="messaging-nav-empty" role="status">
          {loaded
            ? "No conversations match your search."
            : "Loading conversations…"}
        </p>
      )}
      <button
        type="button"
        className="side-nav-item messaging-nav-help keys-hint"
        aria-keyshortcuts="?"
        onClick={() => setHelp(true)}
      >
        <Keyboard size={16} aria-hidden="true" />
        <span>Keyboard shortcuts</span>
        <kbd aria-hidden="true">?</kbd>
      </button>
    </nav>
  );
  return (
    <section className="module-page messaging-page" aria-label="Messages">
      {navigation ? (
        navigation.render(nav)
      ) : (
        <aside className="messaging-inline-nav">{nav}</aside>
      )}
      <div className="messaging-main">
        {error && (
          <p role="alert" className="notice danger">
            <span>{error}</span>
            <button className="quiet" onClick={changed}>
              Retry
            </button>
          </p>
        )}
        {current ? (
          <Conversation
            key={`${current.id}:${jump ?? ""}`}
            drafts={drafts.current}
            {...(confirm ? { confirm } : {})}
            {...(Panel ? { Panel } : {})}
            initialThread={jump}
            actions={actions}
            summary={current}
            changed={changed}
          />
        ) : !listed ? (
          !error && (
            <p className="module-status" role="status">
              <Owen state="spin" className="oe-owen-inline" />
              Loading conversations…
            </p>
          )
        ) : selected ? (
          <div className="empty-state page-message">
            <ChatCircle size={20} aria-hidden="true" />
            <h1>This conversation is unavailable</h1>
            <p>
              Your access may have changed. Choose another conversation from
              the sidebar.
            </p>
          </div>
        ) : (
          <>
            <header className="view-header">
              <div className="view-header-title">
                <h1>Unread</h1>
                {unreadConversations.length > 0 && (
                  <span className="count">{unreadConversations.length}</span>
                )}
              </div>
            </header>
            <div className="view-body">
              {unreadConversations.length ? (
                <ConversationTable rows={unreadConversations} choose={choose} />
              ) : channels.length ? (
                <div className="empty-state">
                  <CheckCircle size={20} aria-hidden="true" />
                  <h2>You're all caught up</h2>
                  <p>
                    Conversations with new messages will be listed here. Choose
                    one from the sidebar to read it.
                  </p>
                </div>
              ) : (
                <div className="empty-state">
                  <ChatCircle size={20} aria-hidden="true" />
                  <h2>No conversations yet</h2>
                  <p>
                    {canWrite
                      ? "Create a channel for shared work, or start a direct message from the sidebar."
                      : "Channels you can read and direct messages to you will appear here."}
                  </p>
                  {canWrite && (
                    <button className="primary" onClick={openCreate}>
                      New channel
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="view-footer">
              <span>
                Private channels and direct messages are visible only to their
                participants.
              </span>
              <span className="messaging-footer-hint keys-hint">
                Press <kbd>?</kbd> for keyboard shortcuts
              </span>
            </div>
          </>
        )}
      </div>
      {help && (
        <Dialog
          {...(Panel ? { Panel } : {})}
          title="Keyboard shortcuts"
          close={() => setHelp(false)}
        >
          <dl className="messaging-shortcuts">
            {SHORTCUTS.map(([keys, action]) => (
              <div key={keys}>
                <dt>
                  {keys.split(" / ").map((key, i) => (
                    <span key={key}>
                      {i > 0 && " / "}
                      <kbd>{key}</kbd>
                    </span>
                  ))}
                </dt>
                <dd>{action}</dd>
              </div>
            ))}
          </dl>
        </Dialog>
      )}
      {switching && (
        <Dialog
          {...(Panel ? { Panel } : {})}
          title="Jump to a conversation"
          close={() => setSwitching(false)}
        >
          <Switcher
            channels={channels}
            choose={(id) => {
              setSwitching(false);
              choose(id);
            }}
          />
        </Dialog>
      )}
      {create && (
        <Dialog
          {...(Panel ? { Panel } : {})}
          title="New channel"
          busy={busy}
          close={() => setCreate(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void open("messaging.channel.create", {
                name: f.get("name"),
                visibility: f.get("visibility"),
                projectId: f.get("projectId") || null,
              });
            }}
          >
            <p>
              Everyone in the workspace can read a workspace channel. A private
              channel starts visible only to you.
            </p>
            <fieldset className="record-fields">
              <label>
                Channel name
                <input
                  name="name"
                  autoFocus
                  required
                  maxLength={80}
                  placeholder="project-launch"
                />
              </label>
              <label>
                Channel visibility
                <select name="visibility" aria-label="Channel visibility">
                  <option value="workspace">Workspace · everyone</option>
                  <option value="private">Private · invited members</option>
                </select>
              </label>
              {projects.length > 0 && (
                <label>
                  Linked project
                  <select name="projectId" aria-label="Linked project">
                    <option value="">No project</option>
                    {projects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </fieldset>
            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => setCreate(false)}
              >
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                Create channel
              </button>
              {formError && (
                <p role="alert" className="form-error">
                  {formError}
                </p>
              )}
            </div>
          </form>
        </Dialog>
      )}
      {direct && (
        <Dialog
          {...(Panel ? { Panel } : {})}
          title="New direct message"
          busy={busy}
          close={() => setDirect(false)}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void open("messaging.direct.open", { userId: teammate });
            }}
          >
            <p>Start a private conversation with one teammate.</p>
            <fieldset className="record-fields">
              <label>
                Teammate
                <Combobox
                  ariaLabel="Teammate"
                  placeholder="Find a teammate"
                  searchPlaceholder="Search teammates…"
                  options={people.map((p) => ({
                    value: p.id,
                    label: p.name,
                    icon: <Avatar name={p.name} size={18} />,
                  }))}
                  value={teammate}
                  onChange={(id) =>
                    setTeammate(typeof id === "string" ? id : null)
                  }
                />
              </label>
            </fieldset>
            <div className="dialog-actions">
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => setDirect(false)}
              >
                Cancel
              </button>
              <button className="primary" disabled={busy || !teammate}>
                Open conversation
              </button>
              {formError && (
                <p role="alert" className="form-error">
                  {formError}
                </p>
              )}
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}
export const webModule: WebModule = {
  manifest,
  title: "Messages",
  description: "Channels, direct messages, and threads for your team.",
  viewLabel: "Team conversations",
  layout: "workspace",
  icon: ChatCircle,
  component: Messaging,
  records: [
    { type: "message", title: "Message", component: MessageRecordView },
  ],
  search: [messageSearch],
};
