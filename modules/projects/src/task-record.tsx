import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { z } from "zod";
import {
  LabelRecord,
  ProjectCycle,
  ProjectMilestone,
  ProjectRecord,
  TaskActivityEntry,
  TaskComment,
  TaskCommentPage,
  TaskMentionCandidate,
  TaskRecord,
  TaskRelations,
  TaskSearchResult,
  WorkspaceMember,
} from "@owneverything/contracts";
import {
  formatDateTime,
  formatDay,
  isUnavailable,
} from "@owneverything/core/web";
import type { ActionClient, RecordPageProps } from "@owneverything/core/web";
import { Combobox, createIdempotencyKey, Owen } from "@owneverything/ui";
import { MarkdownEditor } from "@owneverything/ui/editor";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { initialTasks } from "./demo-data.ts";
import {
  actorName,
  priorityNames,
  sentenceCase,
  statusName,
  useWorkflow,
  type Workflow,
} from "./workflow-web.ts";
import { priorities } from "./issue-views.tsx";
import { localDate } from "./use-task-query.ts";
import "./projects.css";

type Task = z.infer<typeof TaskRecord>;
type Member = z.infer<typeof WorkspaceMember>;
type Label = z.infer<typeof LabelRecord>;
type Cycle = z.infer<typeof ProjectCycle>;
type Milestone = z.infer<typeof ProjectMilestone>;
type Comment = z.infer<typeof TaskComment>;
type MentionCandidate = z.infer<typeof TaskMentionCandidate>;
type Activity = z.infer<typeof TaskActivityEntry>;
type Option = {
  id: string;
  identifier: string;
  title: string;
  parentId: string | null;
};

type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const DESCRIPTION_MAX_CHARS = 4000;
const DEBOUNCE_MS = 1200;

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Unable to load the task";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function TaskRecordView(props: RecordPageProps) {
  if (props.actions)
    return <LiveTaskRecord {...props} actions={props.actions} />;
  const task = initialTasks.find(
    (entry) => String(entry.id) === props.reference.id,
  );
  const Title = props.presentation === "full" ? "h1" : "h3";
  return task ? (
    <article>
      <p className="record-caption">
        Fictional preview · No saved workspace data
      </p>
      <Title>{task.title}</Title>
      <p>{task.description}</p>
      <dl className="record-properties">
        <dt>Status</dt>
        <dd>{task.status}</dd>
        <dt>Due</dt>
        <dd>
          <time dateTime={task.date}>{formatDay(task.date)}</time>
        </dd>
      </dl>
    </article>
  ) : (
    <p role="status">This task is unavailable in the demo workspace.</p>
  );
}

