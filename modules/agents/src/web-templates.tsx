import { useEffect, useState } from "react";
import { z } from "zod";
import { AgentIdentity, AgentProfile, AgentRoleTemplate } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { errorText, useMutation } from "./web-actions.ts";

type Template = z.infer<typeof AgentRoleTemplate>;

export function RoleTemplatesSection({
  actions,
  members,
  onInstantiated,
}: {
  actions: ActionClient;
  members: readonly { id: string; name: string }[];
  onInstantiated: (agentId: string) => void;
}) {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [loadError, setLoadError] = useState("");
  const [selectedId, setSelectedId] = useState<Template["id"] | "">("");
  const [slug, setSlug] = useState("");
  const [name, setName] = useState("");
  const [responsibleUserId, setResponsibleUserId] = useState("");
  const [runnerKind, setRunnerKind] = useState<"builtin" | "webhook" | "cli">("builtin");
  const mutation = useMutation(actions);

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

  const activeTemplate = templates.find((t) => t.id === selectedId) ?? null;

  return (
    <section className="agents-card" aria-labelledby="role-templates-title">
      <h2 id="role-templates-title">Role templates</h2>
      <p>
        Instantiate a ready-made agent role with scoped actions, memory scopes,
        budgets, triggers, and Approvals Inbox policy.
      </p>
      {loadError && (
        <p role="alert" className="agents-error">
          {loadError}
        </p>
      )}
      <div className="agents-template-grid">
        {templates.map((tpl) => (
          <article className="agents-template-card" key={tpl.id}>
            <div className="agents-section-heading">
              <h3>{tpl.name}</h3>
              <span className="agents-badge">{tpl.defaultRunnerKind}</span>
            </div>
            <p className="agents-muted">{tpl.description}</p>
            <div className="agents-template-chips">
              {tpl.suggestedApps.map((app) => (
                <span key={`app:${app}`} className="agents-chip">
                  {app}
                </span>
              ))}
              {tpl.memoryScopes.map((scope) => (
                <span key={`scope:${scope}`} className="agents-chip">
                  memory: {scope}
                </span>
              ))}
            </div>
            <div className="agents-template-foot">
              <button
                type="button"
                onClick={() => {
                  setSelectedId(tpl.id);
                  setSlug(tpl.defaultSlug);
                  setName(tpl.name);
                  setRunnerKind(tpl.defaultRunnerKind);
                }}
              >
                Use {tpl.name}
              </button>
            </div>
          </article>
        ))}
      </div>
      {activeTemplate && (
        <form
          className="agents-inset-form"
          aria-label={`Instantiate ${activeTemplate.name}`}
          onSubmit={(event) => {
            event.preventDefault();
            void mutation.execute(
              "agents.template.instantiate",
              {
                templateId: activeTemplate.id,
                agentId: `agent:${slug}`,
                name,
                responsibleUserId,
                runnerKind,
              },
              (out) => {
                const parsed = z
                  .object({ identity: AgentIdentity, profile: AgentProfile })
                  .parse(out);
                setSelectedId("");
                setSlug("");
                setName("");
                onInstantiated(parsed.identity.agentId);
              },
            );
          }}
        >
          <h3>Create from template: {activeTemplate.name}</h3>
          <fieldset disabled={mutation.busy}>
            <div className="agents-grid">
              <label>
                Template agent name
                <input
                  required
                  maxLength={100}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label>
                Template agent ID
                <input
                  required
                  pattern="[a-z0-9](?:[a-z0-9\-]{0,62}[a-z0-9])?"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase())}
                />
              </label>
              <label>
                Template responsible member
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
                Template runner
                <select
                  value={runnerKind}
                  onChange={(e) =>
                    setRunnerKind(e.target.value as "builtin" | "webhook" | "cli")
                  }
                >
                  <option value="builtin">Builtin Workspace Runner</option>
                  <option value="webhook">Webhook / MCP Runner</option>
                  <option value="cli">CLI Subprocess Runner</option>
                </select>
              </label>
            </div>
            {mutation.error && (
              <p role="alert" className="agents-error">
                {mutation.error}
              </p>
            )}
            <div className="agents-actions">
              <button className="primary" type="submit">
                Create from template
              </button>
              <button className="quiet" type="button" onClick={() => setSelectedId("")}>
                Cancel
              </button>
            </div>
          </fieldset>
        </form>
      )}
    </section>
  );
}
