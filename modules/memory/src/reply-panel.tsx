import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { MemoryReply, MemoryReplyText } from "@owneverything/contracts";
import { errorText, type RecordPageProps } from "@owneverything/core/web";

type Reply = z.infer<typeof MemoryReply>;
/** The state word, its badge tone, and what it means for the person. */
const statusLabel: Record<Reply["status"], [string, string, string]> = {
  draft: ["Draft", "", "not approved"],
  queued: ["Approved", "accent", "waiting for the reply worker"],
  sending: ["Sending", "accent", ""],
  sent: ["Sent", "success", ""],
  uncertain: ["Outcome uncertain", "warn", "check Slack"],
  cancelled: ["Cancelled", "", "not sent"],
};

/** Human-written, human-approved replies posted back to the captured Slack thread (ADR 0041). */
export function ReplyPanel({
  threadId,
  sourceVersion,
  actions,
  confirm,
  Heading,
  disabled,
  onDirty,
}: {
  threadId: string;
  sourceVersion: number;
  actions: NonNullable<RecordPageProps["actions"]>;
  confirm: RecordPageProps["confirm"];
  /** The section heading's level, which depends on where the record is shown. */
  Heading: "h2" | "h4";
  disabled: boolean;
  onDirty: (dirty: boolean) => void;
}) {
  const [rows, setRows] = useState<Reply[]>([]);
  const [editing, setEditing] = useState<{ id?: string; version?: number }>({});
  const [text, setText] = useState("");
  const [saved, setSaved] = useState("");
  const [messageId, setMessageId] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const key = useRef<{ fingerprint: string; key: string } | null>(null);
  const dirty = text !== saved;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  async function load() {
    setRows(
      z
        .array(MemoryReply)
        .parse(await actions.execute("memory.reply.list", { threadId })),
    );
  }
  useEffect(() => {
    setRows([]);
    setEditing({});
    setText("");
    setSaved("");
    void load().catch((cause) => setError(errorText(cause)));
  }, [threadId, actions]);
  // Worker progress is visible without a manual reload while a send is pending.
  const pending = rows.some(
    (r) => r.status === "queued" || r.status === "sending",
  );
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && !busy)
        void load().catch(() => {});
    }, 3000);
    return () => clearInterval(timer);
  }, [pending, busy, threadId, actions]);

  async function mutate(name: string, input: object) {
    if (busy) return false;
    setBusy(true);
    setError("");
    const fingerprint = JSON.stringify({ name, input });
    if (key.current?.fingerprint !== fingerprint)
      key.current = { fingerprint, key: crypto.randomUUID() };
    try {
      await actions.execute(name, input, key.current.key);
      key.current = null;
      await load();
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }
  async function ask(title: string, message: string, confirmLabel: string) {
    // Without the host's confirmation nothing is approved or recorded.
    return confirm ? confirm({ title, message, confirmLabel }) : false;
  }

  return (
    <section
      className="memory-record-section record-edit-form"
      aria-label="Reply in Slack thread"
    >
      <Heading>Reply in the Slack thread</Heading>
      <p className="record-caption">
        Write the exact plain text, save it, then approve that saved version. A
        separate worker posts it to the source thread as the workspace&apos;s
        Slack app. No model writes or changes this text. A posted message cannot
        be recalled from here.
      </p>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const parsed = MemoryReplyText.safeParse(text);
          if (!parsed.success) {
            setError("Enter between 1 and 4,000 characters.");
            return;
          }
          const ok = await mutate("memory.reply.save", {
            threadId,
            text: parsed.data,
            ...(editing.id
              ? { id: editing.id, expectedVersion: editing.version }
              : {}),
          });
          if (ok) {
            setEditing({});
            setText("");
            setSaved("");
          }
        }}
      >
        <fieldset className="record-fields" disabled={busy || disabled}>
          <label>
            {editing.id ? "Edit reply text" : "New reply text"}
            <textarea
              value={text}
              rows={4}
              maxLength={4000}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
        </fieldset>
        <div className="memory-record-actions">
          <button disabled={busy || disabled || !text.trim() || !dirty}>
            Save reply draft
          </button>
          {editing.id && (
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => {
                setEditing({});
                setText("");
                setSaved("");
              }}
            >
              Stop editing
            </button>
          )}
        </div>
      </form>
      {rows.map((r) => {
        const [state, tone, detail] = statusLabel[r.status];
        return (
          <article
            key={r.id}
            className="memory-message"
            aria-label={`Reply ${state}${detail ? ` · ${detail}` : ""}`}
          >
            <p className="record-caption memory-record-meta">
              <span className={`badge ${tone}`}>{state}</span>
              {detail && <span>{detail}</span>}
            </p>
            <p className="memory-entry-body">{r.text}</p>
            {r.error && <p className="record-caption">{r.error}</p>}
            <div className="memory-record-actions">
              {r.status === "sent" && r.messageUrl && (
                <a
                  className="text-link"
                  href={r.messageUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  Open sent reply in Slack
                </a>
              )}
              {(r.status === "draft" || r.status === "cancelled") && (
                <button
                  type="button"
                  disabled={busy || disabled}
                  onClick={() => {
                    setEditing({ id: r.id, version: r.version });
                    setText(r.text);
                    setSaved(r.text);
                  }}
                >
                  Edit
                </button>
              )}
              {r.status === "draft" && (
                <button
                  type="button"
                  disabled={busy || disabled || dirty}
                  onClick={async () => {
                    if (
                      await ask(
                        "Approve Slack reply",
                        "Post exactly this saved text to the source Slack thread, visible to everyone in that channel, including external participants?",
                        "Approve reply",
                      )
                    )
                      await mutate("memory.reply.approve", {
                        id: r.id,
                        expectedVersion: r.version,
                        sourceVersion,
                      });
                  }}
                >
                  Approve reply
                </button>
              )}
              {(r.status === "draft" || r.status === "queued") && (
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  onClick={() =>
                    void mutate("memory.reply.cancel", {
                      id: r.id,
                      expectedVersion: r.version,
                    })
                  }
                >
                  Cancel reply
                </button>
              )}
            </div>
            {r.status === "uncertain" && (
              <fieldset className="record-fields" disabled={busy}>
                <label>
                  Slack message timestamp, if it was posted
                  <input
                    value={messageId[r.id] ?? ""}
                    placeholder="1800000000.000100"
                    onChange={(e) =>
                      setMessageId({
                        ...messageId,
                        [r.id]: e.target.value.trim(),
                      })
                    }
                  />
                </label>
                <div className="memory-record-actions">
                  <button
                    type="button"
                    disabled={
                      busy || !/^\d{10}\.\d{6}$/.test(messageId[r.id] ?? "")
                    }
                    onClick={async () => {
                      if (
                        await ask(
                          "Record as posted",
                          "Confirm you found this reply in the Slack thread.",
                          "Record as posted",
                        )
                      )
                        await mutate("memory.reply.reconcile", {
                          id: r.id,
                          expectedVersion: r.version,
                          sent: true,
                          messageId: messageId[r.id],
                          confirmed: true,
                        });
                    }}
                  >
                    I found it in Slack
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      if (
                        await ask(
                          "Record as not posted",
                          "Confirm the reply is not in the Slack thread. You can then edit and approve it again.",
                          "Record as not posted",
                        )
                      )
                        await mutate("memory.reply.reconcile", {
                          id: r.id,
                          expectedVersion: r.version,
                          sent: false,
                          messageId: null,
                          confirmed: true,
                        });
                    }}
                  >
                    It was not posted
                  </button>
                </div>
              </fieldset>
            )}
          </article>
        );
      })}
    </section>
  );
}
