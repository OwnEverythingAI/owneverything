import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  LabelRecord,
  ProjectCycle,
  ProjectPortfolioFilters,
  ProjectRecord,
  TaskQueryFilters,
  TaskSavedView,
  TaskSearchResult,
  WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { Popover } from "@owneverything/ui";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { CalendarBlank } from "@phosphor-icons/react/CalendarBlank";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Folder } from "@phosphor-icons/react/Folder";
import { Funnel } from "@phosphor-icons/react/Funnel";
import { Lightning } from "@phosphor-icons/react/Lightning";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { Plus } from "@phosphor-icons/react/Plus";
import { Stack } from "@phosphor-icons/react/Stack";
import { Tray } from "@phosphor-icons/react/Tray";
import { UserCircle } from "@phosphor-icons/react/UserCircle";
import { CyclesView } from "./cycles-view.tsx";
import { IssueTracker, IssueViewState, type IssueView } from "./issue-views.tsx";
import { LiveProjectsPage, QuickCreateTaskDialog } from "./live-web.tsx";
import { MilestonesView } from "./milestones-view.tsx";
import { ProjectPortfolio } from "./project-portfolio.tsx";
import { DeadlineView, TaskCalendar } from "./task-calendar.tsx";
import { TriageView } from "./triage-view.tsx";
import { localDate } from "./use-task-query.ts";
import { defaultWorkflow } from "./workflow-web.ts";
import "./projects.css";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const QUICK_CREATE_EVENT = "owneverything:projects-quick-create";

const WorkspaceView = z.object({
  surface: z
    .enum([
      "workspace",
      "triage",
      "my_issues",
      "active",
      "backlog",
      "cycles",
      "views",
      "milestones",
      "portfolio",
      "calendar",
    ])
    .default("workspace"),
  projectId: z.uuid().optional(),
  projectScopedCycles: z.boolean().optional(),
  issues: IssueViewState.default(() =>
    IssueViewState.parse({ layout: "board" }),
  ),
  deadline: DeadlineView.default(() => DeadlineView.parse({})),
  portfolio: ProjectPortfolioFilters.default({
    query: "",
    status: "active",
    ownership: "any",
    overdueOnly: false,
  }),
});

type ViewState = z.infer<typeof WorkspaceView>;
type Project = z.infer<typeof ProjectRecord>;
type Member = z.infer<typeof WorkspaceMember>;
type Label = z.infer<typeof LabelRecord>;
type Cycle = z.infer<typeof ProjectCycle>;
type SavedView = z.infer<typeof TaskSavedView>;
type Row = z.infer<typeof TaskSearchResult>["rows"][number];

const workspaceViews = [
  ["triage", "Triage", Tray],
  ["my_issues", "My tasks", UserCircle],
  ["active", "Active", Lightning],
  ["backlog", "Backlog", Stack],
  ["cycles", "Cycles", ListChecks],
  ["views", "Views", Funnel],
  ["portfolio", "Project portfolio", Folder],
  ["calendar", "Deadline calendar", CalendarBlank],
] as const;

