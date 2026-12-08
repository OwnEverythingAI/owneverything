import "./projects.css";
import type {
  WebEmbedPickerProps,
  WebEmbedRenderProps,
  WebModule,
  ModulePageProps,
  RecordPageProps,
} from "@owneverything/core/web";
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
import { CalendarBlank } from "@phosphor-icons/react/CalendarBlank";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { manifest } from "./index.ts";
import { initialTasks } from "./demo-data.ts";
import { ProjectRecordView } from "./project-record.tsx";
import { WorkQueue } from "./work-queue.tsx";
import { ConfigurationRecordView } from "./configuration-record.tsx";
import { projectSearch, taskSearch } from "./search-web.ts";

// Keep browser stylesheet loading out of native manifest/composition inspection.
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
    <Suspense fallback={<p role="status">Loading Projects issues…</p>}>
      <LazyProjectsIssuesEmbed {...props} />
    </Suspense>
  );
}

function ProjectsEmbedPickerPage(props: WebEmbedPickerProps) {
  return (
    <Suspense fallback={<p role="status">Loading embed options…</p>}>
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

function humanizeStatus(status: string): string {
  const spaced = status.replaceAll("_", " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : status;
}

function TaskRecordPage(props: RecordPageProps) {
  return (
    <Suspense fallback={<p role="status">Loading task…</p>}>
      <LazyTaskRecordView {...props} />
    </Suspense>
  );
}

const statuses = ["To do", "In progress", "In review", "Done"];

function ProjectsPage(props: ModulePageProps) {
  return props.actions ? (
    <Suspense fallback={<p role="status">Loading projects…</p>}>
      <ProjectWorkspace {...props} actions={props.actions} />
    </Suspense>
  ) : (
    <DemoProjectsPage {...props} />
  );
}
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
          <div className="project-context">
            <span className="project-dot" /> Forma / Onboarding
          </div>
          <h1 id="projects-title">Customer onboarding</h1>
          <p>A great start, for every customer.</p>
        </div>
        <button
          disabled={!ready}
          className="primary"
          onClick={() => open(null)}
        >
          <Plus size={16} />
          New task
        </button>
      </div>
      <div className="view-toolbar">
        <div className="view-tabs">
          {["Board", "List"].map((v) => (
            <button
              disabled={!ready}
              key={v}
              className={`view-tab ${view === v ? "active" : ""}`}
              aria-pressed={view === v}
              onClick={() => setView(v)}
            >
              {v === "Board" ? <Kanban size={16} /> : <List size={16} />} {v}
            </button>
          ))}
        </div>
        <label className="search">
          <MagnifyingGlass size={16} />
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
          {statuses.map((status, i) => (
            <section className="board-column" key={status} aria-label={status}>
              <div className="column-heading">
                <span className={`status-dot status-${i}`} />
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
                    <span className={`task-tag tag-${t.label.toLowerCase()}`}>
                      {t.label}
                    </span>
                    <strong>{t.title}</strong>
                    <p>{t.description}</p>
                    <span className="task-footer">
                      <span>
                        <CalendarBlank size={13} />
                        {t.date.slice(5).replace("-", " / ")}
                      </span>
                      <span className="avatar">{t.owner}</span>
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
          <table>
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
                  <td>{t.status}</td>
                  <td>{t.owner}</td>
                  <td>{t.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {filtered.length === 0 && (
            <p className="empty-message">No tasks match your search.</p>
          )}
        </div>
      )}
      <div className="table-footer">
        <span>{filtered.length} tasks</span>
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
          <label>
            Task title
            <input name="title" required defaultValue={selected?.title} />
          </label>
          <label>
            Description
            <textarea name="description" defaultValue={selected?.description} />
          </label>
          <label>
            Status
            <select name="status" defaultValue={selected?.status ?? "To do"}>
              {statuses.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
          </label>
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
      title: "Task details",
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
          status: humanizeStatus(task.status),
          subtitle: task.priority,
        };
      },
    },
    {
      type: "project",
      title: "Project details",
      component: ProjectRecordView,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("project:read")) return null;
        const project = ProjectRecord.nullable().parse(
          await actions.execute("projects.project.get", { id: reference.id }),
        );
        if (!project) return null;
        return {
          title: project.name,
          status: project.status,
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
      title: "Projects issues",
      description: "Live filtered list or board of workspace issues.",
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
      title: "Create issue",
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
