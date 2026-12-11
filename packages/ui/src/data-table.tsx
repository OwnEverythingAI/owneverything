import { ArrowDown } from "@phosphor-icons/react/ArrowDown";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Columns } from "@phosphor-icons/react/Columns";
import { Plus } from "@phosphor-icons/react/Plus";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type ColumnOrderState,
  type ColumnSizingState,
  type OnChangeFn,
  type RowSelectionState,
  type SortingState,
  type VisibilityState,
} from "@tanstack/react-table";
import { useMemo, useState, type ReactNode } from "react";
import { Owen } from "./owen.tsx";
import { Popover } from "./popover.tsx";

export type DataTableAggregation = "count" | "sum" | "avg" | "min" | "max";

export interface DataTableColumn<TData> {
  id: string;
  header: string | (() => ReactNode);
  accessorFn?: (row: TData) => unknown;
  cell?: (ctx: { row: TData; value: unknown }) => ReactNode;
  sortable?: boolean;
  sortValue?: (row: TData) => string | number | null | undefined;
  aggregation?: DataTableAggregation;
  formatAggregation?: (
    value: number | null,
    kind: DataTableAggregation,
  ) => string;
  width?: number;
  minWidth?: number;
  enableHiding?: boolean;
  align?: "left" | "right";
}

export interface DataTableProps<TData> {
  data: readonly TData[];
  columns: readonly DataTableColumn<TData>[];
  getRowId: (row: TData) => string;
  selectable?: boolean;
  selectedIds?: Readonly<Record<string, boolean>>;
  onSelectedIdsChange?: (next: Record<string, boolean>) => void;
  sorting?: SortingState;
  onSortingChange?: (next: SortingState) => void;
  columnVisibility?: VisibilityState;
  onColumnVisibilityChange?: (next: VisibilityState) => void;
  columnOrder?: readonly string[];
  onColumnOrderChange?: (next: string[]) => void;
  onAddColumn?: () => void;
  addColumnLabel?: string;
  onRowClick?: (row: TData) => void;
  rowClassName?: (row: TData) => string | undefined;
  getRowProps?: (row: TData) => Record<string, unknown>;
  emptyMessage?: ReactNode;
  loading?: boolean;
  ariaLabel: string;
  className?: string;
}

function toNumericValues(values: readonly unknown[]): number[] {
  const result: number[] = [];
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      result.push(value);
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed !== "") {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) result.push(parsed);
      }
    }
  }
  return result;
}

export function computeColumnAggregation(
  values: readonly unknown[],
  kind: DataTableAggregation,
): number | null {
  if (kind === "count") {
    return values.filter((value) => value !== null && value !== undefined)
      .length;
  }
  const nums = toNumericValues(values);
  if (!nums.length) return null;
  switch (kind) {
    case "sum":
      return nums.reduce((acc, n) => acc + n, 0);
    case "avg":
      return nums.reduce((acc, n) => acc + n, 0) / nums.length;
    case "min": {
      let min = nums[0];
      if (min === undefined) return null;
      for (let i = 1; i < nums.length; i += 1) {
        const current = nums[i];
        if (current !== undefined && current < min) min = current;
      }
      return min;
    }
    case "max": {
      let max = nums[0];
      if (max === undefined) return null;
      for (let i = 1; i < nums.length; i += 1) {
        const current = nums[i];
        if (current !== undefined && current > max) max = current;
      }
      return max;
    }
    default:
      return null;
  }
}

const SELECT_COLUMN_ID = "__oe_select__";

