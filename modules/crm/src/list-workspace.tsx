import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  CrmAttributeDefinition,
  CrmFilterGroup,
  CrmList,
  CrmListEntry,
  CrmListEntryPage,
  CrmListView,
  CrmSortSpec,
} from "@owneverything/contracts";
import { errorText, type ActionClient, type ModulePageProps } from "@owneverything/core/web";
import {
  Combobox,
  createIdempotencyKey,
  DataTable,
  FilterChipBar,
  Popover,
  type DataTableColumn,
  type FilterField,
  type FilterRule,
} from "@owneverything/ui";

type SortingState = Array<{ id: string; desc: boolean }>;
import { Kanban } from "@phosphor-icons/react/Kanban";
import { List as ListIcon } from "@phosphor-icons/react/List";
import { Plus } from "@phosphor-icons/react/Plus";
import { Trash } from "@phosphor-icons/react/Trash";
import {
  attributeToFilterField,
  formatCustomAttributeValue,
  LIVE_INVALIDATION_EVENT,
  type CrmAttributeDef,
  type CrmListEntryItem,
  type CrmListItem,
  type CrmListViewItem,
  type CrmObjectItem,
  recordCount,
} from "./web-data.ts";
import {
  AddAttributeDialog,
  CustomAttributeEditor,
} from "./custom-object-dialogs.tsx";
import { exportCsvFile } from "./csv-dialogs.tsx";
import {
  EnrichConfirmDialog,
  type EnrichTargetItem,
} from "./enrichment-dialog.tsx";

