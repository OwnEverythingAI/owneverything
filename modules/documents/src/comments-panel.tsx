import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  DocumentComment,
  DocumentCommentPage,
  DocumentMentionCandidates,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import type { SelectionAnchor } from "@owneverything/ui/editor";
import { X } from "@phosphor-icons/react/X";

type Thread = z.infer<typeof DocumentCommentPage>["threads"][number];
type Comment = z.infer<typeof DocumentComment>;
type Person = { id: string; name: string };
type Filter = "open" | "resolved";

/** Keeps one retry key per unchanged input so a lost response replays its receipt. */
function useRetryKey() {
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  return {
    key(input: unknown) {
      const fingerprint = JSON.stringify(input);
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      return attempt.current.key;
    },
    clear() {
      attempt.current = null;
    },
  };
}

function Composer({
  label,
  submitLabel,
  people,
  busy,
  textarea,
  initial = "",
  allowMentions = true,
  onSubmit,
  onCancel,
}: {
  label: string;
  submitLabel: string;
  people: Person[];
  busy: boolean;
  textarea?: React.RefObject<HTMLTextAreaElement | null>;
  initial?: string;
  allowMentions?: boolean;
  onSubmit: (body: string, mentionIds: string[]) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const [body, setBody] = useState(initial);
  const [notify, setNotify] = useState<string[]>([]);
  const ready = body.trim().length > 0 && body.length <= 4000;
  return (
    <form
      className="document-comment-composer"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!ready || busy) return;
        if (await onSubmit(body, notify)) {
          setBody("");
          setNotify([]);
        }
      }}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          event.currentTarget.requestSubmit();
        }
        if (event.key === "Escape" && onCancel) {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <textarea
        ref={textarea}
        aria-label={label}
        placeholder={label}
        value={body}
        maxLength={4000}
        rows={3}
        disabled={busy}
        onChange={(event) => setBody(event.target.value)}
      />
      {allowMentions && people.length > 0 && (
        <details className="document-comment-notify">
          <summary>
            Notify{notify.length ? ` · ${notify.length}` : ""}
          </summary>
          <fieldset disabled={busy}>
            <legend className="sr-only">People to notify</legend>
            {people.map((person) => (
              <label key={person.id}>
                <input
                  type="checkbox"
                  checked={notify.includes(person.id)}
                  onChange={(event) =>
                    setNotify((old) =>
                      event.target.checked
                        ? [...old, person.id]
                        : old.filter((id) => id !== person.id),
                    )
                  }
                />
                {person.name}
              </label>
            ))}
            <p className="record-caption">
              Only people who can already read this document are listed.
              They see the mention on Home.
            </p>
          </fieldset>
        </details>
      )}
      <div className="document-comment-actions">
        <button className="primary" disabled={!ready || busy}>
          {submitLabel}
        </button>
        {onCancel && (
          <button
            className="quiet"
            type="button"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
        )}
      </div>
    </form>
  );
}

