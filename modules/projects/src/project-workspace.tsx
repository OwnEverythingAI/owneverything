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
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { CalendarBlank } from "@phosphor-icons/react/CalendarBlank";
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
    (row: z.infer<typeof TaskSearchResult>["rows"][number]) =>
      row.statusCategory !== "backlog",
    [],
  );

  const selectedProjectId = view.projectId ?? projects[0]?.id ?? "";

  const navigation = (
    <nav className="project-surface-navigation project-sidebar side-nav-group" aria-label="Project views">
      <p className="side-nav-label">Workspace</p>
      <button
        type="button"
        className={`side-nav-item${view.surface === "triage" ? " active selected" : ""}`}
        aria-pressed={view.surface === "triage"}
        onClick={() => {
          change({ ...view, surface: "triage" });
          props.navigation?.close();
        }}
      >
        <Tray size={16} aria-hidden="true" />
        <span>Triage</span>
        {pendingTriageCount > 0 && (
          <span className="project-sidebar-badge side-nav-count">{pendingTriageCount}</span>
        )}
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "my_issues" ? " active selected" : ""}`}
        aria-pressed={view.surface === "my_issues"}
        onClick={() => {
          change({ ...view, surface: "my_issues" });
          props.navigation?.close();
        }}
      >
        <UserCircle size={16} aria-hidden="true" />
        <span>My Issues</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "active" ? " active selected" : ""}`}
        aria-pressed={view.surface === "active"}
        onClick={() => {
          change({ ...view, surface: "active" });
          props.navigation?.close();
        }}
      >
        <Lightning size={16} aria-hidden="true" />
        <span>Active</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "backlog" ? " active selected" : ""}`}
        aria-pressed={view.surface === "backlog"}
        onClick={() => {
          change({ ...view, surface: "backlog" });
          props.navigation?.close();
        }}
      >
        <Stack size={16} aria-hidden="true" />
        <span>Backlog</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "cycles" && !view.projectScopedCycles ? " active selected" : ""}`}
        aria-pressed={view.surface === "cycles" && !view.projectScopedCycles}
        onClick={() => {
          change({ ...view, surface: "cycles", projectScopedCycles: false });
          props.navigation?.close();
        }}
      >
        <ListChecks size={16} aria-hidden="true" />
        <span>Cycles</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "views" ? " active selected" : ""}`}
        aria-pressed={view.surface === "views"}
        onClick={() => {
          change({ ...view, surface: "views" });
          props.navigation?.close();
        }}
      >
        <Funnel size={16} aria-hidden="true" />
        <span>Views</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "portfolio" ? " active selected" : ""}`}
        aria-pressed={view.surface === "portfolio"}
        onClick={() => {
          change({ ...view, surface: "portfolio" });
          props.navigation?.close();
        }}
      >
        <Folder size={16} aria-hidden="true" />
        <span>Project portfolio</span>
      </button>
      <button
        type="button"
        className={`side-nav-item${view.surface === "calendar" ? " active selected" : ""}`}
        aria-pressed={view.surface === "calendar"}
        onClick={() => {
          change({ ...view, surface: "calendar" });
          props.navigation?.close();
        }}
      >
        <CalendarBlank size={16} aria-hidden="true" />
        <span>Deadline calendar</span>
      </button>

      <div className="project-sidebar-projects">
        <div className="project-sidebar-section-head">
          <button
            type="button"
            className="project-sidebar-section-toggle"
            aria-expanded={projectsExpanded}
            onClick={() => setProjectsExpanded((v) => !v)}
          >
            {projectsExpanded ? (
              <CaretDown size={12} />
            ) : (
              <CaretRight size={12} />
            )}
            <span>Projects</span>
          </button>
          {canWrite && (
            <button
              type="button"
              className="project-sidebar-add"
              aria-label="New project"
              title="New project"
              onClick={() => {
                change({ ...view, surface: "workspace" });
                setOpenNewProjectToken((n) => n + 1);
                props.navigation?.close();
              }}
            >
              <Plus size={13} />
            </button>
          )}
        </div>
        {projectsExpanded && (
          <div className="project-sidebar-tree">
            {projects.map((p) => {
              const isCurrentProject = selectedProjectId === p.id;
              const isOpen = expandedProjectId === p.id;
              return (
                <div key={p.id} className="project-sidebar-node">
                  <button
                    type="button"
                    className={`side-nav-item project-sidebar-project${isCurrentProject && view.surface === "workspace" ? " active selected" : ""}`}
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
                    <span className="project-sidebar-project-name">
                      {p.name}
                    </span>
                  </button>
                  {isOpen && (
                    <div className="project-sidebar-subitems">
                      <button
                        type="button"
                        aria-label={`${p.name} issues`}
                        className={`side-nav-item${view.surface === "workspace" && isCurrentProject ? " active selected" : ""}`}
                        onClick={() => {
                          change({
                            ...view,
                            surface: "workspace",
                            projectId: p.id,
                          });
                          props.navigation?.close();
                        }}
                      >
                        Issues
                      </button>
                      <button
                        type="button"
                        aria-label={`${p.name} cycles`}
                        className={`side-nav-item${view.surface === "cycles" && view.projectScopedCycles && isCurrentProject ? " active selected" : ""}`}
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
                        className={`side-nav-item${view.surface === "milestones" && isCurrentProject ? " active selected" : ""}`}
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
            ? { projectId: selectedProjectId }
            : {})}
          onCreateTask={() => openQuickCreate()}
          onCyclesChanged={() => setMetaRevision((v) => v + 1)}
        />
      ) : view.surface === "milestones" ? (
        <MilestonesView
          actions={actions}
          records={props.records}
          Dialog={Dialog}
          projects={projects}
          projectId={selectedProjectId}
          onSelectProject={(projectId) => change({ ...view, projectId })}
          members={members}
          labels={labels}
          onCreateTask={() => openQuickCreate(selectedProjectId)}
        />
      ) : view.surface === "my_issues" ? (
        <section className="module-page" aria-labelledby="my-issues-title">
          <div className="page-heading">
            <div>
              <h1 id="my-issues-title">My Issues</h1>
              <p>Issues assigned to you across all workspace projects.</p>
            </div>
            {canWrite && projects.length > 0 && (
              <button
                type="button"
                className="primary"
                onClick={() => openQuickCreate()}
              >
                <Plus size={16} />
                New issue
              </button>
            )}
          </div>
          <IssueTracker
            key="surface:my_issues"
            actions={actions}
            Dialog={Dialog}
            workflow={defaultWorkflow}
            members={members}
            labels={labels}
            cycles={cycles}
            view={surfaceIssueView}
            change={setSurfaceIssueView}
            revision={externalRevision + (props.records?.revision ?? 0)}
            lockedFilters={{ assignment: "mine", includeTriage: false }}
            openTask={(task) =>
              props.records?.open({
                module: "projects",
                type: "task",
                id: task.id,
              })
            }
            onCreate={() => openQuickCreate()}
            emptyMessage="No issues assigned to you yet."
          />
        </section>
      ) : view.surface === "active" ? (
        <section className="module-page" aria-labelledby="active-title">
          <div className="page-heading">
            <div>
              <h1 id="active-title">
                {activeCycle ? `Active · ${activeCycle.name}` : "Active"}
              </h1>
              <p>
                {activeCycle
                  ? `${activeCycle.startDate} – ${activeCycle.endDate} · ${activeCycle.completedTasks} of ${activeCycle.totalTasks} done`
                  : "Open, non-backlog issues currently in flight across the workspace."}
              </p>
            </div>
            <div className="toolbar-actions">
              <button
                type="button"
                className="quiet"
                onClick={() =>
                  change({ ...view, surface: "cycles", projectScopedCycles: false })
                }
              >
                Cycles
              </button>
              {canWrite && projects.length > 0 && (
                <button
                  type="button"
                  className="primary"
                  onClick={() => openQuickCreate()}
                >
                  <Plus size={16} />
                  New issue
                </button>
              )}
            </div>
          </div>
          {!activeCycle && (
            <div className="empty-cycle-callout" role="region" aria-label="No active cycle">
              <div>
                <strong>No cycle is currently active</strong>
                <p>
                  Showing open non-backlog issues. Start a cycle to focus sprint
                  delivery and track cycle progress.
                </p>
              </div>
              {canWrite && (
                <button
                  type="button"
                  onClick={() =>
                    change({
                      ...view,
                      surface: "cycles",
                      projectScopedCycles: false,
                    })
                  }
                >
                  Start a cycle
                </button>
              )}
            </div>
          )}
          <IssueTracker
            key={`surface:active:${activeCycle?.id ?? "fallback"}`}
            actions={actions}
            Dialog={Dialog}
            workflow={defaultWorkflow}
            members={members}
            labels={labels}
            cycles={cycles}
            view={surfaceIssueView}
            change={setSurfaceIssueView}
            revision={externalRevision + (props.records?.revision ?? 0)}
            lockedFilters={
              activeCycle
                ? { cycleId: activeCycle.id, includeTriage: false }
                : { includeCompleted: false, includeTriage: false }
            }
            {...(!activeCycle ? { clientFilter: excludeBacklogFilter } : {})}
            openTask={(task) =>
              props.records?.open({
                module: "projects",
                type: "task",
                id: task.id,
              })
            }
            onCreate={() => openQuickCreate()}
            emptyMessage={
              activeCycle
                ? "No issues in the active cycle yet."
                : "No open non-backlog issues."
            }
          />
        </section>
      ) : view.surface === "backlog" ? (
        <section className="module-page" aria-labelledby="backlog-title">
          <div className="page-heading">
            <div>
              <h1 id="backlog-title">Backlog</h1>
              <p>Planned work waiting to be scheduled into a cycle.</p>
            </div>
            {canWrite && projects.length > 0 && (
              <button
                type="button"
                className="primary"
                onClick={() => openQuickCreate()}
              >
                <Plus size={16} />
                New issue
              </button>
            )}
          </div>
          <IssueTracker
            key="surface:backlog"
            actions={actions}
            Dialog={Dialog}
            workflow={defaultWorkflow}
            members={members}
            labels={labels}
            cycles={cycles}
            view={surfaceIssueView}
            change={setSurfaceIssueView}
            revision={externalRevision + (props.records?.revision ?? 0)}
            lockedFilters={{
              statusCategory: "backlog",
              includeTriage: false,
            }}
            openTask={(task) =>
              props.records?.open({
                module: "projects",
                type: "task",
                id: task.id,
              })
            }
            onCreate={() => openQuickCreate()}
            emptyMessage="No backlog issues."
          />
        </section>
      ) : view.surface === "views" ? (
        <SavedViewsSurface
          actions={actions}
          Dialog={Dialog}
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
  records,
  members,
  labels,
  cycles,
  revision,
  onCreateTask,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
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
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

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
      setIssueView((prev) => ({ ...prev, viewId: created.id }));
      setNotice(`Saved view "${created.name}".`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to save view");
    } finally {
      setSaving(false);
    }
  }

  async function deleteView(view: SavedView) {
    if (saving) return;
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
      setNotice(`Deleted view "${view.name}".`);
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
      <div className="page-heading">
        <div>
          <h1 id="views-title">Views</h1>
          <p>Saved cross-project filter presets for your workspace.</p>
        </div>
        {canWrite && (
          <button type="button" className="primary" onClick={onCreateTask}>
            <Plus size={16} />
            New issue
          </button>
        )}
      </div>

      <div className="saved-views-bar">
        <div className="saved-views-chips">
          <button
            type="button"
            className={!issueView.viewId ? "active" : ""}
            onClick={() =>
              setIssueView((prev) => ({
                ...prev,
                viewId: undefined,
                filters: TaskQueryFilters.parse({ includeCompleted: true }),
              }))
            }
          >
            All issues
          </button>
          {views.map((saved) => (
            <span key={saved.id} className="saved-view-chip">
              <button
                type="button"
                className={issueView.viewId === saved.id ? "active" : ""}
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
              <button
                type="button"
                className="quiet danger"
                aria-label={`Delete view ${saved.name}`}
                onClick={() => void deleteView(saved)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
        <form
          className="saved-views-create"
          onSubmit={(event) => {
            event.preventDefault();
            void saveCurrentView();
          }}
        >
          <input
            aria-label="New saved view name"
            placeholder="Save current filters as…"
            maxLength={60}
            value={viewName}
            onChange={(event) => setViewName(event.target.value)}
          />
          <button type="submit" disabled={!viewName.trim() || saving}>
            Save view
          </button>
        </form>
      </div>

      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="issue-notice">
          {notice}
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
        openTask={(task) =>
          records?.open({ module: "projects", type: "task", id: task.id })
        }
        onCreate={onCreateTask}
      />
    </section>
  );
}
