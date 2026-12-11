import "./projects.css";
import { formatDay } from "@owneverything/core/web";
import type {
  WebEmbedPickerProps,
  WebEmbedRenderProps,
  WebModule,
  ModulePageProps,
  RecordPageProps,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { z } from "zod";
import {
  ProjectRecord,
  RecordId,
  TaskPriority,
  TaskRecord,
  WorkflowStatusCategory,
} from "@owneverything/contracts";
import { Folder } from "@phosphor-icons/react/Folder";
import { Plus } from "@phosphor-icons/react/Plus";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Kanban } from "@phosphor-icons/react/Kanban";
import { List } from "@phosphor-icons/react/List";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { manifest } from "./index.ts";
import { initialTasks } from "./demo-data.ts";
import { ProjectRecordView } from "./project-record.tsx";
import { WorkQueue } from "./work-queue.tsx";
import { ConfigurationRecordView } from "./configuration-record.tsx";
import { projectSearch, taskSearch } from "./search-web.ts";
import { priorityNames, sentenceCase } from "./workflow-web.ts";

const ProjectWorkspace = lazy(() =>
  import("./project-workspace.tsx").then((m) => ({
    default: m.ProjectWorkspace,
  })),
);
const LazyTaskRecordView = lazy(() =>
  import("./task-record.tsx").then((m) => ({
    default: m.TaskRecordView,
  })),
);
const LazyProjectsIssuesEmbed = lazy(() =>
  import("./embed-views.tsx").then((m) => ({
    default: m.ProjectsIssuesEmbed,
  })),
);
const LazyProjectsEmbedPicker = lazy(() =>
  import("./embed-views.tsx").then((m) => ({
    default: m.ProjectsEmbedPicker,
  })),
);

function ProjectsIssuesEmbedPage(props: WebEmbedRenderProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading Projects tasks…</p>}>
      <LazyProjectsIssuesEmbed {...props} />
    </Suspense>
  );
}

function ProjectsEmbedPickerPage(props: WebEmbedPickerProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading embed options…</p>}>
      <LazyProjectsEmbedPicker {...props} />
    </Suspense>
  );
}

