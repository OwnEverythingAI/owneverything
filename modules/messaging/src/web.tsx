import "./messaging.css";
import { MessageRecordView } from "./message-record.tsx";
import { messageSearch } from "./search-web.ts";
import { useEffect, useRef, useState } from "react";
import { Plus } from "@phosphor-icons/react/Plus";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { Keyboard } from "@phosphor-icons/react/Keyboard";
import { z } from "zod";
import {
  ChannelRecord,
  ChannelSummary,
  ProjectRecord,
} from "@owneverything/contracts";
import type {
  ActionClient,
  ModulePageProps,
  WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { Dialog, Picker } from "./controls.tsx";
import type { DraftStore } from "./composer.tsx";
import { Conversation, ConversationIcon } from "./conversation.tsx";
import {
  directory,
  errorText,
  type Conversation as ConversationType,
  type Person,
} from "./web-shared.ts";
function Messaging({
  actions,
  navigation,
  Dialog: Panel,
  confirm,
}: ModulePageProps) {
  return actions ? (
    <MessagingWorkspace
      actions={actions}
      {...(confirm ? { confirm } : {})}
      {...(Panel ? { Dialog: Panel } : {})}
      {...(navigation ? { navigation } : {})}
    />
  ) : (
    <section className="collab-page">
      <p className="eyebrow">Work together</p>
      <h1>Messages</h1>
      <p>Channels for your team. Threads for the details.</p>
      <div className="collab-card">
        <h2>A place to keep work moving</h2>
        <p>
          Sign in to a configured workspace to start channels, send direct
          messages, and discuss documents with your team.
        </p>
      </div>
    </section>
  );
}
/** Shortcuts shown in the help panel; each is implemented below or in the composer. */
const SHORTCUTS: [string, string][] = [
  ["Enter", "Send the message"],
  ["Shift + Enter", "Start a new line"],
  ["↑ in an empty composer", "Edit your last message"],
  ["Esc", "Cancel an edit, close a picker or close the thread"],
  ["⌘ K / Ctrl + K", "Jump to a conversation"],
  ["Alt + ↑ / Alt + ↓", "Previous or next conversation"],
  ["Alt + Shift + ↑ / ↓", "Previous or next unread conversation"],
  ["?", "Show these shortcuts"],
];
const editable = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

function MessagingWorkspace({
  actions,
  navigation,
  Dialog: Panel,
  confirm,
}: ModulePageProps & { actions: ActionClient }) {
  const drafts = useRef<DraftStore>(new Map());
  const opening = useRef(false);
  const creationAttempt = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const [teammate, setTeammate] = useState<string[]>([]);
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
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.shiftKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        setSwitching(true);
      } else if (
        event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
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
    [selected, setSelected] = useState(""),
    [jump, setJump] = useState<string | null>(null),
    [filter, setFilter] = useState(""),
    [people, setPeople] = useState<Person[]>([]),
    [projects, setProjects] = useState<z.infer<typeof ProjectRecord>[]>([]),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0),
    [create, setCreate] = useState(false),
    [direct, setDirect] = useState(false);
  const changed = () => setRefresh((n) => n + 1);
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("channelId");
    if (id) setSelected(id);
    const threadId = new URLSearchParams(window.location.search).get(
      "threadId",
    );
    if (threadId) setJump(threadId);
  }, []);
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
        if (active) setError(errorText(e));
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
    setError("");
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
      setError(errorText(e));
    } finally {
      opening.current = false;
      setBusy(false);
    }
  }
  const current = channels.find((c) => c.id === selected),
    visible = channels
      .filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
  const sections = [
    {
      title: "Channels",
      items: visible.filter((c) => c.visibility !== "direct" && !c.projectId),
    },
    {
      title: "Project channels",
      items: visible.filter((c) => c.visibility !== "direct" && c.projectId),
    },
    {
      title: "Direct messages",
      items: visible.filter((c) => c.visibility === "direct"),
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
  const sidebar = (
    <aside className="messaging-sidebar" aria-label="Conversations">
      <button className="messaging-switcher" onClick={() => setSwitching(true)}>
        <MagnifyingGlass size={16} aria-hidden="true" />
        Jump to a conversation<kbd>⌘ K</kbd>
      </button>
      {actions.permissions.includes("messaging:write") && (
        <div className="messaging-new">
          <button
            aria-label="New channel"
            onClick={() => {
              setCreate(!create);
              setDirect(false);
            }}
          >
            <Plus size={14} aria-hidden="true" /> Channel
          </button>
          <button
            aria-label="New direct message"
            onClick={() => {
              setDirect(!direct);
              setCreate(false);
            }}
          >
            <Plus size={14} aria-hidden="true" /> Direct message
          </button>
        </div>
      )}
      <input
        className="messaging-filter"
        type="search"
        aria-label="Find a conversation"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
        placeholder="Filter conversations"
      />
      {sections.map((section) => (
        <details className="messaging-channel-group" key={section.title} open>
          <summary>
            {section.title}
            {section.items.some((c) => c.unread > 0) && (
              <span className="messaging-group-dot" aria-hidden="true" />
            )}
          </summary>
          {section.items.map((c) => (
            <button
              className={`messaging-channel ${selected === c.id ? "selected" : ""}`}
              key={c.id}
              onClick={() => choose(c.id)}
              aria-current={selected === c.id ? "true" : undefined}
            >
              <span>
                {c.visibility === "workspace" ? (
                  <span className="messaging-channel-glyph">#</span>
                ) : (
                  <span className="messaging-channel-glyph">
                    <ConversationIcon visibility={c.visibility} size={14} />
                  </span>
                )}
                {c.visibility === "workspace" ? " " : ""}
                {c.name}
              </span>
              {c.unread > 0 && (
                <strong
                  className="messaging-unread"
                  aria-label={`${c.unread} unread`}
                >
                  {c.unread > 99 ? "99+" : c.unread}
                </strong>
              )}
            </button>
          ))}
          {!section.items.length && loaded && !filter && (
            <p className="messaging-muted messaging-group-empty">
              {section.title === "Direct messages"
                ? "No direct messages yet."
                : "No channels yet."}
            </p>
          )}
        </details>
      ))}
      {!visible.length && (
        <p className="messaging-muted">
          {!loaded
            ? "Loading conversations…"
            : filter
              ? "No conversations match your search."
              : "No conversations yet. Start one above."}
        </p>
      )}
      <button className="messaging-help-button" onClick={() => setHelp(true)}>
        <Keyboard size={16} aria-hidden="true" /> Keyboard shortcuts
        <kbd>?</kbd>
      </button>
    </aside>
  );
  return (
    <section className="messaging-page">
      {navigation ? navigation.render(sidebar) : sidebar}
      {error && !create && !direct && (
        <p role="alert" className="collab-error">
          {error} <button onClick={changed}>Try again</button>
        </p>
      )}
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
                  <kbd>{keys}</kbd>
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
          <Picker
            label="Conversation"
            options={channels.map((c) => ({
              id: c.id,
              name: `${c.visibility === "direct" ? "" : "# "}${c.name}`,
            }))}
            value={[]}
            autoOpen
            placeholder="Search channels and people"
            onChange={(ids) => {
              if (ids[0]) {
                setSelected(ids[0]);
                setJump(null);
                setSwitching(false);
                navigation?.close();
              }
            }}
          />
        </Dialog>
      )}
      {create && (
        <Dialog
          {...(Panel ? { Panel } : {})}
          title="Create a channel"
          busy={busy}
          close={() => setCreate(false)}
        >
          <form
            className="messaging-create"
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
            <p>Give your team a place to share updates and keep work moving.</p>
            <label>
              Channel name
              <input
                name="name"
                autoFocus
                required
                maxLength={80}
                placeholder="e.g. project-launch"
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
            {error && (
              <p role="alert" className="collab-error">
                {error}
              </p>
            )}
            <button className="primary" disabled={busy}>
              Create channel
            </button>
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
            className="messaging-create"
            onSubmit={(e) => {
              e.preventDefault();
              void open("messaging.direct.open", {
                userId: teammate[0],
              });
            }}
          >
            <p>Start a private conversation with a teammate.</p>
            <Picker
              label="Teammate"
              options={people}
              value={teammate}
              onChange={setTeammate}
              placeholder="Find a teammate"
            />
            {error && (
              <p role="alert" className="collab-error">
                {error}
              </p>
            )}
            <button className="primary" disabled={busy || !teammate.length}>
              Open conversation
            </button>
          </form>
        </Dialog>
      )}
      <div className="messaging-layout">
        {current ? (
          <Conversation
            key={`${current.id}:${jump ?? ""}`}
            drafts={drafts.current}
            {...(confirm ? { confirm } : {})}
            initialThread={jump}
            actions={actions}
            summary={current}
            changed={changed}
          />
        ) : (
          <div className="messaging-welcome">
            <ChatCircle size={40} />
            <h2>
              {selected
                ? "This conversation is unavailable"
                : "Make room for a conversation"}
            </h2>
            <p>
              {selected
                ? "Your access may have changed. Choose an accessible conversation from the list."
                : "Choose a channel for shared work or start a direct conversation with a teammate."}
            </p>
            {!selected && loaded && (
              <nav className="messaging-catch-up" aria-label="Catch up">
                {unreadConversations.length ? (
                  <>
                    <h3>Waiting for you</h3>
                    {unreadConversations.slice(0, 8).map((c) => (
                      <a
                        key={c.id}
                        href={`/messaging?channelId=${encodeURIComponent(c.id)}`}
                        onClick={(e) => {
                          e.preventDefault();
                          choose(c.id);
                        }}
                      >
                        <ConversationIcon visibility={c.visibility} size={14} />
                        <span>{c.name}</span>
                        <strong>{c.unread} unread</strong>
                      </a>
                    ))}
                  </>
                ) : (
                  channels.length > 0 && <h3>You are all caught up.</h3>
                )}
              </nav>
            )}
            <small>
              Private channels and direct messages are visible only to their
              participants. Press <kbd>?</kbd> for keyboard shortcuts.
            </small>
          </div>
        )}
      </div>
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
    { type: "message", title: "Message details", component: MessageRecordView },
  ],
  search: [messageSearch],
};
