import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import {
  CrmAttributeDefinition,
  CrmCustomRecord,
  CrmEnrichmentJob,
  CrmList,
  CrmObject,
  CompanySizeBand,
} from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  isUnavailable,
  type ActionClient,
  type RecordPageProps,
} from "@owneverything/core/web";
import { Avatar, createIdempotencyKey } from "@owneverything/ui";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { NotePencil } from "@phosphor-icons/react/NotePencil";
import { Phone } from "@phosphor-icons/react/Phone";
import { Plus } from "@phosphor-icons/react/Plus";
import { RecordFields } from "./record-fields.tsx";
import { RecordActivity } from "./record-activity.tsx";
import { RecordRelated } from "./record-related.tsx";
import { stageTone, usePipeline } from "./use-pipeline.ts";
import { useMembers } from "./use-members.ts";
import { formatMinor } from "./money.ts";
import { useCrmQuery } from "./use-crm-query.ts";
import {
  AddAttributeDialog,
  AddToListDialog,
  CustomAttributeEditor,
} from "./custom-object-dialogs.tsx";
import { EnrichConfirmDialog } from "./enrichment-dialog.tsx";
import { formatUsdAmount, parseUsdAmount } from "./usd.ts";
import {
  formInput,
  LIVE_INVALIDATION_EVENT,
  readPermission,
  recordName,
  schemas,
  sentenceCase,
  SYSTEM_OBJECT_IDS,
  titles,
  writePermission,
  type CrmAttributeDef,
  type CrmListItem,
  type CrmObjectItem,
  type CrmRecord,
  type CustomRecord,
  type Entity,
} from "./web-data.ts";
import "./crm.css";

type EnrichmentJob = z.infer<typeof CrmEnrichmentJob>;
type AnyRecord = CrmRecord | CustomRecord;

function isCustomRecord(
  record: AnyRecord,
  kind: Entity | "custom_record",
): record is CustomRecord {
  return kind === "custom_record";
}

function getRecordTitle(record: AnyRecord): string {
  if ("displayName" in record) return record.displayName;
  if ("name" in record) return record.name;
  return record.title;
}

function getCustomAttrs(record: AnyRecord): Record<string, unknown> {
  if ("customAttributes" in record) return record.customAttributes ?? {};
  if ("attributes" in record) return record.attributes ?? {};
  return {};
}

function enrichmentDomainOrEmail(
  entity: Entity | "custom_record",
  record: AnyRecord,
): string | null {
  if (entity === "company" && "domain" in record) {
    return record.domain ?? null;
  }
  if (entity === "contact" && "email" in record) {
    return record.email ?? null;
  }
  return null;
}

/** The badge tone for an enrichment job: only finished states carry a colour. */
const enrichmentTone = (status: EnrichmentJob["status"]) =>
  status === "completed" ? " success" : status === "failed" ? " danger" : "";

function EnrichmentDetails({ job }: { job: EnrichmentJob | null }) {
  if (!job) return null;
  const result = (job.result ?? {}) as Record<string, unknown>;
  const provider =
    typeof result["provider"] === "string" ? result["provider"] : null;
  const websiteUrl =
    typeof result["websiteUrl"] === "string" ? result["websiteUrl"] : null;
  const description =
    typeof result["description"] === "string" ? result["description"] : null;
  const industry =
    typeof result["industry"] === "string" ? result["industry"] : null;

  return (
    <div className="crm-enrichment-summary">
      <div className="crm-enrichment-summary-meta">
        <span>Domain: {job.domain}</span>
        {provider && <span>Provider: {provider}</span>}
      </div>
      {websiteUrl && (
        <div className="crm-enrichment-summary-meta">
          <span>Website: {websiteUrl}</span>
        </div>
      )}
      {industry && (
        <div className="crm-enrichment-summary-meta">
          <span>Industry: {industry}</span>
        </div>
      )}
      {description && <p className="record-caption">{description}</p>}
      {job.error && (
        <p role="alert" className="form-error">
          {job.error}
        </p>
      )}
    </div>
  );
}

export function CrmRecordView(props: RecordPageProps) {
  const rawType = props.reference.type;
  const entity = rawType === "custom-record" ? "custom_record" : rawType;
  if (!props.actions)
    return <p>CRM records are available in a signed-in workspace.</p>;
  if (
    entity !== "company" &&
    entity !== "contact" &&
    entity !== "deal" &&
    entity !== "custom_record"
  )
    return <p role="alert">Unknown CRM record type.</p>;
  return (
    <LiveRecord
      key={`${entity}:${props.reference.id}`}
      {...props}
      actions={props.actions}
      entity={entity}
    />
  );
}

