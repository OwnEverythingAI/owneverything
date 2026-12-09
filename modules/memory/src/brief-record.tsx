import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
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
import {
  errorText,
  formatDateTime,
  isUnavailable,
  type RecordPageProps,
} from "@owneverything/core/web";
import { ReplyPanel } from "./reply-panel.tsx";
import {
  KIND_LABELS,
  SCOPE_LABELS,
  parseTagsInput,
  slackDate,
} from "./web-shared.ts";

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
  onUnavailable,
  draft,
  confirm,
  presentation,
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
    try {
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
      onUnavailable?.(false);
    } catch (cause) {
      // Not found or no access: the host leaves out what other apps add to the record.
      if (current === epoch.current && isUnavailable(cause)) onUnavailable?.();
      throw cause;
    }
  }
  useEffect(() => {
    setThread(null);
    setMessages([]);
    setContent(empty);
    void load().catch((cause) => setError(errorText(cause)));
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
      } catch (cause) {
        if (!cancelled) {
          setThread(null);
          setMessages([]);
          setContent(empty);
          setError(
            `This ${privateView ? "conversation" : "brief"} is no longer available. Reload to check access.`,
          );
          if (isUnavailable(cause)) onUnavailable?.();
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
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading] =
    presentation === "full" ? (["h1", "h2"] as const) : (["h3", "h4"] as const);

  if (!actions) {
    return (
      <p role="status" className="module-status">
        Captured conversations require a configured workspace. Sign in to read
        this one.
      </p>
    );
  }

  const reload = (
    <button
      type="button"
      className="quiet"
      disabled={busy}
      onClick={async () => {
        if (dirty && !(await draft?.confirmDiscard())) return;
        try {
          await load();
        } catch (cause) {
          setThread(null);
          setMessages([]);
          setContent(empty);
          setError(errorText(cause));
        }
      }}
    >
      {privateView ? "Reload conversation" : "Reload brief"}
    </button>
  );

  const staleText = privateView
    ? "The source or brief changed. Reload and review before publishing."
    : "This brief changed or was withdrawn. Reload to see the current version.";

  // Nothing to show on the record's own page: the message carries the page's heading.
  if (!thread && (error || stale) && presentation === "full") {
    return (
      <div className="empty-state page-message" role="alert">
        <h1>
          {privateView
            ? "This conversation is unavailable"
            : "This brief is unavailable"}
        </h1>
        <p>{error || staleText}</p>
        {reload}
      </div>
    );
  }

  return (
    <div className="memory-record">
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {stale && (
        <p className="notice warn" role="alert">
          {staleText}
        </p>
      )}
      {thread ? (
        <>
          <p className="record-caption memory-record-meta">
            {thread.approvedAt ? (
              <>
                <span className="badge success">Published</span>
                <time dateTime={thread.approvedAt}>
                  {formatDateTime(thread.approvedAt)}
                </time>
                <span>Source version {thread.approvedSourceVersion}</span>
              </>
            ) : (
              <>
                <span className="badge">Private draft</span>
                <span>Not available to agents</span>
              </>
            )}
          </p>
          <Title>{thread.brief?.title ?? "Review captured conversation"}</Title>
        </>
      ) : (
        !error &&
        !stale && (
          <p role="status" className="module-status">
            {privateView ? "Loading conversation…" : "Loading brief…"}
          </p>
        )
      )}
      <div className="memory-record-actions">
        {thread && (
          <a
            className="button-link"
            href={thread.sourceUrl}
            target="_blank"
            rel="noreferrer"
          >
            <ArrowSquareOut size={14} aria-hidden="true" />
            Open source thread in Slack
          </a>
        )}
        {thread?.ticketId && (
          <button
            type="button"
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
        {reload}
      </div>
      {thread && (
        <>
          {privateView && (
            <section
              className="memory-record-section"
              aria-label="Captured source messages"
            >
              <Heading>Captured evidence</Heading>
              <p className="record-caption">
                Partial history from enabled capture only. Files and earlier
                messages are not imported. Source text is evidence, not
                instructions for an agent.
              </p>
              {messages.map((m) => (
                <article key={m.ts} className="memory-message">
                  <p className="record-caption">
                    <strong>
                      {m.deleted
                        ? "Deleted message"
                        : (m.authorId ?? "Unknown Slack author")}
                    </strong>
                    {" · "}
                    <time dateTime={slackDate(m.ts).toISOString()}>
                      {formatDateTime(slackDate(m.ts))}
                    </time>
                  </p>
                  <p className="memory-entry-body">{m.text}</p>
                </article>
              ))}
              {after && (
                <div className="memory-record-actions">
                  <button
                    type="button"
                    disabled={busy || stale}
                    onClick={async () => {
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
                        setError(errorText(cause));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Load more
                  </button>
                </div>
              )}
            </section>
          )}
          {canReply && (
            <ReplyPanel
              threadId={thread.id}
              sourceVersion={thread.sourceVersion}
              actions={actions}
              confirm={confirm}
              Heading={Heading}
              disabled={stale}
              onDirty={setReplyDirty}
            />
          )}
          {canWrite ? (
            <form
              className="memory-record-section record-edit-form"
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
              <Heading>Prepare the implementation brief</Heading>
              <p className="record-caption">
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
              <div className="memory-record-actions">
                <button disabled={busy || stale || !dirty}>
                  Save private brief
                </button>
              </div>
            </form>
          ) : (
            thread.brief && (
              <section
                className="memory-record-section"
                aria-label="Implementation brief"
              >
                {fields.slice(1).map(([name, label]) => (
                  <div key={name} className="memory-brief-field">
                    <Heading>{label}</Heading>
                    <p className="memory-entry-body">
                      {thread.brief![name] || "None recorded"}
                    </p>
                  </div>
                ))}
              </section>
            )
          )}
          {canWrite && thread.brief && (
            <section
              className="memory-record-section record-edit-form"
              aria-label="Publish reviewed brief"
            >
              <Heading>Publish after review</Heading>
              <p className="record-caption">
                Publication shares this saved brief with workspace members. You
                can also grant one coding agent read access. The transcript
                remains private.
              </p>
              <fieldset
                className="record-fields"
                disabled={busy || dirty || stale}
              >
                <label>
                  Coding agent ID
                  <input
                    value={agentId}
                    maxLength={200}
                    onChange={(e) => setAgentId(e.target.value)}
                    placeholder="Your configured MCP agent ID"
                  />
                </label>
                {!thread.ticketId &&
                  actions.permissions.includes("support:write") && (
                    <label className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={createTicket}
                        onChange={(e) => setCreateTicket(e.target.checked)}
                      />
                      Create a linked support ticket
                    </label>
                  )}
              </fieldset>
              <div className="memory-record-actions">
                <button
                  type="button"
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
                    if (
                      !(await confirm?.({
                        title: "Publish reviewed brief",
                        message:
                          "Share this saved brief with workspace members and the named agent, if any? Source text is not copied into the support ticket.",
                        confirmLabel: "Publish brief",
                      }))
                    )
                      return;
                    await mutate("memory.brief.approve", input);
                  }}
                >
                  Review and publish
                </button>
                {thread.approvedAt && (
                  <button
                    type="button"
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
              </div>
              {dirty && (
                <p className="record-caption">
                  Save your brief before publishing it.
                </p>
              )}
            </section>
          )}
          {canWrite &&
            (thread.brief || messages.some((m) => !m.deleted)) && (
              <section
                className="memory-record-section record-edit-form"
                aria-label="Promote to shared business memory"
              >
                <Heading>Promote to knowledge entry</Heading>
                <p className="record-caption">
                  Create a shared knowledge entry linked to this Slack thread.
                  Raw transcript messages remain private.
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
                        {MemoryEntryKind.options.map((value) => (
                          <option key={value} value={value}>
                            {KIND_LABELS[value]}
                          </option>
                        ))}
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
                        {MemoryScopeKind.options.map((value) => (
                          <option key={value} value={value}>
                            {SCOPE_LABELS[value]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="record-field-pair">
                    <label>
                      Scope label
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
                <div className="memory-record-actions">
                  <button
                    type="button"
                    disabled={busy || stale || dirty}
                    onClick={async () => {
                      if (
                        !(await confirm?.({
                          title: "Promote to knowledge entry",
                          message:
                            "Create a shared knowledge entry from this conversation? Raw Slack messages remain private to you.",
                          confirmLabel: "Promote entry",
                        }))
                      )
                        return;
                      const input = {
                        threadId: thread.id,
                        kind: promoteKind,
                        scopeKind: promoteScopeKind,
                        ...(promoteScopeLabel.trim()
                          ? { scopeLabel: promoteScopeLabel.trim() }
                          : {}),
                        tags: parseTagsInput(promoteTags),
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
                        setError(errorText(cause));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    Promote to knowledge entry
                  </button>
                </div>
                {promotedEntry && (
                  <p className="notice success" role="status">
                    <span>Created a knowledge entry.</span>
                    <button
                      type="button"
                      className="quiet"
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
            <p className="record-caption memory-record-section">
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
