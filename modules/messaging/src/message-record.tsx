import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import { MessageContext } from "@owneverything/contracts";
import {
  errorText,
  isUnavailable,
  type ActionClient,
  type RecordPageProps,
} from "@owneverything/core/web";
import { Composer, type DraftStore } from "./composer.tsx";
import { AUDIENCE, ReadOnlyNotice } from "./conversation.tsx";
import { MessageCard, Timeline } from "./timeline.tsx";
import { Owen } from "@owneverything/ui";

export function MessageRecordView(props: RecordPageProps) {
  return props.actions ? (
    <LiveMessage key={props.reference.id} {...props} actions={props.actions} />
  ) : (
    <p className="module-empty">Sign in to a workspace to read this message.</p>
  );
}
function LiveMessage({
  reference,
  actions,
  records,
  presentation,
  onChanged,
  onUnavailable,
  draft,
  confirm,
}: RecordPageProps & { actions: ActionClient }) {
  const [context, setContext] = useState<z.infer<typeof MessageContext> | null>(
    null,
  );
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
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
    onUnavailable?.(unavailable);
  }, [onUnavailable, unavailable]);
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
            setUnavailable(false);
          }
        }
      } catch (cause) {
        if (active) {
          setContext(null);
          setThread(false);
          drafts.current.clear();
          setReplyState({ dirty: false, pending: false });
          setError(errorText(cause));
          setUnavailable(isUnavailable(cause));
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
  if (!context && error) {
    const retry = (
      <button className="quiet" onClick={() => setRefresh((n) => n + 1)}>
        Retry message
      </button>
    );
    // On its own page the message is the page's heading.
    return presentation === "full" ? (
      <div className="empty-state page-message" role="alert">
        <h1>{error}</h1>
        {retry}
      </div>
    ) : (
      <p role="alert" className="notice danger">
        <span>{error}</span>
        {retry}
      </p>
    );
  }
  if (!context)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading message…
      </p>
    );
  const { message, channel, access } = context;
  const rootId = message.parentId ?? message.id;
  const viewer = { userId: access.userId, write: access.write };
  // On the record's own page its title is the page's heading.
  const Title = presentation === "full" ? "h1" : "h3";
  return (
    <article className="messaging-record">
      <Title>{channel.name}</Title>
      <p className="record-caption">
        <span>{AUDIENCE[channel.visibility][0]}</span>
        <a
          className="text-link"
          href={`/messaging?channelId=${encodeURIComponent(channel.id)}&threadId=${encodeURIComponent(rootId)}`}
        >
          Open in Messages
        </a>
      </p>
      {/* An open thread starts with its first message, so do not show it twice. */}
      {!(thread && !message.parentId) && (
        <MessageCard
          actions={actions}
          message={message}
          records={records}
          viewer={viewer}
          dated
        />
      )}
      <button
        aria-expanded={thread}
        disabled={replyState.pending}
        onClick={() => setThread((value) => !value)}
      >
        {thread
          ? "Hide thread"
          : message.parentId
            ? "Open thread context"
            : `Open thread${message.replies ? ` · ${message.replies} ${message.replies === 1 ? "reply" : "replies"}` : ""}`}
      </button>
      {thread && (
        <section className="messaging-record-thread" aria-label="Message thread">
          <Timeline
            actions={actions}
            channelId={channel.id}
            parentId={rootId}
            refresh={refresh}
            sentVersion={sent}
            viewer={viewer}
            {...(confirm ? { confirm } : {})}
          />
          {access.write ? (
            <Composer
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
            <ReadOnlyNotice />
          )}
        </section>
      )}
      <p className="record-caption">
        Viewing this record does not mark the conversation read.
      </p>
    </article>
  );
}
