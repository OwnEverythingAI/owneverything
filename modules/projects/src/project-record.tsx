import { useEffect, useState } from "react";
import { z } from "zod";
import {
  ProjectRecord,
  TaskRecord,
  TaskWorkflowState,
  WorkspaceMember,
} from "@owneverything/contracts";
import { formatDay, isUnavailable } from "@owneverything/core/web";
import type { RecordPageProps } from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { Folder } from "@phosphor-icons/react/Folder";
import {
  defaultWorkflow,
  sentenceCase,
  stateBadge,
  statusName,
} from "./workflow-web.ts";

export function ProjectRecordView({
  reference,
  actions,
  records,
  presentation,
  onUnavailable,
}: RecordPageProps) {
  const [project, setProject] = useState<z.infer<typeof ProjectRecord> | null>(
    null,
  );
  const [tasks, setTasks] = useState<z.infer<typeof TaskRecord>[]>([]);
  const [members, setMembers] = useState<z.infer<typeof WorkspaceMember>[]>([]);
  const [workflow, setWorkflow] = useState(defaultWorkflow);
  // The error the last load threw, kept whole so its status can be read.
  const [error, setError] = useState<{ cause: unknown } | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [after, setAfter] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    setProject(null);
    setTasks([]);
    setError(null);
    setLoading(true);
    if (!actions) {
      setLoading(false);
      return;
    }
    void Promise.all([
      actions
        .execute("projects.project.get", { id: reference.id })
        .then((value) => ProjectRecord.nullable().parse(value)),
      actions
        .execute("projects.task.list", { projectId: reference.id, limit: 50 })
        .then((value) => z.array(TaskRecord).parse(value)),
      // These name the owner and the statuses; the record still shows without them.
      actions.permissions.includes("member:read")
        ? actions
            .execute("workspace.member.list", { limit: 100 })
            .then((value) => z.array(WorkspaceMember).parse(value))
            .catch(() => [])
        : [],
      actions
        .execute("projects.workflow.get", { projectId: reference.id })
        .then((value) => TaskWorkflowState.parse(value).workflow)
        .catch(() => defaultWorkflow),
    ])
      .then(([record, rows, people, statuses]) => {
        if (!cancelled) {
          setProject(record);
          setTasks(rows);
          setMembers(people);
          setWorkflow(statuses);
          setAfter(rows.at(-1)?.id);
          setMore(rows.length === 50);
          onUnavailable?.(!record);
        }
      })
      .catch((cause) => {
        if (cancelled) return;
        setError({ cause });
        if (isUnavailable(cause)) onUnavailable?.();
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // The host's callback belongs to this record; a new one is no reason to load again.
  }, [actions, reference.id, records.revision]);
  if (loading && !project)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading project…
      </p>
    );
  if (error && !project)
    return (
      <p className="notice danger" role="alert">
        {error.cause instanceof Error
          ? error.cause.message
          : "Unable to load project"}
      </p>
    );
  if (!actions)
    return (
      <p className="module-status" role="status">
        Project records need a signed-in workspace. This is a fictional
        preview.
      </p>
    );
  if (!project)
    return presentation === "full" ? (
      <div className="empty-state page-message" role="status">
        <Folder size={20} aria-hidden="true" />
        <h1>This project is unavailable</h1>
        <p>It was removed, or you no longer have access.</p>
      </div>
    ) : (
      <p className="module-status" role="status">
        This project is unavailable or you no longer have access.
      </p>
    );
  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading] =
    presentation === "full" ? (["h1", "h2"] as const) : (["h3", "h4"] as const);
  const owner = project.ownerId
    ? (members.find((member) => member.id === project.ownerId)?.name ??
      "Assigned member")
    : null;
  return (
    <article className="projects-record">
      <Title>{project.name}</Title>
      <dl className="record-properties">
        <dt>Key</dt>
        <dd>
          <span className="task-identifier">{project.key}</span>
        </dd>
        <dt>Status</dt>
        <dd>
          <span className={stateBadge(project.status)}>
            {sentenceCase(project.status)}
          </span>
        </dd>
        <dt>Owner</dt>
        <dd>
          <span className="projects-inline">
            <Avatar name={owner} size={18} />
            <span>{owner ?? "No owner"}</span>
          </span>
        </dd>
        {/* The figure is only true once every task is loaded. */}
        {tasks.length > 0 && !more && (
          <>
            <dt>Tasks</dt>
            <dd>
              {
                tasks.filter((task) => task.statusCategory === "completed")
                  .length
              }{" "}
              of {tasks.length} done
            </dd>
          </>
        )}
      </dl>
      {project.description && (
        <p className="projects-record-text">{project.description}</p>
      )}
      <div className="projects-record-links">
        <a
          className="button-link primary"
          href={`/projects?projectId=${encodeURIComponent(project.id)}`}
        >
          Open project workspace
        </a>
        {project.companyId && actions.permissions.includes("customer:read") && (
          <button
            type="button"
            className="quiet"
            onClick={() =>
              records.open({
                module: "crm",
                type: "company",
                id: project.companyId!,
              })
            }
          >
            Open company record
          </button>
        )}
      </div>
      <section className="task-relations" aria-label="Project tasks">
        <Heading>Tasks</Heading>
        {tasks.length ? (
          <ul>
            {tasks.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  className="record-related-link"
                  onClick={() =>
                    records.open({
                      module: "projects",
                      type: "task",
                      id: task.id,
                    })
                  }
                >
                  <span
                    className={`status-dot status-category-${task.statusCategory}`}
                    aria-hidden="true"
                  />
                  <span className="task-identifier">{task.identifier}</span>
                  <span>{task.title}</span>
                  <small>
                    {statusName(workflow, task.status)}
                    {task.dueDate && (
                      <>
                        {" · "}
                        <time dateTime={task.dueDate}>
                          {formatDay(task.dueDate)}
                        </time>
                      </>
                    )}
                  </small>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="record-caption">No tasks yet.</p>
        )}
        {error && (
          <p className="notice danger" role="alert">
            {error.cause instanceof Error
              ? error.cause.message
              : "Unable to load tasks"}
          </p>
        )}
        {more && (
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={async () => {
              if (loading) return;
              setLoading(true);
              setError(null);
              try {
                const rows = z.array(TaskRecord).parse(
                  await actions.execute("projects.task.list", {
                    projectId: reference.id,
                    limit: 50,
                    ...(after ? { after } : {}),
                  }),
                );
                setTasks((previous) => [
                  ...previous,
                  ...rows.filter(
                    (row) => !previous.some((entry) => entry.id === row.id),
                  ),
                ]);
                setMore(rows.length === 50);
                setAfter(rows.at(-1)?.id);
              } catch (cause) {
                setError({ cause });
              } finally {
                setLoading(false);
              }
            }}
          >
            Load more
          </button>
        )}
      </section>
    </article>
  );
}
