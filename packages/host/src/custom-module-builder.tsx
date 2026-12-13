import { useEffect, useRef, useState, type ComponentPropsWithRef, type ComponentType } from "react";
import {
  CUSTOM_MODULE_BLUEPRINTS,
  CreateCustomModuleInput,
  CustomModuleIcon,
  CustomModuleView,
  defaultKeyPrefixForSlug,
  type CustomModuleField,
  type CustomModuleFieldType,
  type CustomModuleLayout,
  type CustomModuleTone,
} from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
import { AskAi } from "@owneverything/ui";
import { Plus } from "@phosphor-icons/react/Plus";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { Trash } from "@phosphor-icons/react/Trash";
import {
  CUSTOM_MODULE_ICON_LABELS,
  iconForCustomModule,
} from "./custom-module-icons.ts";

type BuilderMode = "blueprints" | "custom" | "ai";

interface DraftField {
  key: string;
  label: string;
  type: CustomModuleFieldType;
  required: boolean;
  optionsText: string;
  showInCard: boolean;
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

const DEFAULT_TONES: readonly CustomModuleTone[] = [
  "blue",
  "purple",
  "amber",
  "green",
  "red",
  "gray",
];

function parseOptionsText(text: string) {
  return text
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((label, idx) => ({
      value: label
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || `opt_${idx + 1}`,
      label,
      tone: DEFAULT_TONES[idx % DEFAULT_TONES.length],
    }));
}

function defaultCustomFields(): DraftField[] {
  return [
    {
      key: "status",
      label: "Status",
      type: "select",
      required: true,
      optionsText: "New, Triaged, In progress, Done",
      showInCard: true,
    },
    {
      key: "priority",
      label: "Priority",
      type: "select",
      required: false,
      optionsText: "High, Medium, Low",
      showInCard: true,
    },
  ];
}

function buildAiModulePrompt(request: string): string {
  const goal = request.trim();
  const base =
    "Create a new declarative custom module in OwnEverything using `workspace_customModule_create`. " +
    "First inspect existing modules with `workspace_customModule_list` so the slug does not collide. " +
    "Include typed fields (with a select `statusField` when workflow stages apply), 1-2 `agentActions` with `{{key}}` / `{{title}}` / `{{description}}` prompt templates, and a bundled Business Memory `playbook`.";
  return goal ? `${base}\n\nWhat I want to build:\n${goal}` : base;
}

export interface CustomModuleBuilderDialogProps {
  open: boolean;
  Dialog: ComponentType<ComponentPropsWithRef<"dialog">> | "dialog";
  actions?: ActionClient | undefined;
  existingSlugs: ReadonlySet<string>;
  onClose: () => void;
  onCreated: (mod: CustomModuleView) => void | Promise<void>;
}

export function CustomModuleBuilderDialog({
  open,
  Dialog,
  actions,
  existingSlugs,
  onClose,
  onCreated,
}: CustomModuleBuilderDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<BuilderMode>("blueprints");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  // Custom visual builder state
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [singularName, setSingularName] = useState("Item");
  const [keyPrefix, setKeyPrefix] = useState("");
  const [description, setDescription] = useState("");
  const [icon, setIcon] = useState<CustomModuleIcon>("lightbulb");
  const [defaultLayout, setDefaultLayout] =
    useState<CustomModuleLayout>("cards");
  const [fields, setFields] = useState<DraftField[]>(defaultCustomFields);
  const [agentActionLabel, setAgentActionLabel] = useState("Work on with AI");
  const [agentActionPrompt, setAgentActionPrompt] = useState(
    "Review {{key}}: {{title}}\n\n{{description}}\n\nPropose concrete next steps and update {{key}} when ready.",
  );
  const [playbookTitle, setPlaybookTitle] = useState("");
  const [playbookBody, setPlaybookBody] = useState("");

  useEffect(() => {
    const node = dialogRef.current;
    if (!open) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [open]);

  if (!open) return null;

  function loadBlueprintIntoBuilder(
    spec: (typeof CUSTOM_MODULE_BLUEPRINTS)[number]["spec"],
  ) {
    setName(spec.name);
    setSlug(spec.slug);
    setSlugTouched(true);
    setSingularName(spec.singularName);
    setKeyPrefix(spec.keyPrefix ?? defaultKeyPrefixForSlug(spec.slug));
    setDescription(spec.description);
    setIcon(spec.icon);
    setDefaultLayout(spec.defaultLayout);
    setFields(
      spec.fields.map((f) => ({
        key: f.key,
        label: f.label,
        type: f.type,
        required: f.required,
        optionsText: (f.options ?? []).map((o) => o.label).join(", "),
        showInCard: f.showInCard,
      })),
    );
    setAgentActionLabel(spec.agentActions[0]?.label ?? "");
    setAgentActionPrompt(spec.agentActions[0]?.promptTemplate ?? "");
    setPlaybookTitle(spec.playbook?.title ?? "");
    setPlaybookBody(spec.playbook?.body ?? "");
    setError("");
    setMode("custom");
  }

  async function submitSpec(rawSpec: unknown) {
    setError("");
    const parsed = CreateCustomModuleInput.safeParse(rawSpec);
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "Invalid module definition.");
      return;
    }
    if (!actions) {
      const now = new Date().toISOString();
      const spec = parsed.data;
      const demoMod: CustomModuleView = {
        id: `demo-custom-${spec.slug}-${Date.now()}`,
        slug: spec.slug,
        name: spec.name,
        singularName: spec.singularName,
        keyPrefix: spec.keyPrefix ?? defaultKeyPrefixForSlug(spec.slug),
        description: spec.description,
        icon: spec.icon,
        enabled: true,
        defaultLayout: spec.defaultLayout,
        statusField: spec.statusField ?? null,
        fields: spec.fields,
        agentActions: spec.agentActions,
        playbook: spec.playbook ?? null,
        automationTemplate: spec.automationTemplate ?? null,
        recordCount: 0,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await onCreated(demoMod);
      onClose();
      return;
    }
    setSaving(true);
    try {
      const created = CustomModuleView.parse(
        await actions.execute(
          "workspace.customModule.create",
          parsed.data,
          crypto.randomUUID(),
        ),
      );
      await onCreated(created);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  function handleCustomSubmit() {
    const builtFields: CustomModuleField[] = [];
    for (const f of fields) {
      const cleanKey = f.key.trim();
      const cleanLabel = f.label.trim();
      if (!cleanKey || !cleanLabel) continue;
      const isChoice = f.type === "select" || f.type === "multiselect";
      builtFields.push({
        key: cleanKey,
        label: cleanLabel,
        type: f.type,
        required: f.required,
        showInCard: f.showInCard,
        ...(isChoice ? { options: parseOptionsText(f.optionsText) } : {}),
      });
    }
    const statusCandidate = builtFields.find((f) => f.type === "select")?.key;
    const cleanSlug = (slug || slugify(name)).trim();
    const cleanPrefix = (
      keyPrefix.trim().toUpperCase() || defaultKeyPrefixForSlug(cleanSlug)
    ).slice(0, 6);
    const agentActions =
      agentActionLabel.trim() && agentActionPrompt.trim()
        ? [
            {
              id: slugify(agentActionLabel) || "run-agent",
              label: agentActionLabel.trim(),
              promptTemplate: agentActionPrompt.trim(),
            },
          ]
        : [];
    const playbook =
      playbookTitle.trim() && playbookBody.trim()
        ? {
            title: playbookTitle.trim(),
            category: "playbook" as const,
            body: playbookBody.trim(),
          }
        : null;

    void submitSpec({
      slug: cleanSlug,
      name: name.trim(),
      singularName: singularName.trim() || "Item",
      keyPrefix: cleanPrefix,
      description: description.trim(),
      icon,
      enabled: true,
      defaultLayout,
      ...(statusCandidate ? { statusField: statusCandidate } : {}),
      fields: builtFields,
      agentActions,
      playbook,
    });
  }

  return (
    <Dialog
      ref={dialogRef}
      aria-labelledby="custom-module-builder-title"
      aria-busy={saving}
      onClose={() => {
        if (!saving) onClose();
      }}
    >
      <h2 id="custom-module-builder-title">New workspace module</h2>
      <p className="view-description">
        Add a Postgres-backed module to your sidebar, catalog, and MCP tools
        with zero rebuilds.
      </p>

      <div
        className="segmented catalog-builder-tabs"
        role="group"
        aria-label="Creation mode"
      >
        <button
          type="button"
          aria-pressed={mode === "blueprints"}
          onClick={() => {
            setMode("blueprints");
            setError("");
          }}
        >
          Blueprints
        </button>
        <button
          type="button"
          aria-pressed={mode === "custom"}
          onClick={() => {
            setMode("custom");
            setError("");
          }}
        >
          Build custom
        </button>
        <button
          type="button"
          aria-pressed={mode === "ai"}
          onClick={() => {
            setMode("ai");
            setError("");
          }}
        >
          <Sparkle size={13} aria-hidden="true" /> Describe with AI
        </button>
      </div>

      {error && (
        <p role="alert" className="notice danger">
          <span>{error}</span>
        </p>
      )}

      {mode === "blueprints" ? (
        <div className="catalog-blueprint-list">
          {CUSTOM_MODULE_BLUEPRINTS.map((bp) => {
            const Icon = iconForCustomModule(bp.spec.icon);
            const installed = existingSlugs.has(bp.spec.slug);
            return (
              <article
                key={bp.id}
                className="catalog-blueprint-card"
                data-blueprint-id={bp.id}
              >
                <div className="catalog-blueprint-head">
                  <span className="catalog-card-icon" aria-hidden="true">
                    <Icon size={18} />
                  </span>
                  <div className="catalog-card-title">
                    <h3>{bp.spec.name}</h3>
                    <p className="catalog-meta">
                      <span>/{bp.spec.slug}</span>
                      <span>{bp.spec.fields.length} fields</span>
                      <span>{bp.spec.defaultLayout}</span>
                      {bp.spec.playbook && <span>Playbook included</span>}
                    </p>
                  </div>
                </div>
                <p className="catalog-card-description">{bp.tagline}</p>
                <div className="catalog-actions">
                  {installed ? (
                    <span className="badge success">Already in workspace</span>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={saving}
                        onClick={() => void submitSpec(bp.spec)}
                      >
                        <Plus size={14} weight="bold" aria-hidden="true" />
                        {saving ? "Creating…" : "Create module"}
                      </button>
                      <button
                        type="button"
                        className="quiet"
                        disabled={saving}
                        onClick={() => loadBlueprintIntoBuilder(bp.spec)}
                      >
                        Customize
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      ) : mode === "ai" ? (
        <div className="catalog-section">
          <AskAi
            title="Describe your module in plain English"
            description="Your connected AI client calls workspace_customModule_create directly over MCP, adding the new module to your sidebar and catalog live."
            label="What module do you want to build?"
            placeholder="e.g. A Customer Feedback hub with status triage, impact score, source link, and a Triage with AI button…"
            examples={[
              "A Product Ideas triage board with status, priority, category, tags, and a Start implementation button",
              "A Hiring Pipeline board tracking candidates by role, seniority, portfolio URL, and interview stage",
              "A Requests & Intake triage board with urgency, requester, department, and AI triage notes",
              "A Vendor Renewal tracker table with annual spend, renewal date, and billing portal link",
            ]}
            prompt={buildAiModulePrompt}
            copiedHint="Copied! Paste into your MCP-connected AI client."
          />
        </div>
      ) : (
        <form
          id="custom-module-builder-form"
          onSubmit={(e) => {
            e.preventDefault();
            handleCustomSubmit();
          }}
        >
          <fieldset className="record-fields" disabled={saving}>
            <div className="record-field-pair">
              <label>
                <span>Module name</span>
                <input
                  type="text"
                  required
                  placeholder="e.g. Ideas Triage"
                  value={name}
                  onChange={(e) => {
                    const next = e.target.value;
                    setName(next);
                    if (!slugTouched) setSlug(slugify(next));
                  }}
                />
              </label>
              <label>
                <span>URL slug</span>
                <input
                  type="text"
                  required
                  placeholder="ideas"
                  value={slug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setSlug(e.target.value.toLowerCase());
                  }}
                />
              </label>
            </div>

            <div className="record-field-pair">
              <label>
                <span>Singular item name</span>
                <input
                  type="text"
                  placeholder="Idea"
                  value={singularName}
                  onChange={(e) => setSingularName(e.target.value)}
                />
              </label>
              <label>
                <span>Key prefix (2–6 letters)</span>
                <input
                  type="text"
                  placeholder="IDEA"
                  maxLength={6}
                  value={keyPrefix}
                  onChange={(e) => setKeyPrefix(e.target.value.toUpperCase())}
                />
              </label>
            </div>

            <label>
              <span>Description</span>
              <input
                type="text"
                placeholder="One sentence describing what this module tracks"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </label>

            <div className="record-field-pair">
              <label>
                <span>Icon</span>
                <select
                  value={icon}
                  onChange={(e) =>
                    setIcon(e.target.value as CustomModuleIcon)
                  }
                >
                  {CustomModuleIcon.options.map((iconKey) => (
                    <option key={iconKey} value={iconKey}>
                      {CUSTOM_MODULE_ICON_LABELS[iconKey]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>Default layout</span>
                <select
                  value={defaultLayout}
                  onChange={(e) =>
                    setDefaultLayout(e.target.value as CustomModuleLayout)
                  }
                >
                  <option value="cards">Cards (stream)</option>
                  <option value="board">Board (Kanban)</option>
                  <option value="table">Table</option>
                </select>
              </label>
            </div>

            <section className="catalog-section">
              <div className="catalog-builder-section-head">
                <h3>Fields</h3>
                <button
                  type="button"
                  className="quiet"
                  onClick={() =>
                    setFields((prev) => [
                      ...prev,
                      {
                        key: `field_${prev.length + 1}`,
                        label: `Field ${prev.length + 1}`,
                        type: "text",
                        required: false,
                        optionsText: "",
                        showInCard: true,
                      },
                    ])
                  }
                >
                  <Plus size={13} aria-hidden="true" /> Add field
                </button>
              </div>
              <div className="catalog-builder-fields">
                {fields.map((field, index) => (
                  <div key={index} className="catalog-builder-field-row">
                    <input
                      type="text"
                      aria-label="Field label"
                      placeholder="Label"
                      value={field.label}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFields((prev) =>
                          prev.map((item, i) =>
                            i === index
                              ? {
                                  ...item,
                                  label: val,
                                  key: val
                                    .toLowerCase()
                                    .replace(/[^a-z0-9]+/g, "_")
                                    .replace(/^_+|_+$/g, "") || item.key,
                                }
                              : item,
                          ),
                        );
                      }}
                    />
                    <select
                      aria-label="Field type"
                      value={field.type}
                      onChange={(e) =>
                        setFields((prev) =>
                          prev.map((item, i) =>
                            i === index
                              ? {
                                  ...item,
                                  type: e.target.value as CustomModuleFieldType,
                                }
                              : item,
                          ),
                        )
                      }
                    >
                      <option value="select">Select</option>
                      <option value="multiselect">Multi-select</option>
                      <option value="text">Text</option>
                      <option value="longtext">Long text</option>
                      <option value="number">Number</option>
                      <option value="date">Date</option>
                      <option value="url">URL</option>
                      <option value="boolean">Checkbox</option>
                    </select>
                    {(field.type === "select" ||
                      field.type === "multiselect") && (
                      <input
                        type="text"
                        aria-label="Select options"
                        placeholder="Options (comma-separated)"
                        value={field.optionsText}
                        onChange={(e) =>
                          setFields((prev) =>
                            prev.map((item, i) =>
                              i === index
                                ? { ...item, optionsText: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    )}
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Remove field ${field.label}`}
                      onClick={() =>
                        setFields((prev) => prev.filter((_, i) => i !== index))
                      }
                    >
                      <Trash size={14} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            </section>

            <section className="catalog-section">
              <h3>Record AI action button (optional)</h3>
              <label>
                <span>Button label</span>
                <input
                  type="text"
                  placeholder="Start implementation"
                  value={agentActionLabel}
                  onChange={(e) => setAgentActionLabel(e.target.value)}
                />
              </label>
              <label>
                <span>Prompt template (supports {"{{key}}"}, {"{{title}}"}, {"{{description}}"})</span>
                <textarea
                  rows={3}
                  value={agentActionPrompt}
                  onChange={(e) => setAgentActionPrompt(e.target.value)}
                />
              </label>
            </section>

            <section className="catalog-section">
              <h3>Bundled Business Memory playbook (optional)</h3>
              <label>
                <span>Playbook title</span>
                <input
                  type="text"
                  placeholder="When to log items here"
                  value={playbookTitle}
                  onChange={(e) => setPlaybookTitle(e.target.value)}
                />
              </label>
              <label>
                <span>Playbook instructions for team &amp; AI</span>
                <textarea
                  rows={3}
                  placeholder="Explain when teammates and connected AI clients should create or update records in this module…"
                  value={playbookBody}
                  onChange={(e) => setPlaybookBody(e.target.value)}
                />
              </label>
            </section>
          </fieldset>
        </form>
      )}

      <div className="dialog-actions">
        <button
          type="button"
          className="quiet"
          disabled={saving}
          onClick={onClose}
        >
          Close
        </button>
        {mode === "custom" && (
          <button
            type="submit"
            form="custom-module-builder-form"
            className="primary"
            disabled={saving}
          >
            {saving ? "Creating…" : "Create module"}
          </button>
        )}
      </div>
    </Dialog>
  );
}
