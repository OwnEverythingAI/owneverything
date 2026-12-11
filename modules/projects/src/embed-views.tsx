import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { z } from "zod";
import {
  ProjectRecord,
  RecordId,
  TaskPriority,
  TaskSearchResult,
  WorkflowStatusCategory,
  type TaskSearchRow,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type {
  WebEmbedPickerProps,
  WebEmbedRenderProps,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { OverdueMark, PriorityIcon } from "./priority-icon.tsx";
import { localDate } from "./use-task-query.ts";
import {
  categoryNames,
  defaultWorkflow,
  isClosed,
  priorityNames,
  useWorkflow,
} from "./workflow-web.ts";
import "./projects.css";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";

export const IssuesEmbedConfigSchema = z.object({
  projectId: RecordId.optional(),
  statusCategory: WorkflowStatusCategory.optional(),
  priority: TaskPriority.optional(),
  cycleId: RecordId.optional(),
  query: z.string().trim().max(100).optional(),
  layout: z.enum(["list", "board"]).default("list"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export type IssuesEmbedConfig = z.infer<typeof IssuesEmbedConfigSchema>;

export function validateIssuesEmbedConfig(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const parsed = IssuesEmbedConfigSchema.parse(raw);
  return {
    layout: parsed.layout,
    limit: parsed.limit,
    ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
    ...(parsed.statusCategory ? { statusCategory: parsed.statusCategory } : {}),
    ...(parsed.priority ? { priority: parsed.priority } : {}),
    ...(parsed.cycleId ? { cycleId: parsed.cycleId } : {}),
    ...(parsed.query ? { query: parsed.query } : {}),
  };
}

type Row = z.infer<typeof TaskSearchRow>;
type Project = z.infer<typeof ProjectRecord>;

const CATEGORY_ORDER: readonly z.infer<typeof WorkflowStatusCategory>[] = [
  "backlog",
  "unstarted",
  "started",
  "completed",
  "cancelled",
];

export function ProjectsIssuesEmbed({
  config,
  actions,
  records,
  compact,
}: WebEmbedRenderProps) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: IssuesEmbedConfigSchema.parse(config) };
    } catch {
      return { ok: false as const };
    }
  }, [config]);

  const cfg = parsed.ok ? parsed.value : null;
  const [rows, setRows] = useState<Row[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [today, setToday] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);

  const canRead = actions.permissions.includes("project:read");
  const { workflow } = useWorkflow(
    actions,
    cfg?.layout === "board" ? cfg.projectId : undefined,
    liveRevision,
  );

  useEffect(() => {
    setToday(localDate());
  }, []);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setLiveRevision((v) => v + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  useEffect(() => {
    if (!cfg || !canRead || !today) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    void Promise.all([
      actions
        .execute("projects.task.search", {
          today,
          includeCompleted: true,
          limit: cfg.limit,
          ...(cfg.projectId ? { projectId: cfg.projectId } : {}),
          ...(cfg.statusCategory ? { statusCategory: cfg.statusCategory } : {}),
          ...(cfg.priority ? { priority: cfg.priority } : {}),
          ...(cfg.cycleId ? { cycleId: cfg.cycleId } : {}),
          ...(cfg.query ? { query: cfg.query } : {}),
        })
        .then((res) => TaskSearchResult.parse(res)),
      actions
        .execute("projects.project.list", { limit: 100 })
        .then((res) => z.array(ProjectRecord).parse(res))
        .catch(() => [] as Project[]),
    ])
      .then(([taskPage, projectList]) => {
        if (cancelled) return;
        setRows(taskPage.rows);
        setProjects(projectList);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(
            cause instanceof Error ? cause.message : "Unable to load tasks.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, cfg, today, liveRevision, records?.revision]);

  if (!parsed.ok || !cfg) {
    return (
      <p className="notice danger" role="alert">
        This embed's settings are not valid. Configure it again.
      </p>
    );
  }
  if (!canRead) {
    return (
      <p className="module-empty" role="status">
        Your role does not include project access.
      </p>
    );
  }
  if (loading && rows.length === 0) {
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading tasks…
      </p>
    );
  }
  if (error) {
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  }

  const scopedProject = cfg.projectId
    ? projects.find((p) => p.id === cfg.projectId)
    : undefined;

  if (rows.length === 0) {
    return (
      <p className="module-empty" role="status">
        No matching tasks{scopedProject ? ` in ${scopedProject.name}` : ""}.
      </p>
    );
  }
  const assignee = (row: Row) =>
    row.assigneeId ? (row.assigneeName ?? "Assigned member") : null;
  const due = (row: Row) =>
    row.dueDate ? (
      <span>
        {row.dueDate < today && !isClosed(row.statusCategory) && (
          <OverdueMark />
        )}
        <time dateTime={row.dueDate}>{formatDay(row.dueDate)}</time>
      </span>
    ) : null;

  const openTask = (id: string) => {
    records?.open({ module: "projects", type: "task", id });
  };

  if (cfg.layout === "board") {
    const columns = cfg.projectId
      ? (workflow ?? defaultWorkflow).statuses.map((st) => ({
          key: st.key,
          label: st.name,
          category: st.category,
          items: rows.filter((r) => r.status === st.key),
        }))
      : CATEGORY_ORDER.map((category) => ({
          key: category,
          label: categoryNames[category],
          category,
          items: rows.filter((r) => r.statusCategory === category),
        })).filter((col) => col.items.length > 0 || !cfg.statusCategory || cfg.statusCategory === col.key);

    return (
      <div
        className={`board oe-embed-projects-board${compact ? " is-compact" : ""}`}
        aria-label="Embedded tasks board"
      >
        {columns.map((col) => (
          <section
            key={col.key}
            className="board-column"
            aria-label={col.label}
          >
            <div className="column-heading">
              <span className={`status-dot status-category-${col.category}`} />
              <h4>{col.label}</h4>
              <span className="count">{col.items.length}</span>
            </div>
            {col.items.map((row) => (
              <button
                key={row.id}
                type="button"
                className="task-card issue-card"
                title={`${row.identifier} · ${row.statusName} · ${priorityNames[row.priority]}`}
                onClick={() => openTask(row.id)}
              >
                <span className="issue-card-top">
                  <span className="task-identifier">{row.identifier}</span>
                  <PriorityIcon priority={row.priority} />
                </span>
                <strong>{row.title}</strong>
                <span className="task-footer">
                  <span className="issue-due">
                    {due(row) ?? "No due date"}
                  </span>
                  <span className="issue-card-assignee">
                    {assignee(row) && <Avatar name={assignee(row)} size={18} />}
                    <span>{assignee(row) ?? "Unassigned"}</span>
                  </span>
                </span>
              </button>
            ))}
            {col.items.length === 0 && (
              <p className="empty-message">No tasks</p>
            )}
          </section>
        ))}
      </div>
    );
  }

  return (
    <div
      className={`oe-embed-projects-list${compact ? " is-compact" : ""}`}
      role="list"
      aria-label="Embedded tasks list"
    >
      {rows.map((row) => (
        <button
          key={row.id}
          type="button"
          role="listitem"
          className="oe-embed-issue-row"
          title={`${row.statusName} · ${assignee(row) ?? "Unassigned"}`}
          onClick={() => openTask(row.id)}
        >
          <PriorityIcon priority={row.priority} />
          <span
            className={`status-dot status-category-${row.statusCategory}`}
            aria-hidden="true"
          />
          <span className="task-identifier">{row.identifier}</span>
          <span className="issue-row-title">{row.title}</span>
          <span className="oe-embed-meta">
            {!cfg.projectId && <span>{row.projectName}</span>}
            {due(row)}
            <Avatar name={assignee(row)} size={18} />
          </span>
        </button>
      ))}
    </div>
  );
}

export function ProjectsEmbedPicker({
  actions,
  initialConfig,
  onConfirm,
  onCancel,
}: WebEmbedPickerProps) {
  const initial = useMemo(() => {
    const parsed = IssuesEmbedConfigSchema.safeParse(initialConfig ?? {});
    return parsed.success
      ? parsed.data
      : IssuesEmbedConfigSchema.parse({});
  }, [initialConfig]);

  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState(initial.projectId ?? "");
  const [statusCategory, setStatusCategory] = useState(
    initial.statusCategory ?? "",
  );
  const [priority, setPriority] = useState(initial.priority ?? "");
  const [layout, setLayout] = useState<"list" | "board">(initial.layout);
  const [query, setQuery] = useState(initial.query ?? "");
  const [limit, setLimit] = useState(String(initial.limit));

  useEffect(() => {
    if (!actions.permissions.includes("project:read")) return;
    let cancelled = false;
    void actions
      .execute("projects.project.list", { limit: 100 })
      .then((res) => {
        if (!cancelled) setProjects(z.array(ProjectRecord).parse(res));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions]);

  function handleSubmit() {
    const numericLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const nextConfig: Record<string, unknown> = {
      layout,
      limit: numericLimit,
    };
    if (projectId) nextConfig["projectId"] = projectId;
    if (statusCategory) nextConfig["statusCategory"] = statusCategory;
    if (priority) nextConfig["priority"] = priority;
    if (query.trim()) nextConfig["query"] = query.trim().slice(0, 100);

    const project = projects.find((p) => p.id === projectId);
    const label = project ? `${project.name} tasks` : "Projects tasks";
    onConfirm(validateIssuesEmbedConfig(nextConfig), label);
  }

  function handleInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div className="oe-embed-picker-form">
      <fieldset className="record-fields">
        <div className="record-field-pair">
          <label>
            Project
            <select
              aria-label="Project"
              value={projectId}
              onChange={(e) => setProjectId(e.target.value)}
            >
              <option value="">All projects</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Layout
            <select
              aria-label="Layout"
              value={layout}
              onChange={(e) =>
                setLayout(e.target.value === "board" ? "board" : "list")
              }
            >
              <option value="list">List</option>
              <option value="board">Board</option>
            </select>
          </label>
        </div>
        <div className="record-field-pair">
          <label>
            Status category
            <select
              aria-label="Status category"
              value={statusCategory}
              onChange={(e) => setStatusCategory(e.target.value)}
            >
              <option value="">All statuses</option>
              {CATEGORY_ORDER.map((cat) => (
                <option key={cat} value={cat}>
                  {categoryNames[cat]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Priority
            <select
              aria-label="Priority"
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
            >
              <option value="">All priorities</option>
              {(["urgent", "high", "medium", "low", "none"] as const).map(
                (p) => (
                  <option key={p} value={p}>
                    {priorityNames[p]}
                  </option>
                ),
              )}
            </select>
          </label>
        </div>
        <div className="record-field-pair">
          <label>
            Search filter
            <input
              type="text"
              aria-label="Search query"
              maxLength={100}
              placeholder="Optional text filter…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />
          </label>
          <label>
            Max items
            <input
              type="number"
              aria-label="Max items"
              min={1}
              max={50}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              onKeyDown={handleInputKeyDown}
            />
          </label>
        </div>
      </fieldset>
      <div className="dialog-actions">
        <button type="button" className="quiet" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" onClick={handleSubmit}>
          Save embed
        </button>
      </div>
    </div>
  );
}
