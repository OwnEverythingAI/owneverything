import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  DealSearchPage,
  DealStageSummary,
  type DealListFilters,
} from "@owneverything/contracts";
import {
  errorText,
  formatDay,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { formatMinor, formatMinorCompact } from "./money.ts";
import {
  familyOf,
  stageTone,
  type Pipeline,
  type PipelineStage,
} from "./use-pipeline.ts";

type Row = z.infer<typeof DealSearchPage>["rows"][number];
type Column = { rows: Row[]; cursor: string | null; loading: boolean };
type Totals = z.infer<typeof DealStageSummary>["totals"];
const pageSize = 25;

export function filterInput(filters: Partial<DealListFilters>) {
  return Object.fromEntries(
    Object.entries(filters).filter(([, value]) => value !== undefined && value !== ""),
  );
}

/** Pipeline board: one server query per stage, server totals per currency. */
export function DealBoard({
  actions,
  pipeline,
  filters,
  records,
  revision,
  Dialog = "dialog",
  selectedId,
  onSelect,
  onChanged,
}: {
  actions: ActionClient;
  pipeline: Pipeline;
  filters: Partial<DealListFilters>;
  records?: ModulePageProps["records"];
  revision: number;
  Dialog?: ModulePageProps["Dialog"];
  selectedId: string | null;
  onSelect(id: string | null): void;
  onChanged(): void;
}) {
  const [columns, setColumns] = useState<Record<string, Column>>({});
  const [totals, setTotals] = useState<Totals>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  // Survives the reload that a conflict triggers.
  const [conflict, setConflict] = useState("");
  // A ref, not state: drop can fire before React re-renders after dragstart.
  const dragging = useRef<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [lost, setLost] = useState<{ deal: Row; from: string } | null>(null);
  const [reload, setReload] = useState(0);
  const lostDialog = useRef<HTMLDialogElement>(null);
  const pending = useRef(new Map<string, { fingerprint: string; key: string }>());
  const epoch = useRef(0);
  const canWrite = actions.permissions.includes("deal:write");
  const key = JSON.stringify(filters);
  const stageKeys = pipeline.stages.map((stage) => stage.key).join(",");
  async function loadColumn(stage: string, after?: string) {
    const page = DealSearchPage.parse(
      await actions.execute("crm.deal.search", {
        ...filterInput(filters),
        stageKey: stage,
        limit: pageSize,
        ...(after ? { after } : {}),
      }),
    );
    return page;
  }
  async function loadTotals() {
    const { stageKey: _ignored, ...rest } = filterInput(filters) as Record<string, unknown>;
    setTotals(DealStageSummary.parse(await actions.execute("crm.deal.summary", rest)).totals);
  }
  useEffect(() => {
    const current = ++epoch.current;
    setError("");
    setColumns(
      Object.fromEntries(
        pipeline.stages.map((stage) => [stage.key, { rows: [], cursor: null, loading: true }]),
      ),
    );
    void loadTotals().catch((cause) => current === epoch.current && setError(errorText(cause)));
    for (const stage of pipeline.stages)
      void loadColumn(stage.key)
        .then((page) => {
          if (current !== epoch.current) return;
          setColumns((previous) => ({
            ...previous,
            [stage.key]: { rows: page.rows, cursor: page.nextCursor, loading: false },
          }));
        })
        .catch((cause) => {
          if (current !== epoch.current) return;
          setError(errorText(cause));
          setColumns((previous) => ({
            ...previous,
            [stage.key]: { ...(previous[stage.key] ?? { rows: [], cursor: null }), loading: false },
          }));
        });
  }, [actions, key, stageKeys, revision, reload]);

  async function more(stage: string) {
    const column = columns[stage];
    if (!column?.cursor) return;
    setColumns((p) => ({ ...p, [stage]: { ...column, loading: true } }));
    try {
      const page = await loadColumn(stage, column.cursor);
      setColumns((p) => ({
        ...p,
        [stage]: {
          rows: [...(p[stage]?.rows ?? []), ...page.rows.filter((r) => !p[stage]?.rows.some((x) => x.id === r.id))],
          cursor: page.nextCursor,
          loading: false,
        },
      }));
    } catch (cause) {
      setError(errorText(cause));
      setColumns((p) => ({ ...p, [stage]: { ...column, loading: false } }));
    }
  }

  function place(deal: Row, from: string, to: string) {
    setColumns((previous) => ({
      ...previous,
      [from]: { ...previous[from]!, rows: previous[from]!.rows.filter((r) => r.id !== deal.id) },
      [to]: { ...previous[to]!, rows: [deal, ...previous[to]!.rows.filter((r) => r.id !== deal.id)] },
    }));
  }
  /** Optimistic move through crm.deal.update; any failure puts the card back. */
  async function move(deal: Row, to: string, lostReason?: string) {
    const from = deal.stageKey;
    if (from === to) return;
    const target = pipeline.stages.find((stage) => stage.key === to);
    if (!target) return;
    if (target.category === "lost" && !lostReason) {
      setLost({ deal, from });
      requestAnimationFrame(() => lostDialog.current?.showModal());
      return;
    }
    setNotice("");
    setError("");
    setConflict("");
    const moved = { ...deal, stageKey: to, stage: familyOf(to) as Row["stage"] };
    place(moved, from, to);
    const { companyName: _c, contactName: _p, ownerName: _o, version, ...fields } = deal;
    const input = {
      ...fields,
      stageKey: to,
      stage: familyOf(to),
      expectedVersion: version,
      ...(lostReason ? { lostReason } : {}),
    };
    const fingerprint = JSON.stringify(input);
    const previous = pending.current.get(deal.id);
    const retry =
      previous?.fingerprint === fingerprint ? previous : { fingerprint, key: crypto.randomUUID() };
    pending.current.set(deal.id, retry);
    try {
      const saved = (await actions.execute("crm.deal.update", input, retry.key)) as Row;
      pending.current.delete(deal.id);
      place({ ...moved, ...saved, companyName: deal.companyName, contactName: deal.contactName, ownerName: deal.ownerName }, to, to);
      setNotice(`Moved ${deal.name} to ${target.label}.`);
      void loadTotals().catch(() => undefined);
      onChanged();
    } catch (cause) {
      place(deal, to, from);
      const message = errorText(cause);
      if (/changed|reload/i.test(message)) {
        pending.current.delete(deal.id);
        setConflict(`${deal.name} changed elsewhere. The board was reloaded; try the move again.`);
        setReload((n) => n + 1);
      } else setError(message);
    }
  }
  const allRows = pipeline.stages.flatMap((stage) => columns[stage.key]?.rows ?? []);
  const find = (id: string | null) => allRows.find((row) => row.id === id) ?? null;
  return (
    <div className="crm-board-wrap">
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {conflict && (
        <p role="alert" className="notice warn">
          {conflict}
        </p>
      )}
      {notice && <p role="status" className="notice success">{notice}</p>}
      <div className="board crm-board" role="list" aria-label="Pipeline stages" aria-describedby="crm-board-help">
        {pipeline.stages.map((stage) => (
          <BoardColumn
            key={stage.key}
            stage={stage}
            pipeline={pipeline}
            column={columns[stage.key] ?? { rows: [], cursor: null, loading: true }}
            totals={totals.filter((t) => t.stageKey === stage.key)}
            over={over === stage.key}
            canWrite={canWrite}
            selectedId={selectedId}
            onSelect={onSelect}
            onOpen={(row) => records?.open({ module: "crm", type: "deal", id: row.id })}
            onMove={(row, to) => void move(row, to)}
            onMore={() => void more(stage.key)}
            onDragStart={(id) => {
              dragging.current = id;
            }}
            onDragEnd={() => {
              dragging.current = null;
              setOver(null);
            }}
            onDragOver={() => dragging.current && setOver(stage.key)}
            onDrop={(id) => {
              const deal = find(id ?? dragging.current);
              dragging.current = null;
              setOver(null);
              if (deal) void move(deal, stage.key);
            }}
          />
        ))}
      </div>
      <p className="view-footer crm-board-help" id="crm-board-help">
        {canWrite && "Drag a card to another stage, or use its stage menu. "}
        Totals cover every matching deal and are grouped by currency.
      </p>
      <Dialog
        ref={lostDialog}
        aria-labelledby="crm-lost-title"
        className="record-dialog"
        onClose={() => setLost(null)}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
            if (!lost || !reason) return;
            const target = pipeline.stages.find((s) => s.category === "lost")!;
            lostDialog.current?.close();
            void move(lost.deal, target.key, reason);
          }}
        >
          <h2 id="crm-lost-title">Why was {lost?.deal.name ?? "this deal"} lost?</h2>
          <p className="record-caption">A reason is required when a deal is marked lost.</p>
          <label>
            Lost reason
            <textarea name="reason" required maxLength={500} rows={3} autoFocus />
          </label>
          <div className="dialog-actions">
            <button className="quiet" type="button" onClick={() => lostDialog.current?.close()}>
              Cancel
            </button>
            <button className="primary">Mark lost</button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

function BoardColumn({
  stage,
  pipeline,
  column,
  totals,
  over,
  canWrite,
  selectedId,
  onSelect,
  onOpen,
  onMove,
  onMore,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}: {
  stage: PipelineStage;
  pipeline: Pipeline;
  column: Column;
  totals: Totals;
  over: boolean;
  canWrite: boolean;
  selectedId: string | null;
  onSelect(id: string): void;
  onOpen(row: Row): void;
  onMove(row: Row, to: string): void;
  onMore(): void;
  onDragStart(id: string): void;
  onDragEnd(): void;
  onDragOver(): void;
  onDrop(id: string | null): void;
}) {
  const count = totals.reduce((sum, total) => sum + total.count, 0);
  return (
    <section
      role="listitem"
      className={`board-column crm-column category-${stage.category}${over ? " drop-target" : ""}`}
      aria-label={`${stage.label} stage`}
      data-stage={stage.key}
      onDragOver={(event) => {
        if (!canWrite) return;
        event.preventDefault();
        onDragOver();
      }}
      onDrop={(event) => {
        event.preventDefault();
        onDrop(event.dataTransfer.getData("text/plain") || null);
      }}
    >
      <header className="crm-column-head">
        <div className="crm-column-title">
          <span
            className={`crm-stage-name crm-tone-${stageTone(pipeline, stage.key)}`}
          >
            {stage.label}
          </span>
          <span className="count">{count}</span>
        </div>
        <div className="crm-probability" title={`${stage.probability}% stage probability`}>
          <span style={{ width: `${stage.probability}%` }} />
        </div>
        <dl className="crm-column-totals" aria-label={`${stage.label} totals`}>
          {totals.length === 0 && <dd className="record-caption">No value</dd>}
          {totals.map((total) => (
            <div key={total.currency}>
              <dt>{total.currency}</dt>
              <dd title={`${formatMinor(total.valueMinor, total.currency)} · weighted ${formatMinor(total.weightedMinor, total.currency)}`}>
                {formatMinorCompact(total.valueMinor, total.currency)}
                <small> · {formatMinorCompact(total.weightedMinor, total.currency)} weighted</small>
              </dd>
            </div>
          ))}
        </dl>
      </header>
      <ul className="crm-cards">
        {column.rows.map((row) => (
          <li
            key={row.id}
            className={`task-card crm-card${selectedId === row.id ? " selected" : ""}`}
            draggable={canWrite}
            data-deal-id={row.id}
            aria-selected={selectedId === row.id}
            onDragStart={(event) => {
              event.dataTransfer.setData("text/plain", row.id);
              event.dataTransfer.effectAllowed = "move";
              onDragStart(row.id);
            }}
            onDragEnd={onDragEnd}
            onClick={() => onSelect(row.id)}
          >
            <button className="crm-card-name" onClick={() => onOpen(row)}>
              {row.name}
            </button>
            <span className="crm-card-company">{row.companyName ?? "—"}</span>
            <span className="crm-card-meta">
              <span className="crm-amount">{formatMinor(row.valueMinor, row.currency)}</span>
              {row.expectedCloseDate && (
                <time dateTime={row.expectedCloseDate}>
                  {formatDay(row.expectedCloseDate)}
                </time>
              )}
              {row.ownerName && (
                <span className="crm-card-owner" title={row.ownerName}>
                  <Avatar name={row.ownerName} size={18} />
                </span>
              )}
            </span>
            {canWrite && (
              <select
                className="crm-card-move"
                aria-label={`Move ${row.name}`}
                value={row.stageKey}
                onChange={(event) => onMove(row, event.target.value)}
              >
                {pipeline.stages.map((option) => (
                  <option key={option.key} value={option.key}>
                    {option.label}
                  </option>
                ))}
              </select>
            )}
          </li>
        ))}
      </ul>
      {column.loading && <p role="status" className="record-caption"><Owen state="spin" className="oe-owen-inline" />Loading…</p>}
      {!column.loading && !column.rows.length && <p className="crm-column-empty">No deals</p>}
      {column.cursor && (
        <button
          className="quiet crm-column-more"
          disabled={column.loading}
          aria-label={`Load more ${stage.label.toLowerCase()}`}
          onClick={onMore}
        >
          Load more
        </button>
      )}
    </section>
  );
}
