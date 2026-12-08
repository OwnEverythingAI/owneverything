import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from "@tiptap/react";
import {
  createElement,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export const EMBED_SLUG_RE = /^[a-z][a-z0-9-]{0,79}$/;
export const MAX_EMBED_CONFIG_BYTES = 8_192;
const MAX_CONFIG_DEPTH = 6;
const MAX_CONFIG_ENTRIES = 50;
const MAX_CONFIG_STRING_LEN = 2_000;
const MAX_EMBED_LABEL_LEN = 120;
const BLOCKED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface EditorEmbedOption {
  readonly module: string;
  readonly viewKey: string;
  readonly title: string;
  readonly description?: string | undefined;
  readonly hasPicker: boolean;
}

export interface EditorEmbedAdapter {
  listAvailable(): readonly EditorEmbedOption[];
  render(input: {
    module: string;
    viewKey: string;
    config: Readonly<Record<string, unknown>>;
    compact?: boolean | undefined;
  }): ReactNode;
  renderPicker?(input: {
    module: string;
    viewKey: string;
    initialConfig?: Readonly<Record<string, unknown>> | undefined;
    onConfirm: (config: Readonly<Record<string, unknown>>, summaryLabel?: string) => void;
    onCancel: () => void;
  }): ReactNode;
}

export interface EmbedBlockStorage {
  adapter: EditorEmbedAdapter | undefined;
  subscribers: Set<() => void>;
}

export interface ParsedEmbedDirective {
  readonly raw: string;
  readonly module: string;
  readonly view: string;
  readonly label: string;
  readonly config: Record<string, unknown>;
}

export function sanitizeEmbedLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f"'{}]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_EMBED_LABEL_LEN);
}

function sanitizePlainValue(value: unknown, depth: number): unknown {
  if (depth > MAX_CONFIG_DEPTH) return undefined;
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return value.slice(0, MAX_CONFIG_STRING_LEN);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value.slice(0, MAX_CONFIG_ENTRIES)) {
      const sanitized = sanitizePlainValue(item, depth + 1);
      if (sanitized !== undefined) {
        out.push(sanitized);
      }
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (BLOCKED_KEYS.has(key)) continue;
      if (count >= MAX_CONFIG_ENTRIES) break;
      const sanitized = sanitizePlainValue(entry, depth + 1);
      if (sanitized !== undefined) {
        Object.defineProperty(out, key, {
          value: sanitized,
          enumerable: true,
          writable: true,
          configurable: true,
        });
        count += 1;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeEmbedConfig(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const sanitized = sanitizePlainValue(raw, 0);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return {};
  }
  return sanitized as Record<string, unknown>;
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (value && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      if (BLOCKED_KEYS.has(key)) continue;
      Object.defineProperty(sorted, key, {
        value: sortObjectKeys((value as Record<string, unknown>)[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return sorted;
  }
  return value;
}

function parseDirectiveAttributes(
  attrText: string,
): { module: string; view: string; label: string } | null {
  const trimmed = attrText.trim();
  if (!trimmed) return null;

  const attrRe = /([a-zA-Z][a-zA-Z0-9_-]*)\s*=\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)')/g;
  const attrs: Record<string, string> = {};
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = attrRe.exec(trimmed)) !== null) {
    const gap = trimmed.slice(cursor, match.index);
    if (gap.trim().length > 0) return null;
    const key = match[1] ?? "";
    const val = match[2] ?? match[3] ?? "";
    if (!key) return null;
    attrs[key] = val;
    cursor = match.index + match[0].length;
  }

  if (trimmed.slice(cursor).trim().length > 0) return null;

  const mod = attrs["module"] ?? "";
  const view = attrs["view"] ?? "";
  if (!EMBED_SLUG_RE.test(mod) || !EMBED_SLUG_RE.test(view)) {
    return null;
  }

  return {
    module: mod,
    view,
    label: sanitizeEmbedLabel(attrs["label"] ?? ""),
  };
}

const EMBED_OPEN_RE = /^:::embed\{([^\n}]*)\}[ \t]*\r?\n/;
const EMBED_CLOSE_RE = /(?:^|\r?\n)[ \t]*:::[ \t]*(?:\r?\n|$)/;
const textEncoder = new TextEncoder();

/**
 * Matches a single `:::embed{...}\n...\n:::` directive block starting at index 0
 * of `src`, validating slugs, label, and JSON config <= 8 KiB.
 */
export function matchEmbedDirectiveAtStart(
  src: string,
): ParsedEmbedDirective | null {
  const openMatch = EMBED_OPEN_RE.exec(src);
  if (!openMatch) return null;

  const parsedAttrs = parseDirectiveAttributes(openMatch[1] ?? "");
  if (!parsedAttrs) return null;

  const afterOpen = src.slice(openMatch[0].length);
  const closeMatch = EMBED_CLOSE_RE.exec(afterOpen);
  if (!closeMatch) return null;

  const bodyRaw = afterOpen.slice(0, closeMatch.index);
  if (textEncoder.encode(bodyRaw).length > MAX_EMBED_CONFIG_BYTES) {
    return null;
  }

  const trimmedBody = bodyRaw.trim();
  let config: Record<string, unknown> = {};
  if (trimmedBody.length > 0) {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(trimmedBody);
    } catch {
      return null;
    }
    if (
      !parsedJson ||
      typeof parsedJson !== "object" ||
      Array.isArray(parsedJson)
    ) {
      return null;
    }
    config = sanitizeEmbedConfig(parsedJson);
  }

  const rawEnd = openMatch[0].length + closeMatch.index + closeMatch[0].length;
  return {
    raw: src.slice(0, rawEnd),
    module: parsedAttrs.module,
    view: parsedAttrs.view,
    label: parsedAttrs.label,
    config,
  };
}

