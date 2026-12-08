import { standardOnboardingTemplate } from "./onboarding-template.ts";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  ConfigurationRevision,
  OnboardingTemplateConfiguration,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";

type Template = z.infer<typeof OnboardingTemplateConfiguration>;
type Revision = z.infer<typeof ConfigurationRevision>;
const initial: Template = standardOnboardingTemplate("Customer");
const State = z.object({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  override: z.string().nullable(),
});

export function OnboardingConfigurationEditor({
  actions,
}: {
  actions: ActionClient;
}) {
  const [content, setContent] = useState<Template>(initial);
  const [current, setCurrent] = useState<Revision | null>(null);
  const [moreHistory, setMoreHistory] = useState(false);
  const [history, setHistory] = useState<Revision[]>([]);
  const [override, setOverride] = useState<string | null>(null);
  const [preview, setPreview] = useState<Template | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [ready, setReady] = useState(false);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  async function load() {
    const data = State.parse(
      await actions.execute("projects.configuration.get", {}),
    );
    setCurrent(data.current);
    setHistory(data.history);
    setMoreHistory(data.history.length === 50);
    setOverride(data.override);
    setContent(
      data.current
        ? OnboardingTemplateConfiguration.parse(data.current.content)
        : initial,
    );
    setReady(true);
  }
  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    setReady(false);
    actions
      .execute("projects.configuration.get", {})
      .then((result) => {
        if (cancelled) return;
        const data = State.parse(result);
        setCurrent(data.current);
        setHistory(data.history);
        setMoreHistory(data.history.length === 50);
        setOverride(data.override);
        setContent(
          data.current
            ? OnboardingTemplateConfiguration.parse(data.current.content)
            : initial,
        );
        setReady(true);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  function change(next: Template) {
    setContent(next);
    setPreview(null);
    setError("");
  }
  async function perform(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to save configuration");
    } finally {
      setBusy(false);
    }
  }
  async function mutate(action: string, input: unknown) {
    const fingerprint = JSON.stringify({ action, input });
    if (pending.current?.fingerprint !== fingerprint)
      pending.current = { fingerprint, key: crypto.randomUUID() };
    await actions.execute(action, input, pending.current.key);
    pending.current = null;
    setPreview(null);
    await load();
  }
  return (
    <details className="onboarding-configuration">
      <summary>Onboarding template settings</summary>
      <p>
        Changes apply to future onboarding projects. Existing projects and tasks
        keep their original plan.
      </p>
      {override && (
        <p role="status">
          The {override} plugin controls onboarding. It may adjust this template
          or replace it entirely. This preview shows the configured template
          before plugin policy.
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      <fieldset disabled={busy || !ready}>
        <legend>Template</legend>
        <p>
          The published project name is used for every new onboarding project.
        </p>
        <label>
          Project name
          <input
            value={content.name}
            maxLength={200}
            onChange={(e) => change({ ...content, name: e.target.value })}
          />
        </label>
        <label>
          Description
          <textarea
            value={content.description}
            maxLength={4000}
            onChange={(e) =>
              change({ ...content, description: e.target.value })
            }
          />
        </label>
        {content.tasks.map((task, index) => (
          <fieldset key={task.key}>
            <legend>Task {index + 1}</legend>
            <label>
              Title
              <input
                value={task.title}
                maxLength={200}
                onChange={(e) =>
                  change({
                    ...content,
                    tasks: content.tasks.map((t, i) =>
                      i === index ? { ...t, title: e.target.value } : t,
                    ),
                  })
                }
              />
            </label>
            <label>
              Instructions
              <textarea
                value={task.description}
                maxLength={4000}
                onChange={(e) =>
                  change({
                    ...content,
                    tasks: content.tasks.map((t, i) =>
                      i === index ? { ...t, description: e.target.value } : t,
                    ),
                  })
                }
              />
            </label>
            <label>
              Days after the deal is won (blank for no due date)
              <input
                type="number"
                min={0}
                max={3650}
                value={task.dueAfterDays ?? ""}
                onChange={(e) =>
                  change({
                    ...content,
                    tasks: content.tasks.map((t, i) =>
                      i === index
                        ? {
                            ...t,
                            dueAfterDays:
                              e.target.value === ""
                                ? null
                                : Number(e.target.value),
                          }
                        : t,
                    ),
                  })
                }
              />
            </label>
            <button
              className="danger"
              type="button"
              onClick={() =>
                change({
                  ...content,
                  tasks: content.tasks.filter((_, i) => i !== index),
                })
              }
            >
              Remove task
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          disabled={content.tasks.length >= 50}
          onClick={() =>
            change({
              ...content,
              tasks: [
                ...content.tasks,
                {
                  key: `task-${crypto.randomUUID()}`,
                  title: "New task",
                  description: "",
                  dueAfterDays: null,
                },
              ],
            })
          }
        >
          Add task
        </button>
        <button
          type="button"
          onClick={() =>
            void perform(async () =>
              setPreview(
                OnboardingTemplateConfiguration.parse(
                  await actions.execute(
                    "projects.configuration.preview",
                    content,
                  ),
                ),
              ),
            )
          }
        >
          Validate and preview
        </button>
        {preview && (
          <section aria-label="Template preview">
            <h3>{preview.name}</h3>
            <p>{preview.description}</p>
            <ol>
              {preview.tasks.map((t) => (
                <li key={t.key}>
                  {t.title} —{" "}
                  {t.dueAfterDays === null
                    ? "No due date"
                    : `Day ${t.dueAfterDays}`}
                  <p>{t.description}</p>
                </li>
              ))}
            </ol>
          </section>
        )}
        <button
          type="button"
          className="primary"
          disabled={!preview}
          onClick={() =>
            void perform(() =>
              mutate("projects.configuration.publish", {
                content,
                expectedRevision: current?.revision ?? null,
              }),
            )
          }
        >
          Publish template
        </button>
        <button
          className="quiet"
          type="button"
          onClick={() =>
            void perform(async () => {
              setPreview(null);
              await load();
            })
          }
        >
          Reload saved template
        </button>
      </fieldset>
      <h3>Publication history</h3>
      <p>
        {current
          ? `Current revision: ${current.revision}`
          : "No published revision. The built-in default is active."}
      </p>
      <ol>
        {history.map((revision) => (
          <li key={revision.id}>
            Revision {revision.revision} ·{" "}
            {new Date(revision.createdAt).toLocaleString()} ·{" "}
            {revision.actor.id}
            {revision.id !== current?.id && (
              <button
                type="button"
                disabled={busy || !ready}
                onClick={() =>
                  void perform(() =>
                    mutate("projects.configuration.revert", {
                      revisionId: revision.id,
                      expectedRevision: current!.revision,
                    }),
                  )
                }
              >
                Revert to revision {revision.revision}
              </button>
            )}
          </li>
        ))}
      </ol>
      {moreHistory && (
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            void perform(async () => {
              const page = State.parse(
                await actions.execute("projects.configuration.get", {
                  before: history.at(-1)!.revision,
                }),
              );
              setHistory([...history, ...page.history]);
              setMoreHistory(page.history.length === 50);
            })
          }
        >
          Earlier revisions
        </button>
      )}
    </details>
  );
}
