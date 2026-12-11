import { Folder } from "@phosphor-icons/react/Folder";
import { Plus } from "@phosphor-icons/react/Plus";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { errorText } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import {
  LabelRecord,
  ProjectCycle,
  ProjectMilestone,
  ProjectRecord,
  TaskRecord,
  WorkspaceCompany,
  WorkspaceMember,
} from "@owneverything/contracts";
import { z } from "zod";
import { AskAi, Owen } from "@owneverything/ui";
import {
  addTasksPrompt,
  planProjectPrompt,
  projectExamples,
  taskExamples,
} from "./ask-ai.ts";
import {
  defaultWorkflow,
  priorityNames,
  sentenceCase,
  useWorkflow,
} from "./workflow-web.ts";
import {
  IssueTracker,
  IssueViewState,
  priorities,
  type IssueView,
} from "./issue-views.tsx";
import { WorkflowEditor } from "./workflow-editor.tsx";
import { LabelManager } from "./label-manager.tsx";

type Project = z.infer<typeof ProjectRecord>;
type Task = z.infer<typeof TaskRecord>;
type Cycle = z.infer<typeof ProjectCycle>;
type Milestone = z.infer<typeof ProjectMilestone>;
type Member = z.infer<typeof WorkspaceMember>;

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const projectStatuses = ["planned", "active", "completed", "archived"] as const;

