import { useEffect, useState } from "react";
import { z } from "zod";
import {
  AgentIdentity,
  AgentProfile,
  AgentRoleTemplate,
} from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
import { useMutation } from "./web-actions.ts";
import { RUNNER_LABEL, type RunnerKind } from "./web-format.ts";
import { Owen } from "@owneverything/ui";

export type Template = z.infer<typeof AgentRoleTemplate>;
type Identity = z.infer<typeof AgentIdentity>;

/** The ready-made roles an owner can start an agent from. */
export function RoleTemplatesSection({
  actions,
  use,
}: {
  actions: ActionClient;
  use: (template: Template) => void;
}) {
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    let active = true;
    void actions
      .execute("agents.template.list", {})
      .then((res) => {
        if (active) {
          setTemplates(z.array(AgentRoleTemplate).parse(res));
          setLoadError("");
        }
      })
      .catch((err) => {
        if (active) setLoadError(errorText(err));
      });
    return () => {
      active = false;
    };
  }, [actions]);

  return (
    <section className="module-section" aria-labelledby="role-templates-title">
      <div className="module-section-heading">
        <div>
          <h2 id="role-templates-title">Role templates</h2>
          <p>
            Start an agent from a ready-made role with its permissions,
            triggers, limits and approval policy.
          </p>
        </div>
      </div>
      {loadError && (
        <p role="alert" className="notice danger">
          <span>{loadError}</span>
        </p>
      )}
      {templates === null && !loadError && (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading role templates…
        </p>
      )}
      {templates?.length === 0 && (
        <p className="module-empty">No role templates are available.</p>
      )}
      {templates && templates.length > 0 && (
        <div className="table-scroll">
          <table className="list-table agents-wide-second">
            <thead>
              <tr>
                <th scope="col">Template</th>
                <th scope="col" className="col-secondary">
                  What it does
                </th>
                <th scope="col">Runner</th>
              </tr>
            </thead>
            <tbody>
              {templates.map((template) => (
                <tr key={template.id}>
                  <td>
                    <button
                      type="button"
                      className="record-link"
                      aria-label={`Use ${template.name}`}
                      onClick={() => use(template)}
                    >
                      <span>
                        {template.name}
                        {/* On a narrow list the description's column leaves and it reads here instead. */}
                        <small className="agents-folded">
                          {template.description}
                        </small>
                      </span>
                    </button>
                  </td>
                  <td
                    className="muted col-secondary"
                    title={template.description}
                  >
                    {template.description}
                  </td>
                  <td>{RUNNER_LABEL[template.defaultRunnerKind]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Names the new agent and creates it from the template, in the side panel. */
export function TemplateForm({
  titleId,
  template,
  members,
  actions,
  created,
  cancel,
}: {
  titleId: string;
  template: Template;
  members: readonly { id: string; name: string }[];
  actions: ActionClient;
  created: (identity: Identity) => void;
  cancel: () => void;
}) {
  const [slug, setSlug] = useState(template.defaultSlug);
  const [name, setName] = useState(template.name);
  const [responsibleUserId, setResponsibleUserId] = useState("");
  const [runnerKind, setRunnerKind] = useState<RunnerKind>(
    template.defaultRunnerKind,
  );
  const mutation = useMutation(actions);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void mutation.execute(
          "agents.template.instantiate",
          {
            templateId: template.id,
            agentId: `agent:${slug}`,
            name,
            responsibleUserId,
            runnerKind,
          },
          (out) =>
            created(
              z
                .object({ identity: AgentIdentity, profile: AgentProfile })
                .parse(out).identity,
            ),
        );
      }}
    >
      <h2 id={titleId}>New agent from {template.name}</h2>
      <p>{template.description}</p>
      <dl className="record-properties agents-facts">
        <dt>Apps</dt>
        <dd className={template.suggestedApps.length ? "agents-id" : undefined}>
          {template.suggestedApps.join(", ") || "None"}
        </dd>
        <dt>Memory</dt>
        <dd className={template.memoryScopes.length ? "agents-id" : undefined}>
          {template.memoryScopes.join(", ") || "None"}
        </dd>
      </dl>
      <fieldset className="record-fields" disabled={mutation.busy}>
        <div className="record-field-pair">
          <label>
            Name
            <input
              required
              autoFocus
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div>
            <label>
              Agent ID
              <input
                required
                pattern="[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?"
                aria-describedby="template-agent-id-help"
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase())}
              />
            </label>
            <p id="template-agent-id-help" className="record-caption">
              Saved as agent:{slug || "<id>"}. It cannot be changed later.
            </p>
          </div>
        </div>
        <div className="record-field-pair">
          <label>
            Responsible member
            <select
              required
              value={responsibleUserId}
              onChange={(e) => setResponsibleUserId(e.target.value)}
            >
              <option value="">Choose an owner or editor</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Runner
            <select
              value={runnerKind}
              onChange={(e) => setRunnerKind(e.target.value as RunnerKind)}
            >
              <RunnerOptions />
            </select>
          </label>
        </div>
      </fieldset>
      {mutation.error && (
        <p role="alert" className="notice danger">
          <span>{mutation.error}</span>
        </p>
      )}
      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={mutation.busy}
          onClick={cancel}
        >
          Cancel
        </button>
        <button className="primary" type="submit" disabled={mutation.busy}>
          {mutation.busy ? "Creating agent…" : "Create agent"}
        </button>
      </div>
    </form>
  );
}

export function RunnerOptions() {
  return (
    <>
      <option value="builtin">Built-in workspace runner</option>
      <option value="webhook">Webhook or MCP runner</option>
      <option value="cli">CLI subprocess runner</option>
    </>
  );
}
