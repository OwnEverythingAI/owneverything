import { standardOnboardingTemplate } from "./onboarding-template.ts";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  ConfigurationRevision,
  OnboardingTemplateConfiguration,
  type WorkspaceMember,
} from "@owneverything/contracts";
import { formatDateTime } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { Plus } from "@phosphor-icons/react/Plus";
import { Trash } from "@phosphor-icons/react/Trash";
import { actorName } from "./workflow-web.ts";
import { Owen } from "@owneverything/ui";

type Template = z.infer<typeof OnboardingTemplateConfiguration>;
type Revision = z.infer<typeof ConfigurationRevision>;
type Member = z.infer<typeof WorkspaceMember>;
const initial: Template = standardOnboardingTemplate("Customer");
const State = z.object({
  current: ConfigurationRevision.nullable(),
  history: z.array(ConfigurationRevision),
  override: z.string().nullable(),
});

/**
 * Edits the template for projects created from won deals as configuration
 * (ADR 0015): validate and preview a draft, publish it as a new revision, or
 * revert to an earlier one. Existing projects never change.
 */
export function OnboardingConfigurationEditor({
  actions,
  Dialog = "dialog",
  members,
}: {
  actions: ActionClient;
  Dialog: ModulePageProps["Dialog"];
  members: readonly Member[];
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [opened, setOpened] = useState(false);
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
  // An unpublished draft survives closing the dialog; `kept` says so on return.
  const dirty = useRef(false);
  const [kept, setKept] = useState(false);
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
    dirty.current = false;
    setKept(false);
  }
  useEffect(() => {
    if (!opened || dirty.current) return;
    let cancelled = false;
    setBusy(true);
    setReady(false);
    setError("");
    setPreview(null);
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
        if (!cancelled)
          setError(
            e instanceof Error ? e.message : "Unable to load the template",
          );
      })
      .finally(() => {
        if (!cancelled) setBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, opened]);
  function change(next: Template) {
    dirty.current = true;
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
  const locked = busy || !ready;
  return (
    <>
      <button
        type="button"
        className="quiet projects-template-open"
        aria-label="Onboarding template settings"
        title="Onboarding template settings"
        onClick={() => {
          setKept(dirty.current);
          setOpened(true);
          dialog.current?.showModal();
        }}
      >
        <GearSix size={16} aria-hidden="true" />
        <span>Onboarding template settings</span>
      </button>
      <Dialog
        ref={dialog}
        className="record-dialog"
        aria-labelledby="onboarding-template-title"
        aria-busy={busy}
        onClose={() => setOpened(false)}
      >
        <h2 id="onboarding-template-title">Onboarding template</h2>
        <p className="record-caption">
          A won deal creates a project from this template. Publishing changes
          future projects only; existing projects and tasks keep their plan.
        </p>
        {override && (
          <p className="notice" role="status">
            The {override} plugin controls onboarding. It may adjust this
            template or replace it. The preview shows the template before the
            plugin runs.
          </p>
        )}
        {!ready && !error && (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading template…
          </p>
        )}
        {kept && (
          <p className="notice" role="status">
            Your unpublished changes are still here. Reload the saved template
            to discard them.
          </p>
        )}
        <fieldset className="record-fields" disabled={locked}>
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
        </fieldset>
        <ol className="projects-template-tasks" aria-label="Template tasks">
          {content.tasks.map((task, index) => {
            const edit = (patch: Partial<Template["tasks"][number]>) =>
              change({
                ...content,
                tasks: content.tasks.map((t, i) =>
                  i === index ? { ...t, ...patch } : t,
                ),
              });
            return (
              <li key={task.key}>
                <fieldset
                  className="record-fields"
                  aria-label={`Task ${index + 1}`}
                  disabled={locked}
                >
                  <div className="projects-template-task-head">
                    <span>Task {index + 1}</span>
                    <button
                      className="icon-button"
                      type="button"
                      aria-label={`Remove task ${index + 1}`}
                      title="Remove task"
                      onClick={() =>
                        change({
                          ...content,
                          tasks: content.tasks.filter((_, i) => i !== index),
                        })
                      }
                    >
                      <Trash size={16} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="projects-template-task-line">
                    <label>
                      Title
                      <input
                        value={task.title}
                        maxLength={200}
                        onChange={(e) => edit({ title: e.target.value })}
                      />
                    </label>
                    <label>
                      Due, days after the deal is won
                      <input
                        type="number"
                        min={0}
                        max={3650}
                        placeholder="No due date"
                        value={task.dueAfterDays ?? ""}
                        onChange={(e) =>
                          edit({
                            dueAfterDays:
                              e.target.value === ""
                                ? null
                                : Number(e.target.value),
                          })
                        }
                      />
                    </label>
                  </div>
                  <label>
                    Instructions
                    <textarea
                      value={task.description}
                      maxLength={4000}
                      onChange={(e) => edit({ description: e.target.value })}
                    />
                  </label>
                </fieldset>
              </li>
            );
          })}
        </ol>
        <button
          type="button"
          disabled={locked || content.tasks.length >= 50}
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
          <Plus size={14} aria-hidden="true" />
          Add task
        </button>
        {preview && (
          <section
            className="projects-template-preview"
            aria-label="Template preview"
          >
            <h3>{preview.name}</h3>
            {preview.description && <p>{preview.description}</p>}
            <ol>
              {preview.tasks.map((t) => (
                <li key={t.key}>
                  <strong>{t.title}</strong>
                  <small>
                    {t.dueAfterDays === null
                      ? "No due date"
                      : `Due on day ${t.dueAfterDays}`}
                  </small>
                  {t.description && <p>{t.description}</p>}
                </li>
              ))}
            </ol>
          </section>
        )}
        <section className="projects-revisions" aria-label="Publication history">
          <div className="projects-revisions-heading">
            <h3>Publication history</h3>
            <button
              className="quiet"
              type="button"
              disabled={locked}
              onClick={() =>
                void perform(async () => {
                  setPreview(null);
                  await load();
                })
              }
            >
              Reload saved template
            </button>
          </div>
          <p>
            {current
              ? `Current revision: ${current.revision}`
              : "No published revision. The built-in default is active."}
          </p>
          <ol>
            {history.map((revision) => (
              <li key={revision.id}>
                <span>
                  Revision {revision.revision} ·{" "}
                  <time dateTime={revision.createdAt}>
                    {formatDateTime(revision.createdAt)}
                  </time>{" "}
                  · {actorName(revision.actor, members)}
                </span>
                {revision.id !== current?.id && (
                  <button
                    type="button"
                    className="quiet"
                    disabled={locked}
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
              className="quiet"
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
        </section>
        {error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button
            className="quiet"
            type="button"
            onClick={() => dialog.current?.close()}
          >
            Close
          </button>
          <button
            type="button"
            disabled={locked}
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
          <button
            type="button"
            className="primary"
            disabled={locked || !preview}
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
        </div>
      </Dialog>
    </>
  );
}
