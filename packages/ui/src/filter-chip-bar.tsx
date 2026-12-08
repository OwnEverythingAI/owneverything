import { Plus } from "@phosphor-icons/react/Plus";
import { X } from "@phosphor-icons/react/X";
import { useMemo } from "react";
import { Combobox, type ComboboxOption } from "./combobox.tsx";

export type FilterOperator =
  | "eq"
  | "neq"
  | "contains"
  | "in"
  | "gt"
  | "lt"
  | "is_empty"
  | "is_not_empty";

export interface FilterFieldOption {
  value: string;
  label: string;
}

export interface FilterField {
  key: string;
  label: string;
  type: "text" | "number" | "select" | "date" | "boolean";
  operators?: readonly FilterOperator[];
  options?: readonly FilterFieldOption[];
}

export interface FilterRule {
  id: string;
  field: string;
  operator: FilterOperator;
  value?: string | number | boolean | readonly string[] | null;
}

export interface FilterChipBarProps {
  fields: readonly FilterField[];
  rules: readonly FilterRule[];
  onChange: (rules: FilterRule[]) => void;
  conjunction?: "and" | "or";
  onConjunctionChange?: (conjunction: "and" | "or") => void;
  disabled?: boolean;
  className?: string;
}

const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: "is",
  neq: "is not",
  contains: "contains",
  in: "is any of",
  gt: "greater than",
  lt: "less than",
  is_empty: "is empty",
  is_not_empty: "is not empty",
};

export function defaultOperatorsForFieldType(
  type: FilterField["type"],
): readonly FilterOperator[] {
  switch (type) {
    case "number":
    case "date":
      return ["eq", "neq", "gt", "lt", "is_empty", "is_not_empty"];
    case "select":
      return ["eq", "neq", "in", "is_empty", "is_not_empty"];
    case "boolean":
      return ["eq", "neq", "is_empty", "is_not_empty"];
    case "text":
    default:
      return ["contains", "eq", "neq", "is_empty", "is_not_empty"];
  }
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value === "number" && Number.isNaN(value)) return true;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeBoolean(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return null;
}

function equalsValue(rowValue: unknown, targetValue: unknown): boolean {
  if (rowValue === null || rowValue === undefined) {
    return targetValue === null || targetValue === undefined;
  }
  if (targetValue === null || targetValue === undefined) return false;

  const boolRow = normalizeBoolean(rowValue);
  const boolTarget = normalizeBoolean(targetValue);
  if (boolRow !== null && boolTarget !== null) {
    return boolRow === boolTarget;
  }

  const numRow = toFiniteNumber(rowValue);
  const numTarget = toFiniteNumber(targetValue);
  if (numRow !== null && numTarget !== null) {
    return numRow === numTarget;
  }

  return (
    String(rowValue).trim().toLowerCase() ===
    String(targetValue).trim().toLowerCase()
  );
}

function compareOrdered(rowValue: unknown, targetValue: unknown): number | null {
  if (isEmptyValue(rowValue) || isEmptyValue(targetValue)) return null;
  if (
    (typeof rowValue === "number" && !Number.isFinite(rowValue)) ||
    (typeof targetValue === "number" && !Number.isFinite(targetValue))
  ) {
    return null;
  }

  const numRow = toFiniteNumber(rowValue);
  const numTarget = toFiniteNumber(targetValue);
  if (numRow !== null && numTarget !== null) {
    return numRow - numTarget;
  }

  const strRow = String(rowValue).trim();
  const strTarget = String(targetValue).trim();
  const dateRow = Date.parse(strRow);
  const dateTarget = Date.parse(strTarget);
  if (!Number.isNaN(dateRow) && !Number.isNaN(dateTarget)) {
    return dateRow - dateTarget;
  }

  return strRow.localeCompare(strTarget);
}

