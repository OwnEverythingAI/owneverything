import { useEffect, useId, useRef, useState } from "react";
import { At } from "@phosphor-icons/react/At";
import { Paperclip } from "@phosphor-icons/react/Paperclip";
import { PaperPlaneRight } from "@phosphor-icons/react/PaperPlaneRight";
import { z } from "zod";
import { MessagingMember } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { DocumentPicker } from "./document-link.tsx";
import { Picker } from "./controls.tsx";
import { errorText } from "./web-shared.ts";

type Attempt = { fingerprint: string; key: string };
type Draft = {
  body: string;
  documentId: string;
  mentionIds: string[];
  attempt: Attempt | null;
};
/** Memory only: drafts live for this workspace visit, never in shared browser storage. */
export type DraftStore = Map<string, Draft>;

export function Composer({
  actions,
  channelId,
  parentId = null,
  channelName,
  drafts,
  sent,
  onDraftState,
  onEditLast,
}: {
  actions: ActionClient;
  channelId: string;
  parentId?: string | null;
  channelName: string;
  drafts: DraftStore;
  sent: () => void;
  onDraftState?: (state: { dirty: boolean; pending: boolean }) => void;
  /** Up arrow in an empty composer edits the viewer's latest message. */
  onEditLast?: () => void;
}) {
  const draftKey = `${channelId}:${parentId ?? "main"}`;
  const initial = useRef(drafts.get(draftKey));
  const [body, setBody] = useState(initial.current?.body ?? "");
  const [documentId, setDocumentId] = useState(
    initial.current?.documentId ?? "",
  );
  const [mentionIds, setMentionIds] = useState<string[]>(
    initial.current?.mentionIds ?? [],
  );
  const [attach, setAttach] = useState(Boolean(initial.current?.documentId));
  const [mentioning, setMentioning] = useState(
    Boolean(initial.current?.mentionIds.length),
  );
  const [people, setPeople] = useState<z.infer<typeof MessagingMember>[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const textarea = useRef<HTMLTextAreaElement>(null);
  const sending = useRef(false);
  const attempt = useRef<Attempt | null>(initial.current?.attempt ?? null);
  const hint = useId();
  useEffect(() => {
    onDraftState?.({
      dirty: Boolean(body || documentId || mentionIds.length),
      pending: busy,
    });
  }, [onDraftState, body, documentId, mentionIds, busy]);
  useEffect(() => {
    drafts.set(draftKey, {
      body,
      documentId,
      mentionIds,
      attempt: attempt.current,
    });
  }, [drafts, draftKey, body, documentId, mentionIds]);
  useEffect(() => {
    const input = textarea.current;
    if (input) {
      input.style.height = "auto";
      input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
    }
  }, [body]);
  useEffect(() => {
    textarea.current?.focus();
  }, []);
  useEffect(() => {
    if (!mentioning) return;
    let active = true;
    void actions
      .execute("messaging.channel.members", { channelId })
      .then((rows) => {
        if (active) setPeople(z.array(MessagingMember).parse(rows));
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, channelId, mentioning]);
  async function send() {
    if (sending.current || !body.trim()) return;
    sending.current = true;
    setBusy(true);
    setError("");
    const input = {
      channelId,
      parentId,
      body: body.trim(),
      documentId: documentId || null,
      mentionIds,
    };
    const fingerprint = JSON.stringify(input);
    if (attempt.current?.fingerprint !== fingerprint)
      attempt.current = { fingerprint, key: crypto.randomUUID() };
    drafts.set(draftKey, {
      body,
      documentId,
      mentionIds,
      attempt: attempt.current,
    });
    try {
      await actions.execute(
        "messaging.message.send",
        input,
        attempt.current.key,
      );
      setBody("");
      setDocumentId("");
      setMentionIds([]);
      setAttach(false);
      setMentioning(false);
      attempt.current = null;
      drafts.delete(draftKey);
      sent();
    } catch (e) {
      setError(errorText(e));
    } finally {
      sending.current = false;
      setBusy(false);
      requestAnimationFrame(() => textarea.current?.focus());
    }
  }
  return (
    <form
      className="messaging-composer"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      aria-busy={busy}
    >
      <textarea
        ref={textarea}
        aria-label={parentId ? "Reply" : "Message"}
        aria-describedby={hint}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        readOnly={busy}
        maxLength={8000}
        rows={1}
        placeholder={parentId ? "Reply to thread…" : `Message ${channelName}`}
        onKeyDown={(e) => {
          if (
            e.key === "ArrowUp" &&
            onEditLast &&
            !body &&
            !e.shiftKey &&
            !e.altKey &&
            !e.metaKey &&
            !e.ctrlKey
          ) {
            e.preventDefault();
            onEditLast();
            return;
          }
          if (
            e.key === "Enter" &&
            !e.shiftKey &&
            !e.nativeEvent.isComposing &&
            e.nativeEvent.keyCode !== 229
          ) {
            e.preventDefault();
            void send();
          }
        }}
      />
      {error && (
        <p role="alert" className="collab-error">
          {error} Your draft is preserved; retry to send it.
        </p>
      )}
      {mentioning && (
        <div className="messaging-composer-panel">
          <Picker
            label="Notify teammates"
            options={people}
            value={mentionIds}
            onChange={setMentionIds}
            multiple
            disabled={busy}
            placeholder="Search participants to mention"
          />
          <small>Selected teammates receive an in-app mention.</small>
        </div>
      )}
      {attach && (
        <div className="messaging-composer-panel">
          <DocumentPicker
            actions={actions}
            value={documentId}
            onChange={setDocumentId}
            disabled={busy}
          />
        </div>
      )}
      <div className="messaging-composer-footer">
        <div>
          <button
            type="button"
            className="icon-button"
            aria-label="Mention teammates"
            title="Mention teammates"
            aria-expanded={mentioning}
            disabled={busy}
            onClick={() => setMentioning(!mentioning)}
          >
            <At size={20} />
            {mentionIds.length > 0 && <span>{mentionIds.length}</span>}
          </button>
          {actions.permissions.includes("documents:read") && (
            <button
              type="button"
              className="icon-button"
              aria-label="Link a document"
              title="Link a document"
              aria-expanded={attach}
              disabled={busy}
              onClick={() => setAttach(!attach)}
            >
              <Paperclip size={20} />
              {documentId && <span>1</span>}
            </button>
          )}
        </div>
        <span className="messaging-composer-hint" id={hint}>
          Enter to send · Shift+Enter for a new line
          {onEditLast && " · ↑ edits your last message"}
          {body.length > 7000 && ` · ${body.length}/8,000`}
        </span>
        <button
          className="messaging-send"
          aria-label={parentId ? "Send reply" : "Send message"}
          title={parentId ? "Send reply" : "Send message"}
          disabled={busy || !body.trim()}
        >
          <PaperPlaneRight size={18} />
          <span>{busy ? "Sending…" : "Send"}</span>
        </button>
      </div>
    </form>
  );
}