export function parseEmbedDirectiveBlock(
  raw: string,
): Omit<ParsedEmbedDirective, "raw"> | null {
  const trimmed = raw.trim();
  const matched = matchEmbedDirectiveAtStart(trimmed);
  if (!matched) return null;
  if (matched.raw.trim() !== trimmed) return null;
  return {
    module: matched.module,
    view: matched.view,
    label: matched.label,
    config: matched.config,
  };
}

export function serializeEmbedDirective(attrs: {
  module: string;
  view: string;
  label?: string | undefined;
  config?: Readonly<Record<string, unknown>> | undefined;
}): string {
  const mod = EMBED_SLUG_RE.test(attrs.module) ? attrs.module : "invalid";
  const view = EMBED_SLUG_RE.test(attrs.view) ? attrs.view : "invalid";
  const cleanLabel = sanitizeEmbedLabel(attrs.label ?? "");
  const labelPart = cleanLabel ? ` label="${cleanLabel}"` : "";
  const sanitized = sanitizeEmbedConfig(attrs.config ?? {});
  const sorted = sortObjectKeys(sanitized) as Record<string, unknown>;
  const hasKeys = Object.keys(sorted).length > 0;
  if (!hasKeys) {
    return `:::embed{module="${mod}" view="${view}"${labelPart}}\n:::`;
  }
  return `:::embed{module="${mod}" view="${view}"${labelPart}}\n${JSON.stringify(sorted)}\n:::`;
}

function getEmbedStorage(editor: ReactNodeViewProps["editor"]): EmbedBlockStorage | undefined {
  return (editor.storage as unknown as { embedBlock?: EmbedBlockStorage }).embedBlock;
}

