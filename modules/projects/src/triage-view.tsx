import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import {
  TaskRecord,
  TaskSearchResult,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Combobox, Popover } from "@owneverything/ui";
import { PriorityIcon } from "./issue-views.tsx";
import { localDate } from "./use-task-query.ts";
import { priorityNames } from "./workflow-web.ts";

type Row = z.infer<typeof TaskSearchRow>;
type Member = z.infer<typeof WorkspaceMember>;

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const errorText = (cause: unknown) =>
  cause instanceof Error ? cause.message : "Unable to update triage queue";

export function TriageView({
  actions,
  records,
  members,
  onChanged,
}: {
  actions: ActionClient;
  records: ModulePageProps["records"];
  members: Member[];
  onChanged?(): void;
}) {
  const canWrite = actions.permissions.includes("project:write");
  const canRead = actions.permissions.includes("project:read");
  const [tab, setTab] = useState<"pending" | "snoozed">("pending");
  const [rows, setRows] = useState<Row[]>([]);
  const [allTasks, setAllTasks] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [duplicateTarget, setDuplicateTarget] = useState<Record<string, string>>({});
  const [duplicateQuery, setDuplicateQuery] = useState<Record<string, string>>({});
  const [snoozeDate, setSnoozeDate] = useState<Record<string, string>>({});
  const today = useMemo(() => localDate(), []);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setRevision((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  const load = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError("");
    try {
      const queueRows = TaskSearchResult.parse(
        await actions.execute("projects.task.search", {
          triageState: tab,
          includeCompleted: true,
          sort: "number",
          limit: 100,
          today,
        }),
      ).rows;
      setRows(queueRows);

      const fetchCatalogPages = async (
        extra: { projectId?: string; query?: string },
        maxPages: number,
      ): Promise<Row[]> => {
        const collected: Row[] = [];
        let cursor: Record<string, unknown> | undefined;
        let pages = 0;
        do {
          const page = TaskSearchResult.parse(
            await actions.execute("projects.task.search", {
              includeCompleted: true,
              includeTriage: false,
              sort: "number",
              limit: 100,
              today,
              ...extra,
              ...(cursor ? { cursor } : {}),
            }),
          );
          collected.push(...page.rows);
          cursor = page.nextCursor ?? undefined;
          pages += 1;
        } while (cursor && pages < maxPages);
        return collected;
      };

      const triageProjectIds = Array.from(
        new Set(queueRows.map((row) => row.projectId)),
      ).slice(0, 10);

      const [projectBatches, workspaceRows] = await Promise.all([
        Promise.all(
          triageProjectIds.map((pid) =>
            fetchCatalogPages({ projectId: pid }, 5).catch(() => [] as Row[]),
          ),
        ),
        fetchCatalogPages({}, 3).catch(() => [] as Row[]),
      ]);

      const merged = new Map<string, Row>();
      for (const batch of projectBatches) {
        for (const item of batch) merged.set(item.id, item);
      }
      for (const item of workspaceRows) {
        if (!merged.has(item.id)) merged.set(item.id, item);
      }
      setAllTasks(Array.from(merged.values()));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }, [actions, canRead, tab, today]);

  const searchCatalog = useCallback(
    async (queryText: string) => {
      if (!canRead) return;
      const trimmed = queryText.trim();
      if (!trimmed) return;
      try {
        const result = TaskSearchResult.parse(
          await actions.execute("projects.task.search", {
            query: trimmed,
            includeCompleted: true,
            includeTriage: false,
            sort: "number",
            limit: 100,
            today,
          }),
        );
        if (result.rows.length > 0) {
          setAllTasks((prev) => {
            const next = new Map(prev.map((item) => [item.id, item]));
            for (const row of result.rows) next.set(row.id, row);
            return Array.from(next.values());
          });
        }
      } catch {
        // Ignore transient catalog lookup errors while typing.
      }
    },
    [actions, canRead, today],
  );

  useEffect(() => {
    void load();
  }, [load, revision, records?.revision]);

  async function resolve(
    row: Row,
    input: {
      action: "accept" | "decline" | "duplicate" | "snooze";
      duplicateOfTaskId?: string;
      snoozeUntil?: string;
    },
    label: string,
  ) {
    if (busyId) return;
    setBusyId(row.id);
    setError("");
    setNotice("");
    try {
      TaskRecord.parse(
        await actions.execute(
          "projects.task.triage",
          {
            id: row.id,
            expectedVersion: row.version,
            ...input,
          },
          crypto.randomUUID(),
        ),
      );
      setRows((current) => current.filter((entry) => entry.id !== row.id));
      setNotice(`${row.identifier} ${label}.`);
      onChanged?.();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId(null);
    }
  }

  const memberName = (row: Row) =>
    row.assigneeName ??
    (row.assigneeId
      ? (members.find((m) => m.id === row.assigneeId)?.name ?? "Assigned")
      : "Unassigned");

  if (!canRead) {
    return <p>Your role does not include project access.</p>;
  }

  return (
    <section className="module-page triage-view" aria-labelledby="triage-title">
      <div className="page-heading">
        <div>
          <h1 id="triage-title">Triage</h1>
          <p>Review incoming issues before they enter your active backlog.</p>
        </div>
        <button
          type="button"
          className="quiet"
          disabled={loading}
          onClick={() => setRevision((v) => v + 1)}
        >
          Refresh
        </button>
      </div>

      <div className="view-toolbar">
        <div className="view-tabs" role="tablist" aria-label="Triage state">
          {(
            [
              ["pending", "Pending"],
              ["snoozed", "Snoozed"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={`view-tab ${tab === key ? "active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="issue-notice">
          {notice}
        </p>
      )}

      {loading && !rows.length ? (
        <p role="status" className="module-status">
          Loading triage queue…
        </p>
      ) : !rows.length ? (
        <div className="empty-state">
          <h3>
            {tab === "pending"
              ? "Triage queue is clear."
              : "No snoozed issues."}
          </h3>
          <p>
            {tab === "pending"
              ? "Incoming issues from intake sources will appear here for review."
              : "Issues snoozed for later follow-up appear here."}
          </p>
        </div>
      ) : (
        <ul className="triage-list" aria-label={`${tab} triage issues`}>
          {rows.map((row) => {
            const busy = busyId === row.id;
            const duplicateOptions = allTasks
              .filter((candidate) => candidate.id !== row.id)
              .slice()
              .sort((a, b) => {
                const aSame = a.projectId === row.projectId ? 0 : 1;
                const bSame = b.projectId === row.projectId ? 0 : 1;
                return aSame - bSame;
              })
              .map((candidate) => ({
                value: candidate.id,
                label: `${candidate.identifier} · ${candidate.title}`,
                description: candidate.projectName,
                keywords: `${candidate.identifier} ${candidate.title}`,
              }));
            return (
              <li key={row.id} className="triage-card">
                <div className="triage-card-main">
                  <div className="triage-card-meta">
                    <PriorityIcon priority={row.priority} />
                    <span className="task-identifier">{row.identifier}</span>
                    <span className="triage-project-name">
                      {row.projectName}
                    </span>
                    <span className="triage-meta-sep">·</span>
                    <span>{priorityNames[row.priority]}</span>
                    <span className="triage-meta-sep">·</span>
                    <span>{memberName(row)}</span>
                    {row.dueDate && (
                      <>
                        <span className="triage-meta-sep">·</span>
                        <span>Due {row.dueDate}</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="record-link triage-title-btn"
                    onClick={() =>
                      records?.open({
                        module: "projects",
                        type: "task",
                        id: row.id,
                      })
                    }
                  >
                    <strong>{row.title}</strong>
                  </button>
                  {row.description && (
                    <p className="triage-description">{row.description}</p>
                  )}
                </div>
                {canWrite && (
                  <div className="triage-actions">
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() =>
                        void resolve(row, { action: "accept" }, "accepted")
                      }
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void resolve(row, { action: "decline" }, "declined")
                      }
                    >
                      Decline
                    </button>
                    <Popover
                      role="dialog"
                      ariaLabel={`Mark ${row.identifier} as duplicate`}
                      trigger={
                        <button type="button" disabled={busy}>
                          Duplicate
                        </button>
                      }
                    >
                      {({ close }) => (
                        <div className="triage-popover-form">
                          <p className="record-caption">
                            Link {row.identifier} as duplicate of:
                          </p>
                          <input
                            type="search"
                            aria-label={`Filter workspace tasks for ${row.identifier}`}
                            placeholder="Filter workspace tasks…"
                            value={duplicateQuery[row.id] ?? ""}
                            onChange={(event) => {
                              const nextQuery = event.target.value;
                              setDuplicateQuery((prev) => ({
                                ...prev,
                                [row.id]: nextQuery,
                              }));
                              void searchCatalog(nextQuery);
                            }}
                          />
                          <Combobox
                            ariaLabel={`Original task for ${row.identifier}`}
                            placeholder="Choose original task…"
                            searchPlaceholder="Search tasks…"
                            options={duplicateOptions}
                            value={duplicateTarget[row.id] ?? null}
                            onChange={(next) =>
                              setDuplicateTarget((prev) => ({
                                ...prev,
                                [row.id]: typeof next === "string" ? next : "",
                              }))
                            }
                          />
                          <div className="triage-popover-actions">
                            <button
                              type="button"
                              className="quiet"
                              onClick={close}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="primary"
                              disabled={!duplicateTarget[row.id] || busy}
                              onClick={() => {
                                const targetId = duplicateTarget[row.id];
                                if (!targetId) return;
                                close();
                                void resolve(
                                  row,
                                  {
                                    action: "duplicate",
                                    duplicateOfTaskId: targetId,
                                  },
                                  "marked as duplicate",
                                );
                              }}
                            >
                              Confirm duplicate
                            </button>
                          </div>
                        </div>
                      )}
                    </Popover>
                    <Popover
                      role="dialog"
                      ariaLabel={`Snooze ${row.identifier}`}
                      trigger={
                        <button type="button" disabled={busy}>
                          Snooze
                        </button>
                      }
                    >
                      {({ close }) => (
                        <div className="triage-popover-form">
                          <label>
                            Snooze until (optional)
                            <input
                              type="date"
                              aria-label={`Snooze until for ${row.identifier}`}
                              value={snoozeDate[row.id] ?? ""}
                              onChange={(event) =>
                                setSnoozeDate((prev) => ({
                                  ...prev,
                                  [row.id]: event.target.value,
                                }))
                              }
                            />
                          </label>
                          <div className="triage-popover-actions">
                            <button
                              type="button"
                              className="quiet"
                              onClick={close}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="primary"
                              disabled={busy}
                              onClick={() => {
                                const until = snoozeDate[row.id];
                                close();
                                void resolve(
                                  row,
                                  {
                                    action: "snooze",
                                    ...(until ? { snoozeUntil: until } : {}),
                                  },
                                  "snoozed",
                                );
                              }}
                            >
                              Snooze issue
                            </button>
                          </div>
                        </div>
                      )}
                    </Popover>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
