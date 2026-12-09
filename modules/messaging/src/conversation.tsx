import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Checks } from "@phosphor-icons/react/Checks";
import { Eye } from "@phosphor-icons/react/Eye";
import { Hash } from "@phosphor-icons/react/Hash";
import { LockSimple } from "@phosphor-icons/react/LockSimple";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Robot } from "@phosphor-icons/react/Robot";
import { User } from "@phosphor-icons/react/User";
import { UsersThree } from "@phosphor-icons/react/UsersThree";
import { X } from "@phosphor-icons/react/X";
import {
  ChannelAccess,
  ChannelRecord,
  ProjectRecord,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
} from "@owneverything/core/web";
import { Composer, type DraftStore } from "./composer.tsx";
import { Dialog } from "./controls.tsx";
import { ServiceSettings } from "./service-settings.tsx";
import { ChannelSettings } from "./channel-settings.tsx";
import { MessageSearch, Timeline } from "./timeline.tsx";
import type { Conversation as ConversationType } from "./web-shared.ts";

export function ConversationIcon({
  visibility,
}: {
  visibility: ConversationType["visibility"];
}) {
  const Icon =
    visibility === "direct" ? User : visibility === "private" ? LockSimple : Hash;
  return <Icon size={16} aria-hidden="true" />;
}

export function ReadOnlyNotice() {
  return (
    <p className="notice">
      <Eye size={16} aria-hidden="true" />
      <span>Your workspace role can read messages but cannot post.</span>
    </p>
  );
}

/** Who can read each kind of conversation: a short line, and the full sentence. */
export const AUDIENCE = {
  workspace: [
    "Workspace channel · everyone can read",
    "Everyone in your workspace can read this conversation.",
  ],
  private: [
    "Private channel · invited members only",
    "Visible only to the participants, while they remain workspace members.",
  ],
  direct: [
    "Direct message · participants only",
    "Visible only to the participants, while they remain workspace members.",
  ],
} as const;

