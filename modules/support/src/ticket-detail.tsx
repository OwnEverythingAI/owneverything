import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { z } from "zod";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type RecordDraftGuard,
  type RecordNavigation,
} from "@owneverything/core/web";
import {
  TicketMergeResult,
  TicketNote,
  TicketRecord,
  TicketRelations,
} from "@owneverything/contracts";
import { Avatar, Owen } from "@owneverything/ui";
import {
  type Ticket,
  type Note,
  type Options,
  priorities,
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
import { duration, StatusLabel, useNow } from "./desk-web.tsx";
import { MergeDialog, TicketPicker } from "./merge-dialog.tsx";
import { CannedReplyPicker, missingText } from "./canned-replies-web.tsx";
import { LinkedTasks } from "./linked-tasks.tsx";

export function TicketDetail({
  ticket,
  actions,
  options,
  desk,
  canWrite,
  onSaved,
  onReload,
  draft,
  records,
  full,
}: {
  ticket: Ticket;
  actions: ActionClient | undefined;
  options: Options;
  desk: Desk;
  canWrite: boolean;
  onSaved: (t: Ticket) => void;
  onReload: () => void;
  draft?: RecordDraftGuard | undefined;
  records: RecordNavigation;
  /** On the ticket's own page, where its subject is the page title. */
  full: boolean;
}) {
  const [company, setCompany] = useState(ticket.companyId ?? "");
  const [project, setProject] = useState(ticket.projectId ?? "");
  const [queue, setQueue] = useState(ticket.queue);
  const [status, setStatus] = useState(ticket.status);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saveError, setSaveError] = useState("");
  const [saved, setSaved] = useState(false);
  // A save replaces the form, so focus returns to the button that was pressed.
  const save = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (saved) save.current?.focus();
  }, [saved]);
  const [noteError, setNoteError] = useState("");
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
    setSaveError("");
    setSaved(false);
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
      setSaved(true);
    } catch (e) {
      setSaveError(errorText(e));
    } finally {
      setSaving(false);
    }
  }
  async function addNote(e: FormEvent) {
    e.preventDefault();
    if (!actions || !canWrite) return;
    const input = { ticketId: ticket.id, body };
    setNoting(true);
    setNoteError("");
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
      setNoteError(errorText(e));
    } finally {
      setNoting(false);
    }
  }
  const disabled = !canWrite || saving || noting;
  const linkedProject = options.projects.find((entry) => entry.id === project);
  // The panel already has a title above the subject; the page does not.
  const [Title, Heading] = full
    ? (["h1", "h2"] as const)
    : (["h3", "h4"] as const);
  return (
    <article
      className={`support-detail${full ? "" : " support-in-panel"}`}
      aria-label="Ticket details"
    >
      <Title>{ticket.subject}</Title>
      <div className="support-detail-meta">
        <p className="record-caption">
          <span className="task-identifier">#{ticket.id.slice(0, 8)}</span> ·
          Opened{" "}
          <time dateTime={ticket.createdAt}>
            {formatDateTime(ticket.createdAt)}
          </time>{" "}
          · Updated{" "}
          <time dateTime={ticket.updatedAt}>
            {formatDateTime(ticket.updatedAt)}
          </time>
          {canWrite ? "" : " · Read-only"}
        </p>
        {!canWrite && (
          <button
            className="icon-button"
            aria-label="Reload ticket"
            title="Reload ticket"
            onClick={onReload}
          >
            <ArrowsClockwise size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="notice danger">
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
        className={`support-edit${canWrite ? "" : " support-read-only"}`}
        onChange={() => {
          setDirty(true);
          setSaved(false);
        }}
        onSubmit={(e) => void submit(e)}
      >
        <div className="property-list">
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
          {linkedProject && (
            <div className="property-row">
              <span aria-hidden="true" />
              <button
                type="button"
                className="quiet support-open-project"
                aria-label={`Open project: ${linkedProject.name}`}
                onClick={() =>
                  records.open({
                    module: "projects",
                    type: "project",
                    id: linkedProject.id,
                  })
                }
              >
                <ArrowSquareOut size={14} aria-hidden="true" />
                Open project
              </button>
            </div>
          )}
        </div>
        <fieldset className="record-fields">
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
          {canWrite ? (
            <label>
              Description
              <textarea
                aria-label="Description"
                name="description"
                rows={6}
                maxLength={10000}
                defaultValue={ticket.description}
                disabled={disabled}
              />
            </label>
          ) : (
            ticket.description && (
              <div>
                <p className="record-caption">Description</p>
                <p className="support-description">{ticket.description}</p>
              </div>
            )
          )}
        </fieldset>
        {canWrite && (
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={saving}
              onClick={onReload}
            >
              Reload ticket
            </button>
            <button ref={save} className="primary" disabled={disabled}>
              {saving ? "Saving…" : "Save ticket"}
            </button>
            {saved && (
              <p className="notice success" role="status">
                Ticket saved.
              </p>
            )}
            {/* Beside the button that raised it, not at the top of the ticket. */}
            {saveError && (
              <p className="notice danger" role="alert">
                {saveError}
              </p>
            )}
          </div>
        )}
      </form>
      <ServiceLevel
        ticket={ticket}
        actions={actions}
        canWrite={canWrite && !dirty}
        onSaved={onSaved}
        Heading={Heading}
      />
      {actions && (
        <Relations
          ticket={ticket}
          actions={actions}
          desk={desk}
          canWrite={canWrite}
          records={records}
          onMerge={() => setMerging(true)}
          Heading={Heading}
        />
      )}
      {actions && (
        <LinkedTasks
          ticket={ticket}
          actions={actions}
          options={options}
          records={records}
          Heading={Heading}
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
      <section className="support-section" aria-label="Internal notes">
        <div className="support-section-head">
          <Heading>Internal notes</Heading>
        </div>
        {notesLoading ? (
          <p role="status" className="module-status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading notes…
          </p>
        ) : (
          !notes.length && (
            <p className="module-empty">
              {canWrite
                ? "No notes yet. Keep decisions and next steps here."
                : "No notes yet."}
            </p>
          )
        )}
        {notes.length > 0 && (
          <ol className="support-notes">
            {[...notes]
              .sort(
                (a, b) =>
                  a.createdAt.localeCompare(b.createdAt) ||
                  a.id.localeCompare(b.id),
              )
              .map((note) => {
                const author = options.members.find(
                  (m) => m.id === note.author.id,
                )?.name;
                return (
                  <li key={note.id}>
                    <div className="support-note-meta">
                      <strong>
                        <Avatar name={author} size={18} />
                        {author ??
                          (note.author.kind === "user"
                            ? "Former member"
                            : "Automation")}
                      </strong>
                      <time dateTime={note.createdAt}>
                        {formatDateTime(note.createdAt)}
                      </time>
                    </div>
                    <p>{note.body}</p>
                  </li>
                );
              })}
          </ol>
        )}
        {canWrite && (
          <form onSubmit={(e) => void addNote(e)}>
            <fieldset className="record-fields">
              <label>
                Add internal note
                <textarea
                  aria-label="Add internal note"
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  required
                  rows={4}
                  maxLength={10000}
                  disabled={noting || saving}
                  placeholder="Context for the next person"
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
              {hint && <p className="record-caption">{hint}</p>}
            </fieldset>
            {/* Beside the button that raised it, not at the top of the panel. */}
            {noteError && (
              <p role="alert" className="notice danger">
                {noteError}
              </p>
            )}
            <div className="support-form-actions">
              <span className="record-caption">
                Internal only. Nothing is sent to the customer.
              </span>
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
  actions,
  canWrite,
  onSaved,
  Heading,
}: {
  ticket: Ticket;
  actions: ActionClient | undefined;
  canWrite: boolean;
  onSaved(ticket: Ticket): void;
  Heading: "h2" | "h4";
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
  const moment = (value: string) => (
    <time dateTime={value}>{formatDateTime(value)}</time>
  );
  /** One target: a badge for its state, then the time that explains it. */
  function row(
    label: string,
    done: string,
    due: string | null,
    met: string | null,
    breached: string | null,
  ) {
    let badge: { text: string; tone: string } | undefined;
    let detail: ReactNode;
    if (!due) {
      detail = "No target";
    } else if (met) {
      badge = breached
        ? { text: "Missed", tone: " danger" }
        : { text: "Met", tone: "" };
      detail = (
        <>
          {done} {moment(met)}
          {breached ? ", after it was due" : ""}
        </>
      );
    } else if (breached || new Date(due) <= now) {
      badge = { text: "Breached", tone: " danger" };
      detail = <>Due {moment(due)}</>;
    } else if (sla.pausedAt) {
      badge = { text: "Paused", tone: "" };
      detail = <>Since {moment(sla.pausedAt)}</>;
    } else if (stopped) {
      detail = `Stopped while ${categoryLabels[ticket.statusCategory].toLowerCase()}`;
    } else {
      const left = new Date(due).getTime() - now.getTime();
      badge = {
        text: `Due in ${duration(left)}`,
        tone: left <= 3_600_000 ? " warn" : "",
      };
      detail = moment(due);
    }
    return (
      <>
        <dt>{label}</dt>
        <dd className="support-sla-state">
          {badge && (
            <span className={`badge support-sla${badge.tone}`}>
              {badge.text}
            </span>
          )}
          <span>{detail}</span>
        </dd>
      </>
    );
  }
  return (
    <section className="support-section" aria-label="Service level">
      <div className="support-section-head">
        <Heading>Service level</Heading>
        <span className="badge">{categoryLabels[ticket.statusCategory]}</span>
      </div>
      {!sla.policy ? (
        <p className="record-caption">
          No SLA policy applies to this queue and priority.
        </p>
      ) : (
        <>
          <dl className="record-properties">
            {row(
              "First response",
              "Responded",
              sla.firstResponseDueAt,
              sla.firstRespondedAt,
              sla.firstResponseBreachedAt,
            )}
            {row(
              "Resolution",
              "Resolved",
              sla.resolutionDueAt,
              stopped ? sla.resolvedAt : null,
              sla.resolutionBreachedAt,
            )}
          </dl>
          <p className="record-caption">
            Business hours: {calendarSummary(sla.policy.calendar)}, no
            holidays. Pending time
            {sla.pausedMinutes
              ? ` (${sla.pausedMinutes} business min so far)`
              : ""}{" "}
            extends due times.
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
          <p className="record-caption">
            Records a reply sent or received elsewhere, such as in Inbox.
            Nothing is sent.
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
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
  records: RecordNavigation;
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
    <>
      <div className="notice" role="note">
        <span>
          Merged into ticket #{ticket.mergedIntoId!.slice(0, 8)}. Its status
          stays closed until it is unmerged.
        </span>
        <button
          className="quiet"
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
        {canWrite && actions && (
          <button
            className="quiet"
            disabled={busy}
            onClick={() => void unmerge()}
          >
            {busy ? "Unmerging…" : "Unmerge"}
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
    </>
  );
}

function Relations({
  ticket,
  actions,
  desk,
  canWrite,
  records,
  onMerge,
  Heading,
}: {
  ticket: Ticket;
  actions: ActionClient;
  desk: Desk;
  canWrite: boolean;
  records: RecordNavigation;
  onMerge(): void;
  Heading: "h2" | "h4";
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
  const item = (
    entry: z.infer<typeof TicketRelations>["related"][number],
    unlink: boolean,
  ) => (
    <li key={entry.id}>
      <button
        className="record-related-link"
        onClick={() =>
          records.open({ module: "support", type: "ticket", id: entry.id })
        }
      >
        <span>{entry.subject}</span>
        <small>
          <StatusLabel
            category={entry.statusCategory}
            name={statusName(desk, entry.queue, entry.status)}
          />
          <span className="task-identifier">#{entry.id.slice(0, 8)}</span>
        </small>
      </button>
      {unlink && (
        <button
          className="quiet"
          disabled={busy}
          aria-label={`Unlink ${entry.subject}`}
          onClick={() => void change("support.ticket.unrelate", entry.id)}
        >
          Unlink
        </button>
      )}
    </li>
  );
  return (
    <section className="task-relations" aria-label="Related tickets">
      <div className="support-section-head">
        <Heading>Related tickets</Heading>
        {canWrite && !ticket.mergedIntoId && (
          <div className="toolbar-actions">
            <button
              className="quiet"
              disabled={busy}
              onClick={() => setAdding((v) => !v)}
            >
              {adding ? "Cancel" : "Link ticket"}
            </button>
            <button className="quiet" disabled={busy} onClick={onMerge}>
              Merge…
            </button>
          </div>
        )}
      </div>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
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
        <p className="module-empty">No related or merged tickets.</p>
      )}
      {data && data.related.length > 0 && (
        <ul>{data.related.map((entry) => item(entry, canWrite))}</ul>
      )}
      {data && data.merged.length > 0 && (
        <>
          <p className="record-caption">Merged into this ticket</p>
          <ul>{data.merged.map((entry) => item(entry, false))}</ul>
        </>
      )}
    </section>
  );
}
