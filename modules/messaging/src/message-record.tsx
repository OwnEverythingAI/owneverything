import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { MessageContext } from "@owneverything/contracts";
import type { ActionClient, RecordPageProps } from "@owneverything/core/web";
import { Composer, type DraftStore } from "./composer.tsx";
import { MessageCard, Timeline } from "./timeline.tsx";
import { errorText } from "./web-shared.ts";

export function MessageRecordView(props: RecordPageProps) {
  return props.actions ? (
    <LiveMessage key={props.reference.id} {...props} actions={props.actions} />
  ) : (
    <p>Message history requires a signed-in workspace.</p>
  );
}
function LiveMessage({
  reference,
  actions,
  records,
  onChanged,
  draft,
  confirm,
}: RecordPageProps & { actions: ActionClient }) {
  const [context, setContext] = useState<z.infer<typeof MessageContext> | null>(
    null,
  );
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [thread, setThread] = useState(false);
  const [sent, setSent] = useState(0);
  const drafts = useRef<DraftStore>(new Map());
  const [replyState, setReplyState] = useState({
    dirty: false,
    pending: false,
  });
  useEffect(() => {
    draft?.report(replyState);
  }, [draft, replyState]);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (document.visibilityState !== "hidden") {
          const result = MessageContext.parse(
            await actions.execute("messaging.message.resolve", {
              id: reference.id,
            }),
          );
          if (active) {
            setContext(result);
            setError("");
          }
        }
      } catch (cause) {
        if (active) {
          setContext(null);
          setThread(false);
          drafts.current.clear();
          setReplyState({ dirty: false, pending: false });
          setError(errorText(cause));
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
  }, [actions, reference.id, refresh, records.revision]);
  if (!context)
    return error ? (
      <div role="alert">
        <p>{error}</p>
        <button onClick={() => setRefresh((n) => n + 1)}>Retry message</button>
      </div>
    ) : (
      <p role="status">Loading message…</p>
    );
  const { message, channel, access } = context;
  const rootId = message.parentId ?? message.id;
  return (
    <article className="message-record-view">
      <div className="message-record-meta">
        <span>
          {channel.visibility === "direct"
            ? "Direct conversation"
            : channel.visibility === "private"
              ? "Private channel"
              : "Workspace channel"}
        </span>
        <a
          href={`/messaging?channelId=${encodeURIComponent(channel.id)}&threadId=${encodeURIComponent(rootId)}`}
        >
          Open in Messages
        </a>
      </div>
      <h3>{channel.name}</h3>
      <MessageCard
        actions={actions}
        message={message}
        records={records}
        viewer={{ userId: access.userId, write: access.write }}
      />
      <button
        className="message-record-thread-toggle"
        aria-expanded={thread}
        disabled={replyState.pending}
        onClick={() => setThread((value) => !value)}
      >
        {thread
          ? "Hide thread"
          : message.parentId
            ? "Open thread context"
            : `Open thread${message.replies ? ` · ${message.replies} replies` : ""}`}
      </button>
      {thread && (
        <section className="message-record-thread" aria-label="Message thread">
          <Timeline
            key={rootId}
            actions={actions}
            channelId={channel.id}
            parentId={rootId}
            refresh={refresh}
            sentVersion={sent}
            viewer={{ userId: access.userId, write: access.write }}
            {...(confirm ? { confirm } : {})}
          />
          {access.write ? (
            <Composer
              key={rootId}
              actions={actions}
              channelId={channel.id}
              parentId={rootId}
              channelName={channel.name}
              drafts={drafts.current}
              onDraftState={setReplyState}
              sent={() => {
                setRefresh((n) => n + 1);
                setSent((n) => n + 1);
                onChanged();
              }}
            />
          ) : (
            <p className="record-caption">Read-only conversation access.</p>
          )}
        </section>
      )}
      <p className="record-caption">
        Viewing this record does not mark the conversation read.
      </p>
    </article>
  );
}