function EmbedBlockNodeView({
  node,
  editor,
  updateAttributes,
  deleteNode,
}: ReactNodeViewProps) {
  const [, setTick] = useState(0);
  const [configuring, setConfiguring] = useState(false);

  useEffect(() => {
    const storage = getEmbedStorage(editor);
    if (!storage) return;
    const listener = () => setTick((t) => t + 1);
    storage.subscribers.add(listener);
    return () => {
      storage.subscribers.delete(listener);
    };
  }, [editor]);

  const storage = getEmbedStorage(editor);
  const adapter = storage?.adapter;
  const moduleName = typeof node.attrs.module === "string" ? node.attrs.module : "";
  const viewKey = typeof node.attrs.view === "string" ? node.attrs.view : "";
  const label = sanitizeEmbedLabel(node.attrs.label);
  const config = sanitizeEmbedConfig(node.attrs.config);

  const option = adapter
    ?.listAvailable()
    .find((entry) => entry.module === moduleName && entry.viewKey === viewKey);
  const displayTitle = label || option?.title || `${moduleName} / ${viewKey}`;
  const canConfigure = Boolean(
    editor.isEditable && adapter?.renderPicker && option?.hasPicker,
  );

  return createElement(
    NodeViewWrapper,
    {
      className: "oe-embed-block",
      "data-type": "embed-block",
      "data-module": moduleName,
      "data-view": viewKey,
      contentEditable: false,
    },
    createElement(
      "div",
      { className: "oe-embed-block-header" },
      createElement("span", { className: "oe-embed-block-title" }, displayTitle),
      editor.isEditable
        ? createElement(
            "div",
            { className: "oe-embed-block-actions" },
            canConfigure
              ? createElement(
                  "button",
                  {
                    type: "button",
                    className: "oe-embed-block-btn",
                    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
                    onClick: () => setConfiguring((prev) => !prev),
                  },
                  configuring ? "Close settings" : "Configure",
                )
              : null,
            createElement(
              "button",
              {
                type: "button",
                className: "oe-embed-block-btn oe-embed-block-remove",
                onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
                onClick: () => deleteNode(),
              },
              "Remove",
            ),
          )
        : null,
    ),
    createElement(
      "div",
      { className: "oe-embed-block-body" },
      configuring && adapter?.renderPicker
        ? adapter.renderPicker({
            module: moduleName,
            viewKey,
            initialConfig: config,
            onConfirm: (nextConfig, summaryLabel) => {
              updateAttributes({
                config: sanitizeEmbedConfig(nextConfig),
                ...(summaryLabel !== undefined
                  ? { label: sanitizeEmbedLabel(summaryLabel) }
                  : {}),
              });
              setConfiguring(false);
            },
            onCancel: () => setConfiguring(false),
          })
        : adapter
          ? adapter.render({
              module: moduleName,
              viewKey,
              config,
              compact: true,
            })
          : createElement(
              "div",
              { className: "oe-embed-fallback", role: "status" },
              createElement("p", null, `Embedded view: ${moduleName}/${viewKey}`),
            ),
    ),
  );
}