function CommentView({
  comment,
  mine,
  canWrite,
  busy,
  people,
  onEdit,
  onDelete,
}: {
  comment: Comment;
  mine: boolean;
  canWrite: boolean;
  busy: boolean;
  people: Person[];
  onEdit: (body: string) => Promise<boolean>;
  onDelete: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  if (comment.deletedAt)
    return (
      <div className="document-comment deleted">
        <p className="record-caption">Comment deleted</p>
      </div>
    );
  return (
    <div className="document-comment">
      <header>
        <Avatar name={comment.authorName} size={20} />
        <strong>{comment.authorName}</strong>
        <time dateTime={comment.createdAt}>{formatDateTime(comment.createdAt)}</time>
        {comment.editedAt && <span className="record-caption">edited</span>}
      </header>
      {editing ? (
        <Composer
          label="Edit comment"
          submitLabel="Save comment"
          people={people}
          allowMentions={false}
          busy={busy}
          initial={comment.body}
          onCancel={() => setEditing(false)}
          onSubmit={async (body) => {
            const saved = await onEdit(body);
            if (saved) setEditing(false);
            return saved;
          }}
        />
      ) : (
        <p className="document-comment-body">{comment.body}</p>
      )}
      {!editing && comment.mentions.length > 0 && (
        <p className="record-caption">
          Notified {comment.mentions.map((person) => person.name).join(", ")}
        </p>
      )}
      {mine && canWrite && !editing && (
        <div className="document-comment-actions is-inline">
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            Edit
          </button>
          <button
            className="quiet danger"
            type="button"
            disabled={busy}
            onClick={() => void onDelete()}
          >
            Delete
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Document and quote-anchored inline comment threads (ADRs 0051 & 0067).
 * Access follows the document's space; the server rechecks every read and write.
 */
export function CommentsPanel({
  documentId,
  actions,
  canWrite,
  confirm,
  focusRequest,
  resolveRequest,
  pendingAnchor,
  onClearPendingAnchor,
  activeThreadId,
  onSelectThread,
  orphanedThreadIds = [],
  onClose,
  onChanged,
}: {
  documentId: string;
  actions: ActionClient;
  canWrite: boolean;
  confirm: ConfirmAction;
  focusRequest: number;
  resolveRequest: number;
  pendingAnchor?: SelectionAnchor | null | undefined;
  onClearPendingAnchor?: (() => void) | undefined;
  activeThreadId?: string | null | undefined;
  onSelectThread?: ((id: string | null) => void) | undefined;
  orphanedThreadIds?: readonly string[] | undefined;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [filter, setFilter] = useState<Filter>("open");
  const [threads, setThreads] = useState<Thread[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [people, setPeople] = useState<Person[]>([]);
  const [me, setMe] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [active, setActive] = useState<string | null>(activeThreadId ?? null);
  const [replying, setReplying] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const composer = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const create = useRetryKey();

  useEffect(() => {
    if (activeThreadId === undefined) return;
    setActive(activeThreadId);
    if (activeThreadId && threads) {
      const targetEl = listRef.current?.querySelector(
        `[data-thread-id="${CSS.escape(activeThreadId)}"]`,
      );
      targetEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [activeThreadId, threads]);

  async function page(before?: string) {
    return DocumentCommentPage.parse(
      await actions.execute("documents.comment.list", {
        documentId,
        status: filter,
        limit: 25,
        ...(before ? { before } : {}),
      }),
    );
  }
  useEffect(() => {
    let cancelled = false;
    setError("");
    void page()
      .then((result) => {
        if (cancelled) return;
        setMe(result.viewerId);
        setThreads(result.threads);
        setCursor(result.nextCursor);
      })
      .catch((cause) => !cancelled && setError(errorText(cause)));
    return () => {
      cancelled = true;
    };
  }, [actions, documentId, filter, reload]);
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("documents.comment.mentionable", { id: documentId })
      .then((value) => {
        if (!cancelled) setPeople(DocumentMentionCandidates.parse(value));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions, documentId]);
  useEffect(() => {
    if (!focusRequest) return;
    if (!canWrite) {
      setStatus(
        "You can read comments here, but this space is read-only for you.",
      );
      return;
    }
    setFilter("open");
    requestAnimationFrame(() => composer.current?.focus());
  }, [focusRequest, canWrite]);
  const handledResolve = useRef(resolveRequest);
  useEffect(() => {
    if (handledResolve.current === resolveRequest) return;
    handledResolve.current = resolveRequest;
    const thread = threads?.find((t) => t.id === active);
    if (!thread) {
      setStatus("Select a thread, then press R to resolve or reopen it.");
      return;
    }
    void resolve(thread);
  }, [resolveRequest]);
  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setStatus("");
    try {
      await work();
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }
  const others = people.filter((person) => person.id !== me);
  const refresh = () => {
    setReload((n) => n + 1);
    onChanged();
  };
  async function resolve(thread: Thread) {
    if (!canWrite) {
      setStatus("This space is read-only for you.");
      return;
    }
    const resolved = thread.status === "open";
    await run(async () => {
      await actions.execute(
        "documents.thread.resolve",
        { id: thread.id, expectedVersion: thread.version, resolved },
        crypto.randomUUID(),
      );
      setStatus(resolved ? "Thread resolved." : "Thread reopened.");
      refresh();
    });
  }
  return (
    <aside className="document-comments" aria-label="Comments">
      <header className="document-comments-header">
        <h2>Comments</h2>
        <div
          className="segmented document-comments-filter"
          role="group"
          aria-label="Show threads"
        >
          {(["open", "resolved"] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={filter === value ? "active" : ""}
              aria-pressed={filter === value}
              onClick={() => {
                setActive(null);
                onSelectThread?.(null);
                setFilter(value);
              }}
            >
              {value === "open" ? "Open" : "Resolved"}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="icon-button document-comments-close"
          aria-label="Close comments"
          title="Close comments"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </header>
      <p className="sr-only" role="status">
        {status}
      </p>
      {status && (
        <p className="notice" aria-hidden="true">
          {status}
        </p>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {canWrite && filter === "open" && pendingAnchor && (
        <div className="document-comment-pending-anchor">
          <div className="document-comment-pending-head">
            <span>Commenting on selection</span>
            {onClearPendingAnchor && (
              <button
                type="button"
                className="quiet"
                onClick={onClearPendingAnchor}
              >
                Clear
              </button>
            )}
          </div>
          <blockquote className="document-comment-quote">
            {pendingAnchor.quote}
          </blockquote>
        </div>
      )}
      {canWrite && filter === "open" && (
        <Composer
          label="Add a comment"
          submitLabel="Comment"
          people={others}
          busy={busy}
          textarea={composer}
          onSubmit={async (body, mentionIds) => {
            const input = {
              documentId,
              body,
              mentionIds,
              ...(pendingAnchor
                ? {
                    anchorQuote: pendingAnchor.quote,
                    anchorPrefix: pendingAnchor.prefix,
                    anchorSuffix: pendingAnchor.suffix,
                  }
                : {}),
            };
            const ok = await run(async () => {
              await actions.execute(
                "documents.comment.create",
                input,
                create.key(input),
              );
              create.clear();
              onClearPendingAnchor?.();
              refresh();
            });
            return ok;
          }}
        />
      )}
      {!threads ? (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading comments…
        </p>
      ) : !threads.length ? (
        <p className="record-caption document-comments-empty">
          {filter === "open" ? "No open threads." : "No resolved threads."}
          {filter === "open" && canWrite && (
            <span className="keys-hint"> Press C to start one.</span>
          )}
        </p>
      ) : (
        <ol className="document-thread-list" ref={listRef}>
          {threads.map((thread) => {
            const isOrphaned =
              Boolean(thread.anchorQuote) &&
              orphanedThreadIds.includes(thread.id);
            return (
              <li key={thread.id}>
                <article
                  className="document-thread"
                  aria-label={`Thread started ${formatDateTime(thread.createdAt)}`}
                  data-thread-id={thread.id}
                  data-active={active === thread.id ? "true" : undefined}
                  onFocusCapture={() => {
                    setActive(thread.id);
                    onSelectThread?.(thread.id);
                  }}
                  onPointerDown={() => {
                    setActive(thread.id);
                    onSelectThread?.(thread.id);
                  }}
                >
                  {thread.anchorQuote && (
                    <div className="document-thread-anchor">
                      <blockquote className="document-comment-quote">
                        {thread.anchorQuote}
                      </blockquote>
                      {isOrphaned && (
                        <span className="badge warn document-comment-orphaned">
                          Original passage removed
                        </span>
                      )}
                    </div>
                  )}
                  {thread.comments.map((comment) => (
                    <CommentView
                      key={`${comment.id}:${comment.version}`}
                      comment={comment}
                      mine={comment.authorId === me}
                      canWrite={canWrite}
                      busy={busy}
                      people={others}
                      onEdit={(body) =>
                        run(async () => {
                          await actions.execute(
                            "documents.comment.edit",
                            {
                              id: comment.id,
                              expectedVersion: comment.version,
                              body,
                            },
                            crypto.randomUUID(),
                          );
                          refresh();
                        })
                      }
                      onDelete={async () => {
                        if (
                          !(await confirm({
                            title: "Delete comment",
                            message:
                              "Delete this comment? Replies stay in the thread and a placeholder remains.",
                            confirmLabel: "Delete comment",
                            tone: "danger",
                            cancelLabel: "Keep comment",
                          }))
                        )
                          return;
                        await run(async () => {
                          await actions.execute(
                            "documents.comment.delete",
                            {
                              id: comment.id,
                              expectedVersion: comment.version,
                            },
                            crypto.randomUUID(),
                          );
                          refresh();
                        });
                      }}
                    />
                  ))}
                  {thread.status === "resolved" && thread.resolvedAt && (
                    <p className="record-caption">
                      Resolved{" "}
                      <time dateTime={thread.resolvedAt}>{formatDateTime(thread.resolvedAt)}</time>
                    </p>
                  )}
                  {canWrite && (
                    <div className="document-thread-actions">
                      {replying === thread.id ? (
                        <Composer
                          label="Reply"
                          submitLabel="Reply"
                          people={others}
                          busy={busy}
                          onCancel={() => setReplying(null)}
                          onSubmit={async (body, mentionIds) => {
                            const input = {
                              documentId,
                              threadId: thread.id,
                              body,
                              mentionIds,
                            };
                            const ok = await run(async () => {
                              await actions.execute(
                                "documents.comment.create",
                                input,
                                create.key(input),
                              );
                              create.clear();
                              setReplying(null);
                              refresh();
                            });
                            return ok;
                          }}
                        />
                      ) : (
                        <>
                          <button
                            type="button"
                            className="quiet"
                            disabled={busy}
                            onClick={() => setReplying(thread.id)}
                          >
                            Reply
                          </button>
                          <button
                            type="button"
                            className="quiet"
                            disabled={busy}
                            title={
                              thread.status === "open"
                                ? "Resolve (R)"
                                : "Reopen (R)"
                            }
                            onClick={() => void resolve(thread)}
                          >
                            {thread.status === "open" ? "Resolve" : "Reopen"}
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </article>
              </li>
            );
          })}
        </ol>
      )}
      {cursor && (
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              const result = await page(cursor);
              setThreads((old) => [...(old ?? []), ...result.threads]);
              setCursor(result.nextCursor);
            })
          }
        >
          Load older threads
        </button>
      )}
    </aside>
  );
}
