import { Buildings } from "@phosphor-icons/react/Buildings";
import { AddressBook } from "@phosphor-icons/react/AddressBook";
import { Handshake } from "@phosphor-icons/react/Handshake";
import { Cube } from "@phosphor-icons/react/Cube";
import { ListBullets } from "@phosphor-icons/react/ListBullets";
import { Plus } from "@phosphor-icons/react/Plus";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CrmCustomRecord,
  CrmFilterGroup,
  CrmSchemaSnapshot,
  CrmSortSpec,
  DealSavedView,
} from "@owneverything/contracts";
import { errorText, formatDay } from "@owneverything/core/web";
import type { ActionClient, ModulePageProps } from "@owneverything/core/web";
import {
  AskAi,
  Avatar,
  createIdempotencyKey,
  DataTable,
  FilterChipBar,
  Popover,
  useOptimisticMutation,
  type DataTableColumn,
  type FilterField,
  type FilterRule,
} from "@owneverything/ui";

type SortingState = Array<{ id: string; desc: boolean }>;
import {
  attributeToFilterField,
  CrmView,
  dealFilters,
  formatCustomAttributeValue,
  formInput,
  LIVE_INVALIDATION_EVENT,
  readPermission,
  recordName,
  schemas,
  SYSTEM_OBJECT_IDS,
  titles,
  emptyHints,
  writePermission,
  type CrmAttributeDef,
  type CrmObjectItem,
  type CrmRecord,
  type CrmSchema,
  type CrmViewState,
  type CustomRecord,
  type Entity,
  recordCount,
} from "./web-data.ts";
import { addRecordsPrompt, recordExamples } from "./ask-ai.ts";
import { RecordFields } from "./record-fields.tsx";
import { useCrmQuery, type AnyCrmTableRow } from "./use-crm-query.ts";
import { stageTone, usePipeline } from "./use-pipeline.ts";
import { useMembers } from "./use-members.ts";
import { DealBoard } from "./deal-board.tsx";
import { ForecastSummary } from "./forecast-web.tsx";
import { PipelineSettings } from "./pipeline-settings.tsx";
import { formatMinor, fractionDigits } from "./money.ts";
import { ListWorkspace } from "./list-workspace.tsx";
import {
  AddAttributeDialog,
  AddToListDialog,
  BulkEditDialog,
  CustomAttributeEditor,
  CustomRecordDialog,
  NewListDialog,
  NewObjectDialog,
} from "./custom-object-dialogs.tsx";
import { exportCsvFile, ImportCsvDialog } from "./csv-dialogs.tsx";
import {
  EnrichConfirmDialog,
  type EnrichTargetItem,
} from "./enrichment-dialog.tsx";
import "./crm.css";

type Layout = CrmViewState["layout"];
type SavedView = z.infer<typeof DealSavedView>;

const filterKeys = [
  "stageKey",
  "ownership",
  "ownerId",
  "closeFrom",
  "closeThrough",
  "currency",
  "minValueMinor",
  "maxValueMinor",
] as const;

const shortcuts = [
  ["j / k", "Move the selection down or up"],
  ["Enter", "Open the selected record"],
  ["c", "Create a record"],
  ["/", "Focus search"],
  ["?", "Show this help"],
  ["Esc", "Close a panel or dialog"],
];

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

/** Enter on a focused control activates that control, not the selected row. */
const control = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  !!target.closest("button, a, summary, [role=button], [role=tab], [role=radio]");

const EMPTY_SCHEMA: CrmSchema = { objects: [], attributes: [], lists: [] };

/**
 * The filter chips for a stored filter. A deal's value is typed in currency
 * units (two decimals, as the list's total assumes) and sent in minor units.
 */
const chipRules = (filter: CrmViewState["filter"]): FilterRule[] =>
  (filter?.rules ?? []).map((r) => ({
    id: r.id,
    field: r.field,
    operator: r.operator,
    value:
      r.field === "valueMinor" && typeof r.value === "number"
        ? r.value / 100
        : (r.value ?? null),
  }));