function LiveRecord({
  reference,
  actions,
  entity,
  records,
  presentation = "peek",
  onChanged,
  onUnavailable,
  draft,
  timelineContributions = [],
}: RecordPageProps & {
  actions: ActionClient;
  entity: Entity | "custom_record";
}) {
  const [record, setRecord] = useState<AnyRecord | null>(null);
  const [attrDefs, setAttrDefs] = useState<CrmAttributeDef[]>([]);
  const [objects, setObjects] = useState<CrmObjectItem[]>([]);
  const [lists, setLists] = useState<CrmListItem[]>([]);
  const [enrichmentJobs, setEnrichmentJobs] = useState<EnrichmentJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<unknown>(null);
  const [reload, setReload] = useState(0);

  const loadRecord = useCallback(async () => {
    const loaded =
      entity === "custom_record"
        ? CrmCustomRecord.parse(
            await actions.execute("crm.record.get", { id: reference.id }),
          )
        : schemas[entity].parse(
            await actions.execute(`crm.${entity}.get`, { id: reference.id }),
          );
    const scopeId =
      entity === "custom_record"
        ? (loaded as CustomRecord).objectId
        : SYSTEM_OBJECT_IDS[entity];
    const [defs, objs, listRows, jobs] = await Promise.all([
      actions
        .execute("crm.attribute.list", {
          scopeKind: "object",
          scopeId,
          includeArchived: false,
        })
        .then((v) => z.array(CrmAttributeDefinition).parse(v))
        .catch(() => [] as CrmAttributeDef[]),
      actions
        .execute("crm.object.list", { includeArchived: false })
        .then((v) => z.array(CrmObject).parse(v))
        .catch(() => [] as CrmObjectItem[]),
      actions
        .execute("crm.list.list", { includeArchived: false })
        .then((v) => z.array(CrmList).parse(v))
        .catch(() => [] as CrmListItem[]),
      entity === "company" || entity === "contact"
        ? actions
            .execute("crm.enrichment.list", {
              targetKind: entity,
              targetId: reference.id,
            })
            .then((v) => z.array(CrmEnrichmentJob).parse(v))
            .catch(() => [] as EnrichmentJob[])
        : Promise.resolve([] as EnrichmentJob[]),
    ]);
    return { loaded, defs, objs, listRows, jobs };
  }, [actions, entity, reference.id]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailure(null);
    setRecord(null);
    void loadRecord()
      .then(({ loaded, defs, objs, listRows, jobs }) => {
        if (cancelled) return;
        setRecord(loaded);
        setAttrDefs(defs);
        setObjects(objs);
        setLists(listRows);
        setEnrichmentJobs(jobs);
      })
      .catch((cause) => {
        if (!cancelled) setFailure(cause);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadRecord, reload]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string; id?: string }>).detail;
      if (detail?.module !== "crm") return;
      if (entity === "company" || entity === "contact") {
        void actions
          .execute("crm.enrichment.list", {
            targetKind: entity,
            targetId: reference.id,
          })
          .then((v) => setEnrichmentJobs(z.array(CrmEnrichmentJob).parse(v)))
          .catch(() => undefined);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [actions, entity, reference.id]);

  const unavailable = !loading && !record && isUnavailable(failure);
  // The host then leaves out the sections other modules add under the message.
  useEffect(() => {
    if (!loading) onUnavailable?.(unavailable);
  }, [loading, unavailable, onUnavailable]);

  if (loading)
    return (
      <p role="status" className="module-status">
        Loading {entity.replace("_", " ")}…
      </p>
    );
  if (!record) {
    // On its own page the message is the page's heading; in the panel it sits under the host's title.
    const Title = presentation === "full" ? "h1" : "h3";
    return (
      <div
        className={`empty-state${presentation === "full" ? " page-message" : ""}`}
        role="alert"
      >
        <Title>
          {unavailable
            ? "This record is unavailable"
            : "This record did not load"}
        </Title>
        <p>
          {unavailable
            ? "It was removed, or your role cannot open it."
            : errorText(failure)}
        </p>
        <button type="button" onClick={() => setReload((n) => n + 1)}>
          Retry
        </button>
      </div>
    );
  }

  if (presentation === "full") {
    return (
      <FullRecordCanvas
        key={`${entity}:${record.id}:${reload}`}
        initialRecord={record}
        entity={entity}
        reference={reference}
        actions={actions}
        records={records}
        draft={draft}
        onChanged={onChanged}
        attrDefs={attrDefs}
        objects={objects}
        lists={lists}
        enrichmentJobs={enrichmentJobs}
        timelineContributions={timelineContributions}
        onRefreshAll={() => setReload((n) => n + 1)}
        onEnrichmentQueued={(job) =>
          setEnrichmentJobs((prev) => [
            job,
            ...prev.filter((item) => item.id !== job.id),
          ])
        }
      />
    );
  }

  return (
    <PeekRecordView
      initialRecord={record}
      entity={entity}
      reference={reference}
      actions={actions}
      records={records}
      draft={draft}
      onChanged={onChanged}
      attrDefs={attrDefs}
      objects={objects}
      enrichmentJobs={enrichmentJobs}
      timelineContributions={timelineContributions}
      reload={reload}
      onReload={() => setReload((n) => n + 1)}
      onEnrichmentQueued={(job) =>
        setEnrichmentJobs((prev) => [
          job,
          ...prev.filter((item) => item.id !== job.id),
        ])
      }
    />
  );
}

