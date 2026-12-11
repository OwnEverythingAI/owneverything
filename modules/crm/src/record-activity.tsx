import { useEffect, useMemo, useRef, useState } from "react";
import type { z } from "zod";
import {
  ActivityRecord,
  ActivityRevision,
  TimelinePage,
  type ActivityContent,
  type RecordReference,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  formatDay,
  type ActionClient,
  type RecordPageProps,
  type WebRecordTimelineContribution,
  type WebRecordTimelineItem,
} from "@owneverything/core/web";
import { LookupSelect } from "./lookup-select.tsx";
import { Markdown } from "./markdown.tsx";
import { useMembers } from "./use-members.ts";
import { sentenceCase } from "./web-data.ts";
import { Owen } from "@owneverything/ui";

type Entry = z.infer<typeof TimelinePage>["entries"][number];
type Activity = z.infer<typeof ActivityRecord>;
type Subject = { type: "company" | "contact" | "deal"; id: string };
type UnifiedTimelineRow =
  | { kind: "crm"; sortAt: string; key: string; entry: Entry }
  | {
      kind: "external";
      sortAt: string;
      key: string;
      sourceTitle: string;
      item: WebRecordTimelineItem;
    };
type Kind = ActivityContent["kind"];
const kindLabel: Record<Kind, string> = {
  note: "Note",
  call: "Call",
  meeting: "Meeting",
  reminder: "Next step",
};
const moduleLabel: Record<string, string> = {
  "support/ticket": "ticket",
  "projects/task": "task",
  "projects/project": "project",
  "documents/document": "document",
  "inbox/thread": "email conversation",
};
const localDateTime = (date = new Date()) =>
  new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const localDate = () => localDateTime().slice(0, 10);

/** Retry keys survive an uncertain submission of the same input. */
function useRetryKey() {
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  return {
    key(input: unknown) {
      const fingerprint = JSON.stringify(input);
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: crypto.randomUUID() };
      return pending.current.key;
    },
    clear() {
      pending.current = null;
    },
  };
}

