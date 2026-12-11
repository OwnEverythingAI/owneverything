import { useEffect, useState } from "react";
import { z } from "zod";
import {
  ConfigurationRevision,
  OnboardingTemplateConfiguration,
} from "@owneverything/contracts";
import { formatDateTime } from "@owneverything/core/web";
import type { RecordPageProps } from "@owneverything/core/web";
import { Owen } from "@owneverything/ui";

export function ConfigurationRecordView({
  actions,
  reference,
  presentation,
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
    return (
      <p className="module-status" role="status">
        Template history needs a signed-in workspace.
      </p>
    );
  if (error)
    return (
      <p className="notice danger" role="alert">
        {error}
      </p>
    );
  if (!revision)
    return (
      <p className="module-status" role="status">
        <Owen state="spin" className="oe-owen-inline" />
        Loading published revision…
      </p>
    );
  const parsed = OnboardingTemplateConfiguration.safeParse(revision.content);
  if (!parsed.success)
    return (
      <p className="notice danger" role="alert">
        This revision uses a template format this version cannot read.
      </p>
    );
  // On its own page the record supplies the page's heading; in the panel the host does.
  const Title = presentation === "full" ? "h1" : "h3";
  return (
    <article className="projects-record">
      <Title>{parsed.data.name}</Title>
      <p className="record-caption">
        Onboarding template · Revision {revision.revision} · Published{" "}
        <time dateTime={revision.createdAt}>
          {formatDateTime(revision.createdAt)}
        </time>
      </p>
      {parsed.data.description && (
        <p className="projects-record-text">{parsed.data.description}</p>
      )}
      <p className="record-caption">
        This is the revision as it was published. A newer revision may be in
        use, and a plugin can adjust the template when a project is created.
      </p>
      <section className="projects-template-preview" aria-label="Template tasks">
        <ol>
          {parsed.data.tasks.map((task) => (
            <li key={task.key}>
              <strong>{task.title}</strong>
              <small>
                {task.dueAfterDays === null
                  ? "No due date"
                  : `Due on day ${task.dueAfterDays} after the deal is won`}
              </small>
              {task.description && <p>{task.description}</p>}
            </li>
          ))}
        </ol>
      </section>
    </article>
  );
}