const IssuesEmbedConfigSchema = z.object({
  projectId: RecordId.optional(),
  statusCategory: WorkflowStatusCategory.optional(),
  priority: TaskPriority.optional(),
  cycleId: RecordId.optional(),
  query: z.string().trim().max(100).optional(),
  layout: z.enum(["list", "board"]).default("list"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function validateIssuesEmbedConfig(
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

function TaskRecordPage(props: RecordPageProps) {
  return (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading task…</p>}>
      <LazyTaskRecordView {...props} />
    </Suspense>
  );
}

const statuses = [
  ["To do", "unstarted"],
  ["In progress", "started"],
  ["In review", "started"],
  ["Done", "completed"],
] as const;
const labelColors: Record<string, string> = {
  Planning: "blue",
  Content: "purple",
  Setup: "green",
  Data: "yellow",
};
const categoryOf = (status: string) =>
  statuses.find(([name]) => name === status)?.[1] ?? "unstarted";
/** Demo owners are stored as initials; spaced out, Avatar shows both letters. */
const ownerName = (initials: string) => [...initials].join(" ");

function ProjectsPage(props: ModulePageProps) {
  return props.actions ? (
    <Suspense fallback={<p role="status"><Owen state="spin" className="oe-owen-inline" />Loading projects…</p>}>
      <ProjectWorkspace {...props} actions={props.actions} />
    </Suspense>
  ) : (
    <DemoProjectsPage {...props} />
  );
}
/** Without a workspace: a fictional project on a standard page. Nothing is saved. */
function DemoProjectsPage({ Dialog = "dialog" }: ModulePageProps) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const [tasks, setTasks] = useState(initialTasks);
  const [query, setQuery] = useState("");
  const [view, setView] = useState("Board");
  const [selected, setSelected] = useState<
    (typeof initialTasks)[number] | null
  >(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const filtered = tasks.filter((t) =>
    `${t.title} ${t.description}`.toLowerCase().includes(query.toLowerCase()),
  );
  function open(task: typeof selected) {
    setSelected(task);
    dialog.current?.showModal();
  }
  return (
    <section className="module-page" aria-labelledby="projects-title">
      <div className="page-heading">
        <div>
          <h1 id="projects-title">Customer onboarding</h1>
          <p>
            A fictional project to try the board and the list. Changes reset
            when you refresh the page.
          </p>
        </div>
        <div className="toolbar-actions">
          <button
            disabled={!ready}
            className="primary"
            onClick={() => open(null)}
          >
            <Plus size={14} weight="bold" aria-hidden="true" />
            New task
          </button>
        </div>
      </div>
      <div className="projects-demo-toolbar">
        <div className="segmented" role="group" aria-label="Layout">
          {["Board", "List"].map((v) => (
            <button
              disabled={!ready}
              key={v}
              className={view === v ? "active" : ""}
              aria-pressed={view === v}
              onClick={() => setView(v)}
            >
              {v === "Board" ? (
                <Kanban size={14} aria-hidden="true" />
              ) : (
                <List size={14} aria-hidden="true" />
              )}
              {v}
            </button>
          ))}
        </div>
        <label className="search issue-search">
          <MagnifyingGlass size={14} aria-hidden="true" />
          <input
            aria-label="Search tasks"
            placeholder="Search tasks…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
      {view === "Board" ? (
        <div className="board">
          {statuses.map(([status, category]) => (
            <section className="board-column" key={status} aria-label={status}>
              <div className="column-heading">
                <span
                  className={`status-dot status-category-${category}`}
                  aria-hidden="true"
                />
                <h2>{status}</h2>
                <span className="count">
                  {filtered.filter((t) => t.status === status).length}
                </span>
              </div>
              {filtered
                .filter((t) => t.status === status)
                .map((t) => (
                  <button
                    disabled={!ready}
                    className="task-card"
                    key={t.id}
                    onClick={() => open(t)}
                  >
                    <strong>{t.title}</strong>
                    <p>{t.description}</p>
                    <span className="label-chips">
                      <span
                        className={`label-chip label-${labelColors[t.label] ?? "gray"}`}
                      >
                        {t.label}
                      </span>
                    </span>
                    <span className="task-footer">
                      <time dateTime={t.date}>{formatDay(t.date)}</time>
                      <Avatar name={ownerName(t.owner)} size={18} />
                    </span>
                  </button>
                ))}
              {!filtered.some((t) => t.status === status) && (
                <p className="empty-message">No tasks</p>
              )}
            </section>
          ))}
        </div>
      ) : (
        <div className="table-scroll">
          <table className="list-table">
            <thead>
              <tr>
                <th>Task</th>
                <th>Status</th>
                <th>Owner</th>
                <th>Due date</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((t) => (
                <tr key={t.id}>
                  <td>
                    <button
                      disabled={!ready}
                      className="record-link"
                      onClick={() => open(t)}
                    >
                      {t.title}
                    </button>
                  </td>
                  <td>
                    <span className="projects-inline">
                      <span
                        className={`status-dot status-category-${categoryOf(t.status)}`}
                        aria-hidden="true"
                      />
                      <span>{t.status}</span>
                    </span>
                  </td>
                  <td>
                    <span className="projects-inline">
                      <Avatar name={ownerName(t.owner)} size={18} />
                      <span>{t.owner}</span>
                    </span>
                  </td>
                  <td>
                    <time dateTime={t.date}>{formatDay(t.date)}</time>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p className="module-empty">No tasks match your search.</p>
          )}
        </div>
      )}
      <div className="table-footer">
        <span>
          {filtered.length} {filtered.length === 1 ? "task" : "tasks"}
        </span>
        <span>Fictional demo data · Changes reset on refresh</span>
      </div>
      <Dialog ref={dialog} aria-labelledby="task-dialog-title">
        <form
          key={selected?.id ?? "new"}
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const task = {
              id: selected?.id ?? Date.now(),
              title: String(f.get("title")).trim(),
              description: String(f.get("description")),
              status: String(f.get("status")),
              owner: String(f.get("owner")).trim(),
              date: String(f.get("date")),
              label: selected?.label ?? "Planning",
            };
            if (!task.title || !task.owner) return;
            setTasks((ts) =>
              selected
                ? ts.map((t) => (t.id === selected.id ? task : t))
                : [...ts, task],
            );
            dialog.current?.close();
          }}
        >
          <h2 id="task-dialog-title">{selected ? "Edit task" : "New task"}</h2>
          <p>Demo only. Changes reset on refresh.</p>
          <fieldset className="record-fields">
            <label>
              Task title
              <input name="title" required defaultValue={selected?.title} />
            </label>
            <label>
              Description
              <textarea
                name="description"
                defaultValue={selected?.description}
              />
            </label>
            <label>
              Status
              <select name="status" defaultValue={selected?.status ?? "To do"}>
                {statuses.map(([s]) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <div className="record-field-pair">
              <label>
                Owner initials
                <input
                  name="owner"
                  required
                  maxLength={3}
                  defaultValue={selected?.owner ?? "MC"}
                />
              </label>
              <label>
                Due date
                <input
                  name="date"
                  type="date"
                  required
                  defaultValue={selected?.date ?? "2026-11-04"}
                />
              </label>
            </div>
          </fieldset>
          <div className="dialog-actions">
            <button
              className="quiet"
              disabled={!ready}
              type="button"
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button disabled={!ready} className="primary" type="submit">
              Save demo task
            </button>
          </div>
        </form>
      </Dialog>
    </section>
  );
}
export const webModule = {
  search: [taskSearch, projectSearch],
  home: { title: "Project work", component: WorkQueue },
  manifest,
  title: "Projects",
  description:
    "Organize delivery and turn customer handoffs into clear next steps.",
  component: ProjectsPage,
  records: [
    {
      type: "task",
      title: "Task",
      component: TaskRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("project:read")) return null;
        const byIdentifier = /^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*$/.test(
          reference.id,
        );
        const task = TaskRecord.nullable().parse(
          byIdentifier
            ? await actions.execute("projects.task.resolve", {
                identifier: reference.id,
              })
            : await actions.execute("projects.task.get", { id: reference.id }),
        );
        if (!task) return null;
        return {
          title: `${task.identifier} ${task.title}`,
          status: sentenceCase(task.status),
          subtitle: priorityNames[task.priority],
        };
      },
    },
    {
      type: "project",
      title: "Project",
      component: ProjectRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("project:read")) return null;
        const project = ProjectRecord.nullable().parse(
          await actions.execute("projects.project.get", { id: reference.id }),
        );
        if (!project) return null;
        return {
          title: project.name,
          status: sentenceCase(project.status),
        };
      },
    },
    {
      type: "configuration",
      title: "Published template",
      component: ConfigurationRecordView,
    },
  ],
  embedViews: [
    {
      viewKey: "issues",
      title: "Projects tasks",
      description: "Live filtered list or board of workspace tasks.",
      permission: "project:read",
      validateConfig: validateIssuesEmbedConfig,
      component: ProjectsIssuesEmbedPage,
      pickerComponent: ProjectsEmbedPickerPage,
    },
  ],
  icon: Folder,
  viewLabel: "Projects & tasks",
  layout: "workspace",
  commands: [
    {
      id: "create-issue",
      title: "New task",
      section: "create",
      shortcut: "C",
      permission: "project:write",
      keywords: "new task issue bug feature",
      run(context) {
        if (
          typeof window !== "undefined" &&
          window.location.pathname === "/projects"
        ) {
          window.dispatchEvent(
            new CustomEvent("owneverything:projects-quick-create"),
          );
        } else {
          context.navigate("/projects?quickCreate=1");
        }
      },
    },
  ],
} satisfies WebModule;