export function matchesFilterRule(rowValue: unknown, rule: FilterRule): boolean {
  switch (rule.operator) {
    case "is_empty":
      return isEmptyValue(rowValue);
    case "is_not_empty":
      return !isEmptyValue(rowValue);
    case "eq":
      return equalsValue(rowValue, rule.value);
    case "neq":
      return !equalsValue(rowValue, rule.value);
    case "contains": {
      if (rowValue === null || rowValue === undefined) return false;
      const needle = String(rule.value ?? "").toLowerCase();
      if (!needle) return true;
      if (Array.isArray(rowValue)) {
        return rowValue.some((item) =>
          String(item).toLowerCase().includes(needle),
        );
      }
      return String(rowValue).toLowerCase().includes(needle);
    }
    case "in": {
      const candidates = Array.isArray(rule.value)
        ? rule.value.map((item) => String(item).trim().toLowerCase())
        : typeof rule.value === "string"
          ? rule.value
              .split(",")
              .map((item) => item.trim().toLowerCase())
              .filter(Boolean)
          : [];
      if (!candidates.length) return false;
      if (rowValue === null || rowValue === undefined) return false;
      if (Array.isArray(rowValue)) {
        return rowValue.some((item) =>
          candidates.includes(String(item).trim().toLowerCase()),
        );
      }
      return candidates.includes(String(rowValue).trim().toLowerCase());
    }
    case "gt": {
      const cmp = compareOrdered(rowValue, rule.value);
      return cmp !== null && cmp > 0;
    }
    case "lt": {
      const cmp = compareOrdered(rowValue, rule.value);
      return cmp !== null && cmp < 0;
    }
    default:
      return false;
  }
}

export function applyFilterRules<T>(
  rows: readonly T[],
  rules: readonly FilterRule[],
  getValue: (row: T, field: string) => unknown,
  conjunction: "and" | "or" = "and",
): T[] {
  if (!rules.length) return [...rows];
  return rows.filter((row) =>
    conjunction === "or"
      ? rules.some((rule) => matchesFilterRule(getValue(row, rule.field), rule))
      : rules.every((rule) =>
          matchesFilterRule(getValue(row, rule.field), rule),
        ),
  );
}

