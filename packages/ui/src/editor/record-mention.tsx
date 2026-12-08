import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useFloating,
} from "@floating-ui/react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type Editor,
  type ReactNodeViewProps,
} from "@tiptap/react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { resolvePopoverPortalRoot } from "../popover.tsx";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const RECORD_SLUG_RE = /^[a-z][a-z0-9-]{0,79}$/;
const RECORD_ID_RE = /^[^\s\u0000-\u001f\u007f]{1,200}$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PATH_SEGMENT_RE = /^\/[a-z][a-z0-9-]{0,79}$/;

const MODULE_LABELS: Record<string, string> = {
  documents: "Docs",
  projects: "Projects",
  crm: "CRM",
  memory: "Memory",
  support: "Support",
  inbox: "Inbox",
  calendar: "Calendar",
  agents: "Agents",
};

export interface EditorRecordReference {
  module: string;
  type: string;
  id: string;
}

export interface EditorMentionItem {
  readonly reference: EditorRecordReference;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly status?: string | undefined;
  readonly moduleTitle: string;
  readonly typeTitle: string;
  readonly href: string;
}

export interface EditorMentionAdapter {
  search(query: string, signal?: AbortSignal): Promise<readonly EditorMentionItem[]>;
  resolve?(reference: EditorRecordReference): Promise<EditorMentionItem | null>;
  open(reference: EditorRecordReference, options?: { fullPage?: boolean }): void;
}

export interface RecordMentionStorage {
  adapter: EditorMentionAdapter | undefined;
  subscribers: Set<() => void>;
}

export interface MentionTriggerMatch {
  trigger: "@" | "[[";
  query: string;
  length: number;
}

export function escapeRecordMentionLabel(label: string): string {
  return label
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\\[\]])/g, "\\$1");
}

export function unescapeRecordMentionLabel(label: string): string {
  return label.replace(/\\([\\\[\]])/g, "$1");
}

/**
 * Strictly parses workspace record hrefs (`/documents?documentId=<uuid>` or
 * `/<module>?recordModule=<m>&recordType=<t>&recordId=<id>`). Rejects external
 * origins, protocol-relative URLs, schemes, and malformed identifiers.
 */
