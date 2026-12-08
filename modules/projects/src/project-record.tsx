import { useEffect, useState } from "react";
import { z } from "zod";
import { ProjectRecord, TaskRecord } from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";

export function ProjectRecordView({
  reference,
  actions,
  records,
}: RecordPageProps) {
  const [project, setProject] = useState<z.infer<typeof ProjectRecord> | null>(
    null,
  );
  const [tasks, setTasks] = useState<z.infer<typeof TaskRecord>[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [after, setAfter] = useState<string>();
  useEffect(() => {
    let cancelled = false;
    setProject(null);
    setTasks([]);
    setError("");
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
    ])
      .then(([record, rows]) => {
        if (!cancelled) {
          setProject(record);
          setTasks(rows);
          setAfter(rows.at(-1)?.id);
          setMore(rows.length === 50);
        }
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error ? cause.message : "Unable to load project",
          );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, records.revision]);
  if (loading) return <p role="status">Loading project…</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!actions)
    return (
      <p role="status">
        Project records require a configured workspace. This is a fictional
        preview.
      </p>
    );
  if (!project)
    return (
      <p role="status">
        This project is unavailable or you no longer have access.
      </p>
    );
  return (
    <article>
      <p className="record-caption">
        {project.status} · Version {project.version}
      </p>
      <h3>{project.name}</h3>
      <div className="project-record-links">
        <a href={`/projects?projectId=${encodeURIComponent(project.id)}`}>
          Open project workspace
        </a>
        {project.companyId && actions.permissions.includes("customer:read") && (
          <button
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
      <p>{project.description}</p>
      <h4>Project tasks</h4>
      <div className="record-related-list">
        {tasks.map((task) => (
          <button
            key={task.id}
            onClick={() =>
              records.open({ module: "projects", type: "task", id: task.id })
            }
          >
            <span>{task.title}</span>
            <small>
              {task.status.replaceAll("_", " ")} ·{" "}
              {task.dueDate ?? "No due date"}
            </small>
          </button>
        ))}
      </div>
      {!tasks.length && <p>No tasks yet.</p>}
      {more && (
        <button
          disabled={loading}
          onClick={async () => {
            setLoading(true);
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
              setError(
                cause instanceof Error ? cause.message : "Unable to load tasks",
              );
            } finally {
              setLoading(false);
            }
          }}
        >
          Load more project tasks
        </button>
      )}
    </article>
  );
}