function nextRuleId(): string {
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
  ) {
    return globalThis.crypto.randomUUID();
  }
  return `rule-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function FilterChipBar({
  fields,
  rules,
  onChange,
  conjunction = "and",
  onConjunctionChange,
  disabled = false,
  className,
}: FilterChipBarProps) {
  const fieldOptions: ComboboxOption<string>[] = useMemo(
    () => fields.map((field) => ({ value: field.key, label: field.label })),
    [fields],
  );

  const fieldMap = useMemo(
    () => new Map(fields.map((field) => [field.key, field])),
    [fields],
  );

  function addRuleForField(fieldKey: string) {
    const field = fieldMap.get(fieldKey);
    if (!field) return;
    const operators =
      field.operators ?? defaultOperatorsForFieldType(field.type);
    const operator = operators[0] ?? "eq";
    const defaultValue =
      operator === "in"
        ? []
        : field.type === "boolean"
          ? true
          : field.type === "select"
            ? (field.options?.[0]?.value ?? "")
            : "";
    onChange([
      ...rules,
      {
        id: nextRuleId(),
        field: field.key,
        operator,
        value: defaultValue,
      },
    ]);
  }

  function updateRule(id: string, patch: Partial<FilterRule>) {
    onChange(
      rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    );
  }

  function removeRule(id: string) {
    onChange(rules.filter((rule) => rule.id !== id));
  }

  return (
    <div
      className={className ? `oe-filter-bar ${className}` : "oe-filter-bar"}
      role="region"
      aria-label="Filters"
    >
      {rules.map((rule, index) => {
        const field = fieldMap.get(rule.field);
        const operators =
          field?.operators ??
          defaultOperatorsForFieldType(field?.type ?? "text");
        const needsValue =
          rule.operator !== "is_empty" && rule.operator !== "is_not_empty";

        return (
          <div key={rule.id} className="oe-filter-chip">
            {index > 0 && onConjunctionChange && (
              <button
                type="button"
                className="oe-filter-conjunction"
                disabled={disabled}
                onClick={() =>
                  onConjunctionChange(conjunction === "and" ? "or" : "and")
                }
              >
                {conjunction.toUpperCase()}
              </button>
            )}
            <span className="oe-filter-chip-field">
              {field?.label ?? rule.field}
            </span>
            <select
              className="oe-filter-chip-op"
              aria-label={`Operator for ${field?.label ?? rule.field}`}
              disabled={disabled}
              value={rule.operator}
              onChange={(event) => {
                const nextOp = event.target.value as FilterOperator;
                const nextValue =
                  nextOp === "is_empty" || nextOp === "is_not_empty"
                    ? null
                    : nextOp === "in"
                      ? Array.isArray(rule.value)
                        ? rule.value
                        : rule.value
                          ? [String(rule.value)]
                          : []
                      : Array.isArray(rule.value)
                        ? (rule.value[0] ?? "")
                        : (rule.value ?? "");
                updateRule(rule.id, { operator: nextOp, value: nextValue });
              }}
            >
              {operators.map((op) => (
                <option key={op} value={op}>
                  {OPERATOR_LABELS[op]}
                </option>
              ))}
            </select>
            {needsValue &&
              (field?.type === "select" && field.options ? (
                rule.operator === "in" ? (
                  <Combobox
                    multiple
                    ariaLabel={`Values for ${field.label}`}
                    disabled={disabled}
                    options={field.options}
                    value={
                      Array.isArray(rule.value)
                        ? (rule.value as readonly string[])
                        : rule.value
                          ? [String(rule.value)]
                          : []
                    }
                    onChange={(next) =>
                      updateRule(rule.id, {
                        value: Array.isArray(next) ? next : [],
                      })
                    }
                    placeholder="Select…"
                  />
                ) : (
                  <select
                    className="oe-filter-chip-value"
                    aria-label={`Value for ${field.label}`}
                    disabled={disabled}
                    value={String(rule.value ?? "")}
                    onChange={(event) =>
                      updateRule(rule.id, { value: event.target.value })
                    }
                  >
                    <option value="">Select…</option>
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )
              ) : field?.type === "boolean" ? (
                <select
                  className="oe-filter-chip-value"
                  aria-label={`Value for ${field.label}`}
                  disabled={disabled}
                  value={
                    rule.value === true || rule.value === "true"
                      ? "true"
                      : "false"
                  }
                  onChange={(event) =>
                    updateRule(rule.id, {
                      value: event.target.value === "true",
                    })
                  }
                >
                  <option value="true">True</option>
                  <option value="false">False</option>
                </select>
              ) : (
                <input
                  className="oe-filter-chip-value"
                  type={
                    field?.type === "number"
                      ? "number"
                      : field?.type === "date"
                        ? "date"
                        : "text"
                  }
                  aria-label={`Value for ${field?.label ?? rule.field}`}
                  disabled={disabled}
                  value={
                    rule.value === null || rule.value === undefined
                      ? ""
                      : String(rule.value)
                  }
                  placeholder="Value…"
                  onChange={(event) => {
                    const raw = event.target.value;
                    updateRule(rule.id, {
                      value:
                        field?.type === "number" && raw !== ""
                          ? Number(raw)
                          : raw,
                    });
                  }}
                />
              ))}
            <button
              type="button"
              className="oe-filter-chip-remove"
              aria-label={`Remove ${field?.label ?? rule.field} filter`}
              disabled={disabled}
              onClick={() => removeRule(rule.id)}
            >
              <X size={12} weight="bold" aria-hidden="true" />
            </button>
          </div>
        );
      })}
      <Combobox
        ariaLabel="Add filter"
        options={fieldOptions}
        value={null}
        disabled={disabled || fields.length === 0}
        onChange={(next) => {
          if (typeof next === "string") addRuleForField(next);
        }}
        searchPlaceholder="Filter by field…"
        renderTrigger={() => (
          <button
            type="button"
            className="oe-filter-add"
            disabled={disabled || fields.length === 0}
          >
            <Plus size={12} weight="bold" aria-hidden="true" /> Add filter
          </button>
        )}
      />
      {rules.length > 0 && (
        <button
          type="button"
          className="oe-filter-clear"
          disabled={disabled}
          onClick={() => onChange([])}
        >
          Clear all
        </button>
      )}
    </div>
  );
}
