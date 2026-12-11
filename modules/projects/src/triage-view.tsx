import { useCallback, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import {
  TaskRecord,
  TaskSearchResult,
  type TaskSearchRow,
  type WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import {
  Avatar,
  Combobox,
  filterComboboxOptions,
  Popover,
  Owen,
} from "@owneverything/ui";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { DotsThree } from "@phosphor-icons/react/DotsThree";
import { Tray } from "@phosphor-icons/react/Tray";
import { PriorityIcon } from "./priority-icon.tsx";
import { localDate } from "./use-task-query.ts";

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

  async function resolve(row: Row, input: Resolution, label: string) {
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
    return (
      <p className="module-empty">Your role does not include project access.</p>
    );
  }

  return (
    <section className="module-page triage-view" aria-labelledby="triage-title">
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="triage-title">Triage</h1>
          {rows.length > 0 && <span className="count">{rows.length}</span>}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) setRevision((v) => v + 1);
            }}
          >
            Refresh
          </button>
        </div>
      </header>

      <div className="view-toolbar">
        <div className="view-tabs" role="group" aria-label="Triage state">
          {(
            [
              ["pending", "Pending"],
              ["snoozed", "Snoozed"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={tab === key}
              className={`view-tab${tab === key ? " active" : ""}`}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="view-body projects-fit">
        {error && (
          <p role="alert" className="notice danger projects-view-notice">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="notice success projects-view-notice">
            <CheckCircle size={16} aria-hidden="true" />
            <span>{notice}</span>
          </p>
        )}
        {loading && !rows.length ? (
          <p role="status" className="module-status projects-view-notice">
            <Owen state="spin" className="oe-owen-inline" />
            Loading triage queue…
          </p>
        ) : error && !rows.length ? null : !rows.length ? (
          <div className="empty-state">
            <Tray size={20} aria-hidden="true" />
            <h2>
              {tab === "pending" ? "Nothing to triage" : "No snoozed tasks"}
            </h2>
            <p>
              {tab === "pending"
                ? "New tasks that need a decision appear here before they join a project's backlog."
                : "Tasks you snooze wait here until you accept or decline them."}
            </p>
          </div>
        ) : (
          <table
            className="list-table projects-table"
            aria-label={`${tab} triage tasks`}
          >
            <thead>
              <tr>
                <th>Task</th>
                <th className="projects-col-project col-optional">Project</th>
                <th className="projects-col-assignee col-optional">
                  Assignee
                </th>
                <th className="projects-col-due col-secondary">Due date</th>
                {canWrite && (
                  <th className="actions-col projects-col-open">
                    <span className="sr-only">Actions</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const busy = busyId === row.id;
                return (
                  <tr key={row.id}>
                    <td>
                      <div className="projects-inline">
                        <PriorityIcon priority={row.priority} />
                        <span className="task-identifier">{row.identifier}</span>
                        <button
                          type="button"
                          className="record-link"
                          disabled={!records}
                          onClick={() =>
                            records?.open({
                              module: "projects",
                              type: "task",
                              id: row.id,
                            })
                          }
                        >
                          <span>{row.title}</span>
                        </button>
                        {row.description && (
                          <span className="projects-row-detail">
                            {row.description}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="muted col-optional">{row.projectName}</td>
                    <td
                      className={`col-optional${row.assigneeId ? "" : " muted"}`}
                    >
                      <span className="projects-inline">
                        <Avatar
                          name={row.assigneeId ? memberName(row) : null}
                          size={18}
                        />
                        <span>{memberName(row)}</span>
                      </span>
                    </td>
                    <td className="muted col-secondary">
                      {row.dueDate ? (
                        <time dateTime={row.dueDate}>
                          {formatDay(row.dueDate)}
                        </time>
                      ) : (
                        "No date"
                      )}
                    </td>
                    {canWrite && (
                      <td className="actions-col">
                        <TriageMenu
                          row={row}
                          busy={busy}
                          candidates={allTasks}
                          search={searchCatalog}
                          resolve={resolve}
                        />
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}

type Resolution = {
  action: "accept" | "decline" | "duplicate" | "snooze";
  duplicateOfTaskId?: string;
  snoozeUntil?: string;
};

/** The decisions for one task: accept, decline, mark as duplicate, snooze. */
function TriageMenu({
  row,
  busy,
  candidates,
  search,
  resolve,
}: {
  row: Row;
  busy: boolean;
  candidates: Row[];
  search(query: string): Promise<void>;
  resolve(row: Row, input: Resolution, label: string): Promise<void>;
}) {
  const [step, setStep] = useState<"menu" | "duplicate" | "snooze">("menu");
  const [original, setOriginal] = useState("");
  const [until, setUntil] = useState("");
  const [query, setQuery] = useState("");
  // The server searches too, so a task outside the loaded pages can be found.
  // Its matches join `candidates`; the list shows whichever of them match.
  const options = useMemo(
    () =>
      filterComboboxOptions(
        candidates
          .filter((candidate) => candidate.id !== row.id)
          .sort(
            (a, b) =>
              Number(a.projectId !== row.projectId) -
              Number(b.projectId !== row.projectId),
          )
          .map((candidate) => ({
            value: candidate.id,
            label: `${candidate.identifier} · ${candidate.title}`,
            keywords: candidate.projectName,
          })),
        query,
      ),
    [candidates, query, row.id, row.projectId],
  );
  return (
    <Popover
      role="dialog"
      align="end"
      ariaLabel={
        step === "duplicate"
          ? `Mark ${row.identifier} as duplicate`
          : step === "snooze"
            ? `Snooze ${row.identifier}`
            : `Triage ${row.identifier}`
      }
      onOpenChange={(open) => {
        if (!open) setStep("menu");
      }}
      trigger={
        <button
          type="button"
          className="icon-button"
          aria-label={`Triage ${row.identifier}`}
          title="Accept, decline, mark as duplicate or snooze"
          disabled={busy}
        >
          <DotsThree size={16} weight="bold" aria-hidden="true" />
        </button>
      }
    >
      {({ close }) =>
        step === "menu" ? (
          <div className="issue-popover-list">
            <button
              type="button"
              className="issue-popover-option"
              onClick={() => {
                close();
                void resolve(row, { action: "accept" }, "accepted");
              }}
            >
              Accept
            </button>
            <button
              type="button"
              className="issue-popover-option"
              onClick={() => {
                close();
                void resolve(row, { action: "decline" }, "declined");
              }}
            >
              Decline
            </button>
            <button
              type="button"
              className="issue-popover-option"
              onClick={() => setStep("duplicate")}
            >
              Mark as duplicate…
            </button>
            <button
              type="button"
              className="issue-popover-option"
              onClick={() => setStep("snooze")}
            >
              Snooze…
            </button>
          </div>
        ) : step === "duplicate" ? (
          <div className="projects-popover-form">
            <p className="record-caption">
              Decline {row.identifier} and link it to the original task.
            </p>
            <Combobox
              ariaLabel={`Original task for ${row.identifier}`}
              placeholder="Choose original task…"
              searchPlaceholder="Search tasks…"
              options={options}
              value={original || null}
              onChange={(next) =>
                setOriginal(typeof next === "string" ? next : "")
              }
              onQueryChange={(next) => {
                setQuery(next);
                void search(next);
              }}
            />
            <div className="projects-popover-actions">
              <button type="button" className="quiet" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={!original || busy}
                onClick={() => {
                  close();
                  void resolve(
                    row,
                    { action: "duplicate", duplicateOfTaskId: original },
                    "marked as duplicate",
                  );
                }}
              >
                Confirm duplicate
              </button>
            </div>
          </div>
        ) : (
          <div className="projects-popover-form">
            <label>
              Snooze until
              <input
                type="date"
                aria-label={`Snooze until for ${row.identifier}`}
                value={until}
                onChange={(event) => setUntil(event.target.value)}
              />
            </label>
            <p className="record-caption">
              The date becomes the due date. Leave it blank to keep the current
              one.
            </p>
            <div className="projects-popover-actions">
              <button type="button" className="quiet" onClick={close}>
                Cancel
              </button>
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => {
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
                Snooze task
              </button>
            </div>
          </div>
        )
      }
    </Popover>
  );
}