export function QuickCreateTaskDialog({
  actions,
  Dialog = "dialog",
  open,
  onClose,
  projects,
  defaultProjectId,
  members,
  cycles,
  onCreated,
}: {
  actions: ActionClient;
  Dialog?: ModulePageProps["Dialog"];
  open: boolean;
  onClose(): void;
  projects: Project[];
  defaultProjectId?: string;
  members: Member[];
  cycles: Cycle[];
  onCreated(task: Task): void;
}) {
  const canWrite = actions.permissions.includes("project:write");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const pendingRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const [projectId, setProjectId] = useState(
    defaultProjectId || projects[0]?.id || "",
  );
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState<Task["priority"]>("none");
  const [assigneeId, setAssigneeId] = useState("");
  const [cycleId, setCycleId] = useState("");
  const [milestoneId, setMilestoneId] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [createMore, setCreateMore] = useState(false);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [createdBanner, setCreatedBanner] = useState("");

  const { workflow } = useWorkflow(actions, projectId || undefined);
  const activeWorkflow = workflow ?? defaultWorkflow;
  const selectedProject = projects.find((p) => p.id === projectId);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      const initialPid = defaultProjectId || projects[0]?.id || "";
      setProjectId(initialPid);
      const proj = projects.find((p) => p.id === initialPid);
      setTitle("");
      setDescription("");
      setStatus("");
      setPriority("none");
      setAssigneeId(proj?.ownerId ?? "");
      setCycleId("");
      setMilestoneId("");
      setDueDate("");
      setFormError("");
      setCreatedBanner("");
      pendingRef.current = null;
      dialogRef.current?.showModal();
      requestAnimationFrame(() => titleInputRef.current?.focus());
    } else if (!open && wasOpenRef.current) {
      wasOpenRef.current = false;
    }
  }, [open, defaultProjectId, projects]);

  useEffect(() => {
    if (open && !projectId && projects.length > 0) {
      setProjectId(defaultProjectId || projects[0]!.id);
    }
  }, [open, projectId, defaultProjectId, projects]);

  useEffect(() => {
    if (!open || !projectId) {
      setMilestones([]);
      return;
    }
    let cancelled = false;
    void actions
      .execute("projects.milestone.list", { projectId, limit: 100 })
      .then((value) => {
        if (!cancelled) setMilestones(z.array(ProjectMilestone).parse(value));
      })
      .catch(() => {
        if (!cancelled) setMilestones([]);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, open, projectId]);

  async function submit() {
    if (!canWrite || saving || !projectId) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError("Task title is required.");
      return;
    }
    setSaving(true);
    setFormError("");
    const effectiveStatus = status || activeWorkflow.defaultStatus;
    const input = {
      projectId,
      title: trimmedTitle,
      description,
      status: effectiveStatus,
      priority,
      assigneeId: assigneeId || null,
      dueDate: dueDate || null,
      ...(cycleId ? { cycleId } : {}),
      ...(milestoneId ? { milestoneId } : {}),
    };
    const fingerprint = JSON.stringify(input);
    if (pendingRef.current?.fingerprint !== fingerprint) {
      pendingRef.current = { fingerprint, key: crypto.randomUUID() };
    }
    try {
      const saved = TaskRecord.parse(
        await actions.execute(
          "projects.task.create",
          input,
          pendingRef.current.key,
        ),
      );
      pendingRef.current = null;
      onCreated(saved);
      if (createMore) {
        setTitle("");
        setDescription("");
        setCreatedBanner(`Created ${saved.identifier}`);
        requestAnimationFrame(() => titleInputRef.current?.focus());
      } else {
        onClose();
      }
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <Dialog
      ref={dialogRef}
      aria-labelledby="quick-create-task-title"
      aria-busy={saving}
      onClose={() => {
        if (open) onClose();
      }}
      onCancel={(event) => {
        if (saving) event.preventDefault();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <h2 id="quick-create-task-title">New task</h2>
        {canWrite && (
          <AskAi
            compact
            title="Ask your AI to add it"
            label="Describe the task"
            placeholder={taskExamples[0]}
            prompt={addTasksPrompt.render}
            copiedHint="Copied. Paste it into your AI client. New tasks appear in the project."
          />
        )}
        {createdBanner && (
          <p className="notice success" role="status">
            {createdBanner}
          </p>
        )}
        <fieldset className="record-fields" disabled={saving || !canWrite}>
          {projects.length > 1 && (
            <label>
              Project
              <select
                aria-label="Project"
                value={projectId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setProjectId(nextId);
                  setMilestoneId("");
                  setStatus("");
                  const proj = projects.find((p) => p.id === nextId);
                  if (proj?.ownerId !== undefined) {
                    setAssigneeId(proj.ownerId ?? "");
                  }
                }}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Task title
            <input
              ref={titleInputRef}
              name="title"
              required
              maxLength={200}
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              autoFocus
            />
          </label>
          <label>
            Description
            <textarea
              name="description"
              maxLength={4000}
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <div className="record-field-pair">
            <label>
              Status
              <select
                aria-label="Status"
                name="status"
                value={status || activeWorkflow.defaultStatus}
                onChange={(event) => setStatus(event.target.value)}
              >
                {activeWorkflow.statuses.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Priority
              <select
                aria-label="Priority"
                name="priority"
                value={priority}
                onChange={(event) =>
                  setPriority(event.target.value as Task["priority"])
                }
              >
                {priorities.map((p) => (
                  <option key={p} value={p}>
                    {priorityNames[p]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Assignee
            <select
              aria-label="Assignee"
              name="assigneeId"
              value={assigneeId}
              onChange={(event) => setAssigneeId(event.target.value)}
            >
              <option value="">Unassigned</option>
              {members.map((member) => (
                <option key={member.id} value={member.id}>
                  {member.name}
                </option>
              ))}
              {selectedProject?.ownerId &&
                !members.some((m) => m.id === selectedProject.ownerId) && (
                  <option value={selectedProject.ownerId}>
                    {actions.permissions.includes("member:read")
                      ? "Former member — choose a new assignee"
                      : "Assigned member"}
                  </option>
                )}
            </select>
          </label>
          <div className="record-field-pair">
            <label>
              Cycle
              <select
                aria-label="Cycle"
                name="cycleId"
                value={cycleId}
                onChange={(event) => setCycleId(event.target.value)}
              >
                <option value="">No cycle</option>
                {cycles.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({sentenceCase(c.status)})
                  </option>
                ))}
              </select>
            </label>
            <label>
              Milestone
              <select
                aria-label="Milestone"
                name="milestoneId"
                value={milestoneId}
                onChange={(event) => setMilestoneId(event.target.value)}
              >
                <option value="">No milestone</option>
                {milestones.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label>
            Due date
            <input
              name="dueDate"
              type="date"
              value={dueDate}
              onChange={(event) => setDueDate(event.target.value)}
            />
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={createMore}
              onChange={(event) => setCreateMore(event.target.checked)}
            />
            Create more
          </label>
        </fieldset>
        {formError && (
          <p role="alert" className="form-error">
            {formError}
          </p>
        )}
        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={saving}
            onClick={onClose}
          >
            {canWrite ? "Cancel" : "Close"}
          </button>
          {canWrite && (
            <button className="primary" disabled={saving || !projectId}>
              {saving ? "Saving…" : "Create task"}
            </button>
          )}
        </div>
      </form>
    </Dialog>
  );
}

export function LiveProjectsPage({
  actions,
  records,
  Dialog = "dialog",
  initialProjectId,
  onProjectSelected,
  issueView,
  onIssueViewChange,
  onQuickCreateTask,
  externalRevision = 0,
  openNewProjectToken = 0,
}: ModulePageProps & {
  actions: ActionClient;
  initialProjectId?: string;
  onProjectSelected?(id: string): void;
  issueView?: IssueView;
  onIssueViewChange?(view: IssueView): void;
  onQuickCreateTask?(projectId?: string): void;
  externalRevision?: number;
  openNewProjectToken?: number;
}) {
  const [projects, setProjects] = useState<Project[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [companies, setCompanies] = useState<
    z.infer<typeof WorkspaceCompany>[]
  >([]);
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [selectedId, setSelectedId] = useState(initialProjectId ?? "");
  const [moreProjects, setMoreProjects] = useState(false);
  const [projectAfter, setProjectAfter] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [localView, setLocalView] = useState<IssueView>(() =>
    IssueViewState.parse({ layout: "board" }),
  );
  const view = issueView ?? localView;
  const changeView = (next: IssueView) => {
    setLocalView(next);
    onIssueViewChange?.(next);
  };
  const [taskRevision, setTaskRevision] = useState(0);
  const [workflowRevision, setWorkflowRevision] = useState(0);
  const [labels, setLabels] = useState<z.infer<typeof LabelRecord>[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [labelRevision, setLabelRevision] = useState(0);
  const [editing, setEditing] = useState<
    | { kind: "project"; record: Project | null }
    | { kind: "task"; record: Task | null }
  >({ kind: "project", record: null });
  const [quickCreateOpen, setQuickCreateOpen] = useState(false);
  const [formKey, setFormKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const linkedProject = useRef<string | null>(null);
  const lastNewProjectToken = useRef(openNewProjectToken);

  useEffect(() => {
    const id =
      initialProjectId ??
      new URLSearchParams(window.location.search).get("projectId");
    if (id) {
      linkedProject.current = id;
      selectedRef.current = id;
      setSelectedId(id);
    }
  }, [initialProjectId]);

  useEffect(() => {
    if (openNewProjectToken > lastNewProjectToken.current) {
      lastNewProjectToken.current = openNewProjectToken;
      open({ kind: "project", record: null });
    }
  }, [openNewProjectToken]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "projects") {
        setTaskRevision((v) => v + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  const project = projects.find((p) => p.id === selectedId);
  const loadedWorkflow = useWorkflow(actions, project?.id, workflowRevision);

  useEffect(() => {
    if (!project?.id) {
      setMilestones([]);
      return;
    }
    let cancelled = false;
    void actions
      .execute("projects.milestone.list", { projectId: project.id, limit: 100 })
      .then((value) => {
        if (!cancelled) setMilestones(z.array(ProjectMilestone).parse(value));
      })
      .catch(() => {
        if (!cancelled) setMilestones([]);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, project?.id, taskRevision, externalRevision, records?.revision]);
  const workflow = loadedWorkflow.workflow ?? defaultWorkflow;
  const canWrite = actions.permissions.includes("project:write");
  const memberName = (id: string | null) =>
    id
      ? (members.find((m) => m.id === id)?.name ??
        (actions.permissions.includes("member:read")
          ? "Former member"
          : "Assigned member"))
      : "Unassigned";

  const loadProjects = useCallback(
    async (after?: string) => {
      const result = z.array(ProjectRecord).parse(
        await actions.execute("projects.project.list", {
          limit: 100,
          ...(after ? { after } : {}),
        }),
      );
      const selected = selectedRef.current;
      const selectedProject =
        !after && selected && !result.some((row) => row.id === selected)
          ? ProjectRecord.nullable().parse(
              await actions.execute("projects.project.get", { id: selected }),
            )
          : null;
      if (
        !after &&
        linkedProject.current === selected &&
        !result.some((row) => row.id === selected) &&
        !selectedProject
      ) {
        throw new Error(
          "The linked project is unavailable or you no longer have access.",
        );
      }
      setMoreProjects(result.length === 100);
      setProjectAfter(result.at(-1)?.id);
      setProjects((previous) =>
        after
          ? [
              ...previous.map(
                (row) => result.find((p) => p.id === row.id) ?? row,
              ),
              ...result.filter((row) => !previous.some((p) => p.id === row.id)),
            ]
          : [...result, ...(selectedProject ? [selectedProject] : [])],
      );
      setSelectedId((previous) =>
        !after &&
        previous === selected &&
        !selectedProject &&
        !result.some((p) => p.id === previous)
          ? (result[0]?.id ?? "")
          : previous || result[0]?.id || "",
      );
    },
    [actions],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const rows: z.infer<typeof LabelRecord>[] = [];
      let after: string | undefined;
      do {
        const page = z.array(LabelRecord).parse(
          await actions.execute("projects.label.list", {
            limit: 100,
            includeArchived: true,
            ...(after ? { after } : {}),
          }),
        );
        rows.push(...page);
        after = page.length === 100 ? page.at(-1)?.id : undefined;
      } while (after && !cancelled);
      if (!cancelled) setLabels(rows);
    })().catch(() => {
      if (!cancelled) setLabels([]);
    });
    return () => {
      cancelled = true;
    };
  }, [actions, labelRevision]);

  useEffect(() => {
    let cancelled = false;
    async function options<T extends { id: string }>(
      action: string,
      schema: z.ZodType<T>,
    ) {
      const rows: T[] = [];
      let after: string | undefined;
      do {
        const page = z.array(schema).parse(
          await actions.execute(action, {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        rows.push(...page);
        after = page.length === 100 ? page.at(-1)?.id : undefined;
      } while (after && !cancelled);
      return rows;
    }
    setLoading(true);
    void Promise.all([
      loadProjects(),
      actions.permissions.includes("member:read")
        ? options("workspace.member.list", WorkspaceMember)
        : [],
      actions.permissions.includes("customer:read")
        ? options("workspace.company.list", WorkspaceCompany)
        : [],
      actions
        .execute("projects.cycle.list", { limit: 100 })
        .then((v) => z.array(ProjectCycle).parse(v))
        .catch(() => []),
    ])
      .then(([, people, customers, cycleRows]) => {
        if (!cancelled) {
          setMembers(people);
          setCompanies(customers);
          setCycles(cycleRows);
        }
      })
      .catch((error) => {
        if (!cancelled) setError(errorText(error));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, loadProjects]);

  function open(value: typeof editing) {
    if (records && value.kind === "task" && value.record) {
      records.open({ module: "projects", type: "task", id: value.record.id });
      return;
    }
    if (value.kind === "task" && !value.record) {
      if (onQuickCreateTask) {
        onQuickCreateTask(selectedId || undefined);
      } else {
        setQuickCreateOpen(true);
      }
      return;
    }
    setEditing(value);
    setFormKey((key) => key + 1);
    setFormError("");
    pending.current = null;
  }

  // Show the panel only after the fresh form has rendered. Opening it in the
  // same tick as the state update exposes the previous form for a moment when
  // `open` runs from an effect, and anything typed into it is then discarded.
  useLayoutEffect(() => {
    if (formKey > 0 && dialog.current && !dialog.current.open)
      dialog.current.showModal();
  }, [formKey]);

  async function refresh() {
    setLoading(true);
    setError("");
    try {
      await loadProjects();
      setTaskRevision((value) => value + 1);
      setLabelRevision((value) => value + 1);
      setWorkflowRevision((value) => value + 1);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setLoading(false);
    }
  }

  async function save(form: HTMLFormElement) {
    setSaving(true);
    setFormError("");
    const data = new FormData(form);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    const identity = editing.record
      ? { id: editing.record.id, expectedVersion: editing.record.version }
      : {};
    const input =
      editing.kind === "project"
        ? {
            ...identity,
            name: value("name"),
            description: value("description"),
            companyId: value("companyId") || null,
            ownerId: value("ownerId") || null,
            status: value("status"),
            ...(value("key") ? { key: value("key").toUpperCase() } : {}),
          }
        : {
            ...identity,
            ...(!editing.record ? { projectId: selectedId } : {}),
            title: value("title"),
            description: value("description"),
            status: value("status"),
            assigneeId: value("assigneeId") || null,
            dueDate: value("dueDate") || null,
            priority: value("priority") || "none",
          };
    const action = `projects.${editing.kind}.${editing.record ? "update" : "create"}`;
    const fingerprint = JSON.stringify({ action, input });
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    try {
      const result = await actions.execute(action, input, pending.current.key);
      if (editing.kind === "project") {
        const saved = ProjectRecord.parse(result);
        setProjects((previous) =>
          previous.some((p) => p.id === saved.id)
            ? previous.map((p) => (p.id === saved.id ? saved : p))
            : [saved, ...previous],
        );
        setSelectedId(saved.id);
        onProjectSelected?.(saved.id);
      } else {
        TaskRecord.parse(result);
        setTaskRevision((value) => value + 1);
      }
      pending.current = null;
      dialog.current?.close();
    } catch (error) {
      setFormError(errorText(error));
    } finally {
      setSaving(false);
    }
  }

  const editedProject = editing.kind === "project" ? editing.record : null;
  const editedTask = editing.kind === "task" ? editing.record : null;
  function memberOptions(current: string | null | undefined) {
    return (
      <>
        <option value="">Unassigned</option>
        {members.map((member) => (
          <option key={member.id} value={member.id}>
            {member.name}
          </option>
        ))}
        {current && !members.some((member) => member.id === current) && (
          <option value={current}>
            {actions.permissions.includes("member:read")
              ? "Former member — choose a new assignee"
              : "Assigned member"}
          </option>
        )}
      </>
    );
  }

  const customerName = project?.companyId
    ? (companies.find((c) => c.id === project.companyId)?.name ??
      "Customer project")
    : null;

  return (
    <section
      className="module-page project-detail-workspace"
      aria-labelledby="projects-title"
    >
      <header className="view-header">
        <div className="view-header-title">
          <span className="project-dot" aria-hidden="true" />
          <h1 id="projects-title">{project?.name ?? "Projects"}</h1>
          <select
            className="project-switcher"
            aria-label="Select project"
            title="Switch project"
            value={selectedId}
            disabled={loading || !projects.length}
            onChange={(event) => {
              setSelectedId(event.target.value);
              onProjectSelected?.(event.target.value);
            }}
          >
            {!projects.length && <option value="">No projects yet</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          {project && (
            <span className="project-meta">
              <span className="task-identifier" title="Project key">
                {project.key}
              </span>
              <span>
                {sentenceCase(project.status)} · {memberName(project.ownerId)}
              </span>
              {customerName && (
                <span className="project-customer" title="Customer">
                  {customerName}
                </span>
              )}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) void refresh();
            }}
          >
            Refresh
          </button>
          {moreProjects && (
            <button
              type="button"
              className="quiet"
              aria-disabled={loading}
              aria-busy={loading}
              onClick={async () => {
                if (loading) return;
                setLoading(true);
                try {
                  await loadProjects(projectAfter);
                } catch (error) {
                  setError(errorText(error));
                } finally {
                  setLoading(false);
                }
              }}
            >
              Load more projects
            </button>
          )}
          {project && (
            <>
              <WorkflowEditor
                actions={actions}
                Dialog={Dialog}
                projectId={project.id}
                onPublished={() => setWorkflowRevision((value) => value + 1)}
              />
              <LabelManager
                actions={actions}
                Dialog={Dialog}
                labels={labels}
                onChanged={() => setLabelRevision((value) => value + 1)}
              />
              {canWrite && (
                <button
                  className="quiet"
                  onClick={() => open({ kind: "project", record: project })}
                >
                  Edit project
                </button>
              )}
            </>
          )}
          {canWrite && project && (
            <button
              disabled={loading}
              className="primary"
              onClick={() => open({ kind: "task", record: null })}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              New task
            </button>
          )}
        </div>
      </header>
      {project?.description && (
        <p className="view-description truncate" title={project.description}>
          {project.description}
        </p>
      )}
      {project?.onboarding && (
        <p className="onboarding-note">
          Created from a won deal · {project.onboarding.template.tasks.length}{" "}
          onboarding{" "}
          {project.onboarding.template.tasks.length === 1 ? "task" : "tasks"}
        </p>
      )}
      {error && (
        <p role="alert" className="notice danger projects-view-notice">
          {error}
        </p>
      )}
      {loading && !project ? (
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading projects…
        </p>
      ) : error && !project ? null : !project ? (
        <div className="view-body">
          <div className="empty-state">
            <Folder size={20} aria-hidden="true" />
            <h2>No projects yet</h2>
            <p>
              {canWrite
                ? "A project holds tasks, cycles and milestones. With CRM enabled, a won deal also creates an onboarding project."
                : "Projects appear here when your team creates them."}
            </p>
            {canWrite && (
              <button
                type="button"
                className="primary"
                disabled={loading}
                onClick={() => open({ kind: "project", record: null })}
              >
                Create your first project
              </button>
            )}
          </div>
          {canWrite && (
            <AskAi
              title="Ask your AI to plan it"
              description="Give it a goal, a brief or your notes. Your AI creates the project with its first tasks, and it appears here."
              label="What is the project?"
              placeholder="Describe it in your own words"
              examples={projectExamples}
              prompt={planProjectPrompt.render}
              copiedHint="Copied. Paste it into your AI client. The project appears here."
            />
          )}
        </div>
      ) : (
        <IssueTracker
          key={project.id}
          actions={actions}
          Dialog={Dialog}
          projectId={project.id}
          workflow={workflow}
          members={members}
          labels={labels}
          cycles={cycles}
          milestones={milestones}
          view={view}
          change={changeView}
          revision={
            taskRevision +
            (records?.revision ?? 0) +
            workflowRevision +
            externalRevision
          }
          openTask={(task) => open({ kind: "task", record: task })}
          onCreate={() => open({ kind: "task", record: null })}
        />
      )}
      <QuickCreateTaskDialog
        actions={actions}
        Dialog={Dialog}
        open={quickCreateOpen}
        onClose={() => setQuickCreateOpen(false)}
        projects={projects}
        defaultProjectId={selectedId}
        members={members}
        cycles={cycles}
        onCreated={() => setTaskRevision((value) => value + 1)}
      />
      <Dialog
        aria-busy={saving}
        ref={dialog}
        aria-labelledby="project-dialog-title"
        onCancel={(event) => {
          if (saving) event.preventDefault();
        }}
      >
        <form
          key={formKey}
          onSubmit={(event) => {
            event.preventDefault();
            void save(event.currentTarget);
          }}
        >
          <h2 id="project-dialog-title">
            {canWrite ? (editing.record ? "Edit" : "New") : "View"}{" "}
            {editing.kind}
          </h2>
          {canWrite && !editing.record && editing.kind === "project" && (
            <AskAi
              compact
              title="Ask your AI to plan it"
              label="Describe the project"
              placeholder={projectExamples[0]}
              prompt={planProjectPrompt.render}
              copiedHint="Copied. Paste it into your AI client. The project appears in Projects."
            />
          )}
          <fieldset className="record-fields" disabled={saving || !canWrite}>
            <label>
              {editing.kind === "project" ? "Project name" : "Task title"}
              <input
                name={editing.kind === "project" ? "name" : "title"}
                required
                maxLength={200}
                defaultValue={editedProject?.name ?? editedTask?.title ?? ""}
                autoFocus
              />
            </label>
            <label>
              Description
              <textarea
                name="description"
                maxLength={4000}
                defaultValue={editing.record?.description ?? ""}
              />
            </label>
            <label>
              Status
              <select
                aria-label="Status"
                name="status"
                defaultValue={
                  editing.kind === "project"
                    ? (editing.record?.status ?? "active")
                    : (editing.record?.status ?? workflow.defaultStatus)
                }
              >
                {editing.kind === "project"
                  ? projectStatuses.map((status) => (
                      <option key={status} value={status}>
                        {sentenceCase(status)}
                      </option>
                    ))
                  : workflow.statuses.map((status) => (
                      <option key={status.key} value={status.key}>
                        {status.name}
                      </option>
                    ))}
              </select>
            </label>
            {editing.kind === "project" ? (
              <>
                <label>
                  Project key
                  <input
                    name="key"
                    pattern="[A-Za-z][A-Za-z0-9]{1,9}"
                    maxLength={10}
                    placeholder="Derived from the name"
                    defaultValue={editedProject?.key ?? ""}
                    disabled={editedProject ? !editedProject.keyEditable : false}
                    aria-describedby="project-key-help"
                  />
                  <small id="project-key-help" className="record-caption">
                    {editedProject
                      ? editedProject.keyEditable
                        ? "Used in task identifiers. You can change it once; the old key keeps resolving."
                        : "This key was changed once and is now fixed."
                      : "Used in task identifiers such as KEY-12. Leave empty to derive it from the name."}
                  </small>
                </label>
                <label>
                  Company
                  <select
                    aria-label="Company"
                    name="companyId"
                    defaultValue={editedProject?.companyId ?? ""}
                  >
                    <option value="">No company</option>
                    {companies.map((company) => (
                      <option key={company.id} value={company.id}>
                        {company.name}
                      </option>
                    ))}
                    {editedProject?.companyId &&
                      !companies.some(
                        (company) => company.id === editedProject.companyId,
                      ) && (
                        <option value={editedProject.companyId}>
                          Linked company
                        </option>
                      )}
                  </select>
                </label>
                <label>
                  Project owner
                  <select
                    aria-label="Project owner"
                    name="ownerId"
                    defaultValue={editedProject?.ownerId ?? ""}
                  >
                    {memberOptions(editedProject?.ownerId)}
                  </select>
                </label>
              </>
            ) : (
              <>
                <label>
                  Assignee
                  <select
                    aria-label="Assignee"
                    name="assigneeId"
                    defaultValue={
                      (editedTask ? editedTask.assigneeId : project?.ownerId) ??
                      ""
                    }
                  >
                    {memberOptions(
                      editedTask ? editedTask.assigneeId : project?.ownerId,
                    )}
                  </select>
                </label>
                <label>
                  Due date
                  <input
                    name="dueDate"
                    type="date"
                    defaultValue={editedTask?.dueDate ?? ""}
                  />
                </label>
                <label>
                  Priority
                  <select
                    aria-label="Priority"
                    name="priority"
                    defaultValue={editedTask?.priority ?? "none"}
                  >
                    {priorities.map((priority) => (
                      <option key={priority} value={priority}>
                        {priorityNames[priority]}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </fieldset>
          {formError && (
            <p role="alert" className="form-error">
              {formError}
            </p>
          )}
          <div className="dialog-actions">
            <button
              type="button"
              className="quiet"
              disabled={saving}
              onClick={() => dialog.current?.close()}
            >
              {canWrite ? "Cancel" : "Close"}
            </button>
            {canWrite && (
              <button className="primary" disabled={saving}>
                {saving
                  ? "Saving…"
                  : `${editing.record ? "Save" : "Create"} ${editing.kind}`}
              </button>
            )}
          </div>
        </form>
      </Dialog>
    </section>
  );
}
