import { useEffect, useState } from "react";
import type { ActionClient } from "@owneverything/core/web";
import { CompanySizeBand, DealContactRoleName } from "@owneverything/contracts";
import { formatMinor } from "./money.ts";
import { formatUsdAmount } from "./usd.ts";
import {
  formatLabeled,
  recordName,
  type CrmAttributeDef,
  type CrmObjectItem,
  type CrmRecord,
  type Entity,
} from "./web-data.ts";
import { LookupSelect } from "./lookup-select.tsx";
import { usePipeline } from "./use-pipeline.ts";
import { useMembers } from "./use-members.ts";
import { CustomAttributeEditor } from "./custom-object-dialogs.tsx";

const roleLabel = (role: string) =>
  role.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export function RecordFields({
  actions,
  entity,
  record,
  disabled,
  propertyList = false,
  defaults = {},
  customAttributes = [],
  objects = [],
}: {
  actions: ActionClient;
  entity: Entity;
  record: CrmRecord | null;
  disabled: boolean;
  /** Label beside value, as in a record panel, instead of label above field. */
  propertyList?: boolean;
  defaults?: { stageKey?: string; ownerId?: string };
  customAttributes?: readonly CrmAttributeDef[];
  objects?: readonly CrmObjectItem[];
}) {
  const [companyId, setCompanyId] = useState(
    record && "companyId" in record ? (record.companyId ?? "") : "",
  );
  const [contactId, setContactId] = useState(
    record && "contactId" in record ? (record.contactId ?? "") : "",
  );
  const deal = record && "valueMinor" in record ? record : null;
  const company = record && "domain" in record ? record : null;
  const contact = record && "displayName" in record ? record : null;
  const [stageKey, setStageKey] = useState(deal?.stageKey ?? defaults.stageKey ?? "discovery");
  const [roles, setRoles] = useState(deal?.contactRoles ?? []);
  const [roleContact, setRoleContact] = useState("");
  const [customAttrs, setCustomAttrs] = useState<Record<string, unknown>>(
    () => ({ ...(record?.customAttributes ?? {}) }),
  );
  const [customAttrsTouched, setCustomAttrsTouched] = useState(false);
  // The picker mounts on demand so a form keeps one primary contact lookup.
  const [addingRole, setAddingRole] = useState(false);
  const { pipeline, loaded } = usePipeline(entity === "deal" ? actions : undefined);
  // A new deal starts in the first open stage of the published pipeline.
  useEffect(() => {
    if (!deal && loaded && !pipeline.stages.some((s) => s.key === stageKey))
      setStageKey(pipeline.stages.find((s) => s.category === "open")?.key ?? stageKey);
  }, [loaded]);
  const members = useMembers(actions);
  const stage = pipeline.stages.find((s) => s.key === stageKey);
  const activeCustomAttrs = customAttributes.filter((a) => !a.archivedAt);
  return (
    <fieldset
      className={`record-fields crm-record-fields${propertyList ? " property-list" : ""}`}
      disabled={disabled}
    >
      <label>
        Name
        <input
          aria-label="Name"
          name="name"
          required
          maxLength={200}
          defaultValue={record ? recordName(record) : ""}
          autoFocus={!record}
        />
      </label>
      {entity === "company" && (
        <>
          <div className="record-field-pair">
            <label>
              Domain
              <input name="domain" maxLength={253} placeholder="example.com" defaultValue={company?.domain ?? ""} />
            </label>
            <label>
              Industry
              <input name="industry" maxLength={80} defaultValue={company?.industry ?? ""} />
            </label>
          </div>
          <label>
            Size
            <select name="sizeBand" defaultValue={company?.sizeBand ?? ""}>
              <option value="">Not set</option>
              {CompanySizeBand.options.map((band) => (
                <option key={band} value={band}>
                  {band} people
                </option>
              ))}
            </select>
          </label>
          <label>
            Description
            <textarea
              name="description"
              rows={2}
              maxLength={2000}
              defaultValue={company?.description ?? ""}
            />
          </label>
          <details className="crm-address" open={!!company?.address}>
            <summary>Address</summary>
            <label>
              Street
              <input name="line1" maxLength={200} defaultValue={company?.address?.line1 ?? ""} />
            </label>
            <label>
              Street, line 2
              <input name="line2" maxLength={200} defaultValue={company?.address?.line2 ?? ""} />
            </label>
            <div className="record-field-pair">
              <label>
                City
                <input name="city" maxLength={120} defaultValue={company?.address?.city ?? ""} />
              </label>
              <label>
                Region
                <input name="region" maxLength={120} defaultValue={company?.address?.region ?? ""} />
              </label>
            </div>
            <div className="record-field-pair">
              <label>
                Postal code
                <input name="postalCode" maxLength={20} defaultValue={company?.address?.postalCode ?? ""} />
              </label>
              <label>
                Country
                <input name="country" maxLength={80} defaultValue={company?.address?.country ?? ""} />
              </label>
            </div>
          </details>
        </>
      )}
      {entity !== "company" && (
        <LookupSelect
          actions={actions}
          entity="company"
          name="companyId"
          label="Company"
          value={companyId}
          onChange={setCompanyId}
          required={entity === "deal"}
        />
      )}
      {entity === "contact" && (
        <>
          <div className="record-field-pair">
            <label>
              Email
              <input name="email" type="email" maxLength={320} defaultValue={contact?.email ?? ""} />
            </label>
            <label>
              Title
              <input name="title" maxLength={120} defaultValue={contact?.title ?? ""} />
            </label>
          </div>
          <label>
            Other emails
            <textarea
              name="additionalEmails"
              rows={2}
              placeholder="one per line, e.g. name@example.com (personal)"
              defaultValue={formatLabeled(contact?.additionalEmails ?? [], "address")}
            />
          </label>
          <label>
            Phones
            <textarea
              name="phones"
              rows={2}
              placeholder="one per line, e.g. +1 555 0100 (mobile)"
              defaultValue={formatLabeled(contact?.phones ?? [], "number")}
            />
          </label>
        </>
      )}
      {entity === "deal" && (
        <>
          <LookupSelect
            actions={actions}
            entity="contact"
            name="contactId"
            label="Contact"
            value={contactId}
            onChange={setContactId}
          />
          <div className="record-field-pair">
            <label>
              {/* Only USD amounts are edited; another currency shows its amount read-only. */}
              {`Value (${deal?.currency ?? "USD"})`}
              <input
                name="amount"
                inputMode="decimal"
                required
                defaultValue={
                  deal
                    ? deal.currency === "USD"
                      ? formatUsdAmount(deal.valueMinor)
                      : formatMinor(deal.valueMinor, deal.currency).replace(/[^\d.]/g, "")
                    : "0.00"
                }
              />
            </label>
            <label>
              Stage
              <select
                aria-label="Stage"
                name="stageKey"
                value={stageKey}
                onChange={(e) => setStageKey(e.target.value)}
              >
                {pipeline.stages.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
                {!pipeline.stages.some((s) => s.key === stageKey) && (
                  <option value={stageKey}>{stageKey}</option>
                )}
              </select>
            </label>
          </div>
          {stage?.category === "lost" && (
            <label>
              Lost reason
              <input name="lostReason" required maxLength={500} defaultValue={deal?.lostReason ?? ""} />
            </label>
          )}
          <div className="record-field-pair">
            <label>
              Owner
              {/* Members load after the first render; the key re-applies the saved owner to the new options. */}
              <select
                key={members.length}
                name="ownerId"
                defaultValue={deal?.ownerId ?? defaults.ownerId ?? ""}
              >
                <option value="">Unassigned</option>
                {members.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.name}
                  </option>
                ))}
                {deal?.ownerId && !members.some((m) => m.id === deal.ownerId) && (
                  <option value={deal.ownerId}>Current owner</option>
                )}
              </select>
            </label>
            <label>
              Expected close
              <input type="date" name="expectedCloseDate" defaultValue={deal?.expectedCloseDate ?? ""} />
            </label>
          </div>
          <div className="record-field-pair">
            <label>
              Probability (%)
              <input
                type="number"
                name="probability"
                min={0}
                max={100}
                placeholder={stage ? `Stage default ${stage.probability}%` : ""}
                defaultValue={deal?.probability ?? ""}
              />
            </label>
            <label>
              Source
              <input name="source" maxLength={80} defaultValue={deal?.source ?? ""} />
            </label>
          </div>
          <div className="crm-roles">
            <input type="hidden" name="contactRoles" value={JSON.stringify(roles)} />
            <span className="crm-roles-title">Contact roles</span>
            {roles.map((role, index) => (
              <div className="crm-role" key={role.contactId}>
                <ContactName actions={actions} id={role.contactId} />
                <select
                  aria-label="Contact role"
                  name="contactRole"
                  value={role.role}
                  onChange={(e) =>
                    setRoles(
                      roles.map((r, i) =>
                        i === index ? { ...r, role: e.target.value as typeof r.role } : r,
                      ),
                    )
                  }
                >
                  {DealContactRoleName.options.map((option) => (
                    <option key={option} value={option}>
                      {roleLabel(option)}
                    </option>
                  ))}
                </select>
                <button
                  className="quiet danger"
                  type="button"
                  name="removeRole"
                  onClick={(event) => {
                    setRoles(roles.filter((_, i) => i !== index));
                    // Report the edit to the record's draft guard.
                    event.currentTarget.form?.dispatchEvent(new Event("change", { bubbles: true }));
                  }}
                >
                  Remove
                </button>
              </div>
            ))}
            {roles.length < 20 && !addingRole && (
              <button type="button" className="crm-add-role" onClick={() => setAddingRole(true)}>
                Add contact role
              </button>
            )}
            {roles.length < 20 && addingRole && (
              <LookupSelect
                actions={actions}
                entity="contact"
                name="roleContact"
                label="Add contact role"
                value={roleContact}
                onChange={(id) => {
                  setRoleContact("");
                  setAddingRole(false);
                  if (id && !roles.some((r) => r.contactId === id))
                    setRoles([...roles, { contactId: id, role: "influencer" }]);
                }}
              />
            )}
          </div>
        </>
      )}
      {customAttrsTouched && (
        <input
          type="hidden"
          name="__customAttributes"
          value={JSON.stringify(customAttrs)}
        />
      )}
      {activeCustomAttrs.length > 0 && (
        <div className="crm-custom-attrs-section">
          {activeCustomAttrs.map((def) => (
            <div key={def.key} className="crm-attr-row">
              {def.type !== "checkbox" && (
                <label htmlFor={`rf-${def.key}`}>{def.label}</label>
              )}
              <CustomAttributeEditor
                def={def}
                value={customAttrs[def.key]}
                onChange={(next) => {
                  setCustomAttrs((prev) => ({ ...prev, [def.key]: next }));
                  setCustomAttrsTouched(true);
                }}
                members={members}
                objects={objects}
                actions={actions}
                disabled={disabled}
                idPrefix="rf"
              />
            </div>
          ))}
        </div>
      )}
    </fieldset>
  );
}

function ContactName({ actions, id }: { actions: ActionClient; id: string }) {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!actions.permissions.includes("person:read")) return;
    let cancelled = false;
    void actions
      .execute("crm.contact.get", { id })
      .then((value) => !cancelled && setName((value as { displayName: string }).displayName))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions, id]);
  return <span className="crm-role-name">{name ?? "Contact"}</span>;
}
