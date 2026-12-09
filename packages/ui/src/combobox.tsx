import { Check } from "@phosphor-icons/react/Check";
import {
  useEffect,
  useId,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Popover } from "./popover.tsx";

export interface ComboboxOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  keywords?: string;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface ComboboxProps<T extends string = string> {
  options: readonly ComboboxOption<T>[];
  value: T | readonly T[] | null;
  onChange: (next: T | readonly T[] | null) => void;
  multiple?: boolean;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  clearable?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onCreateOption?: (query: string) => void | Promise<void>;
  createLabel?: (query: string) => string;
  /**
   * Called with the search text as it changes, and with "" when the list
   * closes. When given, the caller does the searching and passes the matches
   * as `options`; they are shown as passed instead of being filtered here.
   */
  onQueryChange?: (query: string) => void;
  renderTrigger?: (selected: readonly ComboboxOption<T>[]) => ReactNode;
  className?: string;
}

export function filterComboboxOptions<T extends string>(
  options: readonly ComboboxOption<T>[],
  query: string,
): ComboboxOption<T>[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [...options];
  return options.filter((option) => {
    const haystack = [
      option.label,
      option.description ?? "",
      option.keywords ?? "",
      option.value,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalized);
  });
}

export function Combobox<T extends string = string>({
  options,
  value,
  onChange,
  multiple = false,
  placeholder = "Select…",
  searchPlaceholder = "Search…",
  emptyText = "No matches.",
  clearable = false,
  disabled = false,
  ariaLabel,
  onCreateOption,
  createLabel = (query) => `Create “${query}”`,
  onQueryChange,
  renderTrigger,
  className,
}: ComboboxProps<T>) {
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const remote = Boolean(onQueryChange);
  function setQuery(next: string) {
    if (next === query) return;
    setQueryState(next);
    onQueryChange?.(next);
  }

  const selectedValues = useMemo(() => {
    if (value === null) return [] as readonly T[];
    return Array.isArray(value) ? (value as readonly T[]) : [value as T];
  }, [value]);

  const selectedOptions = useMemo(
    () => options.filter((option) => selectedValues.includes(option.value)),
    [options, selectedValues],
  );

  const filtered = useMemo(
    () => (remote ? [...options] : filterComboboxOptions(options, query)),
    [options, query, remote],
  );

  const trimmedQuery = query.trim();
  const hasExactMatch = useMemo(
    () =>
      trimmedQuery.length > 0 &&
      options.some(
        (option) =>
          option.label.toLowerCase() === trimmedQuery.toLowerCase() ||
          option.value.toLowerCase() === trimmedQuery.toLowerCase(),
      ),
    [options, trimmedQuery],
  );

  const canCreate = Boolean(onCreateOption && trimmedQuery && !hasExactMatch);
  const totalItems = filtered.length + (canCreate ? 1 : 0);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  function selectOption(option: ComboboxOption<T>) {
    if (option.disabled) return;
    if (multiple) {
      const exists = selectedValues.includes(option.value);
      const next = exists
        ? selectedValues.filter((item) => item !== option.value)
        : [...selectedValues, option.value];
      onChange(next);
    } else {
      onChange(option.value);
      setOpen(false);
    }
  }

  async function handleCreate() {
    if (!onCreateOption || !trimmedQuery) return;
    await onCreateOption(trimmedQuery);
    setQuery("");
    if (!multiple) setOpen(false);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      return;
    }
    if (!totalItems) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((prev) => (prev + 1) % totalItems);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((prev) => (prev - 1 + totalItems) % totalItems);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const option = filtered[activeIndex];
      if (option) {
        selectOption(option);
      } else if (canCreate && activeIndex === filtered.length) {
        void handleCreate();
      }
    }
  }

  const triggerNode = renderTrigger ? (
    renderTrigger(selectedOptions)
  ) : (
    <button
      type="button"
      className={
        className
          ? `oe-combobox-trigger ${className}`
          : "oe-combobox-trigger"
      }
      aria-label={ariaLabel}
      // The label replaces the button's text as its name, so the chosen value
      // is given as its description: a reader hears both.
      aria-describedby={`${listboxId}-value`}
      disabled={disabled}
    >
      <span
        id={`${listboxId}-value`}
        className={
          selectedOptions.length
            ? "oe-combobox-trigger-label"
            : "oe-combobox-trigger-label oe-combobox-placeholder"
        }
      >
        {selectedOptions.length
          ? selectedOptions.map((item) => item.label).join(", ")
          : placeholder}
      </span>
    </button>
  );

  const activeDescendant =
    totalItems > 0 ? `${listboxId}-option-${activeIndex}` : undefined;

  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      disabled={disabled}
      role="dialog"
      ariaLabel={ariaLabel}
      className="oe-combobox-panel"
      trigger={triggerNode}
    >
      {({ close }) => (
        <>
          <div className="oe-combobox-search-row">
            <input
              autoFocus
              type="search"
              className="oe-combobox-search"
              value={query}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              aria-controls={listboxId}
              aria-activedescendant={activeDescendant}
              aria-autocomplete="list"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            {clearable && selectedOptions.length > 0 && (
              <button
                type="button"
                className="oe-combobox-clear"
                onClick={() => {
                  onChange(multiple ? [] : null);
                  if (!multiple) close();
                }}
              >
                Clear
              </button>
            )}
          </div>
          <div
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            aria-multiselectable={multiple || undefined}
            className="oe-combobox-list"
          >
            {filtered.map((option, index) => {
              const isSelected = selectedValues.includes(option.value);
              const isActive = index === activeIndex;
              return (
                <button
                  key={option.value}
                  id={`${listboxId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  disabled={option.disabled}
                  className={[
                    "oe-combobox-option",
                    isSelected ? "is-selected" : "",
                    isActive ? "is-active" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => selectOption(option)}
                >
                  <span className="oe-combobox-option-main">
                    {option.icon}
                    <span className="oe-combobox-option-copy">
                      <span className="oe-combobox-option-label">
                        {option.label}
                      </span>
                      {option.description && (
                        <span className="oe-combobox-option-desc">
                          {option.description}
                        </span>
                      )}
                    </span>
                  </span>
                  {isSelected && <Check size={14} weight="bold" aria-hidden="true" />}
                </button>
              );
            })}
            {!filtered.length && !canCreate && (
              <div className="oe-combobox-empty">{emptyText}</div>
            )}
            {canCreate && (
              <div className="oe-combobox-create">
                <button
                  id={`${listboxId}-option-${filtered.length}`}
                  type="button"
                  role="option"
                  aria-selected={activeIndex === filtered.length}
                  className={
                    activeIndex === filtered.length
                      ? "oe-combobox-option is-active"
                      : "oe-combobox-option"
                  }
                  onMouseEnter={() => setActiveIndex(filtered.length)}
                  onClick={() => void handleCreate()}
                >
                  {createLabel(trimmedQuery)}
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </Popover>
  );
}