export function LiveCrmPage({
  actions,
  Dialog = "dialog",
  records,
  viewState,
  confirm,
  navigation,
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState(CrmView.parse({}));
  const parsed = CrmView.safeParse(viewState?.value ?? localView);
  const requested = parsed.success ? parsed.data : CrmView.parse({});
  const available = (["deal", "company", "contact"] as const).filter((kind) =>
    actions.permissions.includes(readPermission[kind]),
  );

  const [schema, setSchema] = useState<CrmSchema>(EMPTY_SCHEMA);
  const [schemaRevision, setSchemaRevision] = useState(0);

  const loadSchema = useCallback(async () => {
    if (!actions.permissions.includes("customer:read")) return;
    try {
      const snap = CrmSchemaSnapshot.parse(
        await actions.execute("crm.schema.get", { includeArchived: false }),
      );
      setSchema(snap);
    } catch {
      // Schema falls back cleanly when customer:read is restricted.
    }
  }, [actions]);

  useEffect(() => {
    void loadSchema();
  }, [loadSchema, schemaRevision, records?.revision]);

  const resolvedEntity = useMemo<CrmViewState["entity"]>(() => {
    if (requested.entity === "custom_record") {
      return actions.permissions.includes("customer:read")
        ? "custom_record"
        : (available[0] ?? "deal");
    }
    if (requested.entity === "list") {
      return actions.permissions.includes("customer:read")
        ? "list"
        : (available[0] ?? "deal");
    }
    return available.includes(requested.entity as Entity)
      ? requested.entity
      : (available[0] ?? "deal");
  }, [requested.entity, actions.permissions, available]);

  const view: CrmViewState = {
    ...requested,
    entity: resolvedEntity,
  };
  const entity = view.entity;
  const isBuiltin =
    entity === "company" || entity === "contact" || entity === "deal";
  const isCustomObject = entity === "custom_record";
  const isListView = entity === "list";

  const customObjects = useMemo(
    () => schema.objects.filter((o) => !o.isSystem && !o.archivedAt),
    [schema.objects],
  );
  const activeCustomObject = useMemo(
    () =>
      isCustomObject
        ? (customObjects.find((o) => o.slug === view.objectSlug) ??
            customObjects[0] ??
            null)
        : null,
    [isCustomObject, customObjects, view.objectSlug],
  );
  const activeLists = useMemo(
    () => schema.lists.filter((l) => !l.archivedAt),
    [schema.lists],
  );

  const canPublish = actions.permissions.includes("configuration:publish");
  const layout: Layout =
    entity !== "deal" || (view.layout === "pipeline" && !canPublish)
      ? "list"
      : view.layout;

  const [pipelineRevision, setPipelineRevision] = useState(0);
  const { pipeline, label: stageLabel } = usePipeline(actions, pipelineRevision);
  const members = useMembers(actions);

  const activeScopeId = isCustomObject
    ? activeCustomObject?.id
    : isBuiltin
      ? SYSTEM_OBJECT_IDS[entity as Entity]
      : undefined;

  const objectAttrDefs = useMemo(
    () =>
      activeScopeId
        ? schema.attributes.filter(
            (a) =>
              a.scopeKind === "object" &&
              a.scopeId === activeScopeId &&
              !a.archivedAt,
          )
        : [],
    [schema.attributes, activeScopeId],
  );

  const [filterRules, setFilterRules] = useState<FilterRule[]>(() =>
    chipRules(view.filter),
  );
  const [filterConjunction, setFilterConjunction] = useState<"and" | "or">(
    () => view.filter?.conjunction ?? "and",
  );
  const [sorting, setSorting] = useState<SortingState>(() =>
    view.sort
      ? [{ id: view.sort.field, desc: view.sort.direction === "desc" }]
      : [],
  );

  // Reset chip/sort state when switching objects.
  useEffect(() => {
    setFilterRules(chipRules(view.filter));
    setFilterConjunction(view.filter?.conjunction ?? "and");
    setSorting(
      view.sort
        ? [{ id: view.sort.field, desc: view.sort.direction === "desc" }]
        : [],
    );
  }, [entity, view.objectSlug]);

  const activeFilterGroup = useMemo<z.infer<typeof CrmFilterGroup> | undefined>(() => {
    const valid = filterRules.filter(
      (rule) =>
        rule.operator === "is_empty" ||
        rule.operator === "is_not_empty" ||
        (rule.value !== undefined &&
          rule.value !== null &&
          rule.value !== "" &&
          (!Array.isArray(rule.value) || rule.value.length > 0)),
    );
    if (!valid.length) return undefined;
    return {
      conjunction: filterConjunction,
      rules: valid.map((rule) => ({
        id: rule.id,
        field: rule.field,
        operator: rule.operator,
        value: Array.isArray(rule.value)
          ? ([...rule.value] as string[])
          : rule.field === "valueMinor" && typeof rule.value === "number"
            ? Math.round(rule.value * 100)
            : ((rule.value ?? null) as string | number | boolean | null),
      })),
    };
  }, [filterRules, filterConjunction]);

  const activeSortSpec = useMemo<z.infer<typeof CrmSortSpec> | undefined>(() => {
    const first = sorting[0];
    if (!first) return undefined;
    return { field: first.id, direction: first.desc ? "desc" : "asc" };
  }, [sorting]);

  const queryView = useMemo(
    () => ({
      ...view,
      ...(isCustomObject && activeCustomObject
        ? { objectSlug: activeCustomObject.slug }
        : {}),
      ...(activeFilterGroup ? { filter: activeFilterGroup } : {}),
      ...(activeSortSpec ? { sort: activeSortSpec } : {}),
    }),
    [view, isCustomObject, activeCustomObject, activeFilterGroup, activeSortSpec],
  );

  const page = useCrmQuery(
    actions,
    layout === "list" && !isListView ? queryView : { ...queryView, entity },
    records?.revision ?? 0,
  );

  const [selected, setSelected] = useState<CrmRecord | null>(null);
  const [selectedCustomRecord, setSelectedCustomRecord] =
    useState<CustomRecord | null>(null);
  const [customRecordDialogOpen, setCustomRecordDialogOpen] = useState(false);
  const [cursorId, setCursorId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [formRevision, setFormRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [duplicates, setDuplicates] = useState<{ id: string; name: string }[] | null>(
    null,
  );
  const [boardRevision, setBoardRevision] = useState(0);
  const [savedRecord, setSavedRecord] = useState<{
    entity: Entity | "custom_record";
    id: string;
    label: string;
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [actionError, setActionError] = useState("");
  const [views, setViews] = useState<SavedView[]>([]);
  const [viewsRevision, setViewsRevision] = useState(0);
  const [viewError, setViewError] = useState("");

  const [newObjectOpen, setNewObjectOpen] = useState(false);
  const [newListOpen, setNewListOpen] = useState(false);
  const [addAttrOpen, setAddAttrOpen] = useState(false);
  const [importCsvOpen, setImportCsvOpen] = useState(false);
  const [bulkEditOpen, setBulkEditOpen] = useState(false);
  const [addToListOpen, setAddToListOpen] = useState(false);
  const [enrichTargets, setEnrichTargets] = useState<EnrichTargetItem[] | null>(
    null,
  );

  const dialog = useRef<HTMLDialogElement>(null);
  const help = useRef<HTMLDialogElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);

  const canWrite = isCustomObject
    ? actions.permissions.includes("customer:write")
    : isBuiltin
      ? actions.permissions.includes(writePermission[entity as Entity])
      : false;

  useEffect(() => {
    setSelectedIds({});
  }, [entity, view.objectSlug, view.listId]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "crm") {
        page.refresh();
        setSchemaRevision((n) => n + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [page.refresh]);

  function update(next: Partial<CrmViewState>) {
    const value = { ...view, ...next };
    setLocalView(value);
    viewState?.replace(
      Object.fromEntries(
        Object.entries(value).filter(([, v]) => v !== undefined && v !== ""),
      ),
    );
  }

  function open(record: CrmRecord | null) {
    if (isCustomObject) {
      setSelectedCustomRecord(null);
      setCustomRecordDialogOpen(true);
      return;
    }
    setSelected(record);
    setFormRevision((n) => n + 1);
    setFormError("");
    setDuplicates(null);
    pending.current = null;
    dialog.current?.showModal();
  }

  useEffect(() => {
    if (entity !== "deal") return;
    let cancelled = false;
    void actions
      .execute("crm.dealView.list", {})
      .then((value) => !cancelled && setViews(z.array(DealSavedView).parse(value)))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [actions, entity, viewsRevision]);

  // Keyboard: j/k selection, Enter opens, c creates, / searches, ? shows help.
  const rowIds =
    layout === "list" && !isListView ? page.rows.map((row) => row.id) : [];
  const keyState = useRef({ rowIds, cursorId, canWrite, layout, isListView });
  keyState.current = { rowIds, cursorId, canWrite, layout, isListView };

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey)
        return;
      if (
        typing(event.target) ||
        document.querySelector("dialog[open]") ||
        document.querySelector(".oe-popover")
      )
        return;
      const state = keyState.current;
      if (event.key === "?") {
        event.preventDefault();
        help.current?.showModal();
      } else if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
      } else if (
        event.key === "c" &&
        state.canWrite &&
        state.layout !== "pipeline" &&
        !state.isListView
      ) {
        event.preventDefault();
        open(null);
      } else if ((event.key === "j" || event.key === "k") && state.rowIds.length) {
        event.preventDefault();
        const index = state.cursorId ? state.rowIds.indexOf(state.cursorId) : -1;
        const next =
          event.key === "j"
            ? Math.min(state.rowIds.length - 1, index + 1)
            : Math.max(0, index === -1 ? 0 : index - 1);
        setCursorId(state.rowIds[next]!);
        requestAnimationFrame(() =>
          document
            .querySelector(`[data-row-id="${state.rowIds[next]}"]`)
            ?.scrollIntoView({ block: "nearest" }),
        );
      } else if (
        event.key === "Enter" &&
        state.cursorId &&
        records &&
        !control(event.target) &&
        !state.isListView
      ) {
        event.preventDefault();
        records.open({
          module: "crm",
          type: entity === "custom_record" ? "custom-record" : entity,
          id: state.cursorId,
        });
      }
    }
    // Capture: on this page a key means the CRM shortcut, before the shell's
    // single-key commands (which skip a handled event) can claim it.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [entity, records]);

  async function checkDuplicates(input: Record<string, unknown>) {
    if (entity === "company" && typeof input["domain"] === "string") {
      const result = (await actions.execute("crm.company.duplicates", {
        domain: input["domain"],
      })) as {
        matches: { id: string; name: string }[];
      };
      return result.matches.map((m) => ({ id: m.id, name: m.name }));
    }
    if (entity === "contact") {
      const emails = [
        input["email"],
        ...((input["additionalEmails"] as { address: string }[] | undefined) ?? []).map(
          (e) => e.address,
        ),
      ].filter((e): e is string => typeof e === "string" && !!e);
      if (!emails.length) return [];
      const result = (await actions.execute("crm.contact.duplicates", {
        emails,
      })) as {
        matches: { id: string; displayName: string; email: string | null }[];
      };
      return result.matches.map((m) => ({
        id: m.id,
        name: `${m.displayName}${m.email ? ` · ${m.email}` : ""}`,
      }));
    }
    return [];
  }

  async function save(form: HTMLFormElement, confirmed = false) {
    if (!isBuiltin) return;
    const builtinEntity = entity as Entity;
    setSaving(true);
    setFormError("");
    try {
      const fields = formInput(builtinEntity, form, selected) as Record<
        string,
        unknown
      >;
      const creating = !selected;
      if (creating && builtinEntity !== "deal" && !confirmed) {
        const matches = await checkDuplicates(fields);
        if (matches.length) {
          setDuplicates(matches);
          return;
        }
      }
      const input =
        creating && builtinEntity !== "deal"
          ? { ...fields, onDuplicate: confirmed ? "allow" : "reject" }
          : fields;
      const action = `crm.${builtinEntity}.${selected ? "update" : "create"}`;
      const fingerprint = JSON.stringify({ action, input });
      if (pending.current?.fingerprint !== fingerprint)
        pending.current = { fingerprint, key: createIdempotencyKey() };
      const result = schemas[builtinEntity].parse(
        await actions.execute(action, input, pending.current.key),
      );
      setSavedRecord({
        entity: builtinEntity,
        id: result.id,
        label: recordName(result),
      });
      setStatusMessage("");
      setDuplicates(null);
      pending.current = null;
      page.refresh();
      setBoardRevision((n) => n + 1);
      requestAnimationFrame(() => dialog.current?.close());
    } catch (cause) {
      const message = errorText(cause);
      if (/already exists/.test(message)) {
        pending.current = null;
        try {
          setDuplicates(
            await checkDuplicates(
              formInput(builtinEntity, form, selected) as Record<string, unknown>,
            ),
          );
        } catch {
          setFormError(message);
        }
      } else setFormError(message);
    } finally {
      setSaving(false);
    }
  }

  const inlineMutation = useOptimisticMutation<
    { action: string; input: Record<string, unknown> },
    unknown
  >({
    mutationFn: ({ action, input }, { idempotencyKey }) =>
      actions.execute(action, input, idempotencyKey),
    onSuccess: () => {
      setActionError("");
      page.refresh();
      setBoardRevision((n) => n + 1);
    },
    onConflict: (cause) => {
      setActionError(errorText(cause));
      page.refresh();
    },
    onError: (cause) => {
      setActionError(errorText(cause));
    },
  });

  const activeView = views.find((v) => v.id === view.viewId) ?? null;
  const currentFilters = Object.fromEntries(
    filterKeys.map((key) => [key, view[key]]).filter(([, v]) => v !== undefined),
  );

  async function saveView(name: string) {
    setViewError("");
    try {
      const filters = { query: view.query, ...currentFilters };
      const result = DealSavedView.parse(
        activeView
          ? await actions.execute(
              "crm.dealView.update",
              {
                id: activeView.id,
                expectedVersion: activeView.version,
                name,
                layout: layout === "board" ? "board" : "list",
                filters,
              },
              createIdempotencyKey(),
            )
          : await actions.execute(
              "crm.dealView.create",
              {
                name,
                layout: layout === "board" ? "board" : "list",
                filters,
              },
              createIdempotencyKey(),
            ),
      );
      setViewsRevision((n) => n + 1);
      update({ viewId: result.id });
    } catch (cause) {
      setViewError(errorText(cause));
    }
  }

  function applyView(id: string) {
    const saved = views.find((v) => v.id === id);
    const cleared = Object.fromEntries(filterKeys.map((key) => [key, undefined]));
    if (!saved) return update({ ...cleared, viewId: undefined, query: "" });
    update({
      ...cleared,
      ...saved.filters,
      query: saved.filters.query,
      layout: saved.layout,
      viewId: saved.id,
    } as Partial<CrmViewState>);
  }

  const filterFields = useMemo<FilterField[]>(() => {
    const builtins: FilterField[] =
      entity === "company"
        ? [
            { key: "name", label: "Name", type: "text" },
            { key: "domain", label: "Domain", type: "text" },
            { key: "industry", label: "Industry", type: "text" },
          ]
        : entity === "contact"
          ? [
              { key: "displayName", label: "Name", type: "text" },
              { key: "email", label: "Email", type: "text" },
              { key: "title", label: "Title", type: "text" },
            ]
          : entity === "deal"
            ? [
                { key: "name", label: "Name", type: "text" },
                {
                  key: "stageKey",
                  label: "Stage",
                  type: "select",
                  options: pipeline.stages.map((s) => ({
                    value: s.key,
                    label: s.label,
                  })),
                },
                { key: "valueMinor", label: "Value", type: "number" },
                { key: "expectedCloseDate", label: "Close date", type: "date" },
              ]
            : [{ key: "title", label: "Title", type: "text" }];
    return [
      ...builtins,
      ...objectAttrDefs.map((def) => attributeToFilterField(def, members)),
    ];
  }, [entity, pipeline.stages, objectAttrDefs, members]);

  // Cells read what changes from one render to the next here, so the column
  // definitions, and with them every mounted cell, stay the same. The link
  // that opened a record is then still there for focus to return to.
  const live = useRef({ records, inlineMutation, stageLabel });
  live.current = { records, inlineMutation, stageLabel };

  const tableColumns = useMemo<DataTableColumn<AnyCrmTableRow>[]>(() => {
    const cols: DataTableColumn<AnyCrmTableRow>[] = [];
    if (isCustomObject) {
      cols.push({
        id: "title",
        header: "Title",
        sortable: true,
        enableHiding: false,
        accessorFn: (row) => (row as CustomRecord).title,
        cell: ({ row }) => {
          const rec = row as CustomRecord;
          const { records } = live.current;
          return records ? (
            <button
              className="record-link crm-record-link"
              onClick={() => {
                setCursorId(rec.id);
                records.open({
                  module: "crm",
                  type: "custom-record",
                  id: rec.id,
                });
              }}
            >
              {rec.title}
            </button>
          ) : (
            <strong>{rec.title}</strong>
          );
        },
      });
    } else {
      cols.push({
        id: entity === "contact" ? "displayName" : "name",
        header: "Name",
        sortable: true,
        enableHiding: false,
        accessorFn: (row) => recordName(row as CrmRecord),
        cell: ({ row }) => {
          const rec = row as CrmRecord;
          const { records } = live.current;
          const favicon = "faviconUrl" in rec ? rec.faviconUrl : null;
          return (
            <div className="crm-record-title-cell">
              {favicon ? (
                <img src={favicon} alt="" className="crm-favicon" />
              ) : entity !== "deal" ? (
                <Avatar
                  name={recordName(rec)}
                  size={20}
                  shape={entity === "company" ? "square" : "circle"}
                />
              ) : null}
              <div className="crm-record-title-text">
                {records ? (
                  <button
                    className="record-link crm-record-link"
                    onClick={() => {
                      setCursorId(rec.id);
                      records.open({
                        module: "crm",
                        type: entity,
                        id: rec.id,
                      });
                    }}
                  >
                    {recordName(rec)}
                  </button>
                ) : (
                  <strong>{recordName(rec)}</strong>
                )}
                {"title" in rec && rec.title && (
                  <small className="crm-row-sub">{rec.title}</small>
                )}
              </div>
            </div>
          );
        },
      });
    }

    if (entity === "contact" || entity === "deal") {
      cols.push({
        id: "companyName",
        header: "Company",
        sortable: true,
        accessorFn: (row) =>
          "companyName" in row ? (row.companyName ?? "") : "",
        cell: ({ row }) => {
          const rec = row as CrmRecord & { companyName?: string | null };
          if (!("companyId" in rec)) return "—";
          const { records } = live.current;
          return rec.companyName && records ? (
            <button
              className="crm-related-link"
              onClick={() =>
                records.open({
                  module: "crm",
                  type: "company",
                  id: rec.companyId!,
                })
              }
            >
              {rec.companyName}
            </button>
          ) : (
            (rec.companyName ?? "—")
          );
        },
      });
    }

    if (entity === "company") {
      cols.push({
        id: "domain",
        header: "Domain",
        sortable: true,
        accessorFn: (row) => ("domain" in row ? (row.domain ?? "") : ""),
        cell: ({ row }) => {
          const rec = row as Extract<CrmRecord, { domain: string | null }>;
          if (!canWrite) return rec.domain ?? "—";
          return (
            <Popover
              ariaLabel="Edit domain"
              trigger={
                <button
                  type="button"
                  className="crm-cell-btn"
                  aria-label={`Edit domain: ${rec.domain ?? "empty"}`}
                >
                  <span className={!rec.domain ? "crm-cell-placeholder" : undefined}>
                    {rec.domain ?? "—"}
                  </span>
                </button>
              }
            >
              {({ close }) => (
                <InlineTextCellEditor
                  label="Domain"
                  initialValue={rec.domain ?? ""}
                  placeholder="example.com"
                  onSave={async (next) => {
                    const clean = next
                      .trim()
                      .toLowerCase()
                      .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
                      .replace(/[/?#].*$/, "")
                      .replace(/^www\./, "");
                    await live.current.inlineMutation.mutateAsync({
                      action: "crm.company.update",
                      input: {
                        id: rec.id,
                        expectedVersion: rec.version,
                        domain: clean || null,
                      },
                    });
                    close();
                  }}
                  onCancel={close}
                />
              )}
            </Popover>
          );
        },
      });
      cols.push({
        id: "industry",
        header: "Industry",
        sortable: true,
        accessorFn: (row) => ("industry" in row ? (row.industry ?? "") : ""),
        cell: ({ row }) => {
          const rec = row as Extract<CrmRecord, { industry: string | null }>;
          return rec.industry ?? "—";
        },
      });
    }

    if (entity === "contact") {
      cols.push({
        id: "email",
        header: "Email",
        sortable: true,
        accessorFn: (row) => ("email" in row ? (row.email ?? "") : ""),
        cell: ({ row }) => {
          const rec = row as Extract<CrmRecord, { email: string | null }>;
          if (!canWrite) return rec.email ?? "—";
          return (
            <Popover
              ariaLabel="Edit email"
              trigger={
                <button
                  type="button"
                  className="crm-cell-btn"
                  aria-label={`Edit email: ${rec.email ?? "empty"}`}
                >
                  <span className={!rec.email ? "crm-cell-placeholder" : undefined}>
                    {rec.email ?? "—"}
                  </span>
                </button>
              }
            >
              {({ close }) => (
                <InlineTextCellEditor
                  label="Email"
                  type="email"
                  initialValue={rec.email ?? ""}
                  placeholder="name@example.com"
                  onSave={async (next) => {
                    await live.current.inlineMutation.mutateAsync({
                      action: "crm.contact.update",
                      input: {
                        id: rec.id,
                        expectedVersion: rec.version,
                        email: next.trim() || null,
                      },
                    });
                    close();
                  }}
                  onCancel={close}
                />
              )}
            </Popover>
          );
        },
      });
    }

    if (entity === "deal") {
      cols.push({
        id: "stageKey",
        header: "Stage",
        sortable: true,
        accessorFn: (row) => ("stageKey" in row ? row.stageKey : ""),
        cell: ({ row }) => {
          const rec = row as Extract<CrmRecord, { stageKey: string }>;
          const labelText = live.current.stageLabel(rec.stageKey);
          if (!canWrite) {
            return (
              <span
                className={`crm-stage crm-tone-${stageTone(pipeline, rec.stageKey)}`}
              >
                {labelText}
              </span>
            );
          }
          return (
            <Popover
              ariaLabel="Change stage"
              trigger={
                <button
                  type="button"
                  className="crm-cell-btn"
                  aria-label={`Change stage: ${labelText}`}
                >
                  <span
                    className={`crm-stage crm-tone-${stageTone(pipeline, rec.stageKey)}`}
                  >
                    {labelText}
                  </span>
                </button>
              }
            >
              {({ close }) => (
                <div className="crm-cell-menu">
                  {pipeline.stages
                    .filter((s) => s.category !== "lost")
                    .map((s) => (
                      <button
                        key={s.key}
                        type="button"
                        className={`crm-menu-item ${rec.stageKey === s.key ? "active" : ""}`}
                        onClick={() => {
                          void live.current.inlineMutation
                            .mutateAsync({
                              action: "crm.deal.update",
                              input: {
                                id: rec.id,
                                expectedVersion: rec.version,
                                stageKey: s.key,
                              },
                            })
                            .then(() => close());
                        }}
                      >
                        <span
                          className={`crm-stage crm-tone-${stageTone(pipeline, s.key)}`}
                        >
                          {s.label}
                        </span>
                      </button>
                    ))}
                </div>
              )}
            </Popover>
          );
        },
      });
      cols.push({
        id: "ownerId",
        header: "Owner",
        sortable: true,
        accessorFn: (row) =>
          "ownerName" in row
            ? (row.ownerName ?? ("ownerId" in row && row.ownerId ? "—" : "Unassigned"))
            : "Unassigned",
        cell: ({ row }) => {
          const name = "ownerName" in row ? (row.ownerName ?? null) : null;
          const assigned = "ownerId" in row && Boolean(row.ownerId);
          return (
            <span className={`crm-owner-cell${name ? "" : " is-empty"}`}>
              <Avatar name={name} size={18} />
              <span>{name ?? (assigned ? "—" : "Unassigned")}</span>
            </span>
          );
        },
      });
      cols.push({
        id: "expectedCloseDate",
        header: "Close",
        sortable: true,
        accessorFn: (row) =>
          "expectedCloseDate" in row ? (row.expectedCloseDate ?? "") : "",
        cell: ({ row }) => {
          const rec = row as Extract<
            CrmRecord,
            { expectedCloseDate: string | null }
          >;
          return rec.expectedCloseDate ? (
            <time dateTime={rec.expectedCloseDate}>
              {formatDay(rec.expectedCloseDate)}
            </time>
          ) : (
            "—"
          );
        },
      });
      cols.push({
        id: "valueMinor",
        header: "Value",
        sortable: true,
        align: "right",
        aggregation: "sum",
        formatAggregation: (val) =>
          val === null ? "—" : formatMinor(Math.round(val), "USD"),
        accessorFn: (row) => ("valueMinor" in row ? row.valueMinor : 0),
        // Rows of the previous object can render once with these columns while a switch loads.
        cell: ({ row }) =>
          "valueMinor" in row ? formatMinor(row.valueMinor, row.currency) : "",
      });
    }

    for (const def of objectAttrDefs) {
      cols.push({
        id: `attr:${def.key}`,
        header: def.label,
        sortable: true,
        ...(def.type === "number" || def.type === "currency"
          ? {
              align: "right" as const,
              aggregation: "sum" as const,
              formatAggregation: (val: number | null) =>
                val === null
                  ? "—"
                  : formatCustomAttributeValue(def, val, members),
            }
          : {}),
        accessorFn: (row) => {
          const attrs = isCustomObject
            ? (row as CustomRecord).attributes
            : ((row as CrmRecord).customAttributes ?? {});
          return attrs[def.key];
        },
        cell: ({ row, value }) => {
          const formatted = formatCustomAttributeValue(def, value, members);
          if (!canWrite) return formatted;
          return (
            <Popover
              ariaLabel={`Edit ${def.label}`}
              trigger={
                <button
                  type="button"
                  className="crm-cell-btn"
                  aria-label={`Edit ${def.label}: ${value === null || value === undefined ? "empty" : formatted}`}
                >
                  <span
                    className={
                      value === null || value === undefined
                        ? "crm-cell-placeholder"
                        : undefined
                    }
                  >
                    {formatted}
                  </span>
                </button>
              }
            >
              {({ close }) => (
                <CustomAttrCellEditor
                  def={def}
                  initialValue={value}
                  members={members}
                  objects={schema.objects}
                  actions={actions}
                  onSave={async (next) => {
                    if (isCustomObject) {
                      const rec = row as CustomRecord;
                      await live.current.inlineMutation.mutateAsync({
                        action: "crm.record.update",
                        input: {
                          id: rec.id,
                          expectedVersion: rec.version,
                          attributes: { [def.key]: next },
                        },
                      });
                    } else {
                      const rec = row as CrmRecord;
                      await live.current.inlineMutation.mutateAsync({
                        action: `crm.${entity}.update`,
                        input: {
                          id: rec.id,
                          expectedVersion: rec.version,
                          customAttributes: { [def.key]: next },
                        },
                      });
                    }
                    close();
                  }}
                  onCancel={close}
                />
              )}
            </Popover>
          );
        },
      });
    }

    // The row's own action is for people who can change the record.
    if (canWrite)
      cols.push({
        id: "__actions__",
        header: () => <span className="sr-only">Edit</span>,
        enableHiding: false,
        width: 52,
        cell: ({ row }) => (
          <button
            type="button"
            className="icon-button crm-row-edit"
            aria-label={`Edit ${isCustomObject ? (row as CustomRecord).title : recordName(row as CrmRecord)}`}
            title="Edit"
            disabled={"currency" in row && row.currency !== "USD"}
            onClick={(e) => {
              e.stopPropagation();
              if (isCustomObject) {
                setSelectedCustomRecord(row as CustomRecord);
                setCustomRecordDialogOpen(true);
              } else {
                open(row as CrmRecord);
              }
            }}
          >
            <PencilSimple size={14} aria-hidden="true" />
          </button>
        ),
      });

    return cols;
  }, [
    entity,
    isCustomObject,
    canWrite,
    objectAttrDefs,
    members,
    pipeline,
    schema.objects,
    actions,
  ]);

  const selectedRowIds = useMemo(
    () => Object.keys(selectedIds).filter((id) => selectedIds[id]),
    [selectedIds],
  );

  const pageTitle = isCustomObject
    ? (activeCustomObject?.pluralName ?? "Custom objects")
    : isBuiltin
      ? titles[entity as Entity]
      : "Lists";
  const singularLabel = isCustomObject
    ? (activeCustomObject?.singularName ?? "record")
    : entity;

  const filtered = !!(
    view.query ||
    view.stage ||
    view.companyId ||
    Object.keys(currentFilters).length ||
    activeFilterGroup
  );

  // Sidebar rendered via host navigation slot using anchor links so button role queries stay unambiguous.
  const sidebarNav = (
    <nav className="crm-sidebar" aria-label="CRM navigation">
      <div className="crm-sidebar-section side-nav-group">
        <div className="crm-sidebar-head side-nav-label">
          <span>Objects</span>
          {canPublish && (
            <button
              type="button"
              className="side-nav-add"
              aria-label="New object"
              title="New object"
              onClick={() => setNewObjectOpen(true)}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        {available.map((kind) => {
          const Icon =
            kind === "company"
              ? Buildings
              : kind === "contact"
                ? AddressBook
                : Handshake;
          return (
            <a
              key={kind}
              href={`#crm-${kind}`}
              className={`side-nav-item crm-sidebar-item${entity === kind ? " active selected" : ""}`}
              aria-current={entity === kind ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                update({
                  entity: kind,
                  objectSlug: undefined,
                  listId: undefined,
                  query: "",
                  layout: "list",
                });
                navigation?.close();
              }}
            >
              <Icon size={16} aria-hidden="true" />
              <span className="crm-sidebar-item-label">{titles[kind]}</span>
            </a>
          );
        })}
        {customObjects.map((obj) => {
          const isCurrent =
            isCustomObject && activeCustomObject?.id === obj.id;
          return (
            <a
              key={obj.id}
              href={`#crm-object-${obj.slug}`}
              className={`side-nav-item crm-sidebar-item${isCurrent ? " active selected" : ""}`}
              aria-current={isCurrent ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                update({
                  entity: "custom_record",
                  objectSlug: obj.slug,
                  listId: undefined,
                  query: "",
                  layout: "list",
                });
                navigation?.close();
              }}
            >
              <Cube size={16} aria-hidden="true" />
              <span className="crm-sidebar-item-label">{obj.pluralName}</span>
            </a>
          );
        })}
      </div>

      {actions.permissions.includes("customer:read") && (
        <div className="crm-sidebar-section side-nav-group">
          <div className="crm-sidebar-head side-nav-label">
            <span>Lists</span>
            {actions.permissions.includes("customer:write") && (
              <button
                type="button"
                className="side-nav-add"
                aria-label="New list"
                title="New list"
                onClick={() => setNewListOpen(true)}
              >
                <Plus size={13} aria-hidden="true" />
              </button>
            )}
          </div>
          {activeLists.map((l) => {
            const isCurrent = isListView && view.listId === l.id;
            return (
              <a
                key={l.id}
                href={`#crm-list-${l.slug}`}
                className={`side-nav-item crm-sidebar-item${isCurrent ? " active selected" : ""}`}
                aria-current={isCurrent ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  update({
                    entity: "list",
                    listId: l.id,
                    objectSlug: undefined,
                    query: "",
                    layout: "list",
                  });
                  navigation?.close();
                }}
              >
                <ListBullets size={16} aria-hidden="true" />
                <span className="crm-sidebar-item-label">{l.name}</span>
              </a>
            );
          })}
          {activeLists.length === 0 && (
            <span className="crm-sidebar-empty">No lists yet</span>
          )}
        </div>
      )}
    </nav>
  );

  return (
    <section className="module-page crm-workspace" aria-labelledby="crm-title">
      {navigation ? navigation.render(sidebarNav) : null}

      {isListView && view.listId ? (
        <ListWorkspace
          actions={actions}
          listId={view.listId}
          records={records}
          Dialog={Dialog}
          confirm={confirm}
          members={members}
          objects={schema.objects}
          onSchemaChanged={() => setSchemaRevision((n) => n + 1)}
          onDeleted={() => {
            setSchemaRevision((n) => n + 1);
            update({ entity: available[0] ?? "deal", listId: undefined });
          }}
        />
      ) : (
        <>
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="crm-title">{pageTitle}</h1>
              {layout === "list" &&
                !page.error &&
                (!page.loading || page.rows.length > 0) && (
                  <span className="count">
                    {page.rows.length}
                    {page.cursor ? "+" : ""}
                  </span>
                )}
            </div>
            <div className="toolbar-actions">
              {layout !== "pipeline" && (
                // The board and the forecast load their own data, so their busy state is theirs.
                <button
                  type="button"
                  className="quiet crm-refresh"
                  aria-disabled={layout === "list" && page.loading}
                  aria-busy={layout === "list" && page.loading}
                  onClick={() => {
                    if (layout !== "list") setBoardRevision((n) => n + 1);
                    else if (!page.loading) page.refresh();
                  }}
                >
                  Refresh
                </button>
              )}
              {entity === "deal" && canPublish && (
                <button
                  type="button"
                  className={`quiet crm-pipeline-toggle${layout === "pipeline" ? " active" : ""}`}
                  aria-pressed={layout === "pipeline"}
                  onClick={() =>
                    update({ layout: layout === "pipeline" ? "list" : "pipeline" })
                  }
                >
                  <SlidersHorizontal size={14} aria-hidden="true" />
                  Pipeline settings
                </button>
              )}
              {canWrite &&
                layout !== "pipeline" &&
                (isBuiltin || activeCustomObject) && (
                  <>
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => setImportCsvOpen(true)}
                    >
                      <span>
                        Import<span className="crm-csv-word"> CSV</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => {
                        void exportCsvFile(actions, {
                          targetKind: entity as "company" | "contact" | "deal" | "custom_record",
                          ...(isCustomObject && activeCustomObject
                            ? { objectId: activeCustomObject.id }
                            : {}),
                          ...(activeFilterGroup
                            ? { filter: activeFilterGroup }
                            : {}),
                          ...(activeSortSpec ? { sort: activeSortSpec } : {}),
                        })
                          .then((res) => {
                            setSavedRecord(null);
                            setStatusMessage(
                              `Exported ${res.rowCount} rows to ${res.filename}.`,
                            );
                          })
                          .catch((cause) => setActionError(errorText(cause)));
                      }}
                    >
                      <span>
                        Export<span className="crm-csv-word"> CSV</span>
                      </span>
                    </button>
                  </>
                )}
              <button
                className="icon-button crm-help-button keys-hint"
                aria-label="Keyboard shortcuts"
                title="Keyboard shortcuts"
                aria-keyshortcuts="?"
                onClick={() => help.current?.showModal()}
              >
                ?
              </button>
              {canWrite && layout !== "pipeline" && (isBuiltin || activeCustomObject) && (
                <button
                  className="primary"
                  aria-keyshortcuts="c"
                  onClick={() => open(null)}
                >
                  <Plus size={14} weight="bold" aria-hidden="true" />
                  New {singularLabel}
                </button>
              )}
            </div>
          </header>

          {layout !== "pipeline" && (
          <div className="view-toolbar crm-toolbar">
            <div className="view-toolbar-group">
              {entity === "deal" && (
                <nav aria-label="Deal views" className="segmented crm-layouts">
                  {(
                    [
                      ["list", "List"],
                      ["board", "Board"],
                      ["forecast", "Forecast"],
                    ] as [Layout, string][]
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`crm-layout ${layout === key ? "active" : ""}`}
                      aria-pressed={layout === key}
                      onClick={() => update({ layout: key })}
                    >
                      {label}
                    </button>
                  ))}
                </nav>
              )}
              {layout !== "forecast" && (
                <label className="search crm-search">
                  <MagnifyingGlass size={14} aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    aria-label={`Search ${pageTitle.toLowerCase()}`}
                    placeholder={`Search ${pageTitle.toLowerCase()}…`}
                    value={view.query}
                    maxLength={200}
                    onChange={(event) => update({ query: event.target.value })}
                  />
                </label>
              )}
            </div>
          {layout !== "forecast" && (entity === "deal" || view.companyId) && (
            <div className="crm-filters">
              {entity === "deal" && (
                <>
                  {layout === "list" && (
                    <select
                      aria-label="Filter stage"
                      className={`quiet${view.stageKey || view.stage ? " is-active" : ""}`}
                      value={view.stageKey ?? view.stage ?? ""}
                      onChange={(event) =>
                        update({
                          stageKey: event.target.value || undefined,
                          stage: undefined,
                        })
                      }
                    >
                      <option value="">All stages</option>
                      {pipeline.stages.map((stage) => (
                        <option key={stage.key} value={stage.key}>
                          {stage.label}
                        </option>
                      ))}
                    </select>
                  )}
                  <select
                    aria-label="Filter owner"
                    className={`quiet${view.ownerId || view.ownership ? " is-active" : ""}`}
                    value={
                      view.ownerId
                        ? `member:${view.ownerId}`
                        : (view.ownership ?? "any")
                    }
                    onChange={(event) => {
                      const value = event.target.value;
                      update(
                        value.startsWith("member:")
                          ? { ownerId: value.slice(7), ownership: undefined }
                          : {
                              ownerId: undefined,
                              ownership:
                                value === "any"
                                  ? undefined
                                  : (value as "mine" | "unassigned"),
                            },
                      );
                    }}
                  >
                    <option value="any">Any owner</option>
                    <option value="mine">My deals</option>
                    <option value="unassigned">Unassigned</option>
                    {members.map((member) => (
                      <option key={member.id} value={`member:${member.id}`}>
                        {member.name}
                      </option>
                    ))}
                  </select>
                  <details className="crm-more-filters">
                    <summary>
                      More filters
                      {[
                        view.closeFrom,
                        view.closeThrough,
                        view.currency,
                        view.minValueMinor,
                        view.maxValueMinor,
                      ].some((v) => v !== undefined) && (
                        <span className="count">on</span>
                      )}
                    </summary>
                    <div className="crm-filter-grid">
                      <label>
                        Close from
                        <input
                          type="date"
                          value={view.closeFrom ?? ""}
                          onChange={(e) =>
                            update({ closeFrom: e.target.value || undefined })
                          }
                        />
                      </label>
                      <label>
                        Close through
                        <input
                          type="date"
                          value={view.closeThrough ?? ""}
                          onChange={(e) =>
                            update({
                              closeThrough: e.target.value || undefined,
                            })
                          }
                        />
                      </label>
                      <CurrencyFilter
                        key={view.currency ?? "none"}
                        value={view.currency}
                        onChange={(currency) =>
                          update({
                            currency,
                            minValueMinor: undefined,
                            maxValueMinor: undefined,
                          })
                        }
                      />
                      <MoneyFilter
                        key={`min:${view.currency}:${view.minValueMinor ?? ""}`}
                        label="Min value"
                        currency={view.currency}
                        value={view.minValueMinor}
                        onChange={(v) => update({ minValueMinor: v })}
                      />
                      <MoneyFilter
                        key={`max:${view.currency}:${view.maxValueMinor ?? ""}`}
                        label="Max value"
                        currency={view.currency}
                        value={view.maxValueMinor}
                        onChange={(v) => update({ maxValueMinor: v })}
                      />
                      {!view.currency && (
                        <p className="record-caption">
                          Choose a currency to filter by value.
                        </p>
                      )}
                    </div>
                  </details>
                  <select
                    aria-label="Saved view"
                    className={`quiet${view.viewId ? " is-active" : ""}`}
                    value={view.viewId ?? ""}
                    onChange={(e) => applyView(e.target.value)}
                  >
                    <option value="">All deals</option>
                    {views.map((saved) => (
                      <option key={saved.id} value={saved.id}>
                        {saved.name}
                      </option>
                    ))}
                  </select>
                  <details
                    className="crm-save-view"
                    key={activeView?.id ?? "new"}
                  >
                    <summary>
                      {activeView ? "Update view" : "Save view"}
                    </summary>
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        const name = String(
                          new FormData(event.currentTarget).get("name") ?? "",
                        ).trim();
                        if (name) void saveView(name);
                        event.currentTarget
                          .closest("details")
                          ?.removeAttribute("open");
                      }}
                    >
                      <input
                        name="name"
                        aria-label="View name"
                        required
                        maxLength={60}
                        defaultValue={activeView?.name ?? ""}
                        placeholder="View name"
                      />
                      <button className="primary">Save</button>
                    </form>
                  </details>
                  {activeView && (
                    <button
                      className="quiet danger"
                      onClick={async () => {
                        try {
                          await actions.execute(
                            "crm.dealView.delete",
                            {
                              id: activeView.id,
                              expectedVersion: activeView.version,
                            },
                            createIdempotencyKey(),
                          );
                          setViewsRevision((n) => n + 1);
                          update({ viewId: undefined });
                        } catch (cause) {
                          setViewError(errorText(cause));
                        }
                      }}
                    >
                      Delete view
                    </button>
                  )}
                </>
              )}
              {view.companyId && (
                <button
                  className="quiet"
                  onClick={() => update({ companyId: undefined })}
                >
                  Clear company filter
                </button>
              )}
            </div>
          )}
          </div>
          )}

          {layout === "list" && selectedRowIds.length > 0 && canWrite && (
            <div
              className="work-queue-selection"
              role="region"
              aria-label="Bulk actions"
            >
              <strong className="numeric">
                {selectedRowIds.length} selected
              </strong>
              <button type="button" onClick={() => setBulkEditOpen(true)}>
                Bulk edit
              </button>
              <button type="button" onClick={() => setAddToListOpen(true)}>
                Add to list
              </button>
              {(entity === "company" || entity === "contact") && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      void Promise.allSettled(
                        selectedRowIds.map((id) =>
                          actions.execute(
                            "crm.enrichment.request",
                            { targetKind: entity, targetId: id },
                            createIdempotencyKey(),
                          ),
                        ),
                      ).then(() => {
                        setSavedRecord(null);
                        setStatusMessage(
                          `Queued enrichment for ${recordCount(selectedRowIds.length)}.`,
                        );
                        setSelectedIds({});
                      });
                    }}
                  >
                    Enrich
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const rowMap = new Map(page.rows.map((r) => [r.id, r]));
                      const targets: EnrichTargetItem[] = selectedRowIds
                        .map((id) => rowMap.get(id))
                        .filter((r): r is CrmRecord => Boolean(r))
                        .map((r) => ({
                          targetKind: entity,
                          targetId: r.id,
                          title: recordName(r),
                          domainOrEmail:
                            entity === "company"
                              ? ("domain" in r ? r.domain : null)
                              : ("email" in r ? r.email : null),
                        }));
                      setEnrichTargets(targets);
                    }}
                  >
                    Enrichment options
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  void exportCsvFile(actions, {
                    targetKind: entity as "company" | "contact" | "deal" | "custom_record",
                    ...(isCustomObject && activeCustomObject
                      ? { objectId: activeCustomObject.id }
                      : {}),
                    ids: selectedRowIds,
                  })
                    .then((res) => {
                      setSavedRecord(null);
                      setStatusMessage(
                        `Exported ${res.rowCount} selected rows.`,
                      );
                    })
                    .catch((cause) => setActionError(errorText(cause)));
                }}
              >
                Export CSV
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() => setSelectedIds({})}
              >
                Clear
              </button>
            </div>
          )}

          {(viewError || actionError) && (
            <p role="alert" className="notice danger">
              {viewError || actionError}
            </p>
          )}
          {savedRecord ? (
            <p role="status" className="notice success">
              <span>
                Saved {savedRecord.entity.replace("_", " ")}: {savedRecord.label}
              </span>
              {records && (
                <button
                  aria-label={`Open saved ${savedRecord.entity}`}
                  onClick={() =>
                    records.open({
                      module: "crm",
                      type:
                        savedRecord.entity === "custom_record"
                          ? "custom-record"
                          : savedRecord.entity,
                      id: savedRecord.id,
                    })
                  }
                >
                  Open record
                </button>
              )}
              <button
                className="quiet"
                aria-label="Dismiss save confirmation"
                onClick={() => setSavedRecord(null)}
              >
                Dismiss
              </button>
            </p>
          ) : statusMessage ? (
            <p role="status" className="notice">
              <span>{statusMessage}</span>
              <button
                type="button"
                className="quiet"
                aria-label="Dismiss status"
                onClick={() => setStatusMessage("")}
              >
                Dismiss
              </button>
            </p>
          ) : null}

          {layout === "board" && (
            <DealBoard
              actions={actions}
              pipeline={pipeline}
              filters={dealFilters({
                ...view,
                stageKey: undefined,
                stage: undefined,
              })}
              {...(records ? { records } : {})}
              revision={(records?.revision ?? 0) + boardRevision}
              Dialog={Dialog}
              selectedId={cursorId}
              onSelect={setCursorId}
              onChanged={page.refresh}
            />
          )}
          {layout === "forecast" && (
            <ForecastSummary
              actions={actions}
              revision={(records?.revision ?? 0) + boardRevision}
            />
          )}
          {layout === "pipeline" && (
            <PipelineSettings
              actions={actions}
              confirm={confirm}
              onPublished={() => {
                setPipelineRevision((n) => n + 1);
                setBoardRevision((n) => n + 1);
              }}
            />
          )}
          {layout === "list" && (
            <>
              {page.error && (
                <p role="alert" className="notice danger">
                  {page.error}
                </p>
              )}
              {!page.canRead && (
                <p className="notice">You do not have access to CRM records.</p>
              )}
              <div className="crm-list-grid">
              <FilterChipBar
                fields={filterFields}
                rules={filterRules}
                onChange={setFilterRules}
                conjunction={filterConjunction}
                onConjunctionChange={setFilterConjunction}
              />
              <div
                className="crm-workspace-table"
                aria-busy={page.loading}
              >
                {page.rows.length > 0 && (
                  <DataTable
                    data={page.rows}
                    columns={tableColumns}
                    getRowId={(row) => row.id}
                    selectable={canWrite}
                    selectedIds={selectedIds}
                    onSelectedIdsChange={setSelectedIds}
                    sorting={sorting}
                    onSortingChange={setSorting}
                    rowClassName={(row) =>
                      cursorId === row.id ? "crm-row-selected" : undefined
                    }
                    getRowProps={(row) => ({
                      "data-row-id": row.id,
                      "aria-selected": cursorId === row.id,
                    })}
                    loading={page.loading && page.rows.length === 0}
                    ariaLabel={pageTitle}
                    {...(canPublish && activeScopeId
                      ? {
                          onAddColumn: () => setAddAttrOpen(true),
                          addColumnLabel: "Add attribute",
                        }
                      : {})}
                  />
                )}
              </div>
              {page.loading && !page.rows.length && (
                <p role="status" className="module-status crm-page-status">
                  Loading {pageTitle.toLowerCase()}…
                </p>
              )}
              {!page.loading &&
                !page.error &&
                !page.rows.length &&
                page.canRead && (
                  <div className="crm-empty">
                    <div className="empty-state">
                      {entity === "company" ? (
                        <Buildings size={20} aria-hidden />
                      ) : entity === "contact" ? (
                        <AddressBook size={20} aria-hidden />
                      ) : entity === "deal" ? (
                        <Handshake size={20} aria-hidden />
                      ) : (
                        <Cube size={20} aria-hidden />
                      )}
                      <h2>
                        {filtered
                          ? "No records match these filters"
                          : `No ${pageTitle.toLowerCase()} yet`}
                      </h2>
                      <p>
                        {filtered
                          ? "Change the search or filters to see more records."
                          : isBuiltin
                            ? emptyHints[entity as Entity]
                            : "Create your first record or import a CSV."}
                      </p>
                      {/* One next step. A custom object with no attributes yet starts with its
                          fields; the table's own Add attribute needs a row. */}
                      {!filtered &&
                        (activeCustomObject &&
                        canPublish &&
                        objectAttrDefs.length === 0 ? (
                          <button
                            type="button"
                            className="primary"
                            onClick={() => setAddAttrOpen(true)}
                          >
                            Add attribute
                          </button>
                        ) : (
                          canWrite &&
                          (isBuiltin || activeCustomObject) && (
                            <button className="primary" onClick={() => open(null)}>
                              Create your first {singularLabel}
                            </button>
                          )
                        ))}
                    </div>
                    {!filtered && canWrite && isBuiltin && (
                      <AskAi
                        title="Ask your AI to add them"
                        description={`Describe the ${pageTitle.toLowerCase()}, or paste a list or an email. Your AI checks for duplicates and adds each one, and they appear here.`}
                        label="What should it add?"
                        placeholder="Describe them in your own words"
                        examples={recordExamples[entity as Entity]}
                        prompt={addRecordsPrompt.render}
                        copiedHint="Copied. Paste it into your AI client. New records appear here."
                      />
                    )}
                  </div>
                )}
              </div>

              <div className="view-footer crm-footer">
                <span>
                  {page.loading
                    ? page.rows.length > 0 && "Loading records…"
                    : page.error
                      ? "Records could not be loaded"
                      : `${page.rows.length}${page.cursor ? "+" : ""} ${page.rows.length === 1 ? "record" : "records"}${canWrite ? "" : " · Read-only access"}`}
                  {!page.loading && !page.error && (
                    <span className="keys-hint">
                      {" "}
                      · Press <kbd>?</kbd> for shortcuts
                    </span>
                  )}
                </span>
                {page.cursor && (
                  <button
                    className="quiet"
                    aria-disabled={page.loading}
                    onClick={() => void page.loadMore()}
                  >
                    Load more
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}

      {isBuiltin && (
        <Dialog
          aria-labelledby="crm-record-title"
          aria-busy={saving}
          ref={dialog}
          className="record-dialog"
          onCancel={(event) => {
            if (saving) event.preventDefault();
          }}
        >
          <form
            key={formRevision}
            onSubmit={(event) => {
              event.preventDefault();
              void save(event.currentTarget);
            }}
          >
            <h2 id="crm-record-title">
              {selected ? "Edit" : "New"} {entity}
            </h2>
            {!selected && (
              <AskAi
                compact
                title="Ask your AI to add it"
                label={`Describe the ${entity}`}
                placeholder={recordExamples[entity as Entity][0]}
                prompt={addRecordsPrompt.render}
                copiedHint="Copied. Paste it into your AI client. The record appears in the list."
              />
            )}
            <RecordFields
              actions={actions}
              entity={entity as Entity}
              record={selected}
              disabled={saving}
              customAttributes={objectAttrDefs}
              objects={schema.objects}
            />
            {duplicates && duplicates.length > 0 && (
              <div className="crm-duplicates" role="alert">
                <p>
                  <strong>Possible duplicate.</strong>{" "}
                  {entity === "company"
                    ? "A company with this domain exists:"
                    : "A contact with this email exists:"}
                </p>
                <ul>
                  {duplicates.map((match) => (
                    <li key={match.id}>
                      {records ? (
                        <button
                          type="button"
                          className="crm-related-link"
                          onClick={() =>
                            records.open({
                              module: "crm",
                              type: entity,
                              id: match.id,
                            })
                          }
                        >
                          {match.name}
                        </button>
                      ) : (
                        match.name
                      )}
                    </li>
                  ))}
                </ul>
                <button
                  type="button"
                  disabled={saving}
                  onClick={(event) => {
                    const form = (event.currentTarget as HTMLElement).closest(
                      "form",
                    );
                    if (form) void save(form, true);
                  }}
                >
                  Create anyway
                </button>
              </div>
            )}
            <div className="dialog-actions">
              <button
                className="quiet"
                type="button"
                disabled={saving}
                onClick={() => dialog.current?.close()}
              >
                Cancel
              </button>
              <button className="primary" disabled={saving}>
                {saving
                  ? "Saving…"
                  : `${selected ? "Save" : "Create"} ${entity}`}
              </button>
              {formError && (
                <p role="alert" className="form-error">
                  {formError}
                </p>
              )}
            </div>
          </form>
        </Dialog>
      )}

      <Dialog
        ref={help}
        aria-labelledby="crm-help-title"
        className="record-dialog"
      >
        <h2 id="crm-help-title">Keyboard shortcuts</h2>
        <dl className="crm-shortcuts">
          {shortcuts.map(([keys, label]) => (
            <div key={keys}>
              <dt>
                {keys!.split(" / ").map((key, i) => (
                  <span key={key}>
                    {i > 0 && " / "}
                    <kbd>{key}</kbd>
                  </span>
                ))}
              </dt>
              <dd>{label}</dd>
            </div>
          ))}
        </dl>
        <p className="record-caption">
          Shortcuts pause while you type in a field.
        </p>
        <div className="dialog-actions">
          <button className="primary" onClick={() => help.current?.close()}>
            Done
          </button>
        </div>
      </Dialog>

      <NewObjectDialog
        open={newObjectOpen}
        onClose={() => setNewObjectOpen(false)}
        actions={actions}
        Dialog={Dialog}
        onCreated={(created) => {
          setSchemaRevision((n) => n + 1);
          update({
            entity: "custom_record",
            objectSlug: created.slug,
            listId: undefined,
          });
        }}
      />

      <NewListDialog
        open={newListOpen}
        onClose={() => setNewListOpen(false)}
        actions={actions}
        objects={schema.objects}
        Dialog={Dialog}
        onCreated={(created) => {
          setSchemaRevision((n) => n + 1);
          update({
            entity: "list",
            listId: created.id,
            objectSlug: undefined,
          });
        }}
      />

      {activeScopeId && (
        <AddAttributeDialog
          open={addAttrOpen}
          onClose={() => setAddAttrOpen(false)}
          actions={actions}
          scopeKind="object"
          scopeId={activeScopeId}
          objects={schema.objects}
          Dialog={Dialog}
          onCreated={() => {
            setSchemaRevision((n) => n + 1);
            page.refresh();
          }}
        />
      )}

      {isCustomObject && activeCustomObject && (
        <CustomRecordDialog
          open={customRecordDialogOpen}
          onClose={() => setCustomRecordDialogOpen(false)}
          actions={actions}
          object={activeCustomObject}
          record={selectedCustomRecord}
          attributes={objectAttrDefs}
          members={members}
          objects={schema.objects}
          Dialog={Dialog}
          onSaved={(saved) => {
            setSavedRecord({
              entity: "custom_record",
              id: saved.id,
              label: saved.title,
            });
            page.refresh();
          }}
        />
      )}

      {(isBuiltin || activeCustomObject) && (
        <ImportCsvDialog
          open={importCsvOpen}
          onClose={() => setImportCsvOpen(false)}
          actions={actions}
          targetKind={
            entity as "company" | "contact" | "deal" | "custom_record"
          }
          {...(isCustomObject && activeCustomObject
            ? { objectId: activeCustomObject.id }
            : {})}
          attributes={objectAttrDefs}
          Dialog={Dialog}
          onImported={() => {
            page.refresh();
            setBoardRevision((n) => n + 1);
          }}
        />
      )}

      {!isListView && (
        <>
          <BulkEditDialog
            open={bulkEditOpen}
            onClose={() => setBulkEditOpen(false)}
            actions={actions}
            targetKind={
              entity as "company" | "contact" | "deal" | "custom_record"
            }
            ids={selectedRowIds}
            attributes={objectAttrDefs}
            members={members}
            objects={schema.objects}
            Dialog={Dialog}
            onSaved={(count) => {
              setSavedRecord(null);
              setStatusMessage(`Updated ${recordCount(count)}.`);
              setSelectedIds({});
              page.refresh();
            }}
          />
          <AddToListDialog
            open={addToListOpen}
            onClose={() => setAddToListOpen(false)}
            actions={actions}
            targetKind={
              entity as "company" | "contact" | "deal" | "custom_record"
            }
            {...(isCustomObject && activeCustomObject
              ? { targetObjectId: activeCustomObject.id }
              : {})}
            ids={selectedRowIds}
            lists={activeLists}
            Dialog={Dialog}
            onAdded={(listName, count) => {
              setSavedRecord(null);
              setStatusMessage(`Added ${count} records to ${listName}.`);
              setSelectedIds({});
            }}
          />
          <EnrichConfirmDialog
            open={Boolean(enrichTargets)}
            onClose={() => setEnrichTargets(null)}
            actions={actions}
            targets={enrichTargets ?? []}
            Dialog={Dialog}
            onEnriched={({ queued, skipped, failed }) => {
              setSavedRecord(null);
              const parts = [`Queued enrichment for ${recordCount(queued)}`];
              if (skipped > 0) parts.push(`${skipped} skipped`);
              if (failed > 0) parts.push(`${failed} failed`);
              setStatusMessage(`${parts.join(", ")}.`);
              setSelectedIds({});
            }}
          />
        </>
      )}
    </section>
  );
}

function InlineTextCellEditor({
  label,
  initialValue,
  type = "text",
  placeholder,
  onSave,
  onCancel,
}: {
  label: string;
  initialValue: string;
  type?: "text" | "email";
  placeholder?: string;
  onSave: (next: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initialValue);
  const [saving, setSaving] = useState(false);

  return (
    <form
      className="crm-cell-editor"
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        void onSave(val).finally(() => setSaving(false));
      }}
    >
      <label>
        {label}
        <input
          type={type}
          value={val}
          placeholder={placeholder}
          disabled={saving}
          onChange={(e) => setVal(e.target.value)}
          autoFocus
        />
      </label>
      <div className="crm-cell-editor-actions">
        <button type="button" className="quiet" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

function CustomAttrCellEditor({
  def,
  initialValue,
  members,
  objects,
  actions,
  onSave,
  onCancel,
}: {
  def: CrmAttributeDef;
  initialValue: unknown;
  members: readonly { id: string; name: string }[];
  objects: readonly CrmObjectItem[];
  actions: ActionClient;
  onSave: (next: unknown) => Promise<void>;
  onCancel: () => void;
}) {
  const [val, setVal] = useState<unknown>(initialValue ?? null);
  const [saving, setSaving] = useState(false);

  return (
    <form
      className="crm-cell-editor"
      onSubmit={(e) => {
        e.preventDefault();
        setSaving(true);
        void onSave(val).finally(() => setSaving(false));
      }}
    >
      <label>
        {def.label}
        <CustomAttributeEditor
          def={def}
          value={val}
          onChange={setVal}
          members={members}
          objects={objects}
          actions={actions}
          disabled={saving}
          idPrefix="table-cell"
        />
      </label>
      <div className="crm-cell-editor-actions">
        <button type="button" className="quiet" disabled={saving} onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={saving}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}

function CurrencyFilter({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange(value: string | undefined): void;
}) {
  const [text, setText] = useState(value ?? "");
  return (
    <label>
      Currency
      <input
        value={text}
        maxLength={3}
        placeholder="USD"
        onChange={(e) => {
          const next = e.target.value.toUpperCase();
          setText(next);
          if (/^[A-Z]{3}$/.test(next)) onChange(next);
          else if (!next) onChange(undefined);
        }}
      />
    </label>
  );
}

/** Amounts in the currency's own fraction digits, converted to integer minor units. */
function MoneyFilter({
  label,
  currency,
  value,
  onChange,
}: {
  label: string;
  currency: string | undefined;
  value: number | undefined;
  onChange(value: number | undefined): void;
}) {
  const digits = currency ? fractionDigits(currency) : 2;
  const [text, setText] = useState(
    value === undefined
      ? ""
      : formatMinor(value, currency ?? "USD")
          .replace(/^[^\d]+/, "")
          .replace(/,/g, ""),
  );
  return (
    <label>
      {label}
      <input
        inputMode="decimal"
        disabled={!currency}
        value={text}
        placeholder={digits === 0 ? "0" : `0.${"0".repeat(digits)}`}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          if (!next.trim()) return onChange(undefined);
          if (/^\d+(\.\d+)?$/.test(next.trim())) {
            const [whole, frac = ""] = next.trim().split(".");
            if (frac.length <= digits)
              onChange(
                Number(whole) * 10 ** digits +
                  Number(frac.padEnd(digits, "0")),
              );
          }
        }}
      />
    </label>
  );
}
