import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  CrmAttributeDefinition,
  CrmAttributeType,
  CrmCustomRecord,
  CrmList,
  CrmObject,
  CrmTargetKind,
} from "@owneverything/contracts";
import { errorText, type ActionClient, type ModulePageProps } from "@owneverything/core/web";
import { createIdempotencyKey } from "@owneverything/ui";
import {
  type CrmAttributeDef,
  type CrmListItem,
  type CrmObjectItem,
  type CustomRecord,
  recordCount,
} from "./web-data.ts";

function slugifyLocal(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `x_${cleaned}`;
  return (prefixed.length >= 2 ? prefixed : `${prefixed}_1`).slice(0, 48);
}

/** Controlled editor for any of the 11 typed CRM custom attributes. */
export function CustomAttributeEditor({
  def,
  value,
  onChange,
  members = [],
  objects = [],
  actions,
  disabled = false,
  idPrefix = "attr",
}: {
  def: CrmAttributeDef;
  value: unknown;
  onChange: (next: unknown) => void;
  members?: readonly { id: string; name: string }[];
  objects?: readonly CrmObjectItem[];
  actions?: ActionClient;
  disabled?: boolean;
  idPrefix?: string;
}) {
  const [refOptions, setRefOptions] = useState<{ id: string; label: string }[]>(
    [],
  );
  const inputId = `${idPrefix}-${def.key}`;

  useEffect(() => {
    if (def.type !== "record_ref" || !actions) return;
    let cancelled = false;
    const kind = def.config.targetKind ?? "custom_record";
    async function loadRefs() {
      if (!actions) return;
      try {
        if (kind === "company" && actions.permissions.includes("customer:read")) {
          const page = z
            .object({ rows: z.array(z.object({ id: z.string(), name: z.string() })) })
            .parse(await actions.execute("crm.company.search", { query: "", limit: 50 }));
          if (!cancelled)
            setRefOptions(page.rows.map((r) => ({ id: r.id, label: r.name })));
        } else if (kind === "contact" && actions.permissions.includes("person:read")) {
          const page = z
            .object({
              rows: z.array(z.object({ id: z.string(), displayName: z.string() })),
            })
            .parse(await actions.execute("crm.contact.search", { query: "", limit: 50 }));
          if (!cancelled)
            setRefOptions(
              page.rows.map((r) => ({ id: r.id, label: r.displayName })),
            );
        } else if (kind === "deal" && actions.permissions.includes("deal:read")) {
          const page = z
            .object({ rows: z.array(z.object({ id: z.string(), name: z.string() })) })
            .parse(await actions.execute("crm.deal.search", { query: "", limit: 50 }));
          if (!cancelled)
            setRefOptions(page.rows.map((r) => ({ id: r.id, label: r.name })));
        } else if (
          kind === "custom_record" &&
          actions.permissions.includes("customer:read")
        ) {
          const slug =
            def.config.targetObjectSlug ??
            objects.find((o) => !o.isSystem)?.slug;
          if (!slug) return;
          const page = z
            .object({ rows: z.array(z.object({ id: z.string(), title: z.string() })) })
            .parse(
              await actions.execute("crm.record.list", {
                objectSlug: slug,
                limit: 50,
              }),
            );
          if (!cancelled)
            setRefOptions(page.rows.map((r) => ({ id: r.id, label: r.title })));
        }
      } catch {
        // Leave options empty if target permissions are missing.
      }
    }
    void loadRefs();
    return () => {
      cancelled = true;
    };
  }, [actions, def.type, def.config.targetKind, def.config.targetObjectSlug, objects]);

  switch (def.type) {
    case "checkbox":
      return (
        <label className="crm-checkbox-inline">
          <input
            id={inputId}
            type="checkbox"
            checked={Boolean(value)}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked)}
          />
          <span>{def.label}</span>
        </label>
      );
    case "number":
    case "currency":
      return (
        <input
          id={inputId}
          type="number"
          step="any"
          aria-label={def.label}
          disabled={disabled}
          placeholder={def.config.placeholder ?? (def.type === "currency" ? "0.00" : "0")}
          value={value === null || value === undefined ? "" : String(value)}
          onChange={(e) => {
            const raw = e.target.value;
            onChange(raw === "" ? null : Number(raw));
          }}
        />
      );
    case "date":
      return (
        <input
          id={inputId}
          type="date"
          aria-label={def.label}
          disabled={disabled}
          value={
            typeof value === "string" ? value.slice(0, 10) : ""
          }
          onChange={(e) => onChange(e.target.value || null)}
        />
      );
    case "select":
      return (
        <select
          id={inputId}
          aria-label={def.label}
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        >
          <option value="">Not set</option>
          {(def.config.options ?? []).map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
        </select>
      );
    case "multi_select": {
      const selected = Array.isArray(value)
        ? value.map((item) => String(item))
        : [];
      return (
        <div className="crm-multi-select-pills" role="group" aria-label={def.label}>
          {(def.config.options ?? []).map((opt) => {
            const checked = selected.includes(opt.id);
            return (
              <label key={opt.id}>
                <input
                  type="checkbox"
                  disabled={disabled}
                  checked={checked}
                  onChange={(e) => {
                    const next = e.target.checked
                      ? [...selected, opt.id]
                      : selected.filter((id) => id !== opt.id);
                    onChange(next.length ? next : null);
                  }}
                />
                <span>{opt.label}</span>
              </label>
            );
          })}
          {!(def.config.options ?? []).length && (
            <small className="record-caption">No options configured</small>
          )}
        </div>
      );
    }
    case "member":
      return (
        <select
          id={inputId}
          aria-label={def.label}
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        >
          <option value="">Unassigned</option>
          {members.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      );
    case "record_ref":
      return (
        <select
          id={inputId}
          aria-label={def.label}
          disabled={disabled}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        >
          <option value="">None</option>
          {refOptions.map((opt) => (
            <option key={opt.id} value={opt.id}>
              {opt.label}
            </option>
          ))}
          {typeof value === "string" &&
            value &&
            !refOptions.some((o) => o.id === value) && (
              <option value={value}>{value.slice(0, 8)}…</option>
            )}
        </select>
      );
    case "url":
      return (
        <input
          id={inputId}
          type="url"
          aria-label={def.label}
          disabled={disabled}
          placeholder={def.config.placeholder ?? "https://example.com"}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        />
      );
    case "email":
      return (
        <input
          id={inputId}
          type="email"
          aria-label={def.label}
          disabled={disabled}
          placeholder={def.config.placeholder ?? "name@example.com"}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        />
      );
    case "text":
    default:
      return (
        <input
          id={inputId}
          type="text"
          aria-label={def.label}
          disabled={disabled}
          placeholder={def.config.placeholder ?? ""}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || null)}
        />
      );
  }
}