export function DataTable<TData>({
  data,
  columns,
  getRowId,
  selectable = false,
  selectedIds,
  onSelectedIdsChange,
  sorting: controlledSorting,
  onSortingChange,
  columnVisibility: controlledVisibility,
  onColumnVisibilityChange,
  columnOrder: controlledOrder,
  onColumnOrderChange,
  onAddColumn,
  addColumnLabel = "Add column",
  onRowClick,
  rowClassName,
  getRowProps,
  emptyMessage = "No records found.",
  loading = false,
  ariaLabel,
  className,
}: DataTableProps<TData>) {
  const [uncontrolledSorting, setUncontrolledSorting] = useState<SortingState>(
    [],
  );
  const [uncontrolledVisibility, setUncontrolledVisibility] =
    useState<VisibilityState>({});
  const [uncontrolledOrder, setUncontrolledOrder] = useState<ColumnOrderState>(
    [],
  );
  const [uncontrolledSelection, setUncontrolledSelection] =
    useState<RowSelectionState>({});
  const [columnSizing, setColumnSizing] = useState<ColumnSizingState>({});

  const sorting = controlledSorting ?? uncontrolledSorting;
  const columnVisibility = controlledVisibility ?? uncontrolledVisibility;
  const rawOrder = controlledOrder ?? uncontrolledOrder;
  const rowSelection = selectedIds
    ? (selectedIds as RowSelectionState)
    : uncontrolledSelection;

  const columnOrder = useMemo(() => {
    if (!rawOrder.length) return [];
    const dataIds = rawOrder.filter((id) => id !== SELECT_COLUMN_ID);
    return selectable ? [SELECT_COLUMN_ID, ...dataIds] : dataIds;
  }, [rawOrder, selectable]);

  const handleSortingChange: OnChangeFn<SortingState> = (updater) => {
    const next = typeof updater === "function" ? updater(sorting) : updater;
    if (controlledSorting === undefined) setUncontrolledSorting(next);
    onSortingChange?.(next);
  };

  const handleVisibilityChange: OnChangeFn<VisibilityState> = (updater) => {
    const next =
      typeof updater === "function" ? updater(columnVisibility) : updater;
    if (controlledVisibility === undefined) setUncontrolledVisibility(next);
    onColumnVisibilityChange?.(next);
  };

  const handleOrderChange: OnChangeFn<ColumnOrderState> = (updater) => {
    const next = typeof updater === "function" ? updater(columnOrder) : updater;
    const dataOnly = next.filter((id) => id !== SELECT_COLUMN_ID);
    if (controlledOrder === undefined) setUncontrolledOrder(dataOnly);
    onColumnOrderChange?.(dataOnly);
  };

  const handleSelectionChange: OnChangeFn<RowSelectionState> = (updater) => {
    const next =
      typeof updater === "function" ? updater(rowSelection) : updater;
    if (selectedIds === undefined) setUncontrolledSelection(next);
    onSelectedIdsChange?.({ ...next });
  };

  const mutableData = useMemo(() => [...data], [data]);

  const columnDefs = useMemo<ColumnDef<TData, unknown>[]>(() => {
    const defs: ColumnDef<TData, unknown>[] = [];
    if (selectable) {
      defs.push({
        id: SELECT_COLUMN_ID,
        size: 36,
        minSize: 36,
        enableSorting: false,
        enableHiding: false,
        enableResizing: false,
        header: ({ table }) => (
          <input
            type="checkbox"
            aria-label="Select all rows"
            checked={table.getIsAllRowsSelected()}
            ref={(el) => {
              if (el) el.indeterminate = table.getIsSomeRowsSelected();
            }}
            onChange={table.getToggleAllRowsSelectedHandler()}
          />
        ),
        // The label makes the whole cell select the row, not open it.
        cell: ({ row }) => (
          <label onClick={(event) => event.stopPropagation()}>
            <input
              type="checkbox"
              aria-label={`Select row ${row.id}`}
              checked={row.getIsSelected()}
              disabled={!row.getCanSelect()}
              onChange={row.getToggleSelectedHandler()}
            />
          </label>
        ),
      });
    }

    for (const col of columns) {
      defs.push({
        id: col.id,
        accessorFn: (row) => {
          if (col.sortValue) return col.sortValue(row);
          if (col.accessorFn) return col.accessorFn(row);
          return (row as Record<string, unknown>)[col.id];
        },
        size: col.width ?? 160,
        minSize: col.minWidth ?? 80,
        enableSorting: col.sortable ?? false,
        enableHiding: col.enableHiding ?? true,
        enableResizing: true,
        header: () =>
          typeof col.header === "function" ? col.header() : col.header,
        cell: ({ row }) => {
          const rawValue = col.accessorFn
            ? col.accessorFn(row.original)
            : (row.original as Record<string, unknown>)[col.id];
          if (col.cell) {
            return col.cell({ row: row.original, value: rawValue });
          }
          if (rawValue === null || rawValue === undefined) return "";
          return String(rawValue);
        },
      });
    }

    return defs;
  }, [columns, selectable]);

  const table = useReactTable({
    data: mutableData,
    columns: columnDefs,
    getRowId,
    state: {
      sorting,
      columnVisibility,
      columnOrder,
      rowSelection,
      columnSizing,
    },
    enableRowSelection: selectable,
    columnResizeMode: "onChange",
    onSortingChange: handleSortingChange,
    onColumnVisibilityChange: handleVisibilityChange,
    onColumnOrderChange: handleOrderChange,
    onRowSelectionChange: handleSelectionChange,
    onColumnSizingChange: setColumnSizing,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const columnMetaById = useMemo(
    () => new Map(columns.map((col) => [col.id, col])),
    [columns],
  );

  const hasHideableColumns = columns.some((col) => col.enableHiding !== false);
  const hasAggregations = columns.some((col) => col.aggregation !== undefined);
  const rows = table.getRowModel().rows;

  const currentOrderIds = useMemo(() => {
    const base =
      rawOrder.length > 0 ? [...rawOrder] : columns.map((col) => col.id);
    const missing = columns
      .map((col) => col.id)
      .filter((id) => !base.includes(id));
    return [...base, ...missing];
  }, [columns, rawOrder]);

  function moveColumn(columnId: string, direction: -1 | 1) {
    const index = currentOrderIds.indexOf(columnId);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= currentOrderIds.length) {
      return;
    }
    const copy = [...currentOrderIds];
    const [item] = copy.splice(index, 1);
    if (!item) return;
    copy.splice(nextIndex, 0, item);
    handleOrderChange(selectable ? [SELECT_COLUMN_ID, ...copy] : copy);
  }

  return (
    <div className={className ? `oe-table-wrap ${className}` : "oe-table-wrap"}>
      {(hasHideableColumns || onAddColumn) && (
        <div className="oe-table-toolbar">
          {hasHideableColumns && (
            <Popover
              align="end"
              ariaLabel="Customize columns"
              trigger={
                <button type="button" className="oe-filter-add">
                  <Columns size={13} aria-hidden="true" /> Columns
                </button>
              }
            >
              <div className="oe-table-column-menu">
                {currentOrderIds.map((colId, idx) => {
                  const col = columnMetaById.get(colId);
                  if (!col || col.enableHiding === false) return null;
                  const visible = columnVisibility[col.id] !== false;
                  const label =
                    typeof col.header === "string" ? col.header : col.id;
                  return (
                    <div key={col.id} className="oe-table-column-row">
                      <label>
                        <input
                          type="checkbox"
                          checked={visible}
                          onChange={(event) =>
                            handleVisibilityChange({
                              ...columnVisibility,
                              [col.id]: event.target.checked,
                            })
                          }
                        />
                        <span>{label}</span>
                      </label>
                      <span className="oe-table-column-order">
                        <button
                          type="button"
                          aria-label={`Move ${label} left`}
                          disabled={idx === 0}
                          onClick={() => moveColumn(col.id, -1)}
                        >
                          ←
                        </button>
                        <button
                          type="button"
                          aria-label={`Move ${label} right`}
                          disabled={idx === currentOrderIds.length - 1}
                          onClick={() => moveColumn(col.id, 1)}
                        >
                          →
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </Popover>
          )}
          {onAddColumn && (
            <button
              type="button"
              className="oe-filter-add"
              onClick={onAddColumn}
            >
              <Plus size={12} weight="bold" aria-hidden="true" />{" "}
              {addColumnLabel}
            </button>
          )}
        </div>
      )}

      <div className="oe-table-scroll">
        <table className="oe-table" aria-label={ariaLabel}>
          <thead>
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header, index) => {
                  const meta = columnMetaById.get(header.column.id);
                  const sorted = header.column.getIsSorted();
                  const canSort = header.column.getCanSort();
                  const isSelect = header.column.id === SELECT_COLUMN_ID;
                  const isNumeric = meta?.align === "right";
                  return (
                    <th
                      key={header.id}
                      // The first data column takes the spare width: its size
                      // is a floor. The others keep theirs, so the checkbox
                      // column is the same width in every view.
                      style={
                        isSelect
                          ? { width: 36 }
                          : index === (selectable ? 1 : 0)
                            ? { minWidth: header.getSize() }
                            : { width: header.getSize() }
                      }
                      className={[
                        isSelect ? "oe-table-select-col" : "",
                        isNumeric ? "is-numeric" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      aria-sort={
                        canSort
                          ? sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : "none"
                          : undefined
                      }
                    >
                      {header.isPlaceholder ? null : canSort ? (
                        <button
                          type="button"
                          className="oe-table-sort-btn"
                          onClick={header.column.getToggleSortingHandler()}
                        >
                          {flexRender(
                            header.column.columnDef.header,
                            header.getContext(),
                          )}
                          {sorted === "asc" && (
                            <ArrowUp size={12} aria-hidden="true" />
                          )}
                          {sorted === "desc" && (
                            <ArrowDown size={12} aria-hidden="true" />
                          )}
                        </button>
                      ) : (
                        flexRender(
                          header.column.columnDef.header,
                          header.getContext(),
                        )
                      )}
                      {header.column.getCanResize() && (
                        <div
                          onMouseDown={header.getResizeHandler()}
                          onTouchStart={header.getResizeHandler()}
                          className={
                            header.column.getIsResizing()
                              ? "oe-table-resizer is-resizing"
                              : "oe-table-resizer"
                          }
                        />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td
                  colSpan={table.getVisibleLeafColumns().length}
                  className="oe-table-empty"
                >
                  <span className="oe-table-loading">
                    <Owen state="spin" />
                    Loading…
                  </span>
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td
                  colSpan={table.getVisibleLeafColumns().length}
                  className="oe-table-empty"
                >
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              rows.map((row) => {
                const extraProps = getRowProps ? getRowProps(row.original) : undefined;
                const extraClass =
                  typeof extraProps?.["className"] === "string"
                    ? extraProps["className"]
                    : undefined;
                const restProps = extraProps
                  ? Object.fromEntries(
                      Object.entries(extraProps).filter(
                        ([key]) => key !== "className",
                      ),
                    )
                  : undefined;
                return (
                  <tr
                    key={row.id}
                    {...restProps}
                    className={[
                      row.getIsSelected() ? "is-selected" : "",
                      onRowClick ? "is-clickable" : "",
                      rowClassName ? (rowClassName(row.original) ?? "") : "",
                      extraClass ?? "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    onClick={
                      onRowClick ? () => onRowClick(row.original) : undefined
                    }
                  >
                  {row.getVisibleCells().map((cell) => {
                    const meta = columnMetaById.get(cell.column.id);
                    const isSelect = cell.column.id === SELECT_COLUMN_ID;
                    const isNumeric = meta?.align === "right";
                    return (
                      <td
                        key={cell.id}
                        className={[
                          isSelect ? "oe-table-select-col" : "",
                          isNumeric ? "is-numeric" : "",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                      >
                        {flexRender(
                          cell.column.columnDef.cell,
                          cell.getContext(),
                        )}
                      </td>
                    );
                  })}
                </tr>
                );
              })
            )}
          </tbody>
          {hasAggregations && rows.length > 0 && (
            <tfoot>
              <tr>
                {table.getVisibleLeafColumns().map((leafCol) => {
                  const meta = columnMetaById.get(leafCol.id);
                  if (!meta?.aggregation) {
                    return <td key={leafCol.id} />;
                  }
                  const colValues = data.map((row) =>
                    meta.accessorFn
                      ? meta.accessorFn(row)
                      : (row as Record<string, unknown>)[meta.id],
                  );
                  const agg = computeColumnAggregation(
                    colValues,
                    meta.aggregation,
                  );
                  const formatted = meta.formatAggregation
                    ? meta.formatAggregation(agg, meta.aggregation)
                    : agg === null
                      ? "—"
                      : `${meta.aggregation.toUpperCase()} ${
                          Number.isInteger(agg) ? agg : agg.toFixed(2)
                        }`;
                  return (
                    <td
                      key={leafCol.id}
                      className={meta.align === "right" ? "is-numeric" : undefined}
                    >
                      {formatted}
                    </td>
                  );
                })}
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </div>
  );
}
