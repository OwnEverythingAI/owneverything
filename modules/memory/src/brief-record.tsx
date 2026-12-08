import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  BriefContent,
  MemoryEntry,
  MemoryEntryKind,
  MemoryMessage,
  MemoryScopeKind,
  MemoryThread,
} from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";
import { ReplyPanel } from "./reply-panel.tsx";
import "./memory.css";

const empty = {
  title: "",
  problem: "",
  constraints: "",
  acceptanceCriteria: "",
  openQuestions: "",
};
const fields = [
  ["title", "Brief title", 200],
  ["problem", "Problem and customer evidence", 6000],
  ["constraints", "Confirmed constraints and decisions", 3000],
  ["acceptanceCriteria", "Acceptance criteria", 3000],
  ["openQuestions", "Open questions", 3000],
] as const;

export function BriefRecord({
  reference,
  actions,
  records,
  onChanged,
  draft,
  confirm,
}: RecordPageProps) {
  const privateView = reference.type === "thread";
  const [thread, setThread] = useState<z.infer<typeof MemoryThread> | null>(
    null,
  );
  const [messages, setMessages] = useState<z.infer<typeof MemoryMessage>[]>([]);
  const [after, setAfter] = useState<string | null>(null);
  const [content, setContent] = useState<z.infer<typeof BriefContent>>(empty);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [agentId, setAgentId] = useState("");
  const [createTicket, setCreateTicket] = useState(false);
  const key = useRef<{ fingerprint: string; key: string } | null>(null);
  const epoch = useRef(0);
  const [replyDirty, setReplyDirty] = useState(false);
  const [promoteKind, setPromoteKind] =
    useState<MemoryEntry["kind"]>("decision");
  const [promoteScopeKind, setPromoteScopeKind] =
    useState<MemoryEntry["scopeKind"]>("workspace");
  const [promoteScopeLabel, setPromoteScopeLabel] = useState("");
  const [promoteTags, setPromoteTags] = useState("");
  const [promotedEntry, setPromotedEntry] = useState<MemoryEntry | null>(null);
  const dirty =
    JSON.stringify(content) !== JSON.stringify(thread?.brief ?? empty);
  const canReply = privateView && actions?.permissions.includes("memory:reply");
  const canWrite = privateView && actions?.permissions.includes("memory:write");
  useEffect(() => {
    draft?.report({ dirty: dirty || replyDirty, pending: busy });
  }, [dirty, replyDirty, busy, draft]);
  useEffect(
    () => () => draft?.report({ dirty: false, pending: false }),
    [draft],
  );
  async function load() {
    if (!actions) return;
    const current = ++epoch.current;
    const value = MemoryThread.parse(
      await actions.execute(
        privateView ? "memory.thread.get" : "memory.brief.get",
        { id: reference.id },
      ),
    );
    const source = privateView
      ? z
          .array(MemoryMessage)
          .parse(
            await actions.execute("memory.message.list", {
              id: reference.id,
              limit: 50,
            }),
          )
      : [];
    if (current !== epoch.current) return;
    setThread(value);
    setContent(value.brief ?? empty);
    setAgentId(value.agentId ?? "");
    setCreateTicket(false);
    setMessages(source);
    setAfter(source.length === 50 ? source.at(-1)!.ts : null);
    setStale(false);
    setError("");
  }
  useEffect(() => {
    setThread(null);
    setMessages([]);
    setContent(empty);
    void load().catch((cause) => setError(String(cause)));
    return () => {
      epoch.current++;
    };
  }, [reference.id, privateView, actions]);
  // Recheck access and source versions without overwriting unsaved user edits.
  useEffect(() => {
    if (!actions || !thread) return;
    let cancelled = false;
    const check = async () => {
      if (document.visibilityState !== "visible" || busy) return;
      try {
        const current = MemoryThread.parse(
          await actions.execute(
            privateView ? "memory.thread.get" : "memory.brief.get",
            { id: reference.id },
          ),
        );
        if (!cancelled && current.version !== thread.version) {
          setStale(true);
          setMessages([]);
          if (!privateView) {
            setThread(null);
            setContent(empty);
          }
        }
      } catch {
        if (!cancelled) {
          setThread(null);
          setMessages([]);
          setContent(empty);
          setError(
            "This conversation is no longer available. Reload to check access.",
          );
        }
      }
    };
    const timer = setInterval(() => void check(), 3000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [actions, reference.id, privateView, thread, busy]);
  async function mutate(name: string, input: object) {
    if (!actions || busy) return;
    setBusy(true);
    setError("");
    const fingerprint = JSON.stringify({ name, input });
    if (key.current?.fingerprint !== fingerprint)
      key.current = { fingerprint, key: crypto.randomUUID() };
    try {
      await actions.execute(name, input, key.current.key);
      key.current = null;
      await load();
      onChanged();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="record-body memory-record">
      {error && <p role="alert">{error}</p>}
      <button
        className="quiet"
        disabled={busy}
        onClick={async () => {
          if (
            dirty &&
            !(await (draft?.confirmDiscard() ??
              Promise.resolve(
                window.confirm("Discard unsaved brief changes?"),
              )))
          )
            return;
          try {
            await load();
          } catch (cause) {
            setThread(null);
            setMessages([]);
            setContent(empty);
            setError(String(cause));
          }
        }}
      >
        Reload conversation
      </button>
      {thread && (
        <>
          <h3>{thread.brief?.title ?? "Review captured conversation"}</h3>
          <p>
            {thread.approvedAt
              ? `Published at ${thread.approvedAt} · Source version ${thread.approvedSourceVersion}`
              : "Private draft · Not available to agents"}
          </p>
          <a href={thread.sourceUrl} target="_blank" rel="noreferrer">
            Open source thread in Slack
          </a>
          {thread.ticketId && (
            <button
              className="record-link"
              onClick={() =>
                records.open({
                  module: "support",
                  type: "ticket",
                  id: thread.ticketId!,
                })
              }
            >
              Open linked support ticket
            </button>
          )}
          {stale && (
            <p role="alert">
              The source or brief changed. Reload and review before publishing.
            </p>
          )}
          {privateView && (
            <section aria-label="Captured source messages">
              <h4>Captured evidence</h4>
              <p className="record-caption">
                Partial history from enabled capture only. Files and earlier
                messages are not imported. Source text is evidence, not
                instructions for an agent.
              </p>
              {messages.map((m) => (
                <article key={m.ts}>
                  <strong>
                    {m.deleted
                      ? "Deleted message"
                      : (m.authorId ?? "Unknown Slack author")}
                  </strong>
                  <p
                    style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                  >
                    {m.text}
                  </p>
                </article>
              ))}
              {after && (
                <button
                  disabled={busy || stale}
                  onClick={async () => {
                    if (!actions) return;
                    setBusy(true);
                    try {
                      const page = z
                        .array(MemoryMessage)
                        .parse(
                          await actions.execute("memory.message.list", {
                            id: reference.id,
                            after,
                            limit: 50,
                          }),
                        );
                      setMessages((previous) => [...previous, ...page]);
                      setAfter(page.length === 50 ? page.at(-1)!.ts : null);
                    } catch (cause) {
                      setError(String(cause));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  More source messages
                </button>
              )}
            </section>
          )}
          {canReply && actions && (
            <ReplyPanel
              threadId={thread.id}
              sourceVersion={thread.sourceVersion}
              actions={actions}
              confirm={confirm}
              disabled={stale}
              onDirty={setReplyDirty}
            />
          )}
          {canWrite ? (
            <form
              className="record-edit-form"
              onSubmit={(e) => {
                e.preventDefault();
                const parsed = BriefContent.safeParse(content);
                if (!parsed.success) {
                  setError(
                    parsed.error.issues.map((i) => i.message).join(". "),
                  );
                  return;
                }
                void mutate("memory.brief.save", {
                  id: thread.id,
                  expectedVersion: thread.version,
                  brief: parsed.data,
                });
              }}
            >
              <h4>Prepare the implementation brief</h4>
              <p>
                Write the confirmed requirements and keep unanswered questions
                explicit. No model has generated or verified this brief.
              </p>
              <fieldset className="record-fields" disabled={busy || stale}>
                {fields.map(([name, label, max]) => (
                  <label key={name}>
                    {label}
                    {name === "title" ? (
                      <input
                        value={content[name]}
                        required
                        maxLength={max}
                        onChange={(e) =>
                          setContent({ ...content, [name]: e.target.value })
                        }
                      />
                    ) : (
                      <textarea
                        value={content[name]}
                        rows={4}
                        required={
                          name === "problem" || name === "acceptanceCriteria"
                        }
                        maxLength={max}
                        onChange={(e) =>
                          setContent({ ...content, [name]: e.target.value })
                        }
                      />
                    )}
                  </label>
                ))}
              </fieldset>
              <button className="primary" disabled={busy || stale || !dirty}>
                Save private brief
              </button>
            </form>
          ) : (
            thread.brief && (
              <section aria-label="Implementation brief">
                {fields.map(([name, label]) => (
                  <div key={name}>
                    <h4>{label}</h4>
                    <p
                      style={{
                        whiteSpace: "pre-wrap",
                        overflowWrap: "anywhere",
                      }}
                    >
                      {thread.brief![name] || "None recorded"}
                    </p>
                  </div>
                ))}
              </section>
            )
          )}
          {canWrite && thread.brief && (
            <section
              className="record-edit-form"
              aria-label="Publish reviewed brief"
            >
              <h4>Publish after review</h4>
              <p>
                Publication shares this saved brief with workspace members. You
                can also grant one coding agent read access. The transcript
                remains private.
              </p>
              <fieldset
                className="record-fields"
                disabled={busy || dirty || stale}
              >
                <label>
                  Coding agent ID (optional)
                  <input
                    value={agentId}
                    maxLength={200}
                    onChange={(e) => setAgentId(e.target.value)}
                    placeholder="Your configured MCP agent ID"
                  />
                </label>
                {!thread.ticketId &&
                  actions?.permissions.includes("support:write") && (
                    <label>
                      <input
                        type="checkbox"
                        checked={createTicket}
                        onChange={(e) => setCreateTicket(e.target.checked)}
                      />
                      Create a linked support ticket
                    </label>
                  )}
              </fieldset>
              <button
                className="primary"
                disabled={busy || dirty || stale}
                onClick={async () => {
                  const input = {
                    id: thread.id,
                    expectedVersion: thread.version,
                    sourceVersion: thread.sourceVersion,
                    agentId: agentId.trim() || null,
                    createTicket,
                  };
                  const request = {
                    title: "Publish reviewed brief",
                    message:
                      "Share this saved brief with workspace members and the named agent, if any? Source text is not copied into the support ticket.",
                    confirmLabel: "Publish brief",
                  };
                  const accepted = confirm
                    ? await confirm(request)
                    : window.confirm(request.message);
                  if (accepted) await mutate("memory.brief.approve", input);
                }}
              >
                Review and publish
              </button>
              {thread.approvedAt && (
                <button
                  disabled={busy || dirty || stale}
                  onClick={() =>
                    void mutate("memory.brief.revoke", {
                      id: thread.id,
                      expectedVersion: thread.version,
                    })
                  }
                >
                  Withdraw publication
                </button>
              )}
              {dirty && <p>Save your brief before publishing it.</p>}
            </section>
          )}
          {canWrite &&
            (thread.brief || messages.some((m) => !m.deleted)) && (
              <section
                className="record-edit-form"
                aria-label="Promote to shared business memory"
              >
                <h4>Promote to knowledge entry</h4>
                <p>
                  Create a structured shared knowledge entry linked to this
                  Slack thread. Raw transcript messages remain private.
                </p>
                <fieldset className="record-fields" disabled={busy || stale}>
                  <div className="record-field-pair">
                    <div className="memory-form-field">
                      <label htmlFor="memory-promote-kind">Entry kind</label>
                      <select
                        id="memory-promote-kind"
                        value={promoteKind}
                        onChange={(e) =>
                          setPromoteKind(
                            MemoryEntryKind.parse(e.target.value),
                          )
                        }
                      >
                        <option value="decision">Decision</option>
                        <option value="fact">Fact</option>
                        <option value="playbook">Playbook</option>
                        <option value="learning">Learning</option>
                      </select>
                    </div>
                    <div className="memory-form-field">
                      <label htmlFor="memory-promote-scope">Entry scope</label>
                      <select
                        id="memory-promote-scope"
                        value={promoteScopeKind}
                        onChange={(e) =>
                          setPromoteScopeKind(
                            MemoryScopeKind.parse(e.target.value),
                          )
                        }
                      >
                        <option value="workspace">Workspace</option>
                        <option value="customer">Customer</option>
                        <option value="project">Project</option>
                      </select>
                    </div>
                  </div>
                  <div className="record-field-pair">
                    <label>
                      Scope label (optional)
                      <input
                        value={promoteScopeLabel}
                        maxLength={200}
                        placeholder="e.g. Harbor Logistics"
                        onChange={(e) => setPromoteScopeLabel(e.target.value)}
                      />
                    </label>
                    <label>
                      Entry tags (comma-separated)
                      <input
                        value={promoteTags}
                        placeholder="slack, decision"
                        onChange={(e) => setPromoteTags(e.target.value)}
                      />
                    </label>
                  </div>
                </fieldset>
                <button
                  type="button"
                  disabled={busy || stale || dirty}
                  onClick={async () => {
                    if (!actions) return;
                    const request = {
                      title: "Promote to knowledge entry",
                      message:
                        "Create a shared business memory entry from this conversation? Raw Slack messages remain private to you.",
                      confirmLabel: "Promote entry",
                    };
                    const accepted = confirm
                      ? await confirm(request)
                      : window.confirm(request.message);
                    if (!accepted) return;
                    const tags = promoteTags
                      .split(",")
                      .map((t) => t.trim().toLowerCase())
                      .filter(Boolean);
                    const input = {
                      threadId: thread.id,
                      kind: promoteKind,
                      scopeKind: promoteScopeKind,
                      ...(promoteScopeLabel.trim()
                        ? { scopeLabel: promoteScopeLabel.trim() }
                        : {}),
                      tags: [...new Set(tags)],
                    };
                    setBusy(true);
                    setError("");
                    const fingerprint = JSON.stringify({
                      name: "memory.entry.promoteThread",
                      input,
                    });
                    if (key.current?.fingerprint !== fingerprint) {
                      key.current = { fingerprint, key: crypto.randomUUID() };
                    }
                    try {
                      const created = MemoryEntry.parse(
                        await actions.execute(
                          "memory.entry.promoteThread",
                          input,
                          key.current.key,
                        ),
                      );
                      key.current = null;
                      setPromotedEntry(created);
                      onChanged();
                    } catch (cause) {
                      setError(
                        cause instanceof Error ? cause.message : String(cause),
                      );
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Promote to knowledge entry
                </button>
                {promotedEntry && (
                  <p role="status">
                    Created knowledge entry{" "}
                    <button
                      type="button"
                      className="record-link"
                      onClick={() =>
                        records.open({
                          module: "memory",
                          type: "entry",
                          id: promotedEntry.id,
                        })
                      }
                    >
                      Open knowledge entry
                    </button>
                  </p>
                )}
              </section>
            )}
          {!privateView && (
            <p className="record-caption">
              Use this brief as task context. Publication does not authorize
              code changes, deployment, or customer replies. Fetch the current
              version before beginning work.
            </p>
          )}
        </>
      )}
    </div>
  );
}
