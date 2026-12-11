import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { z } from "zod";
import { ChatText } from "@phosphor-icons/react/ChatText";
import { Plus } from "@phosphor-icons/react/Plus";
import {
  CannedReplyRecord,
  RenderedCannedReply,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { AskAi, Owen } from "@owneverything/ui";
import { cannedReplyExamples, writeCannedRepliesPrompt } from "./ask-ai.ts";
import { retryKey } from "./web-data.ts";

type Reply = z.infer<typeof CannedReplyRecord>;

export async function loadCannedReplies(
  actions: ActionClient,
  includeArchived = false,
) {
  const rows: Reply[] = [];
  let after: string | undefined;
  do {
    const page = z.array(CannedReplyRecord).parse(
      await actions.execute("support.cannedReply.list", {
        limit: 100,
        includeArchived,
        ...(after ? { after } : {}),
      }),
    );
    rows.push(...page);
    after = page.length === 100 ? page.at(-1)?.id : undefined;
  } while (after);
  return rows;
}

const placeholderNames = {
  customer: "the company name",
  ticket: "the ticket subject",
  agent: "your name",
} as const;
export function missingText(missing: readonly string[]) {
  return missing.length
    ? `Fill in ${missing
        .map(
          (name) =>
            `{{${name}}} (${placeholderNames[name as keyof typeof placeholderNames]})`,
        )
        .join(", ")} before using this text.`
    : "";
}

/** Choose a canned reply and receive its rendered text. Sends nothing. */
export function CannedReplyPicker({
  actions,
  ticketId,
  disabled,
  insertLabel,
  onInsert,
}: {
  actions: ActionClient;
  ticketId: string | null;
  disabled?: boolean;
  insertLabel: string;
  onInsert(body: string, missing: readonly string[]): void | Promise<void>;
}) {
  const [replies, setReplies] = useState<Reply[]>([]);
  const [chosen, setChosen] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    void loadCannedReplies(actions)
      .then((rows) => {
        if (!cancelled) setReplies(rows);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  async function insert() {
    if (!chosen) return;
    setBusy(true);
    setError("");
    try {
      const rendered = RenderedCannedReply.parse(
        await actions.execute("support.cannedReply.render", {
          id: chosen,
          ticketId,
        }),
      );
      await onInsert(rendered.body, rendered.missing);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  if (!replies.length && !error) return null;
  return (
    <div className="support-canned-picker">
      <select
        aria-label="Canned reply"
        value={chosen}
        disabled={disabled || busy}
        onChange={(event) => setChosen(event.target.value)}
      >
        <option value="">Canned reply…</option>
        {replies.map((reply) => (
          <option key={reply.id} value={reply.id}>
            {reply.title}
          </option>
        ))}
      </select>
      <button
        type="button"
        disabled={disabled || busy || !chosen}
        onClick={() => void insert()}
      >
        {busy ? "Inserting…" : insertLabel}
      </button>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** The workspace's canned replies: everyone can use them; only authors edit theirs. */
export function CannedReplies({
  actions,
  Dialog = "dialog",
  notices,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
  /** Page-level messages, shown under the view header. */
  notices: ReactNode;
}) {
  const [rows, setRows] = useState<Reply[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Reply | "new" | null>(null);
  const [revision, setRevision] = useState(0);
  const canWrite = actions.permissions.includes("support:write");
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void loadCannedReplies(actions, true)
      .then((result) => {
        if (!cancelled) setRows(result);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="support-title">Canned replies</h1>
          {!loading && !error && <span className="count">{rows.length}</span>}
        </div>
        {canWrite && (
          <div className="toolbar-actions">
            <button className="primary" onClick={() => setEditing("new")}>
              <Plus size={14} weight="bold" aria-hidden="true" />
              New canned reply
            </button>
          </div>
        )}
      </header>
      <p className="view-description">
        Shared wording for notes and reply drafts.
      </p>
      {notices}
      <div className="view-body reading narrow">
        {error && (
          <p role="alert" className="notice danger">
            <span>{error}</span>
            <button
              className="quiet"
              onClick={() => setRevision((value) => value + 1)}
            >
              Retry
            </button>
          </p>
        )}
        {loading ? (
          <p role="status" className="module-status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading canned replies…
          </p>
        ) : error && !rows.length ? null : !rows.length ? (
          <>
            <div className="empty-state">
              <ChatText size={20} aria-hidden="true" />
              <h2>No canned replies yet</h2>
              <p>
                Save the answers you write most often, then insert them into a
                ticket note.
              </p>
              {canWrite && (
                <button onClick={() => setEditing("new")}>
                  Write the first reply
                </button>
              )}
            </div>
            {canWrite && (
              <AskAi
                title="Ask your AI to write them"
                description="Name the questions your desk answers most, or paste an FAQ. Your AI drafts a reply for each and saves it, and they appear here."
                label="Which replies do you need?"
                placeholder="Describe them in your own words"
                examples={cannedReplyExamples}
                prompt={writeCannedRepliesPrompt.render}
                copiedHint="Copied. Paste it into your AI client. Saved replies appear here."
              />
            )}
          </>
        ) : (
          <ul className="support-reply-list">
            {rows.map((reply) => (
              <li key={reply.id}>
                <div className="support-reply-head">
                  <h2>{reply.title}</h2>
                  {reply.archived && <span className="badge">Archived</span>}
                  {reply.editable && (
                    <button
                      className="quiet"
                      aria-label={`Edit ${reply.title}`}
                      onClick={() => setEditing(reply)}
                    >
                      Edit
                    </button>
                  )}
                </div>
                <p className="record-caption">
                  Version {reply.version} · Updated{" "}
                  <time dateTime={reply.updatedAt}>
                    {formatDateTime(reply.updatedAt)}
                  </time>
                  {reply.editable ? " · Yours" : ""}
                </p>
                <p className="support-reply-body">{reply.body}</p>
              </li>
            ))}
          </ul>
        )}
      </div>
      {editing !== null && (
        <CannedReplyForm
          actions={actions}
          reply={editing === "new" ? null : editing}
          Dialog={Dialog}
          onDone={(saved) => {
            setEditing(null);
            if (saved) setRevision((value) => value + 1);
          }}
        />
      )}
    </>
  );
}

function CannedReplyForm({
  actions,
  reply,
  Dialog = "dialog",
  onDone,
}: {
  actions: ActionClient;
  reply: Reply | null;
  Dialog: ModulePageProps["Dialog"];
  onDone(saved: boolean): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const first = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(reply?.title ?? "");
  const [body, setBody] = useState(reply?.body ?? "");
  const [archived, setArchived] = useState(reply?.archived ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    dialog.current?.showModal();
    // Opening focuses the panel's first control; start on the title instead.
    first.current?.focus();
  }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const input = reply
      ? { id: reply.id, expectedVersion: reply.version, title, body, archived }
      : { title, body };
    setBusy(true);
    setError("");
    try {
      CannedReplyRecord.parse(
        await actions.execute(
          reply ? "support.cannedReply.update" : "support.cannedReply.create",
          input,
          retryKey(pending, input),
        ),
      );
      dialog.current?.close();
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      ref={dialog}
      className="record-dialog"
      aria-labelledby="support-reply-title"
      aria-busy={busy}
      onCancel={(event) => {
        if (busy) event.preventDefault();
      }}
      onClose={() => onDone(false)}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="support-reply-title">
          {reply ? "Edit canned reply" : "New canned reply"}
        </h2>
        {!reply && (
          <AskAi
            compact
            title="Ask your AI to write it"
            label="Describe the reply"
            placeholder={cannedReplyExamples[0]}
            prompt={writeCannedRepliesPrompt.render}
            copiedHint="Copied. Paste it into your AI client. Saved replies appear in the list."
          />
        )}
        <fieldset className="record-fields" disabled={busy}>
          <label>
            Title
            <input
              ref={first}
              aria-label="Canned reply title"
              value={title}
              required
              maxLength={120}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label>
            Text
            <textarea
              aria-label="Canned reply text"
              value={body}
              required
              rows={8}
              maxLength={10000}
              placeholder="Hi {{customer}}, thanks for getting in touch about {{ticket}}…"
              onChange={(event) => setBody(event.target.value)}
            />
            <small>
              {"{{customer}}"}, {"{{ticket}}"} and {"{{agent}}"} are filled in
              when the reply is inserted.
            </small>
          </label>
          {reply && (
            <label className="checkbox-label">
              <input
                type="checkbox"
                checked={archived}
                onChange={(event) => setArchived(event.target.checked)}
              />
              Archived and hidden from the picker
            </label>
          )}
        </fieldset>
        {error && (
          <p role="alert" className="notice danger">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button
            className="quiet"
            type="button"
            disabled={busy}
            onClick={() => dialog.current?.close()}
          >
            Cancel
          </button>
          <button className="primary" disabled={busy || !title.trim() || !body.trim()}>
            {busy ? "Saving…" : reply ? "Save canned reply" : "Create canned reply"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