export function Conversation({
  actions,
  summary,
  changed,
  initialThread,
  drafts,
  confirm,
  Panel,
}: {
  actions: ActionClient;
  drafts: DraftStore;
  summary: ConversationType;
  changed: () => void;
  initialThread: string | null;
  confirm?: ConfirmAction;
  Panel?: ModulePageProps["Dialog"];
}) {
  const [row, setRow] = useState(summary),
    [access, setAccess] = useState<z.infer<typeof ChannelAccess> | null>(null),
    [error, setError] = useState(""),
    [thread, setThread] = useState<string | null>(initialThread),
    [tool, setTool] = useState<"members" | "services" | "search" | null>(null),
    [refresh, setRefresh] = useState(0),
    [marked, setMarked] = useState(false),
    [marking, setMarking] = useState(false),
    [project, setProject] = useState(""),
    // The stored position when the conversation opened places the "New" divider.
    [readSequence, setReadSequence] = useState(summary.readSequence),
    [editLast, setEditLast] = useState(0),
    [editLastReply, setEditLastReply] = useState(0);
  const [channelSent, setChannelSent] = useState(0);
  const [threadSent, setThreadSent] = useState(0);
  const mainStream = useRef<HTMLDivElement>(null);
  const threadPanel = useRef<HTMLElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const lastThreadTrigger = useRef<HTMLElement | null>(null);
  function openThread(id: string) {
    const trigger = document.activeElement as HTMLElement | null;
    // A search result leaves with its panel, so focus returns to the search button.
    lastThreadTrigger.current = trigger?.closest("dialog")
      ? searchButton.current
      : trigger;
    setTool(null);
    setThread(id);
  }
  function closeThread() {
    setThread(null);
    requestAnimationFrame(() => {
      const trigger = lastThreadTrigger.current;
      // "Reply in thread" leaves once a message has replies; the composer takes over.
      (trigger?.isConnected
        ? trigger
        : (mainStream.current?.querySelector<HTMLElement>(
            ".messaging-composer > textarea",
          ) ??
          mainStream.current?.querySelector<HTMLElement>(".messaging-timeline"))
      )?.focus();
    });
  }
  useEffect(() => {
    if (thread) {
      (
        threadPanel.current?.querySelector("textarea") ?? threadPanel.current
      )?.focus();
    }
  }, [thread]);
  const reload = () => {
    setRefresh((n) => n + 1);
    changed();
  };
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (document.visibilityState !== "hidden") {
          const [record, permissions] = await Promise.all([
            actions.execute("messaging.channel.get", { channelId: summary.id }),
            actions.execute("messaging.channel.access", {
              channelId: summary.id,
            }),
          ]);
          if (active) {
            setRow((old) => ({ ...old, ...ChannelRecord.parse(record) }));
            setAccess(ChannelAccess.parse(permissions));
            setError("");
          }
        }
      } catch (e) {
        if (active) {
          setAccess(null);
          setThread(null);
          setTool(null);
          setProject("");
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
  }, [actions, summary.id, refresh]);
  async function mark() {
    setMarking(true);
    try {
      await actions.execute(
        "messaging.channel.read",
        { channelId: row.id, sequence: row.lastSequence },
        crypto.randomUUID(),
      );
      setMarked(true);
      setReadSequence(row.lastSequence);
      changed();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setMarking(false);
    }
  }
  useEffect(() => setMarked(false), [row.lastSequence]);
  const viewer = access
    ? { userId: access.userId, write: access.write }
    : undefined;
  const [audience, audienceDetail] = AUDIENCE[row.visibility];
  const closeTool = () => setTool(null);
  return (
    <section
      className={`messaging-conversation${access && thread ? " has-thread" : ""}`}
      aria-label="Conversation"
    >
      <div className="messaging-main-stream" ref={mainStream}>
        <header className="view-header">
          <div className="view-header-title">
            <ConversationIcon visibility={row.visibility} />
            <h1 title={row.name}>{row.name}</h1>
            <span className="view-header-meta messaging-audience">
              <span title={audienceDetail}>
                {audience}
                {row.projectId && (
                  <>
                    {" · "}
                    {project || (
                      <button
                        className="messaging-link-button"
                        onClick={() => {
                          void actions
                            .execute("projects.project.get", {
                              id: row.projectId,
                            })
                            .then((p) => {
                              const r = ProjectRecord.nullable().parse(p);
                              setProject(r?.name ?? "Project unavailable");
                            })
                            .catch(() =>
                              setProject("Project unavailable or access denied"),
                            );
                        }}
                      >
                        Show linked project
                      </button>
                    )}
                  </>
                )}
              </span>
            </span>
          </div>
          {access && (
            <div className="toolbar-actions">
              {access.manage && (
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Manage private channel members"
                  title="Manage private channel members"
                  onClick={() => setTool("members")}
                >
                  <UsersThree size={16} aria-hidden="true" />
                </button>
              )}
              {access.write &&
                access.userId === row.ownerId &&
                row.visibility !== "direct" && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label="Automated posts"
                    title="Automated posts"
                    onClick={() => setTool("services")}
                  >
                    <Robot size={16} aria-hidden="true" />
                  </button>
                )}
              <button
                ref={searchButton}
                type="button"
                className="icon-button"
                aria-label="Search this conversation"
                title="Search this conversation"
                onClick={() => setTool("search")}
              >
                <MagnifyingGlass size={16} aria-hidden="true" />
              </button>
              <button
                className="quiet messaging-mark-read"
                disabled={marking || marked}
                title="Marks everything up to the newest message here as read, including thread replies"
                onClick={() => void mark()}
              >
                <Checks size={16} aria-hidden="true" />
                <span>{marked ? "Marked read" : "Mark all read"}</span>
              </button>
            </div>
          )}
        </header>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        {access ? (
          <>
            <Timeline
              actions={actions}
              channelId={row.id}
              refresh={refresh}
              sentVersion={channelSent}
              openThread={openThread}
              readSequence={readSequence}
              editLast={editLast}
              {...(viewer ? { viewer } : {})}
              {...(confirm ? { confirm } : {})}
            />
            {access.write && (
              <Composer
                actions={actions}
                channelId={row.id}
                channelName={row.name}
                drafts={drafts}
                onEditLast={() => setEditLast((n) => n + 1)}
                sent={() => {
                  setChannelSent((n) => n + 1);
                  reload();
                }}
              />
            )}
          </>
        ) : (
          !error && (
            <p className="module-status" role="status">
              Checking conversation access…
            </p>
          )
        )}
      </div>
      {access && thread && (
        <aside
          key={thread}
          className="messaging-thread"
          aria-label="Thread"
          ref={threadPanel}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.defaultPrevented) {
              e.stopPropagation();
              closeThread();
            }
          }}
        >
          <header className="view-header">
            <div className="view-header-title">
              <h2>Thread</h2>
              <span className="view-header-meta">{row.name}</span>
            </div>
            <button
              type="button"
              className="icon-button"
              onClick={closeThread}
              aria-label="Close thread"
              title="Close thread"
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <Timeline
            actions={actions}
            channelId={row.id}
            parentId={thread}
            refresh={refresh}
            sentVersion={threadSent}
            editLast={editLastReply}
            {...(viewer ? { viewer } : {})}
            {...(confirm ? { confirm } : {})}
          />
          {access.write && (
            <Composer
              actions={actions}
              channelId={row.id}
              parentId={thread}
              channelName={row.name}
              drafts={drafts}
              onEditLast={() => setEditLastReply((n) => n + 1)}
              sent={() => {
                setThreadSent((n) => n + 1);
                reload();
              }}
            />
          )}
        </aside>
      )}
      {/* One notice under both panes, so an open thread does not repeat it. */}
      {access && !access.write && <ReadOnlyNotice />}
      {access?.manage && tool === "members" && (
        <ChannelSettings
          actions={actions}
          channel={row}
          changed={reload}
          close={closeTool}
          {...(Panel ? { Panel } : {})}
        />
      )}
      {access && tool === "services" && (
        <ServiceSettings
          actions={actions}
          channel={row}
          changed={reload}
          close={closeTool}
          {...(Panel ? { Panel } : {})}
        />
      )}
      {access && tool === "search" && (
        <Dialog
          title="Search this conversation"
          close={closeTool}
          {...(Panel ? { Panel } : {})}
        >
          <MessageSearch
            actions={actions}
            channelId={row.id}
            openThread={openThread}
            {...(viewer ? { viewer } : {})}
          />
        </Dialog>
      )}
    </section>
  );
}