export function ProjectWorkspace(
  props: ModulePageProps & { actions: ActionClient },
) {
  const { actions, Dialog = "dialog" } = props;
  const parsed = WorkspaceView.safeParse(props.viewState?.value);
  const [view, setView] = useState<ViewState>(() =>
    parsed.success ? parsed.data : WorkspaceView.parse({}),
  );
  const linkKey = JSON.stringify(props.viewState?.value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    const next = WorkspaceView.safeParse(props.viewState?.value);
    if (next.success) setView(next.data);
  }, [linkKey]);
  useEffect(() => () => clearTimeout(timer.current), []);

  function change(next: ViewState, delay = 0) {
    setView(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(
      () => props.viewState?.replace(JSON.parse(JSON.stringify(next))),
      delay,
    );
  }

  const canWrite = actions.permissions.includes("project:write");
  const canRead = actions.permissions.includes("project:read");

  const [projects, setProjects] = useState<Project[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [labels, setLabels] = useState<Label[]>([]);
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [pendingTriageCount, setPendingTriageCount] = useState(0);
  const [projectsExpanded, setProjectsExpanded] = useState(true);
  const [expandedProjectId, setExpandedProjectId] = useState<string>("");
  const [metaRevision, setMetaRevision] = useState(0);
  const [externalRevision, setExternalRevision] = useState(0);
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [quickCreateProjectId, setQuickCreateProjectId] = useState<
    string | undefined
  >(undefined);
  const [openNewProjectToken, setOpenNewProjectToken] = useState(0);

  const [surfaceIssueView, setSurfaceIssueView] = useState<IssueView>(() =>
    IssueViewState.parse({ layout: "list" }),
  );

  // Load workspace metadata for sidebar & cross-project Linear surfaces.
  const loadWorkspaceMeta = useCallback(async () => {
    if (!canRead) return;
    const today = localDate();
    const listAllProjects = async (): Promise<Project[]> => {
      const all: Project[] = [];
      let after: string | undefined;
      let pages = 0;
      do {
        const page = z.array(ProjectRecord).parse(
          await actions.execute("projects.project.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        all.push(...page);
        after = page.length === 100 ? page.at(-1)?.id : undefined;
        pages += 1;
      } while (after && pages < 20);
      if (view.projectId && !all.some((p) => p.id === view.projectId)) {
        try {
          const current = ProjectRecord.parse(
            await actions.execute("projects.project.get", {
              id: view.projectId,
            }),
          );
          all.unshift(current);
        } catch {
          // Ignore unavailable projectId from stale deep link.
        }
      }
      return all;
    };
    const [projectRows, labelRows, cycleRows, triagePage, memberRows] =
      await Promise.all([
        listAllProjects().catch(() => [] as Project[]),
        actions
          .execute("projects.label.list", { limit: 100, includeArchived: true })
          .then((v) => z.array(LabelRecord).parse(v))
          .catch(() => [] as Label[]),
        actions
          .execute("projects.cycle.list", { limit: 100 })
          .then((v) => z.array(ProjectCycle).parse(v))
          .catch(() => [] as Cycle[]),
        actions
          .execute("projects.task.search", {
            triageState: "pending",
            includeCompleted: true,
            limit: 100,
            today,
          })
          .then((v) => TaskSearchResult.parse(v).rows.length)
          .catch(() => 0),
        actions.permissions.includes("member:read")
          ? actions
              .execute("workspace.member.list", { limit: 100 })
              .then((v) => z.array(WorkspaceMember).parse(v))
              .catch(() => [] as Member[])
          : Promise.resolve([] as Member[]),
      ]);
    setProjects(projectRows);
    setLabels(labelRows);
    setCycles(cycleRows);
    setPendingTriageCount(triagePage);
    setMembers(memberRows);
    setExpandedProjectId((prev) => prev || view.projectId || projectRows[0]?.id || "");
  }, [actions, canRead, view.projectId]);

  useEffect(() => {
    void loadWorkspaceMeta();
  }, [loadWorkspaceMeta, metaRevision, props.records?.revision]);

  useEffect(() => {
    if (view.projectId) {
      setExpandedProjectId(view.projectId);
    }
  }, [view.projectId]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setMetaRevision((v) => v + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  // Global quick-create via ?quickCreate=1 or custom event.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("quickCreate") === "1" && canWrite) {
      params.delete("quickCreate");
      const query = params.toString();
      const nextUrl =
        window.location.pathname +
        (query ? `?${query}` : "") +
        window.location.hash;
      window.history.replaceState(window.history.state, "", nextUrl);
      setQuickCreateProjectId(view.projectId ?? projects[0]?.id);
      setQuickCreateOpen(true);
    }
  }, [canWrite, projects, view.projectId]);

  useEffect(() => {
    const onQuickCreate = () => {
      if (!canWrite) return;
      setQuickCreateProjectId(view.projectId ?? projects[0]?.id);
      setQuickCreateOpen(true);
    };
    window.addEventListener(QUICK_CREATE_EVENT, onQuickCreate);
    return () => {
      window.removeEventListener(QUICK_CREATE_EVENT, onQuickCreate);
    };
  }, [canWrite, projects, view.projectId]);

  const activeCycle = useMemo(
    () => cycles.find((c) => c.status === "active") ?? null,
    [cycles],
  );
  const excludeBacklogFilter = useCallback(
    (row: Row) => row.statusCategory !== "backlog",
    [],
  );

  const selectedProjectId = view.projectId ?? projects[0]?.id ?? "";

  const navigation = (
    <nav className="project-sidebar side-nav-group" aria-label="Project views">
      <p className="side-nav-label">Workspace</p>
      {workspaceViews.map(([surface, label, Icon]) => {
        const current =
          view.surface === surface &&
          !(surface === "cycles" && view.projectScopedCycles);
        return (
          <button
            key={surface}
            type="button"
            className="side-nav-item"
            aria-current={current ? "page" : undefined}
            onClick={() => {
              change({
                ...view,
                surface,
                ...(surface === "cycles" ? { projectScopedCycles: false } : {}),
              });
              props.navigation?.close();
            }}
          >
            <Icon size={16} aria-hidden="true" />
            <span>{label}</span>
            {surface === "triage" && pendingTriageCount > 0 && (
              <span className="project-sidebar-badge side-nav-count">
                {pendingTriageCount}
              </span>
            )}
          </button>
        );
      })}

      <div className="project-sidebar-projects">
        <div className="project-sidebar-section-head">
          <button
            type="button"
            className="project-sidebar-section-toggle"
            aria-expanded={projectsExpanded}
            onClick={() => setProjectsExpanded((v) => !v)}
          >
            {projectsExpanded ? (
              <CaretDown size={12} aria-hidden="true" />
            ) : (
              <CaretRight size={12} aria-hidden="true" />
            )}
            <span>Projects</span>
          </button>
          {canWrite && (
            <button
              type="button"
              className="side-nav-add"
              aria-label="New project"
              title="New project"
              onClick={() => {
                change({ ...view, surface: "workspace" });
                setOpenNewProjectToken((n) => n + 1);
                props.navigation?.close();
              }}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        {projectsExpanded && (
          <div className="project-sidebar-tree">
            {projects.map((p) => {
              const isCurrentProject = selectedProjectId === p.id;
              const isOpen = expandedProjectId === p.id;
              const scopedCycles =
                view.surface === "cycles" && view.projectScopedCycles;
              const inProject =
                isCurrentProject &&
                (view.surface === "workspace" ||
                  view.surface === "milestones" ||
                  scopedCycles);
              return (
                <div key={p.id} className="project-sidebar-node">
                  <button
                    type="button"
                    className={`side-nav-item project-sidebar-project${inProject ? " selected" : ""}`}
                    aria-expanded={isOpen}
                    onClick={() => {
                      setExpandedProjectId(isOpen ? "" : p.id);
                      change({
                        ...view,
                        surface: "workspace",
                        projectId: p.id,
                      });
                    }}
                  >
                    <span className="project-dot" aria-hidden="true" />
                    <span>{p.name}</span>
                  </button>
                  {isOpen && (
                    <div className="project-sidebar-subitems">
                      <button
                        type="button"
                        aria-label={`${p.name} tasks`}
                        className="side-nav-item"
                        aria-current={
                          view.surface === "workspace" && isCurrentProject
                            ? "page"
                            : undefined
                        }
                        onClick={() => {
                          change({
                            ...view,
                            surface: "workspace",
                            projectId: p.id,
                          });
                          props.navigation?.close();
                        }}
                      >
                        Tasks
                      </button>
                      <button
                        type="button"
                        aria-label={`${p.name} cycles`}
                        className="side-nav-item"
                        aria-current={
                          scopedCycles && isCurrentProject ? "page" : undefined
                        }
                        onClick={() => {
                          change({
                            ...view,
                            surface: "cycles",
                            projectId: p.id,
                            projectScopedCycles: true,
                          });
                          props.navigation?.close();
                        }}
                      >
                        Cycles
                      </button>
                      <button
                        type="button"
                        aria-label={`${p.name} milestones`}
                        className="side-nav-item"
                        aria-current={
                          view.surface === "milestones" && isCurrentProject
                            ? "page"
                            : undefined
                        }
                        onClick={() => {
                          change({
                            ...view,
                            surface: "milestones",
                            projectId: p.id,
                          });
                          props.navigation?.close();
                        }}
                      >
                        Milestones
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </nav>
  );

  function openQuickCreate(projectId?: string) {
    setQuickCreateProjectId(projectId ?? selectedProjectId ?? projects[0]?.id);
    setQuickCreateOpen(true);
  }

  // The cross-project task views share one tracker configuration.
  const tracker = {
    actions,
    Dialog,
    workflow: defaultWorkflow,
    members,
    labels,
    cycles,
    view: surfaceIssueView,
    change: setSurfaceIssueView,
    revision: externalRevision + (props.records?.revision ?? 0),
    openTask: (task: Row) =>
      props.records?.open({ module: "projects", type: "task", id: task.id }),
    onCreate: () => openQuickCreate(),
  };
  const newTask = canWrite && projects.length > 0 && (
    <button type="button" className="primary" onClick={() => openQuickCreate()}>
      <Plus size={14} weight="bold" aria-hidden="true" />
      New task
    </button>
  );
  const showCycles = () =>
    change({ ...view, surface: "cycles", projectScopedCycles: false });

  return (
    <>
      {props.navigation ? props.navigation.render(navigation) : navigation}

      {view.surface === "triage" ? (
        <TriageView
          actions={actions}
          records={props.records}
          members={members}
          onChanged={() => {
            setMetaRevision((v) => v + 1);
            setExternalRevision((v) => v + 1);
          }}
        />
      ) : view.surface === "cycles" ? (
        <CyclesView
          actions={actions}
          records={props.records}
          Dialog={Dialog}
          members={members}
          labels={labels}
          {...(view.projectScopedCycles && selectedProjectId
            ? {
                projectId: selectedProjectId,
                projectName:
                  projects.find((p) => p.id === selectedProjectId)?.name ?? "",
              }
            : {})}
          onCreateTask={() => openQuickCreate()}
          onCyclesChanged={() => setMetaRevision((v) => v + 1)}
        />
      ) : view.surface === "milestones" ? (
        <MilestonesView
          actions={actions}
          records={props.records}
          Dialog={Dialog}
          confirm={props.confirm}
          projects={projects}
          projectId={selectedProjectId}
          onSelectProject={(projectId) => change({ ...view, projectId })}
          members={members}
          labels={labels}
          onCreateTask={() => openQuickCreate(selectedProjectId)}
        />
      ) : view.surface === "my_issues" ? (
        <section className="module-page" aria-labelledby="my-tasks-title">
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="my-tasks-title">My tasks</h1>
            </div>
            <div className="toolbar-actions">{newTask}</div>
          </header>
          <IssueTracker
            key="surface:my_issues"
            {...tracker}
            lockedFilters={{ assignment: "mine", includeTriage: false }}
            emptyTitle="No tasks assigned to you"
          />
        </section>
      ) : view.surface === "active" ? (
        <section className="module-page" aria-labelledby="active-title">
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="active-title">
                {activeCycle ? `Active · ${activeCycle.name}` : "Active"}
              </h1>
              {activeCycle && (
                <span className="view-header-meta">
                  <time dateTime={activeCycle.startDate}>
                    {formatDay(activeCycle.startDate)}
                  </time>{" "}
                  –{" "}
                  <time dateTime={activeCycle.endDate}>
                    {formatDay(activeCycle.endDate)}
                  </time>{" "}
                  · {activeCycle.completedTasks} of {activeCycle.totalTasks}{" "}
                  done
                </span>
              )}
            </div>
            <div className="toolbar-actions">
              <button type="button" className="quiet" onClick={showCycles}>
                Cycles
              </button>
              {newTask}
            </div>
          </header>
          {!activeCycle && (
            <div className="notice" role="region" aria-label="No active cycle">
              <span>
                <strong>No cycle is active.</strong> These are the open tasks
                outside the backlog.
              </span>
              {canWrite && (
                <button type="button" className="quiet" onClick={showCycles}>
                  Start a cycle
                </button>
              )}
            </div>
          )}
          <IssueTracker
            key={`surface:active:${activeCycle?.id ?? "fallback"}`}
            {...tracker}
            lockedFilters={
              activeCycle
                ? { cycleId: activeCycle.id, includeTriage: false }
                : { includeCompleted: false, includeTriage: false }
            }
            {...(!activeCycle ? { clientFilter: excludeBacklogFilter } : {})}
            emptyTitle={
              activeCycle
                ? "No tasks in the active cycle yet"
                : "No open tasks outside the backlog"
            }
          />
        </section>
      ) : view.surface === "backlog" ? (
        <section className="module-page" aria-labelledby="backlog-title">
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="backlog-title">Backlog</h1>
            </div>
            <div className="toolbar-actions">{newTask}</div>
          </header>
          <IssueTracker
            key="surface:backlog"
            {...tracker}
            lockedFilters={{
              statusCategory: "backlog",
              includeTriage: false,
            }}
            emptyTitle="The backlog is empty"
          />
        </section>
      ) : view.surface === "views" ? (
        <SavedViewsSurface
          actions={actions}
          Dialog={Dialog}
          confirm={props.confirm}
          records={props.records}
          members={members}
          labels={labels}
          cycles={cycles}
          revision={externalRevision}
          onCreateTask={() => openQuickCreate()}
        />
      ) : view.surface === "calendar" ? (
        <TaskCalendar
          actions={actions}
          records={props.records}
          view={view.deadline}
          change={(deadline) => change({ ...view, deadline }, 240)}
        />
      ) : view.surface === "portfolio" ? (
        <ProjectPortfolio
          actions={actions}
          records={props.records}
          Dialog={Dialog}
          members={members}
          filters={view.portfolio}
          change={(portfolio) => change({ ...view, portfolio }, 240)}
          openProject={(projectId) =>
            change({ ...view, surface: "workspace", projectId })
          }
        />
      ) : (
        <LiveProjectsPage
          {...props}
          {...(view.projectId ? { initialProjectId: view.projectId } : {})}
          issueView={view.issues}
          onIssueViewChange={(issues) => change({ ...view, issues }, 240)}
          onProjectSelected={(projectId) => {
            if (projectId !== view.projectId) change({ ...view, projectId });
          }}
          onQuickCreateTask={(pid) => openQuickCreate(pid)}
          externalRevision={externalRevision}
          openNewProjectToken={openNewProjectToken}
        />
      )}

      <QuickCreateTaskDialog
        actions={actions}
        Dialog={Dialog}
        open={quickCreateOpen}
        onClose={() => setQuickCreateOpen(false)}
        projects={projects}
        {...(quickCreateProjectId ? { defaultProjectId: quickCreateProjectId } : {})}
        members={members}
        cycles={cycles}
        onCreated={() => {
          setExternalRevision((v) => v + 1);
          setMetaRevision((v) => v + 1);
        }}
      />
    </>
  );
}

function SavedViewsSurface({
  actions,
  Dialog,
  confirm,
  records,
  members,
  labels,
  cycles,
  revision,
  onCreateTask,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
  confirm: ModulePageProps["confirm"];
  records: ModulePageProps["records"];
  members: Member[];
  labels: Label[];
  cycles: Cycle[];
  revision: number;
  onCreateTask(): void;
}) {
  const canWrite = actions.permissions.includes("project:write");
  const [views, setViews] = useState<SavedView[]>([]);
  const [issueView, setIssueView] = useState<IssueView>(() =>
    IssueViewState.parse({ layout: "list" }),
  );
  const [viewName, setViewName] = useState("");
  const [naming, setNaming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const current = views.find((saved) => saved.id === issueView.viewId);

  const loadViews = useCallback(async () => {
    try {
      const list = z.array(TaskSavedView).parse(
        await actions.execute("projects.taskView.list", { limit: 100 }),
      );
      setViews(list);
    } catch {
      setViews([]);
    }
  }, [actions]);

  useEffect(() => {
    void loadViews();
  }, [loadViews, revision]);

  async function saveCurrentView() {
    const trimmed = viewName.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const created = TaskSavedView.parse(
        await actions.execute(
          "projects.taskView.create",
          { name: trimmed, filters: issueView.filters },
          crypto.randomUUID(),
        ),
      );
      setViews((prev) => [...prev, created]);
      setViewName("");
      setNaming(false);
      setIssueView((prev) => ({ ...prev, viewId: created.id }));
      setNotice(`Saved view “${created.name}”.`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save view");
    } finally {
      setSaving(false);
    }
  }

  async function deleteView(view: SavedView) {
    if (saving) return;
    if (
      !(await confirm?.({
        title: "Delete saved view",
        message: `Delete “${view.name}”? Tasks stay in place.`,
        confirmLabel: "Delete saved view",
        tone: "danger",
      }))
    )
      return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await actions.execute(
        "projects.taskView.delete",
        { id: view.id, expectedVersion: view.version },
        crypto.randomUUID(),
      );
      setViews((prev) => prev.filter((v) => v.id !== view.id));
      if (issueView.viewId === view.id) {
        setIssueView((prev) => ({ ...prev, viewId: undefined }));
      }
      setNotice(`Deleted view “${view.name}”.`);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Unable to delete view",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="module-page" aria-labelledby="views-title">
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="views-title">Views</h1>
        </div>
        <div className="toolbar-actions">
          {canWrite && (
            <button type="button" className="primary" onClick={onCreateTask}>
              <Plus size={14} weight="bold" aria-hidden="true" />
              New task
            </button>
          )}
        </div>
      </header>

      <div className="view-toolbar projects-views-toolbar">
        <div className="view-tabs" role="group" aria-label="Saved views">
          <button
            type="button"
            className={`view-tab${issueView.viewId ? "" : " active"}`}
            aria-pressed={!issueView.viewId}
            onClick={() =>
              setIssueView((prev) => ({
                ...prev,
                viewId: undefined,
                filters: TaskQueryFilters.parse({ includeCompleted: true }),
              }))
            }
          >
            All tasks
          </button>
          {views.map((saved) => (
            <button
              key={saved.id}
              type="button"
              className={`view-tab${issueView.viewId === saved.id ? " active" : ""}`}
              aria-pressed={issueView.viewId === saved.id}
              onClick={() =>
                setIssueView((prev) => ({
                  ...prev,
                  viewId: saved.id,
                  filters: saved.filters,
                }))
              }
            >
              {saved.name}
            </button>
          ))}
        </div>
        <div className="view-toolbar-group">
          <Popover
            role="dialog"
            ariaLabel="Save view"
            align="end"
            open={naming}
            onOpenChange={(open) => {
              setNaming(open);
              if (open) setError("");
            }}
            trigger={
              <button type="button" className="quiet">
                Save view
              </button>
            }
          >
            <form
              className="projects-popover-form"
              onSubmit={(event) => {
                event.preventDefault();
                void saveCurrentView();
              }}
            >
              <label>
                View name
                <input
                  aria-label="New saved view name"
                  maxLength={60}
                  required
                  value={viewName}
                  onChange={(event) => setViewName(event.target.value)}
                />
              </label>
              <p className="record-caption">
                Saves the current filters. Only you see your saved views.
              </p>
              {error && (
                <p role="alert" className="notice danger">
                  {error}
                </p>
              )}
              <div className="projects-popover-actions">
                <button
                  type="button"
                  className="quiet"
                  disabled={saving}
                  onClick={() => setNaming(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={!viewName.trim() || saving}
                >
                  Save view
                </button>
              </div>
            </form>
          </Popover>
          {current && (
            <button
              type="button"
              className="quiet danger"
              aria-label={`Delete view ${current.name}`}
              disabled={saving}
              onClick={() => void deleteView(current)}
            >
              Delete view
            </button>
          )}
        </div>
      </div>

      {error && !naming && (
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

      <IssueTracker
        key="surface:views"
        actions={actions}
        Dialog={Dialog}
        workflow={defaultWorkflow}
        members={members}
        labels={labels}
        cycles={cycles}
        view={issueView}
        change={setIssueView}
        revision={revision + (records?.revision ?? 0)}
        savedViewPicker={false}
        openTask={(task) =>
          records?.open({ module: "projects", type: "task", id: task.id })
        }
        onCreate={onCreateTask}
      />
    </section>
  );
}
