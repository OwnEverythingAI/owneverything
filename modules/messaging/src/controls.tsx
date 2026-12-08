import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { ModulePageProps } from "@owneverything/core/web";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { Check } from "@phosphor-icons/react/Check";
import { X } from "@phosphor-icons/react/X";

/** Searchable single/multi picker with one tab stop and listbox keyboard navigation. */
export function Picker({
  label,
  options,
  value,
  onChange,
  multiple = false,
  disabled = false,
  placeholder = "Choose…",
  autoOpen = false,
}: {
  label: string;
  options: readonly { id: string; name: string }[];
  value: string[];
  onChange: (ids: string[]) => void;
  multiple?: boolean;
  disabled?: boolean;
  placeholder?: string;
  autoOpen?: boolean;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(autoOpen);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const filtered = options.filter((o) =>
    o.name.toLowerCase().includes(query.toLowerCase()),
  );
  const index = Math.min(active, Math.max(0, filtered.length - 1));
  useEffect(() => {
    if (!open) return;
    const dismiss = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open]);
  useEffect(() => {
    if (open)
      document
        .getElementById(`${id}-${index}`)
        ?.scrollIntoView({ block: "nearest" });
  }, [index, open, id]);
  function select(optionId: string) {
    onChange(
      multiple
        ? value.includes(optionId)
          ? value.filter((v) => v !== optionId)
          : [...value, optionId].slice(0, 20)
        : [optionId],
    );
    if (!multiple) {
      setOpen(false);
      trigger.current?.focus();
    }
  }
  return (
    <div
      className="messaging-picker"
      ref={root}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <span id={`${id}-label`} className="messaging-field-label">
        {label}
      </span>
      <button
        ref={trigger}
        type="button"
        aria-labelledby={`${id}-label ${id}-value`}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => {
          setOpen(!open);
          setQuery("");
          setActive(0);
        }}
      >
        <span id={`${id}-value`}>
          {value.length
            ? options
                .filter((o) => value.includes(o.id))
                .map((o) => o.name)
                .join(", ") || `${value.length} selected`
            : placeholder}
        </span>
        <CaretDown size={14} />
      </button>
      {open && (
        <div className="messaging-picker-popup">
          <input
            autoFocus
            role="combobox"
            aria-label={`Search ${label.toLowerCase()}`}
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={`${id}-list`}
            aria-activedescendant={
              filtered.length ? `${id}-${index}` : undefined
            }
            value={query}
            placeholder="Type to search…"
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setActive(
                  Math.max(
                    0,
                    Math.min(
                      filtered.length - 1,
                      index + (e.key === "ArrowDown" ? 1 : -1),
                    ),
                  ),
                );
              }
              if (e.key === "Enter") {
                e.preventDefault();
                if (filtered[index]) select(filtered[index].id);
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
                trigger.current?.focus();
              }
            }}
          />
          <div
            id={`${id}-list`}
            role="listbox"
            aria-label={label}
            aria-multiselectable={multiple || undefined}
          >
            {filtered.map((o, i) => (
              <div
                key={o.id}
                id={`${id}-${i}`}
                role="option"
                aria-selected={value.includes(o.id)}
                className={index === i ? "active" : ""}
                onPointerMove={() => setActive(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => select(o.id)}
              >
                <span>{o.name}</span>
                {value.includes(o.id) && <Check size={16} />}
              </div>
            ))}
            {!filtered.length && <p role="status">No matches found.</p>}
          </div>
          {multiple && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              Done · {value.length}/20 selected
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function Dialog({
  title,
  children,
  close,
  busy = false,
  Panel = "dialog",
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  busy?: boolean;
  Panel?: ModulePageProps["Dialog"];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement as HTMLElement | null;
    dialog.showModal();
    (
      dialog.querySelector<HTMLElement>("input, textarea") ??
      dialog.querySelector<HTMLElement>(".messaging-picker > button")
    )?.focus();
    return () => {
      dialog.close();
      previous?.focus();
    };
  }, []);
  return (
    <Panel
      aria-busy={busy}
      className="messaging-dialog"
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const outside =
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom;
        if (e.target === e.currentTarget && outside && !busy) close();
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        <button
          type="button"
          className="icon-button"
          aria-label={`Close ${title.toLowerCase()}`}
          disabled={busy}
          onClick={close}
        >
          <X size={20} />
        </button>
      </header>
      {children}
    </Panel>
  );
}

/** Dismiss an expanded native details panel without losing its keyboard trigger. */
export function useDismissDetails() {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      if (ref.current?.open && !ref.current.contains(e.target as Node))
        ref.current.open = false;
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && ref.current?.open) {
        ref.current.open = false;
        ref.current.querySelector("summary")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, []);
  return ref;
}
