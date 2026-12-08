import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Hash } from "@phosphor-icons/react/Hash";
import { LockSimple } from "@phosphor-icons/react/LockSimple";
import { User } from "@phosphor-icons/react/User";
import {
  ChannelAccess,
  ChannelRecord,
  ProjectRecord,
} from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { Composer, type DraftStore } from "./composer.tsx";
import { ServiceSettings } from "./service-settings.tsx";
import { ChannelSettings } from "./channel-settings.tsx";
import { MessageSearch, Timeline } from "./timeline.tsx";
import {
  errorText,
  type Conversation as ConversationType,
} from "./web-shared.ts";

export function ConversationIcon({
  visibility,
  size = 16,
}: {
  visibility: ConversationType["visibility"];
  size?: number;
}) {
  const Icon =
    visibility === "direct" ? User : visibility === "private" ? LockSimple : Hash;
  return <Icon size={size} aria-hidden="true" />;
}

export function Conversation({
  actions,
  summary,
  changed,
  initialThread,
  drafts,
  confirm,
}: {
  actions: ActionClient;
  drafts: DraftStore;
  summary: ConversationType;
  changed: () => void;
  initialThread: string | null;
  confirm?: ConfirmAction;
}) {
  const [row, setRow] = useState(summary),
    [access, setAccess] = useState<z.infer<typeof ChannelAccess> | null>(null),
    [error, setError] = useState(""),
    [thread, setThread] = useState<string | null>(initialThread),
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
  const threadPanel = useRef<HTMLElement>(null);
  const lastThreadTrigger = useRef<HTMLElement | null>(null);
  function openThread(id: string) {
    const trigger = document.activeElement as HTMLElement;
    lastThreadTrigger.current =
      trigger.closest("details")?.querySelector("summary") ?? trigger;
    setThread(id);
  }
  function closeThread() {
    setThread(null);
    requestAnimationFrame(() => lastThreadTrigger.current?.focus());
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
  return (
    <section className="messaging-conversation" aria-label="Conversation">
      <header className="messaging-channel-header">
        <div className="messaging-channel-title">
          <span className="messaging-channel-glyph">
            <ConversationIcon visibility={row.visibility} size={18} />
          </span>
          <div>
            <p className="messaging-channel-kind">
              {row.visibility === "workspace"
                ? "Workspace channel"
                : row.visibility === "direct"
                  ? "Direct conversation"
                  : "Private channel"}
            </p>
            <h2>
              {row.visibility === "direct" ? "" : "# "}
              {row.name}
            </h2>
            <p>
              {row.visibility === "workspace"
                ? "Everyone in your workspace can read this conversation."
                : "Visible only to the participants, while they remain workspace members."}
              {row.projectId && (
                <>
                  {" · "}
                  {project ? (
                    <span>{project}</span>
                  ) : (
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
            </p>
          </div>
        </div>
        {access && (
          <div className="messaging-toolbar">
            {access.manage && (
              <ChannelSettings
                actions={actions}
                channel={row}
                changed={reload}
              />
            )}
            {access.write &&
              access.userId === row.ownerId &&
              row.visibility !== "direct" && (
                <ServiceSettings
                  actions={actions}
                  channel={row}
                  changed={reload}
                />
              )}
            <MessageSearch
              actions={actions}
              channelId={row.id}
              openThread={openThread}
            />
            <button
              className="messaging-mark-read"
              disabled={marking || marked}
              title="Marks messages and all thread replies through the latest observed position as read"
              onClick={() => void mark()}
            >
              {marked ? "Marked read" : "Mark all read"}
            </button>
          </div>
        )}
      </header>
      {error && (
        <p role="alert" className="collab-error">
          {error}
        </p>
      )}
      {access ? (
        <div className={`messaging-streams ${thread ? "has-thread" : ""}`}>
          <div className="messaging-main-stream">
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
            {access.write ? (
              <Composer
                actions={actions}
                channelId={row.id}
                channelName={`${row.visibility === "direct" ? "" : "#"}${row.name}`}
                drafts={drafts}
                onEditLast={() => setEditLast((n) => n + 1)}
                sent={() => {
                  setChannelSent((n) => n + 1);
                  reload();
                }}
              />
            ) : (
              <p className="messaging-readonly">
                Your workspace role can read messages but cannot post.
              </p>
            )}
          </div>
          {thread && (
            <aside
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
              <header>
                <div>
                  <h3>Thread</h3>
                  <small>
                    {row.visibility === "direct" ? "" : "# "}
                    {row.name}
                  </small>
                </div>
                <button className="quiet" onClick={closeThread} aria-label="Close thread">
                  Close
                </button>
              </header>
              <Timeline
                key={thread}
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
                  key={thread}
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
        </div>
      ) : (
        !error && <p className="messaging-readonly">Checking conversation access…</p>
      )}
    </section>
  );
}