export const EmbedBlock = Node.create({
  name: "embedBlock",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addStorage(): EmbedBlockStorage {
    return {
      adapter: undefined,
      subscribers: new Set<() => void>(),
    };
  },

  addAttributes() {
    return {
      module: {
        default: "",
        parseHTML: (element) => {
          const val = element.getAttribute("data-module") ?? "";
          return EMBED_SLUG_RE.test(val) ? val : "";
        },
        renderHTML: (attributes) => ({
          "data-module": typeof attributes.module === "string" ? attributes.module : "",
        }),
      },
      view: {
        default: "",
        parseHTML: (element) => {
          const val = element.getAttribute("data-view") ?? "";
          return EMBED_SLUG_RE.test(val) ? val : "";
        },
        renderHTML: (attributes) => ({
          "data-view": typeof attributes.view === "string" ? attributes.view : "",
        }),
      },
      label: {
        default: "",
        parseHTML: (element) =>
          sanitizeEmbedLabel(element.getAttribute("data-label") ?? ""),
        renderHTML: (attributes) => {
          const clean = sanitizeEmbedLabel(attributes.label);
          return clean ? { "data-label": clean } : {};
        },
      },
      config: {
        default: {},
        parseHTML: (element) => {
          const raw = element.getAttribute("data-config");
          if (!raw) return {};
          try {
            return sanitizeEmbedConfig(JSON.parse(raw));
          } catch {
            return {};
          }
        },
        renderHTML: (attributes) => {
          const sanitized = sanitizeEmbedConfig(attributes.config);
          return {
            "data-config": JSON.stringify(sortObjectKeys(sanitized)),
          };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="embed-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(
        { "data-type": "embed-block", class: "oe-embed-block" },
        HTMLAttributes,
      ),
    ];
  },

  renderText({ node }) {
    const label = sanitizeEmbedLabel(node.attrs?.label);
    if (label) return label;
    const mod = typeof node.attrs?.module === "string" ? node.attrs.module : "";
    const view = typeof node.attrs?.view === "string" ? node.attrs.view : "";
    return mod && view ? `${mod} / ${view}` : "Embedded view";
  },

  markdownTokenName: "embedBlock",

  markdownTokenizer: {
    name: "embedBlock",
    level: "block",
    start(src: string) {
      return src.indexOf(":::embed{");
    },
    tokenize(src: string) {
      const matched = matchEmbedDirectiveAtStart(src);
      if (!matched) return undefined;
      return {
        type: "embedBlock",
        raw: matched.raw,
        module: matched.module,
        view: matched.view,
        label: matched.label,
        config: matched.config,
      };
    },
  },

  parseMarkdown(token, helpers) {
    const rec = token as unknown as {
      module?: unknown;
      view?: unknown;
      label?: unknown;
      config?: unknown;
    };
    const mod = typeof rec.module === "string" && EMBED_SLUG_RE.test(rec.module)
      ? rec.module
      : "";
    const view = typeof rec.view === "string" && EMBED_SLUG_RE.test(rec.view)
      ? rec.view
      : "";
    if (!mod || !view) return [];
    return helpers.createNode("embedBlock", {
      module: mod,
      view,
      label: sanitizeEmbedLabel(rec.label),
      config: sanitizeEmbedConfig(rec.config),
    });
  },

  renderMarkdown(node) {
    const attrs = (node.attrs ?? {}) as {
      module?: unknown;
      view?: unknown;
      label?: unknown;
      config?: unknown;
    };
    return serializeEmbedDirective({
      module: typeof attrs.module === "string" ? attrs.module : "",
      view: typeof attrs.view === "string" ? attrs.view : "",
      label: sanitizeEmbedLabel(attrs.label),
      config: sanitizeEmbedConfig(attrs.config),
    });
  },

  addNodeView() {
    return ReactNodeViewRenderer(EmbedBlockNodeView);
  },
});

export interface EmbedPickerDialogProps {
  readonly open: boolean;
  readonly adapter: EditorEmbedAdapter;
  onInsert(attrs: {
    module: string;
    view: string;
    label: string;
    config: Record<string, unknown>;
  }): void;
  onClose(): void;
}

export function EmbedPickerDialog({
  open,
  adapter,
  onInsert,
  onClose,
}: EmbedPickerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const options = adapter.listAvailable();
  const [selectedKey, setSelectedKey] = useState<string>("");

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open && typeof el.showModal === "function") {
        el.showModal();
      }
      const first = options[0];
      if (first) {
        setSelectedKey((prev) =>
          options.some((o) => `${o.module}:${o.viewKey}` === prev)
            ? prev
            : `${first.module}:${first.viewKey}`,
        );
      } else {
        setSelectedKey("");
      }
    } else if (el.open && typeof el.close === "function") {
      el.close();
    }
  }, [open, options]);

  if (!open) return null;

  const selected =
    options.find((o) => `${o.module}:${o.viewKey}` === selectedKey) ?? options[0];

  const dialog = (
    <dialog
      ref={dialogRef}
      className="oe-embed-picker-dialog"
      aria-label="Embed live view"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className="oe-embed-picker-panel">
        <div className="oe-embed-picker-header">
          <h2>Embed view</h2>
          <button type="button" className="quiet" onClick={onClose}>
            Cancel
          </button>
        </div>
        {options.length === 0 ? (
          <p role="status">
            No embeddable views are available in this workspace.
          </p>
        ) : (
          <>
            <div className="oe-embed-picker-tabs" role="tablist" aria-label="Available views">
              {options.map((opt) => {
                const key = `${opt.module}:${opt.viewKey}`;
                const active = selected && `${selected.module}:${selected.viewKey}` === key;
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={Boolean(active)}
                    className={`oe-embed-picker-tab${active ? " active" : ""}`}
                    onClick={() => setSelectedKey(key)}
                  >
                    <strong>{opt.title}</strong>
                    {opt.description && <small>{opt.description}</small>}
                  </button>
                );
              })}
            </div>
            {selected && (
              <div className="oe-embed-picker-body">
                {selected.hasPicker && adapter.renderPicker ? (
                  adapter.renderPicker({
                    module: selected.module,
                    viewKey: selected.viewKey,
                    onConfirm: (config, summaryLabel) => {
                      onInsert({
                        module: selected.module,
                        view: selected.viewKey,
                        label: sanitizeEmbedLabel(summaryLabel ?? selected.title),
                        config: sanitizeEmbedConfig(config),
                      });
                      onClose();
                    },
                    onCancel: onClose,
                  })
                ) : (
                  <div className="oe-embed-picker-direct">
                    <p>{selected.description ?? selected.title}</p>
                    <div className="dialog-actions">
                      <button type="button" className="quiet" onClick={onClose}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="primary"
                        onClick={() => {
                          onInsert({
                            module: selected.module,
                            view: selected.viewKey,
                            label: sanitizeEmbedLabel(selected.title),
                            config: {},
                          });
                          onClose();
                        }}
                      >
                        Insert embed
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </dialog>
  );

  return typeof document !== "undefined"
    ? createPortal(dialog, document.body)
    : dialog;
}
