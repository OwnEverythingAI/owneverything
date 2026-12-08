import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import type {
  ActionClient,
  RecordDraftGuard,
  RecordNavigation,
} from "@owneverything/core/web";
import {
  TicketMergeResult,
  TicketNote,
  TicketRecord,
  TicketRelations,
} from "@owneverything/contracts";
import {
  type Ticket,
  type Note,
  type Options,
  priorities,
  errorText,
  stamp,
  retryKey,
} from "./web-data.ts";
import { LinkFields } from "./link-fields.tsx";
import {
  calendarSummary,
  categoryLabels,
  statusName,
  workflowFor,
  type Desk,
} from "./desk-model.ts";
import { duration, useNow } from "./desk-web.tsx";
import { MergeDialog, TicketPicker } from "./merge-dialog.tsx";
import { CannedReplyPicker, missingText } from "./canned-replies-web.tsx";

export function TicketDetail({
  ticket,
  actions,
  options,
  desk,
  canWrite,
  onSaved,
  onBack,
  draft,
  records,
}: {
  ticket: Ticket;
  actions: ActionClient | undefined;
  options: Options;
  desk: Desk;
  canWrite: boolean;
  onSaved: (t: Ticket) => void;
  onBack: () => void;
  draft?: RecordDraftGuard | undefined;
  records?: RecordNavigation | undefined;
}) {
  const [company, setCompany] = useState(ticket.companyId ?? "");
  const [project, setProject] = useState(ticket.projectId ?? "");
  const [queue, setQueue] = useState(ticket.queue);
  const [status, setStatus] = useState(ticket.status);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notes, setNotes] = useState<Note[]>([]);
  const [notesLoading, setNotesLoading] = useState(Boolean(actions));
  const [notesRevision, setNotesRevision] = useState(0);
  const [body, setBody] = useState("");
  const [hint, setHint] = useState("");
  const [noting, setNoting] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [merging, setMerging] = useState(false);
  useEffect(() => {
    draft?.report({
      dirty: dirty || body.length > 0,
      pending: saving || noting,
    });
  }, [draft, dirty, body, saving, noting]);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const notePending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    if (!actions) return;
    let cancelled = false;
    async function load() {
      const result: Note[] = [];
      let after: string | undefined;
      do {
        const page = z.array(TicketNote).parse(
          await actions!.execute("support.note.list", {
            ticketId: ticket.id,
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        result.push(...page);
        after = page.length === 100 ? page.at(-1)?.id : undefined;
      } while (after && !cancelled);
      if (!cancelled) setNotes(result);
    }
    void load()
      .catch((e) => {
        if (!cancelled) setError(errorText(e));
      })
      .finally(() => {
        if (!cancelled) setNotesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, ticket.id, notesRevision]);
  useEffect(() => {
    setCompany(ticket.companyId ?? "");
    setProject(ticket.projectId ?? "");
    setQueue(ticket.queue);
    setStatus(ticket.status);
  }, [ticket.companyId, ticket.projectId, ticket.version]);
  const workflow = workflowFor(desk, queue.trim());
  const statusChoices = workflow.statuses.some((s) => s.key === status)
    ? workflow.statuses
    : [
        ...workflow.statuses,
        {
          key: status,
          name: `${statusName(desk, ticket.queue, status)} (not in this queue)`,
          category: ticket.statusCategory,
        },
      ];
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!actions || !canWrite) return;
    const data = new FormData(e.currentTarget);
    const input = {
      id: ticket.id,
      expectedVersion: ticket.version,
      subject: data.get("subject"),
      description: data.get("description"),
      status,
      priority: data.get("priority"),
      queue,
      assigneeId: data.get("assigneeId") || null,
      companyId: company || null,
      projectId: project || null,
    };
    setSaving(true);
    setError("");
    try {
      onSaved(
        TicketRecord.parse(
          await actions.execute(
            "support.ticket.update",
            input,
            retryKey(pending, input),
          ),
        ),
      );
      setDirty(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  async function addNote(e: FormEvent) {
    e.preventDefault();
    if (!actions || !canWrite) return;
    const input = { ticketId: ticket.id, body };
    setNoting(true);
    setError("");
    try {
      const note = TicketNote.parse(
        await actions.execute(
          "support.note.create",
          input,
          retryKey(notePending, input),
        ),
      );
      setNotes((old) => [...old.filter((n) => n.id !== note.id), note]);
      setBody("");
      setHint("");
      notePending.current = null;
    } catch (e) {
      setError(errorText(e));
    } finally {
      setNoting(false);
    }
  }
  const disabled = !canWrite || saving || noting;
  return (
    <article className="support-detail" aria-label="Ticket details">
      <div className="support-detail-top">
        <button className="support-back" onClick={onBack}>
          <ArrowLeft size={14} /> Inbox
        </button>
        <span>Opened {stamp(ticket.createdAt)}</span>
        <span className="support-ticket-id">#{ticket.id.slice(0, 8)}</span>
      </div>
      <h2>{ticket.subject}</h2>
      {error && (
        <p role="alert" className="action-error">
          {error}
        </p>
      )}
      {ticket.mergedIntoId && (
        <MergedBanner
          ticket={ticket}
          actions={actions}
          canWrite={canWrite}
          records={records}
          onSaved={(saved) => {
            onSaved(saved);
            setNotesRevision((value) => value + 1);
          }}
        />
      )}
      <form
        key={ticket.version}
        className="support-edit"
        onChange={() => setDirty(true)}
        onSubmit={(e) => void submit(e)}
      >
        <div className="support-properties">
          <label>
            Status
            <select
              aria-label="Status"
              name="status"
              value={status}
              onChange={(event) => setStatus(event.target.value)}
              disabled={disabled || Boolean(ticket.mergedIntoId)}
            >
              {statusChoices.map((entry) => (
                <option key={entry.key} value={entry.key}>
                  {entry.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Priority
            <select
              aria-label="Priority"
              name="priority"
              defaultValue={ticket.priority}
              disabled={disabled}
            >
              {Object.entries(priorities).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Assignee
            <select
              aria-label="Assignee"
              name="assigneeId"
              defaultValue={ticket.assigneeId ?? ""}
              disabled={disabled}
            >
              <option value="">Unassigned</option>
              {options.members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
              {ticket.assigneeId &&
                !options.members.some((m) => m.id === ticket.assigneeId) && (
                  <option value={ticket.assigneeId}>
                    {actions?.permissions.includes("member:read")
                      ? "Former member"
                      : "Assigned member"}
                  </option>
                )}
            </select>
          </label>
          <label>
            Queue
            <input
              aria-label="Queue"
              name="queue"
              value={queue}
              onChange={(event) => setQueue(event.target.value)}
              required
              maxLength={80}
              disabled={disabled}
            />
          </label>
          <LinkFields
            options={options}
            companyId={company}
            projectId={project}
            onChange={(c, p) => {
              setCompany(c);
              setProject(p);
            }}
            disabled={disabled}
          />
        </div>
        <label>
          Subject
          <input
            aria-label="Subject"
            name="subject"
            required
            maxLength={200}
            defaultValue={ticket.subject}
            disabled={disabled}
          />
        </label>
        <label>
          Description
          <textarea
            aria-label="Description"
            name="description"
            maxLength={10000}
            defaultValue={ticket.description}
            disabled={disabled}
          />
        </label>
        <div className="support-save">
          <span>Updated {stamp(ticket.updatedAt)}</span>
          {canWrite && (
            <button className="primary" disabled={disabled}>
              {saving ? "Saving…" : "Save changes"}
            </button>
          )}
        </div>
      </form>
      <ServiceLevel
        ticket={ticket}
        desk={desk}
        actions={actions}
        canWrite={canWrite && !dirty}
        onSaved={onSaved}
      />
      {actions && (
        <Relations
          ticket={ticket}
          actions={actions}
          desk={desk}
          canWrite={canWrite}
          records={records}
          onMerge={() => setMerging(true)}
        />
      )}
      {merging && actions && (
        <MergeDialog
          actions={actions}
          desk={desk}
          source={ticket}
          onClose={() => setMerging(false)}
          onMerged={(result) => {
            setMerging(false);
            onSaved(result.source);
            setNotesRevision((value) => value + 1);
          }}
        />
      )}
      <section className="support-notes" aria-label="Internal notes">
        <div className="section-heading">
          <h3>Internal notes</h3>
          <span>Only your workspace</span>
        </div>
        {notesLoading ? (
          <p>Loading notes…</p>
        ) : (
          !notes.length && (
            <p className="support-note-hint">
              Keep decisions and next steps close to the work.
            </p>
          )
        )}
        {[...notes]
          .sort(
            (a, b) =>
              a.createdAt.localeCompare(b.createdAt) ||
              a.id.localeCompare(b.id),
          )
          .map((note) => (
            <div className="support-note" key={note.id}>
              <div className="support-note-meta">
                <strong>
                  {options.members.find((m) => m.id === note.author.id)?.name ??
                    (note.author.kind === "user"
                      ? "Former member"
                      : "Automation")}
                </strong>
                <time>{stamp(note.createdAt)}</time>
              </div>
              <p>{note.body}</p>
            </div>
          ))}
        {canWrite && (
          <form onSubmit={(e) => void addNote(e)}>
            <label className="support-note-label">
              Add internal note
              <textarea
                aria-label="Add internal note"
                value={body}
                onChange={(e) => setBody(e.target.value)}
                required
                maxLength={10000}
                disabled={noting || saving}
                placeholder="Leave a little context for the next person…"
              />
            </label>
            {actions && (
              <CannedReplyPicker
                actions={actions}
                ticketId={ticket.id}
                disabled={noting || saving}
                insertLabel="Insert into note"
                onInsert={(text, missing) => {
                  setBody((old) => (old ? `${old}\n\n${text}` : text));
                  setHint(missingText(missing));
                }}
              />
            )}
            {hint && <p className="support-note-hint">{hint}</p>}
            {actions?.permissions.includes("inbox:read") && (
              <p className="support-note-hint">
                To draft an email, open the linked Inbox conversation; canned
                replies can be saved there as a reply draft for review.
              </p>
            )}
            <div className="support-note-actions">
              <span>Internal only · nothing is sent to the customer</span>
              <button
                disabled={noting || saving || notesLoading || !body.trim()}
              >
                {noting ? "Adding…" : "Add note"}
              </button>
            </div>
          </form>
        )}
      </section>
    </article>
  );
}

function ServiceLevel({
  ticket,
  desk,
  actions,
  canWrite,
  onSaved,
}: {
  ticket: Ticket;
  desk: Desk;
  actions: ActionClient | undefined;
  canWrite: boolean;
  onSaved(ticket: Ticket): void;
}) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const { sla } = ticket;
  async function record(direction: "agent" | "customer") {
    if (!actions) return;
    const input = { id: ticket.id, expectedVersion: ticket.version, direction };
    setBusy(true);
    setError("");
    try {
      onSaved(
        TicketRecord.parse(
          await actions.execute(
            "support.ticket.recordReply",
            input,
            retryKey(pending, input),
          ),
        ),
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const stopped =
    ticket.statusCategory === "resolved" || ticket.statusCategory === "closed";
  function row(
    label: string,
    due: string | null,
    met: string | null,
    breached: string | null,
  ) {
    let state: string;
    let tone = "on_track";
    if (!due) {
      state = "No target";
      tone = "none";
    } else if (met) {
      state = `Met ${stamp(met)}`;
      tone = breached ? "missed" : "met";
      if (breached) state += " · after breach";
    } else if (breached || new Date(due) <= now) {
      state = `Breached · due ${stamp(due)}`;
      tone = "breached";
    } else if (sla.pausedAt) {
      state = `Paused since ${stamp(sla.pausedAt)}`;
      tone = "paused";
    } else if (stopped) {
      state = "Stopped while resolved";
      tone = "none";
    } else {
      const left = new Date(due).getTime() - now.getTime();
      state = `Due in ${duration(left)} · ${stamp(due)}`;
      tone = left <= 3_600_000 ? "due_soon" : "on_track";
    }
    return (
      <div className="support-sla-row">
        <dt>{label}</dt>
        <dd>
          <span className={`support-sla ${tone}`}>{state}</span>
        </dd>
      </div>
    );
  }
  return (
    <section className="support-service" aria-label="Service level">
      <div className="section-heading">
        <h3>Service level</h3>
        <span>{categoryLabels[ticket.statusCategory]}</span>
      </div>
      {!sla.policy ? (
        <p className="support-note-hint">
          No SLA policy applies to this queue and priority.
        </p>
      ) : (
        <>
          <dl className="support-sla-list">
            {row(
              "First response",
              sla.firstResponseDueAt,
              sla.firstRespondedAt,
              sla.firstResponseBreachedAt,
            )}
            {row(
              "Resolution",
              sla.resolutionDueAt,
              stopped ? sla.resolvedAt : null,
              sla.resolutionBreachedAt,
            )}
          </dl>
          <p className="support-sla-basis">
            Business hours: {calendarSummary(sla.policy.calendar)} · no
            holidays. Pending time{sla.pausedMinutes ? ` (${sla.pausedMinutes} business min so far)` : ""} extends due times.
          </p>
        </>
      )}
      {canWrite && actions && !ticket.mergedIntoId && (
        <div className="support-reply-record">
          {!sla.firstRespondedAt && (
            <button disabled={busy} onClick={() => void record("agent")}>
              Record first response
            </button>
          )}
          <button disabled={busy} onClick={() => void record("customer")}>
            Record customer reply
          </button>
          <small>
            Records a reply sent or received elsewhere, such as in Inbox.
            Nothing is sent.
          </small>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

function MergedBanner({
  ticket,
  actions,
  canWrite,
  records,
  onSaved,
}: {
  ticket: Ticket;
  actions: ActionClient | undefined;
  canWrite: boolean;
  records?: RecordNavigation | undefined;
  onSaved(ticket: Ticket): void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  async function unmerge() {
    if (!actions) return;
    const input = { id: ticket.id, expectedVersion: ticket.version };
    setBusy(true);
    setError("");
    try {
      onSaved(
        TicketMergeResult.parse(
          await actions.execute(
            "support.ticket.unmerge",
            input,
            retryKey(pending, input),
          ),
        ).source,
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="support-merged-banner" role="note">
      <span>
        Merged into ticket #{ticket.mergedIntoId!.slice(0, 8)}. Its status stays
        closed until it is unmerged.
      </span>
      {records && (
        <button
          onClick={() =>
            records.open({
              module: "support",
              type: "ticket",
              id: ticket.mergedIntoId!,
            })
          }
        >
          Open kept ticket
        </button>
      )}
      {canWrite && actions && (
        <button disabled={busy} onClick={() => void unmerge()}>
          {busy ? "Unmerging…" : "Unmerge"}
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}

function Relations({
  ticket,
  actions,
  desk,
  canWrite,
  records,
  onMerge,
}: {
  ticket: Ticket;
  actions: ActionClient;
  desk: Desk;
  canWrite: boolean;
  records?: RecordNavigation | undefined;
  onMerge(): void;
}) {
  const [data, setData] = useState<z.infer<typeof TicketRelations> | null>(
    null,
  );
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("support.ticket.relations", { id: ticket.id })
      .then((result) => {
        if (!cancelled) setData(TicketRelations.parse(result));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, ticket.id, ticket.version]);
  async function change(action: string, relatedId: string) {
    setBusy(true);
    setError("");
    try {
      setData(
        TicketRelations.parse(
          await actions.execute(
            action,
            { id: ticket.id, relatedId },
            crypto.randomUUID(),
          ),
        ),
      );
      setAdding(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const open = (id: string) =>
    records?.open({ module: "support", type: "ticket", id });
  const item = (entry: { id: string; subject: string; queue: string; status: string }) => (
    <span className="support-relation-label">
      {records ? (
        <button className="record-link" onClick={() => open(entry.id)}>
          {entry.subject}
        </button>
      ) : (
        <strong>{entry.subject}</strong>
      )}
      <small>
        #{entry.id.slice(0, 8)} · {statusName(desk, entry.queue, entry.status)}
      </small>
    </span>
  );
  return (
    <section className="support-relations" aria-label="Related tickets">
      <div className="section-heading">
        <h3>Related tickets</h3>
        {canWrite && !ticket.mergedIntoId && (
          <span className="support-relation-actions">
            <button disabled={busy} onClick={() => setAdding((v) => !v)}>
              {adding ? "Cancel" : "Link related ticket"}
            </button>
            <button disabled={busy} onClick={onMerge}>
              Merge into another ticket…
            </button>
          </span>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      {adding && (
        <TicketPicker
          actions={actions}
          desk={desk}
          exclude={[ticket.id, ...(data?.related.map((r) => r.id) ?? [])]}
          selected={null}
          onSelect={(row) => void change("support.ticket.relate", row.id)}
          label="Find a related ticket"
        />
      )}
      {data && !data.related.length && !data.merged.length && !adding && (
        <p className="support-note-hint">No related or merged tickets.</p>
      )}
      {data && data.merged.length > 0 && (
        <>
          <h4>Merged into this ticket</h4>
          <ul className="support-relation-list">
            {data.merged.map((entry) => (
              <li key={entry.id}>{item(entry)}</li>
            ))}
          </ul>
        </>
      )}
      {data && data.related.length > 0 && (
        <ul className="support-relation-list">
          {data.related.map((entry) => (
            <li key={entry.id}>
              {item(entry)}
              {canWrite && (
                <button
                  disabled={busy}
                  aria-label={`Unlink ${entry.subject}`}
                  onClick={() => void change("support.ticket.unrelate", entry.id)}
                >
                  Unlink
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