export function ListWorkspace({
  actions,
  listId,
  records,
  Dialog = "dialog",
  members,
  objects,
  onSchemaChanged,
  onDeleted,
  confirm,
}: {
  actions: ActionClient;
  listId: string;
  records?: ModulePageProps["records"];
  Dialog?: ModulePageProps["Dialog"];
  confirm?: ModulePageProps["confirm"];
  members: readonly { id: string; name: string }[];
  objects: readonly CrmObjectItem[];
  onSchemaChanged: () => void;
  onDeleted: () => void;
}) {
  const [list, setList] = useState<CrmListItem | null>(null);
  const [attrs, setAttrs] = useState<CrmAttributeDef[]>([]);
  const [entries, setEntries] = useState<CrmListEntryItem[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [views, setViews] = useState<CrmListViewItem[]>([]);
  const [activeViewId, setActiveViewId] = useState<string>("");
  const [layout, setLayout] = useState<"table" | "kanban">("table");
  const [rules, setRules] = useState<FilterRule[]>([]);
  const [conjunction, setConjunction] = useState<"and" | "or">("and");
  const [sorting, setSorting] = useState<SortingState>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const [addAttrOpen, setAddAttrOpen] = useState(false);
  const [candidateOptions, setCandidateOptions] = useState<
    { value: string; label: string }[]
  >([]);
  const [viewNameInput, setViewNameInput] = useState("");
  const [viewScope, setViewScope] = useState<"personal" | "shared">("personal");
  const [selectedIds, setSelectedIds] = useState<Record<string, boolean>>({});
  const [enrichDialogState, setEnrichDialogState] = useState<{
    targets: EnrichTargetItem[];
    hasMoreEntries: boolean;
  } | null>(null);

  const canWrite = actions.permissions.includes("customer:write");
  const canConfigure = actions.permissions.includes("configuration:publish");
  const canEnrichList =
    canWrite &&
    (list?.targetKind === "company" || list?.targetKind === "contact");

  const selectedRowIds = useMemo(
    () => Object.keys(selectedIds).filter((id) => selectedIds[id]),
    [selectedIds],
  );

  useEffect(() => {
    setSelectedIds({});
  }, [listId]);

  const filterPayload: z.infer<typeof CrmFilterGroup> | undefined = useMemo(() => {
    const valid = rules.filter(
      (r) =>
        r.operator === "is_empty" ||
        r.operator === "is_not_empty" ||
        (r.value !== undefined &&
          r.value !== null &&
          r.value !== "" &&
          (!Array.isArray(r.value) || r.value.length > 0)),
    );
    if (!valid.length) return undefined;
    return {
      conjunction,
      rules: valid.map((r) => ({
        id: r.id,
        field: r.field,
        operator: r.operator,
        value: Array.isArray(r.value)
          ? ([...r.value] as string[])
          : ((r.value ?? null) as string | number | boolean | null),
      })),
    };
  }, [rules, conjunction]);

  const sortPayload: z.infer<typeof CrmSortSpec> | undefined = useMemo(() => {
    const first = sorting[0];
    if (!first) return undefined;
    return { field: first.id, direction: first.desc ? "desc" : "asc" };
  }, [sorting]);

  const loadMeta = useCallback(async () => {
    const [loadedList, loadedAttrs, loadedViews] = await Promise.all([
      actions
        .execute("crm.list.get", { id: listId })
        .then((v) => CrmList.parse(v)),
      actions
        .execute("crm.attribute.list", {
          scopeKind: "list",
          scopeId: listId,
          includeArchived: false,
        })
        .then((v) => z.array(CrmAttributeDefinition).parse(v)),
      actions
        .execute("crm.listView.list", { listId })
        .then((v) => z.array(CrmListView).parse(v))
        .catch(() => [] as CrmListViewItem[]),
    ]);
    setList(loadedList);
    setAttrs(loadedAttrs);
    setViews(loadedViews);
    return loadedList;
  }, [actions, listId]);

  const loadEntries = useCallback(
    async (offset = 0) => {
      const page = CrmListEntryPage.parse(
        await actions.execute("crm.listEntry.list", {
          listId,
          ...(filterPayload ? { filter: filterPayload } : {}),
          ...(sortPayload ? { sort: sortPayload } : {}),
          limit: 50,
          offset,
        }),
      );
      setEntries((prev) =>
        offset > 0
          ? [
              ...prev,
              ...page.rows.filter((r) => !prev.some((p) => p.id === r.id)),
            ]
          : page.rows,
      );
      setNextOffset(page.nextOffset);
    },
    [actions, listId, filterPayload, sortPayload],
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void loadMeta()
      .then((loadedList) => {
        if (cancelled) return;
        // Load candidate target records for "+ Add entry" Combobox.
        const kind = loadedList.targetKind;
        if (kind === "company" && actions.permissions.includes("customer:read")) {
          return actions
            .execute("crm.company.search", { query: "", limit: 50 })
            .then((v) => {
              const p = z
                .object({ rows: z.array(z.object({ id: z.string(), name: z.string() })) })
                .parse(v);
              if (!cancelled)
                setCandidateOptions(
                  p.rows.map((r) => ({ value: r.id, label: r.name })),
                );
            });
        }
        if (kind === "contact" && actions.permissions.includes("person:read")) {
          return actions
            .execute("crm.contact.search", { query: "", limit: 50 })
            .then((v) => {
              const p = z
                .object({
                  rows: z.array(z.object({ id: z.string(), displayName: z.string() })),
                })
                .parse(v);
              if (!cancelled)
                setCandidateOptions(
                  p.rows.map((r) => ({ value: r.id, label: r.displayName })),
                );
            });
        }
        if (kind === "deal" && actions.permissions.includes("deal:read")) {
          return actions
            .execute("crm.deal.search", { query: "", limit: 50 })
            .then((v) => {
              const p = z
                .object({ rows: z.array(z.object({ id: z.string(), name: z.string() })) })
                .parse(v);
              if (!cancelled)
                setCandidateOptions(
                  p.rows.map((r) => ({ value: r.id, label: r.name })),
                );
            });
        }
        if (
          kind === "custom_record" &&
          loadedList.targetObjectId &&
          actions.permissions.includes("customer:read")
        ) {
          return actions
            .execute("crm.record.list", {
              objectId: loadedList.targetObjectId,
              limit: 50,
            })
            .then((v) => {
              const p = z
                .object({ rows: z.array(z.object({ id: z.string(), title: z.string() })) })
                .parse(v);
              if (!cancelled)
                setCandidateOptions(
                  p.rows.map((r) => ({ value: r.id, label: r.title })),
                );
            });
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, listId, revision, loadMeta]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    void loadEntries(0)
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadEntries, revision, records?.revision]);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "crm") setRevision((v) => v + 1);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  const stageAttr = useMemo(
    () => attrs.find((a) => a.key === "stage"),
    [attrs],
  );
  const stageOptions = useMemo(
    () =>
      stageAttr?.config.options ?? [
        { id: "lead", label: "Lead" },
        { id: "in_review", label: "In review" },
        { id: "qualified", label: "Qualified" },
        { id: "done", label: "Done" },
      ],
    [stageAttr],
  );

  const filterFields: FilterField[] = useMemo(
    () => [
      { key: "targetTitle", label: "Record", type: "text" },
      {
        key: "stageOptionId",
        label: "Stage",
        type: "select",
        options: stageOptions.map((o) => ({ value: o.id, label: o.label })),
      },
      ...attrs
        .filter((a) => a.key !== "stage")
        .map((a) => attributeToFilterField(a, members)),
    ],
    [attrs, members, stageOptions],
  );

  async function addEntry(targetId: string) {
    if (!list || !canWrite) return;
    setError("");
    setNotice("");
    try {
      await actions.execute(
        "crm.listEntry.add",
        {
          listId: list.id,
          targetKind: list.targetKind,
          targetId,
          stageOptionId: stageOptions[0]?.id,
        },
        createIdempotencyKey(),
      );
      setNotice("Added entry to list.");
      setRevision((v) => v + 1);
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function updateEntry(
    entry: CrmListEntryItem,
    patch: {
      stageOptionId?: string | null;
      attributes?: Record<string, unknown>;
    },
  ) {
    if (!canWrite) return;
    setError("");
    setNotice("");
    try {
      const updated = CrmListEntry.parse(
        await actions.execute(
          "crm.listEntry.update",
          {
            id: entry.id,
            expectedVersion: entry.version,
            ...patch,
          },
          createIdempotencyKey(),
        ),
      );
      setEntries((prev) =>
        prev.map((row) => (row.id === updated.id ? updated : row)),
      );
    } catch (cause) {
      setError(errorText(cause));
      setRevision((v) => v + 1);
    }
  }

  async function removeEntry(entry: CrmListEntryItem) {
    if (!canWrite) return;
    setError("");
    try {
      await actions.execute(
        "crm.listEntry.remove",
        { id: entry.id, expectedVersion: entry.version },
        createIdempotencyKey(),
      );
      setEntries((prev) => prev.filter((row) => row.id !== entry.id));
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  async function saveCurrentView() {
    if (!viewNameInput.trim() || !list) return;
    setError("");
    try {
      const created = CrmListView.parse(
        await actions.execute(
          "crm.listView.create",
          {
            listId: list.id,
            name: viewNameInput.trim(),
            scope: viewScope,
            layout,
            config: {
              ...(filterPayload ? { filter: filterPayload } : {}),
              ...(sortPayload ? { sort: sortPayload } : {}),
            },
          },
          createIdempotencyKey(),
        ),
      );
      setViews((prev) => [...prev, created]);
      setActiveViewId(created.id);
      setViewNameInput("");
      setNotice(`Saved view "${created.name}".`);
    } catch (cause) {
      setError(errorText(cause));
    }
  }

  function applySavedView(view: CrmListViewItem | null) {
    if (!view) {
      setActiveViewId("");
      setRules([]);
      setSorting([]);
      return;
    }
    setActiveViewId(view.id);
    setLayout(view.layout);
    setConjunction(view.config.filter?.conjunction ?? "and");
    setRules(
      (view.config.filter?.rules ?? []).map((r) => ({
        id: r.id,
        field: r.field,
        operator: r.operator,
        value: r.value ?? null,
      })),
    );
    setSorting(
      view.config.sort
        ? [{ id: view.config.sort.field, desc: view.config.sort.direction === "desc" }]
        : [],
    );
  }

  // The host's `records` changes when a record opens or closes. Cells read it
  // here so the columns, and the link focus returns to, stay mounted.
  const recordsRef = useRef(records);
  recordsRef.current = records;

  const columns = useMemo<DataTableColumn<CrmListEntryItem>[]>(() => {
    const cols: DataTableColumn<CrmListEntryItem>[] = [
      {
        id: "targetTitle",
        header: "Record",
        sortable: true,
        enableHiding: false,
        accessorFn: (row) => row.targetTitle,
        cell: ({ row }) => (
          <div className="crm-record-title-text">
            {recordsRef.current ? (
              <button
                type="button"
                className="record-link crm-record-link"
                onClick={(e) => {
                  e.stopPropagation();
                  recordsRef.current?.open({
                    module: "crm",
                    type:
                      row.targetKind === "custom_record"
                        ? "custom-record"
                        : row.targetKind,
                    id: row.targetId,
                  });
                }}
              >
                {row.targetTitle}
              </button>
            ) : (
              <strong>{row.targetTitle}</strong>
            )}
            {row.targetSubtitle && (
              <small className="crm-row-sub">{row.targetSubtitle}</small>
            )}
          </div>
        ),
      },
      {
        id: "stageOptionId",
        header: "Stage",
        sortable: true,
        accessorFn: (row) => row.stageOptionId,
        cell: ({ row }) => {
          const currentLabel =
            stageOptions.find((s) => s.id === row.stageOptionId)?.label ??
            row.stageOptionId ??
            "Unstaged";
          if (!canWrite) return <span className="crm-stage">{currentLabel}</span>;
          return (
            <select
              className="quiet"
              aria-label={`Stage for ${row.targetTitle}`}
              value={row.stageOptionId ?? ""}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) =>
                void updateEntry(row, {
                  stageOptionId: e.target.value || null,
                })
              }
            >
              <option value="">Unstaged</option>
              {stageOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          );
        },
      },
    ];

    for (const def of attrs) {
      if (def.key === "stage") continue;
      cols.push({
        id: `attr:${def.key}`,
        header: def.label,
        sortable: true,
        accessorFn: (row) => row.attributes[def.key],
        ...(def.type === "number" || def.type === "currency"
          ? { align: "right" as const, aggregation: "sum" as const }
          : {}),
        cell: ({ row, value }) => {
          const formatted = formatCustomAttributeValue(def, value, members);
          if (!canWrite) return <span>{formatted}</span>;
          return (
            <Popover
              ariaLabel={`Edit ${def.label}`}
              trigger={
                <button
                  type="button"
                  className="crm-cell-btn"
                  aria-label={`Edit ${def.label}: ${value == null ? "empty" : formatted}`}
                >
                  <span className={value == null ? "crm-cell-placeholder" : undefined}>
                    {formatted}
                  </span>
                </button>
              }
            >
              {({ close }) => (
                <ListCellEditor
                  def={def}
                  initialValue={value}
                  members={members}
                  objects={objects}
                  actions={actions}
                  onSave={async (next) => {
                    await updateEntry(row, {
                      attributes: { [def.key]: next },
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

    if (canWrite) {
      cols.push({
        id: "__actions__",
        header: () => <span className="sr-only">Remove</span>,
        enableHiding: false,
        width: 90,
        cell: ({ row }) => (
          <button
            type="button"
            className="quiet danger"
            aria-label={`Remove ${row.targetTitle}`}
            onClick={(e) => {
              e.stopPropagation();
              void removeEntry(row);
            }}
          >
            <Trash size={14} />
          </button>
        ),
      });
    }
    return cols;
  }, [attrs, canWrite, members, objects, stageOptions, actions]);

  const unaddedCandidates = useMemo(() => {
    const present = new Set(entries.map((e) => e.targetId));
    return candidateOptions.filter((opt) => !present.has(opt.value));
  }, [candidateOptions, entries]);

  return (
    <section className="crm-list-workspace" aria-labelledby="crm-title">
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="crm-title">{list?.name ?? "List"}</h1>
          {!error && (!loading || entries.length > 0) && (
            <span className="count">
              {entries.length}
              {nextOffset !== null ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet crm-refresh"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => loading || setRevision((v) => v + 1)}
          >
            Refresh
          </button>
          {canEnrichList && entries.length > 0 && (
            <button
              type="button"
              className="quiet"
              onClick={() =>
                setEnrichDialogState({
                  targets: entries.map((entry) => ({
                    targetKind: list!.targetKind as "company" | "contact",
                    targetId: entry.targetId,
                    title: entry.targetTitle,
                  })),
                  hasMoreEntries: nextOffset !== null,
                })
              }
            >
              Enrich list
            </button>
          )}
          <button
            type="button"
            className="quiet"
            onClick={() => {
              if (!list) return;
              void exportCsvFile(actions, {
                targetKind: list.targetKind,
                ...(list.targetObjectId
                  ? { objectId: list.targetObjectId }
                  : {}),
                listId: list.id,
                ...(filterPayload ? { filter: filterPayload } : {}),
                ...(sortPayload ? { sort: sortPayload } : {}),
              })
                .then((res) =>
                  setNotice(`Exported ${res.rowCount} rows to ${res.filename}.`),
                )
                .catch((cause) => setError(errorText(cause)));
            }}
          >
            Export CSV
          </button>
          {canConfigure && layout === "kanban" && (
            <button
              type="button"
              className="quiet"
              onClick={() => setAddAttrOpen(true)}
            >
              <Plus size={14} aria-hidden="true" /> Add attribute
            </button>
          )}
          {canWrite && list && (
            <button
              type="button"
              className="quiet danger"
              onClick={async () => {
                if (
                  !(await confirm?.({
                    title: "Archive this list?",
                    message: `${list.name} leaves the sidebar for everyone. The records in it are kept.`,
                    confirmLabel: "Archive list",
                    tone: "danger",
                  }))
                )
                  return;
                void actions
                  .execute(
                    "crm.list.delete",
                    { id: list.id, expectedVersion: list.version },
                    createIdempotencyKey(),
                  )
                  .then(() => onDeleted())
                  .catch((cause) => setError(errorText(cause)));
              }}
            >
              Archive list
            </button>
          )}
          {canWrite && (
            <Combobox
              ariaLabel="Add entry"
              options={unaddedCandidates}
              value={null}
              placeholder="Add entry…"
              searchPlaceholder="Search records to add…"
              emptyText="No matching records available."
              onChange={(next) => {
                if (typeof next === "string") void addEntry(next);
              }}
              renderTrigger={() => (
                <button type="button" className="primary">
                  <Plus size={14} weight="bold" /> Add entry
                </button>
              )}
            />
          )}
        </div>
      </header>
      {list?.description && (
        <p className="view-description truncate" title={list.description}>
          {list.description}
        </p>
      )}

      <div className="view-toolbar crm-toolbar">
        <div className="view-toolbar-group">
          <div className="segmented crm-layouts" role="group" aria-label="List layout">
            <button
              type="button"
              className={`crm-layout ${layout === "table" ? "active" : ""}`}
              aria-pressed={layout === "table"}
              onClick={() => setLayout("table")}
            >
              <ListIcon size={14} aria-hidden="true" /> Table
            </button>
            <button
              type="button"
              className={`crm-layout ${layout === "kanban" ? "active" : ""}`}
              aria-pressed={layout === "kanban"}
              onClick={() => setLayout("kanban")}
            >
              <Kanban size={14} aria-hidden="true" /> Kanban
            </button>
          </div>
          <div className="crm-list-views-tabs" role="group" aria-label="Saved views">
            <button
              type="button"
              className={!activeViewId ? "active" : ""}
              aria-pressed={!activeViewId}
              onClick={() => applySavedView(null)}
            >
              All entries
            </button>
            {views.map((v) => (
              <button
                key={v.id}
                type="button"
                className={activeViewId === v.id ? "active" : ""}
                aria-pressed={activeViewId === v.id}
                onClick={() => applySavedView(v)}
              >
                {v.name} ({v.scope})
              </button>
            ))}
          </div>
        </div>
        {canWrite && (
          <div className="crm-filters">
            <details className="crm-save-view">
              <summary>Save view</summary>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveCurrentView();
                  e.currentTarget.closest("details")?.removeAttribute("open");
                }}
              >
                <input
                  aria-label="List view name"
                  required
                  maxLength={80}
                  placeholder="View name"
                  value={viewNameInput}
                  onChange={(e) => setViewNameInput(e.target.value)}
                />
                <select
                  aria-label="List view scope"
                  value={viewScope}
                  onChange={(e) =>
                    setViewScope(e.target.value as "personal" | "shared")
                  }
                >
                  <option value="personal">Personal</option>
                  <option value="shared">Shared</option>
                </select>
                <button type="submit" className="primary">
                  Save
                </button>
              </form>
            </details>
          </div>
        )}
      </div>

      {canEnrichList && selectedRowIds.length > 0 && (
        <div
          className="work-queue-selection"
          role="region"
          aria-label="List bulk actions"
        >
          <strong className="numeric">{selectedRowIds.length} selected</strong>
          <button
            type="button"
            onClick={() => {
              const entryMap = new Map(entries.map((entry) => [entry.id, entry]));
              const targets: EnrichTargetItem[] = selectedRowIds
                .map((id) => entryMap.get(id))
                .filter((entry): entry is CrmListEntryItem => Boolean(entry))
                .map((entry) => ({
                  targetKind: list!.targetKind as "company" | "contact",
                  targetId: entry.targetId,
                  title: entry.targetTitle,
                }));
              setEnrichDialogState({ targets, hasMoreEntries: false });
            }}
          >
            Enrich selected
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

      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
        </p>
      )}

      <div className="crm-list-grid">
        <FilterChipBar
          fields={filterFields}
          rules={rules}
          onChange={setRules}
          conjunction={conjunction}
          onConjunctionChange={setConjunction}
        />
        {layout === "table" ? (
          <div className="crm-workspace-table">
            <DataTable
              data={entries}
              columns={columns}
              getRowId={(row) => row.id}
              selectable={canEnrichList}
              selectedIds={selectedIds}
              onSelectedIdsChange={setSelectedIds}
              sorting={sorting}
              onSortingChange={setSorting}
              loading={loading && entries.length === 0}
              ariaLabel={list?.name ?? "CRM list entries"}
              emptyMessage="No entries in this list yet. Add a record above."
              {...(canConfigure
                ? {
                    onAddColumn: () => setAddAttrOpen(true),
                    addColumnLabel: "Add attribute",
                  }
                : {})}
            />
          </div>
        ) : (
          <div className="board crm-kanban" role="list" aria-label="List stages">
            {stageOptions.map((stage) => {
              const colEntries = entries.filter(
                (e) => (e.stageOptionId ?? stageOptions[0]?.id) === stage.id,
              );
              return (
                <section
                  key={stage.id}
                  role="listitem"
                  className="board-column crm-kanban-col"
                  aria-label={`${stage.label} column`}
                >
                  <div className="column-heading crm-kanban-col-head">
                    <span>{stage.label}</span>
                    <span className="count">{colEntries.length}</span>
                  </div>
                  <div className="crm-kanban-cards">
                    {colEntries.map((entry) => (
                      <article key={entry.id} className="task-card crm-card crm-kanban-card">
                        <div className="crm-kanban-card-title">
                          <button
                            type="button"
                            onClick={() =>
                              records?.open({
                                module: "crm",
                                type:
                                  entry.targetKind === "custom_record"
                                    ? "custom-record"
                                    : entry.targetKind,
                                id: entry.targetId,
                              })
                            }
                          >
                            {entry.targetTitle}
                          </button>
                        </div>
                        {entry.targetSubtitle && (
                          <span className="crm-kanban-card-sub">
                            {entry.targetSubtitle}
                          </span>
                        )}
                        {canWrite && (
                          <select
                            className="crm-card-move crm-kanban-card-stage"
                            aria-label={`Move ${entry.targetTitle}`}
                            value={entry.stageOptionId ?? ""}
                            onChange={(e) =>
                              void updateEntry(entry, {
                                stageOptionId: e.target.value || null,
                              })
                            }
                          >
                            {stageOptions.map((opt) => (
                              <option key={opt.id} value={opt.id}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        )}
                      </article>
                    ))}
                    {colEntries.length === 0 && (
                      <p className="crm-column-empty">No entries</p>
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        )}
      </div>

      <div className="view-footer crm-footer">
        <span>
          {loading && entries.length === 0
            ? "Loading entries…"
            : `${entries.length}${nextOffset !== null ? "+" : ""} ${entries.length === 1 ? "entry" : "entries"}`}
        </span>
        {nextOffset !== null && (
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            onClick={() => loading || void loadEntries(nextOffset)}
          >
            Load more
          </button>
        )}
      </div>

      {list && (
        <AddAttributeDialog
          open={addAttrOpen}
          onClose={() => setAddAttrOpen(false)}
          actions={actions}
          scopeKind="list"
          scopeId={list.id}
          objects={objects}
          Dialog={Dialog}
          onCreated={() => {
            setRevision((v) => v + 1);
            onSchemaChanged();
          }}
        />
      )}

      <EnrichConfirmDialog
        open={Boolean(enrichDialogState)}
        onClose={() => setEnrichDialogState(null)}
        actions={actions}
        targets={enrichDialogState?.targets ?? []}
        hasMoreEntries={enrichDialogState?.hasMoreEntries}
        Dialog={Dialog}
        onEnriched={({ queued, skipped, failed }) => {
          const parts = [`Queued enrichment for ${recordCount(queued)}`];
          if (skipped > 0) parts.push(`${skipped} skipped`);
          if (failed > 0) parts.push(`${failed} failed`);
          setNotice(`${parts.join(", ")}.`);
          setSelectedIds({});
        }}
      />
    </section>
  );
}

function ListCellEditor({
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
          idPrefix="list-cell"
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