export function parseWorkspaceRecordHref(
  href: string,
): EditorRecordReference | null {
  if (typeof href !== "string") return null;
  const trimmed = href.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    /[\u0000-\u001f\u007f\\]/.test(trimmed)
  ) {
    return null;
  }

  const rawPath = trimmed.split(/[?#]/, 1)[0] ?? "";
  if (!PATH_SEGMENT_RE.test(rawPath)) {
    return null;
  }

  let url: URL;
  try {
    url = new URL(trimmed, "http://workspace.invalid");
  } catch {
    return null;
  }

  if (url.origin !== "http://workspace.invalid") return null;
  if (url.pathname !== rawPath || !PATH_SEGMENT_RE.test(url.pathname)) return null;

  const search = url.searchParams;
  if (
    search.has("recordModule") ||
    search.has("recordType") ||
    search.has("recordId")
  ) {
    const mod = search.get("recordModule") ?? "";
    const type = search.get("recordType") ?? "";
    const id = search.get("recordId") ?? "";
    if (
      !RECORD_SLUG_RE.test(mod) ||
      !RECORD_SLUG_RE.test(type) ||
      !RECORD_ID_RE.test(id)
    ) {
      return null;
    }
    return {
      module: mod,
      type,
      id: UUID_RE.test(id) ? id.toLowerCase() : id,
    };
  }

  if (url.pathname === "/documents") {
    const documentId = search.get("documentId") ?? "";
    if (!UUID_RE.test(documentId)) return null;
    return {
      module: "documents",
      type: "document",
      id: documentId.toLowerCase(),
    };
  }

  return null;
}

export const parseRecordHref = parseWorkspaceRecordHref;

export function isRecordMentionHref(href: string): boolean {
  return parseWorkspaceRecordHref(href) !== null;
}

const BRACKET_MENTION_RE = /\[\[([^\n\]]{0,60})$/;
const AT_MENTION_RE = /(?:^|\s)(@(\S[\w .-]{0,39})?)$/;

export function matchMentionTrigger(
  textBeforeCursor: string,
): MentionTriggerMatch | null {
  const bracketMatch = BRACKET_MENTION_RE.exec(textBeforeCursor);
  if (bracketMatch) {
    const query = bracketMatch[1] ?? "";
    return {
      trigger: "[[",
      query,
      length: 2 + query.length,
    };
  }

  const atMatch = AT_MENTION_RE.exec(textBeforeCursor);
  if (atMatch) {
    const fullToken = atMatch[1] ?? "@";
    const query = atMatch[2] ?? "";
    return {
      trigger: "@",
      query,
      length: fullToken.length,
    };
  }

  return null;
}

export function mentionTriggerFromEditor(editor: Editor): {
  from: number;
  to: number;
  trigger: "@" | "[[";
  query: string;
} | null {
  const { selection } = editor.state;
  if (
    !editor.isEditable ||
    !selection.empty ||
    !selection.$from.parent.isTextblock ||
    selection.$from.parent.type.spec.code ||
    editor.isActive("code") ||
    editor.isActive("link")
  ) {
    return null;
  }

  const text = selection.$from.parent.textBetween(
    0,
    selection.$from.parentOffset,
    "\n",
  );
  const matched = matchMentionTrigger(text);
  if (!matched) return null;

  return {
    from: selection.from - matched.length,
    to: selection.from,
    trigger: matched.trigger,
    query: matched.query,
  };
}

function getMentionStorage(
  editor: ReactNodeViewProps["editor"],
): RecordMentionStorage | undefined {
  return (editor.storage as unknown as { recordMention?: RecordMentionStorage })
    .recordMention;
}

function formatModuleBadge(mod: string, fallbackTitle?: string): string {
  const known = MODULE_LABELS[mod];
  if (known) return known;
  if (fallbackTitle) return fallbackTitle;
  return mod ? mod.charAt(0).toUpperCase() + mod.slice(1) : "Record";
}

function RecordMentionNodeView({
  node,
  editor,
  selected,
}: ReactNodeViewProps) {
  const [, setStorageTick] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);
  const [resolved, setResolved] = useState<
    | { state: "idle" }
    | { state: "resolved"; item: EditorMentionItem }
    | { state: "unavailable" }
  >({ state: "idle" });
  const [peekOpen, setPeekOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement | null>(null);

  const moduleName =
    typeof node.attrs.module === "string" ? node.attrs.module : "";
  const recordType = typeof node.attrs.type === "string" ? node.attrs.type : "";
  const recordId = typeof node.attrs.id === "string" ? node.attrs.id : "";
  const storedLabel =
    typeof node.attrs.label === "string" && node.attrs.label
      ? node.attrs.label
      : recordId;

  useEffect(() => {
    const storage = getMentionStorage(editor);
    if (!storage) return;
    const listener = () => setStorageTick((t) => t + 1);
    storage.subscribers.add(listener);
    return () => {
      storage.subscribers.delete(listener);
    };
  }, [editor]);

  useEffect(() => {
    if (typeof window === "undefined" || !moduleName) return;
    const onInvalidation = (event: Event) => {
      const detail = (
        event as CustomEvent<{ module?: string; entity?: string; id?: string }>
      ).detail;
      if (detail?.module !== moduleName) return;
      if (detail.id && detail.id !== recordId) return;
      setRefreshTick((t) => t + 1);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, [moduleName, recordId]);

  const storage = getMentionStorage(editor);
  const adapter = storage?.adapter;

  useEffect(() => {
    if (!adapter?.resolve || !moduleName || !recordType || !recordId) {
      setResolved({ state: "idle" });
      return;
    }
    let cancelled = false;
    void adapter
      .resolve({ module: moduleName, type: recordType, id: recordId })
      .then((item) => {
        if (cancelled) return;
        if (item) {
          setResolved({ state: "resolved", item });
        } else {
          setResolved({ state: "unavailable" });
        }
      })
      .catch(() => {
        if (!cancelled) setResolved({ state: "idle" });
      });
    return () => {
      cancelled = true;
    };
  }, [adapter, moduleName, recordType, recordId, refreshTick]);

  const { refs, floatingStyles, update } = useFloating({
    open: peekOpen,
    placement: "top",
    strategy: "fixed",
    middleware: [offset(6), flip(), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });

  useEffect(() => {
    if (peekOpen) update();
  }, [peekOpen, update]);

  const portalRoot = useMemo(
    () => resolvePopoverPortalRoot(chipRef.current),
    [peekOpen],
  );

  const liveItem = resolved.state === "resolved" ? resolved.item : null;
  const displayTitle = liveItem?.title ?? storedLabel;
  const badgeLabel = formatModuleBadge(moduleName, liveItem?.moduleTitle);
  const statusLabel = liveItem?.status;

  return (
    <NodeViewWrapper
      as="span"
      className={`oe-record-mention-wrap${selected ? " is-selected" : ""}`}
      data-type="record-mention"
      contentEditable={false}
    >
      <button
        ref={(el) => {
          chipRef.current = el;
          refs.setReference(el);
        }}
        type="button"
        className="oe-record-chip"
        data-module={moduleName}
        data-type={recordType}
        data-record-id={recordId}
        aria-label={`${badgeLabel}: ${displayTitle}`}
        onMouseDown={(e) => e.preventDefault()}
        onMouseEnter={() => setPeekOpen(true)}
        onMouseLeave={() => setPeekOpen(false)}
        onFocus={() => setPeekOpen(true)}
        onBlur={() => setPeekOpen(false)}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!adapter || !moduleName || !recordType || !recordId) return;
          adapter.open(
            { module: moduleName, type: recordType, id: recordId },
            { fullPage: e.metaKey || e.ctrlKey },
          );
        }}
      >
        <span className="oe-record-chip-badge">{badgeLabel}</span>
        <span className="oe-record-chip-title">{displayTitle}</span>
        {statusLabel && (
          <span className="oe-record-chip-status">{statusLabel}</span>
        )}
      </button>

      {peekOpen && (
        <FloatingPortal root={portalRoot ?? undefined}>
          <div
            ref={refs.setFloating}
            style={floatingStyles}
            className="oe-record-mention-peek"
            role="tooltip"
          >
            <div className="oe-record-mention-peek-kicker">
              {liveItem
                ? `${liveItem.moduleTitle} · ${liveItem.typeTitle}`
                : `${badgeLabel} · ${recordType}`}
            </div>
            <div className="oe-record-mention-peek-title">{displayTitle}</div>
            {resolved.state === "unavailable" ? (
              <div className="oe-record-mention-peek-meta">
                Unavailable or restricted
              </div>
            ) : (
              <>
                {liveItem?.status && (
                  <div className="oe-record-mention-peek-meta">
                    Status: {liveItem.status}
                  </div>
                )}
                {liveItem?.subtitle && (
                  <div className="oe-record-mention-peek-meta">
                    {liveItem.subtitle}
                  </div>
                )}
              </>
            )}
          </div>
        </FloatingPortal>
      )}
    </NodeViewWrapper>
  );
}

export const RecordMention = Node.create({
  name: "recordMention",
  inline: true,
  group: "inline",
  atom: true,
  selectable: true,

  addStorage(): RecordMentionStorage {
    return {
      adapter: undefined,
      subscribers: new Set<() => void>(),
    };
  },

  addAttributes() {
    return {
      module: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-module") ?? "",
        renderHTML: (attributes) => ({
          "data-module":
            typeof attributes.module === "string" ? attributes.module : "",
        }),
      },
      type: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-record-type") ?? "",
        renderHTML: (attributes) => ({
          "data-record-type":
            typeof attributes.type === "string" ? attributes.type : "",
        }),
      },
      id: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-record-id") ?? "",
        renderHTML: (attributes) => ({
          "data-record-id":
            typeof attributes.id === "string" ? attributes.id : "",
        }),
      },
      label: {
        default: "",
        parseHTML: (element) =>
          element.getAttribute("data-label") ?? element.textContent ?? "",
        renderHTML: (attributes) => ({
          "data-label":
            typeof attributes.label === "string" ? attributes.label : "",
        }),
      },
      href: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-href") ?? "",
        renderHTML: (attributes) => ({
          "data-href":
            typeof attributes.href === "string" ? attributes.href : "",
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="record-mention"]' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(
        {
          "data-type": "record-mention",
          class: "oe-record-chip",
        },
        HTMLAttributes,
      ),
      String(node.attrs.label ?? ""),
    ];
  },

  renderText({ node }) {
    return String(node.attrs?.label ?? "");
  },

  extendNodeSchema(extension) {
    if (extension.name !== this.name) return {};
    return {
      leafText: (node: ProseMirrorNode) => String(node.attrs?.label ?? ""),
    };
  },

  markdownTokenName: "recordMention",

  markdownTokenizer: {
    name: "recordMention",
    level: "inline",
    start(src: string) {
      let idx = src.indexOf("[");
      while (idx !== -1) {
        if (idx === 0 || src[idx - 1] !== "!") return idx;
        idx = src.indexOf("[", idx + 1);
      }
      return -1;
    },
    tokenize(src: string) {
      const match = /^\[((?:\\.|[^\]\\\n])+)\]\(([^)\s]+)\)/.exec(src);
      if (!match) return undefined;
      const rawLabel = match[1] ?? "";
      const href = match[2] ?? "";
      const ref = parseWorkspaceRecordHref(href);
      if (!ref) return undefined;
      return {
        type: "recordMention",
        raw: match[0],
        module: ref.module,
        recordType: ref.type,
        recordId: ref.id,
        label: unescapeRecordMentionLabel(rawLabel),
        href,
      };
    },
  },

  parseMarkdown(token, helpers) {
    const rec = token as unknown as {
      label?: unknown;
      href?: unknown;
    };
    const href = typeof rec.href === "string" ? rec.href : "";
    const ref = parseWorkspaceRecordHref(href);
    if (!ref) return [];
    const label =
      typeof rec.label === "string" && rec.label.length > 0 ? rec.label : ref.id;
    return helpers.createNode("recordMention", {
      module: ref.module,
      type: ref.type,
      id: ref.id,
      label,
      href,
    });
  },

  renderMarkdown(node) {
    const attrs = (node.attrs ?? {}) as {
      module?: unknown;
      type?: unknown;
      id?: unknown;
      label?: unknown;
      href?: unknown;
    };
    const mod = typeof attrs.module === "string" ? attrs.module : "";
    const type = typeof attrs.type === "string" ? attrs.type : "";
    const id = typeof attrs.id === "string" ? attrs.id : "";
    const rawHref = typeof attrs.href === "string" ? attrs.href : "";
    const href = parseWorkspaceRecordHref(rawHref)
      ? rawHref
      : mod === "documents" && type === "document"
        ? `/documents?documentId=${encodeURIComponent(id)}`
        : `/${mod}?recordModule=${encodeURIComponent(mod)}&recordType=${encodeURIComponent(type)}&recordId=${encodeURIComponent(id)}`;
    const rawLabel =
      typeof attrs.label === "string" && attrs.label.length > 0
        ? attrs.label
        : id;
    return `[${escapeRecordMentionLabel(rawLabel)}](${href})`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(RecordMentionNodeView);
  },
});
