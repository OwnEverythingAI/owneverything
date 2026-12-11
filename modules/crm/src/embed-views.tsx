import { useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { z } from "zod";
import {
  CrmAttributeDefinition,
  CrmList,
  CrmListEntryPage,
  RecordId,
} from "@owneverything/contracts";
import type {
  WebEmbedPickerProps,
  WebEmbedRenderProps,
} from "@owneverything/core/web";
import { formatMinor } from "./money.ts";
import { stageTone, usePipeline } from "./use-pipeline.ts";
import {
  LIVE_INVALIDATION_EVENT,
  readPermission,
  searchSchemas,
  titles,
  type CrmAttributeDef,
  type CrmListEntryItem,
  type CrmListItem,
  type Entity,
} from "./web-data.ts";
import "./crm.css";
import { Owen } from "@owneverything/ui";

export const CrmRecordsEmbedConfigSchema = z.object({
  entity: z.enum(["company", "contact", "deal"]).default("deal"),
  query: z.string().trim().max(100).optional(),
  stageKey: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export function validateCrmRecordsEmbedConfig(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const parsed = CrmRecordsEmbedConfigSchema.parse(raw);
  return {
    entity: parsed.entity,
    limit: parsed.limit,
    ...(parsed.query ? { query: parsed.query } : {}),
    ...(parsed.entity === "deal" && parsed.stageKey
      ? { stageKey: parsed.stageKey }
      : {}),
  };
}

export const CrmListEmbedConfigSchema = z.object({
  listId: RecordId,
  layout: z.enum(["table", "kanban"]).default("table"),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export function validateCrmListEmbedConfig(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const parsed = CrmListEmbedConfigSchema.parse(raw);
  return {
    listId: parsed.listId,
    layout: parsed.layout,
    limit: parsed.limit,
  };
}

export function CrmRecordsEmbed({
  config,
  actions,
  records,
  compact,
}: WebEmbedRenderProps) {
  const parsed = useMemo(() => {
    try {
      return {
        ok: true as const,
        value: CrmRecordsEmbedConfigSchema.parse(config),
      };
    } catch {
      return { ok: false as const };
    }
  }, [config]);

  const cfg = parsed.ok ? parsed.value : null;
  const entity: Entity = cfg?.entity ?? "deal";
  const canRead = actions.permissions.includes(readPermission[entity]);

  const [rows, setRows] = useState<Array<Record<string, unknown>>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);
  const { pipeline, label: stageLabel } = usePipeline(actions, liveRevision);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "crm") {
        setLiveRevision((v) => v + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  useEffect(() => {
    if (!cfg || !canRead) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    void actions
      .execute(`crm.${cfg.entity}.search`, {
        query: cfg.query ?? "",
        limit: cfg.limit,
        ...(cfg.entity === "deal" && cfg.stageKey
          ? { stageKey: cfg.stageKey }
          : {}),
      })
      .then((res) => {
        if (cancelled) return;
        const page = searchSchemas[cfg.entity].parse(res);
        setRows(page.rows as unknown as Array<Record<string, unknown>>);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(
            cause instanceof Error ? cause.message : "Unable to load CRM records.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, cfg, liveRevision, records?.revision]);

  if (!parsed.ok || !cfg) {
    return <p role="alert">Invalid embed configuration.</p>;
  }
  if (!canRead) {
    return (
      <p role="status">
        You do not have permission to view CRM {titles[entity].toLowerCase()}.
      </p>
    );
  }
  if (loading && rows.length === 0) {
    return <p role="status">Loading CRM {titles[entity].toLowerCase()}…</p>;
  }
  if (error) {
    return <p role="alert">{error}</p>;
  }
  if (rows.length === 0) {
    return (
      <p role="status">No matching {titles[entity].toLowerCase()} found.</p>
    );
  }

  const openRecord = (id: string) => {
    records?.open({ module: "crm", type: entity, id });
  };

  return (
    <div className={`table-scroll oe-embed-crm-table${compact ? " is-compact" : ""}`}>
      <table>
        <thead>
          <tr>
            <th>{entity === "company" ? "Company" : entity === "contact" ? "Contact" : "Deal"}</th>
            {entity === "company" && (
              <>
                <th>Domain</th>
                <th>Industry</th>
              </>
            )}
            {entity === "contact" && (
              <>
                <th>Email</th>
                <th>Company</th>
              </>
            )}
            {entity === "deal" && (
              <>
                <th>Company</th>
                <th>Stage</th>
                <th className="numeric">Value</th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const id = String(row["id"] ?? "");
            const title = String(
              entity === "contact"
                ? (row["displayName"] ?? "")
                : (row["name"] ?? ""),
            );
            const stageKey = String(row["stageKey"] ?? row["stage"] ?? "");
            return (
              <tr key={id}>
                <td>
                  <button
                    type="button"
                    className="record-link"
                    onClick={() => openRecord(id)}
                  >
                    {title}
                  </button>
                </td>
                {entity === "company" && (
                  <>
                    <td>{String(row["domain"] ?? "—")}</td>
                    <td>{String(row["industry"] ?? "—")}</td>
                  </>
                )}
                {entity === "contact" && (
                  <>
                    <td>{String(row["email"] ?? "—")}</td>
                    <td>{String(row["companyName"] ?? "—")}</td>
                  </>
                )}
                {entity === "deal" && (
                  <>
                    <td>{String(row["companyName"] ?? "—")}</td>
                    <td>
                      <span className={`crm-stage crm-tone-${stageTone(pipeline, stageKey)}`}>
                        {stageLabel(stageKey)}
                      </span>
                    </td>
                    <td className="numeric">
                      {formatMinor(
                        Number(row["valueMinor"] ?? 0),
                        String(row["currency"] ?? "USD"),
                      )}
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function CrmRecordsPicker({
  actions,
  initialConfig,
  onConfirm,
  onCancel,
}: WebEmbedPickerProps) {
  const initial = useMemo(() => {
    const parsed = CrmRecordsEmbedConfigSchema.safeParse(initialConfig ?? {});
    return parsed.success
      ? parsed.data
      : CrmRecordsEmbedConfigSchema.parse({});
  }, [initialConfig]);

  const availableEntities = useMemo(
    () =>
      (["deal", "company", "contact"] as const).filter((entity) =>
        actions.permissions.includes(readPermission[entity]),
      ),
    [actions.permissions],
  );

  const [entity, setEntity] = useState<Entity>(
    availableEntities.includes(initial.entity)
      ? initial.entity
      : (availableEntities[0] ?? "deal"),
  );
  const [stageKey, setStageKey] = useState(initial.stageKey ?? "");
  const [query, setQuery] = useState(initial.query ?? "");
  const [limit, setLimit] = useState(String(initial.limit));
  const { pipeline } = usePipeline(actions);

  function handleSubmit() {
    const numericLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const nextConfig: Record<string, unknown> = {
      entity,
      limit: numericLimit,
    };
    if (query.trim()) nextConfig["query"] = query.trim().slice(0, 100);
    if (entity === "deal" && stageKey) nextConfig["stageKey"] = stageKey;

    onConfirm(validateCrmRecordsEmbedConfig(nextConfig), `CRM ${titles[entity]}`);
  }

  function handleInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div className="oe-embed-picker-form">
      <label>
        Record type
        <select
          aria-label="Record type"
          value={entity}
          onChange={(e) => setEntity(e.target.value as Entity)}
        >
          {(availableEntities.length ? availableEntities : (["deal", "company", "contact"] as const)).map(
            (opt) => (
              <option key={opt} value={opt}>
                {titles[opt]}
              </option>
            ),
          )}
        </select>
      </label>
      {entity === "deal" && (
        <label>
          Pipeline stage
          <select
            aria-label="Pipeline stage"
            value={stageKey}
            onChange={(e) => setStageKey(e.target.value)}
          >
            <option value="">All stages</option>
            {pipeline.stages.map((st) => (
              <option key={st.key} value={st.key}>
                {st.label}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Search filter
        <input
          type="text"
          aria-label="Search query"
          maxLength={100}
          placeholder="Optional text filter…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleInputKeyDown}
        />
      </label>
      <label>
        Max items
        <input
          type="number"
          aria-label="Max items"
          min={1}
          max={50}
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
          onKeyDown={handleInputKeyDown}
        />
      </label>
      <div className="dialog-actions">
        <button type="button" className="quiet" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="primary" onClick={handleSubmit}>
          Save embed
        </button>
      </div>
    </div>
  );
}

export function CrmListEmbed({
  config,
  actions,
  records,
  compact,
}: WebEmbedRenderProps) {
  const parsed = useMemo(() => {
    try {
      return { ok: true as const, value: CrmListEmbedConfigSchema.parse(config) };
    } catch {
      return { ok: false as const };
    }
  }, [config]);

  const cfg = parsed.ok ? parsed.value : null;
  const canRead = actions.permissions.includes("customer:read");

  const [list, setList] = useState<CrmListItem | null>(null);
  const [entries, setEntries] = useState<CrmListEntryItem[]>([]);
  const [attrs, setAttrs] = useState<CrmAttributeDef[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [liveRevision, setLiveRevision] = useState(0);

  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<{ module?: string }>).detail;
      if (detail?.module === "crm") {
        setLiveRevision((v) => v + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  useEffect(() => {
    if (!cfg || !canRead) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    void Promise.all([
      actions.execute("crm.list.get", { id: cfg.listId }).then((v) => CrmList.parse(v)),
      actions
        .execute("crm.listEntry.list", { listId: cfg.listId, limit: cfg.limit })
        .then((v) => CrmListEntryPage.parse(v)),
      actions
        .execute("crm.attribute.list", {
          scopeKind: "list",
          scopeId: cfg.listId,
          includeArchived: false,
        })
        .then((v) => z.array(CrmAttributeDefinition).parse(v))
        .catch(() => [] as CrmAttributeDef[]),
    ])
      .then(([loadedList, page, loadedAttrs]) => {
        if (cancelled) return;
        setList(loadedList);
        setEntries(page.rows);
        setAttrs(loadedAttrs);
      })
      .catch((cause) => {
        if (!cancelled) {
          setError(
            cause instanceof Error ? cause.message : "Unable to load CRM list.",
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canRead, cfg, liveRevision, records?.revision]);

  const stageOptions = useMemo(() => {
    const stageAttr = attrs.find((a) => a.key === "stage");
    return (
      stageAttr?.config.options ?? [
        { id: "lead", label: "Lead" },
        { id: "in_review", label: "In review" },
        { id: "qualified", label: "Qualified" },
        { id: "done", label: "Done" },
      ]
    );
  }, [attrs]);

  if (!parsed.ok || !cfg) {
    return <p role="alert">Invalid embed configuration.</p>;
  }
  if (!canRead) {
    return (
      <p role="status">You do not have permission to view this CRM list.</p>
    );
  }
  if (loading && !list) {
    return <p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM list…</p>;
  }
  if (error) {
    return <p role="alert">{error}</p>;
  }
  if (!list) {
    return <p role="status">CRM list unavailable.</p>;
  }

  const openEntry = (entry: CrmListEntryItem) => {
    records?.open({
      module: "crm",
      type:
        entry.targetKind === "custom_record"
          ? "custom-record"
          : entry.targetKind,
      id: entry.targetId,
    });
  };

  if (entries.length === 0) {
    return <p role="status">No entries in {list.name} yet.</p>;
  }

  const stageName = (stageOptionId: string | null) =>
    stageOptions.find((o) => o.id === stageOptionId)?.label ??
    stageOptionId ??
    "—";

  if (cfg.layout === "kanban") {
    return (
      <div
        className={`crm-kanban oe-embed-crm-kanban${compact ? " is-compact" : ""}`}
        role="list"
        aria-label={`${list.name} stages`}
      >
        {stageOptions.map((stage) => {
          const colEntries = entries.filter(
            (e) => (e.stageOptionId ?? stageOptions[0]?.id) === stage.id,
          );
          return (
            <section
              key={stage.id}
              role="listitem"
              className="crm-kanban-col"
              aria-label={`${stage.label} column`}
            >
              <div className="crm-kanban-col-head">
                <span>{stage.label}</span>
                <span className="count">{colEntries.length}</span>
              </div>
              <div className="crm-kanban-cards">
                {colEntries.map((entry) => (
                  <article key={entry.id} className="crm-kanban-card">
                    <div className="crm-kanban-card-title">
                      <button type="button" onClick={() => openEntry(entry)}>
                        {entry.targetTitle}
                      </button>
                    </div>
                    {entry.targetSubtitle && (
                      <span className="crm-kanban-card-sub">
                        {entry.targetSubtitle}
                      </span>
                    )}
                  </article>
                ))}
                {colEntries.length === 0 && (
                  <p className="empty-message">Empty</p>
                )}
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  return (
    <div className={`table-scroll oe-embed-crm-table${compact ? " is-compact" : ""}`}>
      <table>
        <thead>
          <tr>
            <th>Record</th>
            <th>Details</th>
            <th>Stage</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id}>
              <td>
                <button
                  type="button"
                  className="record-link"
                  onClick={() => openEntry(entry)}
                >
                  {entry.targetTitle}
                </button>
              </td>
              <td>{entry.targetSubtitle ?? "—"}</td>
              <td>{stageName(entry.stageOptionId)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function CrmListPicker({
  actions,
  initialConfig,
  onConfirm,
  onCancel,
}: WebEmbedPickerProps) {
  const initial = useMemo(() => {
    const parsed = CrmListEmbedConfigSchema.safeParse(initialConfig ?? {});
    return parsed.success ? parsed.data : null;
  }, [initialConfig]);

  const [lists, setLists] = useState<CrmListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [listId, setListId] = useState(initial?.listId ?? "");
  const [layout, setLayout] = useState<"table" | "kanban">(
    initial?.layout ?? "table",
  );
  const [limit, setLimit] = useState(String(initial?.limit ?? 20));

  useEffect(() => {
    if (!actions.permissions.includes("customer:read")) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    void actions
      .execute("crm.list.list", { includeArchived: false })
      .then((res) => {
        if (cancelled) return;
        const parsed = z.array(CrmList).parse(res);
        setLists(parsed);
        setListId((prev) =>
          parsed.some((item) => item.id === prev) ? prev : (parsed[0]?.id ?? ""),
        );
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);

  if (loading) {
    return <p role="status"><Owen state="spin" className="oe-owen-inline" />Loading CRM lists…</p>;
  }
  if (lists.length === 0) {
    return (
      <div className="oe-embed-picker-empty">
        <p role="status">No CRM lists found. Create a list in CRM first.</p>
        <div className="dialog-actions">
          <button type="button" className="quiet" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  function handleSubmit() {
    if (!listId) return;
    const numericLimit = Math.min(50, Math.max(1, Number(limit) || 20));
    const chosen = lists.find((item) => item.id === listId);
    onConfirm(
      validateCrmListEmbedConfig({ listId, layout, limit: numericLimit }),
      chosen?.name ?? "CRM list",
    );
  }

  function handleInputKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSubmit();
    }
  }

  return (
    <div className="oe-embed-picker-form">
      <label>
        CRM list
        <select
          aria-label="CRM list"
          value={listId}
          onChange={(e) => setListId(e.target.value)}
        >
          {lists.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        Layout
        <select
          aria-label="Layout"
          value={layout}
          onChange={(e) =>
            setLayout(e.target.value === "kanban" ? "kanban" : "table")
          }
        >
          <option value="table">Table</option>
          <option value="kanban">Kanban</option>
        </select>
      </label>
      <label>
        Max items
        <input
          type="number"
          aria-label="Max items"
          min={1}
          max={50}
          value={limit}
          onChange={(e) => setLimit(e.target.value)}
          onKeyDown={handleInputKeyDown}
        />
      </label>
      <div className="dialog-actions">
        <button type="button" className="quiet" onClick={onCancel}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={!listId}
          onClick={handleSubmit}
        >
          Save embed
        </button>
      </div>
    </div>
  );
}