export function RecordActivity({
  actions,
  subject,
  reference,
  timelineContributions = [],
  records,
  revision,
  onChanged,
  initialComposerKind,
}: {
  actions: ActionClient;
  subject: Subject | null;
  reference?: RecordReference;
  timelineContributions?: readonly WebRecordTimelineContribution[];
  records: RecordPageProps["records"];
  revision: number;
  onChanged(): void;
  initialComposerKind?: Kind;
}) {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [externalItems, setExternalItems] = useState<
    Array<{ sourceTitle: string; item: WebRecordTimelineItem }>
  >([]);
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [cursor, setCursor] = useState<z.infer<typeof TimelinePage>["nextCursor"]>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const epoch = useRef(0);
  const writeSubject = subject
    ? { company: "customer:write", contact: "person:write", deal: "deal:write" }[subject.type]
    : null;
  const canWrite = Boolean(
    subject &&
      writeSubject &&
      actions.permissions.includes("activity:write") &&
      actions.permissions.includes(writeSubject),
  );
  const canReadActivity = actions.permissions.includes("activity:read");
  async function load(after?: typeof cursor) {
    const current = after ? epoch.current : ++epoch.current;
    setLoading(true);
    setError("");
    try {
      if (subject && canReadActivity) {
        const page = TimelinePage.parse(
          await actions.execute("crm.timeline.list", {
            subject,
            limit: 25,
            ...(after ? { cursor: after } : {}),
          }),
        );
        if (current !== epoch.current) return;
        setEntries((previous) => (after ? [...previous, ...page.entries] : page.entries));
        setCursor(page.nextCursor);
      } else if (!after) {
        setEntries([]);
        setCursor(null);
      }
      if (!after && reference && timelineContributions.length > 0) {
        const settled = await Promise.all(
          timelineContributions.map(async (contrib) => {
            try {
              const items = await contrib.load({ actions, reference });
              return items.map((item) => ({ sourceTitle: contrib.title, item }));
            } catch {
              return [];
            }
          }),
        );
        if (current === epoch.current) {
          setExternalItems(settled.flat());
        }
      } else if (!after) {
        setExternalItems([]);
      }
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [actions, subject?.type, subject?.id, reference?.module, reference?.type, reference?.id, timelineContributions.length, revision, reload]);

  const unifiedRows = useMemo<UnifiedTimelineRow[]>(() => {
    const merged: UnifiedTimelineRow[] = [];
    if (sourceFilter === "all" || sourceFilter === "activities") {
      for (const entry of entries) {
        merged.push({
          kind: "crm",
          sortAt: entry.at,
          key: `${entry.kind}:${entry.id}`,
          entry,
        });
      }
    }
    for (const ext of externalItems) {
      if (sourceFilter === "all" || sourceFilter === ext.item.module) {
        merged.push({
          kind: "external",
          sortAt: ext.item.timestamp,
          key: `ext:${ext.item.module}:${ext.item.id}`,
          sourceTitle: ext.sourceTitle,
          item: ext.item,
        });
      }
    }
    merged.sort((a, b) => Date.parse(b.sortAt) - Date.parse(a.sortAt));
    return merged;
  }, [entries, externalItems, sourceFilter]);

  const sourcePills = useMemo(() => {
    const seen = new Map<string, string>();
    for (const contrib of timelineContributions) {
      if (externalItems.some((e) => e.sourceTitle === contrib.title)) {
        const mod = externalItems.find((e) => e.sourceTitle === contrib.title)?.item.module;
        if (mod) seen.set(mod, contrib.title);
      }
    }
    return [...seen.entries()];
  }, [timelineContributions, externalItems]);

  if (subject && !canReadActivity && timelineContributions.length === 0)
    return <p className="record-caption">You do not have access to CRM activity.</p>;
  const refresh = () => {
    setReload((n) => n + 1);
    onChanged();
  };
  return (
    <section className="crm-activity" aria-label="Activity">
      {canWrite && subject && (
        <Composer
          actions={actions}
          subject={subject}
          onSaved={refresh}
          {...(initialComposerKind ? { initialKind: initialComposerKind } : {})}
        />
      )}
      {(sourcePills.length > 0 || externalItems.length > 0) && (
        <div className="segmented crm-timeline-filters" role="group" aria-label="Timeline sources">
          <button
            type="button"
            className={sourceFilter === "all" ? "active" : ""}
            aria-pressed={sourceFilter === "all"}
            onClick={() => setSourceFilter("all")}
          >
            All
          </button>
          {subject && canReadActivity && (
            <button
              type="button"
              className={sourceFilter === "activities" ? "active" : ""}
              aria-pressed={sourceFilter === "activities"}
              onClick={() => setSourceFilter("activities")}
            >
              Activities
            </button>
          )}
          {sourcePills.map(([modKey, title]) => (
            <button
              key={modKey}
              type="button"
              className={sourceFilter === modKey ? "active" : ""}
              aria-pressed={sourceFilter === modKey}
              onClick={() => setSourceFilter(modKey)}
            >
              {title}
            </button>
          ))}
        </div>
      )}
      {error && <p role="alert" className="notice danger">{error}</p>}
      <ol className="crm-timeline" aria-label="Timeline" aria-busy={loading}>
        {unifiedRows.map((row) =>
          row.kind === "crm" ? (
            <li
              key={row.key}
              className={`crm-entry kind-${row.entry.kind === "activity" ? row.entry.activity.content.kind : row.entry.kind}`}
            >
              <TimelineItem
                entry={row.entry}
                actions={actions}
                records={records}
                canWrite={canWrite}
                onChanged={refresh}
              />
            </li>
          ) : (
            <li key={row.key} className={`crm-entry kind-external-${row.item.module}`}>
              <span className="crm-entry-kind">{row.sourceTitle}</span>
              <div className="crm-entry-body">
                <p className="crm-entry-meta">
                  <span className="badge">
                    {sentenceCase(row.item.sourceType)}
                  </span>
                  {row.item.badge && ` · ${row.item.badge}`}
                  {row.item.actorLabel && ` · ${row.item.actorLabel}`}
                </p>
                <p>
                  {row.item.recordRef ? (
                    <button
                      type="button"
                      className="crm-related-link"
                      onClick={() => records.open(row.item.recordRef!)}
                    >
                      {row.item.title}
                    </button>
                  ) : (
                    <strong>{row.item.title}</strong>
                  )}
                </p>
                {row.item.summary && (
                  <p className="record-caption">{row.item.summary}</p>
                )}
              </div>
              <time dateTime={row.item.timestamp}>{formatDateTime(row.item.timestamp)}</time>
            </li>
          ),
        )}
      </ol>
      {loading && !unifiedRows.length && <p role="status" className="module-status"><Owen state="spin" className="oe-owen-inline" />Loading activity…</p>}
      {!loading && !unifiedRows.length && !error && (
        <p className="record-caption">No activity yet.</p>
      )}
      {cursor && (
        <button className="quiet" disabled={loading} onClick={() => void load(cursor)}>
          Older activity
        </button>
      )}
    </section>
  );
}

function Composer({
  actions,
  subject,
  onSaved,
  initialKind = "note",
}: {
  actions: ActionClient;
  subject: Subject;
  onSaved(): void;
  initialKind?: Kind;
}) {
  const [kind, setKind] = useState<Kind>(initialKind);
  useEffect(() => {
    setKind(initialKind);
  }, [initialKind]);
  const [participants, setParticipants] = useState<string[]>([]);
  const [participant, setParticipant] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [formKey, setFormKey] = useState(0);
  const retry = useRetryKey();
  const members = useMembers(actions);
  function content(form: HTMLFormElement): ActivityContent {
    const data = new FormData(form);
    const text = (name: string) => String(data.get(name) ?? "").trim();
    if (kind === "note") return { kind, body: text("body") };
    if (kind === "reminder")
      return { kind, body: text("body"), dueDate: text("dueDate"), assigneeId: text("assigneeId") || null };
    return {
      kind,
      body: text("body"),
      occurredAt: new Date(text("occurredAt")).toISOString(),
      durationMinutes: text("duration") ? Number(text("duration")) : null,
      participantIds: participants,
      outcome: text("outcome"),
    };
  }
  return (
    <form
      key={formKey}
      className="crm-composer"
      aria-label="Log activity"
      onSubmit={async (event) => {
        event.preventDefault();
        setSaving(true);
        setError("");
        try {
          const input = { subject, content: content(event.currentTarget) };
          await actions.execute("crm.activity.create", input, retry.key(input));
          retry.clear();
          setParticipants([]);
          setFormKey((n) => n + 1);
          onSaved();
        } catch (cause) {
          setError(errorText(cause));
        } finally {
          setSaving(false);
        }
      }}
    >
      <div className="segmented crm-composer-kinds" role="radiogroup" aria-label="Activity type">
        {(Object.keys(kindLabel) as Kind[]).map((option) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={kind === option}
            className={kind === option ? "active" : ""}
            onClick={() => setKind(option)}
          >
            {kindLabel[option]}
          </button>
        ))}
      </div>
      <fieldset disabled={saving} className="record-fields">
        <label>
          {kind === "note" ? "Note (Markdown)" : kind === "reminder" ? "Next step" : "Summary (Markdown)"}
          <textarea
            name="body"
            rows={kind === "note" ? 4 : 2}
            required={kind === "note" || kind === "reminder"}
            maxLength={kind === "reminder" ? 2000 : 20000}
          />
        </label>
        {(kind === "call" || kind === "meeting") && (
          <>
            <div className="record-field-pair">
              <label>
                When
                <input type="datetime-local" name="occurredAt" required defaultValue={localDateTime()} />
              </label>
              <label>
                Minutes
                <input type="number" name="duration" min={0} max={1440} />
              </label>
            </div>
            {actions.permissions.includes("person:read") && (
              <div className="crm-participants">
                <LookupSelect
                  actions={actions}
                  entity="contact"
                  name="participant"
                  label="Add participant"
                  value={participant}
                  onChange={(id) => {
                    setParticipant("");
                    if (id && !participants.includes(id)) setParticipants([...participants, id]);
                  }}
                />
                {participants.length > 0 && (
                  <p className="record-caption">
                    {participants.length} participant{participants.length === 1 ? "" : "s"} ·{" "}
                    <button type="button" className="crm-related-link" onClick={() => setParticipants([])}>
                      Clear
                    </button>
                  </p>
                )}
              </div>
            )}
            <label>
              Outcome
              <input name="outcome" maxLength={2000} />
            </label>
          </>
        )}
        {kind === "reminder" && (
          <div className="record-field-pair">
            <label>
              Due
              <input type="date" name="dueDate" required defaultValue={localDate()} />
            </label>
            <label>
              Assignee
              <select name="assigneeId" defaultValue="">
                <option value="">Me</option>
                {members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
      </fieldset>
      <div className="dialog-actions">
        <button className="primary" disabled={saving}>
          {saving ? "Saving…" : `Log ${kindLabel[kind].toLowerCase()}`}
        </button>
        {error && <p role="alert" className="form-error">{error}</p>}
      </div>
    </form>
  );
}

function TimelineItem({
  entry,
  actions,
  records,
  canWrite,
  onChanged,
}: {
  entry: Entry;
  actions: ActionClient;
  records: RecordPageProps["records"];
  canWrite: boolean;
  onChanged(): void;
}) {
  if (entry.kind === "company-change")
    return (
      <>
        <span className="crm-entry-kind">Company</span>
        <p>
          {entry.contactName ?? "Contact"} moved from {entry.fromCompanyName ?? (entry.fromCompanyId ? "a restricted company" : "no company")} to{" "}
          {entry.toCompanyName ?? (entry.toCompanyId ? "a restricted company" : "no company")}
        </p>
        <time dateTime={entry.at}>{formatDateTime(entry.at)}</time>
      </>
    );
  if (entry.kind === "link") {
    const { link } = entry;
    const label = moduleLabel[`${link.target.module}/${link.target.type}`] ?? link.target.type;
    return (
      <>
        <span className="crm-entry-kind">{link.origin === "created" ? "Created" : "Linked"}</span>
        <p>
          {link.access === "visible" ? (
            <>
              {label[0]!.toUpperCase() + label.slice(1)}:{" "}
              <button className="crm-related-link" onClick={() => records.open(link.target)}>
                {link.title}
              </button>
              {link.status && <small> · {link.status.replace(/_/g, " ")}</small>}
            </>
          ) : link.access === "restricted" ? (
            <span className="crm-restricted">A {label} you do not have access to is linked</span>
          ) : (
            <span className="crm-restricted">A linked {label} is no longer available</span>
          )}
        </p>
        <time dateTime={entry.at}>{formatDateTime(entry.at)}</time>
      </>
    );
  }
  return <ActivityItem activity={entry.activity} at={entry.at} actions={actions} canWrite={canWrite} onChanged={onChanged} />;
}

function ActivityItem({
  activity,
  at,
  actions,
  canWrite,
  onChanged,
}: {
  activity: Activity;
  at: string;
  actions: ActionClient;
  canWrite: boolean;
  onChanged(): void;
}) {
  const [editing, setEditing] = useState(false);
  const [history, setHistory] = useState<z.infer<typeof ActivityRevision>[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const retry = useRetryKey();
  const content = activity.content;
  const mine = canWrite && activity.viewerIsAuthor;
  const completable = canWrite && activity.viewerCanComplete;
  async function run(action: string, input: unknown) {
    setBusy(true);
    setError("");
    try {
      await actions.execute(action, input, retry.key({ action, input }));
      retry.clear();
      setEditing(false);
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <span className="crm-entry-kind">{kindLabel[content.kind]}</span>
      <div className="crm-entry-body">
        <p className="crm-entry-meta">
          {activity.authorName ?? "Someone"}
          {(content.kind === "call" || content.kind === "meeting") && content.durationMinutes !== null
            ? ` · ${content.durationMinutes} min`
            : ""}
          {content.kind === "reminder" &&
            ` · due ${formatDay(content.dueDate)}${activity.assigneeName ? ` · assigned to ${activity.assigneeName}` : ""}`}
          {activity.completedAt && " · done"}
          {activity.version > 1 && (
            <>
              {" · "}
              <button
                className="crm-related-link"
                onClick={async () =>
                  setHistory(
                    history
                      ? null
                      : (
                          (await actions.execute("crm.activity.revisions", { id: activity.id })) as z.infer<
                            typeof ActivityRevision
                          >[]
                        ),
                  )
                }
              >
                Edited · version {activity.version}
              </button>
            </>
          )}
        </p>
        {editing && content.kind === "note" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const body = String(new FormData(event.currentTarget).get("body") ?? "").trim();
              void run("crm.activity.update", {
                id: activity.id,
                expectedVersion: activity.version,
                content: { kind: "note", body },
              });
            }}
          >
            <textarea name="body" aria-label="Edit note" defaultValue={content.body} rows={4} required maxLength={20000} />
            <div className="dialog-actions">
              <button className="quiet" type="button" onClick={() => setEditing(false)}>
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                Save note
              </button>
            </div>
          </form>
        ) : (
          content.body && <Markdown source={content.body} />
        )}
        {(content.kind === "call" || content.kind === "meeting") && (
          <>
            {activity.participants.length > 0 && (
              <p className="record-caption">
                With {activity.participants.map((p) => p.name ?? "a restricted contact").join(", ")}
              </p>
            )}
            {content.outcome && <p className="record-caption">Outcome: {content.outcome}</p>}
          </>
        )}
        {history && (
          <ol className="crm-revisions" aria-label="Versions">
            {history.map((revision) => (
              <li key={revision.version}>
                <small>
                  Version {revision.version} ·{" "}
                  <time dateTime={revision.editedAt}>{formatDateTime(revision.editedAt)}</time>
                </small>
                <Markdown source={revision.content.body} />
              </li>
            ))}
          </ol>
        )}
        {error && <p role="alert" className="form-error">{error}</p>}
        {(mine || completable) && (
          <div className="crm-entry-actions">
            {completable && (
              <button
                className="quiet"
                disabled={busy}
                onClick={() =>
                  void run("crm.activity.complete", {
                    id: activity.id,
                    expectedVersion: activity.version,
                    completed: !activity.completedAt,
                  })
                }
              >
                {activity.completedAt ? "Reopen" : "Mark done"}
              </button>
            )}
            {mine && content.kind === "note" && !editing && (
              <button className="quiet" disabled={busy} onClick={() => setEditing(true)}>
                Edit
              </button>
            )}
            {mine && (
              <button
                className="quiet danger"
                disabled={busy}
                onClick={() => void run("crm.activity.delete", { id: activity.id, expectedVersion: activity.version })}
              >
                Delete
              </button>
            )}
          </div>
        )}
      </div>
      <time dateTime={at}>{formatDateTime(at)}</time>
    </>
  );
}