/** Side-peek drawer view: preserves all existing Overview / Activity / Related tabs and selectors. */
function PeekRecordView({
  initialRecord,
  entity,
  reference,
  actions,
  records,
  draft,
  onChanged,
  attrDefs,
  objects,
  enrichmentJobs,
  timelineContributions,
  reload,
  onReload,
  onEnrichmentQueued,
}: {
  initialRecord: AnyRecord;
  entity: Entity | "custom_record";
  reference: RecordPageProps["reference"];
  actions: ActionClient;
  records: RecordPageProps["records"];
  draft: RecordPageProps["draft"];
  onChanged(): void;
  attrDefs: readonly CrmAttributeDef[];
  objects: readonly CrmObjectItem[];
  enrichmentJobs: readonly EnrichmentJob[];
  timelineContributions: NonNullable<RecordPageProps["timelineContributions"]>;
  reload: number;
  onReload(): void;
  onEnrichmentQueued(job: EnrichmentJob): void;
}) {
  const [record, setRecord] = useState<AnyRecord>(initialRecord);
  useEffect(() => setRecord(initialRecord), [initialRecord]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [tab, setTab] = useState<"overview" | "activity" | "related">("overview");
  const [activityRevision, setActivityRevision] = useState(0);
  const [enriching, setEnriching] = useState(false);
  const [enrichDialogOpen, setEnrichDialogOpen] = useState(false);
  const { pipeline, label: stageLabel } = usePipeline(
    entity === "deal" ? actions : undefined,
    records.revision,
  );
  const members = useMembers(actions);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);

  useEffect(() => {
    draft?.report({ dirty, pending: saving });
  }, [draft, dirty, saving]);

  const supportedCurrency =
    !("currency" in record) || record.currency === "USD";
  const permKey =
    entity === "custom_record" ? "customer:write" : writePermission[entity];
  const editable = actions.permissions.includes(permKey) && supportedCurrency;
  const latestJob = enrichmentJobs[0] ?? null;

  async function save(form: HTMLFormElement) {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      if (isCustomRecord(record, entity)) {
        const data = new FormData(form);
        const nextTitle = String(data.get("title") ?? "").trim();
        const rawAttrs = data.get("__customAttributes");
        const attrsPatch = rawAttrs
          ? (JSON.parse(String(rawAttrs)) as Record<string, unknown>)
          : undefined;
        const input = {
          id: record.id,
          expectedVersion: record.version,
          title: nextTitle,
          ...(attrsPatch ? { attributes: attrsPatch } : {}),
        };
        const result = CrmCustomRecord.parse(
          await actions.execute("crm.record.update", input, createIdempotencyKey()),
        );
        setRecord(result);
      } else {
        const builtinEntity = entity as Entity;
        const input = formInput(builtinEntity, form, record as CrmRecord);
        const fingerprint = JSON.stringify(input);
        if (pending.current?.fingerprint !== fingerprint)
          pending.current = { fingerprint, key: createIdempotencyKey() };
        const result = schemas[builtinEntity].parse(
          await actions.execute(
            `crm.${builtinEntity}.update`,
            input,
            pending.current.key,
          ),
        );
        pending.current = null;
        setRecord(result);
      }
      setDirty(false);
      setSaved(true);
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  }

  async function triggerEnrich() {
    if (entity !== "company" && entity !== "contact") return;
    if (!enrichmentDomainOrEmail(entity, record)) {
      setEnrichDialogOpen(true);
      return;
    }
    setEnriching(true);
    setError("");
    try {
      const job = CrmEnrichmentJob.parse(
        await actions.execute(
          "crm.enrichment.request",
          { targetKind: entity, targetId: record.id },
          createIdempotencyKey(),
        ),
      );
      onEnrichmentQueued(job);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setEnriching(false);
    }
  }

  const subject =
    entity === "custom_record"
      ? null
      : { type: entity as Entity, id: record.id };
  const tabs = [
    ["overview", "Overview"],
    ["activity", "Activity"],
    ["related", "Related"],
  ] as const;

  const customObjTitle =
    entity === "custom_record"
      ? (objects.find((o) => o.id === (record as CustomRecord).objectId)
          ?.singularName ?? "record")
      : entity;

  return (
    <article className="crm-record-view">
      <div className="crm-record-title-row">
        {entity !== "deal" && (
          <Avatar
            name={getRecordTitle(record)}
            size={32}
            shape={entity === "contact" ? "circle" : "square"}
          />
        )}
        <div className="crm-record-title-block">
          <h3>{getRecordTitle(record)}</h3>
          <p className="record-caption">
            {customObjTitle} · Version {record.version}
            {!editable ? " · Read-only" : ""}
            {latestJob && (
              <>
                {" · "}
                <span className={`badge crm-enrichment-badge${enrichmentTone(latestJob.status)}`}>
                  Enrichment: {latestJob.status}
                </span>
              </>
            )}
          </p>
        </div>
        {(entity === "company" || entity === "contact") && editable && (
          <div className="crm-record-actions-bar">
            <button
              type="button"
              className="quiet"
              title="Queue a lookup now"
              disabled={enriching}
              onClick={() => void triggerEnrich()}
            >
              <Sparkle size={14} /> {enriching ? "Enriching…" : "Enrich"}
            </button>
            <button
              type="button"
              className="quiet"
              title="Set a domain or run agent research"
              disabled={enriching}
              onClick={() => setEnrichDialogOpen(true)}
            >
              Enrichment options
            </button>
          </div>
        )}
      </div>
      {(entity === "company" || entity === "contact") && latestJob && (
        <EnrichmentDetails job={latestJob} />
      )}
      {"mergedIntoId" in record && record.mergedIntoId && (
        <p className="crm-merged" role="note">
          Merged into another contact.{" "}
          <button
            className="crm-related-link"
            onClick={() =>
              records.open({
                module: "crm",
                type: "contact",
                id: record.mergedIntoId!,
              })
            }
          >
            Open the surviving contact
          </button>
        </p>
      )}
      {"stageKey" in record && (
        <p className="crm-record-summary">
          <span
            className={`crm-stage crm-tone-${stageTone(pipeline, record.stageKey)}`}
          >
            {stageLabel(record.stageKey)}
          </span>
          <span className="crm-amount">
            {formatMinor(record.valueMinor, record.currency)}
          </span>
          {record.expectedCloseDate && (
            <span>Closes {formatDay(record.expectedCloseDate)}</span>
          )}
        </p>
      )}
      <div
        className="view-tabs crm-record-tabs"
        role="tablist"
        aria-label={`${sentenceCase(customObjTitle)} sections`}
        onKeyDown={(event) => {
          const keys = tabs.map(([key]) => key);
          const at = keys.indexOf(tab);
          const next =
            event.key === "ArrowRight"
              ? keys[(at + 1) % keys.length]
              : event.key === "ArrowLeft"
                ? keys[(at + keys.length - 1) % keys.length]
                : event.key === "Home"
                  ? keys[0]
                  : event.key === "End"
                    ? keys[keys.length - 1]
                    : undefined;
          if (!next) return;
          event.preventDefault();
          setTab(next);
          event.currentTarget
            .querySelector<HTMLElement>(`#crm-tab-${next}`)
            ?.focus();
        }}
      >
        {tabs.map(([key, label]) => (
          <button
            key={key}
            role="tab"
            id={`crm-tab-${key}`}
            aria-selected={tab === key}
            aria-controls={`crm-tabpanel-${key}`}
            tabIndex={tab === key ? 0 : -1}
            className={`view-tab ${tab === key ? "active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id="crm-tabpanel-overview"
        aria-labelledby="crm-tab-overview"
        hidden={tab !== "overview"}
      >
        <form
          className={`crm-peek-form${editable ? "" : " is-read-only"}`}
          onChange={(event) => {
            // The lookup's search box narrows its options; it is not part of the record.
            if (!(event.target as HTMLElement).closest(".crm-lookup details"))
              setDirty(true);
          }}
          onSubmit={(event) => {
            event.preventDefault();
            if (editable && dirty && !saving) void save(event.currentTarget);
          }}
        >
          {isCustomRecord(record, entity) ? (
            <CustomRecordPeekFields
              key={`${record.id}:${record.version}:${reload}`}
              record={record}
              attrDefs={attrDefs}
              members={members}
              objects={objects}
              actions={actions}
              disabled={saving || !editable}
            />
          ) : (
            <RecordFields
              key={`${record.id}:${record.version}:${reload}`}
              actions={actions}
              entity={entity as Entity}
              record={record as CrmRecord}
              disabled={saving || !editable}
              propertyList
              customAttributes={attrDefs}
              objects={objects}
            />
          )}
          {!supportedCurrency && (
            <p className="record-caption">
              This editor supports USD. The original amount and currency are
              preserved.
            </p>
          )}
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={saving}
              onClick={async () => {
                if (!draft || (await draft.confirmDiscard())) {
                  setDirty(false);
                  onReload();
                }
              }}
            >
              Reload record
            </button>
            {editable && (
              // Not `disabled`: the button keeps focus when a save clears the draft.
              <button className="primary" aria-disabled={saving || !dirty}>
                {saving
                  ? "Saving…"
                  : `Save ${entity === "custom_record" ? "record" : entity}`}
              </button>
            )}
            {error ? (
              <p role="alert" className="form-error">
                {error}
              </p>
            ) : (
              saved &&
              !dirty && (
                <p role="status" className="notice success">
                  Record saved.
                </p>
              )
            )}
          </div>
        </form>
        {"companyId" in record &&
          record.companyId &&
          actions.permissions.includes("customer:read") && (
            <button
              className="quiet crm-open-related"
              onClick={() =>
                records.open({
                  module: "crm",
                  type: "company",
                  id: record.companyId!,
                })
              }
            >
              Open company record
            </button>
          )}
        {"contactId" in record &&
          record.contactId &&
          actions.permissions.includes("person:read") && (
            <button
              className="quiet crm-open-related"
              onClick={() =>
                records.open({
                  module: "crm",
                  type: "contact",
                  id: record.contactId!,
                })
              }
            >
              Open contact record
            </button>
          )}
      </div>
      <div
        role="tabpanel"
        id="crm-tabpanel-activity"
        aria-labelledby="crm-tab-activity"
        hidden={tab !== "activity"}
      >
        {tab === "activity" && (
          <RecordActivity
            actions={actions}
            subject={subject}
            reference={reference}
            timelineContributions={timelineContributions}
            records={records}
            revision={records.revision + activityRevision}
            onChanged={() => setActivityRevision((n) => n + 1)}
          />
        )}
      </div>
      <div
        role="tabpanel"
        id="crm-tabpanel-related"
        aria-labelledby="crm-tab-related"
        hidden={tab !== "related"}
      >
        {tab === "related" && subject && (
          <>
            {entity === "company" &&
              (["contact", "deal"] as const)
                .filter((kind) => actions.permissions.includes(readPermission[kind]))
                .map((kind) => (
                  <RelatedRecords
                    key={kind}
                    actions={actions}
                    entity={kind}
                    companyId={record.id}
                    records={records}
                  />
                ))}
            <RecordRelated
              actions={actions}
              subject={subject}
              companyId={"companyId" in record ? record.companyId : record.id}
              records={records}
              revision={records.revision + activityRevision}
              onChanged={() => {
                setActivityRevision((n) => n + 1);
                onChanged();
              }}
            />
          </>
        )}
        {tab === "related" && !subject && (
          <p className="record-caption">
            Custom record links appear in the timeline and lists.
          </p>
        )}
      </div>
      {(entity === "company" || entity === "contact") && editable && (
        <EnrichConfirmDialog
          open={enrichDialogOpen}
          onClose={() => setEnrichDialogOpen(false)}
          actions={actions}
          targets={[
            {
              targetKind: entity,
              targetId: record.id,
              title: getRecordTitle(record),
              domainOrEmail: enrichmentDomainOrEmail(entity, record),
            },
          ]}
          onEnriched={({ jobs }) => {
            if (jobs[0]) onEnrichmentQueued(jobs[0]);
          }}
        />
      )}
    </article>
  );
}

function CustomRecordPeekFields({
  record,
  attrDefs,
  members,
  objects,
  actions,
  disabled,
}: {
  record: CustomRecord;
  attrDefs: readonly CrmAttributeDef[];
  members: readonly { id: string; name: string }[];
  objects: readonly CrmObjectItem[];
  actions: ActionClient;
  disabled: boolean;
}) {
  const [attrs, setAttrs] = useState<Record<string, unknown>>(
    () => ({ ...(record.attributes ?? {}) }),
  );
  const [touched, setTouched] = useState(false);

  return (
    <fieldset
      className="record-fields crm-record-fields property-list"
      disabled={disabled}
    >
      <label>
        Title
        <input
          aria-label="Title"
          name="title"
          required
          maxLength={160}
          defaultValue={record.title}
        />
      </label>
      {touched && (
        <input
          type="hidden"
          name="__customAttributes"
          value={JSON.stringify(attrs)}
        />
      )}
      {attrDefs.map((def) => (
        <div key={def.key} className="crm-attr-row">
          {def.type !== "checkbox" && (
            <label htmlFor={`cpeek-${def.key}`}>{def.label}</label>
          )}
          <CustomAttributeEditor
            def={def}
            value={attrs[def.key]}
            onChange={(next) => {
              setAttrs((prev) => ({ ...prev, [def.key]: next }));
              setTouched(true);
            }}
            members={members}
            objects={objects}
            actions={actions}
            disabled={disabled}
            idPrefix="cpeek"
          />
        </div>
      ))}
    </fieldset>
  );
}

/** The full-page record: main column and side rail, with a FIFO mutation queue and a latest-version ref. */
function FullRecordCanvas({
  initialRecord,
  entity,
  reference,
  actions,
  records,
  draft,
  onChanged,
  attrDefs,
  objects,
  lists,
  enrichmentJobs,
  timelineContributions,
  onRefreshAll,
  onEnrichmentQueued,
}: {
  initialRecord: AnyRecord;
  entity: Entity | "custom_record";
  reference: RecordPageProps["reference"];
  actions: ActionClient;
  records: RecordPageProps["records"];
  draft: RecordPageProps["draft"];
  onChanged(): void;
  attrDefs: readonly CrmAttributeDef[];
  objects: readonly CrmObjectItem[];
  lists: readonly CrmListItem[];
  enrichmentJobs: readonly EnrichmentJob[];
  timelineContributions: NonNullable<RecordPageProps["timelineContributions"]>;
  onRefreshAll(): void;
  onEnrichmentQueued(job: EnrichmentJob): void;
}) {
  const latestRecordRef = useRef<AnyRecord>(initialRecord);
  const [committed, setCommitted] = useState<AnyRecord>(initialRecord);
  const [titleDraft, setTitleDraft] = useState(() => getRecordTitle(initialRecord));
  const [domainDraft, setDomainDraft] = useState(() =>
    "domain" in initialRecord ? (initialRecord.domain ?? "") : "",
  );
  const [industryDraft, setIndustryDraft] = useState(() =>
    "industry" in initialRecord ? (initialRecord.industry ?? "") : "",
  );
  const [sizeBandDraft, setSizeBandDraft] = useState(() =>
    "sizeBand" in initialRecord ? (initialRecord.sizeBand ?? "") : "",
  );
  const [descriptionDraft, setDescriptionDraft] = useState(() =>
    "description" in initialRecord ? (initialRecord.description ?? "") : "",
  );
  const [emailDraft, setEmailDraft] = useState(() =>
    "email" in initialRecord ? (initialRecord.email ?? "") : "",
  );
  const [jobTitleDraft, setJobTitleDraft] = useState(() =>
    "title" in initialRecord && entity === "contact"
      ? (initialRecord.title ?? "")
      : "",
  );
  const [stageKeyDraft, setStageKeyDraft] = useState(() =>
    "stageKey" in initialRecord ? initialRecord.stageKey : "discovery",
  );
  const [ownerIdDraft, setOwnerIdDraft] = useState(() =>
    "ownerId" in initialRecord ? (initialRecord.ownerId ?? "") : "",
  );
  const [closeDateDraft, setCloseDateDraft] = useState(() =>
    "expectedCloseDate" in initialRecord
      ? (initialRecord.expectedCloseDate ?? "")
      : "",
  );
  const [valueDraft, setValueDraft] = useState(() =>
    "valueMinor" in initialRecord ? formatUsdAmount(initialRecord.valueMinor) : "",
  );
  const [probabilityDraft, setProbabilityDraft] = useState(() =>
    "probability" in initialRecord ? String(initialRecord.probability ?? "") : "",
  );
  const [sourceDraft, setSourceDraft] = useState(() =>
    "source" in initialRecord ? (initialRecord.source ?? "") : "",
  );
  const [customDraft, setCustomDraft] = useState<Record<string, unknown>>(() => ({
    ...getCustomAttrs(initialRecord),
  }));

  const [saveState, setSaveState] = useState<
    "idle" | "dirty" | "saving" | "saved" | "error"
  >("idle");
  const [saveError, setSaveError] = useState("");
  const [queuedCount, setQueuedCount] = useState(0);
  const [activityRevision, setActivityRevision] = useState(0);
  const [composerKind, setComposerKind] = useState<"note" | "call">("note");
  const [addAttrOpen, setAddAttrOpen] = useState(false);
  const [addToListOpen, setAddToListOpen] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [enrichDialogOpen, setEnrichDialogOpen] = useState(false);

  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const queueEpochRef = useRef(0);
  const queuedCountRef = useRef(0);
  const mountedRef = useRef(true);
  const focusedFieldRef = useRef<string | null>(null);
  const dirtyFieldsRef = useRef<Set<string>>(new Set());
  const debounceRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const members = useMembers(actions);
  const { pipeline, label: stageLabel } = usePipeline(
    entity === "deal" ? actions : undefined,
    records.revision,
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(debounceRef.current);
      queueEpochRef.current += 1;
    };
  }, []);

  const permKey =
    entity === "custom_record" ? "customer:write" : writePermission[entity];
  const supportedCurrency =
    !("currency" in committed) || committed.currency === "USD";
  const canWrite = actions.permissions.includes(permKey) && supportedCurrency;
  const canConfigure = actions.permissions.includes("configuration:publish");

  const syncFromServer = useCallback(
    (saved: AnyRecord) => {
      latestRecordRef.current = saved;
      setCommitted(saved);
      const keep = (key: string) =>
        focusedFieldRef.current === key || dirtyFieldsRef.current.has(key);
      setTitleDraft((cur) => (keep("title") ? cur : getRecordTitle(saved)));
      if ("domain" in saved) {
        const nextDomain = saved.domain ?? "";
        setDomainDraft((cur) => (keep("domain") ? cur : nextDomain));
      }
      if ("industry" in saved) {
        const nextIndustry = saved.industry ?? "";
        setIndustryDraft((cur) => (keep("industry") ? cur : nextIndustry));
      }
      if ("sizeBand" in saved) {
        const nextSizeBand = saved.sizeBand ?? "";
        setSizeBandDraft((cur) => (keep("sizeBand") ? cur : nextSizeBand));
      }
      if ("description" in saved) {
        const nextDescription = saved.description ?? "";
        setDescriptionDraft((cur) =>
          keep("description") ? cur : nextDescription,
        );
      }
      if ("email" in saved) {
        const nextEmail = saved.email ?? "";
        setEmailDraft((cur) => (keep("email") ? cur : nextEmail));
      }
      if ("title" in saved && entity === "contact") {
        const nextJobTitle = saved.title ?? "";
        setJobTitleDraft((cur) => (keep("jobTitle") ? cur : nextJobTitle));
      }
      if ("stageKey" in saved) {
        const nextStageKey = saved.stageKey;
        setStageKeyDraft((cur) => (keep("stageKey") ? cur : nextStageKey));
      }
      if ("ownerId" in saved) {
        const nextOwnerId = saved.ownerId ?? "";
        setOwnerIdDraft((cur) => (keep("ownerId") ? cur : nextOwnerId));
      }
      if ("expectedCloseDate" in saved) {
        const nextCloseDate = saved.expectedCloseDate ?? "";
        setCloseDateDraft((cur) =>
          keep("expectedCloseDate") ? cur : nextCloseDate,
        );
      }
      if ("valueMinor" in saved) {
        const nextValue = formatUsdAmount(saved.valueMinor);
        setValueDraft((cur) => (keep("valueMinor") ? cur : nextValue));
        const nextProbability = String(saved.probability ?? "");
        setProbabilityDraft((cur) => (keep("probability") ? cur : nextProbability));
        const nextSource = saved.source ?? "";
        setSourceDraft((cur) => (keep("source") ? cur : nextSource));
      }
      setCustomDraft((prev) => {
        const serverAttrs = getCustomAttrs(saved);
        const merged: Record<string, unknown> = { ...serverAttrs };
        for (const key of Object.keys(prev)) {
          if (keep(`custom:${key}`)) {
            merged[key] = prev[key];
          }
        }
        return merged;
      });
    },
    [entity],
  );

  useEffect(() => {
    draft?.report({
      dirty: saveState === "dirty" || saveState === "error",
      pending: queuedCount > 0,
    });
  }, [draft, saveState, queuedCount]);

  /** Serialized FIFO mutation queue preventing 409 self-conflicts across rapid edits. */
  const enqueuePatch = useCallback(
    (patch: {
      title?: string;
      domain?: string | null;
      industry?: string | null;
      sizeBand?: string | null;
      description?: string | null;
      email?: string | null;
      jobTitle?: string | null;
      stageKey?: string;
      ownerId?: string | null;
      expectedCloseDate?: string | null;
      valueMinor?: number;
      probability?: number | null;
      source?: string | null;
      customAttributes?: Record<string, unknown>;
    }) => {
      if (!canWrite) return;
      const epoch = queueEpochRef.current;
      queuedCountRef.current += 1;
      setQueuedCount(queuedCountRef.current);
      setSaveError("");
      setSaveState("saving");

      const run = queueRef.current.then(async () => {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        const base = latestRecordRef.current;
        let saved: AnyRecord;
        if (entity === "custom_record") {
          const rec = base as CustomRecord;
          saved = CrmCustomRecord.parse(
            await actions.execute(
              "crm.record.update",
              {
                id: rec.id,
                expectedVersion: rec.version,
                ...(patch.title !== undefined ? { title: patch.title } : {}),
                ...(patch.customAttributes !== undefined
                  ? { attributes: patch.customAttributes }
                  : {}),
              },
              createIdempotencyKey(),
            ),
          );
        } else if (entity === "company") {
          const comp = base as Extract<CrmRecord, { domain: string | null }>;
          saved = schemas.company.parse(
            await actions.execute(
              "crm.company.update",
              {
                id: comp.id,
                expectedVersion: comp.version,
                ...(patch.title !== undefined ? { name: patch.title } : {}),
                ...(patch.domain !== undefined ? { domain: patch.domain } : {}),
                ...(patch.industry !== undefined
                  ? { industry: patch.industry }
                  : {}),
                ...(patch.sizeBand !== undefined
                  ? { sizeBand: patch.sizeBand }
                  : {}),
                ...(patch.description !== undefined
                  ? { description: patch.description }
                  : {}),
                ...(patch.customAttributes !== undefined
                  ? { customAttributes: patch.customAttributes }
                  : {}),
              },
              createIdempotencyKey(),
            ),
          );
        } else if (entity === "contact") {
          const cont = base as Extract<CrmRecord, { displayName: string }>;
          saved = schemas.contact.parse(
            await actions.execute(
              "crm.contact.update",
              {
                id: cont.id,
                expectedVersion: cont.version,
                ...(patch.title !== undefined
                  ? { displayName: patch.title }
                  : {}),
                ...(patch.email !== undefined ? { email: patch.email } : {}),
                ...(patch.jobTitle !== undefined
                  ? { title: patch.jobTitle }
                  : {}),
                ...(patch.customAttributes !== undefined
                  ? { customAttributes: patch.customAttributes }
                  : {}),
              },
              createIdempotencyKey(),
            ),
          );
        } else {
          const d = base as Extract<CrmRecord, { valueMinor: number }>;
          saved = schemas.deal.parse(
            await actions.execute(
              "crm.deal.update",
              {
                id: d.id,
                expectedVersion: d.version,
                ...(patch.title !== undefined ? { name: patch.title } : {}),
                ...(patch.stageKey !== undefined
                  ? { stageKey: patch.stageKey }
                  : {}),
                ...(patch.ownerId !== undefined
                  ? { ownerId: patch.ownerId }
                  : {}),
                ...(patch.expectedCloseDate !== undefined
                  ? { expectedCloseDate: patch.expectedCloseDate }
                  : {}),
                ...(patch.valueMinor !== undefined
                  ? { valueMinor: patch.valueMinor }
                  : {}),
                ...(patch.probability !== undefined
                  ? { probability: patch.probability }
                  : {}),
                ...(patch.source !== undefined ? { source: patch.source } : {}),
                ...(patch.customAttributes !== undefined
                  ? { customAttributes: patch.customAttributes }
                  : {}),
              },
              createIdempotencyKey(),
            ),
          );
        }

        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        syncFromServer(saved);
        onChanged();
      });

      queueRef.current = run
        .then(() => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          queuedCountRef.current = Math.max(0, queuedCountRef.current - 1);
          setQueuedCount(queuedCountRef.current);
          if (queuedCountRef.current === 0) {
            setSaveState(dirtyFieldsRef.current.size > 0 ? "dirty" : "saved");
          }
        })
        .catch((cause) => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          queueEpochRef.current += 1;
          queuedCountRef.current = 0;
          setQueuedCount(0);
          setSaveError(errorText(cause));
          setSaveState("error");
        });
    },
    [actions, canWrite, entity, onChanged, syncFromServer],
  );

  function scheduleFieldFlush(fn: () => void) {
    clearTimeout(debounceRef.current);
    setSaveState("dirty");
    debounceRef.current = setTimeout(fn, 1200);
  }

  async function triggerEnrich() {
    if (entity !== "company" && entity !== "contact") return;
    if (!enrichmentDomainOrEmail(entity, committed)) {
      setEnrichDialogOpen(true);
      return;
    }
    setEnriching(true);
    setSaveError("");
    try {
      const job = CrmEnrichmentJob.parse(
        await actions.execute(
          "crm.enrichment.request",
          { targetKind: entity, targetId: committed.id },
          createIdempotencyKey(),
        ),
      );
      onEnrichmentQueued(job);
    } catch (cause) {
      setSaveError(errorText(cause));
    } finally {
      setEnriching(false);
    }
  }

  const latestJob = enrichmentJobs[0] ?? null;
  const scopeId =
    entity === "custom_record"
      ? (committed as CustomRecord).objectId
      : SYSTEM_OBJECT_IDS[entity];
  const objectLabel =
    entity === "custom_record"
      ? (objects.find((o) => o.id === (committed as CustomRecord).objectId)
          ?.singularName ?? "Record")
      : entity[0]!.toUpperCase() + entity.slice(1);
  const subject =
    entity === "custom_record"
      ? null
      : { type: entity as Entity, id: committed.id };
  const faviconUrl =
    "faviconUrl" in committed ? committed.faviconUrl ?? null : null;
  const displayTitle = getRecordTitle(committed);
  const deal = "valueMinor" in committed ? committed : null;

  return (
    <article className="crm-record-canvas">
      {/* The name is a field, so the page's heading is spoken only. */}
      <h1 className="sr-only">{displayTitle}</h1>
      <header className="crm-record-header-card">
        <div className="crm-record-identity">
          {faviconUrl ? (
            <img
              src={faviconUrl}
              alt=""
              className="crm-favicon is-lg"
            />
          ) : (
            <Avatar
              name={displayTitle}
              size={40}
              shape={entity === "contact" ? "circle" : "square"}
            />
          )}
          <div className="crm-record-title-block">
            <input
              aria-label={entity === "custom_record" ? "Title" : "Name"}
              className="crm-record-title-input"
              value={titleDraft}
              disabled={!canWrite}
              maxLength={200}
              onFocus={() => {
                focusedFieldRef.current = "title";
              }}
              onChange={(e) => {
                const next = e.target.value;
                dirtyFieldsRef.current.add("title");
                setTitleDraft(next);
                if (next.trim()) {
                  scheduleFieldFlush(() => {
                    dirtyFieldsRef.current.delete("title");
                    enqueuePatch({ title: next.trim() });
                  });
                } else {
                  clearTimeout(debounceRef.current);
                  setSaveState("dirty");
                }
              }}
              onBlur={() => {
                if (focusedFieldRef.current === "title") {
                  focusedFieldRef.current = null;
                }
                clearTimeout(debounceRef.current);
                dirtyFieldsRef.current.delete("title");
                if (titleDraft.trim() && titleDraft.trim() !== displayTitle) {
                  enqueuePatch({ title: titleDraft.trim() });
                }
              }}
            />
            <div className="crm-record-subline">
              <span>
                {objectLabel} · Version {committed.version}
              </span>
              {"domain" in committed && committed.domain && (
                <span>{committed.domain}</span>
              )}
              {"email" in committed && committed.email && (
                <span>{committed.email}</span>
              )}
              {"stageKey" in committed && (
                <>
                  <span
                    className={`crm-stage crm-tone-${stageTone(pipeline, committed.stageKey)}`}
                  >
                    {stageLabel(committed.stageKey)}
                  </span>
                  <span className="crm-amount">
                    {formatMinor(committed.valueMinor, committed.currency)}
                  </span>
                  {committed.expectedCloseDate && (
                    <span>Closes {formatDay(committed.expectedCloseDate)}</span>
                  )}
                </>
              )}
              {latestJob && (
                <span className={`badge crm-enrichment-badge${enrichmentTone(latestJob.status)}`}>
                  Enrichment: {latestJob.status}
                </span>
              )}
              {saveState === "saving" ? (
                <span role="status" className="record-caption">
                  Saving…
                </span>
              ) : saveState === "saved" ? (
                <span role="status" className="record-caption">
                  Record saved.
                </span>
              ) : saveState === "dirty" ? (
                <span className="record-caption">Unsaved changes</span>
              ) : null}
            </div>
          </div>
        </div>
        <div className="crm-record-actions-bar">
          {/* The composer these open is offered on the same terms. */}
          {subject &&
            actions.permissions.includes(permKey) &&
            actions.permissions.includes("activity:write") && (
              <>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => setComposerKind("note")}
                >
                  <NotePencil size={14} /> Note
                </button>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => setComposerKind("call")}
                >
                  <Phone size={14} /> Call
                </button>
              </>
            )}
          {(entity === "company" || entity === "contact") && canWrite && (
            <>
              <button
                type="button"
                className="quiet"
                title="Queue a lookup now"
                disabled={enriching}
                onClick={() => void triggerEnrich()}
              >
                <Sparkle size={14} /> {enriching ? "Enriching…" : "Enrich"}
              </button>
              <button
                type="button"
                className="quiet"
                title="Set a domain or run agent research"
                disabled={enriching}
                onClick={() => setEnrichDialogOpen(true)}
              >
                Enrichment options
              </button>
            </>
          )}
          {actions.permissions.includes("customer:write") && (
            <button
              type="button"
              className="quiet"
              onClick={() => setAddToListOpen(true)}
            >
              <Plus size={14} /> Add to list
            </button>
          )}
          <button type="button" className="quiet" onClick={onRefreshAll}>
            Reload record
          </button>
        </div>
      </header>

      {saveError && (
        <p role="alert" className="form-error">
          {saveError}
        </p>
      )}

      <div className="crm-record-grid">
        <div className="crm-record-main">
          <RecordActivity
            actions={actions}
            subject={subject}
            reference={reference}
            timelineContributions={timelineContributions}
            records={records}
            revision={records.revision + activityRevision}
            onChanged={() => setActivityRevision((n) => n + 1)}
            initialComposerKind={composerKind}
          />
        </div>

        <aside className="crm-record-rail" aria-label="Record details">
          <section className="crm-rail-card" aria-label="Attributes">
            <div className="crm-rail-card-head">
              <h2>Attributes</h2>
              {canConfigure && (
                <button
                  type="button"
                  className="quiet"
                  onClick={() => setAddAttrOpen(true)}
                >
                  <Plus size={14} aria-hidden="true" /> Add attribute
                </button>
              )}
            </div>
            <div className="crm-attr-list property-list">
              {entity === "company" && (
                <>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-domain">Domain</label>
                    <input
                      id="rail-domain"
                      value={domainDraft}
                      disabled={!canWrite}
                      placeholder="example.com"
                      onFocus={() => {
                        focusedFieldRef.current = "domain";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("domain");
                        setDomainDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "domain") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("domain");
                        const clean = domainDraft
                          .trim()
                          .toLowerCase()
                          .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
                          .replace(/[/?#].*$/, "")
                          .replace(/^www\./, "");
                        if (clean !== (("domain" in committed ? committed.domain : null) ?? "")) {
                          enqueuePatch({ domain: clean || null });
                        }
                      }}
                    />
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-industry">Industry</label>
                    <input
                      id="rail-industry"
                      value={industryDraft}
                      disabled={!canWrite}
                      onFocus={() => {
                        focusedFieldRef.current = "industry";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("industry");
                        setIndustryDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "industry") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("industry");
                        const val = industryDraft.trim() || null;
                        if (val !== ("industry" in committed ? committed.industry : null)) {
                          enqueuePatch({ industry: val });
                        }
                      }}
                    />
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-size">Size</label>
                    <select
                      id="rail-size"
                      value={sizeBandDraft}
                      disabled={!canWrite}
                      onChange={(e) => {
                        const val = e.target.value || null;
                        dirtyFieldsRef.current.delete("sizeBand");
                        setSizeBandDraft(e.target.value);
                        enqueuePatch({ sizeBand: val });
                      }}
                    >
                      <option value="">Not set</option>
                      {CompanySizeBand.options.map((b) => (
                        <option key={b} value={b}>
                          {b} people
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-description">Description</label>
                    <textarea
                      id="rail-description"
                      rows={2}
                      value={descriptionDraft}
                      disabled={!canWrite}
                      onFocus={() => {
                        focusedFieldRef.current = "description";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("description");
                        setDescriptionDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "description") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("description");
                        const val = descriptionDraft.trim() || null;
                        if (val !== ("description" in committed ? committed.description ?? null : null)) {
                          enqueuePatch({ description: val });
                        }
                      }}
                    />
                  </div>
                </>
              )}

              {entity === "contact" && (
                <>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-email">Email</label>
                    <input
                      id="rail-email"
                      type="email"
                      value={emailDraft}
                      disabled={!canWrite}
                      onFocus={() => {
                        focusedFieldRef.current = "email";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("email");
                        setEmailDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "email") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("email");
                        const val = emailDraft.trim() || null;
                        if (val !== ("email" in committed ? committed.email : null)) {
                          enqueuePatch({ email: val });
                        }
                      }}
                    />
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-job-title">Title</label>
                    <input
                      id="rail-job-title"
                      value={jobTitleDraft}
                      disabled={!canWrite}
                      onFocus={() => {
                        focusedFieldRef.current = "jobTitle";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("jobTitle");
                        setJobTitleDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "jobTitle") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("jobTitle");
                        const val = jobTitleDraft.trim() || null;
                        if (val !== ("title" in committed ? committed.title : null)) {
                          enqueuePatch({ jobTitle: val });
                        }
                      }}
                    />
                  </div>
                </>
              )}

              {deal && (
                <>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-stage">Stage</label>
                    <select
                      id="rail-stage"
                      value={stageKeyDraft}
                      disabled={!canWrite}
                      onChange={(e) => {
                        dirtyFieldsRef.current.delete("stageKey");
                        setStageKeyDraft(e.target.value);
                        enqueuePatch({ stageKey: e.target.value });
                      }}
                    >
                      {pipeline.stages.map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-value">
                      Value{deal.currency === "USD" ? " (USD)" : ""}
                    </label>
                    {deal.currency === "USD" ? (
                      <input
                        id="rail-value"
                        inputMode="decimal"
                        value={valueDraft}
                        disabled={!canWrite}
                        onFocus={() => {
                          focusedFieldRef.current = "valueMinor";
                        }}
                        onChange={(e) => {
                          dirtyFieldsRef.current.add("valueMinor");
                          setValueDraft(e.target.value);
                          setSaveState("dirty");
                        }}
                        onBlur={() => {
                          if (focusedFieldRef.current === "valueMinor") {
                            focusedFieldRef.current = null;
                          }
                          let next: number;
                          try {
                            next = parseUsdAmount(valueDraft.trim());
                          } catch (cause) {
                            // The draft stays so the amount can be corrected.
                            setSaveError(errorText(cause));
                            setSaveState("error");
                            return;
                          }
                          dirtyFieldsRef.current.delete("valueMinor");
                          setValueDraft(formatUsdAmount(next));
                          if (next !== deal.valueMinor) {
                            enqueuePatch({ valueMinor: next });
                          } else if (dirtyFieldsRef.current.size === 0) {
                            setSaveError("");
                            setSaveState("idle");
                          }
                        }}
                      />
                    ) : (
                      <span id="rail-value" className="crm-amount">
                        {formatMinor(deal.valueMinor, deal.currency)}
                      </span>
                    )}
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-owner">Owner</label>
                    <select
                      id="rail-owner"
                      value={ownerIdDraft}
                      disabled={!canWrite}
                      onChange={(e) => {
                        dirtyFieldsRef.current.delete("ownerId");
                        setOwnerIdDraft(e.target.value);
                        enqueuePatch({ ownerId: e.target.value || null });
                      }}
                    >
                      <option value="">Unassigned</option>
                      {members.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-close">Expected close</label>
                    <input
                      id="rail-close"
                      type="date"
                      value={closeDateDraft}
                      disabled={!canWrite}
                      onChange={(e) => {
                        dirtyFieldsRef.current.delete("expectedCloseDate");
                        setCloseDateDraft(e.target.value);
                        enqueuePatch({
                          expectedCloseDate: e.target.value || null,
                        });
                      }}
                    />
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-probability">Probability (%)</label>
                    <input
                      id="rail-probability"
                      type="number"
                      min={0}
                      max={100}
                      value={probabilityDraft}
                      disabled={!canWrite}
                      placeholder={`Stage default ${
                        pipeline.stages.find((s) => s.key === stageKeyDraft)?.probability ?? 0
                      }%`}
                      onFocus={() => {
                        focusedFieldRef.current = "probability";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("probability");
                        setProbabilityDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "probability") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("probability");
                        const next =
                          probabilityDraft.trim() === ""
                            ? null
                            : Math.max(0, Math.min(100, Math.round(Number(probabilityDraft))));
                        setProbabilityDraft(String(next ?? ""));
                        if (next !== deal.probability) {
                          enqueuePatch({ probability: next });
                        } else if (dirtyFieldsRef.current.size === 0) {
                          setSaveState("idle");
                        }
                      }}
                    />
                  </div>
                  <div className="crm-attr-row">
                    <label htmlFor="rail-source">Source</label>
                    <input
                      id="rail-source"
                      maxLength={80}
                      value={sourceDraft}
                      disabled={!canWrite}
                      onFocus={() => {
                        focusedFieldRef.current = "source";
                      }}
                      onChange={(e) => {
                        dirtyFieldsRef.current.add("source");
                        setSourceDraft(e.target.value);
                        setSaveState("dirty");
                      }}
                      onBlur={() => {
                        if (focusedFieldRef.current === "source") {
                          focusedFieldRef.current = null;
                        }
                        dirtyFieldsRef.current.delete("source");
                        const next = sourceDraft.trim() || null;
                        if (next !== deal.source) {
                          enqueuePatch({ source: next });
                        } else if (dirtyFieldsRef.current.size === 0) {
                          setSaveState("idle");
                        }
                      }}
                    />
                  </div>
                </>
              )}

              {attrDefs.map((def) => {
                const isTextLike =
                  def.type === "text" ||
                  def.type === "url" ||
                  def.type === "email" ||
                  def.type === "number" ||
                  def.type === "currency";
                const fieldKey = `custom:${def.key}`;
                return (
                  <div
                    key={def.key}
                    className="crm-attr-row"
                    onFocus={() => {
                      focusedFieldRef.current = fieldKey;
                    }}
                    onBlur={() => {
                      if (focusedFieldRef.current === fieldKey) {
                        focusedFieldRef.current = null;
                      }
                      if (isTextLike) {
                        dirtyFieldsRef.current.delete(fieldKey);
                        const committedVal =
                          getCustomAttrs(committed)[def.key] ?? null;
                        const nextVal = customDraft[def.key] ?? null;
                        if (
                          JSON.stringify(committedVal) !==
                          JSON.stringify(nextVal)
                        ) {
                          enqueuePatch({
                            customAttributes: { [def.key]: nextVal },
                          });
                        }
                      }
                    }}
                  >
                    {def.type !== "checkbox" && (
                      <label htmlFor={`rail-${def.key}`}>{def.label}</label>
                    )}
                    <CustomAttributeEditor
                      def={def}
                      value={customDraft[def.key]}
                      onChange={(next) => {
                        setCustomDraft((prev) => ({
                          ...prev,
                          [def.key]: next,
                        }));
                        if (!isTextLike) {
                          dirtyFieldsRef.current.delete(fieldKey);
                          enqueuePatch({
                            customAttributes: { [def.key]: next },
                          });
                        } else {
                          dirtyFieldsRef.current.add(fieldKey);
                          setSaveState("dirty");
                        }
                      }}
                      members={members}
                      objects={objects}
                      actions={actions}
                      disabled={!canWrite}
                      idPrefix="rail"
                    />
                  </div>
                );
              })}
            </div>
          </section>

          {(entity === "company" || entity === "contact") && latestJob && (
            <section className="crm-rail-card" aria-label="Enrichment">
              <div className="crm-rail-card-head">
                <h2>Enrichment</h2>
                <span className={`badge${enrichmentTone(latestJob.status)}`}>
                  {sentenceCase(latestJob.status)}
                </span>
              </div>
              <EnrichmentDetails job={latestJob} />
            </section>
          )}

          {subject && (
            <section className="crm-rail-card" aria-label="Related">
              <div className="crm-rail-card-head">
                <h2>Related</h2>
              </div>
              {"companyId" in committed &&
                committed.companyId &&
                actions.permissions.includes("customer:read") && (
                  <button
                    className="quiet crm-open-related"
                    onClick={() =>
                      records.open({
                        module: "crm",
                        type: "company",
                        id: committed.companyId!,
                      })
                    }
                  >
                    Open company record
                  </button>
                )}
              {"contactId" in committed &&
                committed.contactId &&
                actions.permissions.includes("person:read") && (
                  <button
                    className="quiet crm-open-related"
                    onClick={() =>
                      records.open({
                        module: "crm",
                        type: "contact",
                        id: committed.contactId!,
                      })
                    }
                  >
                    Open contact record
                  </button>
                )}
              {entity === "company" &&
                (["contact", "deal"] as const)
                  .filter((kind) =>
                    actions.permissions.includes(readPermission[kind]),
                  )
                  .map((kind) => (
                    <RelatedRecords
                      key={kind}
                      actions={actions}
                      entity={kind}
                      companyId={committed.id}
                      records={records}
                      heading="h3"
                    />
                  ))}
              <RecordRelated
                actions={actions}
                subject={subject}
                companyId={
                  "companyId" in committed ? committed.companyId : committed.id
                }
                records={records}
                revision={records.revision + activityRevision}
                heading="h3"
                onChanged={() => {
                  setActivityRevision((n) => n + 1);
                  onChanged();
                }}
              />
            </section>
          )}
        </aside>
      </div>

      <AddAttributeDialog
        open={addAttrOpen}
        onClose={() => setAddAttrOpen(false)}
        actions={actions}
        scopeKind="object"
        scopeId={scopeId}
        objects={objects}
        onCreated={() => onRefreshAll()}
      />

      <AddToListDialog
        open={addToListOpen}
        onClose={() => setAddToListOpen(false)}
        actions={actions}
        targetKind={entity}
        {...(entity === "custom_record"
          ? { targetObjectId: (committed as CustomRecord).objectId }
          : {})}
        ids={[committed.id]}
        lists={lists}
        onAdded={() => onChanged()}
      />

      {(entity === "company" || entity === "contact") && canWrite && (
        <EnrichConfirmDialog
          open={enrichDialogOpen}
          onClose={() => setEnrichDialogOpen(false)}
          actions={actions}
          targets={[
            {
              targetKind: entity,
              targetId: committed.id,
              title: displayTitle,
              domainOrEmail: enrichmentDomainOrEmail(entity, committed),
            },
          ]}
          onEnriched={({ jobs }) => {
            if (jobs[0]) onEnrichmentQueued(jobs[0]);
          }}
        />
      )}
    </article>
  );
}

function RelatedRecords({
  actions,
  entity,
  companyId,
  records,
  heading: Heading = "h4",
}: {
  actions: ActionClient;
  entity: "contact" | "deal";
  companyId: string;
  records: RecordPageProps["records"];
  /** One level below the section it sits in: `h3` on the record's own page. */
  heading?: "h3" | "h4";
}) {
  const page = useCrmQuery(
    actions,
    { entity, companyId, query: "" },
    records.revision,
  );
  const { label: stageLabel } = usePipeline(
    entity === "deal" ? actions : undefined,
    records.revision,
  );
  return (
    <section
      className="crm-related-records"
      aria-label={`Company ${titles[entity].toLowerCase()}`}
    >
      <Heading>
        {titles[entity]}{" "}
        <span className="count">
          {page.rows.length}
          {page.cursor ? "+" : ""}
        </span>
      </Heading>
      {page.error && (
        <p role="alert" className="form-error">
          {page.error}
        </p>
      )}
      {page.loading && (
        <p role="status" className="record-caption">
          Loading {titles[entity].toLowerCase()}…
        </p>
      )}
      {page.rows.map((row) => (
        <button
          className="crm-related-row"
          key={row.id}
          onClick={() =>
            records.open({ module: "crm", type: entity, id: row.id })
          }
        >
          <span>{recordName(row as CrmRecord)}</span>
          <small>
            {"stageKey" in row
              ? stageLabel(row.stageKey)
              : "email" in row
                ? (row.email ?? "")
                : ""}
          </small>
        </button>
      ))}
      {!page.loading && !page.error && !page.rows.length && (
        <p className="record-caption">
          No linked {titles[entity].toLowerCase()}.
        </p>
      )}
      {page.cursor && (
        <button
          className="quiet"
          disabled={page.loading}
          aria-label={`Load more ${titles[entity].toLowerCase()}`}
          onClick={() => void page.loadMore()}
        >
          Load more
        </button>
      )}
    </section>
  );
}