function LiveTaskRecord({
  reference,
  actions,
  records,
  presentation = "peek",
  onChanged,
  onUnavailable,
  draft,
  recordMentions,
}: RecordPageProps & { actions: ActionClient }) {
  const [labels, setLabels] = useState<Label[]>([]);
  const [cycles, setCycles] = useState<Cycle[]>([]);
  const [milestones, setMilestones] = useState<Milestone[]>([]);
  const [siblings, setSiblings] = useState<Option[]>([]);
  const [relations, setRelations] = useState<z.infer<
    typeof TaskRelations
  > | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  const [viewerId, setViewerId] = useState<string>("");
  const [mentionCandidates, setMentionCandidates] = useState<
    MentionCandidate[]
  >([]);
  const [task, setTask] = useState<Task | null>(null);
  const [project, setProject] = useState<z.infer<typeof ProjectRecord> | null>(
    null,
  );
  const [members, setMembers] = useState<Member[]>([]);
  const [loading, setLoading] = useState(true);
  // The error the load threw, kept whole so its status can be read.
  const [loadFailure, setLoadFailure] = useState<{ cause: unknown } | null>(
    null,
  );
  const [reload, setReload] = useState(0);
  const { workflow } = useWorkflow(actions, task?.projectId, reload);

  const taskRef = useRef<Task | null>(null);
  taskRef.current = task;
  const isEditingTextRef = useRef(false);

  const refreshAuxiliary = useCallback(
    async (currentTask: Task) => {
      try {
        const [linked, history, commentPage, cycleRows, milestoneRows] =
          await Promise.all([
            actions.execute("projects.task.relations", { id: currentTask.id }),
            actions.execute("projects.task.activity", {
              taskId: currentTask.id,
              limit: 50,
            }),
            actions.execute("projects.comment.list", {
              taskId: currentTask.id,
              limit: 100,
            }),
            actions.execute("projects.cycle.list", { limit: 100 }),
            actions.execute("projects.milestone.list", {
              projectId: currentTask.projectId,
              limit: 100,
            }),
          ]);
        setRelations(TaskRelations.parse(linked));
        setActivity(z.array(TaskActivityEntry).parse(history));
        const parsedComments = TaskCommentPage.parse(commentPage);
        setComments(parsedComments.rows);
        setViewerId(parsedComments.viewerId);
        setCycles(z.array(ProjectCycle).parse(cycleRows));
        setMilestones(z.array(ProjectMilestone).parse(milestoneRows));
      } catch {
        /* Auxiliary refresh failures are non-fatal. */
      }
    },
    [actions],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setTask(null);
    setProject(null);
    setLoadFailure(null);
    async function load() {
      // Record links accept a task ID or a stable identifier such as ONB-12.
      const byIdentifier = /^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*$/.test(
        reference.id,
      );
      const next = TaskRecord.nullable().parse(
        byIdentifier
          ? await actions.execute("projects.task.resolve", {
              identifier: reference.id,
            })
          : await actions.execute("projects.task.get", { id: reference.id }),
      );
      if (cancelled) return;
      if (!next) {
        onUnavailable?.();
        return;
      }
      const parent = ProjectRecord.nullable().parse(
        await actions.execute("projects.project.get", { id: next.projectId }),
      );
      const people: Member[] = [];
      let after: string | undefined;
      while (actions.permissions.includes("member:read") && !cancelled) {
        const page = z.array(WorkspaceMember).parse(
          await actions.execute("workspace.member.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        people.push(...page);
        after = page.length === 100 ? page.at(-1)?.id : undefined;
        if (!after) break;
      }
      const [
        labelRows,
        projectTasks,
        linked,
        history,
        commentPage,
        mentionableRows,
        cycleRows,
        milestoneRows,
      ] = await Promise.all([
        actions.execute("projects.label.list", {
          limit: 100,
          includeArchived: true,
        }),
        actions.execute("projects.task.search", {
          projectId: next.projectId,
          includeCompleted: true,
          sort: "number",
          limit: 100,
          today: localDate(),
        }),
        actions.execute("projects.task.relations", { id: next.id }),
        actions.execute("projects.task.activity", {
          taskId: next.id,
          limit: 50,
        }),
        actions.execute("projects.comment.list", {
          taskId: next.id,
          limit: 100,
        }),
        actions.execute("projects.comment.mentionable", { taskId: next.id }),
        actions.execute("projects.cycle.list", { limit: 100 }),
        actions.execute("projects.milestone.list", {
          projectId: next.projectId,
          limit: 100,
        }),
      ]);
      if (!cancelled) {
        setTask(next);
        setProject(parent);
        setMembers(people);
        setLabels(z.array(LabelRecord).parse(labelRows));
        setSiblings(
          TaskSearchResult.parse(projectTasks).rows.map((row) => ({
            id: row.id,
            identifier: row.identifier,
            title: row.title,
            parentId: row.parentId,
          })),
        );
        setRelations(TaskRelations.parse(linked));
        setActivity(z.array(TaskActivityEntry).parse(history));
        const parsedComments = TaskCommentPage.parse(commentPage);
        setComments(parsedComments.rows);
        setViewerId(parsedComments.viewerId);
        setMentionCandidates(
          z.array(TaskMentionCandidate).parse(mentionableRows),
        );
        setCycles(z.array(ProjectCycle).parse(cycleRows));
        setMilestones(z.array(ProjectMilestone).parse(milestoneRows));
        onUnavailable?.(false);
      }
    }
    void load()
      .catch((cause) => {
        if (cancelled) return;
        setLoadFailure({ cause });
        if (isUnavailable(cause)) onUnavailable?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // The host's callback belongs to this record; a new one is no reason to load again.
  }, [actions, reference.id, reload]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (
        event as CustomEvent<{ module?: string; entity?: string; id?: string }>
      ).detail;
      const current = taskRef.current;
      if (!current || detail?.module !== "projects") return;
      void refreshAuxiliary(current);
      if (
        !isEditingTextRef.current &&
        (detail.id === current.id || detail.entity === "task")
      ) {
        void actions
          .execute("projects.task.get", { id: current.id })
          .then((result) => {
            const latest = TaskRecord.nullable().parse(result);
            if (latest && latest.version !== taskRef.current?.version) {
              setTask(latest);
            }
          })
          .catch(() => undefined);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [actions, refreshAuxiliary]);

  if (loading)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading task…
      </p>
    );
  if (loadFailure)
    return (
      <div className="notice danger" role="alert">
        <span>{errorText(loadFailure.cause)}</span>
        <button
          type="button"
          className="quiet"
          onClick={() => setReload((value) => value + 1)}
        >
          Retry loading task
        </button>
      </div>
    );
  if (!task)
    return presentation === "full" ? (
      <div className="empty-state page-message" role="status">
        <ListChecks size={20} aria-hidden="true" />
        <h1>This task is unavailable</h1>
        <p>It was removed, or you no longer have access.</p>
      </div>
    ) : (
      <p className="module-status" role="status">
        This task is unavailable or you no longer have access.
      </p>
    );
  if (!workflow)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading workflow…
      </p>
    );

  return (
    <TaskCanvas
      key={`${task.id}:${reload}`}
      initialTask={task}
      project={project}
      workflow={workflow}
      members={members}
      labels={labels}
      cycles={cycles}
      milestones={milestones}
      siblings={siblings}
      relations={relations}
      activity={activity}
      comments={comments}
      viewerId={viewerId}
      mentionCandidates={mentionCandidates}
      presentation={presentation}
      actions={actions}
      records={records}
      draft={draft}
      recordMentions={recordMentions}
      onChanged={onChanged}
      onServerSynced={(updated) => {
        setTask(updated);
        void refreshAuxiliary(updated);
      }}
      onRefreshAuxiliary={() => void refreshAuxiliary(taskRef.current ?? task)}
      onReloadRequest={async () => {
        if (!draft || (await draft.confirmDiscard())) {
          setReload((value) => value + 1);
        }
      }}
      onTextDirtyChange={(dirty) => {
        isEditingTextRef.current = dirty;
      }}
    />
  );
}

function describeChange(
  change: Activity["changes"][number],
  context: {
    workflow: Workflow | null;
    members: Member[];
    labels: Label[];
    siblings: Option[];
    cycles: Cycle[];
    milestones: Milestone[];
  },
) {
  const person = (id: unknown) =>
    context.members.find((member) => member.id === id)?.name ?? "a member";
  const task = (id: unknown) =>
    context.siblings.find((t) => t.id === id)?.identifier ?? "another task";
  const status = (key: unknown) =>
    context.workflow ? statusName(context.workflow, String(key)) : String(key);
  const labelNames = (ids: unknown) =>
    (Array.isArray(ids) ? ids : [])
      .map((id) => context.labels.find((l) => l.id === id)?.name ?? "a label")
      .join(", ");
  // One sentence per change: what it is now, or that it was removed.
  const set = (what: string, value: string | false | null | undefined) =>
    value ? `Set ${what} to ${value}` : `Removed ${what}`;
  const { to } = change;
  switch (change.field) {
    case "created":
      return `Created ${String(to ?? "")}`;
    case "title":
      return `Renamed to “${String(to ?? "")}”`;
    case "status":
      return `Changed status from ${status(change.from)} to ${status(to)}`;
    case "assignee":
      return to ? `Assigned to ${person(to)}` : "Removed assignee";
    case "priority":
      return set(
        "priority",
        to !== "none" &&
          (priorityNames[to as keyof typeof priorityNames] ?? String(to)),
      );
    case "labels":
      return set("labels", labelNames(to));
    case "parent":
      return set("parent", to ? task(to) : null);
    case "blockedBy":
      return Array.isArray(to) && to.length
        ? `Marked as blocked by ${to.map(task).join(", ")}`
        : "Removed blockers";
    case "description":
      return "Edited description";
    case "references":
      return "Changed linked records";
    case "dueDate":
      return set("due date", typeof to === "string" && formatDay(to));
    case "estimate":
      return set("estimate", to !== null && to !== undefined && String(to));
    case "cycle":
      return set(
        "cycle",
        to ? (context.cycles.find((c) => c.id === to)?.name ?? "a cycle") : null,
      );
    case "milestone":
      return set(
        "milestone",
        to
          ? (context.milestones.find((m) => m.id === to)?.name ?? "a milestone")
          : null,
      );
    case "triageState":
      return to ? `Marked as ${String(to)} in triage` : "Left triage";
    default:
      return `Changed ${String(change.field)}`;
  }
}

function TaskCanvas({
  initialTask,
  project,
  workflow,
  members,
  labels,
  cycles,
  milestones,
  siblings,
  relations,
  activity,
  comments,
  viewerId,
  mentionCandidates,
  presentation,
  actions,
  records,
  draft,
  recordMentions,
  onChanged,
  onServerSynced,
  onRefreshAuxiliary,
  onReloadRequest,
  onTextDirtyChange,
}: {
  initialTask: Task;
  project: z.infer<typeof ProjectRecord> | null;
  workflow: Workflow;
  members: Member[];
  labels: Label[];
  cycles: Cycle[];
  milestones: Milestone[];
  siblings: Option[];
  relations: z.infer<typeof TaskRelations> | null;
  activity: Activity[];
  comments: Comment[];
  viewerId: string;
  mentionCandidates: MentionCandidate[];
  presentation: "peek" | "full";
  actions: ActionClient;
  records: RecordPageProps["records"];
  draft: RecordPageProps["draft"];
  recordMentions?: RecordPageProps["recordMentions"];
  onChanged(): void;
  onServerSynced(task: Task): void;
  onRefreshAuxiliary(): void;
  onReloadRequest(): Promise<void>;
  onTextDirtyChange(dirty: boolean): void;
}) {
  const canWrite = actions.permissions.includes("project:write");
  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading, GroupHeading] =
    presentation === "full"
      ? (["h1", "h2", "h3"] as const)
      : (["div", "h4", "h5"] as const);

  // Latest committed server snapshot (updated after every queued or explicit save).
  const latestTaskRef = useRef<Task>(initialTask);
  const [committedTask, setCommittedTask] = useState<Task>(initialTask);

  // Text draft state (debounced at 1200ms, never flushed onBlur).
  const [title, setTitle] = useState(initialTask.title);
  const [description, setDescription] = useState(initialTask.description);
  const titleRef = useRef(title);
  const descriptionRef = useRef(description);
  titleRef.current = title;
  descriptionRef.current = description;

  // Discrete property optimistic state.
  const [status, setStatus] = useState(initialTask.status);
  const [assigneeId, setAssigneeId] = useState(initialTask.assigneeId ?? "");
  const [priority, setPriority] = useState(initialTask.priority);
  const [cycleId, setCycleId] = useState<string | null>(initialTask.cycleId);
  const [milestoneId, setMilestoneId] = useState<string | null>(
    initialTask.milestoneId,
  );
  const [dueDate, setDueDate] = useState(initialTask.dueDate ?? "");
  const [estimate, setEstimate] = useState(
    initialTask.estimate !== null ? String(initialTask.estimate) : "",
  );
  const [labelIds, setLabelIds] = useState<string[]>(initialTask.labelIds);
  const [parentId, setParentId] = useState(initialTask.parentId ?? "");
  const [blockedByIds, setBlockedByIds] = useState<string[]>(
    initialTask.blockedByIds,
  );

  // Sync from external SSE task reload when not dirty.
  useEffect(() => {
    if (
      initialTask.version > latestTaskRef.current.version &&
      titleRef.current === latestTaskRef.current.title &&
      descriptionRef.current === latestTaskRef.current.description
    ) {
      latestTaskRef.current = initialTask;
      setCommittedTask(initialTask);
      setTitle(initialTask.title);
      setDescription(initialTask.description);
      setStatus(initialTask.status);
      setAssigneeId(initialTask.assigneeId ?? "");
      setPriority(initialTask.priority);
      setCycleId(initialTask.cycleId);
      setMilestoneId(initialTask.milestoneId);
      setDueDate(initialTask.dueDate ?? "");
      setEstimate(
        initialTask.estimate !== null ? String(initialTask.estimate) : "",
      );
      setLabelIds(initialTask.labelIds);
      setParentId(initialTask.parentId ?? "");
      setBlockedByIds(initialTask.blockedByIds);
    }
  }, [initialTask]);

  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const [saveError, setSaveError] = useState("");
  const [descriptionError, setDescriptionError] = useState("");
  const [explicitSaving, setExplicitSaving] = useState(false);
  const explicitSavingRef = useRef(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const queuedCountRef = useRef(0);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const queueEpochRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingExplicitRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const mountedRef = useRef(true);

  const textDirty =
    title !== committedTask.title || description !== committedTask.description;
  const textDirtyRef = useRef(textDirty);
  textDirtyRef.current = textDirty;

  useEffect(() => {
    onTextDirtyChange(textDirty);
  }, [textDirty, onTextDirtyChange]);

  const pending = explicitSaving || queuedCount > 0;
  const dirty = textDirty || saveStatus === "error";

  useEffect(() => {
    draft?.report({ dirty, pending });
  }, [draft, dirty, pending]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(debounceTimerRef.current);
      queueEpochRef.current += 1;
    };
  }, []);

  const syncDiscreteStateFrom = useCallback((source: Task) => {
    setStatus(source.status);
    setAssigneeId(source.assigneeId ?? "");
    setPriority(source.priority);
    setCycleId(source.cycleId);
    setMilestoneId(source.milestoneId);
    setDueDate(source.dueDate ?? "");
    setEstimate(source.estimate !== null ? String(source.estimate) : "");
    setLabelIds(source.labelIds);
    setParentId(source.parentId ?? "");
    setBlockedByIds(source.blockedByIds);
  }, []);

  const commitTextFlush = useCallback(
    async (explicit: boolean) => {
      clearTimeout(debounceTimerRef.current);
      if (!canWrite) return;
      const nextTitle = titleRef.current;
      const nextDescription = descriptionRef.current;
      if (!nextTitle.trim()) {
        if (explicit) {
          setSaveError("Task title is required.");
          setSaveStatus("error");
        }
        return;
      }
      if (nextDescription.length > DESCRIPTION_MAX_CHARS) {
        setDescriptionError(
          `Description must be ${DESCRIPTION_MAX_CHARS} characters or fewer (${nextDescription.length}/${DESCRIPTION_MAX_CHARS}).`,
        );
        return;
      }
      setDescriptionError("");
      const epoch = queueEpochRef.current;
      explicitSavingRef.current = true;
      setExplicitSaving(true);
      setSaveError("");
      setSaveStatus("saving");
      const textPromise = queueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          const base = latestTaskRef.current;
          const input = {
            id: base.id,
            expectedVersion: base.version,
            title: nextTitle,
            description: nextDescription,
            status: base.status,
            assigneeId: base.assigneeId,
            dueDate: base.dueDate,
            priority: base.priority,
            estimate: base.estimate,
            labelIds: base.labelIds,
            parentId: base.parentId,
            blockedByIds: base.blockedByIds,
            cycleId: base.cycleId,
            milestoneId: base.milestoneId,
          };
          const fingerprint = JSON.stringify(input);
          if (pendingExplicitRef.current?.fingerprint !== fingerprint) {
            pendingExplicitRef.current = {
              fingerprint,
              key: createIdempotencyKey(),
            };
          }
          const saved = TaskRecord.parse(
            await actions.execute(
              "projects.task.update",
              input,
              pendingExplicitRef.current.key,
            ),
          );
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          pendingExplicitRef.current = null;
          latestTaskRef.current = saved;
          setCommittedTask(saved);
          // Only update title/description if user did not keep typing while in flight.
          if (titleRef.current === nextTitle) setTitle(saved.title);
          if (descriptionRef.current === nextDescription)
            setDescription(saved.description);
          syncDiscreteStateFrom(saved);
          const stillDirty =
            titleRef.current !== saved.title ||
            descriptionRef.current !== saved.description;
          setSaveStatus(stillDirty ? "dirty" : "saved");
          onServerSynced(saved);
          onChanged();
        });
      queueRef.current = textPromise.catch(() => undefined);
      try {
        await textPromise;
      } catch (cause) {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        setSaveError(errorText(cause));
        setSaveStatus("error");
      } finally {
        explicitSavingRef.current = false;
        if (mountedRef.current) setExplicitSaving(false);
      }
    },
    [actions, canWrite, onChanged, onServerSynced, syncDiscreteStateFrom],
  );

  const scheduleTextDebounce = useCallback(
    (nextTitle: string, nextDescription: string) => {
      clearTimeout(debounceTimerRef.current);
      if (!canWrite) return;
      if (nextDescription.length > DESCRIPTION_MAX_CHARS) {
        setDescriptionError(
          `Description must be ${DESCRIPTION_MAX_CHARS} characters or fewer (${nextDescription.length}/${DESCRIPTION_MAX_CHARS}).`,
        );
        return;
      }
      setDescriptionError("");
      if (!nextTitle.trim()) return;
      debounceTimerRef.current = setTimeout(() => {
        void commitTextFlush(false);
      }, DEBOUNCE_MS);
    },
    [canWrite, commitTextFlush],
  );

  const enqueuePropertyUpdate = useCallback(
    (patch: Record<string, unknown>) => {
      if (!canWrite) return;
      const epoch = queueEpochRef.current;
      queuedCountRef.current += 1;
      setQueuedCount(queuedCountRef.current);
      setSaveError("");
      setSaveStatus("saving");

      const run = queueRef.current.then(async () => {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        const base = latestTaskRef.current;
        const input = {
          id: base.id,
          expectedVersion: base.version,
          title: base.title,
          description: base.description,
          status: base.status,
          assigneeId: base.assigneeId,
          dueDate: base.dueDate,
          priority: base.priority,
          estimate: base.estimate,
          labelIds: base.labelIds,
          parentId: base.parentId,
          blockedByIds: base.blockedByIds,
          cycleId: base.cycleId,
          milestoneId: base.milestoneId,
          ...patch,
        };
        const saved = TaskRecord.parse(
          await actions.execute(
            "projects.task.update",
            input,
            createIdempotencyKey(),
          ),
        );
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        latestTaskRef.current = saved;
        setCommittedTask(saved);
        syncDiscreteStateFrom(saved);
        onServerSynced(saved);
        onChanged();
      });

      queueRef.current = run
        .then(() => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          queuedCountRef.current = Math.max(0, queuedCountRef.current - 1);
          setQueuedCount(queuedCountRef.current);
          if (queuedCountRef.current === 0 && !explicitSavingRef.current) {
            setSaveStatus(textDirtyRef.current ? "dirty" : "saved");
          }
        })
        .catch((cause) => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          // Invalidate any queued items behind this failure and roll back discrete properties.
          queueEpochRef.current += 1;
          queuedCountRef.current = 0;
          setQueuedCount(0);
          syncDiscreteStateFrom(latestTaskRef.current);
          setSaveError(errorText(cause));
          setSaveStatus("error");
        });
    },
    [actions, canWrite, onChanged, onServerSynced, syncDiscreteStateFrom],
  );

  // Quick triage action from property rail (serialized onto FIFO queue).
  function handleQuickTriage(actionKind: "accept" | "decline" | "snooze") {
    if (!canWrite) return;
    const epoch = queueEpochRef.current;
    queuedCountRef.current += 1;
    setQueuedCount(queuedCountRef.current);
    setSaveError("");
    setSaveStatus("saving");
    const run = queueRef.current.then(async () => {
      if (!mountedRef.current || queueEpochRef.current !== epoch) return;
      const base = latestTaskRef.current;
      const saved = TaskRecord.parse(
        await actions.execute(
          "projects.task.triage",
          {
            id: base.id,
            expectedVersion: base.version,
            action: actionKind,
          },
          createIdempotencyKey(),
        ),
      );
      if (!mountedRef.current || queueEpochRef.current !== epoch) return;
      latestTaskRef.current = saved;
      setCommittedTask(saved);
      syncDiscreteStateFrom(saved);
      onServerSynced(saved);
      onChanged();
    });
    queueRef.current = run
      .then(() => {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        queuedCountRef.current = Math.max(0, queuedCountRef.current - 1);
        setQueuedCount(queuedCountRef.current);
        if (queuedCountRef.current === 0 && !explicitSavingRef.current) {
          setSaveStatus(textDirtyRef.current ? "dirty" : "saved");
        }
      })
      .catch((cause) => {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        queueEpochRef.current += 1;
        queuedCountRef.current = 0;
        setQueuedCount(0);
        syncDiscreteStateFrom(latestTaskRef.current);
        setSaveError(errorText(cause));
        setSaveStatus("error");
      });
  }

  // Copy branch name (<user>/<key>-<slug>) + Cmd/Ctrl+Shift+. shortcut.
  const [copiedBranch, setCopiedBranch] = useState(false);
  const branchName = useMemo(() => {
    const actorSlugSource =
      members.find((m) => m.id === viewerId)?.name ??
      members.find((m) => m.id === committedTask.assigneeId)?.name ??
      "feat";
    const userSlug = slugify(actorSlugSource) || "feat";
    const keySlug = committedTask.identifier.toLowerCase();
    const titleSlug = slugify(title).slice(0, 40).replace(/-+$/, "") || "task";
    return `${userSlug}/${keySlug}-${titleSlug}`;
  }, [members, viewerId, committedTask.assigneeId, committedTask.identifier, title]);

  const copyBranch = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(branchName).catch(() => undefined);
    }
    setCopiedBranch(true);
    setTimeout(() => {
      if (mountedRef.current) setCopiedBranch(false);
    }, 2000);
  }, [branchName]);

  useEffect(() => {
    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key === "."
      ) {
        event.preventDefault();
        copyBranch();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [copyBranch]);

  // Subtasks: inline creation and toggle.
  const [subIssueTitle, setSubIssueTitle] = useState("");
  const [subIssueBusy, setSubIssueBusy] = useState(false);
  const [optimisticChildDone, setOptimisticChildDone] = useState<
    Record<string, boolean>
  >({});
  useEffect(() => {
    setOptimisticChildDone({});
  }, [relations]);
  const doneStatus =
    workflow.statuses.find((s) => s.category === "completed")?.key ?? "done";

  async function toggleSubIssue(
    child: z.infer<typeof TaskRelations>["children"][number],
  ) {
    if (!canWrite || subIssueBusy) return;
    const nextChecked =
      !(optimisticChildDone[child.id] ?? child.statusCategory === "completed");
    setOptimisticChildDone((prev) => ({ ...prev, [child.id]: nextChecked }));
    setSubIssueBusy(true);
    setSaveError("");
    try {
      const currentChild = TaskRecord.parse(
        await actions.execute("projects.task.get", { id: child.id }),
      );
      const nextStatus = nextChecked ? doneStatus : workflow.defaultStatus;
      await actions.execute(
        "projects.task.update",
        {
          id: currentChild.id,
          expectedVersion: currentChild.version,
          status: nextStatus,
        },
        createIdempotencyKey(),
      );
      onRefreshAuxiliary();
      onChanged();
    } catch (cause) {
      setOptimisticChildDone((prev) => {
        const next = { ...prev };
        delete next[child.id];
        return next;
      });
      setSaveError(errorText(cause));
    } finally {
      setSubIssueBusy(false);
    }
  }

  async function addSubIssue() {
    const trimmed = subIssueTitle.trim();
    if (!trimmed || !canWrite || subIssueBusy) return;
    setSubIssueBusy(true);
    setSaveError("");
    try {
      await actions.execute(
        "projects.task.create",
        {
          projectId: committedTask.projectId,
          parentId: committedTask.id,
          title: trimmed,
        },
        createIdempotencyKey(),
      );
      setSubIssueTitle("");
      onRefreshAuxiliary();
      onChanged();
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setSubIssueBusy(false);
    }
  }

  // Comments + @mention autocomplete + Activity stream.
  const [streamFilter, setStreamFilter] = useState<"all" | "comments" | "activity">("all");
  const [commentBody, setCommentBody] = useState("");
  const [commentMentions, setCommentMentions] = useState<string[]>([]);
  const [commentBusy, setCommentBusy] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentBody, setEditingCommentBody] = useState("");
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const commentInputRef = useRef<HTMLTextAreaElement>(null);

  const filteredMentions = useMemo(() => {
    if (mentionQuery === null) return [];
    const q = mentionQuery.toLowerCase();
    return mentionCandidates
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.id.toLowerCase().includes(q) ||
          (c.detail ?? "").toLowerCase().includes(q),
      )
      .slice(0, 8);
  }, [mentionCandidates, mentionQuery]);

  function updateCommentText(next: string, cursorPos: number) {
    setCommentBody(next);
    const before = next.slice(0, cursorPos);
    const match = /(?:^|\s)@([a-zA-Z0-9:_-]*)$/.exec(before);
    if (match) {
      setMentionQuery(match[1] ?? "");
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  }

  function insertMention(candidate: MentionCandidate) {
    const textarea = commentInputRef.current;
    const cursorPos = textarea?.selectionStart ?? commentBody.length;
    const before = commentBody.slice(0, cursorPos);
    const after = commentBody.slice(cursorPos);
    const token =
      candidate.kind === "agent" ? `@${candidate.id}` : `@${candidate.name}`;
    const replaced = before.replace(/@([a-zA-Z0-9:_-]*)$/, `${token} `);
    const next = replaced + after;
    setCommentBody(next);
    setCommentMentions((prev) =>
      prev.includes(candidate.id) ? prev : [...prev, candidate.id],
    );
    setMentionQuery(null);
    requestAnimationFrame(() => {
      if (textarea) {
        textarea.focus();
        const pos = replaced.length;
        textarea.setSelectionRange(pos, pos);
      }
    });
  }

  function handleCommentKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionQuery === null || !filteredMentions.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setMentionIndex((i) => (i + 1) % filteredMentions.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setMentionIndex(
        (i) => (i - 1 + filteredMentions.length) % filteredMentions.length,
      );
    } else if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      const chosen = filteredMentions[mentionIndex];
      if (chosen) insertMention(chosen);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setMentionQuery(null);
    }
  }

  async function submitComment() {
    const trimmed = commentBody.trim();
    if (!trimmed || !canWrite || commentBusy) return;
    setCommentBusy(true);
    setSaveError("");
    try {
      await actions.execute(
        "projects.comment.create",
        {
          taskId: committedTask.id,
          body: trimmed,
          mentionIds: commentMentions,
        },
        createIdempotencyKey(),
      );
      setCommentBody("");
      setCommentMentions([]);
      setMentionQuery(null);
      onRefreshAuxiliary();
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setCommentBusy(false);
    }
  }

  async function saveCommentEdit(comment: Comment) {
    const trimmed = editingCommentBody.trim();
    if (!trimmed || commentBusy) return;
    setCommentBusy(true);
    setSaveError("");
    try {
      await actions.execute(
        "projects.comment.update",
        {
          id: comment.id,
          expectedVersion: comment.version,
          body: trimmed,
        },
        createIdempotencyKey(),
      );
      setEditingCommentId(null);
      setEditingCommentBody("");
      onRefreshAuxiliary();
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setCommentBusy(false);
    }
  }

  async function deleteComment(comment: Comment) {
    if (commentBusy) return;
    setCommentBusy(true);
    setSaveError("");
    try {
      await actions.execute(
        "projects.comment.delete",
        {
          id: comment.id,
          expectedVersion: comment.version,
        },
        createIdempotencyKey(),
      );
      onRefreshAuxiliary();
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setCommentBusy(false);
    }
  }

  const streamItems = useMemo(() => {
    const items: Array<
      | { kind: "comment"; at: string; id: string; comment: Comment }
      | { kind: "activity"; at: string; id: string; entry: Activity }
    > = [];
    if (streamFilter === "all" || streamFilter === "comments") {
      for (const comment of comments) {
        items.push({
          kind: "comment",
          at: comment.createdAt,
          id: `c:${comment.id}`,
          comment,
        });
      }
    }
    if (streamFilter === "all" || streamFilter === "activity") {
      for (const entry of activity) {
        items.push({
          kind: "activity",
          at: entry.occurredAt,
          id: `a:${entry.id}`,
          entry,
        });
      }
    }
    items.sort((a, b) => a.at.localeCompare(b.at));
    return items;
  }, [activity, comments, streamFilter]);

  const hasChildren = Boolean(relations?.children.length);
  const subIssues = relations?.children ?? [];

  return (
    <article
      className={`task-canvas ${presentation === "full" ? "is-full" : "is-peek"}`}
    >
      <div className="task-meta-bar">
        <p className="record-caption">
          <span className="task-identifier">{committedTask.identifier}</span> ·{" "}
          {project?.name ?? "Project unavailable"} · Version{" "}
          {committedTask.version}
        </p>
        <div className="task-meta-actions">
          {saveStatus === "saving" ? (
            <span role="status" className="task-save-state">
              Saving…
            </span>
          ) : saveStatus === "saved" ? (
            <span role="status" className="task-save-state">
              Task saved.
            </span>
          ) : saveStatus === "dirty" ? (
            <span className="task-save-state">Unsaved changes</span>
          ) : null}
          <button
            type="button"
            className="quiet"
            title={`Copy branch name (${branchName}) · Cmd/Ctrl+Shift+.`}
            onClick={copyBranch}
          >
            {copiedBranch ? "Copied branch name" : "Copy branch name"}
          </button>
        </div>
      </div>

      {saveError && (
        <p role="alert" className="form-error">
          {saveError}
        </p>
      )}

      <div className="task-canvas-grid">
        <div className="task-canvas-main">
          {/* In the panel the title is a field; this keeps it in the outline. */}
          {presentation !== "full" && <h3 className="sr-only">{title}</h3>}
          {/* `data-value` feeds the hidden copy that sizes the field (see projects.css). */}
          <Title
            className="task-title-field"
            data-value={title}
            aria-label={presentation === "full" ? title : undefined}
          >
            <textarea
              aria-label="Task title"
              className="task-title-input"
              rows={1}
              value={title}
              disabled={!canWrite || explicitSaving}
              required
              maxLength={200}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }}
              onChange={(event) => {
                const next = event.target.value.replace(/\s*\n\s*/g, " ");
                setTitle(next);
                setSaveStatus("dirty");
                setSaveError("");
                scheduleTextDebounce(next, description);
              }}
            />
          </Title>

          <div className="task-description-field">
            {canWrite || description ? (
              <MarkdownEditor
                label="Description"
                value={description}
                editable={canWrite && !explicitSaving}
                placeholder="Add a description, or type ‘/’ for commands, ‘@’ or ‘[[’ to link records…"
                enableRecordMentions={Boolean(recordMentions)}
                mentionAdapter={recordMentions}
                onChange={(nextMarkdown) => {
                  setDescription(nextMarkdown);
                  setSaveStatus("dirty");
                  setSaveError("");
                  scheduleTextDebounce(title, nextMarkdown);
                }}
              />
            ) : (
              <p className="record-caption">No description</p>
            )}
            {descriptionError && (
              <p role="alert" className="form-error">
                {descriptionError}
              </p>
            )}
          </div>

          <section
            className="task-subissues task-relations"
            aria-label="Subtasks"
          >
            <div className="task-subissues-head">
              <Heading>Subtasks</Heading>
              {subIssues.length > 0 && (
                <small>
                  {
                    subIssues.filter((c) => c.statusCategory === "completed")
                      .length
                  }{" "}
                  / {subIssues.length} done
                </small>
              )}
            </div>
            {subIssues.length > 0 ? (
              <ul>
                {subIssues.map((child) => (
                  <li key={child.id} className="task-subissue-item">
                    {canWrite && (
                      <input
                        type="checkbox"
                        aria-label={`Toggle ${child.identifier} status`}
                        checked={
                          optimisticChildDone[child.id] ??
                          child.statusCategory === "completed"
                        }
                        disabled={subIssueBusy}
                        onChange={() => void toggleSubIssue(child)}
                      />
                    )}
                    <button
                      type="button"
                      className="record-related-link"
                      onClick={() =>
                        records.open({
                          module: "projects",
                          type: "task",
                          id: child.id,
                        })
                      }
                    >
                      <span
                        className={`status-dot status-category-${child.statusCategory}`}
                        aria-hidden="true"
                      />
                      <span className="task-identifier">
                        {child.identifier}
                      </span>
                      <span>{child.title}</span>
                      <small>{statusName(workflow, child.status)}</small>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="record-caption">No subtasks yet.</p>
            )}
            {canWrite && (
              <div className="task-add-subissue">
                <input
                  aria-label="Add subtask title"
                  placeholder="+ Add subtask…"
                  maxLength={200}
                  value={subIssueTitle}
                  disabled={subIssueBusy}
                  onChange={(event) => setSubIssueTitle(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void addSubIssue();
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={!subIssueTitle.trim() || subIssueBusy}
                  onClick={() => void addSubIssue()}
                >
                  Add subtask
                </button>
              </div>
            )}
          </section>

          {relations && (
            <section className="task-relations" aria-label="Task relations">
              <Heading>Relations</Heading>
              {[
                ["Parent", relations.parent ? [relations.parent] : []],
                ["Blocked by", relations.blockedBy],
                ["Blocks", relations.blocks],
              ].map(([heading, items]) => {
                const list = items as z.infer<
                  typeof TaskRelations
                >["children"];
                return list.length ? (
                  <div key={heading as string}>
                    <GroupHeading>{heading as string}</GroupHeading>
                    <ul>
                      {list.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            className="record-related-link"
                            onClick={() =>
                              records.open({
                                module: "projects",
                                type: "task",
                                id: item.id,
                              })
                            }
                          >
                            <span
                              className={`status-dot status-category-${item.statusCategory}`}
                              aria-hidden="true"
                            />
                            <span className="task-identifier">
                              {item.identifier}
                            </span>
                            <span>
                              {item.title}
                            </span>
                            <small>{statusName(workflow, item.status)}</small>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null;
              })}
              {!relations.parent &&
                !relations.blockedBy.length &&
                !relations.blocks.length && (
                  <p className="record-caption">
                    No parent or blocking dependencies.
                  </p>
                )}
            </section>
          )}

          {committedTask.references.length > 0 && (
            <section className="task-relations" aria-label="Linked records">
              <Heading>Linked records</Heading>
              <ul>
                {committedTask.references.map((linked) => (
                  <li key={`${linked.module}:${linked.type}:${linked.id}`}>
                    <button
                      type="button"
                      className="record-related-link"
                      onClick={() => records.open(linked)}
                    >
                      Open linked{" "}
                      {linked.module === "support" && linked.type === "ticket"
                        ? "support ticket"
                        : `${linked.module} ${linked.type}`}
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="task-activity" aria-label="Task activity">
            <div className="task-stream-header">
              <Heading>Activity &amp; comments</Heading>
              <div
                className="segmented"
                role="group"
                aria-label="Activity filter"
              >
                {(
                  [
                    ["all", "All"],
                    ["comments", "Comments"],
                    ["activity", "Activity"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={streamFilter === key}
                    className={streamFilter === key ? "active" : ""}
                    onClick={() => setStreamFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {streamItems.length ? (
              <ol className="task-stream-list">
                {streamItems.map((item) => {
                  if (item.kind === "activity") {
                    const entry = item.entry;
                    return (
                      <li key={item.id} className="task-activity-item">
                        <span>
                          {entry.changes
                            .map((change) =>
                              describeChange(change, {
                                workflow,
                                members,
                                labels,
                                siblings,
                                cycles,
                                milestones,
                              }),
                            )
                            .join("; ")}
                        </span>
                        <small>
                          {actorName(entry.actor, members)} ·{" "}
                          <time dateTime={entry.occurredAt}>
                            {formatDateTime(entry.occurredAt)}
                          </time>
                        </small>
                      </li>
                    );
                  }
                  const comment = item.comment;
                  const isOwn =
                    Boolean(viewerId) && comment.authorId === viewerId;
                  const isEditing = editingCommentId === comment.id;
                  return (
                    <li key={item.id} className="task-comment-item">
                      <div className="task-comment-head">
                        <strong>{comment.authorName}</strong>
                        <small>
                          <time dateTime={comment.createdAt}>
                            {formatDateTime(comment.createdAt)}
                          </time>
                          {comment.editedAt ? " · edited" : ""}
                        </small>
                        {canWrite && isOwn && !comment.deletedAt && !isEditing && (
                          <span className="task-comment-actions">
                            <button
                              type="button"
                              className="quiet"
                              onClick={() => {
                                setEditingCommentId(comment.id);
                                setEditingCommentBody(comment.body);
                              }}
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              className="quiet danger"
                              disabled={commentBusy}
                              onClick={() => void deleteComment(comment)}
                            >
                              Delete
                            </button>
                          </span>
                        )}
                      </div>
                      {comment.deletedAt ? (
                        <p className="task-comment-deleted">Comment deleted</p>
                      ) : isEditing ? (
                        <div className="task-comment-edit">
                          <textarea
                            aria-label="Edit comment"
                            value={editingCommentBody}
                            maxLength={8000}
                            onChange={(event) =>
                              setEditingCommentBody(event.target.value)
                            }
                          />
                          <div className="task-comment-edit-actions">
                            <button
                              type="button"
                              className="quiet"
                              onClick={() => {
                                setEditingCommentId(null);
                                setEditingCommentBody("");
                              }}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={
                                !editingCommentBody.trim() || commentBusy
                              }
                              onClick={() => void saveCommentEdit(comment)}
                            >
                              Save comment
                            </button>
                          </div>
                        </div>
                      ) : (
                        <p className="task-comment-body">{comment.body}</p>
                      )}
                    </li>
                  );
                })}
              </ol>
            ) : (
              <p className="record-caption">No recorded activity yet.</p>
            )}

            {canWrite && (
              <div className="task-comment-composer">
                <textarea
                  ref={commentInputRef}
                  aria-label="Add comment"
                  placeholder="Write a comment. Type @ to mention a member or an agent."
                  maxLength={8000}
                  value={commentBody}
                  disabled={commentBusy}
                  onChange={(event) =>
                    updateCommentText(
                      event.target.value,
                      event.target.selectionStart ?? event.target.value.length,
                    )
                  }
                  onKeyDown={handleCommentKeyDown}
                />
                {mentionQuery !== null && filteredMentions.length > 0 && (
                  <div
                    role="listbox"
                    aria-label="Mention suggestions"
                    className="task-mention-menu"
                  >
                    {filteredMentions.map((candidate, index) => (
                      <button
                        key={candidate.id}
                        type="button"
                        role="option"
                        aria-selected={index === mentionIndex}
                        className={
                          index === mentionIndex
                            ? "task-mention-option is-active"
                            : "task-mention-option"
                        }
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => insertMention(candidate)}
                      >
                        <strong>
                          {candidate.kind === "agent"
                            ? `@${candidate.id}`
                            : candidate.name}
                        </strong>
                        <small>
                          {candidate.kind === "agent"
                            ? candidate.name
                            : "Workspace member"}
                        </small>
                      </button>
                    ))}
                  </div>
                )}
                <div className="task-comment-submit">
                  <button
                    type="button"
                    disabled={!commentBody.trim() || commentBusy}
                    onClick={() => void submitComment()}
                  >
                    {commentBusy ? "Posting…" : "Comment"}
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>

        <aside className="task-canvas-rail" aria-label="Task properties">
          <div className="task-rail-fields property-list">
            <label>
              Status
              <select
                aria-label="Status"
                value={status}
                disabled={!canWrite}
                onChange={(event) => {
                  const next = event.target.value;
                  setStatus(next);
                  enqueuePropertyUpdate({ status: next });
                }}
              >
                {workflow.statuses.map((s) => (
                  <option value={s.key} key={s.key}>
                    {s.name}
                  </option>
                ))}
                {!workflow.statuses.some((s) => s.key === status) && (
                  <option value={status}>{status}</option>
                )}
              </select>
            </label>

            <label>
              Priority
              <select
                aria-label="Priority"
                value={priority}
                disabled={!canWrite}
                onChange={(event) => {
                  const next = event.target.value as Task["priority"];
                  setPriority(next);
                  enqueuePropertyUpdate({ priority: next });
                }}
              >
                {priorities.map((p) => (
                  <option key={p} value={p}>
                    {priorityNames[p]}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Assignee
              <select
                aria-label="Assignee"
                value={assigneeId}
                disabled={!canWrite}
                onChange={(event) => {
                  const next = event.target.value;
                  setAssigneeId(next);
                  enqueuePropertyUpdate({ assigneeId: next || null });
                }}
              >
                <option value="">Unassigned</option>
                {members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
                {assigneeId && !members.some((m) => m.id === assigneeId) && (
                  <option value={assigneeId}>
                    {actions.permissions.includes("member:read")
                      ? "Former member — choose a new assignee"
                      : "Assigned member"}
                  </option>
                )}
              </select>
            </label>

            <div className="property-row">
              <span className="task-rail-label">Cycle</span>
              <Combobox
                ariaLabel="Cycle"
                clearable
                disabled={!canWrite}
                placeholder="No cycle"
                searchPlaceholder="Search cycles…"
                options={cycles.map((c) => ({
                  value: c.id,
                  label: c.name,
                  description: `${formatDay(c.startDate)} – ${formatDay(c.endDate)} · ${sentenceCase(c.status)}`,
                }))}
                value={cycleId}
                onChange={(next) => {
                  const val = typeof next === "string" ? next : null;
                  setCycleId(val);
                  enqueuePropertyUpdate({ cycleId: val });
                }}
              />
            </div>

            <div className="property-row">
              <span className="task-rail-label">Milestone</span>
              <Combobox
                ariaLabel="Milestone"
                clearable
                disabled={!canWrite}
                placeholder="No milestone"
                searchPlaceholder="Search milestones…"
                options={milestones.map((m) => ({
                  value: m.id,
                  label: m.name,
                  description: m.targetDate
                    ? `Target ${formatDay(m.targetDate)} · ${sentenceCase(m.status)}`
                    : sentenceCase(m.status),
                }))}
                value={milestoneId}
                onChange={(next) => {
                  const val = typeof next === "string" ? next : null;
                  setMilestoneId(val);
                  enqueuePropertyUpdate({ milestoneId: val });
                }}
              />
            </div>

            <label>
              Due date
              <input
                aria-label="Due date"
                type="date"
                value={dueDate}
                disabled={!canWrite}
                onChange={(event) => {
                  const next = event.target.value;
                  setDueDate(next);
                  enqueuePropertyUpdate({ dueDate: next || null });
                }}
              />
            </label>

            <label>
              Estimate
              <input
                aria-label="Estimate (points)"
                type="number"
                min={0}
                max={100}
                step={1}
                placeholder="Points"
                value={estimate}
                disabled={!canWrite}
                onChange={(event) => {
                  const raw = event.target.value;
                  setEstimate(raw);
                  if (raw === "") {
                    enqueuePropertyUpdate({ estimate: null });
                    return;
                  }
                  const num = Number(raw);
                  if (Number.isInteger(num) && num >= 0 && num <= 100) {
                    enqueuePropertyUpdate({ estimate: num });
                  }
                }}
              />
            </label>

            <fieldset className="task-label-field">
              <legend>Labels</legend>
              {canWrite ? (
                labels
                  .filter(
                    (label) => !label.archived || labelIds.includes(label.id),
                  )
                  .map((label) => (
                    <label key={label.id} className="checkbox-label">
                      <input
                        type="checkbox"
                        checked={labelIds.includes(label.id)}
                        onChange={(event) => {
                          const next = event.target.checked
                            ? [...labelIds, label.id]
                            : labelIds.filter((id) => id !== label.id);
                          setLabelIds(next);
                          enqueuePropertyUpdate({ labelIds: next });
                        }}
                      />
                      <span className={`label-chip label-${label.color}`}>
                        {label.name}
                      </span>
                      {label.archived && <small>archived</small>}
                    </label>
                  ))
              ) : (
                labelIds.length > 0 && (
                  <span className="label-chips">
                    {labels
                      .filter((label) => labelIds.includes(label.id))
                      .map((label) => (
                        <span
                          key={label.id}
                          className={`label-chip label-${label.color}`}
                        >
                          {label.name}
                        </span>
                      ))}
                  </span>
                )
              )}
              {!(canWrite ? labels : labelIds).length && (
                <p className="record-caption">
                  {canWrite ? "No workspace labels yet." : "No labels"}
                </p>
              )}
            </fieldset>

            <div className="property-row">
              <span className="task-rail-label">Parent task</span>
              <Combobox
                ariaLabel="Parent task"
                clearable
                disabled={!canWrite || hasChildren}
                placeholder="No parent"
                searchPlaceholder="Search tasks…"
                options={[
                  ...siblings
                    .filter(
                      (option) =>
                        option.id !== committedTask.id && !option.parentId,
                    )
                    .map((option) => ({
                      value: option.id,
                      label: `${option.identifier} · ${option.title}`,
                    })),
                  ...(parentId && !siblings.some((o) => o.id === parentId)
                    ? [{ value: parentId, label: "Current parent" }]
                    : []),
                ]}
                value={parentId || null}
                onChange={(next) => {
                  const value = typeof next === "string" ? next : "";
                  setParentId(value);
                  enqueuePropertyUpdate({ parentId: value || null });
                }}
              />
              {hasChildren && (
                <small className="record-caption">
                  This task has subtasks, so it cannot become one.
                </small>
              )}
            </div>

            <div className="property-row">
              <span className="task-rail-label">Blocked by</span>
              <Combobox
                ariaLabel="Blocked by"
                multiple
                clearable
                disabled={!canWrite}
                placeholder="Nothing"
                searchPlaceholder="Search tasks…"
                options={[
                  ...siblings
                    .filter((option) => option.id !== committedTask.id)
                    .map((option) => ({
                      value: option.id,
                      label: `${option.identifier} · ${option.title}`,
                    })),
                  ...blockedByIds
                    .filter((id) => !siblings.some((option) => option.id === id))
                    .map((id) => ({ value: id, label: "Another task" })),
                ]}
                value={blockedByIds}
                onChange={(next) => {
                  const ids =
                    typeof next === "string" ? [next] : [...(next ?? [])];
                  setBlockedByIds(ids);
                  enqueuePropertyUpdate({ blockedByIds: ids });
                }}
              />
            </div>

            {committedTask.triageState && (
              <div className="task-rail-triage">
                <div className="property-row">
                  <span className="task-rail-label">Triage</span>
                  <span>
                    <span
                      className={`badge${committedTask.triageState === "pending" ? " warn" : committedTask.triageState === "accepted" ? " success" : ""}`}
                    >
                      {sentenceCase(committedTask.triageState)}
                    </span>
                  </span>
                </div>
                {canWrite &&
                  (committedTask.triageState === "pending" ||
                    committedTask.triageState === "snoozed") && (
                    <div className="task-rail-triage-actions">
                      <button
                        type="button"
                        onClick={() => void handleQuickTriage("accept")}
                      >
                        Accept
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleQuickTriage("decline")}
                      >
                        Decline
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleQuickTriage("snooze")}
                      >
                        Snooze
                      </button>
                    </div>
                  )}
              </div>
            )}
          </div>

          <div className="record-form-actions task-rail-actions">
            {canWrite ? (
              <button
                type="button"
                className="primary"
                aria-disabled={explicitSaving || Boolean(descriptionError)}
                aria-busy={explicitSaving}
                onClick={() => {
                  // Every change saves itself; this sends what is still unsaved.
                  if (
                    (dirty || saveStatus === "dirty") &&
                    !explicitSaving &&
                    !descriptionError
                  )
                    void commitTextFlush(true);
                }}
              >
                {explicitSaving ? "Saving…" : "Save task"}
              </button>
            ) : (
              <p className="record-caption">Read-only access</p>
            )}
            <button
              type="button"
              className="record-refresh quiet"
              onClick={() => void onReloadRequest()}
            >
              Reload task
            </button>
          </div>
        </aside>
      </div>
    </article>
  );
}
