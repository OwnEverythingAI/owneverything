import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import {
  CannedReplyRecord,
  RenderedCannedReply,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { errorText, retryKey } from "./web-data.ts";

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
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

/** The workspace's canned replies: everyone can use them; only authors edit theirs. */
export function CannedReplies({ actions }: { actions: ActionClient | undefined }) {
  const [rows, setRows] = useState<Reply[]>([]);
  const [loading, setLoading] = useState(Boolean(actions));
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<Reply | "new" | null>(null);
  const [revision, setRevision] = useState(0);
  const canWrite = Boolean(actions?.permissions.includes("support:write"));
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    setLoading(true);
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
  if (!actions)
    return (
      <section className="support-replies" aria-label="Canned replies">
        <p className="support-demo">
          Demo preview · Canned replies are saved per workspace. Sign in to a
          configured workspace to write them.
        </p>
      </section>
    );
  return (
    <section className="support-replies" aria-label="Canned replies">
      <div className="support-section-heading">
        <div>
          <h2>Canned replies</h2>
          <p>
            Shared wording for common answers. Placeholders{" "}
            <code>{"{{customer}}"}</code>, <code>{"{{ticket}}"}</code> and{" "}
            <code>{"{{agent}}"}</code> are filled when you insert one into a
            note or an Inbox reply draft. Only the author can edit a reply.
          </p>
        </div>
        {canWrite && editing === null && (
          <button className="primary" onClick={() => setEditing("new")}>
            New canned reply
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="action-error">
          {error}
        </p>
      )}
      {editing !== null && (
        <CannedReplyForm
          actions={actions}
          reply={editing === "new" ? null : editing}
          onDone={(saved) => {
            setEditing(null);
            if (saved) setRevision((value) => value + 1);
          }}
        />
      )}
      {loading ? (
        <p role="status">Loading canned replies…</p>
      ) : !rows.length ? (
        <p className="support-note-hint">
          No canned replies yet. Save the answers you write most often.
        </p>
      ) : (
        <ul className="support-reply-list">
          {rows.map((reply) => (
            <li key={reply.id} className={reply.archived ? "archived" : ""}>
              <div>
                <strong>{reply.title}</strong>
                {reply.archived && <span className="support-chip">Archived</span>}
                <small>
                  v{reply.version} · updated {reply.updatedAt.slice(0, 10)}
                  {reply.editable ? " · yours" : ""}
                </small>
              </div>
              <p>{reply.body}</p>
              {reply.editable && editing === null && (
                <button onClick={() => setEditing(reply)}>
                  Edit {reply.title}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function CannedReplyForm({
  actions,
  reply,
  onDone,
}: {
  actions: ActionClient;
  reply: Reply | null;
  onDone(saved: boolean): void;
}) {
  const [title, setTitle] = useState(reply?.title ?? "");
  const [body, setBody] = useState(reply?.body ?? "");
  const [archived, setArchived] = useState(reply?.archived ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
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
      onDone(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="support-reply-form" onSubmit={(e) => void submit(e)}>
      <label>
        Title
        <input
          aria-label="Canned reply title"
          value={title}
          required
          maxLength={120}
          disabled={busy}
          onChange={(event) => setTitle(event.target.value)}
        />
      </label>
      <label>
        Text
        <textarea
          aria-label="Canned reply text"
          value={body}
          required
          maxLength={10000}
          disabled={busy}
          placeholder="Hi {{customer}}, thanks for getting in touch about {{ticket}}…"
          onChange={(event) => setBody(event.target.value)}
        />
      </label>
      {reply && (
        <label className="support-inline-check">
          <input
            type="checkbox"
            checked={archived}
            disabled={busy}
            onChange={(event) => setArchived(event.target.checked)}
          />
          Archived (hidden from the shared picker)
        </label>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button className="quiet" type="button" disabled={busy} onClick={() => onDone(false)}>
          Cancel
        </button>
        <button className="primary" disabled={busy || !title.trim() || !body.trim()}>
          {busy ? "Saving…" : reply ? "Save canned reply" : "Create canned reply"}
        </button>
      </div>
    </form>
  );
}
