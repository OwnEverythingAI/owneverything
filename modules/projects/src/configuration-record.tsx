import { useEffect, useState } from "react";
import { z } from "zod";
import {
  ConfigurationRevision,
  OnboardingTemplateConfiguration,
} from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";

export function ConfigurationRecordView({
  actions,
  reference,
}: RecordPageProps) {
  const [revision, setRevision] = useState<z.infer<
    typeof ConfigurationRevision
  > | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setRevision(null);
    setError("");
    if (!actions) return;
    void actions
      .execute("projects.configuration.revision.get", { id: reference.id })
      .then((value) => {
        if (!cancelled) setRevision(ConfigurationRevision.parse(value));
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error ? cause.message : "Unable to load revision",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id]);
  if (!actions)
    return <p>Configuration history requires a connected workspace.</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!revision) return <p role="status">Loading published revision…</p>;
  const parsed = OnboardingTemplateConfiguration.safeParse(revision.content);
  if (!parsed.success)
    return (
      <p role="alert">This revision uses an unsupported template format.</p>
    );
  return (
    <article className="configuration-record">
      <p className="record-caption">
        Published revision {revision.revision} ·{" "}
        {new Date(revision.createdAt).toLocaleString()}
      </p>
      <h3>{parsed.data.name}</h3>
      <p className="request-text">{parsed.data.description}</p>
      <p className="record-caption">
        This is the saved revision, which may have been superseded. Customer
        plugin policy can further adjust the template when creating a project.
      </p>
      <ol className="template-task-list">
        {parsed.data.tasks.map((task) => (
          <li key={task.key}>
            <strong>{task.title}</strong>
            <small>
              {task.dueAfterDays === null
                ? "No due date"
                : `Day ${task.dueAfterDays} after the deal is won`}
            </small>
            <p className="request-text">{task.description}</p>
          </li>
        ))}
      </ol>
    </article>
  );
}