export function NewObjectDialog({
  open,
  onClose,
  actions,
  Dialog = "dialog",
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  Dialog?: ModulePageProps["Dialog"];
  onCreated: (obj: CrmObjectItem) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [singularName, setSingularName] = useState("");
  const [pluralName, setPluralName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setName("");
      setSingularName("");
      setPluralName("");
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const created = CrmObject.parse(
        await actions.execute(
          "crm.object.create",
          {
            name: name.trim(),
            ...(singularName.trim() ? { singularName: singularName.trim() } : {}),
            ...(pluralName.trim() ? { pluralName: pluralName.trim() } : {}),
          },
          createIdempotencyKey(),
        ),
      );
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-new-object-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-new-object-title">New object</h2>
        <p className="record-caption">
          A custom object holds records that are not companies, contacts or deals, such as
          subscriptions or accounts.
        </p>
        <fieldset className="record-fields">
          <label>
            Name
            <input
              aria-label="Object name"
              required
              maxLength={80}
              value={name}
              placeholder="e.g. Subscriptions"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <div className="record-field-pair">
            <label>
              Singular label
              <input
                aria-label="Singular name"
                maxLength={60}
                value={singularName}
                placeholder="Subscription"
                onChange={(e) => setSingularName(e.target.value)}
              />
            </label>
            <label>
              Plural label
              <input
                aria-label="Plural name"
                maxLength={60}
                value={pluralName}
                placeholder="Subscriptions"
                onChange={(e) => setPluralName(e.target.value)}
              />
            </label>
          </div>
        </fieldset>
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving || !name.trim()}>
            {saving ? "Creating…" : "Create object"}
          </button>
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}

export function NewListDialog({
  open,
  onClose,
  actions,
  objects,
  Dialog = "dialog",
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  objects: readonly CrmObjectItem[];
  Dialog?: ModulePageProps["Dialog"];
  onCreated: (list: CrmListItem) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [targetKind, setTargetKind] =
    useState<z.infer<typeof CrmTargetKind>>("company");
  const [targetObjectId, setTargetObjectId] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const customObjects = objects.filter((o) => !o.isSystem && !o.archivedAt);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setName("");
      setTargetKind("company");
      setTargetObjectId(customObjects[0]?.id ?? "");
      setDescription("");
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const created = CrmList.parse(
        await actions.execute(
          "crm.list.create",
          {
            name: name.trim(),
            targetKind,
            ...(targetKind === "custom_record" && targetObjectId
              ? { targetObjectId }
              : {}),
            ...(description.trim() ? { description: description.trim() } : {}),
          },
          createIdempotencyKey(),
        ),
      );
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-new-list-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-new-list-title">New list</h2>
        <p className="record-caption">
          Track a workflow or segment across CRM records with list-specific stages and columns.
        </p>
        <fieldset className="record-fields">
          <label>
            List name
            <input
              aria-label="List name"
              required
              maxLength={80}
              value={name}
              placeholder="e.g. Q1 outbound targets"
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Record type
            <select
              aria-label="List record type"
              value={targetKind}
              onChange={(e) =>
                setTargetKind(e.target.value as z.infer<typeof CrmTargetKind>)
              }
            >
              <option value="company">Companies</option>
              <option value="contact">Contacts</option>
              <option value="deal">Deals</option>
              {customObjects.length > 0 && (
                <option value="custom_record">Custom object</option>
              )}
            </select>
          </label>
          {targetKind === "custom_record" && (
            <label>
              Custom object
              <select
                aria-label="Custom object"
                required
                value={targetObjectId}
                onChange={(e) => setTargetObjectId(e.target.value)}
              >
                {customObjects.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.pluralName}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            Description
            <textarea
              aria-label="List description"
              rows={2}
              maxLength={400}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>
        </fieldset>
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving || !name.trim()}>
            {saving ? "Creating…" : "Create list"}
          </button>
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}

export function AddAttributeDialog({
  open,
  onClose,
  actions,
  scopeKind,
  scopeId,
  objects = [],
  Dialog = "dialog",
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  scopeKind: "object" | "list";
  scopeId: string;
  objects?: readonly CrmObjectItem[];
  Dialog?: ModulePageProps["Dialog"];
  onCreated: (attr: CrmAttributeDef) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [label, setLabel] = useState("");
  const [key, setKey] = useState("");
  const [type, setType] = useState<z.infer<typeof CrmAttributeType>>("text");
  const [required, setRequired] = useState(false);
  const [optionsText, setOptionsText] = useState("Tier 1, Tier 2, Tier 3");
  const [currencyCode, setCurrencyCode] = useState("USD");
  const [targetKind, setTargetKind] =
    useState<z.infer<typeof CrmTargetKind>>("company");
  const [targetObjectSlug, setTargetObjectSlug] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setLabel("");
      setKey("");
      setType("text");
      setRequired(false);
      setOptionsText("Option 1, Option 2");
      setCurrencyCode("USD");
      setTargetKind("company");
      setTargetObjectSlug("");
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!label.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const config: Record<string, unknown> = {};
      if (type === "select" || type === "multi_select") {
        const opts = optionsText
          .split(/[\n,]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((optLabel, position) => ({
            id: slugifyLocal(optLabel),
            label: optLabel,
            position,
          }));
        config["options"] = opts;
      } else if (type === "currency") {
        config["currencyCode"] = currencyCode.trim().toUpperCase() || "USD";
      } else if (type === "record_ref") {
        config["targetKind"] = targetKind;
        if (targetKind === "custom_record" && targetObjectSlug) {
          config["targetObjectSlug"] = targetObjectSlug;
        }
      }

      const created = CrmAttributeDefinition.parse(
        await actions.execute(
          "crm.attribute.create",
          {
            scopeKind,
            scopeId,
            label: label.trim(),
            ...(key.trim() ? { key: key.trim() } : {}),
            type,
            config,
            required,
          },
          createIdempotencyKey(),
        ),
      );
      onCreated(created);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-add-attr-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-add-attr-title">Add attribute</h2>
        <fieldset className="record-fields">
          <div className="record-field-pair">
            <label>
              Label
              <input
                aria-label="Attribute label"
                required
                maxLength={80}
                value={label}
                placeholder="e.g. Renewal ARR"
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            <label>
              Key
              <input
                aria-label="Attribute key"
                maxLength={64}
                value={key}
                placeholder={label ? slugifyLocal(label) : "renewal_arr"}
                onChange={(e) => setKey(e.target.value)}
              />
            </label>
          </div>
          <div className="record-field-pair">
            <label>
              Type
              <select
                aria-label="Attribute type"
                value={type}
                onChange={(e) =>
                  setType(e.target.value as z.infer<typeof CrmAttributeType>)
                }
              >
                <option value="text">Text</option>
                <option value="number">Number</option>
                <option value="currency">Currency</option>
                <option value="select">Select</option>
                <option value="multi_select">Multi-select</option>
                <option value="date">Date</option>
                <option value="checkbox">Checkbox</option>
                <option value="url">URL</option>
                <option value="email">Email</option>
                <option value="member">Workspace member</option>
                <option value="record_ref">Record reference</option>
              </select>
            </label>
            <label className="crm-checkbox-inline">
              <input
                type="checkbox"
                checked={required}
                onChange={(e) => setRequired(e.target.checked)}
              />
              <span>Required</span>
            </label>
          </div>
          {(type === "select" || type === "multi_select") && (
            <label>
              Options (comma or newline separated)
              <textarea
                aria-label="Attribute options"
                rows={2}
                value={optionsText}
                onChange={(e) => setOptionsText(e.target.value)}
              />
            </label>
          )}
          {type === "currency" && (
            <label>
              Currency code
              <input
                aria-label="Currency code"
                maxLength={3}
                value={currencyCode}
                onChange={(e) => setCurrencyCode(e.target.value.toUpperCase())}
              />
            </label>
          )}
          {type === "record_ref" && (
            <div className="record-field-pair">
              <label>
                Target record type
                <select
                  aria-label="Target record type"
                  value={targetKind}
                  onChange={(e) =>
                    setTargetKind(e.target.value as z.infer<typeof CrmTargetKind>)
                  }
                >
                  <option value="company">Company</option>
                  <option value="contact">Contact</option>
                  <option value="deal">Deal</option>
                  <option value="custom_record">Custom object</option>
                </select>
              </label>
              {targetKind === "custom_record" && (
                <label>
                  Custom object
                  <select
                    aria-label="Target custom object"
                    value={targetObjectSlug}
                    onChange={(e) => setTargetObjectSlug(e.target.value)}
                  >
                    <option value="">Any custom object</option>
                    {objects
                      .filter((o) => !o.isSystem && !o.archivedAt)
                      .map((o) => (
                        <option key={o.id} value={o.slug}>
                          {o.pluralName}
                        </option>
                      ))}
                  </select>
                </label>
              )}
            </div>
          )}
        </fieldset>
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving || !label.trim()}>
            {saving ? "Saving…" : "Save attribute"}
          </button>
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}

export function BulkEditDialog({
  open,
  onClose,
  actions,
  targetKind,
  ids,
  attributes,
  members,
  objects,
  Dialog = "dialog",
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  targetKind: z.infer<typeof CrmTargetKind>;
  ids: readonly string[];
  attributes: readonly CrmAttributeDef[];
  members: readonly { id: string; name: string }[];
  objects: readonly CrmObjectItem[];
  Dialog?: ModulePageProps["Dialog"];
  onSaved: (count: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selectedKey, setSelectedKey] = useState("");
  const [value, setValue] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setSelectedKey(attributes[0]?.key ?? "");
      setValue(null);
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open, attributes]);

  const activeDef = attributes.find((a) => a.key === selectedKey) ?? null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!activeDef || saving || !ids.length) return;
    setSaving(true);
    setError("");
    try {
      const res = z
        .object({ updatedCount: z.number().int() })
        .parse(
          await actions.execute(
            "crm.record.bulkUpdate",
            {
              targetKind,
              ids: [...ids],
              customAttributes: { [activeDef.key]: value ?? null },
            },
            createIdempotencyKey(),
          ),
        );
      onSaved(res.updatedCount);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-bulk-edit-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-bulk-edit-title">
          Bulk edit {recordCount(ids.length)}
        </h2>
        {attributes.length === 0 ? (
          <p className="record-caption">
            Add a custom attribute first to bulk-edit values across records.
          </p>
        ) : (
          <fieldset className="record-fields">
            <label>
              Attribute
              <select
                aria-label="Bulk attribute"
                value={selectedKey}
                onChange={(e) => {
                  setSelectedKey(e.target.value);
                  setValue(null);
                }}
              >
                {attributes.map((a) => (
                  <option key={a.key} value={a.key}>
                    {a.label}
                  </option>
                ))}
              </select>
            </label>
            {activeDef && (
              <label>
                New value
                <CustomAttributeEditor
                  def={activeDef}
                  value={value}
                  onChange={setValue}
                  members={members}
                  objects={objects}
                  actions={actions}
                  disabled={saving}
                  idPrefix="bulk"
                />
              </label>
            )}
          </fieldset>
        )}
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          {attributes.length > 0 && (
            <button type="submit" className="primary" disabled={saving || !activeDef}>
              {saving ? "Updating…" : "Apply to selected"}
            </button>
          )}
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}

export function AddToListDialog({
  open,
  onClose,
  actions,
  targetKind,
  targetObjectId,
  ids,
  lists,
  Dialog = "dialog",
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  targetKind: z.infer<typeof CrmTargetKind>;
  targetObjectId?: string;
  ids: readonly string[];
  lists: readonly CrmListItem[];
  Dialog?: ModulePageProps["Dialog"];
  onAdded: (listName: string, addedCount: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const eligible = lists.filter(
    (l) =>
      !l.archivedAt &&
      l.targetKind === targetKind &&
      (targetKind !== "custom_record" ||
        !targetObjectId ||
        l.targetObjectId === targetObjectId),
  );
  const [listId, setListId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setListId(eligible[0]?.id ?? "");
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open, lists.length]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const list = eligible.find((l) => l.id === listId);
    if (!list || saving || !ids.length) return;
    setSaving(true);
    setError("");
    let count = 0;
    try {
      for (const targetId of ids) {
        try {
          await actions.execute(
            "crm.listEntry.add",
            { listId: list.id, targetKind, targetId },
            createIdempotencyKey(),
          );
          count += 1;
        } catch (cause) {
          // Skip duplicates when bulk-adding; surface unexpected errors.
          const msg = errorText(cause);
          if (!/already/i.test(msg)) throw cause;
        }
      }
      onAdded(list.name, count);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-add-to-list-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-add-to-list-title">
          Add {recordCount(ids.length)} to list
        </h2>
        {eligible.length === 0 ? (
          <p className="record-caption">
            No {targetKind.replace("_", " ")} lists yet. Create a list from the sidebar first.
          </p>
        ) : (
          <fieldset className="record-fields">
            <label>
              Destination list
              <select
                aria-label="Destination list"
                value={listId}
                onChange={(e) => setListId(e.target.value)}
              >
                {eligible.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
          </fieldset>
        )}
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          {eligible.length > 0 && (
            <button type="submit" className="primary" disabled={saving || !listId}>
              {saving ? "Adding…" : "Add to list"}
            </button>
          )}
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}

export function CustomRecordDialog({
  open,
  onClose,
  actions,
  object,
  record,
  attributes,
  members,
  objects,
  Dialog = "dialog",
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  actions: ActionClient;
  object: CrmObjectItem;
  record: CustomRecord | null;
  attributes: readonly CrmAttributeDef[];
  members: readonly { id: string; name: string }[];
  objects: readonly CrmObjectItem[];
  Dialog?: ModulePageProps["Dialog"];
  onSaved: (record: CustomRecord) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [title, setTitle] = useState("");
  const [attrs, setAttrs] = useState<Record<string, unknown>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      setTitle(record?.title ?? "");
      setAttrs({ ...(record?.attributes ?? {}) });
      setError("");
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open, record]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!title.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const saved = CrmCustomRecord.parse(
        record
          ? await actions.execute(
              "crm.record.update",
              {
                id: record.id,
                expectedVersion: record.version,
                title: title.trim(),
                attributes: attrs,
              },
              createIdempotencyKey(),
            )
          : await actions.execute(
              "crm.record.create",
              {
                objectId: object.id,
                title: title.trim(),
                attributes: attrs,
              },
              createIdempotencyKey(),
            ),
      );
      onSaved(saved);
      onClose();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      ref={ref}
      aria-labelledby="crm-custom-rec-title"
      className="record-dialog"
      onCancel={(e) => {
        if (saving) e.preventDefault();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void submit(e)}>
        <h2 id="crm-custom-rec-title">
          {record ? `Edit ${object.singularName}` : `New ${object.singularName}`}
        </h2>
        <fieldset className="record-fields">
          <label>
            Title
            <input
              aria-label="Title"
              required
              maxLength={160}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          {attributes.map((def) => (
            <div key={def.key} className="crm-attr-row">
              {def.type !== "checkbox" && (
                <label htmlFor={`cust-${def.key}`}>{def.label}</label>
              )}
              <CustomAttributeEditor
                def={def}
                value={attrs[def.key]}
                onChange={(next) =>
                  setAttrs((prev) => ({ ...prev, [def.key]: next }))
                }
                members={members}
                objects={objects}
                actions={actions}
                disabled={saving}
                idPrefix="cust"
              />
            </div>
          ))}
        </fieldset>
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={saving} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving || !title.trim()}>
            {saving
              ? "Saving…"
              : `${record ? "Save" : "Create"} ${object.singularName}`}
          </button>
          {error && <p role="alert" className="form-error">{error}</p>}
        </div>
      </form>
    </Dialog>
  );
}
